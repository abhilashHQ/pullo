import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createClaimLoop } from '../src/claim-loop.ts';

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function options() {
  return {
    slots: 2,
    claim: vi.fn<() => Promise<number | undefined>>().mockResolvedValue(undefined),
    run: vi.fn<(claimed: number) => Promise<void>>().mockResolvedValue(undefined),
    onLateClaim: vi.fn<(claimed: number) => Promise<void>>().mockResolvedValue(undefined),
    log: vi.fn(),
  };
}

const settle = () => vi.advanceTimersByTimeAsync(0);

describe('claim loop', () => {
  it('fills only free slots and waits for all active runs on stop', async () => {
    const opts = options();
    const first = deferred<void>();
    const remaining = deferred<void>();
    opts.claim.mockResolvedValueOnce(1).mockResolvedValueOnce(2).mockResolvedValueOnce(3);
    opts.run.mockReturnValueOnce(first.promise).mockReturnValue(remaining.promise);
    const loop = createClaimLoop(opts);
    await settle();
    loop.wake();
    await vi.advanceTimersByTimeAsync(4000);
    expect(opts.claim).toHaveBeenCalledTimes(2);
    expect(loop.busy()).toBe(2);
    first.resolve();
    await settle();
    expect(opts.run.mock.calls).toEqual([[1], [2], [3]]);
    expect(loop.busy()).toBe(2);
    const stopped = vi.fn();
    const done = loop.stop().then(stopped);
    await settle();
    expect(stopped).not.toHaveBeenCalled();
    remaining.resolve();
    await done;
    expect(loop.busy()).toBe(0);
    expect(opts.claim).toHaveBeenCalledTimes(3);
  });

  it('keeps the slot busy through a claim and run that span a drain pause', async () => {
    const opts = options();
    const claim = deferred<number>();
    const finished = deferred<void>();
    opts.claim.mockReturnValueOnce(claim.promise);
    opts.run.mockReturnValueOnce(finished.promise);
    const loop = createClaimLoop(opts);
    expect(loop.busy()).toBe(1);
    await loop.pause();
    claim.resolve(42);
    await settle();
    expect(opts.run).toHaveBeenCalledWith(42);
    expect(opts.onLateClaim).not.toHaveBeenCalled();
    expect(loop.busy()).toBe(1);
    finished.resolve();
    loop.wake();
    await vi.advanceTimersByTimeAsync(5000);
    expect(loop.busy()).toBe(0);
    expect(opts.claim).toHaveBeenCalledTimes(1);
    await loop.resume();
    await settle();
    expect(opts.claim).toHaveBeenCalledTimes(2);
    await loop.stop();
  });

  it('coalesces wake-ups during a claim and polls only once per empty pass', async () => {
    const opts = options();
    const claim = deferred<undefined>();
    opts.claim.mockReturnValueOnce(claim.promise);
    const loop = createClaimLoop(opts);
    for (let i = 0; i < 100; i++) loop.wake();
    claim.resolve(undefined);
    await vi.advanceTimersByTimeAsync(1999);
    expect(opts.claim).toHaveBeenCalledTimes(2);
    expect(loop.busy()).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(opts.claim).toHaveBeenCalledTimes(3);
    await loop.stop();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('cancels an idle wait on wake and shutdown', async () => {
    const opts = options();
    const waitForWake = vi.fn((_signal: AbortSignal) => new Promise<void>(() => {}));
    const loop = createClaimLoop({ ...opts, waitForWake });
    await settle();
    loop.wake();
    await settle();
    expect(waitForWake.mock.calls[0]![0].aborted).toBe(true);
    expect(opts.claim).toHaveBeenCalledTimes(2);
    await loop.stop();
    expect(waitForWake.mock.calls[1]![0].aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('abandons a claim that lands after evacuation and stays busy until release', async () => {
    const opts = options();
    const controller = new AbortController();
    const claim = deferred<number>();
    const abandoned = deferred<void>();
    opts.claim.mockReturnValueOnce(claim.promise);
    opts.onLateClaim.mockReturnValueOnce(abandoned.promise);
    const loop = createClaimLoop({ ...opts, signal: controller.signal });
    await loop.pause();
    controller.abort();
    claim.resolve(4);
    await settle();
    expect(opts.onLateClaim).toHaveBeenCalledWith(4);
    expect(opts.run).not.toHaveBeenCalled();
    expect(loop.busy()).toBe(1);
    abandoned.resolve();
    await loop.stop();
    expect(loop.busy()).toBe(0);
  });

  it('finishes a claim that lands during graceful shutdown', async () => {
    const opts = options();
    const claim = deferred<number>();
    opts.claim.mockReturnValueOnce(claim.promise);
    const loop = createClaimLoop(opts);
    const stopped = loop.stop();
    claim.resolve(7);
    await stopped;
    expect(opts.run).toHaveBeenCalledWith(7);
    expect(opts.onLateClaim).not.toHaveBeenCalled();
    expect(opts.claim).toHaveBeenCalledOnce();
  });

  it('releases reservations after errors and retries an empty slot on the next poll', async () => {
    const opts = options();
    opts.claim.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(1);
    opts.run.mockRejectedValueOnce(new Error('failed run'));
    const loop = createClaimLoop({ ...opts, pollMs: 10 });
    await settle();
    expect(loop.busy()).toBe(0);
    expect(opts.claim).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(10);
    expect(opts.run).toHaveBeenCalledOnce();
    expect(opts.log).toHaveBeenCalledTimes(2);
    expect(loop.busy()).toBe(0);
    await loop.stop();
  });
});
