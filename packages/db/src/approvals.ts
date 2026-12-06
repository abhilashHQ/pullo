import { and, eq } from 'drizzle-orm';
import { approvals } from './schema.ts';
import type { Approval, ApprovalStatus, Db } from './types.ts';

export async function createApproval(
  db: Db,
  input: { runId: string; attempt: number; callId: string; tool: string; args: unknown },
): Promise<Approval> {
  const [row] = await db.insert(approvals).values(input).returning();
  return row!;
}

export async function getApproval(db: Db, id: string): Promise<Approval | undefined> {
  const [row] = await db.select().from(approvals).where(eq(approvals.id, id));
  return row;
}

export async function pendingApproval(
  db: Db,
  runId: string,
  attempt: number,
): Promise<Approval | undefined> {
  const [row] = await db
    .select()
    .from(approvals)
    .where(
      and(
        eq(approvals.runId, runId),
        eq(approvals.attempt, attempt),
        eq(approvals.status, 'pending'),
      ),
    );
  return row;
}

/** Settles a pending approval. Returns the row, or undefined if it was already settled. */
export async function decideApproval(
  db: Db,
  id: string,
  status: Exclude<ApprovalStatus, 'pending'>,
  forTurn = false,
): Promise<Approval | undefined> {
  const [row] = await db
    .update(approvals)
    .set({ status, forTurn, decidedAt: new Date() })
    .where(and(eq(approvals.id, id), eq(approvals.status, 'pending')))
    .returning();
  return row;
}
