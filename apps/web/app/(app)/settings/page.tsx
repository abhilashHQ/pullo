import { Suspense } from 'react';
import { FolderGit2 } from 'lucide-react';
import { SettingsForm } from '@/components/settings-form';
import { getSettings, listRepos } from '@/lib/api';
import { button } from '@/lib/ui';

async function Model() {
  const res = await getSettings();
  if (!res.ok) return <p className="text-sm text-bad">Can&apos;t load settings ({res.status}).</p>;
  return <SettingsForm settings={res.data.settings} />;
}

async function GitHub() {
  const res = await listRepos();
  if (!res.ok) {
    return (
      <p className="text-sm text-muted">
        {res.body.message ?? `Can't reach GitHub (${res.status}).`}
      </p>
    );
  }
  const { repos, installUrl } = res.data;
  return (
    <div className="grid grid-cols-1 gap-4">
      <p className="text-sm text-muted">
        the vouch GitHub App can see {repos.length} {repos.length === 1 ? 'repo' : 'repos'}. pick
        them from the new chat box.
      </p>
      {repos.length > 0 && (
        <ul className="grid grid-cols-1 gap-px rounded-xl border border-line p-1">
          {repos.map((r) => (
            <li key={r.fullName} className="flex h-8 items-center gap-2.5 rounded-lg px-2.5">
              <FolderGit2 className="size-4 shrink-0 text-muted" />
              <span className="min-w-0 flex-1 truncate font-mono text-[13px]">{r.fullName}</span>
              {r.private && <span className="text-[11px] text-faint">private</span>}
            </li>
          ))}
        </ul>
      )}
      <a
        href={installUrl}
        target="_blank"
        rel="noreferrer"
        className={`${button('outline')} justify-self-start`}
      >
        Add or remove repos on GitHub
      </a>
    </div>
  );
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="grid grid-cols-1 gap-4 rounded-xl border border-line bg-surface p-5">
      <h2 className="text-sm font-medium">{title}</h2>
      {children}
    </section>
  );
}

const Loading = () => <div className="skeleton h-24 rounded-xl" />;

export default function SettingsPage() {
  return (
    <div className="flex-1 overflow-y-auto">
      <header className="flex h-12 items-center px-4">
        <h1 className="text-sm font-medium">Settings</h1>
      </header>
      <div className="mx-auto grid max-w-2xl grid-cols-1 gap-4 px-4 pt-6 pb-14 md:px-8">
        <Section title="Model">
          <Suspense fallback={<Loading />}>
            <Model />
          </Suspense>
        </Section>
        <Section title="GitHub">
          <Suspense fallback={<Loading />}>
            <GitHub />
          </Suspense>
        </Section>
      </div>
    </div>
  );
}
