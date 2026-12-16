import {
  createOpenAICompatibleProvider,
  LLMError,
  withRetry,
  type CompletionResponse,
  type LLMProvider,
  type Message,
  type ToolSpec,
} from '@pullo/llm';
import { seededRandom, seedOf } from '@pullo/stats';

export type ModelRequest = {
  tenantId: string;
  runId: string;
  system: string;
  messages: Message[];
  tools?: ToolSpec[];
  maxTokens: number;
};

export type CallResult = {
  ok: boolean;
  response?: CompletionResponse;
  error?: { kind: string; status?: number; message: string };
  /**
   * Upstream tries the client knows about: 1 plus each retry and failover event. The final
   * gateway event carries no try count, so a `breaker_open` failover with no try on the old lane
   * overcounts by one; the bench takes exact counts from the upstream records instead.
   */
  tries: number;
  failover: boolean;
  servedBy?: string;
  /** Bench clock time of the first streamed byte of text, or of the response. */
  firstByteAt?: number;
  /** Queue time as the gateway reports it. */
  queueMs?: number;
};

export type ModelClient = {
  call(req: ModelRequest, signal: AbortSignal): Promise<CallResult>;
  close?(): Promise<void>;
};

const errorOf = (err: unknown): NonNullable<CallResult['error']> =>
  err instanceof LLMError
    ? { kind: err.kind, ...(err.status ? { status: err.status } : {}), message: err.message }
    : { kind: 'unknown', message: err instanceof Error ? err.message : String(err) };

/**
 * The no-gateway arm: what a worker does today, the openai-compatible provider in `withRetry`,
 * straight at the provider.
 */
export function createDirectClient(opts: {
  baseURL: string;
  model: string;
  retry: {
    maxAttempts?: number | undefined;
    baseDelayMs?: number | undefined;
    maxDelayMs?: number | undefined;
  };
  seed: number;
  now: () => number;
}): ModelClient {
  const { maxAttempts, baseDelayMs, maxDelayMs } = opts.retry;
  const inner = createOpenAICompatibleProvider({
    provider: 'openai',
    model: opts.model,
    apiKey: 'bench',
    baseURL: opts.baseURL,
  });
  return {
    async call(req, signal) {
      let tries = 0;
      let firstByteAt: number | undefined;
      const counted: LLMProvider = {
        provider: inner.provider,
        model: inner.model,
        complete: (r) => {
          tries++;
          return inner.complete(r);
        },
      };
      try {
        const retried = withRetry(counted, {
          ...(maxAttempts !== undefined ? { maxAttempts } : {}),
          ...(baseDelayMs !== undefined ? { baseDelayMs } : {}),
          ...(maxDelayMs !== undefined ? { maxDelayMs } : {}),
          // Backoff jitter per call from the seed, so a direct arm replays the same way.
          random: seededRandom(seedOf(`${opts.seed}:retry:${req.runId}:${req.messages.length}`)),
        });
        const response = await retried.complete({
          system: req.system,
          messages: req.messages,
          ...(req.tools ? { tools: req.tools } : {}),
          maxTokens: req.maxTokens,
          signal,
          onText: (e) => {
            if (e.type === 'text') firstByteAt ??= opts.now();
          },
        });
        return {
          ok: true,
          response,
          tries,
          failover: false,
          servedBy: `openai/${opts.model}`,
          firstByteAt: firstByteAt ?? opts.now(),
        };
      } catch (err) {
        return { ok: false, error: errorOf(err), tries, failover: false };
      }
    },
  };
}

type GatewayEvent =
  | { type: 'queued'; lane: string }
  | { type: 'text'; text: string }
  | { type: 'reset' }
  | { type: 'retry'; n: number; of: number; kind: string; status?: number; delayMs: number }
  | { type: 'failover'; from: string; to: string; reason: string }
  | { type: 'response'; response: CompletionResponse; servedBy: string; queueMs: number }
  | { type: 'error'; kind: string; status?: number; message: string; retryable: boolean };

/** Splits an NDJSON byte stream into parsed lines. */
export async function* ndjson(body: AsyncIterable<Uint8Array>): AsyncGenerator<unknown> {
  const decoder = new TextDecoder();
  let buffer = '';
  for await (const bytes of body) {
    buffer += decoder.decode(bytes, { stream: true });
    let nl: number;
    while ((nl = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      if (line) yield JSON.parse(line);
    }
  }
  const rest = (buffer + decoder.decode()).trim();
  if (rest) yield JSON.parse(rest);
}

/**
 * The gateway arm, speaking ADR 0019's wire protocol: `POST /v1/complete`, NDJSON events back.
 * Round-robins over replicas per call and moves to the next only on a connect failure.
 */
export function createGatewayClient(opts: {
  urls: string[];
  token: string;
  provider: string;
  model: string;
  now: () => number;
}): ModelClient {
  let next = 0;
  return {
    async call(req, signal) {
      const body = JSON.stringify({
        tenantId: req.tenantId,
        runId: req.runId,
        attempt: 1,
        provider: opts.provider,
        model: opts.model,
        request: {
          system: req.system,
          messages: req.messages,
          ...(req.tools ? { tools: req.tools } : {}),
          maxTokens: req.maxTokens,
        },
      });
      const start = next++ % opts.urls.length;
      let res: Response | undefined;
      let connectError: unknown;
      for (let i = 0; i < opts.urls.length && !res; i++) {
        const url = opts.urls[(start + i) % opts.urls.length]!;
        try {
          res = await fetch(`${url}/v1/complete`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', authorization: `Bearer ${opts.token}` },
            body,
            signal,
          });
        } catch (err) {
          if (signal.aborted) return { ok: false, error: errorOf(err), tries: 0, failover: false };
          connectError = err;
        }
      }
      if (!res) {
        return {
          ok: false,
          error: { kind: 'network', message: `no replica reachable: ${String(connectError)}` },
          tries: 0,
          failover: false,
        };
      }
      if (!res.ok || !res.body) {
        return {
          ok: false,
          error: { kind: 'unknown', status: res.status, message: await res.text() },
          tries: 0,
          failover: false,
        };
      }
      let tries = 1;
      let failover = false;
      let firstByteAt: number | undefined;
      try {
        for await (const raw of ndjson(res.body)) {
          const event = raw as GatewayEvent;
          if (event.type === 'text') firstByteAt ??= opts.now();
          if (event.type === 'retry') tries++;
          if (event.type === 'failover') {
            tries++;
            failover = true;
          }
          if (event.type === 'response') {
            return {
              ok: true,
              response: event.response,
              tries,
              failover,
              servedBy: event.servedBy,
              queueMs: event.queueMs,
              firstByteAt: firstByteAt ?? opts.now(),
            };
          }
          if (event.type === 'error') {
            return {
              ok: false,
              error: {
                kind: event.kind,
                ...(event.status ? { status: event.status } : {}),
                message: event.message,
              },
              tries,
              failover,
            };
          }
        }
      } catch (err) {
        return {
          ok: false,
          error: { kind: signal.aborted ? 'aborted' : 'network', message: String(err) },
          tries,
          failover,
        };
      }
      return {
        ok: false,
        error: { kind: 'network', message: 'stream ended without a final event' },
        tries,
        failover,
      };
    },
  };
}
