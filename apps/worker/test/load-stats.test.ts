import { describe, expect, it } from 'vitest';
import { mean, percentile, poissonArrivals, summarize } from '../scripts/lib/stats.ts';

const seeded = (seed: number) => () => {
  seed = (seed * 1664525 + 1013904223) % 2 ** 32;
  return seed / 2 ** 32;
};

describe('percentile', () => {
  it('uses nearest rank', () => {
    const xs = Array.from({ length: 100 }, (_, i) => i + 1);
    expect([percentile(xs, 50), percentile(xs, 95), percentile(xs, 99)]).toEqual([50, 95, 99]);
    expect(percentile([7], 99)).toBe(7);
    expect(percentile([], 50)).toBeNaN();
  });
});

describe('poissonArrivals', () => {
  it('averages the asked rate, stays in the window and is sorted', () => {
    const at = poissonArrivals(2, 1_000_000, seeded(42));
    expect(at.length / 1000).toBeCloseTo(2, 0);
    expect(at.every((t, i) => t >= 0 && t < 1_000_000 && (i === 0 || t > at[i - 1]!))).toBe(true);
  });

  it('has exponential gaps: their spread matches their mean', () => {
    const at = poissonArrivals(1, 2_000_000, seeded(7));
    const gaps = at.slice(1).map((t, i) => t - at[i]!);
    const m = mean(gaps);
    const sd = Math.sqrt(mean(gaps.map((g) => (g - m) ** 2)));
    expect(sd / m).toBeCloseTo(1, 1);
  });

  it('sends nothing at rate 0', () => {
    expect(poissonArrivals(0, 10_000)).toEqual([]);
  });
});

describe('summarize', () => {
  it('splits queue wait from service and computes utilization from what arrived', () => {
    const turn = (created: number, wait: number, service: number) => ({
      createdAt: created,
      startedAt: created + wait,
      finishedAt: created + wait + service,
      status: 'succeeded',
      phases: { agent: service - 1000, verify: 1000 },
    });
    const s = summarize(0.5, 10, 2, [
      turn(0, 0, 10_000),
      turn(2000, 1000, 10_000),
      turn(4000, 3000, 12_000),
    ]);
    expect(s.queueWait.p50).toBe(1);
    expect(s.latency.p95).toBe(15);
    expect(s.serviceS).toBeCloseTo(10.667, 2);
    expect(s.arrivalRate).toBeCloseTo(0.3, 3);
    expect(s.utilization).toBeCloseTo((0.3 * 10.667) / 2, 2);
    expect(s.phases).toEqual({ agent: 9, verify: 1 });
    expect(s.throughput).toBeCloseTo(3 / 19, 3);
  });

  it('counts turns that never started as arrivals, not finished', () => {
    const s = summarize(1, 1, 1, [
      { createdAt: 0, startedAt: null, finishedAt: null, status: 'queued', phases: {} },
    ]);
    expect([s.arrivals, s.finished, s.throughput]).toEqual([1, 0, 0]);
  });
});
