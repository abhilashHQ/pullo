import type { Fault, UpstreamConfig } from './config.ts';

/** The true concurrency limit at `t`: the last step at or before it. */
export function limitAt(steps: UpstreamConfig['concurrency'], t: number): number {
  let limit = steps[0]!.limit;
  for (const s of steps) if (s.atMs <= t) limit = s.limit;
  return limit;
}

/** The fault window covering `t`, if any. A later window wins over an earlier one. */
export function faultAt(faults: Fault[], t: number): Fault | undefined {
  let found: Fault | undefined;
  for (const f of faults) if (t >= f.startMs && t < f.endMs) found = f;
  return found;
}

/**
 * Tokens per minute as a bucket of `capacity` tokens refilling at `perMs`. A request takes its
 * tokens up front or is refused with how long until there is room, which becomes Retry-After.
 */
export class TokenBucket {
  readonly capacity: number;
  readonly perMs: number;
  private tokens: number;
  private last: number;

  constructor(capacity: number, perMs: number, now: number) {
    this.capacity = capacity;
    this.perMs = perMs;
    this.tokens = capacity;
    this.last = now;
  }

  static perMinute(tpm: number, windowMs: number, now: number): TokenBucket {
    return new TokenBucket((tpm * windowMs) / 60_000, tpm / 60_000, now);
  }

  private refill(now: number) {
    this.tokens = Math.min(this.capacity, this.tokens + Math.max(0, now - this.last) * this.perMs);
    this.last = now;
  }

  /** Takes `n` tokens and returns 0, or returns the ms until `n` would fit. */
  take(n: number, now: number): number {
    this.refill(now);
    const need = Math.min(n, this.capacity);
    if (this.tokens >= need) {
      this.tokens -= need;
      return 0;
    }
    return Math.ceil((need - this.tokens) / this.perMs);
  }

  level(now: number): number {
    this.refill(now);
    return this.tokens;
  }
}
