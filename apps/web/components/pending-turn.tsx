'use client';

import { ClipboardList } from 'lucide-react';
import { createContext, useContext, useOptimistic, type ReactNode } from 'react';
import type { RunMode } from '@/lib/types';
import { WorkLog } from './work-log';

type Pending = { message: string; mode: RunMode };

const PendingContext = createContext<{
  pending: Pending | null;
  show: (pending: Pending) => void;
}>({ pending: null, show: () => {} });

export function PendingTurnProvider({ children }: { children: ReactNode }) {
  const [pending, show] = useOptimistic<Pending | null, Pending>(null, (_, next) => next);
  return <PendingContext value={{ pending, show }}>{children}</PendingContext>;
}

export const useShowPendingTurn = () => useContext(PendingContext).show;

export function PendingTurn() {
  const { pending } = useContext(PendingContext);
  if (!pending) return null;
  return (
    <li className="message-in grid grid-cols-1 gap-5">
      <div className="ml-auto grid max-w-[85%] justify-items-end gap-1">
        {pending.mode === 'plan' && (
          <span className="flex items-center gap-1 text-[11px] text-faint">
            <ClipboardList className="size-3" /> Plan · read-only
          </span>
        )}
        <div className="rounded-2xl border border-line/50 bg-surface-2 px-4 py-2 text-[15px] leading-7 [overflow-wrap:anywhere] whitespace-pre-wrap">
          {pending.message}
        </div>
      </div>
      <WorkLog events={[]} active startedAt={null} finishedAt={null} reply={null} />
    </li>
  );
}
