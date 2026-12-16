import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  carrier,
  contextFrom,
  gauge,
  meters,
  observeTenantSlotSeconds,
  recordSpan,
  startTelemetry,
  trace,
  withSpan,
} from '../src/index.ts';
import { memoryTelemetry } from '../src/testing.ts';

let otel: ReturnType<typeof memoryTelemetry>;
beforeAll(() => {
  otel = memoryTelemetry();
});
beforeEach(() => otel.reset());
afterAll(async () => {
  await otel.shutdown();
});

describe('spans', () => {
  it('nests spans through awaits and ends them', async () => {
    await withSpan('outer', { a: 1 }, async () => {
      await new Promise((r) => setTimeout(r, 5));
      await withSpan('inner', {}, () => Promise.resolve());
    });
    const [inner, outer] = otel.spans();
    expect(outer?.name).toBe('outer');
    expect(inner?.parentSpanContext?.spanId).toBe(outer?.spanContext().spanId);
    expect(outer?.attributes).toMatchObject({ a: 1 });
  });

  it('records a throw as the span error and rethrows it', async () => {
    await expect(withSpan('fails', {}, () => Promise.reject(new Error('boom')))).rejects.toThrow(
      'boom',
    );
    expect(otel.spans()[0]?.status).toMatchObject({ code: 2, message: 'boom' });
  });

  it('joins work in another process to the trace through a stored carrier', async () => {
    const stored = await withSpan('api request', {}, () => Promise.resolve(carrier()));
    expect(stored.traceparent).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/);

    await withSpan('worker attempt', {}, () => Promise.resolve(), contextFrom(stored));
    const [request, attempt] = otel.spans();
    expect(attempt?.spanContext().traceId).toBe(request?.spanContext().traceId);
    expect(attempt?.parentSpanContext?.spanId).toBe(request?.spanContext().spanId);
  });

  it('starts a fresh trace from a missing carrier', async () => {
    await withSpan('orphan', {}, () => Promise.resolve(), contextFrom(null));
    expect(otel.spans()[0]?.parentSpanContext).toBeUndefined();
  });

  it('records a span for something that already happened, with its real times', () => {
    const start = Date.now() - 5000;
    const end = Date.now() - 1000;
    recordSpan('queue.wait', start, end, { reason: 'new' });
    const span = otel.spans()[0]!;
    const ms = (t: [number, number]) => t[0] * 1000 + t[1] / 1e6;
    expect(ms(span.startTime)).toBeCloseTo(start, -1);
    expect(ms(span.endTime)).toBeCloseTo(end, -1);
    expect(trace.getActiveSpan()).toBeUndefined();
  });
});

describe('metrics', () => {
  it('observes the persisted service total without adding it again on collection', async () => {
    let seconds = 5;
    observeTenantSlotSeconds(() => Promise.resolve([{ tenant: 'acme', seconds }]));
    const read = async () => (await otel.points('vouch.tenant.slot_seconds'))[0];
    expect(await read()).toMatchObject({ value: 5, attributes: { tenant: 'acme' } });
    expect((await read())?.value).toBe(5);
    seconds = 8;
    expect((await read())?.value).toBe(8);
  });

  it('buckets durations in seconds', async () => {
    meters().queueWait.record(0.3, { reason: 'new' });
    meters().queueWait.record(45, { reason: 'takeover' });
    const points = await otel.points('vouch.queue.wait');
    const byReason = Object.fromEntries(
      points.map((p) => [String(p.attributes.reason), p.value as { count: number; sum: number }]),
    );
    expect(byReason.new).toMatchObject({ count: 1, sum: 0.3 });
    expect(byReason.takeover).toMatchObject({ count: 1, sum: 45 });
  });

  it('reads gauges when metrics are collected', async () => {
    let busy = 2;
    gauge('vouch.test.busy', 'test', (observe) => observe(busy));
    expect((await otel.points('vouch.test.busy'))[0]?.value).toBe(2);
    busy = 5;
    expect((await otel.points('vouch.test.busy')).at(-1)?.value).toBe(5);
  });
});

describe('startTelemetry', () => {
  it('stays off without an OTLP endpoint', async () => {
    const t = startTelemetry('test', {});
    expect(t.enabled).toBe(false);
    await t.shutdown();
  });
});
