'use client';

import { Check, ChevronDown } from 'lucide-react';
import { useEffect, useRef, useState, type ReactNode } from 'react';

export type PickerItem = {
  id: string;
  label: string;
  detail?: string;
  icon?: ReactNode;
  disabled?: boolean;
};

export function Picker({
  label,
  icon,
  items,
  selected,
  onSelect,
  placeholder,
  empty,
  footer,
  disabled,
  searchable = true,
  mono = true,
  extra,
  className = '',
}: {
  label: string;
  icon: ReactNode;
  items: PickerItem[];
  selected: string;
  onSelect: (id: string) => void;
  placeholder: string;
  empty: ReactNode;
  footer?: ReactNode;
  disabled?: boolean;
  searchable?: boolean;
  mono?: boolean;
  /** An item made from what was typed, after the matches: a pasted URL, a branch not in the list. */
  extra?: (query: string) => PickerItem | null;
  className?: string;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [cursor, setCursor] = useState(0);
  const root = useRef<HTMLDivElement>(null);
  const q = query.trim().toLowerCase();
  const typed = q && extra ? extra(query.trim()) : null;
  const all = typed && !items.some((i) => i.id === typed.id) ? [...items, typed] : items;
  const shown = q ? all.filter((i) => i === typed || i.label.toLowerCase().includes(q)) : all;

  useEffect(() => {
    if (!open) return;
    const close = (e: PointerEvent) => {
      if (!root.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('pointerdown', close);
    return () => document.removeEventListener('pointerdown', close);
  }, [open]);

  const choose = (id: string) => {
    if (all.find((i) => i.id === id)?.disabled) return;
    onSelect(id);
    setOpen(false);
    setQuery('');
  };

  return (
    <div ref={root} className={`relative min-w-0 ${className}`}>
      <button
        type="button"
        disabled={disabled}
        onClick={() => {
          setOpen((o) => !o);
          setCursor(0);
        }}
        aria-expanded={open}
        className="flex h-8 max-w-full min-w-0 items-center gap-1.5 rounded-full border border-line px-2.5 text-[13px] text-fg/85 transition-colors hover:bg-hover hover:text-fg disabled:opacity-50 aria-expanded:bg-active aria-expanded:text-fg"
      >
        <span className="shrink-0 text-muted">{icon}</span>
        <span className={`min-w-0 truncate ${mono ? 'font-mono text-[12px]' : ''}`}>{label}</span>
        <ChevronDown className="size-3.5 shrink-0 opacity-60" />
      </button>
      {open && (
        <div className="absolute bottom-full left-0 z-30 mb-2 grid w-80 max-w-[calc(100vw-3rem)] grid-cols-1 overflow-hidden rounded-2xl border border-line bg-surface shadow-card">
          {searchable && (
            <input
              autoFocus
              value={query}
              placeholder={placeholder}
              onChange={(e) => {
                setQuery(e.target.value);
                setCursor(0);
              }}
              onKeyDown={(e) => {
                if (e.key === 'Escape') setOpen(false);
                else if (e.key === 'ArrowDown') setCursor((c) => Math.min(c + 1, shown.length - 1));
                else if (e.key === 'ArrowUp') setCursor((c) => Math.max(c - 1, 0));
                else if (e.key === 'Enter') {
                  e.preventDefault();
                  const item = shown[cursor];
                  if (item) choose(item.id);
                } else return;
                e.preventDefault();
              }}
              className="mx-1.5 mt-1.5 rounded-lg border border-line bg-transparent px-2.5 py-1.5 text-[13px] outline-none placeholder:text-faint focus:border-line-strong"
            />
          )}
          <ul role="listbox" className="max-h-72 overflow-y-auto p-1.5">
            {shown.length === 0 && <li className="px-2.5 py-2 text-xs text-faint">{empty}</li>}
            {shown.map((item, i) => (
              <li key={item.id}>
                <button
                  type="button"
                  role="option"
                  aria-selected={item.id === selected}
                  onMouseEnter={() => setCursor(i)}
                  disabled={item.disabled}
                  onClick={() => choose(item.id)}
                  className={`flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left transition-colors disabled:opacity-45 ${i === cursor && !item.disabled ? 'bg-hover' : ''}`}
                >
                  {item.icon && <span className="shrink-0">{item.icon}</span>}
                  <span className="grid min-w-0 flex-1 grid-cols-1">
                    <span className={`truncate text-[13px] ${mono ? 'font-mono' : ''}`}>
                      {item.label}
                    </span>
                    {item.detail && (
                      <span className="truncate text-[11px] text-faint">{item.detail}</span>
                    )}
                  </span>
                  {item.id === selected && <Check className="size-3.5 shrink-0 text-muted" />}
                </button>
              </li>
            ))}
          </ul>
          {footer && <div className="border-t border-line px-4 py-2.5 text-xs">{footer}</div>}
        </div>
      )}
    </div>
  );
}
