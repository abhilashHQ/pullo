import { and, desc, eq, gt, isNotNull, isNull, lte, or, sql, type SQL } from 'drizzle-orm';
import type { AnyPgColumn } from 'drizzle-orm/pg-core';
import { claimRun, DEFAULT_LEASE_MS } from './runs.ts';
import { estimateSeconds, lastHeartbeat, settleAttempt } from './scheduling.ts';
import { runs, schedFloor, tenants, tenantSched } from './schema.ts';
import type { Db, Run } from './types.ts';

export { notifyRunsReady, RUNS_CHANNEL } from './scheduling.ts';

type Policy = 'fifo' | 'sfq';

// Lists go in as one array parameter, so the statement's parameter count doesn't grow with them.
const anyOf = (column: AnyPgColumn, ids: string[]) =>
  sql`${column} = any(${sql.param(ids)}::uuid[])`;
const noneOf = (column: AnyPgColumn, ids: string[]) =>
  sql`${column} <> all(${sql.param(ids)}::uuid[])`;

/**
 * Fences every attempt whose lease ran out by T: records its settlement and releases its lease. A
 * released lease is null, which `lockLease` refuses whatever the clock says. Rows are taken SKIP
 * LOCKED: a locked one has a renewal or a settlement in flight, so it's left alone and counted as
 * occupied below.
 */
async function fenceExpired(tx: Db, at: SQL) {
  const expired = await tx
    .select({ id: runs.id, attempt: runs.attempt, chargeOpen: runs.chargeOpen })
    .from(runs)
    .where(and(eq(runs.status, 'running'), lte(runs.leaseExpiresAt, at)))
    .for('no key update', { skipLocked: true });
  for (const run of expired) {
    if (run.chargeOpen) await settleAttempt(tx, run.id, run.attempt, lastHeartbeat);
  }
  if (expired.length > 0) {
    await tx
      .update(runs)
      .set({ leaseExpiresAt: null })
      .where(
        anyOf(
          runs.id,
          expired.map((r) => r.id),
        ),
      );
  }
}

/**
 * Applies every recorded settlement to its tenant: actual service, and the (actual - estimate) /
 * weight correction. Claims are tenant_sched's only writer, so this never waits. A correction for
 * an attempt charged before the tenant last entered eligibility may not take its vtime below the
 * floor: that credit was earned before the clamp, and the clamp forfeits it. A correction for an
 * attempt charged since then is applied in full, so a tenant that stays eligible keeps its credit.
 */
export async function applySettlements(tx: Db) {
  await tx.execute(sql`
    with pending as (
      update attempt_service set applied = true where not applied
      returning tenant_id, seconds, charged_entry,
        (seconds - estimated_seconds) / weight_at_claim as correction
    ), per as (
      select p.tenant_id, sum(p.seconds) as seconds,
        coalesce(sum(p.correction) filter (where p.charged_entry = s.entries), 0) as current,
        coalesce(sum(p.correction) filter (where p.charged_entry <> s.entries), 0) as earlier
      from pending p join tenant_sched s on s.tenant_id = p.tenant_id
      group by p.tenant_id
    )
    update tenant_sched s set
      service_seconds = s.service_seconds + per.seconds,
      vtime = case when per.earlier < 0
        then greatest(s.vtime + per.current + per.earlier,
          least(s.vtime + per.current, (select vtime from sched_floor)))
        else s.vtime + per.current + per.earlier end
    from per where s.tenant_id = per.tenant_id
  `);
}

/**
 * After fencing, a running row with a lease is occupied: live at T, or expired with a renewal in
 * flight that may still land. Everything else active (queued, or running on a released lease) is
 * ready. The count needs no row locks: only a claim turns a row without a lease into one with a
 * lease, and claims are serialized, so occupancy can only fall until this claim commits.
 */
const occupied = and(eq(runs.status, 'running'), isNotNull(runs.leaseExpiresAt));
const ready = or(
  eq(runs.status, 'queued'),
  and(eq(runs.status, 'running'), isNull(runs.leaseExpiresAt)),
);

/** One statement, so one snapshot, for every tenant's backlog and occupancy. */
function readTenants(tx: Db) {
  return tx
    .select({
      id: tenants.id,
      weight: tenants.weight,
      maxRunning: tenants.maxRunning,
      occupied: sql<number>`count(*) filter (where ${occupied})::int`,
      ready: sql<number>`count(*) filter (where ${ready})::int`,
      head: sql<number | null>`extract(epoch from coalesce(
        min(${runs.queuedAt}) filter (where ${ready} and ${runs.attempt} > 0),
        min(${runs.queuedAt}) filter (where ${ready})
      ))::float8`,
    })
    .from(tenants)
    .innerJoin(runs, eq(runs.tenantId, tenants.id))
    .where(or(eq(runs.status, 'queued'), eq(runs.status, 'running')))
    .groupBy(tenants.id);
}

/**
 * Records which tenants are eligible at this attempt: ready work and room under the cap. Empty
 * attempts record too. A tenant that enters is clamped up to the floor and counted as a new entry,
 * one that leaves has its flag cleared, and the floor moves up to the lowest vtime among the
 * eligible. Returns the eligible tenants in SFQ order. Accounting doesn't depend on the policy, so
 * switching policies keeps consistent history.
 */
async function recordEligible(tx: Db) {
  const open = (await readTenants(tx)).filter(
    (t) => t.ready > 0 && (t.maxRunning === null || t.occupied < t.maxRunning),
  );
  const eligible = open.map((t) => t.id);
  await tx
    .update(tenantSched)
    .set({ eligible: false })
    .where(and(tenantSched.eligible, noneOf(tenantSched.tenantId, eligible)));
  if (eligible.length === 0) return [];
  await tx
    .update(tenantSched)
    .set({
      eligible: true,
      entries: sql`${tenantSched.entries} + 1`,
      vtime: sql`greatest(${tenantSched.vtime}, (select ${schedFloor.vtime} from ${schedFloor}))`,
    })
    .where(and(eq(tenantSched.eligible, false), anyOf(tenantSched.tenantId, eligible)));
  await tx
    .update(schedFloor)
    .set({
      vtime: sql`greatest(${schedFloor.vtime}, (select min(${tenantSched.vtime})
        from ${tenantSched} where ${anyOf(tenantSched.tenantId, eligible)}))`,
    })
    .where(eq(schedFloor.id, 1));
  const vtimes = new Map(
    (
      await tx
        .select({ id: tenantSched.tenantId, vtime: tenantSched.vtime })
        .from(tenantSched)
        .where(anyOf(tenantSched.tenantId, eligible))
    ).map((t) => [t.id, t.vtime]),
  );
  return open
    .map((t) => ({ id: t.id, weight: t.weight, vtime: vtimes.get(t.id)!, head: t.head ?? 0 }))
    .sort((x, y) => x.vtime - y.vtime || x.head - y.head || (x.id < y.id ? -1 : 1));
}

type Candidate = Awaited<ReturnType<typeof recordEligible>>[number];

function lockReady(tx: Db, tenantIds: string[]) {
  return tx
    .select()
    .from(runs)
    .where(and(anyOf(runs.tenantId, tenantIds), ready))
    .orderBy(desc(gt(runs.attempt, 0)), runs.queuedAt, runs.id)
    .limit(1)
    .for('no key update', { skipLocked: true });
}

/**
 * SFQ tries tenants in scheduling order, FIFO takes the oldest run across all of them. A tenant
 * whose ready rows are all locked by another transaction is passed over, not waited on.
 */
async function lockNext(tx: Db, open: Candidate[], policy: Policy) {
  let left = open;
  while (left.length > 0) {
    const ids = policy === 'sfq' ? [left[0]!.id] : left.map((t) => t.id);
    const [run] = await lockReady(tx, ids);
    if (run) return { run, tenant: left.find((t) => t.id === run.tenantId)! };
    left = left.filter((t) => !ids.includes(t.id));
  }
}

/**
 * A claim that stalls holds the claim lock, and in the narrow case where a renewal commits while
 * the fencing scan reaches its row, that row too. Each statement and each pause between them gets
 * a twentieth of the lease (at most a second), so a stalled claim gives up well inside a lease.
 */
const claimTimeoutMs = (leaseMs: number) => Math.max(1, Math.min(1000, Math.floor(leaseMs / 20)));

/** Milliseconds spent in one claimNext call, and how much of it was waiting for the claim lock. */
export type ClaimTiming = { outcome: 'claimed' | 'empty'; totalMs: number; lockWaitMs: number };

/**
 * Claims the next run. Once it holds the global lock it never waits on anything: the only rows it
 * locks are expired attempts it fences and the run it takes, both SKIP LOCKED, and nothing but
 * claims writes tenant_sched or sched_floor. Live leases are counted, never locked.
 */
export async function claimNext(
  db: Db,
  workerId: string,
  {
    leaseMs = DEFAULT_LEASE_MS,
    policy = 'fifo',
    onTiming,
  }: { leaseMs?: number; policy?: Policy; onTiming?: (timing: ClaimTiming) => void } = {},
): Promise<{ run: Run; attempt: number; lostAttempts: number } | undefined> {
  const started = performance.now();
  let lockWaitMs = 0;
  const result = await db.transaction(async (tx) => {
    // A separate statement gives the selection a fresh snapshot after waiting for the lock.
    await tx.execute(sql`select pg_advisory_xact_lock(482191052137::bigint)`);
    lockWaitMs = performance.now() - started;
    const timeout = sql.raw(`'${claimTimeoutMs(leaseMs)}ms'`);
    await tx.execute(sql`set local statement_timeout = ${timeout}`);
    await tx.execute(sql`set local idle_in_transaction_session_timeout = ${timeout}`);
    // One instant for both sides of the lease boundary, across every statement of the attempt.
    const [{ instant }] = (await tx
      .select({ instant: sql<string>`clock_timestamp()::text` })
      .from(schedFloor)) as [{ instant: string }];
    const at = sql`${instant}::timestamptz`;
    const estimate = await estimateSeconds(tx);
    await fenceExpired(tx, at);
    await applySettlements(tx);
    const open = await recordEligible(tx);
    const next = await lockNext(tx, open, policy);
    if (!next) return undefined;
    const { run, tenant } = next;
    const [charged] = await tx
      .update(tenantSched)
      .set({ vtime: sql`${tenantSched.vtime} + ${estimate / tenant.weight}` })
      .where(eq(tenantSched.tenantId, run.tenantId))
      .returning({ entries: tenantSched.entries });
    const claimed = await claimRun(tx, run.id, workerId, leaseMs, {
      charge: {
        estimatedSeconds: estimate,
        weightAtClaim: tenant.weight,
        chargedEntry: charged!.entries,
      },
      readyAt: at,
    });
    // The row is locked and ready, so anything else is a broken invariant, and the fencing and
    // charge above must not commit without the claim.
    if (!claimed) throw new Error(`claim of run ${run.id} matched no row`);
    return { run, ...claimed };
  });
  onTiming?.({
    outcome: result ? 'claimed' : 'empty',
    totalMs: performance.now() - started,
    lockWaitMs,
  });
  return result;
}
