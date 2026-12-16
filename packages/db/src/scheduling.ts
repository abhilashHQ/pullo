import { and, desc, eq, inArray, sql, type SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { attemptService, runs, tenants, tenantSched } from './schema.ts';
import type { Db } from './types.ts';

// Keeps the pre-rename name: api and workers on different versions must share one channel.
export const RUNS_CHANNEL = 'pullo_runs';

export async function notifyRunsReady(tx: Db): Promise<void> {
  await tx.execute(sql`select pg_notify(${RUNS_CHANNEL}, '')`);
}

/**
 * Running on a live lease at `at`. Every other queued or running row is backlog. The claim,
 * admission, fleet demand and the queue depth gauge all split rows with these two, each at one
 * instant for both sides.
 */
export const occupiedAt = (at: SQL) =>
  sql`(${runs.status} = 'running' and ${runs.leaseExpiresAt} > ${at})`;
export const backlogAt = (at: SQL) => sql`(${occupiedAt(at)}) is not true`;

const dialect = new PgDialect();

/** The same split as plain SQL text over `runs`, for raw queries outside this package. */
export function leaseSplitSql(at: string) {
  const text = (expr: SQL) => dialect.sqlToQuery(expr).sql;
  return { occupied: text(occupiedAt(sql.raw(at))), backlog: text(backlogAt(sql.raw(at))) };
}

export async function estimateSeconds(tx: Db): Promise<number> {
  const recent = tx
    .select({ seconds: attemptService.seconds })
    .from(attemptService)
    .orderBy(desc(attemptService.settledAt))
    .limit(50)
    .as('recent');
  const [row] = await tx
    .select({
      estimate: sql<number>`case when count(*) < 5 then 15
      else percentile_cont(0.5) within group (order by ${recent.seconds}) end`,
    })
    .from(recent);
  return row!.estimate;
}

export class QuotaExceededError extends Error {
  readonly retryAfterS: number;
  constructor({ retryAfterS }: { retryAfterS: number }) {
    super('Tenant queue is full');
    this.retryAfterS = retryAfterS;
  }
}

export async function checkAdmission(tx: Db, tenantId: string) {
  const [tenant] = await tx
    .select({ maxQueued: tenants.maxQueued })
    .from(tenants)
    .where(eq(tenants.id, tenantId))
    .for('no key update');
  if (tenant?.maxQueued == null) return;

  // One instant for both sides of the lease boundary, the same split the scheduler uses.
  const now = sql`statement_timestamp()`;
  const [counts] = await tx
    .select({
      backlog: sql<number>`count(*) filter (where ${backlogAt(now)})::int`,
      occupied: sql<number>`count(*) filter (where ${occupiedAt(now)})::int`,
    })
    .from(runs)
    .where(and(eq(runs.tenantId, tenantId), inArray(runs.status, ['queued', 'running'])));
  const { backlog, occupied } = counts!;
  if (backlog >= tenant.maxQueued) {
    const wait = (backlog * (await estimateSeconds(tx))) / Math.max(1, occupied);
    throw new QuotaExceededError({ retryAfterS: Math.ceil(Math.max(1, wait)) });
  }
}

/** Actual slot-seconds per tenant, including settlements no claim has applied yet. */
export function tenantServiceGlobal(db: Db) {
  return db
    .select({
      tenant: tenantSched.tenantId,
      seconds: sql<number>`${tenantSched.serviceSeconds} + coalesce((select sum(${attemptService.seconds})
        from ${attemptService} where ${attemptService.tenantId} = ${tenantSched.tenantId}
        and not ${attemptService.applied}), 0)`,
    })
    .from(tenantSched);
}

export const lastHeartbeat = sql`least(coalesce(heartbeat_at, attempt_started_at), lease_expires_at)`;

/**
 * Ends an attempt's charge: records what it actually used next to what it was charged. The caller
 * holds the run row, and only the winning attempt closes its charge. It doesn't touch tenant_sched:
 * claims are its only writer and apply recorded settlements in order, so a settlement never holds a
 * scheduler row a claim has to wait for or skip.
 */
export async function settleAttempt(tx: Db, runId: string, attempt: number, end: SQL) {
  await tx.execute(sql`
    with closed as (
      update runs set charge_open = false
      where id = ${runId} and attempt = ${attempt} and charge_open
      returning id, attempt, tenant_id, estimated_seconds, weight_at_claim, charged_entry,
        greatest(0, extract(epoch from (${end} - attempt_started_at)))::float8 as seconds
    )
    insert into attempt_service (run_id, attempt, tenant_id, seconds, estimated_seconds,
      weight_at_claim, charged_entry, settled_at)
    select id, attempt, tenant_id, seconds, estimated_seconds, weight_at_claim, charged_entry,
      clock_timestamp()
    from closed
  `);
}
