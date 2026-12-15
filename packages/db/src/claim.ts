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

/** Tenants with any queued or running row, among those whose scheduler rows this claim holds. */
async function active(tx: Db, held: Set<string>) {
  const listed = await tx
    .selectDistinct({
      id: tenants.id,
      maxRunning: tenants.maxRunning,
      wasEligible: tenantSched.eligible,
    })
    .from(tenants)
    .innerJoin(tenantSched, eq(tenantSched.tenantId, tenants.id))
    .innerJoin(runs, eq(runs.tenantId, tenants.id))
    .where(inArray(runs.status, ACTIVE));
  return listed.filter((t) => held.has(t.id));
}

const lockNotAvailable = (err: unknown) => {
  for (let e: unknown = err; e; e = (e as { cause?: unknown }).cause) {
    if ((e as { code?: string }).code === '55P03') return true;
  }
  return false;
};

/**
 * A tenant's queued and running rows, read in one statement under row locks: backlog and live
 * leases come from the same read, and once the rows are held nothing can renew, finish or take
 * them over until the claim commits (every lease transition locks the row before it checks the
 * lease). NOWAIT means the claim never waits on a run row: if one is busy the answer is null. The
 * lock is NO KEY UPDATE, not SHARE, so the claim can then settle or claim these rows without
 * waiting to upgrade, while foreign-key checks from event and journal inserts still pass.
 */
async function lockedRows(tx: Db, tenantId: string, at: SQL) {
  try {
    return await tx.transaction((sp) =>
      sp
        .select({
          id: runs.id,
          attempt: runs.attempt,
          chargeOpen: runs.chargeOpen,
          live: sql<boolean>`${occupiedAt(at)}`,
        })
        .from(runs)
        .where(and(eq(runs.tenantId, tenantId), inArray(runs.status, ACTIVE)))
        .for('no key update', { noWait: true }),
    );
  } catch (err) {
    if (lockNotAvailable(err)) return null;
    throw err;
  }
}

/**
 * Decides which tenants are eligible at this claim attempt and records it, before anything is
 * claimed and on every attempt, empty ones included. Eligible means backlog at `at` and room under
 * the cap, both from one locked read. An attempt whose lease ran out has ended, so its charge is
 * settled first and a returning tenant is clamped from its settled vtime. A tenant whose rows
 * can't be read without waiting keeps its previous flag: eligibility only changes on a definite
 * observation. One that enters is clamped up to the floor, and the floor moves up to the lowest
 * vtime among the eligible. Returns the tenants a run may be claimed from, in SFQ order.
 * Accounting doesn't depend on the policy, so switching policies keeps consistent history.
 */
async function observeTenants(tx: Db, at: SQL, held: Set<string>): Promise<Candidate[]> {
  const open: string[] = [];
  const eligible: string[] = [];
  for (const tenant of await active(tx, held)) {
    const rows = await lockedRows(tx, tenant.id, at);
    if (rows === null) {
      if (tenant.wasEligible) eligible.push(tenant.id);
      if (tenant.maxRunning === null) open.push(tenant.id);
      continue;
    }
    for (const ended of rows.filter((r) => !r.live && r.chargeOpen)) {
      await settleAttempt(tx, ended.id, ended.attempt, lastHeartbeat);
    }
    const live = rows.filter((r) => r.live).length;
    const backlog = rows.length > live;
    if (backlog && (tenant.maxRunning === null || live < tenant.maxRunning)) {
      open.push(tenant.id);
      eligible.push(tenant.id);
    }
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
    .for('no key update', { skipLocked: true });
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
    // Every wait happens here, before the claim touches a run row: settlements lock a run and then
    // its tenant's scheduler row, so waiting for scheduler rows while holding run rows would hold
    // up other tenants' heartbeats. After this, run rows are taken with NOWAIT or SKIP LOCKED.
    const held = new Set(
      (await tx.select({ id: tenantSched.tenantId }).from(tenantSched).for('update')).map(
        (t) => t.id,
      ),
    );
    // One instant for both sides of the lease boundary, across every statement of the attempt.
    const [{ instant }] = (await tx
      .select({ instant: sql<string>`clock_timestamp()::text` })
      .from(schedFloor)) as [{ instant: string }];
    const at = sql`${instant}::timestamptz`;
    const estimate = await estimateSeconds(tx);
    const open = await observeTenants(tx, at, held);
    const next = await lockNext(tx, open, policy, at);
    if (!next) return undefined;
    const { run, tenant } = next;
    if (run.chargeOpen) await settleAttempt(tx, run.id, run.attempt, lastHeartbeat);
    await tx
      .update(tenantSched)
      .set({ vtime: sql`${tenantSched.vtime} + ${estimate / tenant.weight}` })
      .where(eq(tenantSched.tenantId, run.tenantId));
    const claimed = await claimRun(tx, run.id, workerId, leaseMs, {
      charge: { estimatedSeconds: estimate, weightAtClaim: tenant.weight },
      readyAt: at,
    });
    // The row is locked and was ready at `at`; anything else is a broken invariant, and the
    // settlement and charge above must not commit without the claim.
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
