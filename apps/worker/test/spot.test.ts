import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { watchSpot } from '../src/spot.ts';

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

function spot() {
  const worker = {
    pause: vi.fn().mockResolvedValue(undefined),
    resume: vi.fn().mockResolvedValue(undefined),
  };
  const evacuate = new AbortController();
  const abort = vi.spyOn(evacuate, 'abort');
  const fetch = vi.fn<typeof globalThis.fetch>();
  const log = vi.fn();
  const stop = watchSpot({ worker, evacuate, fetch, log });
  return { worker, abort, fetch, log, stop };
}

describe('Spot interruption polling', () => {
  it('uses an IMDSv2 token and ignores a 404', async () => {
    const { worker, abort, fetch, log, stop } = spot();
    fetch.mockResolvedValueOnce(new Response('token'));
    fetch.mockResolvedValueOnce(new Response(null, { status: 404 }));
    await vi.advanceTimersByTimeAsync(5000);
    expect(fetch).toHaveBeenNthCalledWith(
      1,
      'http://169.254.169.254/latest/api/token',
      expect.objectContaining({
        method: 'PUT',
        headers: { 'X-aws-ec2-metadata-token-ttl-seconds': '60' },
      }),
    );
    expect(fetch).toHaveBeenNthCalledWith(
      2,
      'http://169.254.169.254/latest/meta-data/spot/instance-action',
      expect.objectContaining({
        method: 'GET',
        headers: { 'X-aws-ec2-metadata-token': 'token' },
      }),
    );
    expect(worker.pause).not.toHaveBeenCalled();
    expect(abort).not.toHaveBeenCalled();
    expect(log).not.toHaveBeenCalled();
    stop();
  });

  it('logs a failed request, retries, then pauses before evacuating exactly once', async () => {
    const { worker, abort, fetch, log } = spot();
    fetch.mockRejectedValueOnce(new Error('unreachable'));
    fetch.mockResolvedValueOnce(new Response('token'));
    fetch.mockResolvedValueOnce(Response.json({ action: 'terminate' }));
    await vi.advanceTimersByTimeAsync(5000);
    expect(log).toHaveBeenCalledWith(expect.stringContaining('unreachable'));
    expect(abort).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(15_000);
    expect(worker.pause).toHaveBeenCalledWith();
    expect(worker.pause).toHaveBeenCalledBefore(abort);
    expect(abort).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledTimes(3);
  });
});
