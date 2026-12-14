/**
 * Chaos run for durable turns: real worker processes, real Postgres, Redis and Docker sandboxes,
 * a scripted model with real latency, and a SIGKILL to a random busy worker every few seconds.
 * Every turn has to finish with the right diff, verified, with a gapless journal and no step
 * journaled twice.
 *
 *   node --env-file=../../.env scripts/chaos.ts [--runs 12] [--workers 3] [--kill-every 4000]
 *
 * Uses database pullo_chaos in the bench Postgres (5433) and Redis db 5, so a dev worker never
 * sees its jobs. Needs the pullo-sandbox image and Redis on REDIS_URL.
 */
import { parseArgs } from 'node:util';
import { createDb, createDefaultTenantSession, getRunGlobal, readJournal, type Run } from '@pullo/db';
import { createRedis, createRunsQueue, enqueueRun } from '@pullo/queue';
import {
  fixScript,
  logger,
  prepareBench,
  removeSandboxes,
  sandboxes,
  sleep,
  spawnWorker,
  type Proc,
} from './lib/harness.ts';
import { percentile as pct } from './lib/stats.ts';

const { values: args } = parseArgs({
  options: {
    runs: { type: 'string', default: '12' },
    workers: { type: 'string', default: '3' },
    concurrency: { type: 'string', default: '2' },
    'kill-every': { type: 'string', default: '4000' },
    'latency-ms': { type: 'string', default: '1200' },
    'lease-ms': { type: 'string', default: '5000' },
    'timeout-s': { type: 'string', default: '600' },
  },
});
const RUNS = Number(args.runs);
const WORKERS = Number(args.workers);
const KILL_EVERY = Number(args['kill-every']);
const LEASE_MS = Number(args['lease-ms']);
const log = logger('chaos');

async function main() {
  const bench = await prepareBench({ name: 'pullo_chaos', redisDb: 5, script: fixScript() });
  const { repoUrl } = bench;
  log(`work dir ${bench.work}`);
  const { db, pool } = createDb(bench.dbUrl);
  const redis = createRedis(bench.redisUrl);
  const queue = createRunsQueue(redis);

  let generation = 0;
  const spawn = (): Proc =>
    spawnWorker(bench, `chaos-w${++generation}`, {
      concurrency: Number(args.concurrency),
      latencyMs: Number(args['latency-ms']),
      leaseMs: LEASE_MS,
    });

  const started = Date.now();
  const runIds: string[] = [];
  for (let i = 0; i < RUNS; i++) {
    const { run } = await createDefaultTenantSession(db, {
      mode: 'auto',
      repoUrl,
      message: `Make the tests pass (${i + 1}).`,
      testCommand: 'node --test',
    });
    await enqueueRun(queue, run.id, 0);
    runIds.push(run.id);
  }
  log(`queued ${RUNS} turns; starting ${WORKERS} workers x ${args.concurrency}`);
  let workers = Array.from({ length: WORKERS }, spawn);

  type Kill = { at: number; worker: string; held: { id: string; attempt: number }[] };
  const kills: Kill[] = [];
  const terminal = (r: Run | undefined) =>
    !!r && ['succeeded', 'failed', 'error', 'cancelled'].includes(r.status);
  const deadline = started + Number(args['timeout-s']) * 1000;

  let lastKill = Date.now();
  while (Date.now() < deadline) {
    const runs = await Promise.all(runIds.map((id) => getRunGlobal(db, id)));
    const open = runs.filter((r) => !terminal(r));
    if (open.length === 0) break;

    if (Date.now() - lastKill >= KILL_EVERY) {
      const busy = workers.filter((w) =>
        runs.some((r) => r?.status === 'running' && r.workerId === w.id),
      );
      const victim = busy[Math.floor(Math.random() * busy.length)];
      if (victim) {
        const held = runs
          .filter((r) => r?.status === 'running' && r.workerId === victim.id)
          .map((r) => ({ id: r!.id, attempt: r!.attempt }));
        victim.child.kill('SIGKILL');
        kills.push({ at: Date.now(), worker: victim.id, held });
        log(`SIGKILL ${victim.id}, holding ${held.length} turn(s)`);
        workers = [...workers.filter((w) => w !== victim), spawn()];
      }
      lastKill = Date.now();
    }
    await sleep(250);
  }
  const wall = Date.now() - started;

  // correctness: every turn finished, verified, with the fix, and the journal tells one story
  const failures: string[] = [];
  const takeovers: number[] = [];
  let attemptsOver1 = 0;
  for (const id of runIds) {
    const run = await getRunGlobal(db, id);
    const journal = await readJournal(db, id);
    const short = id.slice(0, 8);
    if (run?.status !== 'succeeded')
      failures.push(`${short}: ${run?.status} ${run?.failureKind ?? ''}`);
    if (!run?.diff?.includes('+  return a + b;')) failures.push(`${short}: diff lacks the fix`);
    if (run?.verify?.exitCode !== 0) failures.push(`${short}: verify did not pass`);
    if (journal.some((row, i) => row.seq !== i)) failures.push(`${short}: journal has gaps`);
    const llm = journal.filter((r) => r.entry.kind === 'llm').length;
    const tools = journal.filter((r) => r.entry.kind === 'tool').length;
    if (llm !== bench.steps.llm || tools !== bench.steps.tools) {
      failures.push(`${short}: journal has ${llm} model and ${tools} tool steps`);
    }
    if ((run?.attempt ?? 0) > 1) attemptsOver1++;
  }

  // recovery: from a kill to the first step a new attempt journaled for each turn it held
  for (const kill of kills) {
    for (const held of kill.held) {
      const next = (await readJournal(db, held.id)).find(
        (row) => row.attempt > held.attempt && row.createdAt.getTime() > kill.at,
      );
      if (next) takeovers.push(next.createdAt.getTime() - kill.at);
    }
  }

  // killed workers leave their sandboxes behind; live workers' janitors should reap them once the
  // dead worker's liveness key expires
  const killed = new Set(kills.map((k) => k.worker));
  const reapStarted = Date.now();
  let leftByKilled = sandboxes().filter((b) => killed.has(b.owner)).length;
  while (leftByKilled > 0 && Date.now() - reapStarted < 90_000) {
    await sleep(2000);
    leftByKilled = sandboxes().filter((b) => killed.has(b.owner)).length;
  }
  const reapWaitS = Math.round((Date.now() - reapStarted) / 1000);

  for (const w of workers) w.child.kill('SIGTERM');
  await sleep(3000);
  removeSandboxes((owner) => owner.startsWith('chaos-'));

  const interrupted = new Set(kills.flatMap((k) => k.held.map((h) => h.id))).size;
  const summary = {
    turns: RUNS,
    workers: WORKERS,
    concurrencyPerWorker: Number(args.concurrency),
    modelLatencyMs: Number(args['latency-ms']),
    leaseMs: LEASE_MS,
    kills: kills.length,
    turnsInterrupted: interrupted,
    turnsWithMoreThanOneAttempt: attemptsOver1,
    succeeded: RUNS - new Set(failures.map((f) => f.slice(0, 8))).size,
    failures,
    killToNextStepMs: {
      n: takeovers.length,
      p50: pct(takeovers, 50),
      p95: pct(takeovers, 95),
      max: Math.max(...takeovers),
    },
    sandboxesLeftByKilledWorkers: leftByKilled,
    secondsUntilKilledWorkersBoxesReaped: reapWaitS,
    wallSeconds: Math.round(wall / 1000),
  };
  console.log(JSON.stringify(summary, null, 2));

  await queue.close();
  await redis.quit();
  await pool.end();
  process.exit(failures.length ? 1 : 0);
}

await main();
