import { describe, expect, it } from 'vitest';
import { Aimd } from '../src/aimd.ts';
import { fakeClock } from './fake-clock.ts';

function setup(ceiling: number, initial?: number) {
  const time = fakeClock();
  return {
    ...time,
    aimd: new Aimd({ ceiling, ...(initial ? { initial } : {}), clock: time.clock }),
  };
}

/** Successes from a saturated lane until the limit stops moving or hits `target`. */
function climb(aimd: Aimd, target: number) {
  let steps = 0;
  while (aimd.limit < target && steps < 10_000) {
    aimd.onSuccess(Math.floor(aimd.limit), 200);
    steps++;
  }
  return steps;
}

/**
 * A saturated lane against an upstream with a true concurrency limit, one completion at a time:
 * a completion while more calls are in flight than the upstream allows is a 429.
 */
function probe(aimd: Aimd, advance: (ms: number) => void, trueLimit: number, calls: number) {
  const latencyMs = 1000;
  let refused = 0;
  let inflightSum = 0;
  for (let i = 0; i < calls; i++) {
    const inflight = Math.floor(aimd.limit);
    if (inflight > trueLimit) {
      aimd.onCongestion();
      refused++;
    } else aimd.onSuccess(inflight, latencyMs);
    inflightSum += Math.min(inflight, trueLimit);
    advance(latencyMs / Math.min(inflight, trueLimit));
  }
  return { refusedShare: refused / calls, heldShare: inflightSum / calls / trueLimit };
}

describe('Aimd', () => {
  it('starts at min(4, ceiling)', () => {
    expect(setup(10).aimd.limit).toBe(4);
    expect(setup(2).aimd.limit).toBe(2);
    expect(setup(10, 7).aimd.limit).toBe(7);
  });

  it('dispatches while inflight < floor(limit)', () => {
    const { aimd } = setup(10);
    aimd.onSuccess(4, 100);
    expect(aimd.limit).toBe(4.05);
    expect(aimd.canDispatch(3)).toBe(true);
    expect(aimd.canDispatch(4)).toBe(false);
  });

  it('grows only when the lane is near its limit', () => {
    const { aimd } = setup(10);
    aimd.onSuccess(2, 100);
    expect(aimd.limit).toBe(4);
    aimd.onSuccess(3, 100);
    expect(aimd.limit).toBe(4.05);
  });

  it('grows by alpha of the limit per window of calls below 1 / alpha', () => {
    const { aimd } = setup(10);
    const steps = climb(aimd, 10);
    expect(aimd.limit).toBe(10);
    // alpha = 0.05 per call: (10 - 4) / 0.05 = 120 calls
    expect(steps).toBe(120);
    aimd.onSuccess(10, 100);
    expect(aimd.limit).toBe(10);
  });

  it('grows by one per window of calls from 1 / alpha up', () => {
    const { aimd } = setup(30, 20);
    const steps = climb(aimd, 30);
    expect(aimd.limit).toBe(30);
    // sum of limits from 20 to 30 is roughly (30^2 - 20^2) / 2 = 250 calls
    expect(steps).toBeGreaterThan(240);
    expect(steps).toBeLessThan(260);
  });

  it('keeps the 429 share under 5% at small true limits, and the throughput', () => {
    for (const trueLimit of [4, 6, 16]) {
      const { aimd, advance } = setup(24);
      const { refusedShare, heldShare } = probe(aimd, advance, trueLimit, 50_000);
      expect(refusedShare).toBeLessThan(0.05);
      expect(heldShare).toBeGreaterThan(0.85);
    }
  });

  it('rejects an alpha outside (0, 1]', () => {
    expect(() => new Aimd({ ceiling: 4, alpha: 0 })).toThrow(RangeError);
    expect(() => new Aimd({ ceiling: 4, alpha: 1.5 })).toThrow(RangeError);
  });

  it('cuts by beta once per burst of errors, then climbs back to the ceiling', () => {
    const { aimd, advance } = setup(16);
    climb(aimd, 16);
    aimd.onSuccess(16, 300);
    for (let i = 0; i < 8; i++) {
      aimd.onCongestion();
      advance(30);
    }
    expect(aimd.limit).toBeCloseTo(12.8);
    advance(300);
    aimd.onCongestion();
    expect(aimd.limit).toBeCloseTo(10.24);
    climb(aimd, 16);
    expect(aimd.limit).toBe(16);
  });

  it('never goes below 1', () => {
    const { aimd, advance } = setup(4);
    for (let i = 0; i < 10; i++) {
      aimd.onCongestion();
      advance(2000);
    }
    expect(aimd.limit).toBe(1);
    expect(aimd.canDispatch(0)).toBe(true);
    expect(aimd.canDispatch(1)).toBe(false);
  });

  it('uses windowMs as the window before any success', () => {
    const time = fakeClock();
    const aimd = new Aimd({ ceiling: 8, initial: 8, windowMs: 500, clock: time.clock });
    aimd.onCongestion();
    time.advance(499);
    aimd.onCongestion();
    expect(aimd.limit).toBeCloseTo(6.4);
    time.advance(1);
    aimd.onCongestion();
    expect(aimd.limit).toBeCloseTo(5.12);
  });

  it('respects a Retry-After pause and never shortens it', () => {
    const { aimd, advance } = setup(4);
    aimd.pauseFor(5000);
    advance(1000);
    aimd.pauseFor(1000);
    expect(aimd.pausedUntil).toBe(5000);
    advance(3999);
    expect(aimd.canDispatch(0)).toBe(false);
    advance(1);
    expect(aimd.canDispatch(0)).toBe(true);
  });
  it('rejects a beta outside (0, 1)', () => {
    expect(() => new Aimd({ ceiling: 4, beta: 1 })).toThrow(RangeError);
    expect(() => new Aimd({ ceiling: 4, beta: 0 })).toThrow(RangeError);
  });

  it('holds about 90% of a true limit it keeps probing past', () => {
    const { aimd, advance } = setup(64);
    const trueLimit = 20;
    let sum = 0;
    let n = 0;
    for (let step = 0; step < 20000; step++) {
      const inflight = Math.floor(aimd.limit);
      if (inflight > trueLimit) aimd.onCongestion();
      else aimd.onSuccess(inflight, 100);
      advance(100);
      if (step >= 2000) {
        sum += Math.min(inflight, trueLimit);
        n++;
      }
    }
    expect(sum / n / trueLimit).toBeGreaterThan(0.85);
  });
});
