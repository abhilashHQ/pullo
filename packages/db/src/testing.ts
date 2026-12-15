import { PGlite } from '@electric-sql/pglite';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/pglite';
import { migrate } from 'drizzle-orm/pglite/migrator';
import { applySettlements as applyRecorded } from './claim.ts';
import { MIGRATIONS_DIR } from './migrate.ts';
import { schema } from './schema.ts';

export async function testDb() {
  const db = drizzle(new PGlite(), { schema });
  await migrate(db, { migrationsFolder: MIGRATIONS_DIR });
  return db;
}

/**
 * Claims one named run with no quota check, charge or settlement. Only a fixture for faking another
 * worker's attempt: everything outside tests claims through claimNext.
 */
export { claimRun } from './runs.ts';

/** Applies recorded settlements to tenant_sched, the bookkeeping every claim does first. */
export const applySettlements = (db: TestDb) => db.transaction((tx) => applyRecorded(tx));

/** For tests that age rows or poke state the query helpers don't expose. */
export { sql };

export type TestDb = Awaited<ReturnType<typeof testDb>>;

/** Makes a running attempt look dead, the way a worker that stopped heartbeating leaves it. */
export const expireLease = (db: TestDb, runId: string) =>
  db.execute(
    sql`update runs set heartbeat_at = now() - interval '1 hour', lease_expires_at = now() - interval '1 hour' where id = ${runId}`,
  );

export const reset = (db: TestDb) => db.execute(sql`truncate table sessions, runs cascade`);
