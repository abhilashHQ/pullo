'use client';

import { ArrowUp } from 'lucide-react';
import { useActionState, useEffect, useRef, useState } from 'react';
import { cancelRunAction, sendMessageAction } from '@/app/actions';
import { useShowPendingTurn } from '@/components/pending-turn';
import type { FormState, RunMode } from '@/lib/types';
import { prompt } from '@/lib/ui';
import { ModePicker } from './mode-picker';

export function grow(el: HTMLTextAreaElement | null) {
  if (!el) return;
  el.style.height = 'auto';
  el.style.height = `${Math.min(el.scrollHeight, 240)}px`;
}

export function Composer({
  sessionId,
  activeRunId,
  repo,
  defaultMode,
  approvals,
}: {
  sessionId: string;
  activeRunId: string | null;
  repo: boolean;
  defaultMode: RunMode;
  approvals: boolean;
}) {
  const [mode, setMode] = useState(defaultMode);
  const showPending = useShowPendingTurn();
  const form = useRef<HTMLFormElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const [state, action, pending] = useActionState<FormState, FormData>(async (prev, data) => {
    const message = String(data.get('message') ?? '').trim();
    if (message) {
      showPending({ message, mode });
      if (input.current) {
        input.current.value = '';
        grow(input.current);
      }
    }
    return sendMessageAction(sessionId, prev, data);
  }, {});
  const busy = activeRunId !== null;

  useEffect(() => {
    if (state.sent) {
      form.current?.reset();
      grow(input.current);
    }
  }, [state.sent]);

  useEffect(() => {
    if (state.error && input.current && !input.current.value) {
      input.current.value = state.fields?.message ?? '';
      grow(input.current);
    }
  }, [state.error, state.fields]);

  return (
    <div className="sticky bottom-0 bg-gradient-to-t from-bg from-60% to-transparent pt-8 pb-4">
      <form ref={form} action={action} className={prompt.shell}>
        <div className={prompt.inner}>
          <textarea
            ref={input}
            className={prompt.textarea}
            name="message"
            rows={1}
            placeholder={busy ? 'pullo is working…' : 'Reply to pullo…'}
            defaultValue={state.error ? state.fields?.message : undefined}
            disabled={busy || pending}
            onInput={(e) => grow(e.currentTarget)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                e.currentTarget.form?.requestSubmit();
              }
            }}
          />
          <div className="flex items-center gap-2 pt-1">
            {repo && (
              <ModePicker
                mode={mode}
                onChange={setMode}
                approvals={approvals}
                disabled={busy || pending}
              />
            )}
            <span className="mr-auto min-w-0 truncate text-xs text-bad">{state.error}</span>
            {busy ? (
              <button
                formAction={cancelRunAction.bind(null, activeRunId)}
                className={prompt.send}
                aria-label="Stop"
                title="Stop"
              >
                <span className="size-2.5 rounded-[2px] bg-current" />
              </button>
            ) : (
              <button
                className={prompt.send}
                disabled={pending}
                aria-label="Send"
                title="Send (Enter)"
              >
                <ArrowUp className="size-4" strokeWidth={2.25} />
              </button>
            )}
          </div>
        </div>
      </form>
      <p className="mt-2 text-center text-[11px] text-faint">
        {repo ? 'pullo works in an isolated sandbox. ' : ''}
        Enter to send · Shift+Enter for a new line
      </p>
    </div>
  );
}
