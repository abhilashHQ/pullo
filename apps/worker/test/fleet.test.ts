import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { watchDrain } from '../src/fleet.ts';

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

function fleet() {
  const worker = {
    pause: vi.fn().mockResolvedValue(undefined),
    resume: vi.fn().mockResolvedValue(undefined),
  };
  const drainRequested = vi.fn().mockResolvedValue(true);
  const markDrained = vi.fn().mockResolvedValue(undefined);
  const busy = vi.fn(() => 1);
  const log = vi.fn();
  const evacuation = new AbortController();
  const options = { worker, drainRequested, markDrained, busy, log, evacuate: evacuation.signal };
  const stop = watchDrain(options);
  return { ...options, evacuation, stop };
}

describe('fleet drain', () => {
  it('pauses once, acknowledges only when idle and resumes once on cancellation', async () => {
    const { worker, drainRequested, markDrained, busy, log, stop } = fleet();
    await vi.advanceTimersByTimeAsync(5000);
    expect(worker.pause).toHaveBeenCalledWith(true);
    expect(markDrained).not.toHaveBeenCalled();
    busy.mockReturnValue(0);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(worker.pause).toHaveBeenCalledTimes(1);
    expect(markDrained).toHaveBeenCalledTimes(1);
    expect(worker.resume).not.toHaveBeenCalled();
    drainRequested.mockResolvedValue(false);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(worker.resume).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalledTimes(2);
    stop();
  });

  it('keeps claiming paused if a drain is cancelled during evacuation', async () => {
    const { worker, drainRequested, evacuation, stop } = fleet();
    await vi.advanceTimersByTimeAsync(5000);
    evacuation.abort();
    drainRequested.mockResolvedValue(false);
    await vi.advanceTimersByTimeAsync(5000);
    expect(worker.resume).not.toHaveBeenCalled();
    stop();
  });
});
