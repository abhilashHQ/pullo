import type { RunStatus } from '@pullo/db';
import { mean, percentile } from '@pullo/stats';

export {
  mean,
  percentile,
  poissonArrivals,
  seededRandom,
  tenantArrivals,
  type TenantSpec,
} from '@pullo/stats';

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

export type TurnSample = {
  tenant?: string;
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

/** Times are milliseconds from run start. Drain activity after endMs is excluded. */
export function summarizeTenants(
  samples: TurnSample[],
  { endMs, slots }: { endMs: number; slots: number },
) {
  if (!Number.isFinite(endMs) || endMs <= 0) throw new Error('endMs must be positive');
  if (!Number.isSafeInteger(slots) || slots <= 0)
    throw new Error('slots must be a positive integer');
  const groups = new Map<string, { waits: number[]; censoredWaits: number[]; finished: number }>();
  let busyMs = 0;
  for (const { tenant, createdAt, startedAt, finishedAt } of samples) {
    if (createdAt > endMs) continue;
    if (!tenant) throw new Error('Tenant summary requires a tenant on every sample');
    let group = groups.get(tenant);
    if (!group) {
      group = { waits: [], censoredWaits: [], finished: 0 };
      groups.set(tenant, group);
    }
    if (startedAt === null || startedAt > endMs) {
      group.censoredWaits.push(seconds(endMs - createdAt));
      continue;
    }
    group.waits.push(seconds(startedAt - createdAt));
    if (finishedAt !== null && finishedAt <= endMs) group.finished++;
    busyMs += Math.min(finishedAt ?? endMs, endMs) - startedAt;
  }

  const summaries = Array.from(groups, ([tenant, { waits, censoredWaits, finished }]) => {
    const summary = {
      offered: waits.length + censoredWaits.length,
      started: waits.length,
      finished,
      censored: censoredWaits.length,
      queueWait: {
        p50: percentile(waits, 50),
        p95: percentile(waits, 95),
        p99: percentile(waits, 99),
      },
      censoredWaitP95: percentile([...waits, ...censoredWaits], 95),
      throughput: finished / seconds(endMs),
    };
    return [tenant, summary] as const;
  });
  return { tenants: Object.fromEntries(summaries), utilization: busyMs / (slots * endMs) };
}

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
