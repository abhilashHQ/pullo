import type {
  ContentBlock,
  FailedTry,
  LLMProvider,
  Message,
  StopReason,
  TextEvent,
  Usage,
} from '@pullo/llm';
import type { Sandbox } from '@pullo/sandbox';
import type { z } from 'zod';
import type { TOOLS } from './tools/definitions.ts';

export type ToolName = keyof typeof TOOLS;

export type ToolArgs = { [K in ToolName]: z.output<(typeof TOOLS)[K]['schema']> };

export type ParsedToolCall = {
  [K in ToolName]: { ok: true; id: string; name: K; args: ToolArgs[K] };
}[ToolName];

export type InvalidToolCall = { ok: false; id: string; name: string; error: string };

export type ToolCallParse = ParsedToolCall | InvalidToolCall;

export type ToolContext = {
  sandbox: Sandbox;
  root: string;
  testCommand: string | null;
  testTimeoutMs: number;
  viewed: Map<string, string>;
};

export type ToolContextOptions = {
  sandbox: Sandbox;
  root: string;
  testCommand?: string | null;
  testTimeoutMs?: number;
};

export type EditResult =
  { ok: true; content: string; replacements: number; line: number } | { ok: false; error: string };

export type ToolOutput = {
  content: string;
  isError: boolean;
};

/**
 * How much the agent may do without asking. plan: read only. confirm: every edit and command
 * waits for approval. edits: edits go through, commands wait. auto: nothing waits.
 */
export type AgentMode = 'plan' | 'confirm' | 'edits' | 'auto';

export type ApprovalRequest = { step: number; id: string; name: string; args: unknown };

export type ApprovalDecision = { allow: boolean; forTurn?: boolean; reason?: string };

/** 'suspend' means nobody has answered yet: the turn stops and resumes later from its journal. */
export type ApprovalAnswer = ApprovalDecision | 'suspend';

export type AgentStatus =
  | 'finished'
  | 'max_steps'
  | 'budget'
  | 'no_tool_call'
  | 'max_tokens'
  | 'refusal'
  | 'aborted'
  | 'suspended';

/**
 * One completed step of a turn, in order: a model response, or the result of one of its tool calls.
 * Replaying a turn's entries rebuilds its exact state without calling the model or the tools again.
 */
export type JournalEntry =
  | {
      kind: 'llm';
      step: number;
      content: ContentBlock[];
      stopReason: StopReason;
      usage: Usage;
      latencyMs: number;
      retries?: FailedTry[];
    }
  | {
      kind: 'tool';
      step: number;
      callId: string;
      name: string;
      args: unknown;
      content: string;
      isError: boolean;
      durationMs: number;
      /** The user allowed this tool for the rest of the turn. */
      forTurn?: true;
      /** The tool context's viewed-file hashes after the call, when the call changed them. */
      viewed?: [string, string][];
    };

export type AgentEvent =
  | {
      type: 'llm';
      step: number;
      stopReason: StopReason;
      usage: Usage;
      latencyMs: number;
      text: string;
      retries?: FailedTry[];
      replayed?: true;
    }
  | {
      type: 'tool';
      step: number;
      id: string;
      name: string;
      args: unknown;
      isError: boolean;
      durationMs: number;
      output: string;
      replayed?: true;
    };

export type ToolExecutor = (ctx: ToolContext, call: ParsedToolCall) => Promise<ToolOutput>;

export type AgentOptions = {
  llm: LLMProvider;
  /** The repository to work in. Without one the turn is a plain chat with no tools. */
  ctx?: ToolContext;
  task: string;
  history?: Message[];
  system?: string;
  overview?: boolean;
  mode?: AgentMode;
  maxSteps?: number;
  maxNudges?: number;
  maxTokens?: number;
  tokenBudget?: number;
  signal?: AbortSignal;
  onEvent?: (event: AgentEvent) => void;
  onText?: (step: number, event: TextEvent) => void;
  /** A tool call is about to run, after any approval. */
  onToolStart?: (step: number, call: { name: string; args: unknown }) => void;
  execute?: ToolExecutor;
  /**
   * Asked before a call the mode doesn't allow on its own. Without it nothing waits. Answering
   * SUSPEND ends the turn with status 'suspended'; replaying its journal later asks again.
   */
  approve?: (call: ApprovalRequest) => Promise<ApprovalAnswer>;
  /** Steps already completed by an earlier attempt, replayed instead of run again. */
  replay?: JournalEntry[];
  /** Called with every newly completed step before the loop moves on. A throw stops the turn. */
  record?: (entry: JournalEntry) => Promise<void>;
};

export type AgentResult = {
  status: AgentStatus;
  summary: string | undefined;
  steps: number;
  usage: Usage;
  messages: Message[];
  events: AgentEvent[];
  /** The call waiting for approval when the status is 'suspended'. */
  pending?: ApprovalRequest;
};
