import { and, eq, sql } from 'drizzle-orm';
import { resumeRun } from './runs.ts';
import { approvals, runs } from './schema.ts';
import type { Approval, ApprovalStatus, Db, Run } from './types.ts';

export async function createApproval(
  db: Db,
  input: {
    runId: string;
    attempt: number;
    step?: number;
    callId: string;
    tool: string;
    args: unknown;
  },
): Promise<Approval> {
  const [row] = await db.insert(approvals).values(input).returning();
  return row!;
}

/** The approval for one tool call of a turn, whichever attempt asked for it. */
export async function findApproval(
  db: Db,
  runId: string,
  step: number,
  callId: string,
): Promise<Approval | undefined> {
  const [row] = await db
    .select()
    .from(approvals)
    .where(and(eq(approvals.runId, runId), eq(approvals.step, step), eq(approvals.callId, callId)));
  return row;
}

export async function getApproval(db: Db, id: string): Promise<Approval | undefined> {
  const [row] = await db.select().from(approvals).where(eq(approvals.id, id));
  return row;
}

/** The call a waiting run is parked on. A run has at most one pending approval at a time. */
export async function pendingApproval(db: Db, runId: string): Promise<Approval | undefined> {
  const [row] = await db
    .select()
    .from(approvals)
    .where(and(eq(approvals.runId, runId), eq(approvals.status, 'pending')));
  return row;
}

export async function decideAndResume(
  db: Db,
  approvalId: string,
  status: Exclude<ApprovalStatus, 'pending'>,
  forTurn = false,
): Promise<{ approval: Approval; run: Run | undefined } | undefined> {
  return db.transaction(async (tx) => {
    const [target] = await tx
      .select({ runId: approvals.runId })
      .from(approvals)
      .where(eq(approvals.id, approvalId));
    if (!target) return undefined;

    // Match cancelRun's lock order before competing for the pending decision.
    await tx.select({ id: runs.id }).from(runs).where(eq(runs.id, target.runId)).for('update');
    const [approval] = await tx
      .update(approvals)
      .set({ status, forTurn, decidedAt: sql`clock_timestamp()` })
      .where(and(eq(approvals.id, approvalId), eq(approvals.status, 'pending')))
      .returning();
    if (!approval) return undefined;
    const run = await resumeRun(tx, target.runId);
    return { approval, run };
  });
}
