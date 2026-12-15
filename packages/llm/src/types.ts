import type Anthropic from '@anthropic-ai/sdk';
import type OpenAI from 'openai';
import type { LLMError } from './errors.ts';

export type TextBlock = { type: 'text'; text: string };

export type ToolCallBlock = {
  type: 'tool_call';
  id: string;
  name: string;
  input: unknown;
  inputError?: string;
  raw?: unknown;
};

export type ToolResultBlock = {
  type: 'tool_result';
  callId: string;
  content: string;
  isError?: boolean;
};

export type OpaqueBlock = { type: 'opaque'; provider: string; data: unknown };

export type ContentBlock = TextBlock | ToolCallBlock | ToolResultBlock | OpaqueBlock;

export type Message = { role: 'user' | 'assistant'; content: ContentBlock[] };

export type ToolSpec = {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
};

export type TextEvent = { type: 'text'; text: string } | { type: 'reset' };

export type CompletionRequest = {
  system: string;
  messages: Message[];
  tools?: ToolSpec[];
  maxTokens?: number;
  signal?: AbortSignal;
  onText?: (event: TextEvent) => void;
};

export type StopReason = 'end' | 'tool_use' | 'max_tokens' | 'refusal' | 'other';

export type Usage = {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
};

export type CompletionResponse = {
  content: ContentBlock[];
  stopReason: StopReason;
  usage: Usage;
  model: string;
  latencyMs: number;
  /** Tries that failed before this one, set by withRetry or reported by the gateway. */
  retries?: FailedTry[];
  /** `provider/model` that answered, when a gateway may have failed the call over. */
  servedBy?: string;
};

/** A try that failed and was retried: what went wrong and how long it cost, backoff included. */
export type FailedTry = { kind: LLMErrorKind; status?: number; ms: number };

export interface LLMProvider {
  readonly provider: string;
  readonly model: string;
  /** Retries and failover happen behind this provider (the gateway); don't wrap it in withRetry. */
  readonly retriesInside?: boolean;
  complete(req: CompletionRequest): Promise<CompletionResponse>;
}

export type LLMErrorKind =
  | 'rate_limit'
  | 'overloaded'
  | 'server'
  | 'timeout'
  | 'network'
  | 'auth'
  | 'bad_request'
  | 'not_found'
  | 'aborted'
  | 'budget_exhausted'
  | 'unknown';

export type RetryInfo = {
  attempt: number;
  maxAttempts: number;
  delayMs: number;
  error: LLMError;
};

export type RetryOptions = {
  maxAttempts?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  maxRetryAfterMs?: number;
  onRetry?: (info: RetryInfo) => void;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  random?: () => number;
};

export type Effort = 'low' | 'medium' | 'high' | 'xhigh' | 'max';

export type AnthropicOptions = {
  model: string;
  apiKey?: string;
  baseURL?: string;
  timeoutMs?: number;
  effort?: Effort;
  client?: Anthropic;
};

export type OpenAICompatibleOptions = {
  provider: string;
  model: string;
  apiKey: string;
  baseURL?: string;
  timeoutMs?: number;
  headers?: Record<string, string>;
  client?: OpenAI;
};

export type MockTurn = {
  content: ContentBlock[];
  stopReason?: StopReason;
  usage?: Partial<Usage>;
};

export type MockScript = MockTurn[] | ((req: CompletionRequest, turn: number) => MockTurn | Error);

export type MockProvider = LLMProvider & { readonly calls: CompletionRequest[] };

export type ProviderName = 'mock' | 'anthropic' | 'openai' | 'gemini' | 'openrouter';

export type LLMConfig = {
  provider: ProviderName;
  model: string;
  apiKey: string | undefined;
  baseURL: string | undefined;
  timeoutMs: number | undefined;
  /** mock only: answers by how far the conversation got, for load and chaos runs. */
  mockScript?: MockTurn[];
  mockLatencyMs?: number;
};

/** The body of `POST /v1/complete` on the gateway (ADR 0019). */
export type GatewayRequest = {
  tenantId: string;
  runId?: string;
  attempt?: number;
  provider: ProviderName;
  model: string;
  request: {
    system: string;
    messages: Message[];
    tools?: ToolSpec[];
    maxTokens?: number;
  };
};

export type FailoverReason = 'breaker_open' | 'retries_exhausted';

/** One NDJSON line of a gateway response; the stream ends with exactly one response or error. */
export type GatewayEvent =
  | { type: 'queued'; lane: string }
  | { type: 'text'; text: string }
  | { type: 'reset' }
  | { type: 'retry'; n: number; of: number; kind: LLMErrorKind; status?: number; delayMs: number }
  | { type: 'failover'; from: string; to: string; reason: FailoverReason }
  | { type: 'response'; response: CompletionResponse; servedBy: string; queueMs: number }
  | {
      type: 'error';
      kind: LLMErrorKind;
      status?: number;
      message: string;
      retryable: boolean;
    };

/** Who a model call is for, so the gateway can queue, budget and record it. */
export type LLMScope = {
  tenantId: string;
  runId?: string;
  attempt?: number;
  /** Extra headers per call, read when the call starts (the trace's traceparent). */
  headers?: () => Record<string, string>;
  /** Gateway-side retries, for a caller's live "retrying" message. */
  onRetry?: (info: RetryInfo) => void;
  onFailover?: (event: { from: string; to: string; reason: FailoverReason }) => void;
};

export type GatewayOptions = LLMScope & {
  /** Gateway replicas, tried round robin per call. */
  urls: string[];
  token: string;
  provider: ProviderName;
  model: string;
  fetch?: typeof fetch;
};
