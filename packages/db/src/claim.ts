import {
  and,
  desc,
  eq,
  gt,
  inArray,
  isNotNull,
  isNull,
  lte,
  notInArray,
  or,
  sql,
  type SQL,
} from 'drizzle-orm';
import { claimRun, DEFAULT_LEASE_MS } from './runs.ts';
import { estimateSeconds, lastHeartbeat, settleAttempt } from './scheduling.ts';
import { runs, schedFloor, tenants, tenantSched } from './schema.ts';
import type { Db, Run } from './types.ts';

export { notifyRunsReady, RUNS_CHANNEL } from './scheduling.ts';

type Policy = 'fifo' | 'sfq';

const ACTIVE = ['queued', 'running'] as const;

/**
 * Locks the scheduler rows of every tenant whose row is free. A settlement holds its tenant's row
 * until it commits, and the claim holds the global lock, so waiting here would stop every claim
 * in the fleet behind one stalled settlement. A busy tenant is left out of this attempt instead,
 * its eligibility and vtime untouched, until that settlement commits (and notifies).
 */
async function lockSchedulers(tx: Db) {
  const rows = await tx
    .select({ id: tenantSched.tenantId })
    .from(tenantSched)
    .for('update', { skipLocked: true });
  return rows.map((r) => r.id);
}

/**
 * Fences every attempt whose lease ran out by T, for the tenants this attempt covers: settles its
 * open charge and releases its lease. A released lease is null, which no renewal can pass however
 * the clock moves, so the attempt is over even if the database clock steps back. Rows are taken
 * with SKIP LOCKED: a locked one has a renewal or a settlement in flight, so it's left alone and
 * counted as occupied below. Settling here, before eligibility is recorded, is what lets a
 * returning tenant be clamped from its settled vtime.
 */
async function fenceExpired(tx: Db, tenantIds: string[], at: SQL) {
  const expired = await tx
    .select({ id: runs.id, attempt: runs.attempt, chargeOpen: runs.chargeOpen })
    .from(runs)
    .where(
      and(
        inArray(runs.tenantId, tenantIds),
        eq(runs.status, 'running'),
        lte(runs.leaseExpiresAt, at),
      ),
    )
    .for('no key update', { skipLocked: true });
  for (const run of expired) {
    if (run.chargeOpen) await settleAttempt(tx, run.id, run.attempt, lastHeartbeat);
  }
  if (expired.length > 0) {
    await tx
      .update(runs)
      .set({ leaseExpiresAt: null })
      .where(
        inArray(
          runs.id,
          expired.map((r) => r.id),
        ),
      );
  }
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
function readTenants(tx: Db, tenantIds: string[]) {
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
    .innerJoin(tenantSched, eq(tenantSched.tenantId, tenants.id))
    .innerJoin(runs, eq(runs.tenantId, tenants.id))
    .where(and(inArray(tenants.id, tenantIds), inArray(runs.status, ACTIVE)))
    .groupBy(tenants.id);
}

/**
 * Records which tenants are eligible at this attempt: ready work and room under the cap. Empty
 * attempts record too. A tenant that enters is clamped up to the floor, one that leaves has its
 * flag cleared, and the floor moves up to the lowest vtime among the eligible. Only scheduler rows
 * this claim holds are written. Returns the eligible tenants in SFQ order. Accounting doesn't
 * depend on the policy, so switching policies keeps consistent history.
 */
async function recordEligible(tx: Db, held: string[], at: SQL) {
  await fenceExpired(tx, held, at);
  const observed = held.length > 0 ? await readTenants(tx, held) : [];
  const open = observed.filter(
    (t) => t.ready > 0 && (t.maxRunning === null || t.occupied < t.maxRunning),
  );
  const eligible = open.map((t) => t.id);
  await tx
    .update(tenantSched)
    .set({ eligible: false })
    .where(
      and(
        tenantSched.eligible,
        inArray(tenantSched.tenantId, held),
        notInArray(tenantSched.tenantId, eligible),
      ),
    );
  if (eligible.length === 0) return [];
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
  const vtimes = new Map(
    (
      await tx
        .select({ id: tenantSched.tenantId, vtime: tenantSched.vtime })
        .from(tenantSched)
        .where(inArray(tenantSched.tenantId, eligible))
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
    .where(and(inArray(runs.tenantId, tenantIds), ready))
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

/** Milliseconds spent in one claimNext call, and how much of it was waiting for the claim lock. */
export type ClaimTiming = { outcome: 'claimed' | 'empty'; totalMs: number; lockWaitMs: number };

/**
 * Claims the next run. Once it holds the global lock it never waits on anything: every row lock it
 * takes is SKIP LOCKED, and it writes only rows it holds, the expired attempts it fences and the
 * run it takes. Live leases are counted, never locked, so a claim can't hold up a heartbeat.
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
    const held = await lockSchedulers(tx);
    // One instant for both sides of the lease boundary, across every statement of the attempt.
    const [{ instant }] = (await tx
      .select({ instant: sql<string>`clock_timestamp()::text` })
      .from(schedFloor)) as [{ instant: string }];
    const at = sql`${instant}::timestamptz`;
    const estimate = await estimateSeconds(tx);
    const open = await recordEligible(tx, held, at);
    const next = await lockNext(tx, open, policy);
    if (!next) return undefined;
    const { run, tenant } = next;
    await tx
      .update(tenantSched)
      .set({ vtime: sql`${tenantSched.vtime} + ${estimate / tenant.weight}` })
      .where(eq(tenantSched.tenantId, run.tenantId));
    const claimed = await claimRun(tx, run.id, workerId, leaseMs, {
      charge: { estimatedSeconds: estimate, weightAtClaim: tenant.weight },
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
