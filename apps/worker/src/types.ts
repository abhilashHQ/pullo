import type { Db } from '@pullo/db';
import type { LLMProvider, LLMScope, RetryOptions } from '@pullo/llm';
import type { LiveMessage } from '@pullo/queue';
import type { SandboxOptions } from '@pullo/sandbox';
import type { CodexAuth } from './codex.ts';
import type { Publisher } from './publish-session.ts';
import type { InstallCache } from './install-cache.ts';
import type { SessionSandboxes } from './session-sandboxes.ts';

export type RunConfig = {
  engine?: 'pullo' | 'codex';
  provider?: string;
  model?: string;
  maxSteps?: number;
  tokenBudget?: number;
};

export type WorkerDeps = {
  db: Db;
  workerId: string;
  sandboxImage: string;
  sandboxRuntime?: SandboxOptions['runtime'];
  evacuate?: AbortSignal;
  /** Through the gateway when configured (retries inside), or a direct provider. */
  createLLM: (config: RunConfig, scope: LLMScope) => LLMProvider;
  allowFileRepos?: boolean;
  tokenBudget?: number;
  approvalTimeoutMs?: number;
  leaseMs?: number;
  watchIntervalMs?: number;
  diskLimitMb?: number;
  diskCheckMs?: number;
  retry?: RetryOptions;
  log?: (line: string) => void;
  live?: (runId: string, message: LiveMessage) => Promise<void>;
  installCache?: InstallCache;
  sessions?: SessionSandboxes;
  github?: Pick<Publisher, 'token'>;
  codexAuth?: CodexAuth;
  codexModel?: string;
};

export type RunOutcome =
  | { kind: 'skipped' }
  | { kind: 'completed'; status: 'succeeded' | 'failed' | 'error'; recorded: boolean }
  | { kind: 'fenced' }
  | { kind: 'abandoned'; cause: 'infra' | 'evacuated' }
  | { kind: 'suspended' };
