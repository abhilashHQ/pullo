'use client';

import {
  ArrowUp,
  Bug,
  FlaskConical,
  FolderGit2,
  GitBranch,
  Map as MapIcon,
  MessageCircle,
  ScanSearch,
  type LucideIcon,
} from 'lucide-react';
import { Suspense, use, useActionState, useEffect, useRef, useState } from 'react';
import { branchesAction, createSessionAction } from '@/app/actions';
import { ago } from '@/lib/format';
import type { FormState, InstalledRepo, RunMode, Settings } from '@/lib/types';
import { prompt } from '@/lib/ui';
import { DEFAULT_MODE, ModePicker, useRememberedMode } from './mode-picker';
import { grow } from './composer';
import { Picker } from './picker';

export type RepoList = { repos: InstalledRepo[]; installUrl: string } | { error: string };

const SUGGESTIONS: { Icon: LucideIcon; title: string; prompt: string }[] = [
  { Icon: MapIcon, title: 'Map the codebase', prompt: 'Explain how this codebase is structured' },
  { Icon: Bug, title: 'Fix a failing test', prompt: 'Find and fix the failing test' },
  { Icon: ScanSearch, title: 'Review for bugs', prompt: 'Review the code for bugs and edge cases' },
  {
    Icon: FlaskConical,
    title: 'Add missing tests',
    prompt: 'Add tests for the least tested module',
  },
];

const RepoIcon = ({ className = 'size-3.5' }: { className?: string }) => (
  <FolderGit2 className={className} />
);

const LAST_REPO = 'pullo-repo';
const BY_URL = 'url:';
const GITHUB = /^(?:https:\/\/github\.com\/)?([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/;

/** A public repo pasted as a URL or owner/name, for repos the GitHub App isn't installed on. */
function byUrl(query: string): InstalledRepo | null {
  const m = GITHUB.exec(query);
  if (!m) return null;
  const [, owner, name] = m as unknown as [string, string, string];
  return {
    owner,
    name,
    fullName: `${owner}/${name}`,
    url: `https://github.com/${owner}/${name}`,
    private: false,
    defaultBranch: '',
    pushedAt: null,
  };
}
const NONE = '';

function RepoField({
  list,
  repo,
  onRepo,
  disabled,
}: {
  list: Promise<RepoList>;
  repo: InstalledRepo | null;
  onRepo: (repo: InstalledRepo | null) => void;
  disabled: boolean;
}) {
  const data = use(list);
  const repos = 'repos' in data ? data.repos : [];

  useEffect(() => {
    const last = localStorage.getItem(LAST_REPO);
    const found = last ? repos.find((r) => r.fullName === last) : undefined;
    if (found) onRepo(found);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data]);

  return (
    <Picker
      label={repo?.fullName ?? 'no repo'}
      icon={repo ? <RepoIcon /> : <MessageCircle className="size-3.5" />}
      placeholder="Search, or paste a public repo URL"
      selected={repo?.fullName ?? NONE}
      disabled={disabled}
      items={[
        {
          id: NONE,
          label: 'no repo',
          detail: 'just chat, nothing to read or change',
          icon: <MessageCircle className="size-4 text-muted" />,
        },
        ...repos.map((r) => ({
          id: r.fullName,
          label: r.fullName,
          detail: [r.private ? 'private' : 'public', r.pushedAt && `pushed ${ago(r.pushedAt)}`]
            .filter(Boolean)
            .join(' · '),
          icon: <RepoIcon className="size-4 text-muted" />,
        })),
      ]}
      extra={(query) => {
        const typed = byUrl(query);
        return typed && !repos.some((r) => r.fullName === typed.fullName)
          ? {
              id: `${BY_URL}${query}`,
              label: typed.fullName,
              detail: 'public repo by URL, the GitHub App is not on it',
              icon: <RepoIcon className="size-4 text-muted" />,
            }
          : null;
      }}
      onSelect={(id) => {
        const next = id.startsWith(BY_URL)
          ? byUrl(id.slice(BY_URL.length))
          : (repos.find((r) => r.fullName === id) ?? null);
        if (next) localStorage.setItem(LAST_REPO, next.fullName);
        else localStorage.removeItem(LAST_REPO);
        onRepo(next);
      }}
      empty="No repo matches."
      footer={
        'error' in data ? (
          <span className="text-bad">{data.error}</span>
        ) : (
          <a
            href={data.installUrl}
            target="_blank"
            rel="noreferrer"
            className="text-muted transition hover:text-fg"
          >
            Add repos on GitHub
          </a>
        )
      }
    />
  );
}

function BranchField({
  repo,
  branch,
  onBranch,
  disabled,
}: {
  repo: InstalledRepo;
  branch: string;
  onBranch: (branch: string) => void;
  disabled: boolean;
}) {
  const [branches, setBranches] = useState<{ repo: string; names: string[]; error?: string }>();

  useEffect(() => {
    if (!repo.defaultBranch) return;
    let live = true;
    void branchesAction(repo.owner, repo.name).then((res) => {
      if (live) setBranches({ repo: repo.fullName, names: res.branches ?? [], ...res });
    });
    return () => {
      live = false;
    };
  }, [repo]);

  const loaded = !repo.defaultBranch
    ? { names: [] }
    : branches?.repo === repo.fullName
      ? branches
      : undefined;
  const names = loaded?.names.length
    ? loaded.names
    : repo.defaultBranch
      ? [repo.defaultBranch]
      : [];
  return (
    <Picker
      label={branch || 'default branch'}
      extra={(query) => ({ id: query, label: query, detail: 'use this branch' })}
      icon={<GitBranch className="size-3.5" />}
      placeholder="Search branches"
      selected={branch}
      disabled={disabled}
      items={names.map((name) => ({
        id: name,
        label: name,
        ...(name === repo.defaultBranch ? { detail: 'default' } : {}),
      }))}
      onSelect={onBranch}
      empty={loaded ? 'Type a branch name.' : 'Loading branches…'}
    />
  );
}

function ModeField({
  settings,
  mode,
  onMode,
  disabled,
}: {
  settings: Promise<Settings>;
  mode: RunMode;
  onMode: (mode: RunMode) => void;
  disabled: boolean;
}) {
  const { provider } = use(settings);
  return (
    <ModePicker
      mode={mode}
      onChange={onMode}
      approvals={provider !== 'codex'}
      disabled={disabled}
    />
  );
}

export function NewChatForm({
  repos,
  settings,
}: {
  repos: Promise<RepoList>;
  settings: Promise<Settings>;
}) {
  const [state, action, pending] = useActionState<FormState, FormData>(createSessionAction, {});
  const [repo, setRepo] = useState<InstalledRepo | null>(null);
  const [mode, setMode] = useState<RunMode>(DEFAULT_MODE);
  useRememberedMode(setMode);
  const [branch, setBranch] = useState('');
  const message = useRef<HTMLTextAreaElement>(null);

  const pickRepo = (next: InstalledRepo | null) => {
    setRepo(next);
    setBranch(next?.defaultBranch ?? '');
  };

  return (
    <form action={action} className="grid grid-cols-1 gap-4">
      <input type="hidden" name="repoUrl" value={repo?.url ?? ''} />
      <input type="hidden" name="baseRef" value={repo ? branch : ''} />
      <div className={prompt.shell}>
        <div className={prompt.inner}>
          <textarea
            ref={message}
            name="message"
            rows={2}
            placeholder={repo ? 'Ask about the code, or describe a change…' : 'Ask pullo anything…'}
            defaultValue={state.fields?.message}
            required
            onInput={(e) => grow(e.currentTarget)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                e.currentTarget.form?.requestSubmit();
              }
            }}
            className={prompt.textarea}
          />
          <div className="flex flex-wrap items-center gap-1.5 pt-1">
            <Suspense
              fallback={
                <span className="flex h-8 items-center px-2.5 font-mono text-[12px] text-faint">
                  loading repos…
                </span>
              }
            >
              <RepoField list={repos} repo={repo} onRepo={pickRepo} disabled={pending} />
            </Suspense>
            {repo && (
              <BranchField repo={repo} branch={branch} onBranch={setBranch} disabled={pending} />
            )}
            {repo && (
              <Suspense>
                <ModeField settings={settings} mode={mode} onMode={setMode} disabled={pending} />
              </Suspense>
            )}
            <span className="ml-auto flex items-center gap-3 pl-2">
              {state.error && <span className="text-xs text-bad">{state.error}</span>}
              <button disabled={pending} className={prompt.send} aria-label="Start chat">
                <ArrowUp className="size-4" strokeWidth={2.25} />
              </button>
            </span>
          </div>
        </div>
      </div>
      {repo && (
        <div className="grid gap-2 sm:grid-cols-2">
          {SUGGESTIONS.map(({ Icon, title, prompt: text }) => (
            <button
              key={title}
              type="button"
              onClick={() => {
                if (!message.current) return;
                message.current.value = text;
                message.current.focus();
                grow(message.current);
              }}
              className="group flex items-start gap-3 rounded-xl border border-line bg-bg p-3 text-left transition-colors hover:bg-hover"
            >
              <Icon className="mt-0.5 size-4 shrink-0 text-muted transition-colors group-hover:text-fg" />
              <span className="grid grid-cols-1 gap-0.5">
                <span className="text-[13px] font-medium">{title}</span>
                <span className="text-xs text-muted">{text}</span>
              </span>
            </button>
          ))}
        </div>
      )}
    </form>
  );
}
