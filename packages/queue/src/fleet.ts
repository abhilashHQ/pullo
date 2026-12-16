import type { Redis } from 'ioredis';

/**
 * The fleet controller and the workers on sandbox hosts talk through two keys per worker. On a
 * host the worker id is the EC2 instance id. The controller sets `drain` when it wants a host
 * back; the worker stops claiming turns, and once it holds none it sets `drained`. Only then is
 * the host terminated, so our own scaling never cuts a turn off. The `pullo:` prefix predates the
 * rename and stays, so a controller and hosts on different versions still agree.
 */
export const drainKey = (workerId: string) => `pullo:fleet:drain:${workerId}`;
export const drainedKey = (workerId: string) => `pullo:fleet:drained:${workerId}`;

/** Both keys expire so a forgotten drain can't pin a host forever. */
export const FLEET_KEY_TTL_MS = 30 * 60_000;

export async function requestDrain(redis: Redis, workerId: string) {
  await redis.set(drainKey(workerId), String(Date.now()), 'PX', FLEET_KEY_TTL_MS);
}

export async function cancelDrain(redis: Redis, workerId: string) {
  await redis.del(drainKey(workerId), drainedKey(workerId));
}

export async function drainRequested(redis: Redis, workerId: string) {
  return (await redis.exists(drainKey(workerId))) === 1;
}

export async function markDrained(redis: Redis, workerId: string) {
  await redis.set(drainedKey(workerId), String(Date.now()), 'PX', FLEET_KEY_TTL_MS);
}

export async function isDrained(redis: Redis, workerId: string) {
  return (await redis.exists(drainedKey(workerId))) === 1;
}
