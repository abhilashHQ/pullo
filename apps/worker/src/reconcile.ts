import {
  decideApproval,
  DEFAULT_LEASE_MS,
  expiredWaits,
  listRuns,
  resumeRun,
  staleRuns,
  type Db,
  type Run,
} from '@pullo/db';
import { runJobId } from '@pullo/queue';
import { meters } from '@pullo/telemetry';
import { APPROVAL_TIMEOUT_MS } from './approvals.ts';

type Job = { getState(): Promise<string>; remove(): Promise<void> };
export type JobLookup = { getJob(id: string): Promise<Job | undefined | null> };

export type ReconcileOptions = { leaseMs?: number; approvalTimeoutMs?: number };

export type Reconciled = { requeued: string[]; takenOver: string[]; expired: string[] };

const LIVE_STATES = new Set(['waiting', 'active', 'delayed', 'prioritized', 'waiting-children']);
const PAGE = 200;

/**
 * Postgres decides what should be running; this makes the queue agree. It runs on every worker,
 * on a timer: job ids are per attempt, so two workers sweeping at once enqueue the same job once.
 *
 * - a queued run with no live job gets one (lost Redis, a failed enqueue)
 * - a running run whose lease ran out gets a job to take it over (its worker died)
 * - a waiting run whose approval nobody answered is denied and resumed
 */
export async function reconcileRuns(
  db: Db,
  queue: JobLookup,
  enqueue: (runId: string, attempt: number) => Promise<void>,
  opts: ReconcileOptions = {},
): Promise<Reconciled> {
  const out: Reconciled = { requeued: [], takenOver: [], expired: [] };

  const ensureJob = async (run: Run) => {
    const job = await queue.getJob(runJobId(run.id, run.attempt));
    if (job && LIVE_STATES.has(await job.getState())) return false;
    await job?.remove();
    await enqueue(run.id, run.attempt);
    return true;
  };

  for (const run of await listRuns(db, { status: 'queued', limit: PAGE })) {
    if (await ensureJob(run)) out.requeued.push(run.id);
  }
  for (const run of await staleRuns(db, opts.leaseMs ?? DEFAULT_LEASE_MS, PAGE)) {
    if (await ensureJob(run)) out.takenOver.push(run.id);
  }
  const timeoutMs = opts.approvalTimeoutMs ?? APPROVAL_TIMEOUT_MS;
  for (const { approval } of await expiredWaits(db, timeoutMs, PAGE)) {
    const expired = await decideApproval(db, approval.id, 'expired');
    if (!expired) continue;
    meters().approvalWait.record(
      ((expired.decidedAt ?? new Date()).getTime() - expired.createdAt.getTime()) / 1000,
      { decision: expired.status },
    );
    const run = await resumeRun(db, approval.runId);
    if (!run) continue;
    await enqueue(run.id, run.attempt);
    out.expired.push(run.id);
  }
  return out;
}
