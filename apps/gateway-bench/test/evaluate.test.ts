import { describe, expect, it } from 'vitest';
import {
  evaluateAimd,
  evaluateNoisyNeighbour,
  evaluateOutage,
  evaluateReplicas,
  type RunResult,
} from '../src/evaluate.ts';
import {
  amplification,
  aimdWindows,
  gatewayLimitAt,
  joinCalls,
  tokenShares,
  type LaneSample,
} from '../src/metrics.ts';
import { experimentSchema } from '../src/config.ts';
import type { UpstreamRecord } from '../src/upstream.ts';

const result = (arm: string, seed: number, summary: Record<string, unknown>): RunResult => ({
  experiment: 'x',
  arm,
  seed,
  summary: summary as unknown as RunResult['summary'],
});

const nn = (victimWaitP95: number, serviceMs: number) => ({
  kind: 'noisy-neighbour',
  victim: 'B',
  victimWaitP95,
  serviceMs,
});

describe('noisy neighbour bars', () => {
  it('passes at exactly 1x under sfq and 5x direct, fails just past either', () => {
    const verdicts = (sfq: number, direct: number) =>
      evaluateNoisyNeighbour('x', [
        result('sfq', 1, nn(sfq, 1000)),
        result('direct', 1, nn(direct, 1000)),
      ]).map((c) => c.verdict);
    expect(verdicts(1000, 5000)).toEqual(['PASS', 'PASS']);
    expect(verdicts(1001, 4999)).toEqual(['FAIL', 'FAIL']);
  });

  it('reports a missing arm per seed', () => {
    const checks = evaluateNoisyNeighbour('x', [result('direct', 2, nn(9000, 1000))]);
    expect(checks.map((c) => [c.seed, c.verdict])).toEqual([
      [2, 'MISSING'],
      [2, 'PASS'],
    ]);
  });
});

describe('outage bar', () => {
  const outage = (turnSuccess: number) => ({
    kind: 'outage',
    turnSuccess,
    storm: { perCall: 2 },
  });
  it('needs 99% turn success with failover and reports every arm', () => {
    const [pass] = evaluateOutage('x', [
      result('direct', 1, outage(0.3)),
      result('gateway-failover', 1, outage(0.99)),
    ]);
    expect(pass!.verdict).toBe('PASS');
    expect(pass!.detail).toContain('direct: turns 30.00%');
    expect(evaluateOutage('x', [result('gateway-failover', 1, outage(0.989))])[0]!.verdict).toBe(
      'FAIL',
    );
  });
});

describe('aimd bar', () => {
  const w = (ratio: number, rate429: number) => ({
    window: [0, 1000],
    trueLimit: 10,
    meanConcurrency: ratio * 10,
    ratio,
    requests: 100,
    rateLimited: rate429 * 100,
    rate429,
  });
  it('checks every steady window for throughput and 429 rate', () => {
    const checks = evaluateAimd('x', [
      result('gateway', 1, { kind: 'aimd', windows: [w(0.9, 0.05), w(0.89, 0), w(0.95, 0.06)] }),
    ]);
    expect(checks.map((c) => c.verdict)).toEqual(['PASS', 'FAIL', 'FAIL']);
  });
});

describe('replicas bar', () => {
  it('fails when any tenant moves more than 5 points', () => {
    const run = (two: Record<string, number>) =>
      evaluateReplicas('x', [
        result('replicas-1', 1, { kind: 'replicas', shares: { A: 0.25, B: 0.25, C: 0.5 } }),
        result('replicas-2', 1, { kind: 'replicas', shares: two }),
      ])[0]!.verdict;
    expect(run({ A: 0.3, B: 0.25, C: 0.45 })).toBe('PASS');
    expect(run({ A: 0.31, B: 0.25, C: 0.44 })).toBe('FAIL');
  });
});

describe('metrics', () => {
  const rec = (r: Partial<UpstreamRecord>): UpstreamRecord => ({
    upstream: 'p',
    at: 0,
    outcome: 'ok',
    ...r,
  });

  it('measures wait to upstream admission and censors failed calls', () => {
    const base = { turn: 't', tenant: 'A', k: 0, latencyMs: 0, tries: 1, failover: false };
    const [served, failed] = joinCalls(
      [
        { ...base, call: 'c1', enqueuedAt: 100, endAt: 900, ok: true },
        { ...base, call: 'c2', enqueuedAt: 100, endAt: 600, ok: false },
      ],
      [
        rec({ call: 'c1', at: 150, outcome: 'unavailable' }),
        rec({ upstream: 's', call: 'c1', at: 300, admittedAt: 300, endAt: 900 }),
      ],
    );
    expect(served).toMatchObject({
      waitMs: 200,
      serviceMs: 600,
      censored: false,
      upstreamTries: 2,
    });
    expect(failed).toMatchObject({ waitMs: 500, censored: true, upstreamTries: 0 });
  });

  it('counts every upstream request in the storm against the logical calls in it', () => {
    const calls = joinCalls(
      [10, 20, 500].map((t, i) => ({
        call: `c${i}`,
        turn: 't',
        tenant: 'A',
        k: 0,
        enqueuedAt: t,
        endAt: t + 1,
        ok: false,
        latencyMs: 1,
        tries: 1,
        failover: false,
      })),
      [],
    );
    const upstream = [
      rec({ at: 10, outcome: 'unavailable' }),
      rec({ at: 15, outcome: 'unavailable' }),
      rec({ at: 20, outcome: 'refused' }),
      rec({ upstream: 's', at: 30 }),
      rec({ at: 600, outcome: 'unavailable' }),
    ];
    expect(amplification(calls, upstream, [0, 100])).toMatchObject({
      logicalCalls: 2,
      upstreamRequests: 4,
      perCall: 2,
      perCallByUpstream: { p: 1.5, s: 0.5 },
    });
  });

  it('measures concurrency against the true limit per steady window', () => {
    const config = experimentSchema.parse({
      name: 'a',
      kind: 'aimd',
      durationMs: 2000,
      drainMs: 0,
      tenants: [{ name: 'A', rate: 1, startMs: 0, endMs: 2000 }],
      turn: {
        calls: [1, 1],
        systemChars: 1,
        taskChars: 1,
        toolResultChars: [1, 1],
        thinkMs: [0, 0],
        maxTokens: 1,
      },
      upstreams: [
        {
          name: 'p',
          port: 0,
          model: 'm',
          concurrency: [
            { atMs: 0, limit: 2 },
            { atMs: 1000, limit: 1 },
          ],
          retryAfterMs: 1,
          latency: { ttftMs: 1, msPerToken: 1, outputTokens: [1, 1], jitter: 0 },
        },
      ],
      chain: ['p'],
      arms: {},
      seeds: [1],
    });
    const upstream = [
      rec({ at: 0, admittedAt: 0, endAt: 1000 }),
      rec({ at: 0, admittedAt: 0, endAt: 500 }),
      rec({ at: 600, outcome: 'rate_limit_concurrency' }),
      rec({ at: 1000, admittedAt: 1000, endAt: 2000 }),
    ];
    const [first, second] = aimdWindows(config, upstream, [
      [0, 1000],
      [1000, 2000],
    ]);
    expect(first).toMatchObject({ trueLimit: 2, meanConcurrency: 1.5, ratio: 0.75 });
    expect(first!.rate429).toBeCloseTo(1 / 3);
    expect(second).toMatchObject({ trueLimit: 1, ratio: 1, rate429: 0 });
  });

  it('splits served tokens by tenant inside the window', () => {
    expect(
      tokenShares(
        [
          rec({ tenant: 'A', admittedAt: 10, promptTokens: 30, outputTokens: 10 }),
          rec({ tenant: 'B', admittedAt: 20, promptTokens: 50, outputTokens: 10 }),
          rec({ tenant: 'B', admittedAt: 500, promptTokens: 999, outputTokens: 1 }),
          rec({ tenant: 'A', at: 30, outcome: 'rate_limit_tpm' }),
        ],
        [0, 100],
      ),
    ).toEqual({ A: 0.4, B: 0.6 });
  });

  it('sums the latest lane limit over replicas once every replica has answered', () => {
    const lane = (limit: number) => ({
      name: 'primary',
      limit,
      inflight: 0,
      paused: false,
      pausedForMs: 0,
      breaker: 'closed',
      queued: 0,
    });
    const samples: LaneSample[] = [
      { t: 1000, replica: 0, lanes: [lane(4)] },
      { t: 1010, replica: 1, lanes: [lane(3)] },
      { t: 2000, replica: 0, lanes: [lane(6)] },
    ];
    expect(gatewayLimitAt(samples, 'primary', 1005)).toBeUndefined();
    expect(gatewayLimitAt(samples, 'primary', 1500)).toBe(7);
    expect(gatewayLimitAt(samples, 'primary', 2500)).toBe(9);
    expect(gatewayLimitAt(samples, 'other', 2500)).toBeUndefined();
  });
});
