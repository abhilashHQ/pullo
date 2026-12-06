'use client';

import { ClipboardList, FilePen, Hand, Zap, type LucideIcon } from 'lucide-react';
import { useEffect } from 'react';
import type { RunMode } from '@/lib/types';
import { Picker } from './picker';

const MODES: {
  id: RunMode;
  label: string;
  detail: string;
  Icon: LucideIcon;
  approvals: boolean;
}[] = [
  {
    id: 'plan',
    label: 'Plan',
    detail: 'read only, answers and plans',
    Icon: ClipboardList,
    approvals: false,
  },
  {
    id: 'confirm',
    label: 'Ask before acting',
    detail: 'you approve each edit and command',
    Icon: Hand,
    approvals: true,
  },
  {
    id: 'edits',
    label: 'Accept edits',
    detail: 'edits go through, commands wait for you',
    Icon: FilePen,
    approvals: true,
  },
  { id: 'auto', label: 'Auto', detail: 'nothing waits for you', Icon: Zap, approvals: false },
];

const LAST_MODE = 'pullo-mode';
export const DEFAULT_MODE: RunMode = 'confirm';

/** The mode picked last time, so a new chat starts where you left off. */
export function useRememberedMode(set: (mode: RunMode) => void) {
  useEffect(() => {
    const last = localStorage.getItem(LAST_MODE);
    if (MODES.some((m) => m.id === last)) set(last as RunMode);
  }, [set]);
}

export function ModePicker({
  mode,
  onChange,
  approvals = true,
  disabled,
}: {
  mode: RunMode;
  onChange: (mode: RunMode) => void;
  /** False when the engine can't stop for approvals (ChatGPT through Codex). */
  approvals?: boolean;
  disabled?: boolean;
}) {
  const shown = !approvals && mode !== 'plan' ? 'auto' : mode;
  const current = MODES.find((m) => m.id === shown)!;
  return (
    <>
      <input type="hidden" name="mode" value={shown} />
      <Picker
        label={current.label}
        icon={<current.Icon className="size-3.5" />}
        placeholder=""
        searchable={false}
        mono={false}
        selected={shown}
        disabled={disabled}
        items={MODES.map((m) => ({
          id: m.id,
          label: m.label,
          detail: m.approvals && !approvals ? 'not with ChatGPT (Codex)' : m.detail,
          icon: <m.Icon className="size-4 text-muted" />,
          disabled: m.approvals && !approvals,
        }))}
        onSelect={(id) => {
          localStorage.setItem(LAST_MODE, id);
          onChange(id as RunMode);
        }}
        empty=""
      />
    </>
  );
}
