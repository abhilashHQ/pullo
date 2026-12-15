import { heartbeat, type Db } from '@pullo/db';

export const DEFAULT_WATCH_INTERVAL_MS = 2000;

export function watchRun(
  db: Db,
  runId: string,
  attempt: number,
  intervalMs: number,
  onLost: () => void,
  leaseMs?: number,
): () => void {
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;

  const tick = async () => {
    try {
      // renewing the lease doubles as the check: it fails once the run is cancelled or taken over
      if (!(await heartbeat(db, runId, attempt, leaseMs))) {
        onLost();
        return;
      }
    } catch {
      // a transient db error is not a reason to abandon the run
    }
    if (!stopped) timer = setTimeout(() => void tick(), intervalMs);
  };

  timer = setTimeout(() => void tick(), intervalMs);
  return () => {
    stopped = true;
    clearTimeout(timer);
  };
}
