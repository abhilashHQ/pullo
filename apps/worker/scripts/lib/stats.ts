import type { RunStatus } from '@pullo/db';

export const TERMINAL = new Set<RunStatus>(['succeeded', 'failed', 'error', 'cancelled']);

export type StatusCount = { status: RunStatus; count: number };

export function formatProgress(offered: number, rows: StatusCount[]): string {
  let queued = 0;
  let running = 0;
  let finished = 0;
  let failed = 0;
  for (const { status, count } of rows) {
    if (status === 'queued') queued += count;
    if (status === 'running') running += count;
    if (TERMINAL.has(status)) finished += count;
    if (status === 'failed' || status === 'error') failed += count;
  }
  return `progress: offered=${offered} queued=${queued} running=${running} finished=${finished} failed=${failed}`;
}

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

export type TurnSample = {
  createdAt: number;
  startedAt: number | null;
  finishedAt: number | null;
  status: string;
  phases: Record<string, number>;
};

export type StepSummary = {
  /** The rate asked for. */
  rate: number;
  /** The rate that arrived: arrivals over the step's length. Poisson drifts from `rate`. */
  arrivalRate: number;
  arrivals: number;
  finished: number;
  succeeded: number;
  /** Turns finished per second, measured over the span from first arrival to last finish. */
  throughput: number;
  queueWait: { p50: number; p95: number; p99: number };
  latency: { p50: number; p95: number; p99: number };
  /** Mean busy time per turn, from claim to finish. */
  serviceS: number;
  /** Offered load over capacity: arrival rate x service time / slots. Over 1, the queue grows. */
  utilization: number;
  phases: Record<string, number>;
};

const seconds = (ms: number) => ms / 1000;

export function summarize(
  rate: number,
  stepS: number,
  slots: number,
  turns: TurnSample[],
): StepSummary {
  const done = turns.filter((t) => t.finishedAt !== null && t.startedAt !== null);
  const waits = turns
    .filter((t) => t.startedAt !== null)
    .map((t) => seconds(t.startedAt! - t.createdAt));
  const latencies = done.map((t) => seconds(t.finishedAt! - t.createdAt));
  const service = done.map((t) => seconds(t.finishedAt! - t.startedAt!));
  const first = Math.min(...turns.map((t) => t.createdAt));
  const last = Math.max(...done.map((t) => t.finishedAt!));
  const names = [...new Set(done.flatMap((t) => Object.keys(t.phases)))];
  const serviceS = mean(service);
  const arrivalRate = turns.length / stepS;
  return {
    rate,
    arrivalRate,
    arrivals: turns.length,
    finished: done.length,
    succeeded: done.filter((t) => t.status === 'succeeded').length,
    throughput: done.length > 0 ? done.length / seconds(last - first) : 0,
    queueWait: {
      p50: percentile(waits, 50),
      p95: percentile(waits, 95),
      p99: percentile(waits, 99),
    },
    latency: {
      p50: percentile(latencies, 50),
      p95: percentile(latencies, 95),
      p99: percentile(latencies, 99),
    },
    serviceS,
    utilization: (arrivalRate * serviceS) / slots,
    phases: Object.fromEntries(
      names.map((n) => [
        n,
        percentile(
          done.map((t) => seconds(t.phases[n] ?? 0)),
          50,
        ),
      ]),
    ),
  };
}
