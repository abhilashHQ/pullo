import {
  context,
  contextFrom,
  SpanKind,
  SpanStatusCode,
  trace,
  tracer,
  type Carrier,
} from '@pullo/telemetry';
import type { RequestHandler } from 'express';

const UNTRACED = new Set(['/healthz', '/readyz']);

/**
 * A server span per request, active while its handler runs, so a turn created here stores this
 * span's context and its attempts join the trace. Honours an incoming traceparent, which lets a
 * load generator or the web app put the request in its own trace.
 */
export const traceRequests: RequestHandler = (req, res, next) => {
  if (UNTRACED.has(req.path)) return next();
  const incoming: Carrier = {};
  for (const key of ['traceparent', 'tracestate']) {
    const value = req.headers[key];
    if (typeof value === 'string') incoming[key] = value;
  }
  const span = tracer().startSpan(
    req.method,
    {
      kind: SpanKind.SERVER,
      attributes: { 'http.request.method': req.method, 'url.path': req.path },
    },
    contextFrom(incoming),
  );
  res.on('finish', () => {
    const route = (req.route as { path?: string } | undefined)?.path;
    if (route) span.updateName(`${req.method} ${route}`);
    span.setAttributes({
      ...(route ? { 'http.route': route } : {}),
      'http.response.status_code': res.statusCode,
    });
    if (res.statusCode >= 500) span.setStatus({ code: SpanStatusCode.ERROR });
    span.end();
  });
  context.with(trace.setSpan(context.active(), span), next);
};
