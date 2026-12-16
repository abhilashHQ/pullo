import { executeTool, type ToolExecutor } from '@vouch/agent';
import type { Run } from '@vouch/db';
import { LLMError, type LLMProvider } from '@vouch/llm';
import { meters, recordSpan, withSpan } from '@vouch/telemetry';

const seconds = (ms: number) => ms / 1000;

/** Every model call as a span, with its latency, tokens and retries as metrics. */
export function tracedLLM(inner: LLMProvider): LLMProvider {
  const attrs = { 'llm.provider': inner.provider, 'llm.model': inner.model };
  return {
    provider: inner.provider,
    model: inner.model,
    complete: (req) =>
      withSpan('llm.call', attrs, async (span) => {
        const m = meters();
        const started = performance.now();
        const recordCall = (outcome: 'ok' | 'error', retries = 0) => {
          m.llmDuration.record(seconds(performance.now() - started), { ...attrs, outcome });
          if (retries) m.llmRetries.add(retries, attrs);
          span.setAttribute('llm.retries', retries);
        };
        let res;
        try {
          res = await inner.complete(req);
        } catch (err) {
          recordCall('error', err instanceof LLMError ? err.retries?.length : 0);
          throw err;
        }
        recordCall('ok', res.retries?.length);
        m.llmTokens.add(res.usage.inputTokens, { ...attrs, direction: 'input' });
        m.llmTokens.add(res.usage.outputTokens, { ...attrs, direction: 'output' });
        m.llmTokens.add(res.usage.cacheReadTokens, { ...attrs, direction: 'cache_read' });
        span.setAttributes({
          'llm.stop_reason': res.stopReason,
          'llm.tokens.input': res.usage.inputTokens,
          'llm.tokens.output': res.usage.outputTokens,
        });
        return res;
      }),
  };
}

/** Every tool call as a span and a duration by tool. */
export function tracedTools(inner: ToolExecutor = executeTool): ToolExecutor {
  return (ctx, call) =>
    withSpan(`tool.${call.name}`, { 'tool.name': call.name }, async (span) => {
      const started = performance.now();
      const out = await inner(ctx, call);
      meters().toolDuration.record(seconds(performance.now() - started), {
        tool: call.name,
        error: out.isError,
      });
      span.setAttribute('tool.error', out.isError);
      return out;
    });
}

export type QueueWaitReason = 'new' | 'resume' | 'takeover';

/**
 * How long the run waited for this claim, from the run as it was just before it: queued since
 * created or resumed, or running on a worker whose last heartbeat is when it effectively died.
 */
function queueWaitOf(before: Run): { reason: QueueWaitReason; since: number } | null {
  if (before.status === 'running') {
    return before.heartbeatAt ? { reason: 'takeover', since: before.heartbeatAt.getTime() } : null;
  }
  return {
    reason: before.attempt === 0 ? 'new' : 'resume',
    since: before.queuedAt.getTime(),
  };
}

/** The wait as a span under the attempt and as a metric; a takeover also counts as one. */
export function recordQueueWait(before: Run, claimedAt: number) {
  const wait = queueWaitOf(before);
  if (!wait) return;
  meters().queueWait.record(seconds(Math.max(0, claimedAt - wait.since)), { reason: wait.reason });
  if (wait.reason === 'takeover') meters().takeovers.add(1);
  recordSpan('queue.wait', wait.since, claimedAt, { 'queue.reason': wait.reason });
}
