import { Queue } from 'bullmq';
import { Redis } from 'ioredis';

export const PUBLISH_QUEUE = 'publish';

export type PublishJobData = { sessionId: string; turn: number; openPullRequest: boolean };

export function createRedis(url = process.env.REDIS_URL ?? 'redis://localhost:6379') {
  return new Redis(url, { maxRetriesPerRequest: null });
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
