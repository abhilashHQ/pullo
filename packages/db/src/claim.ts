import { and, desc, eq, gt, isNull, lte, or, sql } from 'drizzle-orm';
import { claimRun, DEFAULT_LEASE_MS } from './runs.ts';
import { runs } from './schema.ts';
import type { Db, Run } from './types.ts';

export const RUNS_CHANNEL = 'pullo_runs';

export async function notifyRunsReady(tx: Db): Promise<void> {
  await tx.execute(sql`select pg_notify(${RUNS_CHANNEL}, '')`);
}

function selectNext(tx: Db, policy: 'fifo') {
  switch (policy) {
    case 'fifo':
      return tx
        .select()
        .from(runs)
        .where(
          or(
            eq(runs.status, 'queued'),
            and(
              eq(runs.status, 'running'),
              or(isNull(runs.leaseExpiresAt), lte(runs.leaseExpiresAt, sql`clock_timestamp()`)),
            ),
          ),
        )
        .orderBy(desc(gt(runs.attempt, 0)), runs.queuedAt, runs.id)
        .limit(1)
        .for('update', { skipLocked: true });
  }
}

export async function claimNext(
  db: Db,
  workerId: string,
  { leaseMs = DEFAULT_LEASE_MS, policy = 'fifo' }: { leaseMs?: number; policy?: 'fifo' } = {},
): Promise<{ run: Run; attempt: number; lostAttempts: number } | undefined> {
  return db.transaction(async (tx) => {
    // A separate statement gives the selection a fresh snapshot after waiting for the lock.
    await tx.execute(sql`select pg_advisory_xact_lock(482191052137::bigint)`);
    for (let tries = 0; tries < 3; tries++) {
      const [run] = await selectNext(tx, policy);
      if (!run) return undefined;
      const claimed = await claimRun(tx, run.id, workerId, leaseMs);
      if (claimed) return { run, ...claimed };
    }
    return undefined;
  });
}
