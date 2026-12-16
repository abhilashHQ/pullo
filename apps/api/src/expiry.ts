import { decideAndResumeGlobal, expiredWaits, type Approval, type Db } from '@vouch/db';
import { meters } from '@vouch/telemetry';

export function recordApprovalWait(approval: Approval) {
  meters().approvalWait.record(
    ((approval.decidedAt ?? new Date()).getTime() - approval.createdAt.getTime()) / 1000,
    { decision: approval.status },
  );
}

export async function expireApprovals(db: Db, timeoutMs: number) {
  for (const { approval } of await expiredWaits(db, timeoutMs)) {
    const result = await decideAndResumeGlobal(db, approval.id, 'expired');
    if (result) recordApprovalWait(result.approval);
  }
}

export function startApprovalExpiry(db: Db, timeoutMs: number, intervalMs: number) {
  let pending: Promise<void> | undefined;
  const sweep = () => {
    pending ??= expireApprovals(db, timeoutMs)
      .catch((error: unknown) => console.error('Approval expiry failed', error))
      .finally(() => {
        pending = undefined;
      });
  };
  const timer = setInterval(sweep, intervalMs);
  sweep();
  return async () => {
    clearInterval(timer);
    await pending;
  };
}
