import { abandonRun, claimNext, createDb } from '@pullo/db';
import { createProvider, loadLLMConfig } from '@pullo/llm';
import { readFileSync } from 'node:fs';
import { githubApp } from '@pullo/github';
import {
  createRedis,
  drainRequested,
  markDrained,
  markWorkerAlive,
  markWorkerGone,
  PUBLISH_QUEUE,
  publishLive,
  type PublishJobData,
  WORKER_TTL_MS,
  workerAlive,
} from '@pullo/queue';
import { reapSandboxes } from '@pullo/sandbox';
import { gauge, meters, startTelemetry } from '@pullo/telemetry';
import { Worker } from 'bullmq';
import { createClaimLoop } from './claim-loop.ts';
import { loadEnv } from './env.ts';
import { fileAuth } from './codex.ts';
import { executeClaimed, REPO_ROOT, type ClaimedRun } from './execute.ts';
import { watchDrain } from './fleet.ts';
import { watchSpot } from './spot.ts';
import { listenForRuns } from './listen.ts';
import { dockerDepsImages, installCache } from './install-cache.ts';
import { sessionSandboxes } from './session-sandboxes.ts';
import { describeOutcome, shortId } from './log.ts';
import { handlePublish } from './publish-job.ts';
import type { RunConfig } from './types.ts';

const telemetry = startTelemetry('pullo-worker');
const env = loadEnv();
const { db, pool } = createDb(env.DATABASE_URL);
const connection = createRedis(env.REDIS_URL);
const publisher = createRedis(env.REDIS_URL);

const cache = env.INSTALL_CACHE_DIR
  ? installCache({
      dir: env.INSTALL_CACHE_DIR,
      maxBytes: env.INSTALL_CACHE_MAX_MB * 1024 * 1024,
      images: dockerDepsImages(REPO_ROOT),
      log: (line) => console.log(line),
    })
  : null;

const github =
  env.GITHUB_APP_ID && env.GITHUB_APP_PRIVATE_KEY_PATH
    ? githubApp({
        appId: env.GITHUB_APP_ID,
        privateKey: readFileSync(env.GITHUB_APP_PRIVATE_KEY_PATH, 'utf8'),
      })
    : undefined;

const sessions = sessionSandboxes({
  max: env.SESSION_SANDBOXES_MAX,
  idleMs: env.SESSION_SANDBOX_IDLE_MS,
  log: (line) => console.log(line),
});

const createLLM = (config: RunConfig) =>
  createProvider(
    loadLLMConfig({
      ...process.env,
      ...(config.provider ? { LLM_PROVIDER: config.provider } : {}),
      ...(config.model ? { LLM_MODEL: config.model } : {}),
    }),
  );

// sandboxes are labelled with their worker; a worker that stops beating (killed, crashed, lost its
// machine) leaves boxes nobody will use again, and any worker's janitor removes them
const beat = () =>
  markWorkerAlive(publisher, env.WORKER_ID).catch((err: unknown) =>
    console.error('worker heartbeat failed', err),
  );
await beat();
const beatTimer = setInterval(() => void beat(), WORKER_TTL_MS / 3);

async function janitor() {
  try {
    const reaped = await reapSandboxes({
      isOwnerAlive: (owner) => owner === env.WORKER_ID || workerAlive(publisher, owner),
    });
    for (const { id, reason, error } of reaped) {
      console.log(
        error
          ? `janitor: could not remove sandbox ${id.slice(0, 12)} (${reason}): ${error}`
          : `janitor: removed sandbox ${id.slice(0, 12)} (${reason})`,
      );
    }
  } catch (err) {
    console.error('janitor failed', err);
  }
}

await janitor();
const janitorTimer = setInterval(() => void janitor(), env.JANITOR_INTERVAL_MS);

const evacuation = new AbortController();
const loop = createClaimLoop({
  slots: env.WORKER_CONCURRENCY,
  claim: () =>
    claimNext(db, env.WORKER_ID, {
      leaseMs: env.LEASE_MS,
      policy: env.SCHED_POLICY,
      onTiming: ({ outcome, totalMs, lockWaitMs }) => {
        meters().claimDuration.record(totalMs / 1000, { outcome });
        meters().claimLockWait.record(lockWaitMs / 1000, { outcome });
        console.log(
          `claim ${outcome} total=${totalMs.toFixed(1)}ms lock=${lockWaitMs.toFixed(1)}ms`,
        );
      },
    }),
  run: runClaimed,
  onLateClaim: ({ run, attempt }) => abandonRun(db, run.id, attempt),
  signal: evacuation.signal,
  pollMs: 2000,
  log: (line) => console.error(line),
});
const stopListening = listenForRuns({
  url: env.LISTEN_DATABASE_URL ?? env.DATABASE_URL_UNPOOLED ?? env.DATABASE_URL,
  onWake: loop.wake,
  log: (line) => console.error(line),
});

const stopDrain = watchDrain({
  worker: loop,
  drainRequested: () => drainRequested(publisher, env.WORKER_ID),
  markDrained: () => markDrained(publisher, env.WORKER_ID),
  busy: loop.busy,
  evacuate: evacuation.signal,
  log: (line) => console.log(line),
});
const stopSpot =
  env.SPOT_INTERRUPTION_POLL === '1'
    ? watchSpot({ worker: loop, evacuate: evacuation, log: (line) => console.log(line) })
    : undefined;

async function runClaimed(claimed: ClaimedRun) {
  const id = shortId(claimed.run.id);
  const started = performance.now();
  console.log(`run ${id} started (${claimed.run.id})`);
  const outcome = await executeClaimed(
    {
      db,
      workerId: env.WORKER_ID,
      sandboxImage: env.SANDBOX_IMAGE,
      sandboxRuntime: env.SANDBOX_RUNTIME,
      evacuate: evacuation.signal,
      createLLM,
      allowFileRepos: env.ALLOW_FILE_REPOS,
      tokenBudget: env.TOKEN_BUDGET,
      leaseMs: env.LEASE_MS,
      approvalTimeoutMs: env.APPROVAL_TIMEOUT_MS,
      log: (line) => console.log(line),
      live: (runId, message) => publishLive(publisher, runId, message),
      ...(cache ? { installCache: cache } : {}),
      sessions,
      ...(github ? { github } : {}),
      codexAuth: fileAuth(env.CODEX_AUTH_PATH),
      ...(env.CODEX_MODEL ? { codexModel: env.CODEX_MODEL } : {}),
    },
    claimed,
  );
  const secs = ((performance.now() - started) / 1000).toFixed(1);
  console.log(`run ${id} ${describeOutcome(outcome)} in ${secs}s`);
  return outcome;
}

const publishWorker = new Worker<PublishJobData>(
  PUBLISH_QUEUE,
  (job) =>
    handlePublish(
      {
        db,
        createLLM,
        allowFileRepos: env.ALLOW_FILE_REPOS,
        log: (line) => console.log(line),
        ...(github ? { github } : {}),
      },
      job.data,
    ),
  { connection, concurrency: 1 },
);

console.log(
  `pullo worker ${env.WORKER_ID} ready (concurrency ${env.WORKER_CONCURRENCY}, image ${env.SANDBOX_IMAGE}, github app ${github ? 'on' : 'off'})`,
);

gauge('pullo.worker.slots.busy', 'Slots reserved for claims and active turns', (observe) =>
  observe(loop.busy(), { worker: env.WORKER_ID }),
);
gauge('pullo.worker.slots', 'Turns this worker can run at once', (observe) =>
  observe(env.WORKER_CONCURRENCY, { worker: env.WORKER_ID }),
);
gauge('pullo.queue.depth', 'Runs eligible for a claim', async (observe) => {
  const { rows } = await pool.query<{ count: number }>(`
    select count(*)::int as count from runs
    where status = 'queued'
       or (status = 'running' and (lease_expires_at is null or lease_expires_at <= clock_timestamp()))
  `);
  observe(rows[0]!.count, { state: 'wait' });
});

async function shutdown(signal: string) {
  console.log(`${signal}: finishing active runs, then exiting`);
  clearInterval(janitorTimer);
  stopDrain();
  stopSpot?.();
  await loop.pause();
  await stopListening();
  await loop.stop();
  // Publishing also uses the pool, so finish any active publish before closing it.
  await publishWorker.pause();
  await sessions.clear();
  clearInterval(beatTimer);
  await markWorkerGone(publisher, env.WORKER_ID).catch(() => {});
  await pool.end();
  await publishWorker.close();
  await connection.quit();
  await publisher.quit();
  await telemetry.shutdown().catch(() => {});
  process.exit(0);
}

process.once('SIGINT', () => void shutdown('SIGINT'));
process.once('SIGTERM', () => void shutdown('SIGTERM'));
