import { describe, expect, it } from 'vitest';
import { LLMError } from '../../src/errors.ts';
import { createGatewayProvider, replicaOrder } from '../../src/providers/gateway.ts';
import { withRetry } from '../../src/retry.ts';
import type { GatewayEvent, GatewayRequest, RetryInfo, TextEvent } from '../../src/types.ts';

const req = { system: 's', messages: [{ role: 'user' as const, content: [] }] };

const ndjson = (events: GatewayEvent[], { end = true } = {}) =>
  new ReadableStream<Uint8Array>({
    start(controller) {
      const enc = new TextEncoder();
      const text = events.map((e) => JSON.stringify(e) + '\n').join('');
      // split mid-line, the way a socket delivers it
      const cut = Math.floor(text.length / 2);
      controller.enqueue(enc.encode(text.slice(0, cut)));
      controller.enqueue(enc.encode(text.slice(cut)));
      if (end) controller.close();
      else controller.error(new Error('socket hang up'));
    },
  });

const response = (text = 'hi'): GatewayEvent => ({
  type: 'response',
  response: {
    content: [{ type: 'text', text }],
    stopReason: 'end',
    usage: { inputTokens: 3, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 },
    model: 'm',
    latencyMs: 5,
  },
  servedBy: 'openai/m',
  queueMs: 2,
});

type Seen = { url: string; body: GatewayRequest; headers: Record<string, string> };

function fakeFetch(handle: (url: string) => Response | Error): {
  fetch: typeof fetch;
  seen: Seen[];
} {
  const seen: Seen[] = [];
  const fn = (input: URL, init?: RequestInit) => {
    const url = input.href;
    const out = handle(url);
    if (out instanceof Error) return Promise.reject(out);
    seen.push({
      url,
      body: JSON.parse(init!.body as string) as GatewayRequest,
      headers: init!.headers as Record<string, string>,
    });
    return Promise.resolve(out);
  };
  return { fetch: fn as unknown as typeof fetch, seen };
}

const base = {
  token: 't0k',
  tenantId: 'tenant-1',
  runId: 'run-1',
  attempt: 2,
  provider: 'openai' as const,
  model: 'm',
};

describe('createGatewayProvider', () => {
  it('sends the call and maps the event stream back onto the provider contract', async () => {
    const { fetch, seen } = fakeFetch(
      () =>
        new Response(
          ndjson([
            { type: 'queued', lane: 'openai-1' },
            { type: 'text', text: 'partial' },
            { type: 'retry', n: 1, of: 4, kind: 'rate_limit', status: 429, delayMs: 300 },
            { type: 'reset' },
            { type: 'failover', from: 'openai/m', to: 'gemini/g', reason: 'retries_exhausted' },
            { type: 'text', text: 'hi' },
            response(),
          ]),
        ),
    );
    const texts: TextEvent[] = [];
    const retries: RetryInfo[] = [];
    const failovers: string[] = [];
    const llm = createGatewayProvider({
      ...base,
      urls: ['http://gw:3002'],
      headers: () => ({ traceparent: '00-abc-def-01' }),
      onRetry: (info) => retries.push(info),
      onFailover: (e) => failovers.push(`${e.from}>${e.to}`),
      fetch,
    });

    const res = await llm.complete({ ...req, maxTokens: 100, onText: (e) => texts.push(e) });

    expect(res).toMatchObject({ servedBy: 'openai/m', content: [{ type: 'text', text: 'hi' }] });
    expect(res.retries).toEqual([{ kind: 'rate_limit', status: 429, ms: 300 }]);
    expect(texts).toEqual([
      { type: 'text', text: 'partial' },
      { type: 'reset' },
      { type: 'text', text: 'hi' },
    ]);
    expect(retries[0]).toMatchObject({ attempt: 1, maxAttempts: 4, delayMs: 300 });
    expect(retries[0]!.error.kind).toBe('rate_limit');
    expect(failovers).toEqual(['openai/m>gemini/g']);
    expect(seen[0]!.url).toBe('http://gw:3002/v1/complete');
    expect(seen[0]!.headers).toMatchObject({
      authorization: 'Bearer t0k',
      traceparent: '00-abc-def-01',
    });
    expect(seen[0]!.body).toEqual({
      tenantId: 'tenant-1',
      runId: 'run-1',
      attempt: 2,
      provider: 'openai',
      model: 'm',
      request: { system: 's', messages: req.messages, maxTokens: 100 },
    });
    expect(llm.retriesInside).toBe(true);
  });

  it('throws the final error event as a typed error', async () => {
    const { fetch } = fakeFetch(
      () =>
        new Response(
          ndjson([
            {
              type: 'error',
              kind: 'budget_exhausted',
              message: 'daily budget used',
              retryable: false,
            },
          ]),
        ),
    );
    const llm = createGatewayProvider({ ...base, urls: ['http://gw'], fetch });
    const err = await llm.complete(req).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(LLMError);
    expect(err).toMatchObject({ kind: 'budget_exhausted', retryable: false, infra: false });
  });

  it('is not retried by withRetry on budget_exhausted', async () => {
    let calls = 0;
    const { fetch } = fakeFetch(() => {
      calls++;
      return new Response(
        ndjson([{ type: 'error', kind: 'budget_exhausted', message: 'x', retryable: false }]),
      );
    });
    const llm = withRetry(createGatewayProvider({ ...base, urls: ['http://gw'], fetch }), {
      sleep: () => Promise.resolve(),
    });
    await expect(llm.complete(req)).rejects.toMatchObject({ kind: 'budget_exhausted' });
    expect(calls).toBe(1);
  });

  it('moves to the next replica only when it cannot connect', async () => {
    const { fetch, seen } = fakeFetch((url) =>
      url.startsWith('http://a')
        ? new TypeError('fetch failed')
        : new Response(ndjson([response()])),
    );
    const llm = createGatewayProvider({ ...base, urls: ['http://a', 'http://b'], fetch });
    for (let i = 0; i < 4; i++) await llm.complete(req);
    expect(seen.map((s) => s.url)).toEqual(Array(4).fill('http://b/v1/complete'));
  });

  it('does not try another replica once one answered', async () => {
    let calls = 0;
    const { fetch } = fakeFetch(() => {
      calls++;
      return new Response(ndjson([{ type: 'queued', lane: 'x' }], { end: false }));
    });
    const llm = createGatewayProvider({ ...base, urls: ['http://a', 'http://b'], fetch });
    const err = await llm.complete(req).catch((e: unknown) => e);
    expect(err).toMatchObject({ kind: 'network', infra: true });
    expect(calls).toBe(1);
  });

  it('reports a stream that ends without a final event as lost infra', async () => {
    const { fetch } = fakeFetch(() => new Response(ndjson([{ type: 'queued', lane: 'x' }])));
    const llm = createGatewayProvider({ ...base, urls: ['http://a'], fetch });
    await expect(llm.complete(req)).rejects.toMatchObject({ kind: 'network', infra: true });
  });

  it('reports every replica down as lost infra', async () => {
    const { fetch } = fakeFetch(() => new TypeError('fetch failed'));
    const llm = createGatewayProvider({ ...base, urls: ['http://a', 'http://b'], fetch });
    await expect(llm.complete(req)).rejects.toMatchObject({ kind: 'network', infra: true });
  });

  it('maps a refused request by its status', async () => {
    const { fetch } = fakeFetch(() => new Response('bad token', { status: 401 }));
    const llm = createGatewayProvider({ ...base, urls: ['http://a'], fetch });
    await expect(llm.complete(req)).rejects.toMatchObject({ kind: 'auth', status: 401 });
  });

  it('surfaces an abort as aborted', async () => {
    const abort = new AbortController();
    const fetch = ((_: unknown, init?: RequestInit) =>
      new Promise((_resolve, reject) => {
        init!.signal!.addEventListener('abort', () => reject(new DOMException('x', 'AbortError')));
      })) as typeof globalThis.fetch;
    const llm = createGatewayProvider({ ...base, urls: ['http://a', 'http://b'], fetch });
    const pending = llm.complete({ ...req, signal: abort.signal });
    abort.abort();
    await expect(pending).rejects.toMatchObject({ kind: 'aborted' });
  });
});

describe('replicaOrder', () => {
  it('starts at the turn and wraps', () => {
    expect(replicaOrder(['a', 'b', 'c'], 4)).toEqual(['b', 'c', 'a']);
  });
});
