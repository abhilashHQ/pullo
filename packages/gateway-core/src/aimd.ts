import { systemClock, type Clock } from './clock.ts';

/**
 * Concurrency limit for one lane: additive increase on clean responses while the lane is near
 * its limit, multiplicative decrease on 429/503, never above the ceiling or below 1.
 */
export class Aimd {
  readonly #clock: Clock;
  readonly ceiling: number;
  readonly beta: number;
  #limit: number;
  #latencyMs: number;
  #decreasedAt = -Infinity;
  #pausedUntil = -Infinity;

  /** windowMs stands in for the latency window until the first success reports one. */
  constructor(opts: {
    ceiling: number;
    initial?: number;
    windowMs?: number;
    /** Multiplicative decrease factor; 0.8 keeps the sawtooth's mean near 90% of the limit. */
    beta?: number;
    clock?: Clock;
  }) {
    if (!(opts.ceiling >= 1)) throw new RangeError(`ceiling must be >= 1, got ${opts.ceiling}`);
    this.#clock = opts.clock ?? systemClock;
    this.ceiling = opts.ceiling;
    this.#limit = Math.min(Math.max(1, opts.initial ?? 4), opts.ceiling);
    this.#latencyMs = opts.windowMs ?? 1000;
    this.beta = opts.beta ?? 0.8;
    if (!(this.beta > 0 && this.beta < 1))
      throw new RangeError(`beta must be in (0, 1), got ${this.beta}`);
  }

  get limit(): number {
    return this.#limit;
  }

  /** When a Retry-After pause ends; in the past when not paused. */
  get pausedUntil(): number {
    return this.#pausedUntil;
  }

  canDispatch(inflight: number): boolean {
    return this.#clock() >= this.#pausedUntil && inflight < Math.floor(this.#limit);
  }

  /** inflight counts the calls in flight when this one finished, itself included. */
  onSuccess(inflight: number, latencyMs: number): void {
    this.#latencyMs = latencyMs;
    if (inflight >= this.#limit - 1) {
      this.#limit = Math.min(this.ceiling, this.#limit + 1 / this.#limit);
    }
  }

  /** Cuts by beta at most once per last observed latency, so one burst of errors cuts once. */
  onCongestion(): void {
    const now = this.#clock();
    if (now - this.#decreasedAt < this.#latencyMs) return;
    this.#decreasedAt = now;
    this.#limit = Math.max(1, this.#limit * this.beta);
  }

  pauseFor(ms: number): void {
    this.#pausedUntil = Math.max(this.#pausedUntil, this.#clock() + ms);
  }
}
