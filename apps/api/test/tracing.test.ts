import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { claimRun, createApiKey, DEFAULT_TENANT_ID, getRunForTenant, suspendRun } from '@pullo/db';
import { reset, testDb, type TestDb } from '@pullo/db/testing';
import { createMockProvider } from '@pullo/llm';
import { memoryTelemetry } from '@pullo/telemetry/testing';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.ts';
import { fakeLive } from './fake-live.ts';

let db: TestDb;
let server: Server;
let base: string;
let authorization: string;
let otel: ReturnType<typeof memoryTelemetry>;

beforeAll(async () => {
  otel = memoryTelemetry();
  db = await testDb();
  authorization = `Bearer ${await createApiKey(db, DEFAULT_TENANT_ID)}`;
  const app = createApp({
    db,
    enqueue: () => Promise.resolve(),
    enqueuePublish: () => Promise.resolve(),
    createLLM: () => createMockProvider(() => ({ content: [{ type: 'text', text: 'x' }] })),
    ready: () => Promise.resolve({ db: true }),
    live: () => fakeLive().reader(),
  });
  server = app.listen(0);
  base = `http://localhost:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  server.close();
  await otel.shutdown();
});

beforeEach(async () => {
  await reset(db);
  otel.reset();
});

const traceId = '4bf92f3577b34da6a3ce929d0e0e4736';
const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
  fetch(`${base}${path}`, {
    method: 'POST',
    headers: { authorization, 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });

describe('request tracing', () => {
  it('stores the request trace on the turn it creates, inside an incoming trace', async () => {
    const res = await post(
      '/sessions',
      { message: 'hi', mode: 'auto' },
      { traceparent: `00-${traceId}-00f067aa0ba902b7-01` },
    );
    const { run } = (await res.json()) as { run: { id: string } };

    const stored = (await getRunForTenant(db, run.id, DEFAULT_TENANT_ID))!.traceContext!;
    expect(stored.traceparent).toContain(traceId);

    await expect.poll(() => otel.spans().length).toBe(1);
    const span = otel.spans()[0]!;
    expect(span.name).toBe('POST /sessions');
    expect(span.spanContext().traceId).toBe(traceId);
    expect(span.attributes).toMatchObject({
      'http.route': '/sessions',
      'http.response.status_code': 201,
    });
    expect(stored.traceparent).toContain(span.spanContext().spanId);
  });

  it('starts a new trace without an incoming one, and skips health checks', async () => {
    await fetch(`${base}/healthz`);
    const res = await post('/sessions', { message: 'hi', mode: 'auto' });
    const { run } = (await res.json()) as { run: { id: string } };
    await expect.poll(() => otel.spans().length).toBe(1);
    expect(
      (await getRunForTenant(db, run.id, DEFAULT_TENANT_ID))!.traceContext!.traceparent,
    ).toContain(otel.spans()[0]!.spanContext().traceId);
  });

  it('times how long an approval waited for its decision', async () => {
    const res = await post('/runs', {
      repoUrl: 'https://github.com/a/b',
      task: 't',
      testCommand: 'npm test',
    });
    const { run } = (await res.json()) as { run: { id: string } };
    const { attempt } = (await claimRun(db, run.id, 'w'))!;
    const approval = (await suspendRun(db, run.id, attempt, {
      step: 1,
      callId: 'c',
      tool: 'run_command',
      args: {},
    }))!;
    const path = `/approvals/${approval.id}`;
    expect((await post(path, { decision: 'allow' })).status).toBe(200);
    expect((await getRunForTenant(db, run.id, DEFAULT_TENANT_ID))?.status).toBe('queued');
    expect((await post(path, { decision: 'deny' })).status).toBe(409);
    expect((await post(`/approvals/${run.id}`, { decision: 'allow' })).status).toBe(404);
    const [point] = await otel.points('pullo.approval.wait');
    expect(point?.attributes).toEqual({ decision: 'allowed' });
    expect((point?.value as { count: number }).count).toBe(1);
  });
});
