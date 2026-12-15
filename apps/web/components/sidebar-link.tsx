'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import type { RunStatus } from '@/lib/types';
import { StatusDot } from './status';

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
      title={repo ? `${title} · ${repo}` : title}
      aria-current={active ? 'page' : undefined}
      className={`group flex h-8 min-w-0 items-center gap-2.5 rounded-lg px-2.5 text-[13px] transition-colors ${
        active ? 'bg-active font-medium text-fg' : 'text-fg/75 hover:bg-hover hover:text-fg'
      }`}
    >
      <StatusDot status={status} />
      <span className="min-w-0 flex-1 truncate">{title}</span>
      <span className="hidden shrink-0 text-[11px] font-normal text-faint tabular-nums group-hover:block">
        {when}
      </span>
    </Link>
  );
}
