import type { Db } from '@vouch/db';
import type { GitHubApp } from '@vouch/github';
import type { LLMProvider, LLMScope } from '@vouch/llm';
import type { LiveEntry, PublishJobData } from '@vouch/queue';

export type LiveReader = {
  read: (runId: string, after: string, blockMs: number) => Promise<LiveEntry[]>;
  close: () => void;
};

export type AppDeps = {
  db: Db;
  enqueuePublish: (job: PublishJobData) => Promise<void>;
  createLLM?: (config: Record<string, unknown>, scope: LLMScope) => LLMProvider;
  github?: Pick<GitHubApp, 'listRepos' | 'listBranches' | 'installUrl'>;
  ready: () => Promise<Record<string, boolean>>;
  live: () => LiveReader;
  liveBlockMs?: number;
};
