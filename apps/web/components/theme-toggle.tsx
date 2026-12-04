'use client';

import { setTheme, useTheme, type Theme } from '@/lib/theme';

export function ThemeToggle({ className = '' }: { className?: string }) {
  const theme = useTheme();
  return (
    <div
      role="radiogroup"
      aria-label="theme"
      className={`flex rounded-full border border-line bg-surface-2 p-[3px] font-mono text-xs ${className}`}
    >
      {(['light', 'dark'] as Theme[]).map((t) => (
        <button
          key={t}
          role="radio"
          aria-checked={theme === t}
          onClick={() => setTheme(t)}
          className={`rounded-full px-2.5 py-1 transition ${
            theme === t
              ? 'bg-surface text-fg shadow-[0_1px_2px_rgb(0_0_0/0.12)]'
              : 'text-muted hover:text-fg'
          }`}
        >
          {t}
        </button>
      ))}
    </div>
  );
}
