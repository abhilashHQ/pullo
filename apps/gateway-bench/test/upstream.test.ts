import { createOpenAICompatibleProvider, LLMError, type CompletionRequest } from '@pullo/llm';
import { afterEach, describe, expect, it } from 'vitest';
import { upstreamSchema } from '../src/config.ts';
import { startFakeUpstream, marker, type FakeUpstream } from '../src/upstream.ts';

let clock = 0;
const now = () => clock;
const started: FakeUpstream[] = [];

async function upstream(overrides: Record<string, unknown> = {}, seed = 1) {
  const cfg = upstreamSchema.parse({
    name: 'p',
    port: 0,
    model: 'fake',
    concurrency: [{ atMs: 0, limit: 1 }],
    retryAfterMs: 700,
    errorLatencyMs: 0,
    latency: { ttftMs: 40, msPerToken: 1, outputTokens: [10, 10], jitter: 0 },
    ...overrides,
  });
  const up = await startFakeUpstream(cfg, { seed, now });
  started.push(up);
  return {
    up,
    llm: createOpenAICompatibleProvider({
      provider: 'openai',
      model: 'fake',
      apiKey: 'x',
      baseURL: up.baseURL,
      timeoutMs: 5000,
    }),
  };
}

const request = (id: string, systemChars = 40): CompletionRequest => ({
  system: 'x'.repeat(systemChars),
  messages: [{ role: 'user', content: [{ type: 'text', text: `${marker(id, 'A')} go` }] }],
});

const failure = async (p: Promise<unknown>) => {
  const err = await p.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(LLMError);
  return err as LLMError;
};

afterEach(async () => {
  clock = 0;
  await Promise.all(started.splice(0).map((u) => u.close()));
});

describe('fake upstream', () => {
  it('speaks streaming and non-streaming chat completions with tools and cached tokens', async () => {
    const { llm } = await upstream();
    const tools = [{ name: 'read_file', description: 'read', inputSchema: { type: 'object' } }];
    const texts: string[] = [];
    const streamed = await llm.complete({
      ...request('c1', 6000),
      tools,
      onText: (e) => {
        if (e.type === 'text') texts.push(e.text);
      },
    });
    expect(texts.join('')).toBe('ok '.repeat(10));
    expect(streamed.stopReason).toBe('tool_use');
    expect(streamed.content.find((b) => b.type === 'tool_call')).toMatchObject({
      name: 'read_file',
    });
    expect(streamed.usage).toMatchObject({ outputTokens: 10, cacheReadTokens: 0 });

    const plain = await llm.complete(request('c2', 6000));
    expect(plain.stopReason).toBe('end');
    expect(plain.usage.inputTokens + plain.usage.cacheReadTokens).toBeGreaterThan(1024);
    expect(plain.usage.cacheReadTokens).toBeGreaterThan(0);
    expect(plain.usage.cacheReadTokens % 128).toBe(0);
  });

  it('429s with Retry-After beyond the true concurrency limit, and follows limit steps', async () => {
    const { up, llm } = await upstream({
      concurrency: [
        { atMs: 0, limit: 1 },
        { atMs: 1000, limit: 2 },
      ],
    });
    const [a, b] = await Promise.allSettled([
      llm.complete(request('a')),
      llm.complete(request('b')),
    ]);
    const outcomes = [a, b].map((r) => r.status);
    expect(outcomes.sort()).toEqual(['fulfilled', 'rejected']);
    const err = [a, b].find((r) => r.status === 'rejected')!.reason as LLMError;
    expect(err).toMatchObject({ kind: 'rate_limit', status: 429, retryAfterMs: 700 });
    expect(up.records.map((r) => r.outcome).sort()).toEqual(['ok', 'rate_limit_concurrency']);

    clock = 1000;
    const both = await Promise.allSettled([llm.complete(request('c')), llm.complete(request('d'))]);
    expect(both.map((r) => r.status)).toEqual(['fulfilled', 'fulfilled']);
  });

  it('enforces TPM with Retry-After until the bucket has room', async () => {
    // 1000 tokens per second, bucket of one second: about one 700-token request.
    const { up, llm } = await upstream({
      tpm: 60_000,
      tpmWindowMs: 1000,
      concurrency: [{ atMs: 0, limit: 10 }],
    });
    await llm.complete(request('a', 2800));
    const err = await failure(llm.complete(request('b', 2800)));
    expect(err.kind).toBe('rate_limit');
    expect(err.retryAfterMs).toBeGreaterThan(0);
    expect(err.retryAfterMs).toBeLessThanOrEqual(1000);
    clock = err.retryAfterMs!;
    await expect(llm.complete(request('b', 2800))).resolves.toBeDefined();
    expect(up.records.map((r) => r.outcome)).toEqual(['ok', 'rate_limit_tpm', 'ok']);
  });

  it('runs the fault schedule: a 503 storm, then an outage, then healthy', async () => {
    const { up, llm } = await upstream({
      concurrency: [{ atMs: 0, limit: 10 }],
      faults: [
        { kind: '503', startMs: 100, endMs: 200, p: 1 },
        { kind: 'refuse', startMs: 200, endMs: 300 },
      ],
    });
    await llm.complete(request('before'));
    clock = 150;
    expect(await failure(llm.complete(request('storm')))).toMatchObject({
      kind: 'server',
      status: 503,
    });
    clock = 250;
    expect((await failure(llm.complete(request('down')))).kind).toBe('network');
    clock = 300;
    await llm.complete(request('after'));
    const outcomes = up.records.map((r) => r.outcome);
    expect(outcomes[0]).toBe('ok');
    expect(outcomes[1]).toBe('unavailable');
    expect(outcomes.slice(2, -1).every((o) => o === 'refused')).toBe(true);
    expect(outcomes.at(-1)).toBe('ok');
  });

  it('draws 503s with probability p from the seed', async () => {
    const pattern = async (seed: number) => {
      const { llm } = await upstream(
        {
          concurrency: [{ atMs: 0, limit: 10 }],
          latency: { ttftMs: 1, msPerToken: 0, outputTokens: [1, 1], jitter: 0 },
          faults: [{ kind: '503', startMs: 0, endMs: 1000, p: 0.5 }],
        },
        seed,
      );
      const out: boolean[] = [];
      for (let i = 0; i < 40; i++) {
        out.push(
          await llm.complete(request(`c${i}`)).then(
            () => true,
            () => false,
          ),
        );
      }
      return out;
    };
    const a = await pattern(7);
    expect(await pattern(7)).toEqual(a);
    const failed = a.filter((ok) => !ok).length;
    expect(failed).toBeGreaterThan(8);
    expect(failed).toBeLessThan(32);
  });
});
