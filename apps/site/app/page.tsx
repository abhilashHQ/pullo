import type { ReactNode } from 'react';
import { FenceWalk } from '@/components/landing/fence-walk';
import { MeadowBackdrop } from '@/components/landing/meadow-backdrop';
import { Logo } from '@/components/logo';
import { AnimatedChick } from '@/components/pixel/animated-chick';
import { Prop } from '@/components/pixel/pixel';
import { Scene } from '@/components/pixel/scene';
import { ThemeToggle } from '@/components/theme-toggle';

const REPO = 'https://github.com/abhilashHQ/pullo';
const BRANCH = `${REPO}/tree/phase-4/tenancy`;
const ADR_0018 = `${REPO}/blob/phase-4/tenancy/docs/decisions/0018-tenancy-and-fair-queueing.md`;
const WEFT = 'https://github.com/avichal-08/weft';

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
    <a
      href={href}
      className={`inline-flex items-center justify-center gap-2 rounded-full px-[18px] py-2.5 text-sm font-medium whitespace-nowrap transition ${look} ${className}`}
    >
      {children}
    </a>
  );
}

function Split({ title, children }: { title: ReactNode; children: ReactNode }) {
  return (
    <div className="mb-11 grid grid-cols-1 items-end gap-4 md:grid-cols-2 md:gap-12">
      <h2 className="text-[40px] leading-none font-medium tracking-[-0.05em] md:text-[60px]">
        {title}
      </h2>
      <div className="text-[17px] leading-[1.75] text-muted">{children}</div>
    </div>
  );
}

function Code({ children }: { children: ReactNode }) {
  return (
    <code className="rounded-[7px] bg-surface-2 px-[6px] py-0.5 font-mono text-[0.88em] text-fg">
      {children}
    </code>
  );
}

function Frame({
  src,
  alt,
  size: [width, height],
  eager,
}: {
  src: string;
  alt: string;
  size: [number, number];
  eager?: boolean;
}) {
  return (
    <div className="overflow-hidden rounded-[20px] border border-line-strong bg-surface shadow-card">
      <div className="flex items-center gap-1.5 border-b border-line px-4 py-2.5">
        {[0, 1, 2].map((i) => (
          <span key={i} className="size-2.5 rounded-full bg-surface-4" />
        ))}
      </div>
      {/* eslint-disable-next-line @next/next/no-img-element -- animated GIF, served as is */}
      <img
        src={src}
        alt={alt}
        width={width}
        height={height}
        loading={eager ? 'eager' : 'lazy'}
        className="block h-auto w-full"
      />
    </div>
  );
}

const MODES: { id: string; label: string; detail: string; waits: string }[] = [
  {
    id: 'plan',
    label: 'plan',
    detail: 'read-only tools. it answers and plans, nothing in the repo changes.',
    waits: 'never',
  },
  {
    id: 'confirm',
    label: 'ask before acting',
    detail: 'every edit and every command stops on an approval card until you decide.',
    waits: 'edits and commands',
  },
  {
    id: 'edits',
    label: 'accept edits',
    detail: 'file edits go straight through, shell commands still wait for you.',
    waits: 'commands',
  },
  {
    id: 'auto',
    label: 'auto',
    detail: 'nothing waits. the sandbox is the only fence.',
    waits: 'never',
  },
];

const SCHED: { title: string; body: ReactNode; files: string[] }[] = [
  {
    title: 'tenants and api keys',
    body: (
      <>
        a tenant is an org with a weight and two optional quotas. every API call resolves{' '}
        <Code>Authorization: Bearer</Code> to a tenant through a hashed key, and every query is
        scoped to it. a foreign id is a 404. GitHub App installations are bound to tenants so one
        tenant can&apos;t clone another&apos;s private repo.
      </>
    ),
    files: ['packages/db/src/tenants.ts', 'apps/api/src/app.ts', 'apps/api/test/tenancy.test.ts'],
  },
  {
    title: 'postgres is the run queue',
    body: (
      <>
        runs moved off BullMQ. workers run a claim loop with N slots, woken by{' '}
        <Code>LISTEN/NOTIFY</Code> on a direct connection with a 2 s poll as backup. a claim is one
        transaction under an advisory lock, picking the run with <Code>FOR UPDATE SKIP LOCKED</Code>
        . an expired lease is claimable, so a dead worker&apos;s run is taken over by the same
        claim.
      </>
    ),
    files: [
      'packages/db/src/claim.ts',
      'apps/worker/src/claim-loop.ts',
      'apps/worker/src/listen.ts',
    ],
  },
  {
    title: 'start-time fair queueing',
    body: (
      <>
        each tenant has a virtual time. the claim picks the lowest one, charges the estimated
        service time over the tenant&apos;s weight, and corrects it when the attempt settles. a
        floor that only moves forward stops idle tenants from banking time and bursting later.{' '}
        <Code>SCHED_POLICY=fifo|sfq</Code> switches it on the same binary.
      </>
    ),
    files: ['packages/db/src/claim.ts', 'packages/db/src/scheduling.ts'],
  },
  {
    title: 'quotas',
    body: (
      <>
        <Code>max_running</Code> is enforced at claim. <Code>max_queued</Code> is enforced at create
        under a tenant row lock, so two racing creates can&apos;t both slip in. over the cap is a
        429 with a <Code>Retry-After</Code> sized from the tenant&apos;s backlog.
      </>
    ),
    files: [
      'packages/db/src/scheduling.ts',
      'apps/api/src/app.ts',
      'packages/db/test/contention.int.test.ts',
    ],
  },
  {
    title: 'fleet sized per tenant cap',
    body: (
      <>
        the autoscaler that sizes the spot fleet now counts demand per tenant, clipped to each
        tenant&apos;s <Code>max_running</Code>, so a capped tenant&apos;s backlog can&apos;t buy
        hosts it will never use. expired leases count as backlog, not as busy.
      </>
    ),
    files: ['apps/fleet/src/demand.ts', 'apps/fleet/src/plan.ts'],
  },
  {
    title: 'noisy-neighbour load harness',
    body: (
      <>
        <Code>load.ts --tenants A:0.6@0-1000,B:0.1@60-1000 --policy sfq</Code> replays seeded
        Poisson arrivals per tenant, each on its own key, and reports wait percentiles per tenant
        and claim latency. the pass criteria are written down before the run.
      </>
    ),
    files: ['apps/worker/scripts/load.ts', 'apps/worker/scripts/lib/stats.ts'],
  },
];

const FROM_WEFT = [
  'the locked-down docker sandbox per chat',
  'rerunning tests in a clean box with only the diff applied',
  'publishing as a GitHub App with repo-scoped tokens',
  'copy-on-write dependency layers for fast follow-ups',
  'the eval suite',
];

export default function Landing() {
  return (
    <div className="overflow-x-hidden">
      <nav className="sticky top-3.5 z-50 mx-auto mt-3.5 max-w-[1200px] px-4 md:px-8">
        <div className="flex items-center justify-between rounded-full border border-line bg-[var(--nav-bg)] py-2.5 pr-2.5 pl-[18px] backdrop-blur-md">
          <a href="#top" aria-label="pullo home">
            <Logo />
          </a>
          <div className="flex items-center gap-6 text-sm text-muted">
            <a href="#demo" className="hidden transition hover:text-fg md:inline">
              demo
            </a>
            <a href="#modes" className="hidden transition hover:text-fg md:inline">
              modes
            </a>
            <a href="#codex" className="hidden transition hover:text-fg md:inline">
              codex
            </a>
            <a href="#scheduling" className="hidden transition hover:text-fg md:inline">
              scheduling
            </a>
            <ThemeToggle />
            <Pill href={REPO} className="px-4 py-2">
              github
            </Pill>
          </div>
        </div>
      </nav>

      <header
        id="top"
        className="relative z-[2] mx-auto max-w-[1200px] px-6 pt-20 text-center md:px-8 md:pt-24"
      >
        <div className="inline-flex items-center gap-1.5 rounded-full border border-line-strong py-[5px] pr-3.5 pl-3.5 text-[13px] text-muted">
          a fork of{' '}
          <a href={WEFT} className="font-mono text-xs text-fg underline underline-offset-2">
            avichal-08/weft
          </a>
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
        <p className="mx-auto max-w-[640px] text-lg leading-[1.8] text-muted">
          a coding agent that lives in the cloud. point it at a GitHub repo, ask for a fix or a
          feature in chat, watch it work in its own sandbox, and get the result back as a pull
          request.
        </p>
        <div className="mt-8 flex flex-wrap justify-center gap-2.5">
          <Pill href="#demo">watch it work</Pill>
          <Pill href={REPO} kind="mono">
            $ <b className="font-medium text-fg">git clone</b> abhilashHQ/pullo
          </Pill>
        </div>
        <p className="mt-3.5 text-[13px] text-faint">
          typescript monorepo. next.js, express, postgres, redis, docker.
        </p>
      </header>

      <section id="demo" className="relative mt-6 scroll-mt-24">
        <MeadowBackdrop className="absolute inset-0" />
        <div className="relative z-[4] mx-auto w-[min(1120px,calc(100%-32px))] pt-[120px] pb-[160px] lg:pt-[180px]">
          <Frame
            src="/media/pullo-demo.gif"
            alt="pullo working through a chat: picking a repo, streaming tool calls, opening a pull request"
            size={[960, 543]}
            eager
          />
        </div>
      </section>

      <main className="mx-auto max-w-[1200px] px-6 md:px-8">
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
            <p>
              clone, seal the box, work, verify, ship. this pipeline, the sandbox and the clean-box
              test rerun come from{' '}
              <a href={WEFT} className="text-fg underline underline-offset-2">
                weft
              </a>
              . scroll to walk it.
            </p>
          </Split>
          <FenceWalk />
        </section>

        <section id="modes" className="scroll-mt-24 pt-24 md:pt-36">
          <Split
            title={
              <>
                you decide what
                <br />
                waits for you.
              </>
            }
          >
            <p>
              four permission modes, picked per message. when a call needs approval the run parks as{' '}
              <Code>waiting</Code>, the worker is freed, and an approval card shows the exact edit
              or command. your decision puts the run back in the queue and any worker resumes it.
            </p>
          </Split>
          <div className="grid grid-cols-1 gap-3.5 lg:grid-cols-[1.4fr_1fr]">
            <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-2">
              {MODES.map((m) => (
                <div key={m.id} className="rounded-3xl border border-line bg-surface p-[22px]">
                  <div className="flex items-center justify-between">
                    <h3 className="text-xl font-medium tracking-[-0.03em]">{m.label}</h3>
                    <span className="font-mono text-xs text-faint">{m.id}</span>
                  </div>
                  <p className="mt-2 text-[14.5px] leading-[1.6] text-muted">{m.detail}</p>
                  <p className="mt-3 font-mono text-xs text-faint">waits on: {m.waits}</p>
                </div>
              ))}
            </div>
            <div className="grid content-center gap-4 rounded-[28px] border border-line bg-surface-2 p-[22px]">
              <div className="flex items-center gap-3">
                <AnimatedChick pose="wait" size={56} />
                <div className="text-sm">
                  <div className="flex items-center gap-2 font-medium">
                    <span className="size-2 rounded-full bg-warn" /> needs you
                  </div>
                  <div className="font-mono text-xs text-muted">turn 3 · ask before acting</div>
                </div>
              </div>
              <div className="rounded-2xl border border-line-strong bg-surface p-4">
                <div className="font-mono text-xs text-faint">run_command</div>
                <pre className="mt-2 overflow-x-auto rounded-xl bg-surface-2 p-3 font-mono text-[13px] leading-relaxed">
                  npm test -- src/cache.test.js
                </pre>
                <div className="mt-3 flex gap-2">
                  <span className="rounded-full bg-fg px-4 py-1.5 text-[13px] font-medium text-bg">
                    approve
                  </span>
                  <span className="rounded-full border border-line-strong px-4 py-1.5 text-[13px] font-medium">
                    deny
                  </span>
                </div>
              </div>
              <p className="font-mono text-xs text-faint">a sample card, drawn for this page.</p>
            </div>
          </div>
        </section>

        <section id="codex" className="scroll-mt-24 pt-24 md:pt-36">
          <Split
            title={
              <>
                codex as a
                <br />
                second runtime.
              </>
            }
          >
            <p>
              pick ChatGPT and the turn runs <Code>codex exec --json</Code> headless inside the same
              sandbox instead of pullo&apos;s own loop. its JSON events are translated into
              pullo&apos;s agent events, so the work log looks the same. the host&apos;s Codex login
              and the network go into the box for that phase only and are taken out when that phase
              ends. Codex can&apos;t pause for approvals, so with it only plan and auto are offered.
            </p>
          </Split>
          <Frame
            src="/media/codex-run.gif"
            alt="a pullo turn running on the Codex runtime"
            size={[1479, 812]}
          />
        </section>

        <section id="scheduling" className="scroll-mt-24 pt-24 md:pt-36">
          <Split
            title={
              <>
                many tenants,
                <br />
                one fleet.
              </>
            }
          >
            <p>
              the newest work, on the{' '}
              <a href={BRANCH} className="text-fg underline underline-offset-2">
                phase-4/tenancy
              </a>{' '}
              branch: several tenants share one sandbox fleet, and one tenant&apos;s burst
              can&apos;t starve the others. the design and the alternatives that lost are in{' '}
              <a href={ADR_0018} className="text-fg underline underline-offset-2">
                ADR 0018
              </a>
              .
            </p>
          </Split>
          <div className="grid grid-cols-1 gap-3.5 md:grid-cols-2 lg:grid-cols-3">
            {SCHED.map((s) => (
              <div
                key={s.title}
                className="flex flex-col gap-3 rounded-3xl border border-line bg-surface p-[22px]"
              >
                <h3 className="text-xl leading-[1.2] font-medium tracking-[-0.03em]">{s.title}</h3>
                <p className="flex-1 text-[14.5px] leading-[1.65] text-muted">{s.body}</p>
                <div className="grid gap-0.5 border-t border-line pt-3 font-mono text-[11.5px] text-faint">
                  {s.files.map((f) => (
                    <a
                      key={f}
                      href={`${REPO}/blob/phase-4/tenancy/${f}`}
                      className="truncate transition hover:text-fg"
                    >
                      {f}
                    </a>
                  ))}
                </div>
              </div>
            ))}
          </div>
          <div className="mt-3.5 flex flex-wrap items-center gap-4 rounded-3xl border border-line bg-surface-2 p-[22px]">
            <Prop name="carton" className="size-14" />
            <p className="max-w-[820px] text-[14.5px] leading-[1.65] text-muted">
              status: the code is in and tested, including contention tests on real Postgres in CI.
              the noisy-neighbour experiment (FIFO against SFQ, three seeds each) hasn&apos;t run
              yet, so there are no fairness numbers here. they go into ADR 0018 when it does.
            </p>
          </div>
        </section>

        <section id="credits" className="scroll-mt-24 pt-24 md:pt-36">
          <div className="grid grid-cols-1 gap-8 rounded-[28px] border border-line bg-surface p-[30px] md:grid-cols-2">
            <div>
              <h2 className="text-[32px] leading-none font-medium tracking-[-0.05em] md:text-[40px]">
                built on weft.
              </h2>
              <p className="mt-4 text-[15px] leading-[1.7] text-muted">
                pullo started as a fork of{' '}
                <a href={WEFT} className="text-fg underline underline-offset-2">
                  avichal-08/weft
                </a>
                . the core agent and its infrastructure are weft&apos;s work. pullo adds the
                permission modes, the Codex runtime, settings, migrations and tests, and the
                multi-tenant scheduling above.
              </p>
            </div>
            <div>
              <div className="font-mono text-xs tracking-[0.04em] text-faint">from weft</div>
              <ul className="mt-3 text-[14.5px] leading-[1.9] text-muted">
                {FROM_WEFT.map((i) => (
                  <li key={i} className="flex items-center gap-2">
                    <span className="size-1.5 bg-yolk" />
                    {i}
                  </li>
                ))}
              </ul>
            </div>
          </div>
        </section>
      </main>

      <section className="relative mt-32 h-[480px] md:h-[560px]">
        <Scene light="sunrise" parallax className="absolute inset-0" />
        <div className="absolute inset-0 z-[4] grid content-center justify-items-center gap-[18px] px-6 pb-[120px] text-center">
          <h2 className="text-[48px] leading-[0.98] font-medium tracking-[-0.058em] text-white [text-shadow:0_2px_0_rgb(0_0_0/0.08)] md:text-[88px]">
            read the code.
          </h2>
          <p className="text-lg font-medium text-[#0f2a63]">
            every decision has an ADR with the alternatives that lost.
          </p>
          <div className="mt-1.5 flex flex-wrap justify-center gap-2.5">
            <a
              href={REPO}
              className="rounded-full bg-[#141417] px-[18px] py-2.5 text-sm font-medium text-white transition hover:opacity-90"
            >
              open on github
            </a>
            <a
              href={`${REPO}/tree/main/docs/decisions`}
              className="rounded-full bg-white/90 px-[18px] py-2.5 text-sm font-medium text-[#141417] transition hover:bg-white"
            >
              decision records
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
        <div className="mx-auto flex max-w-[1200px] flex-wrap items-center justify-between gap-4 px-6 py-8 text-sm text-muted md:px-8">
          <div className="flex items-center gap-4">
            <Logo />
            <span>a coding agent that hatches PRs.</span>
          </div>
          <div className="flex gap-5">
            <a href={REPO} className="transition hover:text-fg">
              github
            </a>
            <a href={`${REPO}/blob/main/docs/architecture.md`} className="transition hover:text-fg">
              architecture
            </a>
            <a href={WEFT} className="transition hover:text-fg">
              weft
            </a>
          </div>
        </div>
      </footer>
    </div>
  );
}
