'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import type { SmallSprite } from '@/lib/pixel/sprites';
import type { RunStatus } from '@/lib/types';
import { Sprite } from './pixel/pixel';

const STATUS: Record<RunStatus | 'none', { sprite: SmallSprite; dot: string; label: string }> = {
  queued: { sprite: 'egg', dot: 'bg-off', label: 'Queued' },
  running: { sprite: 'work', dot: 'bg-yolk animate-pulse', label: 'Working' },
  succeeded: { sprite: 'done', dot: 'bg-ok', label: 'Done' },
  failed: { sprite: 'wait', dot: 'bg-warn', label: 'Needs you' },
  error: { sprite: 'wait', dot: 'bg-bad', label: 'Errored' },
  cancelled: { sprite: 'sleep', dot: 'bg-off', label: 'Cancelled' },
  none: { sprite: 'sleep', dot: 'bg-off', label: 'Idle' },
};

function StatusChick({ status, active }: { status: RunStatus | null; active: boolean }) {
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
          active ? 'border-surface-3' : 'border-surface'
        }`}
      />
    </span>
  );
}

export function SidebarLink({
  href,
  title,
  repo,
  when,
  status,
}: {
  href: string;
  title: string;
  repo: string;
  when: string;
  status: RunStatus | null;
}) {
  const active = usePathname() === href;
  return (
    <Link
      href={href}
      title={title}
      aria-current={active ? 'page' : undefined}
      className={`group relative flex min-w-0 items-center gap-2.5 rounded-[14px] px-2 py-2 transition ${
        active ? 'bg-surface-2' : 'hover:bg-surface-2/60'
      }`}
    >
      <StatusChick status={status} active={active} />
      <span className="grid min-w-0 flex-1 gap-0.5">
        <span className="flex min-w-0 items-center gap-2">
          <span
            className={`min-w-0 flex-1 truncate text-[13px] leading-5 ${active ? 'font-medium text-fg' : 'text-fg/85 group-hover:text-fg'}`}
          >
            {title}
          </span>
        </span>
        <span className="flex min-w-0 items-center gap-1.5 text-[11px] text-faint">
          <span className="min-w-0 truncate font-mono">{repo}</span>
          <span className="shrink-0">·</span>
          <span className="shrink-0">{when}</span>
        </span>
      </span>
    </Link>
  );
}
