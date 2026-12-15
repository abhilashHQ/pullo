import { DEFAULT_TENANT_ID, claimRun, createSession } from '@pullo/db';
import { expireLease, reset, testDb, type TestDb } from '@pullo/db/testing';
import { createMockProvider, LLMError, withRetry, type LLMProvider } from '@pullo/llm';
import { carrier, withSpan } from '@pullo/telemetry';
import { memoryTelemetry } from '@pullo/telemetry/testing';
import type { ReadableSpan } from '@opentelemetry/sdk-trace';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { executeRun } from '../src/execute.ts';
import { tracedLLM, tracedTools } from '../src/telemetry.ts';
import type { WorkerDeps } from '../src/types.ts';

let db: TestDb;
let otel: ReturnType<typeof memoryTelemetry>;
beforeAll(async () => {
  db = await testDb();
});
beforeEach(async () => {
  await reset(db);
  otel = memoryTelemetry();
});
afterEach(async () => {
  await otel.shutdown();
});

const reply = () => createMockProvider(() => ({ content: [{ type: 'text', text: 'hello' }] }));
const deps = (llm: LLMProvider): WorkerDeps => ({
  db,
  workerId: 'w',
  sandboxImage: 'unused',
  createLLM: () => llm,
  watchIntervalMs: 60_000,
  retry: { maxAttempts: 3, baseDelayMs: 1, maxDelayMs: 1 },
});

// a chat with no repository runs the whole attempt without a sandbox
const chatFromRequest = () =>
  withSpan('POST /sessions', {}, () =>
    createSession(db, { message: 'hi', mode: 'auto', traceContext: carrier() }, DEFAULT_TENANT_ID),
  );

const byName = (name: string) => otel.spans().filter((s) => s.name === name);
const parentOf = (span: ReadableSpan) => span.parentSpanContext?.spanId;

describe('turn traces', () => {
  it('hangs the attempt, its queue wait, phases and model calls off the request', async () => {
    const { run } = await chatFromRequest();
    expect(await executeRun(deps(reply()), run.id)).toMatchObject({ status: 'succeeded' });

    const [request] = byName('POST /sessions');
    const [attempt] = byName('turn.attempt');
    const [wait] = byName('queue.wait');
    const [agent] = byName('phase.agent');
    const [llm] = byName('llm.call');
    const traceId = request!.spanContext().traceId;
    expect(otel.spans().every((s) => s.spanContext().traceId === traceId)).toBe(true);
    expect(parentOf(attempt!)).toBe(request!.spanContext().spanId);
    expect(parentOf(wait!)).toBe(attempt!.spanContext().spanId);
    expect(parentOf(agent!)).toBe(attempt!.spanContext().spanId);
    expect(parentOf(llm!)).toBe(agent!.spanContext().spanId);
    expect(attempt!.attributes).toMatchObject({
      'run.attempt': 1,
      'run.outcome': 'completed',
      'run.status': 'succeeded',
    });
    expect(wait!.attributes).toMatchObject({ 'queue.reason': 'new' });

    expect((await otel.points('pullo.queue.wait'))[0]?.attributes).toEqual({ reason: 'new' });
    expect((await otel.points('pullo.run.finished'))[0]).toMatchObject({
      attributes: { status: 'succeeded', mode: 'auto' },
      value: 1,
    });
    expect(await otel.points('pullo.turn.duration')).toHaveLength(1);
  });

  it('records a takeover in the same trace, waiting from the dead worker’s last heartbeat', async () => {
    const { run } = await chatFromRequest();
    await claimRun(db, run.id, 'dead', 0);
    await expireLease(db, run.id);
    await executeRun(deps(reply()), run.id);

    const [request] = byName('POST /sessions');
    const [attempt] = byName('turn.attempt');
    const [wait] = byName('queue.wait');
    expect(attempt!.spanContext().traceId).toBe(request!.spanContext().traceId);
    expect(attempt!.attributes['run.attempt']).toBe(2);
    expect(wait!.attributes['queue.reason']).toBe('takeover');
    const waitedMs = (wait!.endTime[0] - wait!.startTime[0]) * 1000;
    expect(waitedMs).toBeGreaterThan(50 * 60_000);
    expect((await otel.points('pullo.run.takeovers'))[0]?.value).toBe(1);
  });
});

describe('model and tool spans', () => {
  it('covers retries in one model span and counts them', async () => {
    let calls = 0;
    const flaky: LLMProvider = {
      provider: 'mock',
      model: 'm',
      complete: (req) =>
        ++calls === 1
          ? Promise.reject(
              new LLMError({
                kind: 'server',
                provider: 'mock',
                message: 'overloaded',
                status: 503,
              }),
            )
          : reply().complete(req),
    };
    const { run } = await chatFromRequest();
    await executeRun(deps(flaky), run.id);
    const spans = byName('llm.call');
    expect(spans).toHaveLength(1);
    expect(spans[0]!.attributes).toMatchObject({ 'llm.retries': 1, 'llm.model': 'm' });
    expect((await otel.points('pullo.llm.retries'))[0]?.value).toBe(1);
    expect((await otel.points('pullo.llm.duration'))[0]?.attributes).toEqual({
      'llm.provider': 'mock',
      'llm.model': 'm',
      outcome: 'ok',
    });
  });

  it('records one failed model call and its retries when attempts run out', async () => {
    const failing = createMockProvider(
      () => new LLMError({ kind: 'server', provider: 'mock', message: 'overloaded' }),
      'm',
    );
    const llm = tracedLLM(withRetry(failing, { maxAttempts: 3, sleep: () => Promise.resolve() }));
    await expect(llm.complete({ system: 's', messages: [] })).rejects.toBeInstanceOf(LLMError);
    expect(failing.calls).toHaveLength(3);
    const attrs = { 'llm.provider': 'mock', 'llm.model': 'm' };
    expect(await otel.points('pullo.llm.duration')).toMatchObject([
      { attributes: { ...attrs, outcome: 'error' }, value: { count: 1 } },
    ]);
    expect(await otel.points('pullo.llm.retries')).toMatchObject([{ attributes: attrs, value: 2 }]);
    expect(byName('llm.call')[0]?.attributes['llm.retries']).toBe(2);
    expect(await otel.points('pullo.llm.tokens')).toEqual([]);
  });

  it('times tool calls by tool and outcome', async () => {
    const run = tracedTools(() => Promise.resolve({ content: 'nope', isError: true }));
    await run({} as never, { ok: true, id: 'c', name: 'grep', args: { pattern: 'x' } } as never);
    expect(byName('tool.grep')[0]!.attributes).toMatchObject({ 'tool.error': true });
    expect((await otel.points('pullo.tool.duration'))[0]?.attributes).toEqual({
      tool: 'grep',
      error: true,
    });
  });

  it('keeps the provider identity', () => {
    const llm = tracedLLM(reply());
    expect([llm.provider, llm.model]).toEqual(['mock', 'mock']);
  });
});
