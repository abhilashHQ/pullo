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
    .select({ id: tenants.id, weight: tenants.weight })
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

async function selectNext(tx: Db, policy: Policy) {
  const eligible = await eligibleTenants(tx);
  const first = eligible[0];
  if (!first) return;
  const ids = eligible.map((t) => t.id);
  const [run] = await tx
    .select()
    .from(runs)
    .where(
      and(
        policy === 'sfq' ? eq(runs.tenantId, first.id) : inArray(runs.tenantId, ids),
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
  if (!run) return null;
  const tenant = eligible.find((t) => t.id === run.tenantId)!;
  return { run, weight: tenant.weight, eligible: ids };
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
    for (let tries = 0; tries < 3; tries++) {
      const selected = await selectNext(tx, policy);
      if (selected === undefined) return undefined;
      if (!selected) continue;
      const { run, weight, eligible } = selected;
      if (run.chargeOpen) await settleAttempt(tx, run.id, run.attempt, lastHeartbeat);
      const claimed = await claimRun(tx, run.id, workerId, leaseMs);
      if (!claimed) continue;
      await recordEligible(tx, eligible);
      await tx
        .update(runs)
        .set({
          attemptStartedAt: sql`clock_timestamp()`,
          estimatedSeconds: estimate,
          weightAtClaim: weight,
          chargeOpen: true,
        })
        .where(eq(runs.id, run.id));
      await tx
        .update(tenantSched)
        .set({ vtime: sql`${tenantSched.vtime} + ${estimate / weight}` })
        .where(eq(tenantSched.tenantId, run.tenantId));
      return { run, ...claimed };
    }
    return undefined;
  });
  onTiming?.({
    outcome: result ? 'claimed' : 'empty',
    totalMs: performance.now() - started,
    lockWaitMs,
  });
  return result;
}
