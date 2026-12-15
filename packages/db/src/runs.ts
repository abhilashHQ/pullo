import { and, desc, eq, gt, inArray, isNull, lt, lte, or, sql } from 'drizzle-orm';
import { checkAdmission, lastHeartbeat, notifyRunsReady, settleAttempt } from './scheduling.ts';
import { approvals, runs } from './schema.ts';
import type {
  Approval,
  CompleteRunInput,
  CreateRunInput,
  Db,
  ListRunsOptions,
  Run,
  RunUsage,
} from './types.ts';

const ACTIVE = ['queued', 'running', 'waiting'] as const;

/** How long a running attempt may go without a heartbeat before another worker may take it. */
export const DEFAULT_LEASE_MS = 30_000;
/** Takeovers in a row without a new journal step before a turn is given up as a crash loop. */
export const MAX_LOST_ATTEMPTS = 5;

const leaseExpired = () =>
  or(isNull(runs.leaseExpiresAt), lte(runs.leaseExpiresAt, sql`clock_timestamp()`));

export const leaseRenewal = (leaseMs: number) => ({
  heartbeatAt: sql`clock_timestamp()`,
  leaseExpiresAt: sql`clock_timestamp() + make_interval(secs => ${leaseMs / 1000})`,
});

const fenced = (id: string, attempt: number) =>
  and(eq(runs.id, id), eq(runs.attempt, attempt), eq(runs.status, 'running'));

export const holdsLease = (id: string, attempt: number) =>
  and(fenced(id, attempt), gt(runs.leaseExpiresAt, sql`clock_timestamp()`));

export async function createRun(db: Db, input: CreateRunInput, tenantId: string): Promise<Run> {
  return db.transaction(async (tx) => {
    await checkAdmission(tx, tenantId);
    const [run] = await tx
      .insert(runs)
      .values({
        ...input,
        tenantId,
        mode: 'auto',
        createdAt: sql`clock_timestamp()`,
        queuedAt: sql`clock_timestamp()`,
      })
      .returning();
    await notifyRunsReady(tx);
    return run!;
  });
}

export async function getRunGlobal(db: Db, id: string): Promise<Run | undefined> {
  const [run] = await db.select().from(runs).where(eq(runs.id, id));
  return run;
}

export async function getRun(db: Db, id: string, tenantId: string): Promise<Run | undefined> {
  const [run] = await db
    .select()
    .from(runs)
    .where(and(eq(runs.id, id), eq(runs.tenantId, tenantId)));
  return run;
}

export function listRunsGlobal(db: Db, opts: ListRunsOptions = {}) {
  return selectRuns(db, opts, null);
}

export function listRuns(db: Db, opts: ListRunsOptions = {}, tenantId: string) {
  return selectRuns(db, opts, tenantId);
}

async function selectRuns(db: Db, opts: ListRunsOptions, tenantId: string | null): Promise<Run[]> {
  return db
    .select()
    .from(runs)
    .where(
      and(
        tenantId === null ? undefined : eq(runs.tenantId, tenantId),
        opts.status ? eq(runs.status, opts.status) : undefined,
      ),
    )
    .orderBy(desc(runs.createdAt))
    .limit(Math.min(opts.limit ?? 50, 200));
}

/**
 * Claims a run for a new attempt: a queued run, or a running one whose holder stopped heartbeating.
 * A live attempt is never taken over, so a redelivered job can't fence out a healthy worker. The
 * attempt's start, first heartbeat and lease all come from one clock reading, taken in the
 * statement that hands over ownership, so nothing the caller did before can eat into the lease.
 */
export async function claimRun(
  db: Db,
  id: string,
  workerId: string,
  leaseMs = DEFAULT_LEASE_MS,
  charge?: { estimatedSeconds: number; weightAtClaim: number },
): Promise<{ attempt: number; lostAttempts: number } | undefined> {
  const now = sql`claimed.at`;
  const [row] = await db
    .update(runs)
    .set({
      status: 'running',
      attempt: sql`${runs.attempt} + 1`,
      lostAttempts: sql`${runs.lostAttempts} + case when ${runs.status} = 'running' then 1 else 0 end`,
      workerId,
      startedAt: sql`coalesce(${runs.startedAt}, ${now})`,
      attemptStartedAt: now,
      heartbeatAt: now,
      leaseExpiresAt: sql`${now} + make_interval(secs => ${leaseMs / 1000})`,
      ...(charge && { ...charge, chargeOpen: true }),
    })
    .from(sql`(select clock_timestamp() as at) as claimed`)
    .where(
      and(
        eq(runs.id, id),
        or(eq(runs.status, 'queued'), and(eq(runs.status, 'running'), leaseExpired())),
      ),
    )
    .returning({ attempt: runs.attempt, lostAttempts: runs.lostAttempts });
  return row;
}

export async function abandonRun(db: Db, id: string, attempt: number): Promise<void> {
  await db.transaction(async (tx) => {
    const [released] = await tx
      .update(runs)
      .set({ leaseExpiresAt: null })
      .where(holdsLease(id, attempt))
      .returning({ id: runs.id });
    if (!released) return;
    await settleAttempt(tx, id, attempt, sql`clock_timestamp()`);
    await notifyRunsReady(tx);
  });
}

/**
 * Renews the current lease only. An UPDATE checks its WHERE before it waits for the row and doesn't
 * check again when the wait was only a lock, so a heartbeat held up by a claim's recount could
 * revive a lease that expired meanwhile. Taking the row first means the lease is checked once the
 * row is ours. The same goes for every path that renews: appendJournal locks first too.
 */
export async function heartbeat(
  db: Db,
  id: string,
  attempt: number,
  leaseMs = DEFAULT_LEASE_MS,
): Promise<boolean> {
  return db.transaction(async (tx) => {
    const [held] = await tx
      .select({ id: runs.id })
      .from(runs)
      .where(holdsLease(id, attempt))
      .for('update');
    if (!held) return false;
    const rows = await tx
      .update(runs)
      .set(leaseRenewal(leaseMs))
      .where(holdsLease(id, attempt))
      .returning({ id: runs.id });
    return rows.length === 1;
  });
}

/** Running attempts whose lease ran out: their worker died or lost its connection. */
export async function staleRuns(db: Db, limit = 200): Promise<Run[]> {
  return db
    .select()
    .from(runs)
    .where(and(eq(runs.status, 'running'), leaseExpired()))
    .limit(limit);
}

/**
 * Parks a run until a person decides on a tool call: the attempt ends, its worker slot is freed,
 * and the pending approval is created in the same transaction so a decision can't slip in between.
 */
export async function suspendRun(
  db: Db,
  id: string,
  attempt: number,
  call: { step: number; callId: string; tool: string; args: unknown },
): Promise<Approval | undefined> {
  return db.transaction(async (tx) => {
    const [row] = await tx
      .update(runs)
      .set({ status: 'waiting', heartbeatAt: null, leaseExpiresAt: null })
      .where(holdsLease(id, attempt))
      .returning({ id: runs.id });
    if (!row) return undefined;
    await settleAttempt(tx, id, attempt, sql`clock_timestamp()`);
    await notifyRunsReady(tx);
    await tx
      .insert(approvals)
      .values({ runId: id, attempt, ...call, createdAt: sql`clock_timestamp()` })
      .onConflictDoNothing();
    const [approval] = await tx
      .select()
      .from(approvals)
      .where(
        and(
          eq(approvals.runId, id),
          eq(approvals.step, call.step),
          eq(approvals.callId, call.callId),
        ),
      );
    return approval;
  });
}

/** Puts a waiting run back in the queue. False if it wasn't waiting. */
export async function resumeRun(db: Db, id: string, tenantId: string): Promise<Run | undefined> {
  return db.transaction(async (tx) => {
    const [row] = await tx
      .update(runs)
      .set({ status: 'queued', queuedAt: sql`clock_timestamp()` })
      .where(and(eq(runs.id, id), eq(runs.tenantId, tenantId), eq(runs.status, 'waiting')))
      .returning();
    if (row) await notifyRunsReady(tx);
    return row;
  });
}

/** Waiting runs whose approval nobody answered in time. */
export async function expiredWaits(db: Db, timeoutMs: number, limit = 200) {
  return db
    .select({ run: runs, approval: approvals })
    .from(runs)
    .innerJoin(approvals, and(eq(approvals.runId, runs.id), eq(approvals.status, 'pending')))
    .where(
      and(
        eq(runs.status, 'waiting'),
        lt(approvals.createdAt, sql`now() - make_interval(secs => ${timeoutMs / 1000})`),
      ),
    )
    .limit(limit);
}

export async function recordProgress(
  db: Db,
  id: string,
  attempt: number,
  usage: RunUsage,
): Promise<boolean> {
  const rows = await db
    .update(runs)
    .set(usage)
    .where(fenced(id, attempt))
    .returning({ id: runs.id });
  return rows.length === 1;
}

export async function completeRun(
  db: Db,
  id: string,
  attempt: number,
  input: CompleteRunInput,
): Promise<boolean> {
  return db.transaction(async (tx) => {
    const [done] = await tx
      .update(runs)
      .set({ ...input, finishedAt: sql`clock_timestamp()` })
      .where(holdsLease(id, attempt))
      .returning({ id: runs.id });
    if (!done) return false;
    await settleAttempt(tx, id, attempt, sql`finished_at`);
    await notifyRunsReady(tx);
    return true;
  });
}

export const approvalBelongsToTenant = (db: Db, tenantId: string) =>
  inArray(
    approvals.runId,
    db.select({ id: runs.id }).from(runs).where(eq(runs.tenantId, tenantId)),
  );

export async function cancelRun(db: Db, id: string, tenantId: string): Promise<boolean> {
  return db.transaction(async (tx) => {
    const [cancelled] = await tx
      .update(runs)
      .set({ status: 'cancelled', finishedAt: sql`clock_timestamp()` })
      .where(and(eq(runs.id, id), eq(runs.tenantId, tenantId), inArray(runs.status, ACTIVE)))
      .returning({ attempt: runs.attempt, chargeOpen: runs.chargeOpen });
    if (!cancelled) return false;
    if (cancelled.chargeOpen) {
      await settleAttempt(
        tx,
        id,
        cancelled.attempt,
        sql`case when lease_expires_at > finished_at then finished_at else ${lastHeartbeat} end`,
      );
    }
    await notifyRunsReady(tx);
    await tx
      .update(approvals)
      .set({ status: 'expired', decidedAt: sql`clock_timestamp()` })
      .where(
        and(
          eq(approvals.runId, id),
          approvalBelongsToTenant(tx, tenantId),
          eq(approvals.status, 'pending'),
        ),
      );
    return true;
  });
}

/** Records a test command the worker found in the repo, on this run only. */
export async function recordTestCommand(db: Db, run: Run, command: string): Promise<void> {
  await db.update(runs).set({ testCommand: command }).where(eq(runs.id, run.id));
}
