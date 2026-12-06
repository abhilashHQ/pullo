'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import type { RunStatus } from '@/lib/types';
import { StatusChick } from './status-chick';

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
          {repo && (
            <>
              <span className="min-w-0 truncate font-mono">{repo}</span>
              <span className="shrink-0">·</span>
            </>
          )}
          <span className="shrink-0">{when}</span>
        </span>
      </span>
    </Link>
  );
}
