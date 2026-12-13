import type { Db } from '@pullo/db';
import type { GitHubApp } from '@pullo/github';
import type { LLMProvider } from '@pullo/llm';
import type { LiveEntry, PublishJobData } from '@pullo/queue';

export type LiveReader = {
  read: (runId: string, after: string, blockMs: number) => Promise<LiveEntry[]>;
  close: () => void;
};

export type AppDeps = {
  db: Db;
  enqueue: (runId: string, attempt?: number) => Promise<void>;
  enqueuePublish: (job: PublishJobData) => Promise<void>;
  createLLM?: (config: Record<string, unknown>) => LLMProvider;
  github?: Pick<GitHubApp, 'listRepos' | 'listBranches' | 'installUrl'>;
  ready: () => Promise<Record<string, boolean>>;
  live: () => LiveReader;
  liveBlockMs?: number;
};
