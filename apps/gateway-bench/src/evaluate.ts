import type { RunSummary } from './metrics.ts';

/** Pass bars from ADR 0019, fixed 2026-12-15 before any run. Not configurable on purpose. */
export const BARS = {
  noisyNeighbour: { gatewayMaxServiceMultiple: 1, directMinServiceMultiple: 5 },
  outage: { minTurnSuccess: 0.99 },
  aimd: { minThroughputRatio: 0.9, max429Rate: 0.05 },
  replicas: { maxShareDelta: 0.05 },
} as const;

/** Arm names the experiment files use and the evaluators look for. */
export const ARMS = {
  noisyNeighbour: { gateway: 'sfq', direct: 'direct' },
  outage: { failover: 'gateway-failover' },
  aimd: { gateway: 'gateway' },
  replicas: { one: 'replicas-1', two: 'replicas-2' },
} as const;

export type RunResult = { experiment: string; arm: string; seed: number; summary: RunSummary };

export type Check = {
  experiment: string;
  seed: number;
  bar: string;
  verdict: 'PASS' | 'FAIL' | 'MISSING';
  detail: string;
};

type Kind<K extends RunSummary['kind']> = Extract<RunSummary, { kind: K }>;

const f = (x: number, digits = 1) => (Number.isFinite(x) ? x.toFixed(digits) : String(x));
const pct = (x: number) => `${f(x * 100, 2)}%`;

function bySeed(results: RunResult[]) {
  const seeds = new Map<number, Map<string, RunSummary>>();
  for (const r of results) {
    let arms = seeds.get(r.seed);
    if (!arms) seeds.set(r.seed, (arms = new Map<string, RunSummary>()));
    arms.set(r.arm, r.summary);
  }
  return [...seeds.entries()].sort(([a], [b]) => a - b);
}

function get<K extends RunSummary['kind']>(
  arms: Map<string, RunSummary>,
  arm: string,
  kind: K,
): Kind<K> | undefined {
  const s = arms.get(arm);
  return s?.kind === kind ? (s as Kind<K>) : undefined;
}

const missing = (experiment: string, seed: number, bar: string, arm: string): Check => ({
  experiment,
  seed,
  bar,
  verdict: 'MISSING',
  detail: `no report for arm ${arm}`,
});

export function evaluateNoisyNeighbour(experiment: string, results: RunResult[]): Check[] {
  const { gatewayMaxServiceMultiple: gMax, directMinServiceMultiple: dMin } = BARS.noisyNeighbour;
  return bySeed(results).flatMap(([seed, arms]) => {
    const out: Check[] = [];
    const sfq = get(arms, ARMS.noisyNeighbour.gateway, 'noisy-neighbour');
    const bar1 = `victim wait p95 <= ${gMax}x service (sfq)`;
    if (!sfq) out.push(missing(experiment, seed, bar1, ARMS.noisyNeighbour.gateway));
    else {
      const ok = sfq.victimWaitP95 <= gMax * sfq.serviceMs;
      out.push({
        experiment,
        seed,
        bar: bar1,
        verdict: ok ? 'PASS' : 'FAIL',
        detail: `${sfq.victim} wait p95 ${f(sfq.victimWaitP95, 0)}ms vs service ${f(sfq.serviceMs, 0)}ms (${f(sfq.victimWaitP95 / sfq.serviceMs, 2)}x)`,
      });
    }
    const direct = get(arms, ARMS.noisyNeighbour.direct, 'noisy-neighbour');
    const bar2 = `victim wait p95 >= ${dMin}x service (direct)`;
    if (!direct) out.push(missing(experiment, seed, bar2, ARMS.noisyNeighbour.direct));
    else {
      const ok = direct.victimWaitP95 >= dMin * direct.serviceMs;
      out.push({
        experiment,
        seed,
        bar: bar2,
        verdict: ok ? 'PASS' : 'FAIL',
        detail: `${direct.victim} wait p95 ${f(direct.victimWaitP95, 0)}ms vs service ${f(direct.serviceMs, 0)}ms (${f(direct.victimWaitP95 / direct.serviceMs, 2)}x)`,
      });
    }
    return out;
  });
}

export function evaluateOutage(experiment: string, results: RunResult[]): Check[] {
  return bySeed(results).flatMap(([seed, arms]) => {
    const bar = `turn success >= ${pct(BARS.outage.minTurnSuccess)} (failover)`;
    const reported = [...arms.entries()]
      .flatMap(([arm, s]) =>
        s.kind === 'outage'
          ? [
              `${arm}: turns ${pct(s.turnSuccess)}, storm amplification ${f(s.storm.perCall, 2)}/call`,
            ]
          : [],
      )
      .join('; ');
    const fo = get(arms, ARMS.outage.failover, 'outage');
    if (!fo) {
      const m = missing(experiment, seed, bar, ARMS.outage.failover);
      return [{ ...m, detail: `${m.detail}; ${reported}` }];
    }
    return [
      {
        experiment,
        seed,
        bar,
        verdict: fo.turnSuccess >= BARS.outage.minTurnSuccess ? 'PASS' : 'FAIL',
        detail: reported,
      },
    ];
  });
}

export function evaluateAimd(experiment: string, results: RunResult[]): Check[] {
  const { minThroughputRatio, max429Rate } = BARS.aimd;
  return bySeed(results).flatMap(([seed, arms]) => {
    const bar = `steady concurrency >= ${pct(minThroughputRatio)} of true limit, 429 rate <= ${pct(max429Rate)}`;
    const s = get(arms, ARMS.aimd.gateway, 'aimd');
    if (!s) return [missing(experiment, seed, bar, ARMS.aimd.gateway)];
    return s.windows.map((w) => ({
      experiment,
      seed,
      bar: `${bar} [${f(w.window[0] / 1000, 0)}-${f(w.window[1] / 1000, 0)}s]`,
      verdict:
        w.ratio >= minThroughputRatio && w.rate429 <= max429Rate
          ? ('PASS' as const)
          : ('FAIL' as const),
      detail: `limit ${w.trueLimit}, mean concurrency ${f(w.meanConcurrency, 2)} (${pct(w.ratio)}), 429 ${pct(w.rate429)} of ${w.requests}`,
    }));
  });
}

export function evaluateReplicas(experiment: string, results: RunResult[]): Check[] {
  const { maxShareDelta } = BARS.replicas;
  return bySeed(results).flatMap(([seed, arms]) => {
    const bar = `each tenant's share within ${f(maxShareDelta * 100, 0)}pp of 1 replica`;
    const one = get(arms, ARMS.replicas.one, 'replicas');
    const two = get(arms, ARMS.replicas.two, 'replicas');
    if (!one) return [missing(experiment, seed, bar, ARMS.replicas.one)];
    if (!two) return [missing(experiment, seed, bar, ARMS.replicas.two)];
    const tenants = [...new Set([...Object.keys(one.shares), ...Object.keys(two.shares)])].sort();
    const deltas = tenants.map((t) => ({
      t,
      a: one.shares[t] ?? 0,
      b: two.shares[t] ?? 0,
    }));
    const worst = Math.max(...deltas.map((d) => Math.abs(d.b - d.a)));
    return [
      {
        experiment,
        seed,
        bar,
        verdict: worst <= maxShareDelta + 1e-12 ? 'PASS' : 'FAIL',
        detail: deltas
          .map((d) => `${d.t} ${pct(d.a)} -> ${pct(d.b)} (${f((d.b - d.a) * 100, 2)}pp)`)
          .join(', '),
      },
    ];
  });
}

export function evaluate(kind: RunSummary['kind'], experiment: string, results: RunResult[]) {
  switch (kind) {
    case 'noisy-neighbour':
      return evaluateNoisyNeighbour(experiment, results);
    case 'outage':
      return evaluateOutage(experiment, results);
    case 'aimd':
      return evaluateAimd(experiment, results);
    case 'replicas':
      return evaluateReplicas(experiment, results);
  }
}

export function formatChecks(checks: Check[]): string {
  return checks
    .map(
      (c) => `${c.verdict.padEnd(7)} ${c.experiment} seed ${c.seed}: ${c.bar}\n        ${c.detail}`,
    )
    .join('\n');
}
