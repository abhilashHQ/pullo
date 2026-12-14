import { describe, expect, it, vi } from 'vitest';
import { peakNeeded, tick, type Sample } from '../src/tick.ts';

const params = {
  slotsPerHost: 2,
  targetUtilization: 0.7,
  warmSpare: 0,
  maxHosts: 3,
  idleToZeroS: 600,
  scaleInDelayS: 300,
};

function setup() {
  const load = {
    arrivalRatePerS: 0,
    serviceTimeS: 15,
    queued: 0,
    running: 1,
    lastArrivalAt: Date.now(),
    busy: { a: 1 },
  };
  const instances = ['a', 'b'].map((instanceId) => ({ instanceId, lifecycleState: 'InService' }));
  const requests = new Map<string, number>();
  const redis = {
    requestedAt: (id: string) => Promise.resolve(requests.get(id) ?? null),
    isDrained: vi.fn().mockResolvedValue(false),
    requestDrain: vi.fn().mockResolvedValue(undefined),
    cancelDrain: vi.fn().mockResolvedValue(undefined),
  };
  const asg = {
    describe: vi.fn().mockResolvedValue({ desired: 2, instances }),
    setDesired: vi.fn().mockResolvedValue(undefined),
    terminate: vi.fn().mockResolvedValue(undefined),
  };
  const deps = {
    demand: () =>
      Promise.resolve({
        ...load,
        tenants: [
          {
            arrivalRatePerS: load.arrivalRatePerS,
            eligible: load.queued,
            occupied: load.running,
            maxRunning: null,
          },
        ],
      }),
    redis,
    asg,
  };
  return { deps, load, redis, requests, asg };
}

describe('tick', () => {
  it('uses worker counts to request a drain and waits for acknowledgement', async () => {
    const { deps, requests, asg, redis } = setup();
    expect(await tick(deps, params, false)).toMatchObject({
      λ: 0,
      S: 15,
      queued: 0,
      running: 1,
      slots: 1,
      needed: 1,
      serving: 2,
    });
    expect(redis.requestDrain).toHaveBeenCalledWith('b');
    requests.set('b', 1);
    await tick(deps, params, false);
    expect(redis.requestDrain).toHaveBeenCalledTimes(1);
    expect(asg.terminate).not.toHaveBeenCalled();
    redis.isDrained.mockResolvedValue(true);
    await tick(deps, params, false);
    expect(asg.terminate).toHaveBeenCalledWith('b');
    expect(asg.setDesired).not.toHaveBeenCalled();
  });

  it('cancels a drain before growing the group', async () => {
    const { deps, requests, asg, redis, load } = setup();
    requests.set('b', 1);
    load.queued = 4;
    await tick(deps, params, false);
    expect(redis.cancelDrain).toHaveBeenCalledWith('b');
    expect(redis.cancelDrain).toHaveBeenCalledBefore(asg.setDesired);
    expect(asg.setDesired).toHaveBeenCalledWith(3);
  });

  it('makes no AWS calls or drain changes during dry run', async () => {
    const { deps, asg, redis } = setup();
    const report = await tick(deps, params, true);
    expect(report.actions.desiredHosts).toBe(1);
    expect(asg.describe).not.toHaveBeenCalled();
    expect(asg.setDesired).not.toHaveBeenCalled();
    expect(asg.terminate).not.toHaveBeenCalled();
    expect(redis.requestDrain).not.toHaveBeenCalled();
    expect(redis.cancelDrain).not.toHaveBeenCalled();
  });

  it('recomputes after a failed tick without acting on partial state', async () => {
    const { deps, requests, redis, asg } = setup();
    requests.set('b', 1);
    redis.isDrained.mockRejectedValueOnce(new Error('redis down'));
    await expect(tick(deps, params, false)).rejects.toThrow('redis down');
    expect(asg.terminate).not.toHaveBeenCalled();
    expect((await tick(deps, params, false)).draining).toBe(1);
  });
});

describe('peakNeeded', () => {
  it('keeps the highest need inside the window and forgets older ones', () => {
    const history: Sample[] = [];
    expect(peakNeeded(history, { at: 0, needed: 3 }, 300_000)).toBe(3);
    expect(peakNeeded(history, { at: 60_000, needed: 1 }, 300_000)).toBe(3);
    expect(peakNeeded(history, { at: 299_999, needed: 0 }, 300_000)).toBe(3);
    expect(peakNeeded(history, { at: 300_000, needed: 0 }, 300_000)).toBe(1);
    expect(peakNeeded(history, { at: 360_000, needed: 0 }, 300_000)).toBe(0);
    expect(history.map((s) => s.at)).toEqual([299_999, 300_000, 360_000]);
  });
});
