import { Queue } from 'bullmq';
import { Redis } from 'ioredis';

export const RUNS_QUEUE = 'runs';

export type RunJobData = { runId: string };

export const PUBLISH_QUEUE = 'publish';

export type PublishJobData = { sessionId: string; turn: number; openPullRequest: boolean };

export function createRedis(url = process.env.REDIS_URL ?? 'redis://localhost:6379') {
  return new Redis(url, { maxRetriesPerRequest: null });
}

export function createRunsQueue(connection: Redis) {
  return new Queue<RunJobData>(RUNS_QUEUE, { connection });
}

/**
 * One job per attempt to claim: a run that suspends and resumes, or loses its worker, needs a new
 * job, and BullMQ ignores an add under the id of a job it still remembers. A job past the first
 * attempt continues work someone is already waiting on (a takeover, an approved call), so it goes
 * to the front of the line instead of behind turns that haven't started.
 */
export const runJobId = (runId: string, attempt: number) => `${runId}-${attempt}`;

export async function enqueueRun(
  queue: Queue<RunJobData>,
  runId: string,
  attempt = 0,
): Promise<void> {
  await queue.add(
    'run',
    { runId },
    {
      jobId: runJobId(runId, attempt),
      lifo: attempt > 0,
      removeOnComplete: { count: 1000 },
      removeOnFail: { count: 5000 },
    },
  );
}

export function createPublishQueue(connection: Redis) {
  return new Queue<PublishJobData>(PUBLISH_QUEUE, { connection });
}

export async function enqueuePublish(
  queue: Queue<PublishJobData>,
  data: PublishJobData,
): Promise<void> {
  await queue.add('publish', data, {
    jobId: `${data.sessionId}-${data.turn}-${data.openPullRequest ? 'pr' : 'push'}`,
    removeOnComplete: true,
    removeOnFail: true,
  });
}

export { markWorkerAlive, markWorkerGone, WORKER_TTL_MS, workerAlive } from './workers.ts';
export {
  LIVE_ENDED_TTL_SECONDS,
  LIVE_MAXLEN,
  LIVE_TTL_SECONDS,
  liveKey,
  publishLive,
  readLive,
  type LiveEntry,
  type LiveEvent,
  type LiveApproval,
  type LiveMessage,
  type LivePhase,
  type LiveRetry,
} from './live.ts';
export {
  cancelDrain,
  drainedKey,
  drainKey,
  drainRequested,
  FLEET_KEY_TTL_MS,
  isDrained,
  markDrained,
  requestDrain,
} from './fleet.ts';
