import { mean, percentile } from '@pullo/stats';
import type { ExperimentConfig } from './config.ts';
import { limitAt } from './limits.ts';
import type { UpstreamRecord } from './upstream.ts';

/** One logical model call as the harness saw it. Times are ms on the bench clock. */
export type CallRecord = {
  call: string;
  turn: string;
  tenant: string;
  k: number;
  enqueuedAt: number;
  endAt: number;
  ok: boolean;
  /** Bench clock time the successful try was admitted upstream. */
  admittedAt?: number;
  /** Upstream service time of the successful try. */
  serviceMs?: number;
  /** Enqueue to admission upstream; for a failed call, enqueue to failure (censored). */
  waitMs: number;
  censored: boolean;
  firstByteMs?: number;
  latencyMs: number;
  /**
   * Tries as the client saw them: direct, the provider calls inside withRetry; gateway, 1 plus
   * each `retry` and `failover` event. The gateway count overshoots by one on a `breaker_open`
   * failover that never tried the old lane, so use `upstreamTries` for exact numbers.
   */
  tries: number;
  /** Requests carrying this call's marker that reached an upstream, on any lane. */
  upstreamTries: number;
  failover: boolean;
  servedBy?: string;
  queueMs?: number;
  errorKind?: string;
  errorStatus?: number;
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
};

export type TurnRecord = {
  turn: string;
  tenant: string;
  arrivedAt: number;
  endAt: number;
  calls: number;
  planned: number;
  ok: boolean;
};

/** Joins each call with the upstream request that served it, through the call marker. */
export function joinCalls(
  calls: Omit<CallRecord, 'admittedAt' | 'serviceMs' | 'waitMs' | 'censored' | 'upstreamTries'>[],
  upstream: UpstreamRecord[],
): CallRecord[] {
  const served = new Map<string, UpstreamRecord>();
  const tries = new Map<string, number>();
  for (const r of upstream) {
    if (!r.call) continue;
    tries.set(r.call, (tries.get(r.call) ?? 0) + 1);
    if (r.outcome === 'ok' && r.admittedAt !== undefined) served.set(r.call, r);
  }
  return calls.map((raw) => {
    const c = { ...raw, upstreamTries: tries.get(raw.call) ?? 0 };
    const r = c.ok ? served.get(c.call) : undefined;
    if (r && r.admittedAt !== undefined && r.endAt !== undefined) {
      return {
        ...c,
        admittedAt: r.admittedAt,
        serviceMs: r.endAt - r.admittedAt,
        waitMs: Math.max(0, r.admittedAt - c.enqueuedAt),
        censored: false,
      };
    }
    return { ...c, waitMs: c.endAt - c.enqueuedAt, censored: true };
  });
}

const p = (xs: number[]) => ({
  n: xs.length,
  p50: percentile(xs, 50),
  p95: percentile(xs, 95),
  p99: percentile(xs, 99),
});

const inWindow = (t: number, w?: [number, number]) => !w || (t >= w[0] && t < w[1]);

export function tenantSummary(calls: CallRecord[], turns: TurnRecord[], window?: [number, number]) {
  const names = [...new Set([...calls.map((c) => c.tenant), ...turns.map((t) => t.tenant)])];
  return Object.fromEntries(
    names.sort().map((tenant) => {
      const cs = calls.filter((c) => c.tenant === tenant && inWindow(c.enqueuedAt, window));
      const ts = turns.filter((t) => t.tenant === tenant && inWindow(t.arrivedAt, window));
      return [
        tenant,
        {
          calls: cs.length,
          callsOk: cs.filter((c) => c.ok).length,
          wait: p(cs.map((c) => c.waitMs)),
          censored: cs.filter((c) => c.censored).length,
          firstByte: p(cs.flatMap((c) => (c.firstByteMs !== undefined ? [c.firstByteMs] : []))),
          latency: p(cs.map((c) => c.latencyMs)),
          meanTries: mean(cs.map((c) => c.tries)),
          meanUpstreamTries: mean(cs.map((c) => c.upstreamTries)),
          turns: ts.length,
          turnsOk: ts.filter((t) => t.ok).length,
          turnLatency: p(ts.filter((t) => t.ok).map((t) => t.endAt - t.arrivedAt)),
        },
      ];
    }),
  );
}

/** Mean upstream service time of served calls, admission to last byte. */
export function serviceTime(calls: CallRecord[]) {
  const xs = calls.flatMap((c) => (c.serviceMs !== undefined ? [c.serviceMs] : []));
  return { mean: mean(xs), p50: percentile(xs, 50), p95: percentile(xs, 95) };
}

/** Upstream requests (all outcomes, resets included) per logical call started in the window. */
export function amplification(
  calls: CallRecord[],
  upstream: UpstreamRecord[],
  [a, b]: [number, number],
) {
  const logical = calls.filter((c) => c.enqueuedAt >= a && c.enqueuedAt < b).length;
  const byUpstream: Record<string, Record<string, number>> = {};
  let total = 0;
  for (const r of upstream) {
    if (r.at < a || r.at >= b) continue;
    total++;
    const counts = (byUpstream[r.upstream] ??= {});
    counts[r.outcome] = (counts[r.outcome] ?? 0) + 1;
    counts.requests = (counts.requests ?? 0) + 1;
  }
  return {
    logicalCalls: logical,
    upstreamRequests: total,
    perCall: logical > 0 ? total / logical : NaN,
    perCallByUpstream: Object.fromEntries(
      Object.entries(byUpstream).map(([name, c]) => [
        name,
        logical > 0 ? c.requests! / logical : NaN,
      ]),
    ),
    byUpstream,
  };
}

/** Time-averaged admitted concurrency over a window, from admission/end intervals. */
export function meanConcurrency(records: UpstreamRecord[], [a, b]: [number, number]) {
  let busy = 0;
  for (const r of records) {
    if (r.admittedAt === undefined) continue;
    const end = r.endAt ?? b;
    busy += Math.max(0, Math.min(end, b) - Math.max(r.admittedAt, a));
  }
  return busy / (b - a);
}

/** Concurrency against the true limit and the 429 rate in each steady-state window. */
export function aimdWindows(
  config: ExperimentConfig,
  upstream: UpstreamRecord[],
  windows: [number, number][],
) {
  const primary = config.upstreams.find((u) => u.name === config.chain[0])!;
  const records = upstream.filter((r) => r.upstream === primary.name);
  return windows.map(([a, b]) => {
    const trueLimit = limitAt(primary.concurrency, a);
    const inside = records.filter((r) => r.at >= a && r.at < b);
    const limited = inside.filter(
      (r) => r.outcome === 'rate_limit_concurrency' || r.outcome === 'rate_limit_tpm',
    ).length;
    const concurrency = meanConcurrency(records, [a, b]);
    const served = records.filter(
      (r) => r.outcome === 'ok' && r.endAt !== undefined && r.endAt >= a && r.endAt < b,
    ).length;
    return {
      window: [a, b] as [number, number],
      trueLimit,
      meanConcurrency: concurrency,
      ratio: concurrency / trueLimit,
      requests: inside.length,
      rateLimited: limited,
      rate429: inside.length > 0 ? limited / inside.length : 0,
      servedPerS: served / ((b - a) / 1000),
    };
  });
}

/** One `GET /v1/lanes` answer from one gateway replica. */
export type LaneSample = {
  t: number;
  replica: number;
  lanes: {
    name: string;
    limit: number;
    inflight: number;
    paused: boolean;
    pausedForMs: number;
    breaker: string;
    queued: number;
  }[];
};

/**
 * The lane's AIMD limit summed over replicas at `t`, from each replica's latest sample at or
 * before it. Undefined until every replica has answered once.
 */
export function gatewayLimitAt(samples: LaneSample[], lane: string, t: number) {
  const latest = new Map<number, number>();
  for (const s of samples) {
    if (s.t > t) break;
    const found = s.lanes.find((l) => l.name === lane);
    if (found) latest.set(s.replica, found.limit);
  }
  const replicas = new Set(samples.map((s) => s.replica));
  if (latest.size === 0 || latest.size < replicas.size) return undefined;
  return [...latest.values()].reduce((a, b) => a + b, 0);
}

/**
 * Admitted concurrency, the true limit and the gateway's lane limit (when sampled) over the run,
 * the data for the AIMD plot.
 */
export function concurrencySeries(
  config: ExperimentConfig,
  upstream: UpstreamRecord[],
  endMs: number,
  lanes: LaneSample[] = [],
  points = 200,
) {
  const primary = config.upstreams.find((u) => u.name === config.chain[0])!;
  const records = upstream.filter((r) => r.upstream === primary.name);
  const step = endMs / points;
  return Array.from({ length: points }, (_, i) => {
    const a = i * step;
    const gatewayLimit = gatewayLimitAt(lanes, primary.name, a + step);
    return {
      t: Math.round(a),
      trueLimit: limitAt(primary.concurrency, a),
      ...(gatewayLimit !== undefined ? { gatewayLimit } : {}),
      concurrency: meanConcurrency(records, [a, a + step]),
      rateLimited: records.filter(
        (r) => r.at >= a && r.at < a + step && r.outcome.startsWith('rate_limit'),
      ).length,
    };
  });
}

/** Each tenant's share of served tokens (prompt plus output) admitted in the window. */
export function tokenShares(upstream: UpstreamRecord[], window: [number, number]) {
  const tokens: Record<string, number> = {};
  let total = 0;
  for (const r of upstream) {
    if (r.outcome !== 'ok' || !r.tenant || r.admittedAt === undefined) continue;
    if (!inWindow(r.admittedAt, window)) continue;
    const n = (r.promptTokens ?? 0) + (r.outputTokens ?? 0);
    tokens[r.tenant] = (tokens[r.tenant] ?? 0) + n;
    total += n;
  }
  return Object.fromEntries(
    Object.entries(tokens)
      .sort(([x], [y]) => x.localeCompare(y))
      .map(([t, n]) => [t, total > 0 ? n / total : 0]),
  );
}

export type RunData = {
  config: ExperimentConfig;
  calls: CallRecord[];
  turns: TurnRecord[];
  upstream: UpstreamRecord[];
  lanes?: LaneSample[];
};

/** The tenant with the lowest offered rate: the one a noisy neighbour hurts. */
export const victimOf = (config: ExperimentConfig) =>
  [...config.tenants].sort((a, b) => a.rate - b.rate)[0]!.name;

/** The numbers each experiment's pass bar needs, plus the context around them. */
export function summarizeRun({ config, calls, turns, upstream, lanes = [] }: RunData) {
  const measure = config.windows.measure ?? [0, config.durationMs];
  const turnsOk = turns.filter((t) => t.ok).length;
  const base = {
    service: serviceTime(calls),
    tenants: tenantSummary(calls, turns, measure),
    turns: {
      total: turns.length,
      ok: turnsOk,
      success: turns.length ? turnsOk / turns.length : NaN,
    },
    calls: { total: calls.length, ok: calls.filter((c) => c.ok).length },
    failovers: calls.filter((c) => c.failover).length,
    cache: {
      prompt: upstream.reduce((s, r) => s + (r.outcome === 'ok' ? (r.promptTokens ?? 0) : 0), 0),
      cached: upstream.reduce((s, r) => s + (r.outcome === 'ok' ? (r.cachedTokens ?? 0) : 0), 0),
    },
    upstreamOutcomes: upstream.reduce<Record<string, number>>((acc, r) => {
      const key = `${r.upstream}:${r.outcome}`;
      acc[key] = (acc[key] ?? 0) + 1;
      return acc;
    }, {}),
  };
  switch (config.kind) {
    case 'noisy-neighbour': {
      const victim = victimOf(config);
      const victimCalls = calls.filter(
        (c) => c.tenant === victim && inWindow(c.enqueuedAt, measure),
      );
      return {
        ...base,
        kind: config.kind,
        victim,
        victimWaitP95: percentile(
          victimCalls.map((c) => c.waitMs),
          95,
        ),
        serviceMs: base.service.mean,
      };
    }
    case 'outage': {
      const storm = config.windows.storm ?? [0, config.durationMs];
      return {
        ...base,
        kind: config.kind,
        turnSuccess: base.turns.success,
        storm: amplification(calls, upstream, storm),
      };
    }
    case 'aimd':
      return {
        ...base,
        kind: config.kind,
        windows: aimdWindows(config, upstream, config.windows.steady ?? [[0, config.durationMs]]),
        series: concurrencySeries(config, upstream, config.durationMs, lanes),
      };
    case 'replicas':
      return { ...base, kind: config.kind, shares: tokenShares(upstream, measure) };
  }
}

export type RunSummary = ReturnType<typeof summarizeRun>;
