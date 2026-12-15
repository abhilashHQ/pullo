import { createHash } from 'node:crypto';

/** Nearest-rank percentile; NaN for no samples. */
export function percentile(xs: number[], p: number): number {
  if (xs.length === 0) return NaN;
  const sorted = [...xs].sort((a, b) => a - b);
  return sorted[
    Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))
  ]!;
}

export const mean = (xs: number[]) =>
  xs.length === 0 ? NaN : xs.reduce((a, b) => a + b, 0) / xs.length;

/**
 * Arrival times (ms from the step's start) of a Poisson process at `rate` per second: exponential
 * gaps, so arrivals bunch up the way real users do. Open loop: they don't wait for earlier turns,
 * which is what exposes queueing delay that a fixed pool of clients would hide.
 */
export function poissonArrivals(rate: number, durationMs: number, random = Math.random): number[] {
  if (rate <= 0) return [];
  const out: number[] = [];
  for (let t = 0; ;) {
    t += (-Math.log(1 - random()) / rate) * 1000;
    if (t >= durationMs) return out;
    out.push(t);
  }
}

export function seededRandom(seed: number): () => number {
  // Mulberry32 keeps the stream reproducible with 32-bit integer arithmetic.
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let value = Math.imul(seed ^ (seed >>> 15), seed | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 2 ** 32;
  };
}

/** A 32-bit seed derived from any string, for independent reproducible streams. */
export const seedOf = (key: string) => createHash('sha256').update(key).digest().readUInt32LE();

export type TenantSpec = { tenant: string; rate: number; startMs: number; endMs: number };

export function tenantArrivals(specs: TenantSpec[], seed: number) {
  const arrivals: { atMs: number; tenant: string }[] = [];
  for (const { tenant, rate, startMs, endMs } of specs) {
    for (const offset of poissonArrivals(
      rate,
      endMs - startMs,
      seededRandom(seedOf(`${seed}:${tenant}`)),
    )) {
      arrivals.push({ atMs: startMs + offset, tenant });
    }
  }
  return arrivals.sort((a, b) => a.atMs - b.atMs);
}
