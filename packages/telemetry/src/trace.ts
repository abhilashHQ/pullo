import {
  context,
  propagation,
  ROOT_CONTEXT,
  SpanKind,
  SpanStatusCode,
  trace,
  type Attributes,
  type Context,
  type Span,
} from '@opentelemetry/api';

export type Carrier = Record<string, string>;

export const tracer = () => trace.getTracer('pullo');

/** Runs fn inside a new active span, ending it and recording a throw as the span's error. */
export function withSpan<T>(
  name: string,
  attributes: Attributes,
  fn: (span: Span) => Promise<T>,
  parent: Context = context.active(),
): Promise<T> {
  return tracer().startActiveSpan(name, { attributes }, parent, async (span) => {
    try {
      return await fn(span);
    } catch (err) {
      span.recordException(err instanceof Error ? err : String(err));
      span.setStatus({
        code: SpanStatusCode.ERROR,
        message: err instanceof Error ? err.message : String(err),
      });
      throw err;
    } finally {
      span.end();
    }
  });
}

/** A span for something that already happened, from its recorded start and end. */
export function recordSpan(
  name: string,
  start: Date | number,
  end: Date | number,
  attributes: Attributes = {},
  parent: Context = context.active(),
) {
  tracer().startSpan(name, { attributes, startTime: start }, parent).end(end);
}

/** The current trace context as W3C headers, to store next to work another process picks up. */
export function carrier(ctx: Context = context.active()): Carrier {
  const out: Carrier = {};
  propagation.inject(ctx, out);
  return out;
}

/** The context a carrier was taken from, so work in another process joins the same trace. */
export const contextFrom = (from: Carrier | null | undefined): Context =>
  propagation.extract(ROOT_CONTEXT, from ?? {});

export { context, SpanKind, SpanStatusCode, trace, type Attributes, type Context, type Span };
