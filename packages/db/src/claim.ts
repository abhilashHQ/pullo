import { and, desc, eq, gt, inArray, isNull, lte, not, notInArray, or, sql } from 'drizzle-orm';
import { claimRun, DEFAULT_LEASE_MS } from './runs.ts';
import {
  backlogAt,
  estimateSeconds,
  lastHeartbeat,
  occupiedAt,
  settleAttempt,
} from './scheduling.ts';
import { runs, schedFloor, tenants, tenantSched } from './schema.ts';
import type { Db, Run } from './types.ts';

export { notifyRunsReady, RUNS_CHANNEL } from './scheduling.ts';

type Policy = 'fifo' | 'sfq';

function eligibleTenants(tx: Db) {
  // Use one instant for both sides of the lease boundary across the whole selection.
  const now = sql`statement_timestamp()`;
  const occupied = occupiedAt(now);
  const ready = backlogAt(now);
  // A tenant that wasn't eligible at the last claim re-enters at the floor, so it can't bank time
  // it spent idle or blocked at its cap. One that stayed eligible keeps its settlement credit.
  const vtime = sql<number>`case when ${tenantSched.eligible} then ${tenantSched.vtime}
    else greatest(${tenantSched.vtime}, ${schedFloor.vtime}) end`;
  const head = sql`coalesce(
    min(queued_at) filter (where ${ready} and attempt > 0),
    min(queued_at) filter (where ${ready})
  )`;
  return tx
    .select({ id: tenants.id, weight: tenants.weight, maxRunning: tenants.maxRunning })
    .from(tenants)
    .innerJoin(tenantSched, eq(tenantSched.tenantId, tenants.id))
    .innerJoin(runs, eq(runs.tenantId, tenants.id))
    .crossJoin(schedFloor)
    .where(inArray(runs.status, ['queued', 'running']))
    .groupBy(tenants.id, tenantSched.vtime, tenantSched.eligible, schedFloor.vtime)
    .having(
      sql`bool_or(${ready}) and
      (max_running is null or count(*) filter (where ${occupied}) < max_running)`,
    )
    .orderBy(vtime, head, tenants.id);
}

type Eligible = Awaited<ReturnType<typeof eligibleTenants>>[number];

function lockReady(tx: Db, tenantIds: string[]) {
  return tx
    .select()
    .from(runs)
    .where(
      and(
        inArray(runs.tenantId, tenantIds),
        or(
          eq(runs.status, 'queued'),
          and(
            eq(runs.status, 'running'),
            or(isNull(runs.leaseExpiresAt), lte(runs.leaseExpiresAt, sql`clock_timestamp()`)),
          ),
        ),
      ),
    )
    .orderBy(desc(gt(runs.attempt, 0)), runs.queuedAt, runs.id)
    .limit(1)
    .for('update', { skipLocked: true });
}

/**
 * Rechecks a capped tenant's live leases under row locks. The eligibility count read a snapshot,
 * and a heartbeat or journal write in flight then could renew a lease it saw as expired, while
 * skip locked hid that same row from the selection. Locking the tenant's running rows waits for
 * those renewals and reads their committed leases; any renewal that starts later blocks until
 * this claim commits and then finds its lease expired or taken over.
 */
async function hasRoom(tx: Db, tenant: Eligible) {
  if (tenant.maxRunning === null) return true;
  const leases = await tx
    .select({ live: sql<boolean>`${runs.leaseExpiresAt} > clock_timestamp()` })
    .from(runs)
    .where(and(eq(runs.tenantId, tenant.id), eq(runs.status, 'running')))
    .for('share');
  return leases.filter((l) => l.live).length < tenant.maxRunning;
}

/**
 * SFQ tries tenants in scheduling order, FIFO takes the oldest run across all of them. A tenant
 * whose ready rows are all locked by another transaction is passed over, not waited on, and so is
 * one that turns out to be at its cap.
 */
async function lockNext(tx: Db, eligible: Eligible[], policy: Policy) {
  let open = eligible;
  const full: string[] = [];
  while (open.length > 0) {
    const ids = policy === 'sfq' ? [open[0]!.id] : open.map((t) => t.id);
    const [run] = await lockReady(tx, ids);
    const tenant = run && open.find((t) => t.id === run.tenantId)!;
    if (tenant && (await hasRoom(tx, tenant))) return { run, tenant, full };
    if (tenant) full.push(tenant.id);
    const passed = tenant ? [tenant.id] : ids;
    open = open.filter((t) => !passed.includes(t.id));
  }
}

/**
 * Records who could run at this claim. Tenants that just became eligible are clamped up to the
 * floor, and the floor moves up to the lowest vtime among eligible tenants. Accounting doesn't
 * depend on the policy, so switching policies keeps consistent history. Runs after the run lock,
 * matching the release path's lock order (run, then tenant_sched).
 */
async function recordEligible(tx: Db, eligible: string[]) {
  await tx
    .update(tenantSched)
    .set({ eligible: false })
    .where(and(tenantSched.eligible, notInArray(tenantSched.tenantId, eligible)));
  await tx
    .update(tenantSched)
    .set({
      eligible: true,
      vtime: sql`greatest(${tenantSched.vtime}, (select ${schedFloor.vtime} from ${schedFloor}))`,
    })
    .where(and(not(tenantSched.eligible), inArray(tenantSched.tenantId, eligible)));
  await tx
    .update(schedFloor)
    .set({
      vtime: sql`greatest(${schedFloor.vtime}, (select min(${tenantSched.vtime}) from ${tenantSched}
        where ${inArray(tenantSched.tenantId, eligible)}))`,
    })
    .where(eq(schedFloor.id, 1));
}

/** Milliseconds spent in one claimNext call, and how much of it was waiting for the claim lock. */
export type ClaimTiming = { outcome: 'claimed' | 'empty'; totalMs: number; lockWaitMs: number };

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
    const estimate = await estimateSeconds(tx);
    const eligible = await eligibleTenants(tx);
    const next = await lockNext(tx, eligible, policy);
    if (!next) return undefined;
    const { run, tenant, full } = next;
    if (run.chargeOpen) await settleAttempt(tx, run.id, run.attempt, lastHeartbeat);
    // The row is locked and was ready when locked, so the claim can't miss.
    const claimed = (await claimRun(tx, run.id, workerId, leaseMs))!;
    await recordEligible(
      tx,
      eligible.filter((t) => !full.includes(t.id)).map((t) => t.id),
    );
    await tx
      .update(runs)
      .set({
        attemptStartedAt: sql`clock_timestamp()`,
        estimatedSeconds: estimate,
        weightAtClaim: tenant.weight,
        chargeOpen: true,
      })
      .where(eq(runs.id, run.id));
    await tx
      .update(tenantSched)
      .set({ vtime: sql`${tenantSched.vtime} + ${estimate / tenant.weight}` })
      .where(eq(tenantSched.tenantId, run.tenantId));
    return { run, ...claimed };
  });
  onTiming?.({
    outcome: result ? 'claimed' : 'empty',
    totalMs: performance.now() - started,
    lockWaitMs,
  });
  return result;
}
