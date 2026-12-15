import { timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, RequestListener, ServerResponse } from 'node:http';
import { PROVIDERS, type GatewayEvent, type GatewayRequest } from '@pullo/llm';
import { contextFrom, withSpan } from '@pullo/telemetry';
import { z } from 'zod';
import type { Gateway } from './gateway.ts';

const MAX_BODY_BYTES = 32 * 1024 * 1024;

const block = z.looseObject({ type: z.string() });

const requestSchema = z.object({
  tenantId: z.string().min(1),
  runId: z.string().min(1).optional(),
  attempt: z.number().int().nonnegative().optional(),
  provider: z.enum(PROVIDERS as [GatewayRequest['provider'], ...GatewayRequest['provider'][]]),
  model: z.string().min(1),
  request: z.object({
    system: z.string(),
    messages: z.array(z.object({ role: z.enum(['user', 'assistant']), content: z.array(block) })),
    tools: z
      .array(
        z.object({
          name: z.string(),
          description: z.string(),
          inputSchema: z.record(z.string(), z.unknown()),
        }),
      )
      .optional(),
    maxTokens: z.number().int().positive().optional(),
  }),
});

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error('body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

const json = (res: ServerResponse, status: number, body: unknown) => {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
};

function authorized(header: string | undefined, token: string) {
  const want = Buffer.from(`Bearer ${token}`);
  const got = Buffer.from(header ?? '');
  return got.length === want.length && timingSafeEqual(got, want);
}

const traceHeaders = (req: IncomingMessage) => {
  const out: Record<string, string> = {};
  for (const name of ['traceparent', 'tracestate']) {
    const value = req.headers[name];
    if (typeof value === 'string') out[name] = value;
  }
  return out;
};

/**
 * `POST /v1/complete` streams NDJSON gateway events, `GET /v1/lanes` reads each lane's live state
 * (both behind the token), `GET /healthz` is open.
 */
export function handler(gateway: Gateway, token: string): RequestListener {
  return (req, res) => {
    void route(gateway, token, req, res).catch((err: unknown) => {
      if (!res.headersSent) json(res, 500, { error: 'internal' });
      else res.end();
      console.error(err);
    });
  };
}

async function route(gateway: Gateway, token: string, req: IncomingMessage, res: ServerResponse) {
  const path = new URL(req.url ?? '/', 'http://gateway').pathname;
  if (req.method === 'GET' && path === '/healthz') return json(res, 200, { ok: true });
  if (path !== '/v1/complete' && path !== '/v1/lanes')
    return json(res, 404, { error: 'not_found' });
  if (!authorized(req.headers.authorization, token)) {
    return json(res, 401, { error: 'unauthorized' });
  }
  if (path === '/v1/lanes') {
    if (req.method !== 'GET') return json(res, 405, { error: 'method_not_allowed' });
    return json(res, 200, { lanes: gateway.laneStates() });
  }
  if (req.method !== 'POST') return json(res, 405, { error: 'method_not_allowed' });

  let body: GatewayRequest;
  try {
    body = requestSchema.parse(JSON.parse(await readBody(req))) as GatewayRequest;
  } catch (err) {
    return json(res, 400, {
      error: 'bad_request',
      message: err instanceof Error ? err.message.slice(0, 1000) : String(err),
    });
  }

  const abort = new AbortController();
  res.on('close', () => {
    if (!res.writableFinished) abort.abort();
  });
  res.writeHead(200, {
    'content-type': 'application/x-ndjson',
    'cache-control': 'no-store',
    'x-accel-buffering': 'no',
  });
  res.flushHeaders();
  const emit = (event: GatewayEvent) => {
    if (!res.writableEnded && !res.destroyed) res.write(JSON.stringify(event) + '\n');
  };

  const requested = `${body.provider}/${body.model}`;
  await withSpan(
    'gateway.call',
    {
      'gateway.tenant': body.tenantId,
      'gateway.requested': requested,
      ...(body.runId ? { 'run.id': body.runId } : {}),
      ...(body.attempt !== undefined ? { 'run.attempt': body.attempt } : {}),
    },
    async (span) => {
      const summary = await gateway.complete(body, emit, abort.signal);
      span.setAttributes({
        'gateway.lane': summary.lane,
        'gateway.served_by': summary.servedBy,
        'gateway.tries': summary.tries,
        'gateway.failed_over': summary.failedOver,
        'gateway.queue_ms': summary.queueMs,
        'gateway.status': summary.status,
      });
    },
    contextFrom(traceHeaders(req)),
  );
  res.end();
}
