import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { parseLanes, UnpricedModelError, type PriceTable } from '@pullo/gateway-core';
import {
  createGatewayProvider,
  LLMError,
  type CompletionRequest,
  type CompletionResponse,
  type GatewayEvent,
  type GatewayRequest,
  type LLMProvider,
  type RetryInfo,
  type TextEvent,
} from '@pullo/llm';
import { memoryTelemetry } from '@pullo/telemetry/testing';
import { afterEach, describe, expect, it } from 'vitest';
import { Gateway, type Upstreams } from '../src/gateway.ts';
import { handler } from '../src/http.ts';
import { cachedTenants, memoryLedger, type TenantInfo } from '../src/ledger.ts';

const prices: PriceTable = {
  version: 'test',
  models: {
    'openai/m': { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
    'gemini/g': { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
  },
};

const usage = { inputTokens: 100, outputTokens: 50, cacheReadTokens: 0, cacheWriteTokens: 0 };

const ok = (text = 'hi'): CompletionResponse => ({
  content: [{ type: 'text', text }],
  stopReason: 'end',
  usage,
  model: 'x',
  latencyMs: 1,
});

const fail = (status: number, extra: Partial<{ retryAfterMs: number }> = {}) =>
  new LLMError({
    kind: status === 429 ? 'rate_limit' : status >= 500 ? 'server' : 'bad_request',
    provider: 'openai',
    status,
    message: `upstream ${status}`,
    ...extra,
  });

type Script = (req: CompletionRequest, n: number) => Promise<CompletionResponse>;

/** Upstreams per lane name, counting the tries each lane got. */
function upstreams(scripts: Record<string, Script>) {
  const tries: Record<string, number> = {};
  const fn: Upstreams = (lane, model): LLMProvider => ({
    provider: lane.provider,
    model,
    complete: (req) => {
      const n = (tries[lane.name] = (tries[lane.name] ?? 0) + 1);
      return scripts[lane.name]!(req, n);
    },
  });
  return { fn, tries };
}

/** Resolves when the signal aborts, rejecting the way a real provider does. */
const hang = (req: CompletionRequest) =>
  new Promise<CompletionResponse>((_, reject) => {
    req.signal!.addEventListener('abort', () =>
      reject(new LLMError({ kind: 'aborted', provider: 'openai', message: 'aborted' })),
    );
  });

const LANES = JSON.stringify([
  { name: 'oa', provider: 'openai', keyEnv: 'K', ceiling: 1, models: ['m'] },
  { name: 'gm', provider: 'gemini', keyEnv: 'K', ceiling: 4, models: ['g'] },
]);

function setup(
  scripts: Record<string, Script>,
  tenants: Record<string, Partial<TenantInfo>> = {},
  ceilings = LANES,
  ledgerOpts: { renewEveryMs?: number } = {},
) {
  const ups = upstreams(scripts);
  const mem = memoryLedger(tenants, ledgerOpts);
  const gateway = new Gateway({
    lanes: parseLanes(ceilings, 1),
    chains: { 'openai/m': ['gemini/g'] },
    prices,
    upstreams: ups.fn,
    ledger: mem.ledger,
    tenant: cachedTenants(mem.ledger),
    replica: 'r1',
    backoffMs: () => 0,
  });
  return { gateway, ...ups, ...mem };
}

const call = (over: Partial<GatewayRequest> = {}): GatewayRequest => ({
  tenantId: 't1',
  runId: 'run-1',
  attempt: 1,
  provider: 'openai',
  model: 'm',
  request: { system: 's', messages: [{ role: 'user', content: [{ type: 'text', text: 'go' }] }] },
  ...over,
});

function run(gateway: Gateway, req = call(), signal = new AbortController().signal) {
  const events: GatewayEvent[] = [];
  const done = gateway.complete(req, (e) => events.push(e), signal);
  return { events, done };
}

const tick = () => new Promise((r) => setTimeout(r, 5));

describe('gateway dispatch', () => {
  it('retries at the head of the queue without charging the tenant again', async () => {
    const { gateway, tries } = setup({
      oa: (_, n) => (n < 3 ? Promise.reject(fail(503)) : Promise.resolve(ok())),
      gm: () => Promise.resolve(ok()),
    });
    const { events, done } = run(gateway);
    const summary = await done;
    expect(summary).toMatchObject({ status: 'ok', tries: 3, servedBy: 'openai/m' });
    expect(tries.oa).toBe(3);
    expect(events.filter((e) => e.type === 'retry')).toMatchObject([
      { n: 1, of: 4, kind: 'server', status: 503 },
      { n: 2, of: 4, kind: 'server', status: 503 },
    ]);
    expect(events.at(-1)).toMatchObject({ type: 'response', servedBy: 'openai/m' });
    // charged the estimate once at dispatch, settled to the actual 150 tokens: no double charge
    expect(gateway.lanes[0]!.queue.vtime('t1')).toBe(150);
  });

  it('fails over to the next model once a call used its tries on a lane', async () => {
    const { gateway, tries, rows } = setup({
      oa: () => Promise.reject(fail(429)),
      gm: () => Promise.resolve(ok()),
    });
    const { events, done } = run(gateway);
    expect(await done).toMatchObject({ status: 'ok', tries: 5, failedOver: true });
    expect(tries).toEqual({ oa: 4, gm: 1 });
    expect(events).toContainEqual({
      type: 'failover',
      from: 'openai/m',
      to: 'gemini/g',
      reason: 'retries_exhausted',
    });
    expect(events.at(-1)).toMatchObject({ type: 'response', servedBy: 'gemini/g' });
    expect(rows[0]).toMatchObject({ requested: 'openai/m', served: 'gemini/g', failedOver: true });
    // one charge, on the lane the call entered
    expect(gateway.lanes[1]!.queue.vtime('t1')).toBe(0);
    expect(gateway.lanes[0]!.queue.vtime('t1')).toBe(150);
  });

  it('fails over when the breaker opens, and skips an open lane at admission', async () => {
    const { gateway, tries } = setup({
      oa: () => Promise.reject(fail(503)),
      gm: () => Promise.resolve(ok()),
    });
    // 4 failures: retries exhausted, breaker still closed
    expect(await run(gateway).done).toMatchObject({ failedOver: true, tries: 5 });
    expect(gateway.lanes[0]!.breaker.state).toBe('closed');
    // the 5th failure in a row opens it mid-call
    const second = run(gateway);
    expect(await second.done).toMatchObject({ failedOver: true, tries: 2 });
    expect(second.events).toContainEqual(expect.objectContaining({ reason: 'breaker_open' }));
    expect(gateway.lanes[0]!.breaker.state).toBe('open');
    // an open lane takes no dispatch: the next call goes straight to the fallback
    const third = run(gateway);
    expect(await third.done).toMatchObject({ failedOver: true, tries: 1, servedBy: 'gemini/g' });
    expect(third.events[0]).toMatchObject({ type: 'failover', reason: 'breaker_open' });
    expect(tries.oa).toBe(5);
  });

  it('ends with the last error when the chain is spent', async () => {
    const { gateway } = setup({
      oa: () => Promise.reject(fail(503)),
      gm: () => Promise.reject(fail(400)),
    });
    const { events, done } = run(gateway);
    expect(await done).toMatchObject({ status: 'error' });
    expect(events.at(-1)).toEqual({
      type: 'error',
      kind: 'bad_request',
      status: 400,
      message: 'upstream 400',
      retryable: false,
    });
  });

  it('drops a call aborted while queued, without touching the upstream', async () => {
    let release!: (r: CompletionResponse) => void;
    const { gateway, tries, rows } = setup({
      oa: () => new Promise((r) => (release = r)),
      gm: () => Promise.resolve(ok()),
    });
    const first = run(gateway);
    const abort = new AbortController();
    const second = run(gateway, call({ tenantId: 't2' }), abort.signal);
    await tick();
    expect(gateway.lanes[0]!.queue.size()).toBe(1);
    abort.abort();
    expect(await second.done).toMatchObject({ status: 'aborted', tries: 0 });
    expect(second.events.map((e) => e.type)).toEqual(['queued']);
    expect(gateway.lanes[0]!.queue.size()).toBe(0);
    release(ok());
    expect(await first.done).toMatchObject({ status: 'ok' });
    expect(tries.oa).toBe(1);
    expect(rows.map((r) => r.status).sort()).toEqual(['aborted', 'ok']);
  });

  it('aborts the upstream call of a call aborted in flight and frees its slot', async () => {
    const { gateway, rows } = setup({ oa: hang, gm: () => Promise.resolve(ok()) });
    const abort = new AbortController();
    const { events, done } = run(gateway, call(), abort.signal);
    await tick();
    expect(gateway.lanes[0]!.inflight).toBe(1);
    abort.abort();
    expect(await done).toMatchObject({ status: 'aborted', tries: 1 });
    expect(events.some((e) => e.type === 'error' || e.type === 'response')).toBe(false);
    expect(gateway.lanes[0]!.inflight).toBe(0);
    expect(rows[0]).toMatchObject({ status: 'aborted', costMicroUsd: 0 });
  });

  it('refuses a tenant past its budget before the upstream is called', async () => {
    const { gateway, tries, reserved } = setup(
      { oa: () => Promise.resolve(ok()), gm: () => Promise.resolve(ok()) },
      { t1: { budgetMicroUsd: 10 } },
    );
    const { events, done } = run(gateway);
    expect(await done).toMatchObject({ status: 'error' });
    expect(events.at(-1)).toMatchObject({
      type: 'error',
      kind: 'budget_exhausted',
      retryable: false,
    });
    expect(tries.oa).toBeUndefined();
    expect(reserved('t1')).toBe(0);
    expect(gateway.lanes[0]!.inflight).toBe(0);
  });

  it('reserves within the budget and settles to the actual cost', async () => {
    const { gateway, spent, reserved, rows } = setup(
      { oa: () => Promise.resolve(ok()), gm: () => Promise.resolve(ok()) },
      { t1: { budgetMicroUsd: 1_000_000 } },
    );
    expect(await run(gateway).done).toMatchObject({ status: 'ok' });
    // 100 input x 1 + 50 output x 2 micro-USD per token
    expect(spent('t1')).toBe(200);
    expect(reserved('t1')).toBe(0);
    expect(rows[0]).toMatchObject({ costMicroUsd: 200, priceVersion: 'test', tries: 1 });
  });

  it('enforces a budget set while the tenant is cached as unlimited', async () => {
    const tenants: Record<string, Partial<TenantInfo>> = { t1: {} };
    const { gateway, tries } = setup(
      { oa: () => Promise.resolve(ok()), gm: () => Promise.resolve(ok()) },
      tenants,
    );
    expect(await run(gateway).done).toMatchObject({ status: 'ok' });
    tenants.t1!.budgetMicroUsd = 0;
    const { events, done } = run(gateway);
    await done;
    expect(events.at(-1)).toMatchObject({ type: 'error', kind: 'budget_exhausted' });
    expect(tries.oa).toBe(1);
  });

  it('keeps renewing the reservation of a live call, and stops once it settles', async () => {
    let release!: () => void;
    const { gateway, renewed, reserved } = setup(
      {
        oa: () => new Promise((resolve) => (release = () => resolve(ok()))),
        gm: () => Promise.resolve(ok()),
      },
      { t1: { budgetMicroUsd: 1_000_000 } },
      LANES,
      { renewEveryMs: 5 },
    );
    const { done } = run(gateway);
    await new Promise((r) => setTimeout(r, 40));
    expect(reserved('t1')).toBeGreaterThan(0);
    const held = renewed.flat();
    expect(held.length).toBeGreaterThanOrEqual(2);
    expect(new Set(held).size).toBe(1);
    release();
    await done;
    const after = renewed.length;
    await new Promise((r) => setTimeout(r, 30));
    expect(renewed.slice(after).flat()).toEqual([]);
    gateway.close();
  });

  it('counts settled tokens per tenant by direction', async () => {
    const otel = memoryTelemetry();
    try {
      const { gateway } = setup({
        oa: () =>
          Promise.resolve({
            ...ok(),
            usage: { inputTokens: 70, outputTokens: 30, cacheReadTokens: 400, cacheWriteTokens: 5 },
          }),
        gm: () => Promise.resolve(ok()),
      });
      await run(gateway).done;
      const points = await otel.points('pullo.gateway.tokens');
      const by = Object.fromEntries(
        points.map((p) => [
          `${String(p.attributes.tenant)}/${String(p.attributes.direction)}`,
          p.value,
        ]),
      );
      expect(by).toEqual({ 't1/in': 75, 't1/out': 30, 't1/cached': 400 });
    } finally {
      await otel.shutdown();
    }
  });

  it('refuses an unpriced model at admission without calling the upstream', async () => {
    const { gateway, tries, rows } = setup({
      oa: () => Promise.resolve(ok()),
      gm: () => Promise.resolve(ok()),
    });
    const { events, done } = run(gateway, call({ provider: 'gemini', model: 'free?' }));
    await done;
    expect(events.at(-1)).toMatchObject({ type: 'error', kind: 'bad_request', retryable: false });
    expect(tries).toEqual({});
    expect(rows).toMatchObject([{ status: 'error', costMicroUsd: 0 }]);
  });

  it('will not start with an unpriced model in a chain or a lane', () => {
    const base = {
      lanes: parseLanes(LANES, 1),
      prices,
      upstreams: upstreams({}).fn,
      ledger: memoryLedger().ledger,
      tenant: () => Promise.resolve({ weight: 1, budgetMicroUsd: null }),
      replica: 'r1',
    };
    expect(() => new Gateway({ ...base, chains: { 'openai/m': ['openai/nope'] } })).toThrow(
      UnpricedModelError,
    );
    const lanes = parseLanes(
      JSON.stringify([{ provider: 'openai', keyEnv: 'K', ceiling: 1, models: ['m', 'x'] }]),
      1,
    );
    expect(() => new Gateway({ ...base, lanes, chains: {} })).toThrow(/openai\/x has no price/);
  });

  it('pauses the lane for a Retry-After', async () => {
    const { gateway, tries } = setup({
      oa: (_, n) =>
        n === 1 ? Promise.reject(fail(429, { retryAfterMs: 60 })) : Promise.resolve(ok()),
      gm: () => Promise.resolve(ok()),
    });
    const started = Date.now();
    const { events, done } = run(gateway);
    expect(await done).toMatchObject({ status: 'ok', tries: 2 });
    expect(Date.now() - started).toBeGreaterThanOrEqual(55);
    expect(events).toContainEqual(expect.objectContaining({ type: 'retry', delayMs: 60 }));
    expect(tries.oa).toBe(2);
    expect(gateway.lanes[0]!.aimd.limit).toBe(1);
  });
});

describe('gateway over http', () => {
  const servers: Server[] = [];
  afterEach(async () => {
    await Promise.all(servers.splice(0).map((s) => new Promise((r) => s.close(r))));
  });

  async function listen(gateway: Gateway) {
    const server = createServer(handler(gateway, 'a-token-of-sixteen'));
    servers.push(server);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }

  const client = (urls: string[], token = 'a-token-of-sixteen', onRetry?: (i: RetryInfo) => void) =>
    createGatewayProvider({
      urls,
      token,
      tenantId: 't1',
      runId: 'run-1',
      attempt: 1,
      provider: 'openai',
      model: 'm',
      ...(onRetry ? { onRetry } : {}),
    });

  it('round-trips a call: streamed text, retries and the response', async () => {
    const { gateway } = setup({
      oa: (req, n) => {
        req.onText?.({ type: 'text', text: `try ${n}` });
        return n === 1 ? Promise.reject(fail(503)) : Promise.resolve(ok('done'));
      },
      gm: () => Promise.resolve(ok()),
    });
    const url = await listen(gateway);
    const text: TextEvent[] = [];
    const retries: RetryInfo[] = [];
    const res = await client([url], undefined, (i) => retries.push(i)).complete({
      ...call().request,
      onText: (e) => text.push(e),
    });
    expect(res).toMatchObject({ content: [{ type: 'text', text: 'done' }], servedBy: 'openai/m' });
    expect(res.retries).toEqual([{ kind: 'server', status: 503, ms: 0 }]);
    expect(text).toEqual([
      { type: 'text', text: 'try 1' },
      { type: 'reset' },
      { type: 'text', text: 'try 2' },
    ]);
    expect(retries).toMatchObject([{ attempt: 1, maxAttempts: 4 }]);
  });

  it('maps a budget refusal to a non-retryable typed error', async () => {
    const { gateway } = setup(
      { oa: () => Promise.resolve(ok()), gm: () => Promise.resolve(ok()) },
      { t1: { budgetMicroUsd: 0 } },
    );
    const url = await listen(gateway);
    const err = await client([url])
      .complete(call().request)
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(LLMError);
    expect(err).toMatchObject({ kind: 'budget_exhausted', retryable: false });
  });

  it('reports lane state behind the token', async () => {
    const { gateway } = setup({ oa: () => Promise.resolve(ok()), gm: () => Promise.resolve(ok()) });
    const url = await listen(gateway);
    expect((await fetch(`${url}/v1/lanes`)).status).toBe(401);
    const res = await fetch(`${url}/v1/lanes`, {
      headers: { authorization: 'Bearer a-token-of-sixteen' },
    });
    expect(await res.json()).toEqual({
      lanes: [
        {
          name: 'oa',
          limit: 1,
          inflight: 0,
          paused: false,
          pausedForMs: 0,
          breaker: 'closed',
          queued: 0,
        },
        {
          name: 'gm',
          limit: 4,
          inflight: 0,
          paused: false,
          pausedForMs: 0,
          breaker: 'closed',
          queued: 0,
        },
      ],
    });
    expect((await fetch(`${url}/healthz`)).status).toBe(200);
  });

  it('rejects a wrong token', async () => {
    const { gateway } = setup({ oa: () => Promise.resolve(ok()), gm: () => Promise.resolve(ok()) });
    const url = await listen(gateway);
    const err = await client([url], 'not-the-token-at-all')
      .complete(call().request)
      .catch((e: unknown) => e);
    expect(err).toMatchObject({ kind: 'auth', status: 401 });
  });

  it('moves to the next replica when one is down', async () => {
    const { gateway } = setup({ oa: () => Promise.resolve(ok()), gm: () => Promise.resolve(ok()) });
    const live = await listen(gateway);
    const dead = createServer();
    await new Promise<void>((r) => dead.listen(0, '127.0.0.1', r));
    const deadUrl = `http://127.0.0.1:${(dead.address() as AddressInfo).port}`;
    await new Promise((r) => dead.close(r));
    const provider = client([deadUrl, live]);
    for (let i = 0; i < 3; i++) {
      expect(await provider.complete(call().request)).toMatchObject({ servedBy: 'openai/m' });
    }
  });

  it('aborts the gateway call when the client goes away', async () => {
    const { gateway, rows } = setup({ oa: hang, gm: () => Promise.resolve(ok()) });
    const url = await listen(gateway);
    const abort = new AbortController();
    const pending = client([url])
      .complete({ ...call().request, signal: abort.signal })
      .catch((e: unknown) => e);
    await new Promise((r) => setTimeout(r, 50));
    expect(gateway.lanes[0]!.inflight).toBe(1);
    abort.abort();
    expect(await pending).toMatchObject({ kind: 'aborted' });
    await expect.poll(() => rows[0]?.status).toBe('aborted');
    expect(gateway.lanes[0]!.inflight).toBe(0);
  });
});
