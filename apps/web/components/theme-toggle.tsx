'use client';

import { Moon, Sun } from 'lucide-react';
import { setTheme, useTheme } from '@/lib/theme';
import { tool } from '@/lib/ui';

export function ThemeToggle({ className = '' }: { className?: string }) {
  const theme = useTheme();
  const next = theme === 'dark' ? 'light' : 'dark';
  return (
    <button
      type="button"
      onClick={() => setTheme(next)}
      className={`${tool} ${className}`}
      aria-label={`Switch to ${next} mode`}
      title={`Switch to ${next} mode`}
    >
      <span className="transition-transform duration-300 ease-out hover:rotate-12">
        <Sun className="only-light size-4" />
        <Moon className="only-dark size-4" />
      </span>
    </button>
  );
}
