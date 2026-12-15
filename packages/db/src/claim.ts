import { and, desc, eq, gt, inArray, notInArray, sql, type SQL } from 'drizzle-orm';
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
type Candidate = { id: string; weight: number };

const ACTIVE = ['queued', 'running'] as const;

function backlogged(tx: Db, at: SQL) {
  return tx
    .select({
      id: tenants.id,
      maxRunning: tenants.maxRunning,
      wasEligible: tenantSched.eligible,
    })
    .from(tenants)
    .innerJoin(tenantSched, eq(tenantSched.tenantId, tenants.id))
    .innerJoin(runs, eq(runs.tenantId, tenants.id))
    .where(inArray(runs.status, ACTIVE))
    .groupBy(tenants.id, tenantSched.eligible)
    .having(sql`bool_or(${backlogAt(at)})`);
}

const lockNotAvailable = (err: unknown) => {
  for (let e: unknown = err; e; e = (e as { cause?: unknown }).cause) {
    if ((e as { code?: string }).code === '55P03') return true;
  }
  return false;
};

/**
 * Whether a capped tenant has room, from its running rows read under share locks. The snapshot
 * misses a renewal that is still in flight, so the locked read is the one that counts, and once
 * the rows are held no renewal can land until the claim commits (heartbeat and journal writes lock
 * the row before checking the lease). NOWAIT keeps one stalled journal write from holding the claim
 * lock, and with it every claim in the fleet: if a row is busy the answer is null, not a guess.
 */
async function roomUnderCap(tx: Db, tenantId: string, maxRunning: number, at: SQL) {
  try {
    return await tx.transaction(async (sp) => {
      const leases = await sp
        .select({ live: sql<boolean>`${occupiedAt(at)}` })
        .from(runs)
        .where(and(eq(runs.tenantId, tenantId), eq(runs.status, 'running')))
        .for('share', { noWait: true });
      return leases.filter((l) => l.live).length < maxRunning;
    });
  } catch (err) {
    if (lockNotAvailable(err)) return null;
    throw err;
  }
}

/**
 * Decides which tenants are eligible at this claim attempt and records it, before anything is
 * claimed and on every attempt, empty ones included. Eligible means backlog at `at` and room under
 * the cap, with room read under locks. A tenant whose room can't be read without waiting keeps
 * its previous flag: eligibility only changes on a definite observation. One that enters is clamped
 * up to the floor, and the floor moves up to the lowest vtime among the eligible. Returns the
 * tenants with room, in SFQ order. Accounting doesn't depend on the policy, so switching policies
 * keeps consistent history.
 */
async function observeTenants(tx: Db, at: SQL): Promise<Candidate[]> {
  const open: string[] = [];
  const eligible: string[] = [];
  for (const tenant of await backlogged(tx, at)) {
    const room =
      tenant.maxRunning === null ? true : await roomUnderCap(tx, tenant.id, tenant.maxRunning, at);
    if (room) open.push(tenant.id);
    if (room ?? tenant.wasEligible) eligible.push(tenant.id);
  }
  await tx
    .update(tenantSched)
    .set({ eligible: false })
    .where(and(tenantSched.eligible, notInArray(tenantSched.tenantId, eligible)));
  if (eligible.length > 0) {
    await tx
      .update(tenantSched)
      .set({
        eligible: true,
        vtime: sql`greatest(${tenantSched.vtime}, (select ${schedFloor.vtime} from ${schedFloor}))`,
      })
      .where(and(eq(tenantSched.eligible, false), inArray(tenantSched.tenantId, eligible)));
    await tx
      .update(schedFloor)
      .set({
        vtime: sql`greatest(${schedFloor.vtime}, (select min(${tenantSched.vtime})
          from ${tenantSched} where ${inArray(tenantSched.tenantId, eligible)}))`,
      })
      .where(eq(schedFloor.id, 1));
  }
  if (open.length === 0) return [];
  const ready = backlogAt(at);
  const head = sql`coalesce(
    min(${runs.queuedAt}) filter (where ${ready} and ${runs.attempt} > 0),
    min(${runs.queuedAt}) filter (where ${ready})
  )`;
  return tx
    .select({ id: tenants.id, weight: tenants.weight })
    .from(tenants)
    .innerJoin(tenantSched, eq(tenantSched.tenantId, tenants.id))
    .innerJoin(runs, eq(runs.tenantId, tenants.id))
    .where(and(inArray(tenants.id, open), inArray(runs.status, ACTIVE)))
    .groupBy(tenants.id, tenantSched.vtime)
    .having(sql`bool_or(${ready})`)
    .orderBy(tenantSched.vtime, head, tenants.id);
}

function lockReady(tx: Db, tenantIds: string[], at: SQL) {
  return tx
    .select()
    .from(runs)
    .where(and(inArray(runs.tenantId, tenantIds), inArray(runs.status, ACTIVE), backlogAt(at)))
    .orderBy(desc(gt(runs.attempt, 0)), runs.queuedAt, runs.id)
    .limit(1)
    .for('update', { skipLocked: true });
}

/**
 * SFQ tries tenants in scheduling order, FIFO takes the oldest run across all of them. A tenant
 * whose ready rows are all locked by another transaction is passed over, not waited on.
 */
async function lockNext(tx: Db, open: Candidate[], policy: Policy, at: SQL) {
  let left = open;
  while (left.length > 0) {
    const ids = policy === 'sfq' ? [left[0]!.id] : left.map((t) => t.id);
    const [run] = await lockReady(tx, ids, at);
    if (run) return { run, tenant: left.find((t) => t.id === run.tenantId)! };
    left = left.filter((t) => !ids.includes(t.id));
  }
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
    // One instant for both sides of the lease boundary, across every statement of the attempt.
    const [{ instant }] = (await tx
      .select({ instant: sql<string>`clock_timestamp()::text` })
      .from(schedFloor)) as [{ instant: string }];
    const at = sql`${instant}::timestamptz`;
    const estimate = await estimateSeconds(tx);
    const open = await observeTenants(tx, at);
    const next = await lockNext(tx, open, policy, at);
    if (!next) return undefined;
    const { run, tenant } = next;
    // Everything that can wait on another tenant's transaction happens before the lease starts.
    if (run.chargeOpen) await settleAttempt(tx, run.id, run.attempt, lastHeartbeat);
    await tx
      .update(tenantSched)
      .set({ vtime: sql`${tenantSched.vtime} + ${estimate / tenant.weight}` })
      .where(eq(tenantSched.tenantId, run.tenantId));
    // The row is locked and was ready at `at`, so the claim can't miss.
    const claimed = (await claimRun(tx, run.id, workerId, leaseMs, {
      estimatedSeconds: estimate,
      weightAtClaim: tenant.weight,
    }))!;
    return { run, ...claimed };
  });
  onTiming?.({
    outcome: result ? 'claimed' : 'empty',
    totalMs: performance.now() - started,
    lockWaitMs,
  });
  return result;
}
