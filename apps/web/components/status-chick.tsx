import type { SmallSprite } from '@/lib/pixel/sprites';
import type { RunStatus } from '@/lib/types';
import { Sprite } from './pixel/pixel';

export const STATUS: Record<
  RunStatus | 'none',
  { sprite: SmallSprite; dot: string; label: string }
> = {
  queued: { sprite: 'egg', dot: 'bg-off', label: 'Queued' },
  running: { sprite: 'work', dot: 'bg-yolk animate-pulse', label: 'Working' },
  waiting: { sprite: 'wait', dot: 'bg-warn animate-pulse', label: 'Waiting for you' },
  succeeded: { sprite: 'done', dot: 'bg-ok', label: 'Done' },
  failed: { sprite: 'wait', dot: 'bg-warn', label: 'Needs you' },
  error: { sprite: 'wait', dot: 'bg-bad', label: 'Errored' },
  cancelled: { sprite: 'sleep', dot: 'bg-off', label: 'Cancelled' },
  none: { sprite: 'sleep', dot: 'bg-off', label: 'Idle' },
};

export function StatusChick({
  status,
  active = false,
  edge,
}: {
  status: RunStatus | null;
  active?: boolean;
  edge?: string;
}) {
  const s = STATUS[status ?? 'none'];
  return (
    <span
      className="relative grid size-8 shrink-0 place-items-center rounded-[10px] bg-surface-3"
      title={s.label}
    >
      <Sprite name={s.sprite} size={22} />
      <i
        aria-label={s.label}
        className={`absolute -top-0.5 -right-0.5 size-2.5 rounded-full border-2 ${s.dot} ${
          edge ?? (active ? 'border-surface-3' : 'border-surface')
        }`}
      />
    </span>
  );
}
