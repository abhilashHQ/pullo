import type { Metadata } from 'next';
import {
  Boxes,
  Cpu,
  FlaskConical,
  GitPullRequest,
  MessageCircleQuestion,
  Radio,
  Zap,
  type LucideIcon,
} from 'lucide-react';
import Link from 'next/link';
import type { ReactNode } from 'react';
import { Preview } from '@/components/landing/preview';
import { Logo } from '@/components/logo';
import { Mascot } from '@/components/mascot';
import { ThemeToggle } from '@/components/theme-toggle';
import { button } from '@/lib/ui';

const REPO = 'https://github.com/abhilash2429/pullo';

export const metadata: Metadata = {
  title: 'pullo · point it at a repo, get a PR back',
};

function Pill({
  href,
  kind = 'solid',
  children,
  className = '',
}: {
  href: string;
  kind?: 'solid' | 'ghost' | 'mono';
  children: ReactNode;
  className?: string;
}) {
  const look = {
    solid: button('primary', 'lg'),
    ghost: button('outline', 'lg'),
    mono: `${button('outline', 'lg')} font-mono text-[13px] font-normal text-muted`,
  }[kind];
  return (
    <Link href={href} className={`${look} ${className}`}>
      {children}
    </Link>
  );
}

function Head({ title, children }: { title: ReactNode; children: ReactNode }) {
  return (
    <div className="mb-10 grid max-w-2xl gap-3">
      <h2 className="text-[32px] leading-tight font-medium tracking-tight md:text-[40px]">
        {title}
      </h2>
      <p className="text-[16px] leading-7 text-muted">{children}</p>
    </div>
  );
}

const STEPS = [
  ['clone', 'pulls the repo and the branch you picked.'],
  ['seal the box', 'deps install with network, then the cable gets cut.'],
  ['work', 'reads, searches and edits like you would, offline.'],
  ['verify', 'your tests rerun in a fresh box with only its diff.'],
  ['ship', 'commits and opens the PR once they pass.'],
];

const FEATURES: { Icon: LucideIcon; title: string; body: string }[] = [
  {
    Icon: FlaskConical,
    title: 'tests have the final say.',
    body: 'your tests rerun in a clean box with only the diff applied. one red test and nothing gets committed or published.',
  },
  {
    Icon: Boxes,
    title: 'a sealed box per chat.',
    body: 'deps install with network, then the cable gets cut. the agent works offline, unprivileged, with memory, processes and disk capped.',
  },
  {
    Icon: Zap,
    title: 'follow-ups in about a second.',
    body: 'installed deps become copy-on-write layers and the chat keeps its box. 639 MB of node_modules, 55s down to ~1s.',
  },
  {
    Icon: Radio,
    title: 'watch every step.',
    body: 'the reply streams as the model writes it. every tool call shows up live and each turn is saved as a trace.',
  },
  {
    Icon: Cpu,
    title: 'any model you pay for.',
    body: 'anthropic, openai, gemini or openrouter. bring your own key. finds code with grep, glob and reading files, no index.',
  },
  {
    Icon: GitPullRequest,
    title: 'ships as its own bot.',
    body: 'a GitHub App pushes the branch with short-lived tokens scoped to one repo. they never enter the sandbox. later commits land on the same PR.',
  },
  {
    Icon: MessageCircleQuestion,
    title: 'ask without edits.',
    body: 'questions run read-only. the eval caught the agent editing a test to answer a question, so ask mode exists.',
  },
];

const PLANS: {
  title: string;
  sub: string;
  price: string;
  unit: string;
  items: string[];
  cta: string;
  href: string;
  primary?: boolean;
}[] = [
  {
    title: 'on your laptop',
    sub: 'docker, node and a free model key.',
    price: '$0',
    unit: 'forever',
    items: ['every feature', 'neon free tier + gemini key', 'sleeps when your laptop does'],
    cta: 'read the setup',
    href: `${REPO}#running-it-locally`,
  },
  {
    title: 'on one VM',
    sub: 'docker compose behind caddy. one box.',
    price: '~$15',
    unit: 'a month on a small vm',
    items: [
      'always on, ships while you sleep',
      'images built by CI on every push',
      'a runbook, step by step',
    ],
    cta: 'deploy it',
    href: `${REPO}/blob/main/docs/deploy.md`,
    primary: true,
  },
  {
    title: 'pullo cloud',
    sub: 'we run the boxes. you bring repos.',
    price: 'soon',
    unit: 'join the list',
    items: ['nothing to host', 'team chats and shared runs', 'placeholder: this part is unbuilt'],
    cta: 'watch the repo',
    href: REPO,
  },
];

export default function Landing() {
  return (
    <div className="h-full w-full overflow-x-hidden overflow-y-auto bg-bg">
      <nav className="sticky top-0 z-50 border-b border-line bg-chrome/90 backdrop-blur-md">
        <div className="mx-auto flex h-14 max-w-[1120px] items-center justify-between px-4 md:px-6">
          <Link href="/" aria-label="pullo home">
            <Logo />
          </Link>
          <div className="flex items-center gap-1 text-[13px] text-muted">
            {[
              ['how it works', '#how'],
              ['evals', '#evals'],
              ['docs', `${REPO}/tree/main/docs`],
              ['github', REPO],
            ].map(([label, href]) => (
              <a
                key={label}
                href={href}
                className="hidden rounded-lg px-2.5 py-1.5 transition-colors hover:bg-hover hover:text-fg md:inline"
              >
                {label}
              </a>
            ))}
            <ThemeToggle className="mx-1" />
            <Link href="/login" className={button('primary')}>
              sign in
            </Link>
          </div>
        </div>
      </nav>

      <header className="mx-auto grid max-w-[1120px] justify-items-center px-4 pt-14 text-center md:px-6 md:pt-20">
        <Mascot pose="hero" size={200} eager className="message-in" />
        <h1 className="mt-4 text-[44px] leading-[1.02] font-medium tracking-[-0.04em] md:text-[72px]">
          point it at a repo.
          <br />
          get a PR back.
        </h1>
        <p className="mt-5 max-w-[580px] text-[17px] leading-7 text-muted">
          a coding agent that works in its own sealed sandbox, reruns your tests with{' '}
          <code className="rounded-[5px] bg-surface-2 px-[5px] py-px font-mono text-[0.88em] text-fg">
            only its diff
          </code>{' '}
          applied, and opens the pull request once they pass.
        </p>
        <div className="mt-7 flex flex-wrap justify-center gap-2">
          <Pill href="/chat">start a chat</Pill>
          <Pill href={REPO} kind="mono">
            $ <b className="font-medium text-fg">git clone</b> abhilash2429/pullo
          </Pill>
        </div>
        <p className="mt-3 text-[13px] text-faint">
          runs on claude, gpt, gemini or openrouter. free to self-host.
        </p>
      </header>

      <section className="mx-auto mt-14 max-w-[1120px] px-4 md:mt-20 md:px-6">
        <Preview />
      </section>

      <main className="mx-auto max-w-[1120px] px-4 md:px-6">
        <section id="how" className="scroll-mt-20 pt-24 md:pt-32">
          <Head title="every turn walks the same path.">
            the PR only opens if your own tests pass in a fresh sandbox with nothing but its diff
            applied.
          </Head>
          <ol className="grid grid-cols-1 gap-px overflow-hidden rounded-xl border border-line bg-line sm:grid-cols-2 lg:grid-cols-5">
            {STEPS.map(([title, body], i) => (
              <li key={title} className="grid content-start gap-1.5 bg-bg p-5">
                <span className="font-mono text-xs text-faint tabular-nums">0{i + 1}</span>
                <span className="text-[15px] font-medium">{title}</span>
                <span className="text-sm leading-6 text-muted">{body}</span>
              </li>
            ))}
          </ol>
        </section>

        <section className="pt-24 md:pt-32">
          <Head title="built so you can trust the PR.">
            the boring guarantees. every card says what the product actually does.
          </Head>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
            {FEATURES.map(({ Icon, title, body }) => (
              <div
                key={title}
                className="grid content-start gap-2 rounded-xl border border-line bg-surface p-5"
              >
                <Icon className="mb-2 size-5 text-muted" />
                <h3 className="text-[15px] font-medium">{title}</h3>
                <p className="text-sm leading-6 text-muted">{body}</p>
              </div>
            ))}
          </div>
        </section>

        <section id="evals" className="scroll-mt-20 pt-24 md:pt-32">
          <Head title="measured on every change.">
            17 tasks in the real sandbox: questions, bug fixes, features, follow-ups, and traps
            where the right move is to change nothing. graded by code, including hidden tests the
            agent never saw.
          </Head>
          <div className="grid grid-cols-1 gap-3 lg:grid-cols-[1.3fr_1fr]">
            <div className="grid content-between gap-6 rounded-xl border border-line bg-surface p-6">
              <b className="text-[88px] leading-none font-medium tracking-[-0.05em] md:text-[120px]">
                94%
              </b>
              <p className="font-mono text-xs text-muted">
                of runs pass · 32/34 · gemini-3.1-flash-lite · two runs per task
              </p>
            </div>
            <div className="grid gap-3">
              {[
                ['$0.005', 'per task at list price, 23s median'],
                [
                  '16/16',
                  'question-style tasks in ask mode, against 12 to 14 in code mode, at about half the tokens',
                ],
                ['0', 'replies claiming changes that were never made'],
              ].map(([n, d]) => (
                <div key={n} className="rounded-xl border border-line bg-surface p-5">
                  <b className="block text-[30px] font-medium tracking-tight">{n}</b>
                  <span className="text-sm text-muted">{d}</span>
                </div>
              ))}
            </div>
          </div>
          <p className="mt-3 font-mono text-xs text-faint">
            last measured before the permission-mode changes. a rerun is pending.
          </p>
        </section>

        <section className="pt-24 pb-24 md:pt-32 md:pb-32">
          <Head title="run it where you want.">
            it&apos;s open source. your laptop, one small VM, or later, ours.
          </Head>
          <div className="grid grid-cols-1 gap-3 lg:grid-cols-3">
            {PLANS.map((p) => (
              <div
                key={p.title}
                className={`grid content-start gap-2 rounded-xl border bg-surface p-6 ${p.primary ? 'border-line-strong' : 'border-line'}`}
              >
                <h3 className="text-lg font-medium">{p.title}</h3>
                <p className="text-sm text-muted">{p.sub}</p>
                <div className="my-3 text-[40px] leading-none font-medium tracking-tight">
                  {p.price} <span className="text-sm tracking-normal text-muted">{p.unit}</span>
                </div>
                <ul className="mb-3 text-sm leading-7 text-muted">
                  {p.items.map((i) => (
                    <li key={i} className="flex items-center gap-2">
                      <span className="size-1 rounded-full bg-faint" />
                      {i}
                    </li>
                  ))}
                </ul>
                <Pill href={p.href} kind={p.primary ? 'solid' : 'ghost'}>
                  {p.cta}
                </Pill>
              </div>
            ))}
          </div>
        </section>
      </main>

      <footer className="border-t border-line bg-chrome">
        <div className="mx-auto max-w-[1200px] px-6 md:px-8">
          <div className="grid grid-cols-2 gap-6 pt-10 pb-[30px] text-sm text-muted md:grid-cols-[2fr_repeat(3,1fr)]">
            <div className="col-span-2 md:col-span-1">
              <div className="mb-2.5">
                <Logo />
              </div>
              a coding agent that opens PRs once your tests pass.
            </div>
            {[
              [
                'product',
                [
                  ['how it works', '#how'],
                  ['evals', '#evals'],
                  ['sign in', '/login'],
                ],
              ],
              [
                'run it',
                [
                  ['local setup', `${REPO}#running-it-locally`],
                  ['deploy runbook', `${REPO}/blob/main/docs/deploy.md`],
                  ['github app', `${REPO}/tree/main/packages/github`],
                ],
              ],
              [
                'source',
                [
                  ['github', REPO],
                  ['decisions', `${REPO}/tree/main/docs/decisions`],
                  ['design', `${REPO}/blob/main/DESIGN.md`],
                ],
              ],
            ].map(([head, links]) => (
              <div key={head as string} className="grid content-start gap-1">
                <b className="mb-1.5 font-medium text-fg">{head as string}</b>
                {(links as [string, string][]).map(([l, h]) => (
                  <a key={l} href={h} className="transition hover:text-fg">
                    {l}
                  </a>
                ))}
              </div>
            ))}
          </div>
          <div className="border-t border-line pt-[18px] pb-8 font-mono text-xs text-faint">
            every chat, number and PR on this page is a sample.
          </div>
        </div>
      </footer>
    </div>
  );
}
