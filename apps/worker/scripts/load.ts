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
 * Local runs use database pullo_load in the bench Postgres (5433) and Redis db 6.
 * For an existing fleet pass --api-url URL --db-url URL --slots N [--repo-url URL].
 * The hosts set the model. External reports default to ./load.json.
 */
import { writeFile } from 'node:fs/promises';
import { cpus, totalmem, type } from 'node:os';
import { join } from 'node:path';
import { createDb, getRunGlobal, type Run } from '@pullo/db';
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
  poissonArrivals,
  summarize,
  TERMINAL,
  type StatusCount,
  type StepSummary,
  type TurnSample,
} from './lib/stats.ts';

const log = logger('load');

async function startLocal(args: Extract<ReturnType<typeof parseLoadOptions>, { mode: 'local' }>) {
  const { workers, concurrency, latencyMs } = args;
  const script = fixScript(args.reads);
  const bench = await prepareBench({ name: 'pullo_load', redisDb: 6, script });
  log(`work dir ${bench.work}`);
  const api = await spawnApi(bench, args.port);
  const procs: Proc[] = [api];
  for (let i = 1; i <= workers; i++) {
    procs.push(spawnWorker(bench, `load-w${i}`, { concurrency, latencyMs }));
  }
  await sleep(3000);
  return { ...args, apiUrl: api.url, dbUrl: bench.dbUrl, repoUrl: bench.repoUrl, bench, procs };
}

export async function runLoad(argv: string[]) {
  const args = parseLoadOptions(argv);
  const target = args.mode === 'external' ? args : await startLocal(args);
  const { rates, stepMs, slots } = target;
  const { db, pool } = createDb(target.dbUrl);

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
            headers: { 'content-type': 'application/json' },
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

  if (target.mode === 'local') {
    for (const p of target.procs) p.child.kill('SIGTERM');
    await sleep(3000);
    removeSandboxes((owner) => owner.startsWith('load-'));
  }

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

if (import.meta.main) {
  await runLoad(process.argv.slice(2));
  process.exit(0);
}
