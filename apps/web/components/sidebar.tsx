import { LogOut, Settings, UserRound } from 'lucide-react';
import Link from 'next/link';
import { Suspense } from 'react';
import { logoutAction } from '@/app/login/actions';
import { listSessions } from '@/lib/api';
import { ago, dayGroup, repoName, type DayGroup } from '@/lib/format';
import type { SessionSummary } from '@/lib/types';
import { tool } from '@/lib/ui';
import { SidebarFrame } from './sidebar-frame';
import { SidebarLink } from './sidebar-link';
import { ThemeToggle } from './theme-toggle';

const GROUPS: DayGroup[] = ['Today', 'Yesterday', 'Previous 7 days', 'Older'];

async function SessionList() {
  const res = await listSessions();
  if (!res.ok) {
    return (
      <p className="mx-1 rounded-lg border border-bad/20 bg-bad-soft px-2.5 py-2 text-xs text-bad">
        Can&apos;t reach the API
      </p>
    );
  }
  if (res.data.sessions.length === 0) {
    return <p className="px-2.5 py-2 text-xs text-faint">No chats yet.</p>;
  }
  const now = new Date();
  const grouped = new Map<DayGroup, SessionSummary[]>();
  for (const s of res.data.sessions) {
    const g = dayGroup(s.updatedAt, now);
    grouped.set(g, [...(grouped.get(g) ?? []), s]);
  }
  return (
    <div className="grid min-w-0 grid-cols-1 gap-2">
      {GROUPS.filter((g) => grouped.has(g)).map((g) => (
        <section key={g} className="grid min-w-0 grid-cols-1 gap-px">
          <h2 className="flex h-6 items-center px-2.5 text-[11px] font-medium text-faint">{g}</h2>
          {grouped.get(g)!.map((s) => (
            <SidebarLink
              key={s.id}
              href={`/sessions/${s.id}`}
              title={s.title}
              repo={s.repoUrl ? (repoName(s.repoUrl).split('/').at(-1) ?? '') : ''}
              when={ago(s.updatedAt)}
              status={s.lastStatus}
            />
          ))}
        </section>
      ))}
    </div>
  );
}

function ListSkeleton() {
  return (
    <div className="grid gap-1.5 px-1 pt-6">
      {[0, 1, 2, 3].map((i) => (
        <div key={i} className="skeleton h-7 rounded-lg" />
      ))}
    </div>
  );
}

function Account() {
  return (
    <div className="absolute inset-x-0 bottom-0 z-20 bg-chrome p-2.5 pt-1.5">
      <div
        aria-hidden
        className="pointer-events-none absolute inset-x-0 bottom-full h-10 bg-gradient-to-t from-chrome to-transparent"
      />
      <form action={logoutAction} className="flex items-center gap-1 rounded-xl px-1.5 py-1">
        <span className="grid size-[30px] shrink-0 place-items-center rounded-full bg-surface-3 text-muted">
          <UserRound className="size-4" />
        </span>
        <span className="min-w-0 flex-1 truncate pl-1.5 text-[13.5px] font-semibold">Owner</span>
        <ThemeToggle />
        <Link href="/settings" title="Settings" aria-label="Settings" className={tool}>
          <Settings className="size-4" />
        </Link>
        <button title="Sign out" aria-label="Sign out" className={tool}>
          <LogOut className="size-4" />
        </button>
      </form>
    </div>
  );
}

export function Sidebar() {
  return (
    <SidebarFrame
      list={
        <Suspense fallback={<ListSkeleton />}>
          <SessionList />
        </Suspense>
      }
      account={<Account />}
    />
  );
}
