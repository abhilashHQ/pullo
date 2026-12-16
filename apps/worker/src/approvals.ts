import type { ApprovalAnswer, ApprovalRequest } from '@vouch/agent';
import { findApproval, suspendRun, type Db } from '@vouch/db';
import type { LiveApproval } from '@vouch/queue';

export const APPROVAL_TIMEOUT_MS = 10 * 60_000;

export type ApproverOptions = {
  db: Db;
  runId: string;
  attempt: number;
  live: (approval: LiveApproval) => void;
  /** Runs before the run is parked: everything fenced on the attempt has to be written by then. */
  beforeSuspend: () => Promise<void>;
  timeoutMs?: number;
};

/**
 * Answers a call from its recorded decision, or parks the run on it. Parking ends the attempt: the
 * worker slot is freed, the run waits in Postgres, and the decision puts it back in the queue,
 * where any worker resumes it from its journal and gets here again with the answer recorded.
 */
export function approver(o: ApproverOptions) {
  const timeoutMs = o.timeoutMs ?? APPROVAL_TIMEOUT_MS;
  return async (call: ApprovalRequest): Promise<ApprovalAnswer> => {
    const show = (id: string, status: LiveApproval['status']) =>
      o.live({ id, tool: call.name, args: call.args, status });

    const known = await findApproval(o.db, o.runId, call.step, call.id);
    if (known && known.status !== 'pending') {
      show(known.id, known.status);
      return known.status === 'expired'
        ? {
            allow: false,
            reason: `nobody answered within ${Math.round(timeoutMs / 60_000)} minutes`,
          }
        : { allow: known.status === 'allowed', forTurn: known.forTurn };
    }

    await o.beforeSuspend();
    const row = await suspendRun(o.db, o.runId, o.attempt, {
      step: call.step,
      callId: call.id,
      tool: call.name,
      args: call.args,
    });
    if (!row) return { allow: false, reason: 'the turn was stopped' };
    show(row.id, 'pending');
    return 'suspend';
  };
}
