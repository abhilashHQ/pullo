'use client';

import { FileDiff, GitBranch, X } from 'lucide-react';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import type { RunStatus } from '@/lib/types';
import { tool } from '@/lib/ui';
import { MascotHead, poseFor } from './mascot';
import { STATUS } from './status';

export function ChatShell({
  title,
  repo,
  branch,
  status,
  stats,
  changes,
  publish,
  children,
}: {
  title: string;
  repo: string | null;
  branch: string | null;
  status: RunStatus | null;
  stats: { files: number; additions: number; deletions: number };
  changes?: ReactNode;
  publish?: ReactNode;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const scroller = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const pinned = useRef(true);

  useEffect(() => {
    const el = scroller.current;
    if (!el || !content.current) return;
    const observer = new ResizeObserver(() => {
      if (pinned.current) el.scrollTop = el.scrollHeight;
    });
    observer.observe(content.current);
    return () => observer.disconnect();
  }, []);

  return (
    <div className="flex min-h-0 min-w-0 flex-1">
      <div className="flex min-w-0 flex-1 flex-col">
        <header className="flex h-12 shrink-0 items-center gap-2.5 px-3 sm:px-4">
          <MascotHead pose={poseFor(status)} size={28} title={STATUS[status ?? 'none'].label} />
          <div className="flex min-w-0 flex-1 items-baseline gap-2 overflow-hidden">
            <h1 className="min-w-0 truncate text-sm font-medium">{title}</h1>
            <span className="hidden min-w-0 shrink items-center gap-1.5 overflow-hidden text-xs whitespace-nowrap text-muted sm:flex">
              <span className="shrink-0">{STATUS[status ?? 'none'].label.toLowerCase()}</span>
              <span className="shrink-0 text-faint">·</span>
              <span className="truncate font-mono text-[11.5px]">{repo ?? 'no repo'}</span>
              {repo && branch && (
                <span className="hidden shrink-0 items-center gap-1 font-mono text-[11.5px] text-faint xl:flex">
                  <GitBranch className="size-3" />
                  {branch}
                </span>
              )}
            </span>
          </div>
          {publish}
          {changes && (
            <button
              type="button"
              onClick={() => setOpen((o) => !o)}
              aria-label="Changes"
              aria-expanded={open}
              className={`flex h-8 shrink-0 items-center gap-1.5 rounded-lg border border-line px-2.5 text-[13px] font-medium transition-colors hover:bg-hover ${open ? 'bg-active' : 'bg-bg'}`}
            >
              <FileDiff className="size-4 text-muted" />
              <span className="hidden sm:inline">Changes</span>
              {stats.files > 0 && (
                <span className="font-mono text-xs">
                  <span className="text-ok">+{stats.additions}</span>{' '}
                  <span className="text-bad">−{stats.deletions}</span>
                </span>
              )}
            </button>
          )}
        </header>
        <div
          ref={scroller}
          onScroll={(e) => {
            const el = e.currentTarget;
            pinned.current = el.scrollHeight - el.scrollTop - el.clientHeight < 160;
          }}
          className="min-h-0 min-w-0 flex-1 overflow-y-auto"
        >
          <div ref={content} className="flex min-h-full flex-col">
            {children}
          </div>
        </div>
      </div>
      {open && changes && (
        <aside
          aria-label="Changes"
          className="fixed inset-0 z-40 flex flex-col bg-chrome p-1.5 md:static md:inset-auto md:z-auto md:my-2 md:mr-2 md:w-[min(36rem,50vw)] md:shrink-0 md:rounded-2xl"
        >
          <div className="flex h-11 shrink-0 items-center gap-3 px-2.5">
            <h2 className="text-sm font-medium">Changes</h2>
            <p className="min-w-0 flex-1 truncate text-xs text-muted">
              {stats.files === 0
                ? 'nothing changed yet'
                : `${stats.files} file${stats.files === 1 ? '' : 's'} changed in this chat`}
            </p>
            <button
              type="button"
              onClick={() => setOpen(false)}
              className={tool}
              aria-label="Close changes"
            >
              <X className="size-4" />
            </button>
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto rounded-xl bg-bg p-3">{changes}</div>
        </aside>
      )}
    </div>
  );
}
