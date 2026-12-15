import { claimNext } from '@pullo/db';
import { executeClaimed } from '../src/execute.ts';
import type { RunOutcome, WorkerDeps } from '../src/types.ts';

/** Claims through the scheduler, the worker's only way to claim, and runs the turn it expects. */
export async function runNext(deps: WorkerDeps, runId: string): Promise<RunOutcome> {
  const claimed = await claimNext(
    deps.db,
    deps.workerId,
    deps.leaseMs ? { leaseMs: deps.leaseMs } : {},
  );
  if (claimed?.run.id !== runId) {
    throw new Error(`expected to claim ${runId}, got ${claimed?.run.id ?? 'nothing'}`);
  }
  return executeClaimed(deps, claimed);
}
