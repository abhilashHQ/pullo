import type { RunStatus } from '@/lib/types';

export const STATUS: Record<RunStatus | 'none', { dot: string; label: string }> = {
  queued: { dot: 'bg-off', label: 'Queued' },
  running: { dot: 'bg-info animate-pulse', label: 'Working' },
  waiting: { dot: 'bg-warn animate-pulse', label: 'Waiting for you' },
  succeeded: { dot: 'bg-ok', label: 'Done' },
  failed: { dot: 'bg-warn', label: 'Needs you' },
  error: { dot: 'bg-bad', label: 'Errored' },
  cancelled: { dot: 'bg-off', label: 'Cancelled' },
  none: { dot: 'bg-off', label: 'Idle' },
};

export function StatusDot({
  status,
  className = '',
}: {
  status: RunStatus | null;
  className?: string;
}) {
  const s = STATUS[status ?? 'none'];
  return (
    <i
      role="img"
      aria-label={s.label}
      title={s.label}
      className={`block size-1.5 shrink-0 rounded-full ${s.dot} ${className}`}
    />
  );
}
