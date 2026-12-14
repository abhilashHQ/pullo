import { describe, expect, it } from 'vitest';
import { parseLoadOptions } from '../scripts/lib/harness.ts';
import { summarizeTenants, tenantArrivals, type TurnSample } from '../scripts/lib/stats.ts';

describe('tenant load options', () => {
  it('defaults to one 1000-second window and no rate steps', () => {
    expect(parseLoadOptions(['--tenants', 'A:0.6,B:0.1'])).toMatchObject({
      mode: 'local',
      seed: 1,
      durationMs: 1_000_000,
      rates: [],
      tenants: [
        { tenant: 'A', rate: 0.6, startMs: 0, endMs: 1_000_000 },
        { tenant: 'B', rate: 0.1, startMs: 0, endMs: 1_000_000 },
      ],
    });
  });

  it('uses the supplied duration for omitted windows on an external fleet', () => {
    const options = parseLoadOptions([
      '--api-url=https://fleet.test',
      '--db-url=postgres://external',
      '--slots=2',
      '--tenants=A:1,B:2@1.5-4',
      '--duration-s=5',
      '--seed=42',
    ]);
    expect(options).toMatchObject({
      mode: 'external',
      seed: 42,
      durationMs: 5000,
      tenants: [
        { tenant: 'A', rate: 1, startMs: 0, endMs: 5000 },
        { tenant: 'B', rate: 2, startMs: 1500, endMs: 4000 },
      ],
    });
  });

  it.each([
    ['--tenants=', '--tenants'],
    ['--tenants=:1', '--tenants'],
    ['--tenants=A:1,A:2', 'Duplicate tenant'],
    ['--tenants=A:0', 'positive rate'],
    ['--tenants=A:-1', 'positive rate'],
    ['--tenants=A:NaN', 'positive rate'],
    ['--tenants=A:Infinity', 'positive rate'],
    ['--tenants=A:1@', 'window'],
    ['--tenants=A:1@-1-2', 'window'],
    ['--tenants=A:1@2-2', 'window'],
    ['--tenants=A:1@2-1', 'window'],
    ['--tenants=A:1@0-1001', 'window'],
    ['--seed=1.5', '--seed'],
    ['--duration-s=0', '--duration-s'],
  ])('rejects %s', (option, message) => {
    expect(() => parseLoadOptions([option])).toThrow(message);
  });

  it('rejects explicit rates with tenants', () => {
    expect(() => parseLoadOptions(['--rates', '1', '--tenants', 'A:1'])).toThrow('--rates');
  });
});

describe('tenantArrivals', () => {
  const specs = parseLoadOptions(['--tenants', 'A:0.6@0-1000,B:0.1@60-1000']).tenants!;

  it.each([1, 2, 3])('replays seed %i in time order inside each window', (seed) => {
    const arrivals = tenantArrivals(specs, seed);
    expect(tenantArrivals(specs, seed)).toEqual(arrivals);
    expect(tenantArrivals(specs, seed + 1)).not.toEqual(arrivals);
    expect(arrivals.every(({ atMs }, i) => !i || atMs >= arrivals[i - 1]!.atMs)).toBe(true);
    for (const spec of specs) {
      const own = arrivals.filter(({ tenant }) => tenant === spec.tenant);
      expect(own.length).toBeGreaterThan(0);
      expect(own.every(({ atMs }) => atMs >= spec.startMs && atMs < spec.endMs)).toBe(true);
      expect(tenantArrivals([spec], seed)).toEqual(own);
    }
  });

  it('gives equally loaded tenants distinct streams independent of list order', () => {
    const a = { tenant: 'A', rate: 1, startMs: 0, endMs: 10_000 };
    const b = { ...a, tenant: 'B' };
    const arrivals = tenantArrivals([a, b], 1);
    expect(tenantArrivals([b, a], 1)).toEqual(arrivals);
    const times = (name: string) =>
      arrivals.filter(({ tenant }) => tenant === name).map(({ atMs }) => atMs);
    expect(times('A')).not.toEqual(times('B'));
  });
});

describe('summarizeTenants', () => {
  const window = { endMs: 10_000, slots: 3 };
  function turn(
    tenant: string,
    createdAt: number,
    startedAt: number | null,
    finishedAt: number | null,
  ): TurnSample {
    return { tenant, createdAt, startedAt, finishedAt, status: 'succeeded', phases: {} };
  }

  it('measures waits in seconds and clips drain activity at the cutoff', () => {
    const summary = summarizeTenants(
      [
        turn('A', 0, 0, 6000),
        turn('B', 1000, 2000, 3000),
        turn('B', 1000, 4000, 6000),
        turn('B', 2000, 7000, 12_000),
        turn('B', 1000, 8000, null),
        turn('B', 1000, null, null),
        turn('B', 1500, 11_000, 13_000),
        turn('B', 10_001, null, null),
      ],
      window,
    );
    expect(summary.tenants.A).toMatchObject({ offered: 1, finished: 1, throughput: 0.1 });
    expect(summary.tenants.B).toEqual({
      offered: 6,
      started: 4,
      finished: 2,
      censored: 2,
      queueWait: { p50: 3, p95: 7, p99: 7 },
      censoredWaitP95: 9,
      throughput: 0.2,
    });
    expect(summary.utilization).toBeCloseTo((6 + 1 + 2 + 3 + 2) / 30);
  });

  it('counts starts and finishes exactly at the cutoff', () => {
    const { tenants } = summarizeTenants([turn('A', 0, 10_000, 10_000)], window);
    expect(tenants.A).toMatchObject({ started: 1, finished: 1, censored: 0 });
  });

  it('uses nearest ranks for both the started and offered populations', () => {
    const samples = Array.from({ length: 20 }, (_, i) => {
      const start = (i + 1) * 100;
      return turn('B', 0, start, start + 50);
    });
    samples.push(turn('B', 0, null, null));
    const { tenants } = summarizeTenants(samples, window);
    expect(tenants.B!.queueWait).toEqual({ p50: 1, p95: 1.9, p99: 2 });
    expect(tenants.B!.censoredWaitP95).toBe(2);
  });

  it('keeps the censored wait when no turns start', () => {
    const { tenants, utilization } = summarizeTenants([turn('B', 2500, null, null)], window);
    expect(tenants.B!.queueWait.p95).toBeNaN();
    expect(tenants.B!.censoredWaitP95).toBe(7.5);
    expect(utilization).toBe(0);
    expect(summarizeTenants([], window)).toEqual({ tenants: {}, utilization: 0 });
  });
});
