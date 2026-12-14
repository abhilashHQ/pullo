import { createDb } from '@pullo/db';
import { createProvider, loadLLMConfig } from '@pullo/llm';
import { readFileSync } from 'node:fs';
import { githubApp } from '@pullo/github';
import {
  createRedis,
  createRunsQueue,
  drainRequested,
  enqueueRun,
  markDrained,
  markWorkerAlive,
  markWorkerGone,
  PUBLISH_QUEUE,
  publishLive,
  RUNS_QUEUE,
  type PublishJobData,
  type RunJobData,
  WORKER_TTL_MS,
  workerAlive,
} from '@pullo/queue';
import { reapSandboxes } from '@pullo/sandbox';
import { gauge, startTelemetry } from '@pullo/telemetry';
import { Worker, type Job } from 'bullmq';
import { loadEnv } from './env.ts';
import { fileAuth } from './codex.ts';
import { executeRun, REPO_ROOT } from './execute.ts';
import { watchDrain } from './fleet.ts';
import { watchSpot } from './spot.ts';
import { reconcileRuns } from './reconcile.ts';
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

let busy = 0;
const evacuation = new AbortController();
const worker = new Worker<RunJobData>(
  RUNS_QUEUE,
  async (job) => {
    busy++;
    try {
      return await runJob(job);
    } finally {
      busy--;
    }
  },
  { connection, concurrency: env.WORKER_CONCURRENCY },
);

const pausable = { pause: () => worker.pause(true), resume: () => worker.resume() };
const stopDrain = watchDrain({
  worker: pausable,
  drainRequested: () => drainRequested(publisher, env.WORKER_ID),
  markDrained: () => markDrained(publisher, env.WORKER_ID),
  busy: () => busy,
  evacuate: evacuation.signal,
  log: (line) => console.log(line),
});
const stopSpot =
  env.SPOT_INTERRUPTION_POLL === '1'
    ? watchSpot({ worker: pausable, evacuate: evacuation, log: (line) => console.log(line) })
    : undefined;

async function runJob(job: Job<RunJobData>) {
  if (typeof job.data?.runId !== 'string') {
    console.error(`job ${job.id}: skipped, no run id in its data`);
    return { kind: 'skipped' };
  }
  const id = shortId(job.data.runId);
  const started = performance.now();
  console.log(`run ${id} started (${job.data.runId})`);
  const outcome = await executeRun(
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
    job.data.runId,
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

worker.on('failed', (job, err) => {
  console.error(`run ${job?.data.runId}: job failed`, err);
});

console.log(
  `pullo worker ${env.WORKER_ID} ready (concurrency ${env.WORKER_CONCURRENCY}, image ${env.SANDBOX_IMAGE}, github app ${github ? 'on' : 'off'})`,
);

const runsQueue = createRunsQueue(publisher);

gauge('pullo.worker.slots.busy', 'Turns this worker is running now', (observe) =>
  observe(busy, { worker: env.WORKER_ID }),
);
gauge('pullo.worker.slots', 'Turns this worker can run at once', (observe) =>
  observe(env.WORKER_CONCURRENCY, { worker: env.WORKER_ID }),
);
gauge('pullo.queue.depth', 'Jobs in the runs queue by state', async (observe) => {
  const counts = await runsQueue.getJobCounts('wait', 'active', 'delayed', 'prioritized');
  for (const [state, n] of Object.entries(counts)) observe(n, { state });
});
let reconciling = false;
async function reconcile() {
  if (reconciling) return;
  reconciling = true;
  try {
    const out = await reconcileRuns(
      db,
      runsQueue,
      (id, attempt) => enqueueRun(runsQueue, id, attempt),
      { approvalTimeoutMs: env.APPROVAL_TIMEOUT_MS },
    );
    const say = (ids: string[], what: string) => {
      if (ids.length) console.log(`reconcile: ${what} ${ids.map(shortId).join(', ')}`);
    };
    say(out.requeued, 'requeued runs with no live job:');
    say(out.takenOver, 'taking over runs whose worker stopped heartbeating:');
    say(out.expired, 'denied approvals nobody answered:');
  } catch (err) {
    console.error('reconciling runs failed', err);
  } finally {
    reconciling = false;
  }
}
void reconcile();
const reconcileTimer = setInterval(() => void reconcile(), env.RECONCILE_INTERVAL_MS);

async function shutdown(signal: string) {
  console.log(`${signal}: finishing active runs, then exiting`);
  clearInterval(janitorTimer);
  clearInterval(reconcileTimer);
  clearInterval(beatTimer);
  stopDrain();
  stopSpot?.();
  await worker.close();
  await publishWorker.close();
  await runsQueue.close();
  await sessions.clear();
  await markWorkerGone(publisher, env.WORKER_ID).catch(() => {});
  await connection.quit();
  await publisher.quit();
  await pool.end();
  await telemetry.shutdown().catch(() => {});
  process.exit(0);
}

process.once('SIGINT', () => void shutdown('SIGINT'));
process.once('SIGTERM', () => void shutdown('SIGTERM'));
