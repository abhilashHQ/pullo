'use client';

import { useEffect, useRef, useState } from 'react';
import { EggCarton, Prop, eggList } from '@/components/pixel/pixel';
import { PIXEL_FONT } from '@/lib/pixel/sprites';
import { paintBigText } from '@/lib/pixel/scenes';
import { useReducedMotion, useTheme } from '@/lib/theme';

function useTick(ms: number, mod: number, still: number) {
  const reduced = useReducedMotion();
  const [t, setT] = useState(still);
  useEffect(() => {
    if (reduced) return;
    const id = setInterval(() => setT((x) => (x + 1) % mod), ms);
    return () => clearInterval(id);
  }, [ms, mod, reduced]);
  return reduced ? still : t;
}

export function CartonFill() {
  const t = useTick(260, 22, 14);
  const n = Math.min(14, t);
  return <EggCarton eggs={eggList(n, 0, 14 - n)} className="w-[78%]" />;
}

export function NetCut() {
  const t = useTick(120, 40, 30);
  const on = t < 24;
  return (
    <>
      <div className="flex w-[88%] items-center gap-2.5">
        <Prop name="nest" size={64} />
        <div
          className="relative h-0.5 flex-1 bg-[repeating-linear-gradient(90deg,var(--faint)_0_6px,transparent_6px_10px)] transition-opacity"
          style={{ opacity: on ? 1 : 0.15 }}
        >
          {on &&
            [0, 48].map((o) => (
              <i
                key={o}
                className="absolute -top-[3px] size-2 bg-yolk"
                style={{ left: `${(t * 4 + o) % 96}%` }}
              />
            ))}
        </div>
        <Prop name="crate" size={64} />
      </div>
      <span
        className={`absolute bottom-3 left-1/2 -translate-x-1/2 rounded-full bg-surface-2 px-2.5 py-1 font-mono text-xs whitespace-nowrap ${
          on ? 'text-muted' : 'text-accent'
        }`}
      >
        {on ? 'network: on · installing deps' : 'network: off · agent works offline'}
      </span>
    </>
  );
}

export function Race() {
  const t = useTick(80, 80, 79);
  const a = Math.min(55, t * 0.9);
  const b = Math.min(1, t * 0.9);
  const rows: [string, number, string, string][] = [
    ['first turn', a, `${Math.round(a)}s`, 'var(--faint)'],
    ['follow-up', b, b >= 1 ? '~1s' : `${b.toFixed(1)}s`, '#ffc531'],
  ];
  return (
    <div className="grid w-[86%] gap-3.5 font-mono text-[12.5px] text-muted">
      {rows.map(([label, v, txt, c]) => (
        <div key={label} className="grid grid-cols-[86px_1fr_40px] items-center gap-2.5">
          <span>{label}</span>
          <div className="h-3.5 overflow-hidden rounded bg-surface-2">
            <div
              className="h-full"
              style={{
                width: `${(v / 55) * 100}%`,
                backgroundImage: `repeating-linear-gradient(90deg, ${c} 0 6px, transparent 6px 8px)`,
              }}
            />
          </div>
          <span>{txt}</span>
        </div>
      ))}
    </div>
  );
}

const LOG: [string, React.ReactNode][] = [
  ['read', 'src/cache.js'],
  ['grep', '"evict" → 3 hits'],
  [
    'edit',
    <>
      src/cache.js <span className="text-ok">+6</span> <span className="text-bad">−2</span>
    </>,
  ],
  ['run', 'npm test'],
  [
    '',
    <span key="t" className="text-ok">
      14 passed
    </span>,
  ],
  [
    'reply',
    <>
      get() now refreshes recency
      <span className="caret ml-0.5" />
    </>,
  ],
];

export function StreamLog() {
  const t = useTick(520, LOG.length + 4, LOG.length);
  return (
    <div className="h-[140px] w-[86%] font-mono text-[13px] leading-[1.95] text-muted">
      {LOG.slice(0, Math.min(t, LOG.length)).map(([k, v], i) => (
        <div key={i} className="flex gap-3 whitespace-nowrap">
          <span className="w-11 flex-none text-faint">{k}</span>
          <span className="truncate">{v}</span>
        </div>
      ))}
    </div>
  );
}

const MODELS = ['claude', 'gpt', 'gemini', 'openrouter', 'mock'];

export function Models() {
  const t = useTick(900, MODELS.length, 0);
  return (
    <div className="flex flex-wrap justify-center gap-2 p-[18px]">
      {MODELS.map((m, i) => (
        <span
          key={m}
          className={`rounded-full border bg-surface-2 px-3 py-[7px] font-mono text-[13px] transition ${
            i === t ? 'border-yolk text-accent' : 'border-line'
          }`}
        >
          {m}
        </span>
      ))}
    </div>
  );
}

export function BigNumber({ text }: { text: string }) {
  const ref = useRef<HTMLCanvasElement>(null);
  const theme = useTheme();
  useEffect(() => {
    const ctx = ref.current?.getContext('2d');
    if (!ctx || !ref.current) return;
    ref.current.width = text.length * 6 + 1;
    ref.current.height = 9;
    paintBigText(ctx, text, theme === 'light' ? '#f1d796' : '#4a3200', PIXEL_FONT);
  }, [text, theme]);
  return (
    <canvas
      ref={ref}
      role="img"
      aria-label={text}
      className="pixelated h-auto w-full"
      style={{ aspectRatio: `${text.length * 6 + 1} / 9` }}
    />
  );
}
