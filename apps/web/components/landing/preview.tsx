import {
  ArrowUp,
  ChevronRight,
  FileDiff,
  FilePen,
  FileText,
  FlaskConical,
  GitPullRequest,
  Search,
  SquarePen,
  Wrench,
} from 'lucide-react';
import type { RunStatus } from '@/lib/types';
import { MascotHead } from '../mascot';
import { StatusDot } from '../status';

const CHATS: { title: string; status: RunStatus }[] = [
  { title: 'fix lru eviction on get()', status: 'succeeded' },
  { title: 'add capitalize util', status: 'running' },
  { title: 'bump express to 5', status: 'waiting' },
  { title: 'why is the cache slow?', status: 'succeeded' },
  { title: 'flaky auth test', status: 'failed' },
];

const STEPS = [
  { Icon: Search, verb: 'Searched for', target: '"evict" in src/**' },
  { Icon: FileText, verb: 'Read', target: 'src/lru.ts' },
  { Icon: FilePen, verb: 'Edited', target: 'src/lru.ts', add: 6, del: 2 },
  { Icon: FlaskConical, verb: 'Ran the tests', target: '' },
];

/** A static picture of the app: sample data, no fetching. */
export function Preview() {
  return (
    <div
      aria-hidden
      className="flex h-[520px] overflow-hidden rounded-2xl bg-chrome text-left shadow-card ring-1 ring-line"
    >
      <div className="hidden w-56 shrink-0 flex-col md:flex">
        <div className="flex h-12 items-center gap-2 px-3.5">
          <MascotHead pose="idle" size={24} className="rounded-[7px]" />
          <span className="text-sm font-semibold tracking-tight">vouch</span>
        </div>
        <div className="px-2">
          <div className="flex h-8 items-center gap-2.5 rounded-lg px-2.5 text-[13px] text-fg/75">
            <SquarePen className="size-4" /> New chat
          </div>
        </div>
        <div className="mt-3 grid gap-px px-2">
          <p className="flex h-6 items-center px-2.5 text-[11px] font-medium text-faint">Today</p>
          {CHATS.map((c, i) => (
            <div
              key={c.title}
              className={`flex h-8 items-center gap-2.5 rounded-lg px-2.5 text-[13px] ${i === 0 ? 'bg-active font-medium' : 'text-fg/75'}`}
            >
              <StatusDot status={c.status} />
              <span className="truncate">{c.title}</span>
            </div>
          ))}
        </div>
      </div>
      <div className="flex min-w-0 flex-1 flex-col bg-bg md:rounded-tl-xl">
        <div className="flex h-12 shrink-0 items-center gap-2.5 px-4">
          <MascotHead pose="done" size={26} />
          <span className="truncate text-sm font-medium">fix lru eviction on get()</span>
          <span className="hidden truncate font-mono text-[11.5px] text-muted sm:inline">
            acme/cache
          </span>
          <span className="flex-1" />
          <span className="hidden h-8 items-center gap-1.5 rounded-lg border border-ok/25 bg-ok-soft px-3 text-[13px] font-medium text-ok sm:flex">
            <GitPullRequest className="size-4" /> PR #12
          </span>
          <span className="flex h-8 items-center gap-1.5 rounded-lg border border-line px-2.5 text-[13px] font-medium">
            <FileDiff className="size-4 text-muted" />
            <span className="font-mono text-xs">
              <span className="text-ok">+6</span> <span className="text-bad">−2</span>
            </span>
          </span>
        </div>
        <div className="mx-auto flex w-full max-w-2xl min-w-0 flex-1 flex-col gap-4 overflow-hidden px-4 pt-5 md:px-8">
          <div className="ml-auto max-w-[85%] rounded-2xl border border-line/50 bg-surface-2 px-4 py-2 text-[14.5px] leading-7">
            get() should bump the key to most recent. it evicts the wrong entry.
          </div>
          <div className="grid gap-2 text-muted">
            <p className="flex items-center gap-1.5 text-[13px]">
              <Wrench className="size-3.5" /> Worked for 1m 48s
              <span className="text-faint">· 4 steps</span>
              <ChevronRight className="size-3.5 rotate-90" />
            </p>
            <div className="ml-[6px] grid gap-2 border-l border-line pl-4">
              {STEPS.map(({ Icon, verb, target, add, del }) => (
                <p key={verb + target} className="flex min-w-0 items-center gap-2 text-sm">
                  <Icon className="size-4 shrink-0" />
                  <span className="truncate">
                    {verb}
                    {target && (
                      <span className="ml-1.5 font-mono text-[12.5px] text-fg/80">{target}</span>
                    )}
                    {add !== undefined && (
                      <span className="ml-2 font-mono text-[11.5px]">
                        <span className="text-ok">+{add}</span>{' '}
                        <span className="text-bad">−{del}</span>
                      </span>
                    )}
                  </span>
                </p>
              ))}
            </div>
          </div>
          <p className="text-[14.5px] leading-7">
            <code className="rounded-[5px] bg-surface-2 px-[5px] py-px font-mono text-[0.84em]">
              get()
            </code>{' '}
            read the entry without moving it, so the oldest touched key got evicted. it now moves
            the key to the front on every hit.
          </p>
          <div className="flex items-center gap-2 rounded-xl border border-line px-3 py-2.5 text-sm">
            <i className="size-1.5 rounded-full bg-ok" />
            <span className="font-medium">14 of 14 tests pass</span>
            <span className="truncate text-xs text-faint">
              rerun in a clean box with only this diff
            </span>
          </div>
        </div>
        <div className="px-4 pb-4 md:px-8">
          <div className="mx-auto max-w-2xl rounded-[21px] bg-surface p-[3px] shadow-input ring-1 ring-line dark:bg-surface-2/65">
            <div className="flex items-center rounded-[18px] bg-bg px-4 py-3 shadow-sm dark:bg-surface">
              <span className="flex-1 text-[15px] text-faint">Reply to vouch…</span>
              <span className="grid size-8 place-items-center rounded-full bg-fg text-bg">
                <ArrowUp className="size-4" strokeWidth={2.25} />
              </span>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
