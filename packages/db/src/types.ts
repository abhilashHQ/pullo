import type { Finding } from '@pullo/checks';
import type { PgDatabase, PgQueryResultHKT } from 'drizzle-orm/pg-core';
import type {
  approvals,
  commits,
  runEvents,
  runJournal,
  runs,
  schema,
  sessions,
  tenants,
} from './schema.ts';

export type Schema = typeof schema;
export type Tenant = typeof tenants.$inferSelect;
export type Db = PgDatabase<PgQueryResultHKT, Schema>;
export type Run = typeof runs.$inferSelect;
export type NewRun = typeof runs.$inferInsert;
export type RunStatus = Run['status'];

export type CreateRunInput = {
  repoUrl: string;
  task: string;
  testCommand?: string;
  baseRef?: string;
  config?: Record<string, unknown>;
  traceContext?: Record<string, string>;
};

export type ListRunsOptions = {
  status?: RunStatus;
  limit?: number;
};

export type RunUsage = {
  steps: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
};

export type CompleteRunInput = Partial<RunUsage> & {
  status: 'succeeded' | 'failed' | 'error';
  summary?: string;
  diff?: string;
  failureKind?: string;
  failureDetail?: string;
  timings?: PhaseTiming[];
  checks?: Finding[];
  verify?: VerifyResult;
};

export type VerifyResult = {
  command: string;
  exitCode: number;
  ms: number;
  clean: boolean;
  passed?: number;
  failed?: number;
  skipped?: number;
};

export type PhaseTiming = { phase: string; ms: number };

export type PublishState = 'queued' | 'pushing' | 'pushed' | 'failed';

export type RunMode = 'plan' | 'confirm' | 'edits' | 'auto';

export type ApprovalStatus = 'pending' | 'allowed' | 'denied' | 'expired';

export type Settings = { provider?: string; model?: string };

export type JournalRow = typeof runJournal.$inferSelect;

export type RunEvent = typeof runEvents.$inferSelect;
export type RunEventType = RunEvent['type'];

export type NewRunEvent = {
  seq: number;
  type: RunEventType;
  step: number;
  data: Record<string, unknown>;
};

export type ListRunEventsOptions = {
  attempt: number;
  afterSeq?: number;
  limit?: number;
};

export type Session = typeof sessions.$inferSelect;

export type CreateSessionInput = {
  repoUrl?: string;
  message: string;
  baseRef?: string;
  testCommand?: string;
  config?: Record<string, unknown>;
  mode?: RunMode;
  traceContext?: Record<string, string>;
};

export type SessionSummary = Session & {
  turns: number;
  lastStatus: RunStatus | null;
};

export type Commit = typeof commits.$inferSelect;

export type Approval = typeof approvals.$inferSelect;

export type SessionWithTurns = Session & { turns: Run[]; commits: Commit[] };

export type AddTurnResult = { ok: true; run: Run } | { ok: false; reason: 'not_found' | 'busy' };
