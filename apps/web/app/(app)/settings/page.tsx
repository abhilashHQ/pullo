import { Suspense } from 'react';
import { SettingsForm } from '@/components/settings-form';
import { Prop } from '@/components/pixel/pixel';
import { getSettings, listRepos } from '@/lib/api';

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
        the pullo GitHub App can see {repos.length} {repos.length === 1 ? 'repo' : 'repos'}. pick
        them from the new chat box.
      </p>
      {repos.length > 0 && (
        <ul className="grid grid-cols-1 gap-1 rounded-2xl bg-surface-2 p-2">
          {repos.map((r) => (
            <li key={r.fullName} className="flex items-center gap-2.5 rounded-xl px-2.5 py-1.5">
              <Prop name="nest" size={16} />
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
        className="justify-self-start rounded-full border border-line-strong px-3.5 py-1.5 text-[13px] font-medium transition hover:bg-surface-2"
      >
        Add or remove repos on GitHub
      </a>
    </div>
  );
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="grid grid-cols-1 gap-4 rounded-3xl border border-line bg-surface p-6">
      <h2 className="text-[15px] font-medium">{title}</h2>
      {children}
    </section>
  );
}

const Loading = () => <div className="skeleton h-24 rounded-2xl" />;

export default function SettingsPage() {
  return (
    <div className="flex-1 overflow-y-auto">
      <div className="mx-auto grid max-w-2xl grid-cols-1 gap-6 px-6 py-14">
        <h1 className="text-3xl font-medium tracking-[-0.04em]">settings</h1>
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
