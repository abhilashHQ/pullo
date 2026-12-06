import { setTimeout as sleep } from 'node:timers/promises';
import type { ApprovalDecision, ApprovalRequest } from '@pullo/agent';
import { createApproval, decideApproval, getApproval, type Db } from '@pullo/db';
import type { LiveApproval } from '@pullo/queue';

export const APPROVAL_TIMEOUT_MS = 10 * 60_000;
const POLL_MS = 1000;

export type ApproverOptions = {
  db: Db;
  runId: string;
  attempt: number;
  signal: AbortSignal;
  live: (approval: LiveApproval) => void;
  timeoutMs?: number;
  pollMs?: number;
};

/**
 * Waits in place for the user to approve a call. The job keeps its worker slot and sandbox while it
 * waits; past the timeout the call is denied so a forgotten approval can't hold them forever.
 */
export function approver(o: ApproverOptions) {
  const timeoutMs = o.timeoutMs ?? APPROVAL_TIMEOUT_MS;
  return async (call: ApprovalRequest): Promise<ApprovalDecision> => {
    const row = await createApproval(o.db, {
      runId: o.runId,
      attempt: o.attempt,
      callId: call.id,
      tool: call.name,
      args: call.args,
    });
    const show = (status: LiveApproval['status']) =>
      o.live({ id: row.id, tool: row.tool, args: call.args, status });
    show('pending');
    const deadline = Date.now() + timeoutMs;

    while (!o.signal.aborted) {
      await sleep(o.pollMs ?? POLL_MS, undefined, { signal: o.signal }).catch(() => {});
      const now = await getApproval(o.db, row.id);
      if (now && now.status !== 'pending') {
        show(now.status);
        return { allow: now.status === 'allowed', forTurn: now.forTurn };
      }
      if (Date.now() >= deadline && (await decideApproval(o.db, row.id, 'expired'))) {
        show('expired');
        return {
          allow: false,
          reason: `nobody answered within ${Math.round(timeoutMs / 60_000)} minutes`,
        };
      }
    }
    await decideApproval(o.db, row.id, 'denied').catch(() => {});
    return { allow: false, reason: 'the turn was stopped' };
  };
}
