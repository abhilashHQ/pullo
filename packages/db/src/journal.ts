import { and, asc, eq, sql } from 'drizzle-orm';
import { runJournal, runs } from './schema.ts';
import type { Db, JournalRow } from './types.ts';

/**
 * Appends one step of a turn to its journal, fenced on the attempt: the run row is locked first, so
 * an append can't interleave with a takeover, and a zombie attempt's write is refused. Renews the
 * attempt's lease in the same transaction, and clears the lost-attempt count: a turn that makes
 * progress between crashes isn't a crash loop. Returns false when the attempt no longer holds the run.
 */
export async function appendJournal(
  db: Db,
  runId: string,
  attempt: number,
  row: { seq: number; entry: Record<string, unknown>; diff?: string | null },
): Promise<boolean> {
  return db.transaction(async (tx) => {
    const [held] = await tx
      .select({ id: runs.id })
      .from(runs)
      .where(and(eq(runs.id, runId), eq(runs.attempt, attempt), eq(runs.status, 'running')))
      .for('update');
    if (!held) return false;
    const inserted = await tx
      .insert(runJournal)
      .values({ runId, attempt, seq: row.seq, entry: row.entry, diff: row.diff ?? null })
      .onConflictDoNothing()
      .returning({ id: runJournal.id });
    if (inserted.length === 0) return false;
    await tx
      .update(runs)
      .set({ heartbeatAt: sql`now()`, lostAttempts: 0 })
      .where(eq(runs.id, runId));
    return true;
  });
}

export async function readJournal(db: Db, runId: string): Promise<JournalRow[]> {
  return db
    .select()
    .from(runJournal)
    .where(eq(runJournal.runId, runId))
    .orderBy(asc(runJournal.seq));
}
