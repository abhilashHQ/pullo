import {
  emptyUsage,
  textOf,
  toolCalls,
  type Message,
  type TextEvent,
  type ToolResultBlock,
} from '@vouch/llm';
import { repoOverview } from './overview.ts';
import { chatPrompt, systemPrompt } from './prompt.ts';
import { executeTool } from './tools/execute.ts';
import { parseToolCall } from './tools/parse.ts';
import { needsApproval, READ_ONLY_TOOL_NAMES, TOOL_NAMES, toolSpecs } from './tools/specs.ts';
import type {
  AgentEvent,
  AgentMode,
  AgentOptions,
  AgentResult,
  AgentStatus,
  ApprovalRequest,
  JournalEntry,
} from './types.ts';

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

export class JournalMismatch extends Error {
  override name = 'JournalMismatch';
}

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
  // tools keep per-turn state in the context (which files were viewed, at which content); it is
  // journaled with the call that changed it so a resumed turn edits as if it never stopped
  const viewedNow = () => (ctx ? JSON.stringify([...ctx.viewed]) : '[]');
  let viewedSeen = viewedNow();
  const usage = emptyUsage();
  let nudges = 0;
  let warned: boolean = false;
  const spent = () => usage.inputTokens + usage.cacheReadTokens + usage.outputTokens;
  let step = 0;
  const replay = opts.replay ?? [];
  let cursor = 0;
  const recorded = <K extends JournalEntry['kind']>(kind: K, callId?: string) => {
    const entry = replay[cursor];
    if (!entry) return undefined;
    const matches =
      entry.kind === kind &&
      entry.step === step &&
      (entry.kind !== 'tool' || entry.callId === callId);
    if (!matches) {
      throw new JournalMismatch(
        `journal entry ${cursor} is ${entry.kind} at step ${entry.step}, the turn is at ${kind} step ${step}`,
      );
    }
    cursor++;
    return entry as Extract<JournalEntry, { kind: K }>;
  };
  const record = async (entry: JournalEntry) => {
    await opts.record?.(entry);
  };

  const emit = (event: AgentEvent) => {
    events.push(event);
    opts.onEvent?.(event);
  };
  const done = (status: AgentStatus, summary?: string, pending?: ApprovalRequest): AgentResult => ({
    status,
    summary,
    steps: step,
    usage,
    messages,
    events,
    ...(pending ? { pending } : {}),
  });

  while (step < maxSteps) {
    if (opts.signal?.aborted) return done('aborted');
    if (spent() >= budget) return done('budget');
    step++;

    const replayed = recorded('llm');
    const res =
      replayed ??
      (await opts.llm.complete({
        system,
        messages,
        ...(tools ? { tools } : {}),
        ...(opts.maxTokens ? { maxTokens: opts.maxTokens } : {}),
        ...(opts.signal ? { signal: opts.signal } : {}),
        ...(onText ? { onText: (event: TextEvent) => onText(step, event) } : {}),
      }));
    if (!replayed) {
      await record({
        kind: 'llm',
        step,
        content: res.content,
        stopReason: res.stopReason,
        usage: res.usage,
        latencyMs: res.latencyMs,
        ...(res.retries ? { retries: res.retries } : {}),
      });
    }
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
      ...(replayed ? { replayed: true as const } : {}),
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
      const args = parsed.ok ? parsed.args : call.input;
      const prior = recorded('tool', call.id);
      if (prior) {
        if (prior.forTurn) allowedForTurn.add(prior.name);
        if (prior.viewed && ctx) {
          ctx.viewed.clear();
          for (const [path, hash] of prior.viewed) ctx.viewed.set(path, hash);
          viewedSeen = viewedNow();
        }
        results.push({
          type: 'tool_result',
          callId: call.id,
          content: prior.content,
          isError: prior.isError,
        });
        emit({
          type: 'tool',
          step,
          id: call.id,
          name: call.name,
          args,
          isError: prior.isError,
          durationMs: prior.durationMs,
          output: prior.content.slice(0, EVENT_OUTPUT_CHARS),
          replayed: true,
        });
        continue;
      }

      const asked =
        parsed.ok &&
        ctx &&
        offered.includes(parsed.name) &&
        opts.approve &&
        needsApproval(parsed.name, mode) &&
        !allowedForTurn.has(parsed.name)
          ? { step, id: call.id, name: parsed.name, args: parsed.args }
          : null;
      const answer = asked ? await opts.approve!(asked) : null;
      if (opts.signal?.aborted) return done('aborted');
      if (answer === 'suspend') return done('suspended', undefined, asked!);
      const decision = answer;
      const forTurn = Boolean(decision?.allow && decision.forTurn && parsed.ok);
      if (forTurn && parsed.ok) allowedForTurn.add(parsed.name);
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
      const durationMs = Math.round(performance.now() - started);
      if (opts.signal?.aborted) return done('aborted');
      const viewed = viewedNow();
      const viewedChanged = viewed !== viewedSeen;
      viewedSeen = viewed;
      await record({
        kind: 'tool',
        step,
        callId: call.id,
        name: call.name,
        args,
        content: out.content,
        isError: out.isError,
        durationMs,
        ...(forTurn ? { forTurn: true as const } : {}),
        ...(viewedChanged && ctx ? { viewed: [...ctx.viewed] } : {}),
      });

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
        args,
        isError: out.isError,
        durationMs,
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
