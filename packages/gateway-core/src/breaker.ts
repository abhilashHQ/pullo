import { systemClock, type Clock } from './clock.ts';

export type BreakerState = 'closed' | 'open' | 'half_open';

/**
 * Per-lane circuit breaker. Opens after `consecutive` failures in a row, or when more than
 * `ratio` of the last `window` calls failed and all of them landed within `windowMs`. After
 * `openMs` one probe goes through; its outcome closes or reopens the breaker.
 */
export class Breaker {
  readonly #clock: Clock;
  readonly #consecutive: number;
  readonly #window: number;
  readonly #windowMs: number;
  readonly #ratio: number;
  readonly #openMs: number;
  #state: 'closed' | 'open' = 'closed';
  #failuresInRow = 0;
  #outcomes: { at: number; ok: boolean }[] = [];
  #openedAt = 0;
  #probeAt: number | undefined;

  constructor(
    opts: {
      clock?: Clock;
      consecutive?: number;
      window?: number;
      windowMs?: number;
      ratio?: number;
      openMs?: number;
    } = {},
  ) {
    this.#clock = opts.clock ?? systemClock;
    this.#consecutive = opts.consecutive ?? 5;
    this.#window = opts.window ?? 20;
    this.#windowMs = opts.windowMs ?? 30_000;
    this.#ratio = opts.ratio ?? 0.5;
    this.#openMs = opts.openMs ?? 15_000;
  }

  get state(): BreakerState {
    if (this.#state === 'closed') return 'closed';
    return this.#clock() - this.#openedAt >= this.#openMs ? 'half_open' : 'open';
  }

  /**
   * Whether a call may go to the lane now. In half-open this hands out the single probe, so call
   * it only when actually dispatching. A probe that never reports is replaced after openMs.
   */
  allow(): boolean {
    const state = this.state;
    if (state === 'closed') return true;
    if (state === 'open') return false;
    const now = this.#clock();
    if (this.#probeAt !== undefined && now - this.#probeAt < this.#openMs) return false;
    this.#probeAt = now;
    return true;
  }

  onSuccess(): void {
    const state = this.state;
    if (state === 'open') return;
    if (state === 'half_open') {
      this.#close();
      return;
    }
    this.#failuresInRow = 0;
    this.#record(true);
  }

  onFailure(): void {
    const state = this.state;
    if (state === 'open') return;
    if (state === 'half_open') {
      this.#open();
      return;
    }
    this.#failuresInRow++;
    this.#record(false);
    if (this.#failuresInRow >= this.#consecutive || this.#ratioTripped()) this.#open();
  }

  #record(ok: boolean): void {
    this.#outcomes.push({ at: this.#clock(), ok });
    if (this.#outcomes.length > this.#window) this.#outcomes.shift();
  }

  #ratioTripped(): boolean {
    if (this.#outcomes.length < this.#window) return false;
    if (this.#clock() - this.#outcomes[0]!.at > this.#windowMs) return false;
    const failures = this.#outcomes.filter((o) => !o.ok).length;
    return failures / this.#outcomes.length > this.#ratio;
  }

  #open(): void {
    this.#state = 'open';
    this.#openedAt = this.#clock();
    this.#probeAt = undefined;
  }

  #close(): void {
    this.#state = 'closed';
    this.#failuresInRow = 0;
    this.#outcomes = [];
    this.#probeAt = undefined;
  }
}
