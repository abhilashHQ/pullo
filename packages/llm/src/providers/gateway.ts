import { kindFromStatus, LLMError } from '../errors.ts';
import type {
  CompletionRequest,
  CompletionResponse,
  FailedTry,
  GatewayEvent,
  GatewayOptions,
  GatewayRequest,
  LLMProvider,
} from '../types.ts';

const PROVIDER = 'gateway';

let turn = 0;

/** The replica order for one call: round robin over the list, wrapping around. */
export function replicaOrder(urls: readonly string[], start: number): string[] {
  const n = urls.length;
  return Array.from({ length: n }, (_, i) => urls[(start + i) % n]!);
}

const lost = (message: string, cause?: unknown) =>
  new LLMError({ kind: 'network', provider: PROVIDER, message, infra: true, cause });

const aborted = (cause?: unknown) =>
  new LLMError({ kind: 'aborted', provider: PROVIDER, message: 'request aborted', cause });

async function* lines(body: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const decoder = new TextDecoder();
  let buffered = '';
  for await (const chunk of body as unknown as AsyncIterable<Uint8Array>) {
    buffered += decoder.decode(chunk, { stream: true });
    let at: number;
    while ((at = buffered.indexOf('\n')) >= 0) {
      const line = buffered.slice(0, at).trim();
      buffered = buffered.slice(at + 1);
      if (line) yield line;
    }
  }
  const rest = (buffered + decoder.decode()).trim();
  if (rest) yield rest;
}

/**
 * An LLMProvider that sends every call through the gateway (ADR 0019). The gateway queues, retries
 * and fails over; this client only picks a replica, and moves to the next one only when it can't
 * connect at all, since a call that reached a replica may already be queued or running there.
 */
export function createGatewayProvider(opts: GatewayOptions): LLMProvider {
  if (opts.urls.length === 0) throw new Error('the gateway provider needs at least one url');
  const doFetch = opts.fetch ?? fetch;

  return {
    provider: opts.provider,
    model: opts.model,
    retriesInside: true,
    async complete(req: CompletionRequest): Promise<CompletionResponse> {
      const body: GatewayRequest = {
        tenantId: opts.tenantId,
        ...(opts.runId ? { runId: opts.runId } : {}),
        ...(opts.attempt !== undefined ? { attempt: opts.attempt } : {}),
        provider: opts.provider,
        model: opts.model,
        request: {
          system: req.system,
          messages: req.messages,
          ...(req.tools ? { tools: req.tools } : {}),
          ...(req.maxTokens ? { maxTokens: req.maxTokens } : {}),
        },
      };
      const payload = JSON.stringify(body);
      const headers = {
        ...opts.headers?.(),
        authorization: `Bearer ${opts.token}`,
        'content-type': 'application/json',
        accept: 'application/x-ndjson',
      };

      let res: Response | undefined;
      let lastError: unknown;
      for (const url of replicaOrder(opts.urls, turn++)) {
        if (req.signal?.aborted) throw aborted();
        try {
          res = await doFetch(new URL('/v1/complete', url), {
            method: 'POST',
            headers,
            body: payload,
            ...(req.signal ? { signal: req.signal } : {}),
          });
          break;
        } catch (err) {
          if (req.signal?.aborted) throw aborted(err);
          lastError = err;
        }
      }
      if (!res) {
        const why = lastError instanceof Error ? lastError.message : String(lastError);
        throw lost(`no gateway replica reachable: ${why}`, lastError);
      }

      if (!res.ok || !res.body) {
        const text = await res.text().catch(() => '');
        throw new LLMError({
          kind: kindFromStatus(res.status),
          provider: PROVIDER,
          status: res.status,
          message: `gateway ${res.status}: ${text.slice(0, 500)}`,
        });
      }

      const retries: FailedTry[] = [];
      let streamed = false;
      try {
        for await (const line of lines(res.body)) {
          const event = JSON.parse(line) as GatewayEvent;
          switch (event.type) {
            case 'queued':
              break;
            case 'text':
              streamed = true;
              req.onText?.(event);
              break;
            case 'reset':
              if (streamed) req.onText?.(event);
              streamed = false;
              break;
            case 'retry': {
              const error = new LLMError({
                kind: event.kind,
                provider: opts.provider,
                message: `try ${event.n} of ${event.of} failed: ${event.kind}`,
                ...(event.status ? { status: event.status } : {}),
              });
              retries.push({
                kind: event.kind,
                ...(event.status ? { status: event.status } : {}),
                ms: event.delayMs,
              });
              opts.onRetry?.({
                attempt: event.n,
                maxAttempts: event.of,
                delayMs: event.delayMs,
                error,
              });
              break;
            }
            case 'failover':
              opts.onFailover?.(event);
              break;
            case 'response':
              return {
                ...event.response,
                servedBy: event.servedBy,
                ...(retries.length ? { retries } : {}),
              };
            case 'error': {
              const err = new LLMError({
                kind: event.kind,
                provider: opts.provider,
                message: event.message,
                ...(event.status ? { status: event.status } : {}),
              });
              if (retries.length) err.retries = retries;
              throw err;
            }
          }
        }
      } catch (err) {
        if (err instanceof LLMError) throw err;
        if (req.signal?.aborted) throw aborted(err);
        throw lost(
          `the gateway stream broke: ${err instanceof Error ? err.message : String(err)}`,
          err,
        );
      }
      if (req.signal?.aborted) throw aborted();
      throw lost('the gateway stream ended without a response');
    },
  };
}
