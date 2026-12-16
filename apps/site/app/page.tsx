import {
  ArrowUpRight,
  Database,
  FileDiff,
  FlaskConical,
  FolderGit2,
  GitPullRequest,
  ListOrdered,
  type LucideIcon,
  Play,
  Route,
  Server,
  ShieldCheck,
} from 'lucide-react';
import Image, { type StaticImageData } from 'next/image';
import { Fragment, type ReactNode } from 'react';
import done from '@/assets/mascot/done.webp';
import failed from '@/assets/mascot/failed.webp';
import hero from '@/assets/mascot/hero.webp';
import idleHead from '@/assets/mascot/idle-head.webp';
import idle from '@/assets/mascot/idle.webp';
import waiting from '@/assets/mascot/waiting.webp';
import working from '@/assets/mascot/working.webp';
import { Motion } from '@/components/motion';
import { Nav } from '@/components/nav';
import { ADR_0018, ADR_0019, ADRS, ARCHITECTURE, EVALS, LINKS, REPO } from '@/lib/links';

const CHIPS: [LucideIcon, string][] = [
  [ShieldCheck, 'gVisor sandbox'],
  [FlaskConical, 'your tests, clean rerun'],
  [FileDiff, 'a diff you can read'],
  [GitPullRequest, 'a real PR on GitHub'],
];

type Token = string | LucideIcon | { serif: string };

const SENTENCE: Token[] = [
  'You hand it a repo',
  FolderGit2,
  'and a task. It seals itself in a box',
  ShieldCheck,
  ', writes the diff',
  FileDiff,
  ', then reruns your own tests',
  FlaskConical,
  'on a clean copy with only that diff. Green? It opens the PR',
  GitPullRequest,
  '. Red? It tells you, and nothing ships.',
  { serif: 'Receipts' },
  'or it didn’t happen.',
];

const STEPS: { icon: LucideIcon; title: string; body: string; ink?: boolean }[] = [
  {
    icon: FolderGit2,
    title: 'Clone the repo',
    body: 'Any repo the vouch GitHub App is installed on. Dependencies install, then the network is cut. It reads before it touches.',
  },
  {
    icon: FileDiff,
    title: 'Write the diff',
    body: 'Small on purpose. Every line shows up in the changes panel before anything ships.',
  },
  {
    icon: FlaskConical,
    title: 'Rerun your tests',
    body: 'Fresh box, your test command, only the diff applied. If it only passes on its own copy, it doesn’t count.',
  },
  {
    icon: GitPullRequest,
    title: 'Open the PR',
    body: 'Hit Create PR and a GitHub App pushes the branch and opens it. Nothing publishes while tests fail. You still click merge.',
    ink: true,
  },
];

const MOODS: {
  dot: string;
  state: string;
  img: StaticImageData;
  alt: string;
  title: string;
  body: string;
}[] = [
  {
    dot: 'idle',
    state: 'idle',
    img: idle,
    alt: 'The builder cloud standing at ease, ready for a task',
    title: 'Off the clock',
    body: 'Tools down. Give it a task.',
  },
  {
    dot: 'run',
    state: 'working',
    img: working,
    alt: 'The builder cloud hard at work with its wrench',
    title: 'On the job',
    body: 'Reading, editing and running things inside the box.',
  },
  {
    dot: 'wait',
    state: 'needs you',
    img: waiting,
    alt: 'The builder cloud holding up a question mark sign',
    title: 'Hand up',
    body: 'In ask before acting, it stops before an edit or a command. Approve, allow for the turn, or deny.',
  },
  {
    dot: 'ok',
    state: 'verified',
    img: done,
    alt: 'The builder cloud cheering next to a green check',
    title: 'Signed off',
    body: 'Tests pass on a clean rerun. The PR is one click away.',
  },
  {
    dot: 'bad',
    state: 'failed',
    img: failed,
    alt: 'The builder cloud gray and rained on, next to a red cross',
    title: 'Dented hat',
    body: 'Tests still fail. It says so and shows you why.',
  },
];

const STATS: {
  look?: 'ink' | 'accent';
  icon: LucideIcon;
  adr: [string, string];
  big: string;
  unit: string;
  title: string;
  body: string;
}[] = [
  {
    look: 'ink',
    icon: ListOrdered,
    adr: ['ADR 0018', ADR_0018],
    big: '23-35',
    unit: '×',
    title: 'Lower p95 wait for a light tenant',
    body: 'Start-time fair queueing against FIFO while a heavy tenant floods the fleet, at 0.98-0.99 utilization.',
  },
  {
    icon: Route,
    adr: ['ADR 0019', ADR_0019],
    big: '100',
    unit: '%',
    title: 'Turns that survived an outage',
    body: 'Gateway failover kept every turn alive through 120 s of 503s and 120 s fully down. Without the gateway, about 30% made it.',
  },
  {
    icon: Server,
    adr: ['ADR 0019', ADR_0019],
    big: '0.06',
    unit: 'pp',
    title: 'Fair share drift across replicas',
    body: 'Tenant shares of model calls moved at most 0.06 percentage points going from one gateway replica to two.',
  },
  {
    look: 'accent',
    icon: Database,
    adr: ['ADR 0018', ADR_0018],
    big: '<30',
    unit: 'ms p99',
    title: 'To claim a run from Postgres',
    body: 'The fair queue lives in Postgres. Claims stayed under 30 ms p99 and cost no throughput.',
  },
];

const FLOW: [LucideIcon, string][] = [
  [FolderGit2, 'clone'],
  [FileDiff, 'edit'],
  [FlaskConical, 'verify'],
  [GitPullRequest, 'pr'],
];

const PIPE: [LucideIcon, string, string][] = [
  [ListOrdered, 'Run queue', 'fair share per tenant'],
  [Database, 'Step journal', 'postgres, append only'],
  [Server, 'Sandbox fleet', 'gVisor on spot'],
  [Route, 'LLM gateway', 'failover and budgets'],
];

function Head({
  eyebrow,
  title,
  soft,
  children,
}: {
  eyebrow: string;
  title: string;
  soft: string;
  children?: ReactNode;
}) {
  return (
    <div className="sec-head">
      <div>
        <span className="eyebrow">{eyebrow}</span>
        <h2 className="h1">
          {title}
          <br />
          <span className="soft">{soft}</span>
        </h2>
      </div>
      {children}
    </div>
  );
}

type Unit =
  | { kind: 'word'; text: string }
  | { kind: 'serif'; text: string }
  | { kind: 'icon'; Icon: LucideIcon };

const UNITS: Unit[] = SENTENCE.flatMap((t): Unit[] => {
  if (typeof t === 'string') return t.split(/\s+/).map((text) => ({ kind: 'word', text }));
  if ('serif' in t) return [{ kind: 'serif', text: t.serif }];
  return [{ kind: 'icon', Icon: t }];
});

function Reveal() {
  return (
    <p data-reveal>
      {UNITS.map((u, n) => {
        const gap = n > 0 && !(u.kind === 'word' && /^[.,]/.test(u.text)) ? ' ' : '';
        if (u.kind === 'icon') {
          return (
            <span key={n}>
              {gap}
              <span data-u className="ico" aria-hidden>
                <u.Icon />
              </span>
            </span>
          );
        }
        return (
          <span key={n}>
            {gap}
            <span data-u className={u.kind === 'serif' ? 'w serif' : 'w'}>
              {u.text}
            </span>
          </span>
        );
      })}
    </p>
  );
}

export default function Landing() {
  return (
    <>
      <Motion />
      <Nav />

      <main id="top">
        <section className="hero" aria-labelledby="hero-title">
          <div className="wrap">
            <a className="hero-tag" href={ADR_0019}>
              <b>new</b>
              <span>an LLM gateway with failover and budgets</span>
            </a>
            <h1 className="display" id="hero-title">
              <span className="line">
                Point it at a repo
                <span className="head-tile">
                  <Image src={idleHead} alt="" width={80} height={80} priority />
                </span>
              </span>
              <span className="line soft">
                get a PR it’ll <span className="serif">vouch</span> for
              </span>
            </h1>
            <p className="lead">
              vouch is a coding agent that works in a sealed gVisor sandbox, reruns your repo’s own
              tests on a clean copy with only its diff applied, then opens the PR. If the tests
              fail, it says so. No “should work now”.
            </p>
            <ul className="chips">
              {CHIPS.map(([Icon, label]) => (
                <li key={label} className="chip">
                  <span className="tile">
                    <Icon size={14} aria-hidden />
                  </span>
                  {label}
                </li>
              ))}
            </ul>
            <div className="ctas">
              <a className="btn ink lg" href={REPO}>
                Read the code
                <span className="knob">
                  <ArrowUpRight size={14} aria-hidden />
                </span>
              </a>
              <a className="btn white lg" href="#how">
                <span className="knob lead-knob">
                  <Play size={14} aria-hidden />
                </span>
                See how it works
              </a>
            </div>
            <p className="fine">The code is public on GitHub. Run it yourself.</p>
          </div>
          <div className="hero-stage">
            <div className="float-card a" aria-hidden>
              <span className="tile sq md">
                <FlaskConical size={16} />
              </span>
              <div>
                <b>13 of 13 pass</b>
                <span>rerun with only the diff</span>
              </div>
            </div>
            <div className="float-card b" aria-hidden>
              <span className="tile sq md ink">
                <GitPullRequest size={16} />
              </span>
              <div>
                <b>PR #42 opened</b>
                <span>fix: limiter never resets</span>
              </div>
            </div>
            <div className="float-card c" aria-hidden>
              <span className="tile sq md gray">
                <ShieldCheck size={16} />
              </span>
              <div>
                <b>Sealed box</b>
                <span>network cut after install</span>
              </div>
            </div>
            <div className="float-card d" aria-hidden>
              <span className="tile sq md gray">
                <FileDiff size={16} />
              </span>
              <div>
                <b>
                  <span className="plus">+18</span> <span className="minus">−4</span>
                </b>
                <span>3 files, all readable</span>
              </div>
            </div>
            <Image
              className="hero-mascot"
              src={hero}
              alt="The vouch builder cloud in its hard hat, holding a wrench and a code bracket"
              width={440}
              height={440}
              sizes="(max-width: 600px) 280px, (max-width: 860px) 340px, 440px"
              priority
            />
            <span className="stage-note mono">
              sample run<span className="hide-sm">, drawn for this page</span>
            </span>
          </div>
        </section>

        <section className="reveal sec" id="how" aria-label="How it works">
          <div className="wrap">
            <span className="eyebrow">How it works</span>
            <Reveal />
          </div>
        </section>

        <section className="sec flush" aria-labelledby="steps-title">
          <div className="wrap">
            <div className="sec-head">
              <div>
                <span className="eyebrow">One run</span>
                <h2 className="h1" id="steps-title">
                  Four steps.
                  <br />
                  <span className="soft">None of them skippable.</span>
                </h2>
              </div>
              <p className="lead">
                The agent works in one gVisor sandbox and the check runs in a fresh one. What comes
                out is a diff and a test result.
              </p>
            </div>
            <ol className="pipeline">
              {STEPS.map(({ icon: Icon, title, body, ink }, n) => (
                <li key={title} className="step-card rise">
                  <div className="num">
                    <span className={`tile sq lg${ink ? ' ink' : ''}`}>
                      <Icon size={20} aria-hidden />
                    </span>
                    <span>0{n + 1}</span>
                  </div>
                  <h3 className="h3">{title}</h3>
                  <p>{body}</p>
                </li>
              ))}
            </ol>
          </div>
        </section>

        <section className="sec flush" id="moods" aria-label="The mascot">
          <div className="wrap">
            <div className="moods-card rise on-dark">
              <Head eyebrow="The mascot" title="One builder cloud." soft="Five moods.">
                <p className="lead">
                  Hard hat on, wrench in hand. It sits in the chat header and wears the current
                  run’s mood, so you can tell what it’s doing at a glance.
                </p>
              </Head>
              <ul className="moods">
                {MOODS.map((m) => (
                  <li key={m.state} className="mood">
                    <div className="state">
                      <i className={`st ${m.dot}`} aria-hidden />
                      {m.state}
                    </div>
                    <div className="art">
                      <Image src={m.img} alt={m.alt} width={200} height={200} sizes="200px" />
                    </div>
                    <h3 className="h3">{m.title}</h3>
                    <p>{m.body}</p>
                  </li>
                ))}
              </ul>
            </div>
            <div className="moods-bar rise">
              <span>It never pretends a red run is green.</span>
              <span className="flow">
                {FLOW.map(([Icon, label], n) => (
                  <Fragment key={label}>
                    {n > 0 && <span aria-hidden>→</span>}
                    <b>
                      <Icon size={14} aria-hidden />
                      {label}
                    </b>
                  </Fragment>
                ))}
              </span>
            </div>
          </div>
        </section>

        <section className="sec flush" id="numbers" aria-label="Under the hood">
          <div className="wrap">
            <Head eyebrow="Under the hood" title="The boring parts," soft="measured.">
              <a className="adr-link" href={ADRS}>
                Read the decision records
                <ArrowUpRight size={14} aria-hidden />
              </a>
            </Head>
            <ul className="num-grid">
              {STATS.map(({ look, icon: Icon, adr, big, unit, title, body }) => (
                <li key={title} className={`stat rise${look ? ` ${look}` : ''}`}>
                  <div className="stat-top">
                    <span className="tile sq md">
                      <Icon size={16} aria-hidden />
                    </span>
                    <a className="tag" href={adr[1]}>
                      {adr[0]}
                    </a>
                  </div>
                  <div className="big">
                    {big}
                    <small>{unit}</small>
                  </div>
                  <h3 className="h3">{title}</h3>
                  <p>{body}</p>
                </li>
              ))}
            </ul>
            <p className="fineprint">
              Measured on GitHub Actions with a mock model and a fake upstream, three seeds per arm.
              The bars that were missed are written up in the same ADRs.
            </p>
            <div className="arch rise">
              <h3 className="h2">
                One run, end to end. <span className="soft">Just plumbing.</span>
              </h3>
              <ol className="pipe">
                {PIPE.map(([Icon, name, detail], n) => (
                  <li key={name}>
                    {n > 0 && (
                      <span className="to" aria-hidden>
                        →
                      </span>
                    )}
                    <div className="node">
                      <span className="tile sq md ink">
                        <Icon size={16} aria-hidden />
                      </span>
                      <div>
                        <b>{name}</b>
                        <span>{detail}</span>
                      </div>
                    </div>
                  </li>
                ))}
              </ol>
            </div>
          </div>
        </section>
      </main>

      <footer className="footer">
        <div className="wrap">
          <div className="foot-cta">
            <div className="left">
              <Image src={done} alt="" width={120} height={120} sizes="120px" />
              <h2 className="h1">
                Stop merging vibes.
                <br />
                <span className="soft">
                  Merge <span className="serif">receipts.</span>
                </span>
              </h2>
            </div>
            <a className="btn white lg" href={REPO}>
              Read the code
              <span className="knob">
                <ArrowUpRight size={14} aria-hidden />
              </span>
            </a>
          </div>
          <div className="foot-links">
            <div className="about">
              <h3>vouch</h3>
              <p>
                Built by a CS student who got tired of agents saying “all tests pass” when they very
                much did not.
              </p>
            </div>
            <nav aria-label="Product">
              <h3>Product</h3>
              {LINKS.map((l) => (
                <a key={l.href} href={l.href}>
                  {l.label}
                </a>
              ))}
            </nav>
            <nav aria-label="Nerd stuff">
              <h3>Nerd stuff</h3>
              <a href={ARCHITECTURE}>Architecture</a>
              <a href={ADRS}>Decision records</a>
              <a href={EVALS}>Evals</a>
            </nav>
            <nav aria-label="Elsewhere">
              <h3>Elsewhere</h3>
              <a href={REPO}>GitHub</a>
              <a href={`${REPO}/issues`}>Issues</a>
            </nav>
          </div>
          <div className="wordmark" aria-hidden>
            vouch
          </div>
          <div className="foot-base">
            <span>© 2026 vouch. The builder is knitted, the code is not.</span>
            <span>Made in Hyderabad, mostly at 2am.</span>
          </div>
        </div>
      </footer>
    </>
  );
}
