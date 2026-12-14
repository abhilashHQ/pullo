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
 * Uses database pullo_load in the bench Postgres (5433) and Redis db 6.
 */
import { writeFile } from 'node:fs/promises';
import { cpus, totalmem, type } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { createDb, getRun, type Run } from '@pullo/db';
import {
  fixScript,
  logger,
  prepareBench,
  removeSandboxes,
  sleep,
  spawnApi,
  spawnWorker,
  type Proc,
} from './lib/harness.ts';
import { poissonArrivals, summarize, type StepSummary, type TurnSample } from './lib/stats.ts';

const { values: args } = parseArgs({
  options: {
    rates: { type: 'string', default: '0.05,0.1,0.2,0.3' },
    'step-s': { type: 'string', default: '120' },
    workers: { type: 'string', default: '2' },
    concurrency: { type: 'string', default: '2' },
    'latency-ms': { type: 'string', default: '1500' },
    reads: { type: 'string', default: '2' },
    'drain-s': { type: 'string', default: '600' },
    port: { type: 'string', default: '3099' },
    out: { type: 'string' },
  },
});
const rates = args.rates.split(',').map(Number);
const stepMs = Number(args['step-s']) * 1000;
const workers = Number(args.workers);
const concurrency = Number(args.concurrency);
const slots = workers * concurrency;
const log = logger('load');

const TERMINAL = new Set(['succeeded', 'failed', 'error', 'cancelled']);

async function main() {
  const script = fixScript(Number(args.reads));
  const bench = await prepareBench({ name: 'pullo_load', redisDb: 6, script });
  log(`work dir ${bench.work}`);
  const api = await spawnApi(bench, Number(args.port));
  const procs: Proc[] = [api];
  for (let i = 1; i <= workers; i++) {
    procs.push(
      spawnWorker(bench, `load-w${i}`, { concurrency, latencyMs: Number(args['latency-ms']) }),
    );
  }
  await sleep(3000);
  const { db, pool } = createDb(bench.dbUrl);

  const byStep: string[][] = rates.map(() => []);
  const failedPosts: number[] = rates.map(() => 0);
  const inflight: Promise<void>[] = [];
  const started = Date.now();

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
        fetch(`${api.url}/sessions`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            repoUrl: bench.repoUrl,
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

  const ids = byStep.flat();
  log(`offered ${ids.length} turns in ${Math.round((Date.now() - started) / 1000)}s; draining`);
  const drainUntil = Date.now() + Number(args['drain-s']) * 1000;
  let runs: (Run | undefined)[] = [];
  while (Date.now() < drainUntil) {
    runs = await Promise.all(ids.map((id) => getRun(db, id)));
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

  for (const p of procs) p.child.kill('SIGTERM');
  await sleep(3000);
  removeSandboxes((owner) => owner.startsWith('load-'));

  const report = {
    at: new Date().toISOString(),
    machine: {
      os: type(),
      cpus: cpus().length,
      cpu: cpus()[0]?.model,
      memGb: Math.round(totalmem() / 2 ** 30),
    },
    setup: {
      workers,
      concurrency,
      slots,
      modelLatencyMs: Number(args['latency-ms']),
      modelCallsPerTurn: bench.steps.llm,
      toolCallsPerTurn: bench.steps.tools,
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
  const out = args.out ?? join(bench.work, 'load.json');
  await writeFile(out, JSON.stringify(report, null, 2));
  log(`report: ${out}`);
  await pool.end();
  process.exit(0);
}

await main();
