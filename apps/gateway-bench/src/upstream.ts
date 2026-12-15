import { createHash } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { seededRandom, seedOf } from '@pullo/stats';
import type { UpstreamConfig } from './config.ts';
import { faultAt, limitAt, TokenBucket } from './limits.ts';

export type Outcome =
  'ok' | 'rate_limit_concurrency' | 'rate_limit_tpm' | 'unavailable' | 'refused' | 'aborted';

/** One request as the upstream saw it. Times are ms on the bench clock. */
export type UpstreamRecord = {
  upstream: string;
  at: number;
  outcome: Outcome;
  call?: string;
  tenant?: string;
  /** When an admitted request started being served, and when it ended. */
  admittedAt?: number;
  endAt?: number;
  promptTokens?: number;
  cachedTokens?: number;
  outputTokens?: number;
};

export type FakeUpstream = {
  name: string;
  port: number;
  /** Base URL for the OpenAI SDK, ending in /v1. */
  baseURL: string;
  records: UpstreamRecord[];
  inflight: () => number;
  close: () => Promise<void>;
};

/** `[bench call=<id> tenant=<name>]`, put in each call's newest message by the harness. */
export const MARKER = /\[bench call=(\S+) tenant=(\S+)\]/;
export const marker = (call: string, tenant: string) => `[bench call=${call} tenant=${tenant}]`;

type ChatMessage = { role: string; content?: unknown };
type ChatBody = {
  model?: string;
  messages?: ChatMessage[];
  tools?: { function?: { name?: string } }[];
  stream?: boolean;
};

const tokensOf = (chars: number) => Math.ceil(chars / 4);

function gaussian(random: () => number) {
  return Math.sqrt(-2 * Math.log(1 - random())) * Math.cos(2 * Math.PI * random());
}

/** Output size and service time for a call, the same for every try of it and in every arm. */
export function serviceFor(
  latency: UpstreamConfig['latency'],
  seed: number,
  key: string,
): { outputTokens: number; ttftMs: number; totalMs: number } {
  const random = seededRandom(seedOf(`${seed}:service:${key}`));
  const [lo, hi] = latency.outputTokens;
  const outputTokens = Math.round(lo + random() * (hi - lo));
  const factor = Math.exp(latency.jitter * gaussian(random));
  const ttftMs = latency.ttftMs * factor;
  return { outputTokens, ttftMs, totalMs: ttftMs + outputTokens * latency.msPerToken * factor };
}

/**
 * Automatic prefix caching the way OpenAI reports it: the longest message prefix seen before, in
 * 128-token steps, for prompts of 1024 tokens or more.
 */
export class PrefixCache {
  private seen = new Set<string>();

  lookupAndAdd(messages: ChatMessage[], promptTokens: number): number {
    let hash = '';
    let chars = 0;
    let cachedChars = 0;
    const hashes: string[] = [];
    for (const m of messages) {
      const text = JSON.stringify(m);
      hash = createHash('sha1').update(hash).update(text).digest('hex');
      chars += text.length;
      hashes.push(hash);
      if (this.seen.has(hash)) cachedChars = chars;
    }
    if (this.seen.size > 200_000) this.seen.clear();
    for (const h of hashes) this.seen.add(h);
    if (promptTokens < 1024) return 0;
    return Math.min(promptTokens, Math.floor(tokensOf(cachedChars) / 128) * 128);
  }
}

function errorBody(message: string, type: string) {
  return JSON.stringify({ error: { message, type, code: null, param: null } });
}

function lastContent(messages: ChatMessage[]): string {
  const last = messages.at(-1)?.content;
  if (typeof last === 'string') return last;
  return JSON.stringify(last ?? '');
}

/**
 * A fake OpenAI chat completions endpoint with a true concurrency limit, TPM, a seeded latency
 * model and a fault schedule. Beyond a limit it answers 429 with Retry-After; in a 503 storm it
 * answers 503 with probability p; in an outage it resets every connection without a response.
 */
export async function startFakeUpstream(
  cfg: UpstreamConfig,
  opts: { seed: number; now: () => number; host?: string },
): Promise<FakeUpstream> {
  const { now, seed } = opts;
  const records: UpstreamRecord[] = [];
  const bucket = cfg.tpm ? TokenBucket.perMinute(cfg.tpm, cfg.tpmWindowMs, now()) : undefined;
  const faultRandom = seededRandom(seedOf(`${seed}:${cfg.name}:faults`));
  const cache = new PrefixCache();
  let inflight = 0;
  let seq = 0;

  const refusing = () => faultAt(cfg.faults, now())?.kind === 'refuse';

  const reject = (
    res: ServerResponse,
    status: number,
    body: string,
    headers: Record<string, string> = {},
  ) => {
    setTimeout(() => {
      if (res.destroyed) return;
      res.writeHead(status, { 'content-type': 'application/json', ...headers });
      res.end(body);
    }, cfg.errorLatencyMs);
  };

  const retryAfter = (ms: number) => ({
    'retry-after-ms': String(Math.ceil(ms)),
    'retry-after': String(Math.max(1, Math.ceil(ms / 1000))),
  });

  async function handle(req: IncomingMessage, res: ServerResponse) {
    if (req.method === 'GET' && req.url === '/_bench/stats') {
      const counts: Record<string, number> = {};
      for (const r of records) counts[r.outcome] = (counts[r.outcome] ?? 0) + 1;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          name: cfg.name,
          inflight,
          limit: limitAt(cfg.concurrency, now()),
          counts,
        }),
      );
      return;
    }
    const at = now();
    if (refusing()) {
      records.push({ upstream: cfg.name, at, outcome: 'refused' });
      req.socket.destroy();
      return;
    }
    if (req.method !== 'POST' || !req.url?.endsWith('/chat/completions')) {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(errorBody(`no route ${req.method} ${req.url}`, 'invalid_request_error'));
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const raw = Buffer.concat(chunks).toString('utf8');
    let body: ChatBody;
    try {
      body = JSON.parse(raw) as ChatBody;
    } catch {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(errorBody('invalid JSON', 'invalid_request_error'));
      return;
    }
    const messages = body.messages ?? [];
    const found = MARKER.exec(lastContent(messages));
    const record: UpstreamRecord = {
      upstream: cfg.name,
      at,
      outcome: 'ok',
      ...(found ? { call: found[1]!, tenant: found[2]! } : {}),
    };
    records.push(record);

    const fault = faultAt(cfg.faults, at);
    if (fault?.kind === '503' && faultRandom() < fault.p) {
      record.outcome = 'unavailable';
      return reject(
        res,
        503,
        errorBody('the server is overloaded (bench)', 'server_error'),
        retryAfter(cfg.retryAfterMs),
      );
    }
    if (inflight >= limitAt(cfg.concurrency, at)) {
      record.outcome = 'rate_limit_concurrency';
      return reject(
        res,
        429,
        errorBody('too many concurrent requests (bench)', 'rate_limit_exceeded'),
        retryAfter(cfg.retryAfterMs),
      );
    }
    const key = found?.[1] ?? createHash('sha1').update(raw).digest('hex');
    const service = serviceFor(cfg.latency, seed, key);
    const promptTokens = tokensOf(
      JSON.stringify(messages).length + JSON.stringify(body.tools ?? []).length,
    );
    if (bucket) {
      const wait = bucket.take(promptTokens + service.outputTokens, at);
      if (wait > 0) {
        record.outcome = 'rate_limit_tpm';
        return reject(
          res,
          429,
          errorBody('tokens per minute exceeded (bench)', 'rate_limit_exceeded'),
          retryAfter(wait),
        );
      }
    }

    inflight++;
    record.admittedAt = at;
    record.promptTokens = promptTokens;
    record.outputTokens = service.outputTokens;
    record.cachedTokens = cache.lookupAndAdd(messages, promptTokens);
    const timers: NodeJS.Timeout[] = [];
    let done = false;
    const finish = (outcome: Outcome) => {
      if (done) return;
      done = true;
      inflight--;
      record.outcome = outcome;
      record.endAt = now();
      for (const t of timers) clearTimeout(t);
    };
    res.on('close', () => finish(res.writableFinished ? 'ok' : 'aborted'));

    const id = `chatcmpl-bench-${++seq}`;
    const model = body.model ?? cfg.model;
    const created = Math.floor(Date.now() / 1000);
    const text = 'ok '.repeat(Math.min(600, service.outputTokens));
    const toolName = body.tools?.[0]?.function?.name;
    const toolCall = toolName
      ? {
          id: `call_${seq}`,
          type: 'function' as const,
          function: { name: toolName, arguments: JSON.stringify({ step: seq }) },
        }
      : undefined;
    const usage = {
      prompt_tokens: promptTokens,
      completion_tokens: service.outputTokens,
      total_tokens: promptTokens + service.outputTokens,
      prompt_tokens_details: { cached_tokens: record.cachedTokens },
    };
    const finishReason = toolCall ? 'tool_calls' : 'stop';

    if (!body.stream) {
      timers.push(
        setTimeout(() => {
          if (res.destroyed) return;
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              id,
              object: 'chat.completion',
              created,
              model,
              choices: [
                {
                  index: 0,
                  message: {
                    role: 'assistant',
                    content: text,
                    refusal: null,
                    ...(toolCall ? { tool_calls: [toolCall] } : {}),
                  },
                  finish_reason: finishReason,
                  logprobs: null,
                },
              ],
              usage,
            }),
          );
        }, service.totalMs),
      );
      return;
    }

    const send = (payload: unknown) => {
      if (!res.destroyed) res.write(`data: ${JSON.stringify(payload)}\n\n`);
    };
    const chunk = (delta: Record<string, unknown>, finish: string | null = null) => ({
      id,
      object: 'chat.completion.chunk',
      created,
      model,
      choices: [{ index: 0, delta, finish_reason: finish }],
    });
    const pieces = 8;
    const size = Math.ceil(text.length / pieces);
    const step = (service.totalMs - service.ttftMs) / pieces;
    const steps: { at: number; run: () => void }[] = [
      {
        at: service.ttftMs,
        run: () => {
          res.writeHead(200, {
            'content-type': 'text/event-stream',
            'cache-control': 'no-cache',
            connection: 'keep-alive',
          });
          send(chunk({ role: 'assistant', content: text.slice(0, size) }));
        },
      },
      ...Array.from({ length: pieces - 1 }, (_, j) => ({
        at: service.ttftMs + (j + 1) * step,
        run: () => send(chunk({ content: text.slice((j + 1) * size, (j + 2) * size) })),
      })),
      {
        at: service.totalMs,
        run: () => {
          if (toolCall) send(chunk({ tool_calls: [{ index: 0, ...toolCall }] }));
          send(chunk({}, finishReason));
          send({ id, object: 'chat.completion.chunk', created, model, choices: [], usage });
          res.end('data: [DONE]\n\n');
        },
      },
    ];
    // One timer at a time: separate timers with sub-millisecond gaps can fire out of order.
    const begun = performance.now();
    const next = (i: number) => {
      const s = steps[i];
      if (!s) return;
      timers.push(
        setTimeout(
          () => {
            if (done || res.destroyed) return;
            s.run();
            next(i + 1);
          },
          Math.max(0, s.at - (performance.now() - begun)),
        ),
      );
    };
    next(0);
  }

  const server = createServer((req, res) => {
    handle(req, res).catch((err: unknown) => {
      if (!res.headersSent && !res.destroyed) {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(errorBody(String(err), 'server_error'));
      }
    });
  });
  server.keepAliveTimeout = 30_000;
  const sockets = new Set<Socket>();
  server.on('connection', (socket) => {
    if (refusing()) {
      records.push({ upstream: cfg.name, at: now(), outcome: 'refused' });
      socket.destroy();
      return;
    }
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  // An outage also kills connections already open, so calls in flight at its start die with it.
  let wasRefusing = false;
  const watch = setInterval(() => {
    const down = refusing();
    if (down && !wasRefusing) for (const s of sockets) s.destroy();
    wasRefusing = down;
  }, 20);
  watch.unref();
  const host = opts.host ?? '127.0.0.1';
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(cfg.port, host, () => resolve());
  });
  const port = (server.address() as AddressInfo).port;
  return {
    name: cfg.name,
    port,
    baseURL: `http://${host}:${port}/v1`,
    records,
    inflight: () => inflight,
    close: () =>
      new Promise<void>((resolve) => {
        clearInterval(watch);
        for (const s of sockets) s.destroy();
        server.close(() => resolve());
      }),
  };
}
