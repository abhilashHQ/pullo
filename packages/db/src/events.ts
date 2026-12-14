import { and, asc, eq, gt, inArray } from 'drizzle-orm';
import { runEvents, runs } from './schema.ts';
import type { Db, ListRunEventsOptions, NewRunEvent, RunEvent } from './types.ts';

export async function appendRunEvents(
  db: Db,
  runId: string,
  attempt: number,
  events: NewRunEvent[],
): Promise<void> {
  if (events.length === 0) return;
  await db
    .insert(runEvents)
    .values(events.map((e) => ({ ...e, runId, attempt })))
    .onConflictDoNothing();
}

export async function listRunEvents(
  db: Db,
  runId: string,
  opts: ListRunEventsOptions,
  tenantId: string,
): Promise<RunEvent[]> {
  return db
    .select()
    .from(runEvents)
    .where(
      and(
        eq(runEvents.runId, runId),
        inArray(
          runEvents.runId,
          db.select({ id: runs.id }).from(runs).where(eq(runs.tenantId, tenantId)),
        ),
        eq(runEvents.attempt, opts.attempt),
        opts.afterSeq === undefined ? undefined : gt(runEvents.seq, opts.afterSeq),
      ),
    )
    .orderBy(asc(runEvents.seq))
    .limit(Math.min(opts.limit ?? 500, 1000));
}
