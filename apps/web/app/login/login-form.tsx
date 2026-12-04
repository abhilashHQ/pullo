'use client';

import { ArrowRight, LoaderCircle } from 'lucide-react';
import { useActionState } from 'react';
import { AnimatedChick } from '@/components/pixel/animated-chick';
import { loginAction } from './actions';

export function LoginForm() {
  const [state, action, pending] = useActionState(loginAction, {});

  return (
    <div className="landing-rise relative w-full max-w-sm">
      <form
        action={action}
        className="relative grid gap-5 rounded-[28px] border border-line bg-surface p-8 shadow-card"
      >
        <div className="grid justify-items-center gap-3 text-center">
          <AnimatedChick pose="idle" size={72} />
          <h1 className="text-[28px] font-medium tracking-[-0.045em]">back to the coop.</h1>
          <p className="text-sm text-muted">sign in to pick up where you left off.</p>
        </div>
        <input
          type="password"
          name="password"
          placeholder="password"
          autoComplete="current-password"
          autoFocus
          required
          className="w-full rounded-full border border-line-strong bg-bg/60 px-4 py-2.5 text-sm outline-none transition placeholder:text-faint focus:border-fg/30"
        />
        <button
          disabled={pending}
          className="group flex items-center justify-center gap-2 rounded-full bg-fg px-4 py-2.5 text-sm font-medium text-bg transition hover:opacity-90 disabled:opacity-60"
        >
          {pending ? (
            <LoaderCircle className="size-4 animate-spin" />
          ) : (
            <>
              sign in
              <ArrowRight className="size-4 transition group-hover:translate-x-0.5" />
            </>
          )}
        </button>
        {state.error && (
          <p className="rounded-xl border border-bad/20 bg-bad-soft px-3 py-2 text-center text-xs text-bad">
            {state.error}
          </p>
        )}
      </form>
    </div>
  );
}
