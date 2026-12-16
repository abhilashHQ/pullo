import type { Finding } from '@vouch/checks';
import type {
  ApprovalStatus,
  PhaseTiming,
  PublishState,
  RunMode,
  Settings,
  VerifyResult,
} from './types.ts';
import { sql } from 'drizzle-orm';
import {
  bigint,
  bigserial,
  boolean,
  check,
  date,
  doublePrecision,
  foreignKey,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  primaryKey,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';

export const DEFAULT_TENANT_ID = '00000000-0000-0000-0000-000000000001';

export const tenants = pgTable(
  'tenants',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    name: text('name').notNull().unique(),
    weight: doublePrecision('weight').notNull().default(1),
    maxRunning: integer('max_running'),
    maxQueued: integer('max_queued'),
    /** Model spend allowed per UTC day; null is unlimited (ADR 0019). */
    dailyBudgetMicroUsd: bigint('daily_budget_micro_usd', { mode: 'number' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check('tenants_weight_positive', sql`${t.weight} > 0`),
    check('tenants_max_running_positive', sql`${t.maxRunning} > 0`),
    check('tenants_max_queued_positive', sql`${t.maxQueued} > 0`),
    check('tenants_daily_budget_nonnegative', sql`${t.dailyBudgetMicroUsd} >= 0`),
  ],
);

export const tenantSched = pgTable('tenant_sched', {
  tenantId: uuid('tenant_id')
    .primaryKey()
    .references(() => tenants.id),
  vtime: doublePrecision('vtime').notNull().default(0),
  serviceSeconds: doublePrecision('service_seconds').notNull().default(0),
  /** Whether the tenant could run (backlog and room under its cap) at the last claim. */
  eligible: boolean('eligible').notNull().default(false),
  /** Times the tenant has entered eligibility. An attempt records it when charged. */
  entries: integer('entries').notNull().default(0),
});

export const schedFloor = pgTable(
  'sched_floor',
  {
    id: integer('id').primaryKey().default(1),
    vtime: doublePrecision('vtime').notNull().default(0),
  },
  (t) => [check('sched_floor_singleton', sql`${t.id} = 1`)],
);

export const apiKeys = pgTable('api_keys', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: uuid('tenant_id')
    .notNull()
    .references(() => tenants.id),
  keyHash: text('key_hash').notNull().unique(),
  name: text('name'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  revokedAt: timestamp('revoked_at', { withTimezone: true }),
});

export const tenantInstallations = pgTable('tenant_installations', {
  tenantId: uuid('tenant_id')
    .notNull()
    .references(() => tenants.id),
  installationId: bigint('installation_id', { mode: 'number' }).primaryKey(),
});

export const runStatus = pgEnum('run_status', [
  'queued',
  'running',
  'succeeded',
  'failed',
  'error',
  'cancelled',
  'waiting',
]);

export const sessions = pgTable(
  'sessions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id),
    title: text('title').notNull(),
    repoUrl: text('repo_url'),
    baseRef: text('base_ref'),
    testCommand: text('test_command'),
    config: jsonb('config').$type<Record<string, unknown>>().notNull().default({}),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),

    branch: text('branch'),
    pushedTurn: integer('pushed_turn'),
    pushedSha: text('pushed_sha'),
    publishError: text('publish_error'),
    publishState: text('publish_state').$type<PublishState>(),
    prNumber: integer('pr_number'),
    prUrl: text('pr_url'),
  },
  (t) => [
    index('sessions_updated_idx').on(t.updatedAt.desc()),
    unique('sessions_id_tenant_unique').on(t.id, t.tenantId),
  ],
);

export const runs = pgTable(
  'runs',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id),
    sessionId: uuid('session_id'),
    turn: integer('turn'),
    status: runStatus('status').notNull().default('queued'),
    attempt: integer('attempt').notNull().default(0),
    lostAttempts: integer('lost_attempts').notNull().default(0),
    workerId: text('worker_id'),

    repoUrl: text('repo_url'),
    baseRef: text('base_ref'),
    task: text('task').notNull(),
    mode: text('mode').$type<RunMode>().notNull().default('confirm'),
    testCommand: text('test_command'),
    config: jsonb('config').$type<Record<string, unknown>>().notNull().default({}),
    /** W3C trace context of the request that created the run; every attempt joins that trace. */
    traceContext: jsonb('trace_context').$type<Record<string, string>>(),

    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    /** When the run last entered the queue: created, or put back after an approval. */
    queuedAt: timestamp('queued_at', { withTimezone: true }).notNull().defaultNow(),
    startedAt: timestamp('started_at', { withTimezone: true }),
    attemptStartedAt: timestamp('attempt_started_at', { withTimezone: true }),
    estimatedSeconds: doublePrecision('estimated_seconds'),
    weightAtClaim: doublePrecision('weight_at_claim'),
    chargeOpen: boolean('charge_open').notNull().default(false),
    /** The tenant's `entries` when this attempt was charged. */
    chargedEntry: integer('charged_entry').notNull().default(0),
    heartbeatAt: timestamp('heartbeat_at', { withTimezone: true }),
    leaseExpiresAt: timestamp('lease_expires_at', { withTimezone: true }),
    finishedAt: timestamp('finished_at', { withTimezone: true }),

    steps: integer('steps').notNull().default(0),
    inputTokens: integer('input_tokens').notNull().default(0),
    outputTokens: integer('output_tokens').notNull().default(0),
    cacheReadTokens: integer('cache_read_tokens').notNull().default(0),

    summary: text('summary'),
    diff: text('diff'),
    failureKind: text('failure_kind'),
    failureDetail: text('failure_detail'),
    timings: jsonb('timings').$type<PhaseTiming[]>(),
    checks: jsonb('checks').$type<Finding[]>(),
    verify: jsonb('verify').$type<VerifyResult>(),
  },
  (t) => [
    foreignKey({
      name: 'runs_session_tenant_fk',
      columns: [t.sessionId, t.tenantId],
      foreignColumns: [sessions.id, sessions.tenantId],
    }).onDelete('cascade'),
    index('runs_tenant_status_queued_idx').on(t.tenantId, t.status, t.queuedAt),
    index('runs_status_created_idx').on(t.status, t.createdAt),
    index('runs_created_idx').on(t.createdAt.desc()),
    uniqueIndex('runs_session_turn_idx').on(t.sessionId, t.turn),
    uniqueIndex('runs_one_active_turn_idx')
      .on(t.sessionId)
      .where(sql`${t.status} not in ('succeeded', 'failed', 'error', 'cancelled')`),
  ],
);

export const attemptService = pgTable(
  'attempt_service',
  {
    runId: uuid('run_id')
      .notNull()
      .references(() => runs.id, { onDelete: 'cascade' }),
    attempt: integer('attempt').notNull(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id),
    seconds: doublePrecision('seconds').notNull(),
    estimatedSeconds: doublePrecision('estimated_seconds'),
    weightAtClaim: doublePrecision('weight_at_claim'),
    chargedEntry: integer('charged_entry'),
    /** Whether a claim has applied this settlement to the tenant's vtime and service. */
    applied: boolean('applied').notNull().default(false),
    settledAt: timestamp('settled_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.runId, t.attempt] }),
    check('attempt_service_seconds_nonnegative', sql`${t.seconds} >= 0`),
    index('attempt_service_settled_idx').on(t.settledAt.desc()),
    index('attempt_service_pending_idx')
      .on(t.tenantId)
      .where(sql`not ${t.applied}`),
  ],
);

export const runEventType = pgEnum('run_event_type', ['llm', 'tool']);

export const runEvents = pgTable(
  'run_events',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    runId: uuid('run_id')
      .notNull()
      .references(() => runs.id, { onDelete: 'cascade' }),
    attempt: integer('attempt').notNull(),
    seq: integer('seq').notNull(),
    type: runEventType('type').notNull(),
    step: integer('step').notNull(),
    data: jsonb('data').$type<Record<string, unknown>>().notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex('run_events_run_attempt_seq_idx').on(t.runId, t.attempt, t.seq)],
);

export const commits = pgTable(
  'commits',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    sessionId: uuid('session_id')
      .notNull()
      .references(() => sessions.id, { onDelete: 'cascade' }),
    turn: integer('turn').notNull(),
    message: text('message').notNull(),
    sha: text('sha'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('commits_session_idx').on(t.sessionId, t.createdAt)],
);

export const approvals = pgTable(
  'approvals',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    runId: uuid('run_id')
      .notNull()
      .references(() => runs.id, { onDelete: 'cascade' }),
    attempt: integer('attempt').notNull(),
    step: integer('step').notNull().default(0),
    callId: text('call_id').notNull(),
    tool: text('tool').notNull(),
    args: jsonb('args').$type<unknown>(),
    status: text('status').$type<ApprovalStatus>().notNull().default('pending'),
    forTurn: boolean('for_turn').notNull().default(false),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    decidedAt: timestamp('decided_at', { withTimezone: true }),
  },
  (t) => [
    index('approvals_run_idx').on(t.runId, t.attempt),
    uniqueIndex('approvals_run_step_call_idx').on(t.runId, t.step, t.callId),
  ],
);

export const runJournal = pgTable(
  'run_journal',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    runId: uuid('run_id')
      .notNull()
      .references(() => runs.id, { onDelete: 'cascade' }),
    seq: integer('seq').notNull(),
    attempt: integer('attempt').notNull(),
    entry: jsonb('entry').$type<Record<string, unknown>>().notNull(),
    diff: text('diff'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex('run_journal_run_seq_idx').on(t.runId, t.seq)],
);

export const settings = pgTable('settings', {
  tenantId: uuid('tenant_id')
    .primaryKey()
    .references(() => tenants.id),
  data: jsonb('data').$type<Settings>().notNull().default({}),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

/** Model spend per tenant per UTC day: settled and held by in-flight calls (ADR 0019). */
export const tenantUsage = pgTable(
  'tenant_usage',
  {
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id),
    day: date('day').notNull(),
    spentMicroUsd: bigint('spent_micro_usd', { mode: 'number' }).notNull().default(0),
    reservedMicroUsd: bigint('reserved_micro_usd', { mode: 'number' }).notNull().default(0),
  },
  (t) => [
    primaryKey({ columns: [t.tenantId, t.day] }),
    check('tenant_usage_spent_nonnegative', sql`${t.spentMicroUsd} >= 0`),
    check('tenant_usage_reserved_nonnegative', sql`${t.reservedMicroUsd} >= 0`),
  ],
);

/** One row per model call holding part of its tenant's day budget. */
export const llmReservations = pgTable(
  'llm_reservations',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tenantId: uuid('tenant_id').notNull(),
    day: date('day').notNull(),
    amountMicroUsd: bigint('amount_micro_usd', { mode: 'number' }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  },
  (t) => [
    foreignKey({
      name: 'llm_reservations_usage_fk',
      columns: [t.tenantId, t.day],
      foreignColumns: [tenantUsage.tenantId, tenantUsage.day],
    }),
    check('llm_reservations_amount_nonnegative', sql`${t.amountMicroUsd} >= 0`),
    index('llm_reservations_expires_idx').on(t.expiresAt),
  ],
);

/** One row per settled model call, priced with the price table version it names. */
export const llmCalls = pgTable(
  'llm_calls',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id),
    /** The UTC day the cost was charged to: the reservation's day, else the day it settled. */
    day: date('day').notNull(),
    runId: text('run_id'),
    attempt: integer('attempt'),
    replica: text('replica').notNull(),
    lane: text('lane').notNull(),
    requested: text('requested').notNull(),
    served: text('served').notNull(),
    failedOver: boolean('failed_over').notNull(),
    inputTokens: integer('input_tokens').notNull(),
    outputTokens: integer('output_tokens').notNull(),
    cacheReadTokens: integer('cache_read_tokens').notNull(),
    cacheWriteTokens: integer('cache_write_tokens').notNull(),
    costMicroUsd: bigint('cost_micro_usd', { mode: 'number' }).notNull(),
    /** What the reservation held for this call; null when none was released. */
    reservedMicroUsd: bigint('reserved_micro_usd', { mode: 'number' }),
    priceVersion: text('price_version').notNull(),
    queueMs: integer('queue_ms').notNull(),
    upstreamMs: integer('upstream_ms').notNull(),
    tries: integer('tries').notNull(),
    status: text('status').$type<'ok' | 'error' | 'aborted'>().notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check('llm_calls_cost_nonnegative', sql`${t.costMicroUsd} >= 0`),
    check('llm_calls_status', sql`${t.status} in ('ok', 'error', 'aborted')`),
    index('llm_calls_tenant_day_idx').on(t.tenantId, t.day),
    index('llm_calls_run_idx').on(t.runId),
  ],
);

export const schema = {
  tenants,
  tenantSched,
  schedFloor,
  apiKeys,
  tenantInstallations,
  runStatus,
  sessions,
  runs,
  attemptService,
  runEventType,
  runEvents,
  commits,
  approvals,
  runJournal,
  settings,
  tenantUsage,
  llmReservations,
  llmCalls,
};
