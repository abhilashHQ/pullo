import { and, eq, sql } from 'drizzle-orm';
import { approvalBelongsToTenant, resumeRun } from './runs.ts';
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

export async function getApproval(
  db: Db,
  id: string,
  tenantId: string,
): Promise<Approval | undefined> {
  const [row] = await db
    .select()
    .from(approvals)
    .where(and(eq(approvals.id, id), approvalBelongsToTenant(db, tenantId)));
  return row;
}

/** The call a waiting run is parked on. A run has at most one pending approval at a time. */
export async function pendingApproval(
  db: Db,
  runId: string,
  tenantId: string,
): Promise<Approval | undefined> {
  const [row] = await db
    .select()
    .from(approvals)
    .where(
      and(
        eq(approvals.runId, runId),
        approvalBelongsToTenant(db, tenantId),
        eq(approvals.status, 'pending'),
      ),
    );
  return row;
}

export function decideAndResumeGlobal(
  db: Db,
  approvalId: string,
  status: Exclude<ApprovalStatus, 'pending'>,
  forTurn = false,
) {
  return settle(db, approvalId, status, forTurn, null);
}

export function decideAndResume(
  db: Db,
  approvalId: string,
  status: Exclude<ApprovalStatus, 'pending'>,
  forTurn = false,
  tenantId: string,
) {
  return settle(db, approvalId, status, forTurn, tenantId);
}

async function settle(
  db: Db,
  approvalId: string,
  status: Exclude<ApprovalStatus, 'pending'>,
  forTurn: boolean,
  tenantId: string | null,
): Promise<{ approval: Approval; run: Run | undefined } | undefined> {
  return db.transaction(async (tx) => {
    const [target] = await tx
      .select({ runId: approvals.runId })
      .from(approvals)
      .where(
        and(
          eq(approvals.id, approvalId),
          tenantId === null ? undefined : approvalBelongsToTenant(tx, tenantId),
        ),
      );
    if (!target) return undefined;

    // Match cancelRun's lock order before competing for the pending decision.
    const [locked] = await tx
      .select({ tenantId: runs.tenantId })
      .from(runs)
      .where(
        and(eq(runs.id, target.runId), tenantId === null ? undefined : eq(runs.tenantId, tenantId)),
      )
      .for('update');
    if (!locked) return undefined;
    const [approval] = await tx
      .update(approvals)
      .set({ status, forTurn, decidedAt: sql`clock_timestamp()` })
      .where(
        and(
          eq(approvals.id, approvalId),
          eq(approvals.runId, target.runId),
          approvalBelongsToTenant(tx, locked.tenantId),
          eq(approvals.status, 'pending'),
        ),
      )
      .returning();
    if (!approval) return undefined;
    const run = await resumeRun(tx, target.runId, locked.tenantId);
    return { approval, run };
  });
}
