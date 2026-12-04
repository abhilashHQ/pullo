import type { Metadata } from 'next';
import Link from 'next/link';
import type { ReactNode } from 'react';
import {
  BigNumber,
  CartonFill,
  Models,
  NetCut,
  Race,
  StreamLog,
} from '@/components/landing/bento-anims';
import { DemoApp } from '@/components/landing/demo-app';
import { FenceWalk } from '@/components/landing/fence-walk';
import { MeadowBackdrop } from '@/components/landing/meadow-backdrop';
import { Statement } from '@/components/landing/statement';
import { Logo } from '@/components/logo';
import { AnimatedChick } from '@/components/pixel/animated-chick';
import { Chick, Sprite } from '@/components/pixel/pixel';
import { Scene } from '@/components/pixel/scene';
import { ThemeToggle } from '@/components/theme-toggle';
import type { SceneName } from '@/lib/pixel/scenes';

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
    solid: 'bg-fg text-bg hover:opacity-90',
    ghost: 'border border-line-strong hover:bg-surface-2',
    mono: 'border border-line bg-surface-2 font-mono text-[13px] text-muted',
  }[kind];
  return (
    <Link
      href={href}
      className={`inline-flex items-center justify-center gap-2 rounded-full px-[18px] py-2.5 text-sm font-medium whitespace-nowrap transition ${look} ${className}`}
    >
      {children}
    </Link>
  );
}

function Split({ title, children }: { title: ReactNode; children: ReactNode }) {
  return (
    <div className="mb-11 grid grid-cols-1 items-end gap-4 md:grid-cols-2 md:gap-12">
      <h2 className="text-[40px] leading-none font-medium tracking-[-0.05em] md:text-[60px]">
        {title}
      </h2>
      <p className="text-[17px] leading-[1.75] text-muted">{children}</p>
    </div>
  );
}

function Tile({
  span,
  title,
  body,
  children,
}: {
  span: string;
  title: string;
  body: string;
  children: ReactNode;
}) {
  return (
    <div
      className={`relative flex min-h-[300px] flex-col gap-3.5 overflow-hidden rounded-3xl border border-line bg-surface p-[22px] ${span}`}
    >
      <div className="relative grid min-h-[150px] flex-1 place-items-center overflow-hidden rounded-2xl border border-line bg-bg">
        {children}
      </div>
      <h3 className="text-xl leading-[1.2] font-medium tracking-[-0.03em]">{title}</h3>
      <p className="text-[14.5px] leading-[1.6] text-muted">{body}</p>
    </div>
  );
}

const PLANS: {
  scene: SceneName;
  title: string;
  sub: string;
  price: string;
  unit: string;
  items: string[];
  cta: string;
  href: string;
  primary?: boolean;
  sleeper?: boolean;
}[] = [
  {
    scene: 'mini-night',
    title: 'on your laptop',
    sub: 'docker, node and a free model key.',
    price: '$0',
    unit: 'forever',
    items: ['every feature', 'neon free tier + gemini key', 'sleeps when your laptop does'],
    cta: 'read the setup',
    href: `${REPO}#running-it-locally`,
    sleeper: true,
  },
  {
    scene: 'mini-dusk',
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
    scene: 'mini-day',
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
    <div className="h-full w-full overflow-x-hidden overflow-y-auto">
      <nav className="sticky top-3.5 z-50 mx-auto mt-3.5 max-w-[1200px] px-4 md:px-8">
        <div className="flex items-center justify-between rounded-full border border-line bg-[var(--nav-bg)] py-2.5 pr-2.5 pl-[18px] backdrop-blur-md">
          <Link href="/" aria-label="pullo home">
            <Logo />
          </Link>
          <div className="flex items-center gap-6 text-sm text-muted">
            <a href="#how" className="hidden transition hover:text-fg md:inline">
              how it works
            </a>
            <a href="#evals" className="hidden transition hover:text-fg md:inline">
              evals
            </a>
            <a
              href={`${REPO}/tree/main/docs`}
              className="hidden transition hover:text-fg md:inline"
            >
              docs
            </a>
            <a href={REPO} className="hidden transition hover:text-fg md:inline">
              github
            </a>
            <ThemeToggle />
            <Pill href="/login" className="px-4 py-2">
              sign in
            </Pill>
          </div>
        </div>
      </nav>

      <header className="relative z-[2] mx-auto max-w-[1200px] px-6 pt-20 text-center md:px-8 md:pt-24">
        <div className="inline-flex items-center gap-1.5 rounded-full border border-line-strong py-[5px] pr-1.5 pl-3.5 text-[13px] text-muted">
          runs on
          {['claude', 'gpt', 'gemini', 'openrouter'].map((m) => (
            <span
              key={m}
              className="hidden rounded-full bg-surface-2 px-2.5 py-0.5 font-mono text-xs text-fg first:inline sm:inline"
            >
              {m}
            </span>
          ))}
        </div>
        <h1 className="mt-7 mb-6 text-[52px] leading-[0.96] font-medium tracking-[-0.058em] md:text-[104px]">
          point{' '}
          <AnimatedChick
            pose="idle"
            title="pullo"
            className="inline-block size-[0.82em] align-[-0.06em]"
          />{' '}
          at a repo.
          <br />
          get a PR back.
        </h1>
        <p className="mx-auto max-w-[620px] text-lg leading-[1.8] text-muted">
          a coding agent that works in its own sealed sandbox, reruns your tests with{' '}
          <code className="rounded-[7px] bg-surface-2 px-[7px] py-0.5 font-mono text-[15px] text-fg">
            only its diff
          </code>{' '}
          applied, and opens the pull request once they pass.
        </p>
        <div className="mt-8 flex flex-wrap justify-center gap-2.5">
          <Pill href="/chat">start a chat</Pill>
          <Pill href={REPO} kind="mono">
            $ <b className="font-medium text-fg">git clone</b> abhilash2429/pullo
          </Pill>
        </div>
        <p className="mt-3.5 text-[13px] text-faint">
          free to self-host. bring your own model key.
        </p>
      </header>

      <section className="relative mt-6 h-[760px] lg:h-[900px]">
        <MeadowBackdrop className="absolute inset-0" />
        <div className="absolute top-[150px] left-1/2 z-[4] w-[min(1120px,calc(100%-32px))] -translate-x-1/2 lg:top-[230px]">
          <DemoApp />
        </div>
      </section>

      <main className="mx-auto max-w-[1200px] px-6 md:px-8">
        <section className="pt-24 md:pt-36">
          <Statement />
        </section>

        <section id="how" className="scroll-mt-24 pt-24 md:pt-36">
          <Split
            title={
              <>
                every turn walks
                <br />
                the same fence.
              </>
            }
          >
            clone, seal the box, work, verify, ship. the chick only reaches the mailbox if your own
            tests pass in a fresh sandbox with nothing but its diff applied. scroll to walk it.
          </Split>
          <FenceWalk />
        </section>

        <section className="pt-24 md:pt-36">
          <Split
            title={
              <>
                built so you can
                <br />
                trust the PR.
              </>
            }
          >
            the boring guarantees, drawn honestly. every tile shows what the product actually does.
          </Split>
          <div className="grid grid-cols-1 gap-3.5 lg:grid-cols-6">
            <Tile
              span="lg:col-span-3"
              title="tests have the final say."
              body="your tests rerun in a clean box with only the diff applied. one red egg and nothing gets committed or published."
            >
              <CartonFill />
            </Tile>
            <Tile
              span="lg:col-span-3"
              title="a sealed box per chat."
              body="deps install with network, then the cable gets cut. the agent works offline, unprivileged, with memory, processes and disk capped."
            >
              <NetCut />
            </Tile>
            <Tile
              span="lg:col-span-2"
              title="follow-ups in about a second."
              body="installed deps become copy-on-write layers and the chat keeps its box. 639 MB of node_modules, 55s down to ~1s."
            >
              <Race />
            </Tile>
            <Tile
              span="lg:col-span-2"
              title="watch every step."
              body="the reply streams as the model writes it. every tool call shows up live and each turn is saved as a trace."
            >
              <StreamLog />
            </Tile>
            <Tile
              span="lg:col-span-2"
              title="any model you pay for."
              body="anthropic, openai, gemini or openrouter. bring your own key. finds code with grep, glob and reading files, no index."
            >
              <Models />
            </Tile>
            <Tile
              span="lg:col-span-4"
              title="ships as its own bot."
              body="a GitHub App pushes the branch with short-lived tokens scoped to one repo. they never enter the sandbox. later commits land on the same PR."
            >
              <div className="w-[92%] rounded-[14px] border border-line-strong bg-surface p-3.5 text-[13.5px] leading-normal">
                <div className="text-[15px] font-medium">
                  fix lru eviction on get() <span className="font-normal text-faint">#12</span>
                </div>
                <div className="mt-1 mb-2.5 flex flex-wrap items-center gap-1.5 text-[12.5px] text-muted">
                  <span className="rounded-full bg-ok px-2 py-0.5 text-[11.5px] font-semibold text-white">
                    open
                  </span>
                  <Sprite name="head" size={16} />
                  <b className="font-medium text-fg">pullo[bot]</b> wants to merge 2 commits into{' '}
                  <code className="font-mono">main</code> from{' '}
                  <code className="font-mono">pullo/fix-lru-eviction</code>
                </div>
                <div className="font-mono text-[12.5px] leading-[1.9] text-muted">
                  {[
                    'verified in a clean sandbox · 14/14',
                    'no secrets, no workflow edits',
                    'commit message drafted, edited by you',
                  ].map((l) => (
                    <div key={l}>
                      <span className="text-ok">✓</span> {l}
                    </div>
                  ))}
                </div>
              </div>
            </Tile>
            <Tile
              span="lg:col-span-2"
              title="ask without edits."
              body="questions run read-only. the eval caught the agent editing a test to answer a question, so ask mode exists."
            >
              <div className="grid justify-items-center gap-2">
                <AnimatedChick pose="eat" size={104} />
                <span className="font-mono text-xs tracking-[0.04em] text-muted">
                  ask mode: read-only
                </span>
              </div>
            </Tile>
          </div>
        </section>

        <section id="evals" className="scroll-mt-24 pt-24 md:pt-36">
          <Split
            title={
              <>
                measured on
                <br />
                every change.
              </>
            }
          >
            17 tasks in the real sandbox: questions, bug fixes, features, follow-ups, and traps
            where the right move is to change nothing. graded by code, including hidden tests the
            agent never saw.
          </Split>
          <div className="grid grid-cols-1 gap-3.5 lg:grid-cols-[1.3fr_1fr]">
            <div className="grid gap-[18px] rounded-[28px] border border-line bg-surface p-[30px]">
              <BigNumber text="94%" />
              <p className="font-mono text-xs tracking-[0.04em] text-muted">
                of runs pass · 32/34 · gemini-3.1-flash-lite · two runs per task
              </p>
            </div>
            <div className="grid gap-3.5">
              {[
                ['$0.005', 'per task at list price, 23s median'],
                [
                  '16/16',
                  'question-style tasks in ask mode, against 12 to 14 in code mode, at about half the tokens',
                ],
                ['0', 'replies claiming changes that were never made'],
              ].map(([n, d]) => (
                <div key={n} className="rounded-3xl border border-line bg-surface p-[22px]">
                  <b className="block text-[34px] font-medium tracking-[-0.04em]">{n}</b>
                  <span className="text-sm text-muted">{d}</span>
                </div>
              ))}
            </div>
          </div>
          <p className="mt-3.5 font-mono text-xs text-faint">
            numbers from weft&apos;s eval runs before the fork. we rerun them on every agent change.
          </p>
        </section>

        <section className="pt-24 md:pt-36">
          <Split
            title={
              <>
                run it where
                <br />
                you want.
              </>
            }
          >
            it&apos;s open source. your laptop, one small VM, or later, ours.
          </Split>
          <div className="grid grid-cols-1 gap-3.5 pt-8 lg:grid-cols-3">
            {PLANS.map((p) => (
              <div
                key={p.title}
                className="relative rounded-[28px] border border-line bg-surface px-2.5 pt-2.5 pb-6"
              >
                {p.sleeper && (
                  <div className="absolute -top-[34px] left-6 z-[3]">
                    <Chick pose="sleep" size={64} />
                    <span className="zz top-[-6px] left-[46px]">z</span>
                    <span className="zz top-[-14px] left-[54px] [animation-delay:.8s]">z</span>
                  </div>
                )}
                <div className="relative h-[150px] overflow-hidden rounded-[20px]">
                  <Scene light={p.scene} className="absolute inset-0" />
                </div>
                <div className="grid gap-2 px-3.5 pt-[18px]">
                  <h3 className="text-[22px] font-medium tracking-[-0.03em]">{p.title}</h3>
                  <p className="text-sm text-muted">{p.sub}</p>
                  <div className="my-2 text-[46px] leading-none font-medium tracking-[-0.05em]">
                    {p.price} <span className="text-sm tracking-normal text-muted">{p.unit}</span>
                  </div>
                  <ul className="text-sm leading-[1.9] text-muted">
                    {p.items.map((i) => (
                      <li key={i} className="flex items-center gap-2">
                        <span className="size-1.5 bg-yolk" />
                        {i}
                      </li>
                    ))}
                  </ul>
                  <Pill href={p.href} kind={p.primary ? 'solid' : 'ghost'} className="mt-3">
                    {p.cta}
                  </Pill>
                </div>
              </div>
            ))}
          </div>
        </section>
      </main>

      <section className="relative mt-40 h-[560px] md:h-[640px]">
        <Scene light="sunrise" parallax className="absolute inset-0" />
        <div className="absolute inset-0 z-[4] grid content-center justify-items-center gap-[18px] px-6 pb-[120px] text-center">
          <h2 className="text-[52px] leading-[0.98] font-medium tracking-[-0.058em] text-white [text-shadow:0_2px_0_rgb(0_0_0/0.08)] md:text-[96px]">
            ship it by morning.
          </h2>
          <p className="text-lg font-medium text-[#0f2a63]">
            hand it the bug tonight. wake up to a PR with green tests.
          </p>
          <div className="mt-1.5 flex flex-wrap justify-center gap-2.5">
            <Link
              href="/chat"
              className="rounded-full bg-[#141417] px-[18px] py-2.5 text-sm font-medium text-white transition hover:opacity-90"
            >
              start a chat
            </Link>
            <a
              href={REPO}
              className="rounded-full bg-white/90 px-[18px] py-2.5 text-sm font-medium text-[#141417] transition hover:bg-white"
            >
              star on github
            </a>
          </div>
        </div>
        {(['idle', 'done', 'work', 'eat'] as const).map((pose, i) => (
          <div
            key={pose}
            className="bob absolute z-[4]"
            style={{
              bottom: 46 + (i % 2) * 10,
              left: `${12 + i * 21}%`,
              animationDelay: `${i * 0.3}s`,
            }}
          >
            <AnimatedChick pose={pose} className="size-12 md:size-[72px]" />
          </div>
        ))}
      </section>

      <footer className="bg-foot">
        <div className="mx-auto max-w-[1200px] px-6 md:px-8">
          <div className="grid grid-cols-2 gap-6 pt-10 pb-[30px] text-sm text-muted md:grid-cols-[2fr_repeat(3,1fr)]">
            <div className="col-span-2 md:col-span-1">
              <div className="mb-2.5">
                <Logo />
              </div>
              a coding agent that hatches PRs.
              <br />
              forked from{' '}
              <a
                href="https://github.com/avichal-08/weft"
                className="underline decoration-line-strong underline-offset-4 hover:text-fg"
              >
                weft
              </a>{' '}
              by avichal-08.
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
            made at night. every chat, number and PR on this page is a sample.
          </div>
        </div>
      </footer>
    </div>
  );
}
