'use client';

import { ArrowRight, LoaderCircle } from 'lucide-react';
import { useActionState } from 'react';
import { Mascot } from '@/components/mascot';
import { button, prompt } from '@/lib/ui';
import { loginAction } from './actions';

export function LoginForm() {
  const [state, action, pending] = useActionState(loginAction, {});

  return (
    <div className="message-in w-full max-w-sm">
      <div className="mb-5 grid justify-items-center gap-1 text-center">
        <Mascot pose="idle" size={112} eager />
        <h1 className="text-[28px] font-normal tracking-tight">welcome back.</h1>
        <p className="text-sm text-muted">sign in to pick up where you left off.</p>
      </div>
      <form action={action} className={prompt.shell}>
        <div className={`${prompt.inner} grid gap-3`}>
          <input
            type="password"
            name="password"
            placeholder="password"
            aria-label="Password"
            autoComplete="current-password"
            autoFocus
            required
            className="h-10 w-full rounded-lg border border-line bg-bg px-3 text-sm outline-none transition placeholder:text-faint focus:border-line-strong"
          />
          <button disabled={pending} className={`${button('primary', 'lg')} group w-full`}>
            {pending ? (
              <LoaderCircle className="size-4 animate-spin" />
            ) : (
              <>
                sign in
                <ArrowRight className="size-4 transition-transform group-hover:translate-x-0.5" />
              </>
            )}
          </button>
          {state.error && (
            <p className="rounded-lg border border-bad/20 bg-bad-soft px-3 py-2 text-center text-xs text-bad">
              {state.error}
            </p>
          )}
        </div>
      </form>
    </div>
  );
}
