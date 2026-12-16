/**
 * Load test: drives the real API with an open-loop Poisson arrival of turns, stepping the rate up,
 * against real worker processes, Postgres, Redis and Docker sandboxes, on a scripted model with a
 * fixed latency per call. Reports per step: throughput, queue wait and turn latency percentiles,
 * service time, utilization and the median of each phase.
 *
 *   node --env-file=../../.env scripts/load.ts [--rates 0.05,0.1,0.2,0.3] [--step-s 120]
 *     [--workers 2] [--concurrency 2] [--latency-ms 1500] [--reads 2] [--out file.json]
 *
 * Set OTEL_EXPORTER_OTLP_ENDPOINT (see infra/observability) to get the traces and metrics too.
 * Local runs use database vouch_load in the bench Postgres (5433) and Redis db 6.
 * For an existing fleet pass --api-url URL --db-url URL --slots N [--repo-url URL].
 * The hosts set the model. External reports default to ./load.json.
 *
 * Noisy neighbour: --tenants A:0.6@0-1000,B:0.1@60-1000 [--seed N] [--duration-s 1000]
 * [--policy fifo|sfq] replays the same seeded arrivals for each tenant on its own API key and
 * reports per-tenant queue wait at the end of the window, counting unstarted turns as censored.
 */
import { readdir, readFile, writeFile } from 'node:fs/promises';
import { cpus, totalmem, type } from 'node:os';
import { join } from 'node:path';
import {
  createApiKey,
  createDb,
  createTenant,
  DEFAULT_TENANT_ID,
  getRunGlobal,
  tenantByName,
  type Db,
  type Run,
} from '@vouch/db';
import {
  fixScript,
  logger,
  parseLoadOptions,
  prepareBench,
  removeSandboxes,
  sleep,
  spawnApi,
  spawnWorker,
  type Proc,
} from './lib/harness.ts';
import {
  formatProgress,
  percentile,
  poissonArrivals,
  summarize,
  summarizeTenants,
  tenantArrivals,
  TERMINAL,
  type StatusCount,
  type StepSummary,
  type TurnSample,
} from './lib/stats.ts';

const log = logger('load');

async function startLocal(args: Extract<ReturnType<typeof parseLoadOptions>, { mode: 'local' }>) {
  const { workers, concurrency, latencyMs } = args;
  const script = fixScript(args.reads);
  const bench = await prepareBench({ name: 'vouch_load', redisDb: 6, script });
  log(`work dir ${bench.work}`);
  const api = await spawnApi(bench, args.port);
  const procs: Proc[] = [api];
  for (let i = 1; i <= workers; i++) {
    procs.push(
      spawnWorker(bench, `load-w${i}`, {
        concurrency,
        latencyMs,
        ...(args.policy ? { policy: args.policy } : {}),
      }),
    );
  }
  await sleep(3000);
  return { ...args, apiUrl: api.url, dbUrl: bench.dbUrl, repoUrl: bench.repoUrl, bench, procs };
}

export async function runLoad(argv: string[]) {
  const args = parseLoadOptions(argv);
  const target = args.mode === 'external' ? args : await startLocal(args);
  const { rates, stepMs, slots } = target;
  const { db, pool } = createDb(target.dbUrl);
  if (target.tenants) {
    await runTenantLoad(target, db);
    if (target.mode === 'local') await stopLocal(target.procs);
    await pool.end();
    return;
  }
  const auth = { authorization: `Bearer ${await createApiKey(db, DEFAULT_TENANT_ID, 'load')}` };

  const byStep: string[][] = rates.map(() => []);
  const failedPosts: number[] = rates.map(() => 0);
  const inflight: Promise<void>[] = [];
  const started = Date.now();

  // Even an empty batch keeps an idle SSM port-forward alive until the drain.
  const progress = async () => {
    const ids = byStep.flat();
    try {
      const query = {
        text: 'select status, count(*)::int as count from runs where id = any($1::uuid[]) group by status',
        values: [ids],
        query_timeout: 10_000,
      };
      const { rows } = await pool.query<StatusCount>(query);
      log(formatProgress(ids.length, rows));
    } catch (err) {
      log(`progress query failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  };
  let polling: Promise<void> | undefined;
  const timer = setInterval(() => {
    polling ??= progress().finally(() => {
      polling = undefined;
    });
  }, 30_000);
  try {
    for (const [i, rate] of rates.entries()) {
      const stepStart = Date.now();
      const arrivals = poissonArrivals(rate, stepMs);
      log(
        `step ${i + 1}/${rates.length}: ${rate} turns/s for ${stepMs / 1000}s (${arrivals.length} turns)`,
      );
      for (const at of arrivals) {
        const wait = stepStart + at - Date.now();
        if (wait > 0) await sleep(wait);
        inflight.push(
          fetch(`${target.apiUrl}/sessions`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', ...auth },
            body: JSON.stringify({
              repoUrl: target.repoUrl,
              message: 'Make the tests pass.',
              testCommand: 'node --test',
              mode: 'auto',
            }),
          })
            .then(async (res) => {
              if (!res.ok) throw new Error(String(res.status));
              const { run } = (await res.json()) as { run: { id: string } };
              byStep[i]!.push(run.id);
            })
            .catch(() => {
              failedPosts[i]!++;
            }),
        );
      }
      const rest = stepStart + stepMs - Date.now();
      if (rest > 0) await sleep(rest);
    }
    await Promise.all(inflight);
  } finally {
    clearInterval(timer);
    await polling;
  }

  const ids = byStep.flat();
  log(`offered ${ids.length} turns in ${Math.round((Date.now() - started) / 1000)}s; draining`);
  const drainUntil = Date.now() + target.drainMs;
  let runs: (Run | undefined)[] = [];
  while (Date.now() < drainUntil) {
    runs = await Promise.all(ids.map((id) => getRunGlobal(db, id)));
    const open = runs.filter((r) => !r || !TERMINAL.has(r.status)).length;
    if (open === 0) break;
    await sleep(2000);
  }
  const byId = new Map(runs.filter(Boolean).map((r) => [r!.id, r!]));

  const sample = (r: Run): TurnSample => ({
    createdAt: r.createdAt.getTime(),
    startedAt: r.startedAt?.getTime() ?? null,
    finishedAt: r.finishedAt?.getTime() ?? null,
    status: r.status,
    phases: Object.fromEntries((r.timings ?? []).map((t) => [t.phase, t.ms])),
  });
  const steps: (StepSummary & { failedPosts: number })[] = rates.map((rate, i) => ({
    ...summarize(
      rate,
      stepMs / 1000,
      slots,
      byStep[i]!.map((id) => byId.get(id))
        .filter((r): r is Run => !!r)
        .map(sample),
    ),
    failedPosts: failedPosts[i]!,
  }));

  if (target.mode === 'local') await stopLocal(target.procs);

  const report = {
    at: new Date().toISOString(),
    machine:
      target.mode === 'external'
        ? { target: 'external', apiUrl: target.apiUrl }
        : {
            os: type(),
            cpus: cpus().length,
            cpu: cpus()[0]?.model,
            memGb: Math.round(totalmem() / 2 ** 30),
          },
    setup:
      target.mode === 'external'
        ? { slots, stepSeconds: stepMs / 1000 }
        : {
            workers: target.workers,
            concurrency: target.concurrency,
            slots,
            modelLatencyMs: target.latencyMs,
            modelCallsPerTurn: target.bench.steps.llm,
            toolCallsPerTurn: target.bench.steps.tools,
            stepSeconds: stepMs / 1000,
          },
    steps,
  };
  const f = (x: number) => (Number.isFinite(x) ? x.toFixed(1) : '-');
  console.log(
    '\n| rate/s | arrived/s | turns | ok | thru/s | util | wait p50 | wait p95 | wait p99 | turn p50 | turn p95 | turn p99 |',
  );
  console.log('| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |');
  for (const s of steps) {
    console.log(
      `| ${s.rate} | ${s.arrivalRate.toFixed(3)} | ${s.arrivals} | ${s.succeeded} | ${s.throughput.toFixed(3)} | ${s.utilization.toFixed(2)} | ${f(s.queueWait.p50)} | ${f(s.queueWait.p95)} | ${f(s.queueWait.p99)} | ${f(s.latency.p50)} | ${f(s.latency.p95)} | ${f(s.latency.p99)} |`,
    );
  }
  const out =
    target.out ?? (target.mode === 'local' ? join(target.bench.work, 'load.json') : 'load.json');
  await writeFile(out, JSON.stringify(report, null, 2));
  log(`report: ${out}`);
  await pool.end();
}

async function stopLocal(procs: Proc[]) {
  for (const p of procs) p.child.kill('SIGTERM');
  await sleep(3000);
  removeSandboxes((owner) => owner.startsWith('load-'));
}

async function keyFor(db: Db, tenant: string) {
  const found = await tenantByName(db, tenant);
  const id = found?.id ?? (await createTenant(db, { name: tenant })).id;
  return createApiKey(db, id, 'load');
}

/** Claim latency from the workers' `claim <outcome> total=..ms lock=..ms` lines. */
async function claimLatency(logs: string) {
  const out: Record<
    string,
    { n: number; p50: number; p99: number; lockP50: number; lockP99: number }
  > = {};
  const seen: Record<string, { total: number[]; lock: number[] }> = {};
  for (const file of (await readdir(logs)).filter((f) => f.startsWith('load-w'))) {
    for (const m of (await readFile(join(logs, file), 'utf8')).matchAll(
      /claim (claimed|empty) total=([\d.]+)ms lock=([\d.]+)ms/g,
    )) {
      const bucket = (seen[m[1]!] ??= { total: [], lock: [] });
      bucket.total.push(Number(m[2]));
      bucket.lock.push(Number(m[3]));
    }
  }
  for (const [outcome, { total, lock }] of Object.entries(seen)) {
    out[outcome] = {
      n: total.length,
      p50: percentile(total, 50),
      p99: percentile(total, 99),
      lockP50: percentile(lock, 50),
      lockP99: percentile(lock, 99),
    };
  }
  return out;
}

type Target =
  | Awaited<ReturnType<typeof startLocal>>
  | Extract<ReturnType<typeof parseLoadOptions>, { mode: 'external' }>;

async function runTenantLoad(target: Target, db: Db) {
  const specs = target.tenants!;
  const keys = new Map<string, string>();
  for (const { tenant } of specs) keys.set(tenant, await keyFor(db, tenant));
  const arrivals = tenantArrivals(specs, target.seed);
  log(
    `tenants ${specs.map((s) => `${s.tenant}@${s.rate}/s`).join(', ')}, seed ${target.seed}, ` +
      `policy ${target.policy ?? 'worker default'}, ${arrivals.length} turns over ${target.durationMs / 1000}s`,
  );
  const submitted: { id: string; tenant: string }[] = [];
  const failed: Record<string, Record<string, number>> = {};
  const inflight: Promise<void>[] = [];
  const start = Date.now();
  for (const { atMs, tenant } of arrivals) {
    const wait = start + atMs - Date.now();
    if (wait > 0) await sleep(wait);
    inflight.push(
      fetch(`${target.apiUrl}/sessions`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${keys.get(tenant)}`,
        },
        body: JSON.stringify({
          repoUrl: target.repoUrl,
          message: 'Make the tests pass.',
          testCommand: 'node --test',
          mode: 'auto',
        }),
      })
        .then(async (res) => {
          if (!res.ok) throw new Error(String(res.status));
          const { run } = (await res.json()) as { run: { id: string } };
          submitted.push({ id: run.id, tenant });
        })
        .catch((err: unknown) => {
          const reason = err instanceof Error ? err.message : String(err);
          (failed[tenant] ??= {})[reason] = (failed[tenant][reason] ?? 0) + 1;
        }),
    );
  }
  const rest = start + target.durationMs - Date.now();
  if (rest > 0) await sleep(rest);
  await Promise.all(inflight);

  const runs = await Promise.all(submitted.map(({ id }) => getRunGlobal(db, id)));
  const rel = (d: Date | null) => (d ? d.getTime() - start : null);
  const samples: TurnSample[] = runs
    .map((r, i) => ({ r, tenant: submitted[i]!.tenant }))
    .filter((x): x is { r: Run; tenant: string } => !!x.r)
    .map(({ r, tenant }) => ({
      tenant,
      createdAt: r.createdAt.getTime() - start,
      startedAt: rel(r.startedAt),
      finishedAt: rel(r.finishedAt),
      status: r.status,
      phases: Object.fromEntries((r.timings ?? []).map((t) => [t.phase, t.ms])),
    }));
  const summary = summarizeTenants(samples, { endMs: target.durationMs, slots: target.slots });
  const claims = target.mode === 'local' ? await claimLatency(join(target.bench.work, 'logs')) : {};

  const f = (x: number) => (Number.isFinite(x) ? x.toFixed(1) : '-');
  console.log(
    '\n| tenant | offered | started | finished | censored | wait p50 | wait p95 | wait p99 | censored p95 | thru/s |',
  );
  console.log('| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |');
  for (const [tenant, t] of Object.entries(summary.tenants)) {
    console.log(
      `| ${tenant} | ${t.offered} | ${t.started} | ${t.finished} | ${t.censored} | ${f(t.queueWait.p50)} | ${f(t.queueWait.p95)} | ${f(t.queueWait.p99)} | ${f(t.censoredWaitP95)} | ${t.throughput.toFixed(3)} |`,
    );
  }
  console.log(`utilization ${summary.utilization.toFixed(2)}`);
  for (const [outcome, c] of Object.entries(claims)) {
    console.log(
      `claim ${outcome}: n=${c.n} p50=${f(c.p50)}ms p99=${f(c.p99)}ms lock p50=${f(c.lockP50)}ms p99=${f(c.lockP99)}ms`,
    );
  }

  const report = {
    at: new Date().toISOString(),
    mode: 'tenants',
    policy: target.policy ?? null,
    seed: target.seed,
    durationS: target.durationMs / 1000,
    slots: target.slots,
    tenants: specs,
    ...(target.mode === 'local'
      ? {
          setup: {
            workers: target.workers,
            concurrency: target.concurrency,
            modelLatencyMs: target.latencyMs,
            modelCallsPerTurn: target.bench.steps.llm,
          },
        }
      : { apiUrl: target.apiUrl }),
    summary,
    failedPosts: failed,
    claims,
    samples,
  };
  const out =
    target.out ??
    (target.mode === 'local' ? join(target.bench.work, 'tenants.json') : 'tenants.json');
  await writeFile(out, JSON.stringify(report, null, 2));
  log(`report: ${out}`);
}

if (import.meta.main) {
  await runLoad(process.argv.slice(2));
  process.exit(0);
}
