import {
  emptyUsage,
  textOf,
  toolCalls,
  type Message,
  type TextEvent,
  type ToolResultBlock,
} from '@pullo/llm';
import { repoOverview } from './overview.ts';
import { chatPrompt, systemPrompt } from './prompt.ts';
import { executeTool } from './tools/execute.ts';
import { parseToolCall } from './tools/parse.ts';
import { needsApproval, READ_ONLY_TOOL_NAMES, TOOL_NAMES, toolSpecs } from './tools/specs.ts';
import type { AgentEvent, AgentMode, AgentOptions, AgentResult, AgentStatus } from './types.ts';

export const DEFAULT_MAX_STEPS = 30;
export const DEFAULT_TOKEN_BUDGET = 500_000;
const BUDGET_WARNING_AT = 0.8;
const EVENT_OUTPUT_CHARS = 2000;
const NUDGE =
  'Your last response was empty. Continue working on the request using the tools, ' +
  'or reply to the user.';
const BUDGET_WARNING =
  "You have used most of this turn's token budget. Finish the current change and reply to the user.";

const unavailable = (name: string, mode: AgentMode) =>
  mode === 'plan'
    ? `${name} is not available: this message is in Plan mode, which is read-only. Answer or plan from the code you can read.`
    : `${name} is not available in this repository.`;

const denied = (name: string, reason?: string) =>
  `The user did not approve this ${name} call${reason ? `: ${reason}` : ''}. Don't retry it as is. Take another approach, or reply and ask them what they want.`;

export async function runAgent(opts: AgentOptions): Promise<AgentResult> {
  const execute = opts.execute ?? executeTool;
  const maxSteps = opts.maxSteps ?? DEFAULT_MAX_STEPS;
  const budget = opts.tokenBudget ?? DEFAULT_TOKEN_BUDGET;
  const onText = opts.onText;
  const { ctx } = opts;
  const overview =
    !ctx || opts.system || opts.overview === false
      ? null
      : await repoOverview(ctx).catch(() => null);
  const mode = opts.mode ?? 'auto';
  const system =
    opts.system ?? (ctx ? systemPrompt(ctx.testCommand, overview, mode) : chatPrompt());
  const offered = !ctx
    ? []
    : mode === 'plan'
      ? READ_ONLY_TOOL_NAMES
      : TOOL_NAMES.filter((name) => ctx.testCommand || name !== 'run_tests');
  const tools = offered.length > 0 ? toolSpecs(offered) : undefined;

  const messages: Message[] = [
    ...(opts.history ?? []),
    { role: 'user', content: [{ type: 'text', text: opts.task }] },
  ];
  const events: AgentEvent[] = [];
  const allowedForTurn = new Set<string>();
  const usage = emptyUsage();
  let nudges = 0;
  let warned: boolean = false;
  const spent = () => usage.inputTokens + usage.cacheReadTokens + usage.outputTokens;
  let step = 0;

  const emit = (event: AgentEvent) => {
    events.push(event);
    opts.onEvent?.(event);
  };
  const done = (status: AgentStatus, summary?: string): AgentResult => ({
    status,
    summary,
    steps: step,
    usage,
    messages,
    events,
  });

  while (step < maxSteps) {
    if (opts.signal?.aborted) return done('aborted');
    if (spent() >= budget) return done('budget');
    step++;

    const res = await opts.llm.complete({
      system,
      messages,
      ...(tools ? { tools } : {}),
      ...(opts.maxTokens ? { maxTokens: opts.maxTokens } : {}),
      ...(opts.signal ? { signal: opts.signal } : {}),
      ...(onText ? { onText: (event: TextEvent) => onText(step, event) } : {}),
    });
    usage.inputTokens += res.usage.inputTokens;
    usage.outputTokens += res.usage.outputTokens;
    usage.cacheReadTokens += res.usage.cacheReadTokens;
    usage.cacheWriteTokens += res.usage.cacheWriteTokens;
    messages.push({ role: 'assistant', content: res.content });
    emit({
      type: 'llm',
      step,
      stopReason: res.stopReason,
      usage: res.usage,
      latencyMs: res.latencyMs,
      text: textOf(res.content),
      ...(res.retries ? { retries: res.retries } : {}),
    });

    const calls = toolCalls(res.content);
    if (calls.length === 0) {
      if (res.stopReason === 'refusal') return done('refusal');
      if (res.stopReason === 'max_tokens') return done('max_tokens');
      const reply = textOf(res.content).trim();
      if (reply) return done('finished', reply);
      if (nudges >= (opts.maxNudges ?? 1)) return done('no_tool_call');
      nudges++;
      messages.push({ role: 'user', content: [{ type: 'text', text: NUDGE }] });
      continue;
    }

    const results: ToolResultBlock[] = [];

    for (const call of calls) {
      const parsed = parseToolCall(call);
      const decision =
        parsed.ok &&
        ctx &&
        offered.includes(parsed.name) &&
        opts.approve &&
        needsApproval(parsed.name, mode) &&
        !allowedForTurn.has(parsed.name)
          ? await opts.approve({ id: call.id, name: parsed.name, args: parsed.args })
          : null;
      if (decision?.allow && decision.forTurn && parsed.ok) allowedForTurn.add(parsed.name);
      if (opts.signal?.aborted) return done('aborted');
      const runs = parsed.ok && ctx && offered.includes(parsed.name) && decision?.allow !== false;
      if (runs) opts.onToolStart?.(step, { name: parsed.name, args: parsed.args });
      const started = performance.now();
      const out = !parsed.ok
        ? { content: parsed.error, isError: true }
        : !ctx || !offered.includes(parsed.name)
          ? { content: unavailable(parsed.name, mode), isError: true }
          : decision && !decision.allow
            ? { content: denied(parsed.name, decision.reason), isError: true }
            : await execute(ctx, parsed);

      results.push({
        type: 'tool_result',
        callId: call.id,
        content: out.content,
        isError: out.isError,
      });
      emit({
        type: 'tool',
        step,
        id: call.id,
        name: call.name,
        args: parsed.ok ? parsed.args : call.input,
        isError: out.isError,
        durationMs: Math.round(performance.now() - started),
        output: out.content.slice(0, EVENT_OUTPUT_CHARS),
      });
    }

    const warn: boolean = !warned && spent() >= budget * BUDGET_WARNING_AT;
    warned ||= warn;
    messages.push({
      role: 'user',
      content: warn ? [...results, { type: 'text', text: BUDGET_WARNING }] : results,
    });
  }

  return done('max_steps');
}
