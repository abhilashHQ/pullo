'use client';

import { useActionState } from 'react';
import { saveSettingsAction } from '@/app/actions';
import { PROVIDERS, type FormState, type Settings } from '@/lib/types';

const field =
  'w-full rounded-xl border border-line bg-surface px-3 py-2 text-sm outline-none transition placeholder:text-faint focus:border-fg/30';

export function SettingsForm({ settings }: { settings: Settings }) {
  const [state, action, pending] = useActionState<FormState, FormData>(saveSettingsAction, {});
  const f = state.fields ?? {};

  return (
    <form action={action} className="grid grid-cols-1 gap-4">
      <p className="text-sm text-muted">
        new chats use this. a chat keeps the model it started with.
      </p>
      <div className="grid gap-3 sm:grid-cols-2">
        <label className="grid grid-cols-1 gap-1.5">
          <span className="text-xs text-faint">Provider</span>
          <select
            name="provider"
            defaultValue={f.provider ?? settings.provider ?? ''}
            className={field}
          >
            <option value="">Worker default</option>
            {PROVIDERS.map((p) => (
              <option key={p.id} value={p.id}>
                {p.label}
              </option>
            ))}
          </select>
        </label>
        <label className="grid grid-cols-1 gap-1.5">
          <span className="text-xs text-faint">Model</span>
          <input
            name="model"
            placeholder="provider default"
            defaultValue={f.model ?? settings.model ?? ''}
            className={`${field} font-mono`}
          />
        </label>
      </div>
      <div className="flex items-center gap-3">
        <button
          disabled={pending}
          className="rounded-full bg-fg px-4 py-1.5 text-[13px] font-medium text-bg transition hover:opacity-85 disabled:opacity-40"
        >
          Save
        </button>
        {state.error ? (
          <span className="text-xs text-bad">{state.error}</span>
        ) : (
          state.sent && <span className="text-xs text-muted">saved</span>
        )}
      </div>
    </form>
  );
}
