import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { listenForRuns } from '../src/listen.ts';

const { Client } = vi.hoisted(() => ({ Client: vi.fn() }));
vi.mock('pg', () => ({ default: { Client } }));

class FakeClient extends EventEmitter {
  connect = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
  query = vi.fn<(query: string) => Promise<void>>().mockResolvedValue(undefined);
  end = vi.fn(() => {
    this.emit('end');
    return Promise.resolve();
  });
}

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
  Client.mockReset();
});

function start(...clients: FakeClient[]) {
  for (const client of clients)
    Client.mockImplementationOnce(function () {
      return client;
    });
  const url = 'postgres://direct/pullo';
  const onWake = vi.fn();
  const log = vi.fn();
  const stop = listenForRuns({ url, onWake, log });
  return { url, onWake, stop, log };
}

describe('listenForRuns', () => {
  it('rescans after LISTEN and on each notification, then stops without reconnecting', async () => {
    const client = new FakeClient();
    const { url, onWake, stop } = start(client);
    expect(Client).toHaveBeenCalledWith(expect.objectContaining({ connectionString: url }));
    expect(onWake).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(0);
    expect(client.query).toHaveBeenCalledWith('LISTEN pullo_runs');
    expect(client.query).toHaveBeenCalledBefore(onWake);
    client.emit('notification', { channel: 'pullo_runs' });
    client.emit('notification', { channel: 'pullo_runs' });
    expect(onWake).toHaveBeenCalledTimes(3);
    await stop();
    expect(client.end).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('backs off after connect and LISTEN failures and rescans after reconnect', async () => {
    const first = new FakeClient();
    const second = new FakeClient();
    const third = new FakeClient();
    const fourth = new FakeClient();
    second.connect.mockRejectedValueOnce(new Error('offline'));
    third.query.mockRejectedValueOnce(new Error('disconnected'));
    const { onWake, stop } = start(first, second, third, fourth);
    await vi.advanceTimersByTimeAsync(0);
    first.emit('error', new Error('lost connection'));
    first.emit('end');
    await vi.advanceTimersByTimeAsync(249);
    expect(Client).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(500);
    expect(Client).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1000);
    expect(Client).toHaveBeenCalledTimes(3);
    expect(onWake).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1);
    expect(fourth.query).toHaveBeenCalledWith('LISTEN pullo_runs');
    expect(onWake).toHaveBeenCalledTimes(2);
    await stop();
  });

  it('cancels a pending reconnect on shutdown', async () => {
    const client = new FakeClient();
    const { stop } = start(client);
    await vi.advanceTimersByTimeAsync(0);
    client.emit('end');
    expect(vi.getTimerCount()).toBe(1);
    await stop();
    expect(vi.getTimerCount()).toBe(0);
  });
});
