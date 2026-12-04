'use client';

import { useEffect, useState, type ReactNode } from 'react';
import type { Pose } from '@/lib/pixel/chick';
import type { SmallSprite } from '@/lib/pixel/sprites';
import { AnimatedChick } from '@/components/pixel/animated-chick';
import { EggCarton, Sprite, eggList } from '@/components/pixel/pixel';

type ChatId = 'lru' | 'cap' | 'exp' | 'ask';

const CHATS: {
  id: ChatId;
  name: string;
  sprite: SmallSprite;
  dot: string;
  status: string;
  tone: string;
}[] = [
  {
    id: 'lru',
    name: 'fix lru eviction',
    sprite: 'done',
    dot: 'bg-ok',
    status: 'PR #12 opened · 14/14',
    tone: 'text-ok',
  },
  {
    id: 'cap',
    name: 'add capitalize util',
    sprite: 'work',
    dot: 'bg-yolk',
    status: 'rerunning tests in a clean box',
    tone: 'text-muted',
  },
  {
    id: 'exp',
    name: 'bump express to 5',
    sprite: 'wait',
    dot: 'bg-warn',
    status: 'waiting for you: 2 tests fail',
    tone: 'text-warn',
  },
  {
    id: 'ask',
    name: 'why is the cache slow?',
    sprite: 'sleep',
    dot: 'bg-off',
    status: 'answered · ask mode · no edits',
    tone: 'text-muted',
  },
];

function Msg({ me, children }: { me?: boolean; children: ReactNode }) {
  return (
    <div
      className={`rounded-2xl px-[15px] py-3 text-[14.5px] leading-[1.6] ${
        me ? 'ml-auto max-w-[440px] border border-line-strong' : 'max-w-[540px] bg-surface-2'
      }`}
    >
      {children}
    </div>
  );
}

function Log({ lines }: { lines: [string, ReactNode][] }) {
  return (
    <div className="font-mono text-[13px] leading-[1.95] text-muted">
      {lines.map(([k, v], i) => (
        <div key={i} className="flex gap-3 whitespace-nowrap">
          <span className="w-[50px] flex-none text-faint">{k}</span>
          <span className="min-w-0 truncate">{v}</span>
        </div>
      ))}
    </div>
  );
}

const Add = ({ n }: { n: number }) => <span className="text-ok">+{n}</span>;
const Del = ({ n }: { n: number }) => <span className="text-bad">−{n}</span>;

function Tag({ left, right }: { left: string; right: ReactNode }) {
  return (
    <div className="mt-1 mb-2 flex justify-between font-mono text-[11.5px] text-faint">
      <span>{left}</span>
      <span>{right}</span>
    </div>
  );
}

function Seal({
  pose,
  title,
  sub,
  tone = '',
}: {
  pose: Pose;
  title: string;
  sub: string;
  tone?: string;
}) {
  return (
    <div className="mt-3 mb-2 flex items-center gap-3 text-[13.5px] leading-[1.4]">
      <AnimatedChick pose={pose} size={40} />
      <div>
        <b className={`block font-medium ${tone}`}>{title}</b>
        <span className="text-[12.5px] text-muted">{sub}</span>
      </div>
    </div>
  );
}

function Btn({ primary, children }: { primary?: boolean; children: ReactNode }) {
  return (
    <span
      className={`flex flex-1 justify-center rounded-full px-[15px] py-[9px] text-[13px] font-medium whitespace-nowrap ${
        primary ? 'bg-fg text-bg' : 'border border-line-strong'
      }`}
    >
      {children}
    </span>
  );
}

function Files({ rows }: { rows: [string, ReactNode][] }) {
  return (
    <div className="font-mono text-[13px] leading-[2.05] text-muted">
      {rows.map(([f, d]) => (
        <div key={f} className="flex justify-between gap-2">
          <span className="truncate">{f}</span>
          <span>{d}</span>
        </div>
      ))}
    </div>
  );
}

const STREAM: [string, ReactNode][] = [
  ['read', 'src/text.js'],
  ['grep', '"export" → 6 hits'],
  [
    'edit',
    <>
      src/text.js <Add n={7} />
    </>,
  ],
  [
    'edit',
    <>
      test/text.test.js <Add n={12} />
    </>,
  ],
  ['verify', 'fresh box, only the diff applied'],
];

function useStream(active: boolean) {
  const [step, setStep] = useState(0);
  useEffect(() => {
    if (!active) return;
    const id = setInterval(() => setStep((s) => (s >= STREAM.length + 14 ? 0 : s + 1)), 420);
    return () => clearInterval(id);
  }, [active]);
  return {
    lines: STREAM.slice(0, step),
    eggs: Math.max(0, step - STREAM.length),
    restart: () => setStep(0),
  };
}

export function DemoApp() {
  const [open, setOpen] = useState<ChatId>('lru');
  const stream = useStream(open === 'cap');
  const show = (id: ChatId) => {
    if (id === 'cap' && open !== 'cap') stream.restart();
    setOpen(id);
  };

  const views: Record<ChatId, { thread: ReactNode; side: ReactNode }> = {
    lru: {
      thread: (
        <>
          <Msg me>
            get() doesn&apos;t refresh recency, so hot keys get evicted. fix it and add a test
          </Msg>
          <Log
            lines={[
              ['read', 'src/cache.js'],
              ['grep', '"evict" → 3 hits in 2 files'],
              [
                'edit',
                <>
                  src/cache.js <Add n={6} /> <Del n={2} />
                </>,
              ],
              [
                'edit',
                <>
                  test/cache.test.js <Add n={18} />
                </>,
              ],
              ['verify', 'fresh box, only the diff applied'],
              [
                '',
                <span key="t" className="text-ok">
                  npm test → 14 passed
                </span>,
              ],
            ]}
          />
          <Msg>
            get() now moves the key to the front before returning it. added a test that reads a key,
            fills the cache and checks the hot key survived.
          </Msg>
        </>
      ),
      side: (
        <>
          <Tag left="changes" right="2 files" />
          <Files
            rows={[
              [
                'src/cache.js',
                <>
                  <Add n={6} /> <Del n={2} />
                </>,
              ],
              ['test/cache.test.js', <Add key="a" n={18} />],
            ]}
          />
          <div className="my-2.5 overflow-hidden rounded-xl border border-line bg-bg py-2 font-mono text-xs leading-[1.75]">
            <div className="bg-bad/10 px-3 whitespace-pre text-[var(--diff-del)]">
              - return this.map.get(key);
            </div>
            {[
              'const v = this.map.get(key);',
              'this.map.delete(key);',
              'this.map.set(key, v);',
              'return v;',
            ].map((l) => (
              <div key={l} className="bg-ok/10 px-3 whitespace-pre text-[var(--diff-add)]">
                {'+   ' + l}
              </div>
            ))}
          </div>
          <Tag left="tests" right={<span className="text-ok">14/14</span>} />
          <EggCarton eggs={eggList(14)} />
          <Seal pose="done" title="verified in a clean box" sub="23s · gemini-3.1-flash-lite" />
          <div className="mt-auto flex gap-2">
            <Btn>commit</Btn>
            <Btn primary>view PR #12</Btn>
          </div>
        </>
      ),
    },
    cap: {
      thread: (
        <>
          <Msg me>add a capitalize(str) helper to src/text.js with tests</Msg>
          <Log lines={stream.lines} />
        </>
      ),
      side: (
        <>
          <Tag left="changes" right="so far" />
          <Files
            rows={[
              ['src/text.js', <Add key="a" n={7} />],
              ['test/text.test.js', <Add key="a" n={12} />],
            ]}
          />
          <div className="mt-3.5" />
          <Tag left="tests" right={<span className="text-accent">running</span>} />
          <EggCarton eggs={eggList(stream.eggs, 0, 14 - stream.eggs)} />
          <Seal pose="work" title="verifying" sub="clean box, diff only" />
          <div className="mt-auto flex gap-2">
            <Btn>stop</Btn>
          </div>
        </>
      ),
    },
    exp: {
      thread: (
        <>
          <Msg me>bump express to 5 and fix whatever breaks</Msg>
          <Log
            lines={[
              [
                'edit',
                <>
                  package.json <Add n={1} /> <Del n={1} />
                </>,
              ],
              [
                'edit',
                <>
                  src/server.js <Add n={4} /> <Del n={3} />
                </>,
              ],
              ['verify', 'fresh box, only the diff applied'],
              [
                '',
                <>
                  <span className="text-bad">2 failed</span> ·{' '}
                  <span className="text-ok">12 passed</span>
                </>,
              ],
            ]}
          />
          <Msg>
            express 5 drops <code className="font-mono">req.param()</code>. i fixed the routes, but
            two tests rely on node 18&apos;s fetch quirks. want me to update those tests, or hold?
          </Msg>
        </>
      ),
      side: (
        <>
          <Tag left="tests" right={<span className="text-bad">12/14</span>} />
          <EggCarton eggs={eggList(12, 2)} />
          <Seal
            pose="wait"
            title="needs you"
            tone="text-warn"
            sub="nothing gets committed while tests fail"
          />
          <div className="mt-auto flex gap-2">
            <Btn>hold</Btn>
            <Btn primary>update tests</Btn>
          </div>
        </>
      ),
    },
    ask: {
      thread: (
        <>
          <Msg me>why is the cache slow under load?</Msg>
          <Log
            lines={[
              ['read', 'src/cache.js'],
              ['grep', '"JSON.stringify" → 4 hits'],
              ['mode', 'ask · read-only, no edits'],
            ]}
          />
          <Msg>
            every get() serialises the key with JSON.stringify, and keys are nested objects. at 10k
            req/s that&apos;s most of the time. hashing the key once on set() would fix it. switch
            to code mode and i&apos;ll do it.
          </Msg>
        </>
      ),
      side: (
        <>
          <Tag left="changes" right="none" />
          <div className="grid flex-1 place-items-center text-center">
            <div className="grid justify-items-center gap-2">
              <div className="relative">
                <AnimatedChick pose="sleep" size={88} />
                <span className="zz left-[70px] -top-1.5">z</span>
                <span className="zz left-[78px] -top-3.5 [animation-delay:.8s]">z</span>
              </div>
              <div className="text-[13px] text-muted">
                ask mode never edits.
                <br />
                the box stays parked for follow-ups.
              </div>
            </div>
          </div>
        </>
      ),
    },
  };

  return (
    <div className="grid h-auto grid-cols-1 grid-rows-[auto_1fr] overflow-hidden rounded-3xl border border-line-strong bg-surface shadow-[var(--shadow),0_0_0_6px_var(--ring)] lg:h-[560px] lg:grid-cols-[268px_1fr_300px]">
      <div className="col-span-full flex items-center gap-[7px] border-b border-line px-4 py-3 font-mono text-xs text-faint">
        {[0, 1, 2].map((i) => (
          <i key={i} className="inline-block size-2.5 rounded-full bg-surface-4" />
        ))}
        <span className="mx-auto text-muted">pullo · acme/shop · main</span>
        <span className="hidden sm:inline">click a chat</span>
      </div>
      <div className="hidden min-w-0 flex-col border-r border-line p-3.5 lg:flex">
        <Tag left="chats" right="4" />
        {CHATS.map((c) => (
          <button
            key={c.id}
            onClick={() => show(c.id)}
            className={`flex items-center gap-[11px] rounded-[14px] px-2.5 py-[9px] text-left transition ${
              open === c.id ? 'bg-surface-2' : 'hover:bg-surface-2/60'
            }`}
          >
            <span className="relative grid size-[38px] flex-none place-items-center rounded-xl bg-surface-3">
              <Sprite name={c.sprite} size={28} />
              <i
                className={`absolute -top-0.5 -right-0.5 size-[11px] rounded-full border-[2.5px] ${c.dot} ${
                  open === c.id ? 'border-surface-2' : 'border-surface'
                }`}
              />
            </span>
            <span className="min-w-0">
              <span className="block truncate text-sm leading-[1.3] font-medium">{c.name}</span>
              <span className={`block truncate text-[12.5px] leading-[1.4] ${c.tone}`}>
                {c.status}
              </span>
            </span>
          </button>
        ))}
        <div className="mt-auto flex items-center gap-2 rounded-[14px] border border-dashed border-line-strong p-2.5 text-[13.5px] text-muted">
          <Sprite name="egg" size={22} />
          new chat
        </div>
      </div>
      <div className="flex min-w-0 flex-col overflow-hidden border-r border-line p-3.5">
        <div className="flex gap-1.5 overflow-x-auto pb-3 lg:hidden">
          {CHATS.map((c) => (
            <button
              key={c.id}
              onClick={() => show(c.id)}
              className={`flex flex-none items-center gap-1.5 rounded-full border px-3 py-1 text-xs ${
                open === c.id ? 'border-line-strong bg-surface-2' : 'border-line text-muted'
              }`}
            >
              <Sprite name={c.sprite} size={16} />
              {c.name}
            </button>
          ))}
        </div>
        <div className="flex min-h-[260px] flex-1 flex-col gap-3 overflow-hidden">
          {views[open].thread}
        </div>
        <div className="mt-3 flex items-center gap-2.5 rounded-2xl border border-line-strong py-2.5 pr-2.5 pl-3.5 text-sm text-faint">
          follow up, or ask something
          <span className="ml-auto flex rounded-full bg-surface-2 p-[3px] font-mono text-xs">
            <span
              className={`rounded-full px-2.5 py-1 ${open === 'ask' ? 'bg-surface-4 text-fg' : ''}`}
            >
              ask
            </span>
            <span
              className={`rounded-full px-2.5 py-1 ${open !== 'ask' ? 'bg-surface-4 text-fg' : ''}`}
            >
              code
            </span>
          </span>
        </div>
      </div>
      <div className="hidden min-w-0 flex-col overflow-hidden p-3.5 lg:flex">
        {views[open].side}
      </div>
    </div>
  );
}
