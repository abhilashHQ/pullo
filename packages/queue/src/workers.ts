import type { Redis } from 'ioredis';

/** How long a worker counts as alive after its last beat. Beats come every third of this. */
export const WORKER_TTL_MS = 30_000;

// Pre-rename prefix on purpose: workers and the fleet controller deploy separately.
const workerKey = (id: string) => `pullo:worker:${id}`;

export async function markWorkerAlive(redis: Redis, id: string, ttlMs = WORKER_TTL_MS) {
  await redis.set(workerKey(id), String(Date.now()), 'PX', ttlMs);
}

export async function workerAlive(redis: Redis, id: string): Promise<boolean> {
  return (await redis.exists(workerKey(id))) === 1;
}

export async function markWorkerGone(redis: Redis, id: string) {
  await redis.del(workerKey(id));
}
