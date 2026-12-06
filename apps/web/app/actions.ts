'use server';

import { refresh } from 'next/cache';
import { redirect } from 'next/navigation';
import {
  cancelRun,
  createCommit,
  createSession,
  decideApproval,
  draftCommit,
  listBranches,
  publishSession,
  saveSettings,
  sendMessage,
  type ApiError,
} from '@/lib/api';
import { requireSession } from '@/lib/session';
import { PROVIDERS, type FormState, type RunMode, type Settings } from '@/lib/types';

const text = (form: FormData, key: string) => String(form.get(key) ?? '').trim();

const MODES: RunMode[] = ['plan', 'confirm', 'edits', 'auto'];
const modeOf = (form: FormData): RunMode | undefined => {
  const mode = form.get('mode');
  return MODES.find((m) => m === mode);
};

const describe = (status: number, body: ApiError) =>
  body.issues?.map((i) => `${i.path || 'request'}: ${i.message}`).join(' · ') ??
  body.message ??
  body.error ??
  `request failed (${status})`;

export async function createSessionAction(_prev: FormState, form: FormData): Promise<FormState> {
  await requireSession();
  const fields = {
    repoUrl: text(form, 'repoUrl'),
    baseRef: text(form, 'baseRef'),
    message: text(form, 'message'),
  };
  const mode = modeOf(form);
  const res = await createSession({
    message: fields.message,
    ...(fields.repoUrl && mode ? { mode } : {}),
    ...(fields.repoUrl ? { repoUrl: fields.repoUrl } : {}),
    ...(fields.repoUrl && fields.baseRef ? { baseRef: fields.baseRef } : {}),
  });
  if (!res.ok) return { error: describe(res.status, res.body), fields };
  refresh();
  redirect(`/sessions/${res.data.session.id}`);
}

export async function saveSettingsAction(_prev: FormState, form: FormData): Promise<FormState> {
  await requireSession();
  const provider = text(form, 'provider');
  const model = text(form, 'model');
  const settings: Settings = {
    ...(PROVIDERS.some((p) => p.id === provider)
      ? { provider: provider as Settings['provider'] }
      : {}),
    ...(model ? { model } : {}),
  };
  const res = await saveSettings(settings);
  if (!res.ok) return { error: describe(res.status, res.body), fields: { provider, model } };
  return {
    sent: Date.now(),
    fields: { provider: res.data.settings.provider ?? '', model: res.data.settings.model ?? '' },
  };
}

export async function decideApprovalAction(
  id: string,
  decision: 'allow' | 'allow_turn' | 'deny',
): Promise<{ error?: string }> {
  await requireSession();
  const res = await decideApproval(id, decision);
  return res.ok ? {} : { error: describe(res.status, res.body) };
}

export async function branchesAction(
  owner: string,
  repo: string,
): Promise<{ branches?: string[]; error?: string }> {
  await requireSession();
  const res = await listBranches(owner, repo);
  return res.ok ? { branches: res.data.branches } : { error: describe(res.status, res.body) };
}

export async function sendMessageAction(
  sessionId: string,
  _prev: FormState,
  form: FormData,
): Promise<FormState> {
  await requireSession();
  const message = text(form, 'message');
  if (!message) return {};
  const res = await sendMessage(sessionId, message, modeOf(form));
  if (!res.ok) {
    const error =
      res.status === 409
        ? 'pullo is still working on your last message.'
        : describe(res.status, res.body);
    return { error, fields: { message } };
  }
  refresh();
  return { sent: Date.now() };
}

export async function cancelRunAction(id: string): Promise<void> {
  await requireSession();
  await cancelRun(id);
  refresh();
}

export async function publishAction(sessionId: string): Promise<FormState> {
  await requireSession();
  const res = await publishSession(sessionId);
  if (!res.ok) return { error: describe(res.status, res.body) };
  refresh();
  return { sent: Date.now() };
}

export async function draftCommitAction(
  sessionId: string,
): Promise<{ message?: string; error?: string }> {
  await requireSession();
  const res = await draftCommit(sessionId);
  return res.ok ? { message: res.data.message } : { error: describe(res.status, res.body) };
}

export async function saveCommitAction(
  sessionId: string,
  message: string,
  openPullRequest: boolean,
): Promise<{ error?: string }> {
  await requireSession();
  const saved = await createCommit(sessionId, message);
  if (!saved.ok) return { error: describe(saved.status, saved.body) };
  if (openPullRequest) {
    const published = await publishSession(sessionId);
    if (!published.ok) {
      refresh();
      return {
        error: `Committed, but the pull request wasn't started: ${describe(published.status, published.body)}`,
      };
    }
  }
  refresh();
  return {};
}
