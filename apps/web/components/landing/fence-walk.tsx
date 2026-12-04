'use client';

import type { Pose } from '@/lib/pixel/chick';
import type { PropName } from '@/lib/pixel/sprites';
import { AnimatedChick } from '@/components/pixel/animated-chick';
import { Prop } from '@/components/pixel/pixel';
import { Scene } from '@/components/pixel/scene';
import { useScrollProgress } from './use-scroll-progress';

const STATIONS: [PropName, string, string, Pose][] = [
  ['nest', 'clone', 'cloned acme/shop', 'egg'],
  ['crate', 'sandbox', 'network cut. offline now', 'idle'],
  ['worm', 'agent', 'found the bug in src/cache.js', 'eat'],
  ['carton', 'verify', 'clean box: 14/14', 'work'],
  ['mail', 'PR', 'PR #12 is in your mailbox', 'done'],
];

export function FenceWalk() {
  const [ref, p] = useScrollProgress<HTMLDivElement>(0.8, 0.2);
  const step = Math.min(4, Math.round(p * 4));
  const [, , say, pose] = STATIONS[step]!;
  const x = `${10 + p * 80}%`;

  return (
    <div ref={ref} className="relative h-[340px] overflow-hidden rounded-[28px] md:h-[440px]">
      <Scene light="dusk" parallax className="absolute inset-0" />
      {STATIONS.map(([obj, label], i) => (
        <div
          key={label}
          className="absolute bottom-6 z-[4] grid -translate-x-1/2 justify-items-center gap-1.5 md:bottom-10"
          style={{ left: `${10 + i * 20}%` }}
        >
          <Prop name={obj} className="size-12 md:size-[88px]" />
          <span
            className={`font-pixel text-xs font-bold tracking-[0.06em] [text-shadow:0_2px_0_rgb(0_0_0/0.45)] transition md:text-sm ${
              i <= step ? 'text-yolk opacity-100' : 'text-shell opacity-55'
            }`}
          >
            {label}
          </span>
        </div>
      ))}
      <div
        className="absolute bottom-[110px] z-[5] -translate-x-1/2 transition-[left] duration-100 ease-linear md:bottom-[150px]"
        style={{ left: x }}
      >
        <span className="absolute bottom-[calc(100%+14px)] left-1/2 -translate-x-1/2 rounded-full bg-fg px-3 py-1.5 font-mono text-[12.5px] font-medium whitespace-nowrap text-bg shadow-[0_8px_18px_-8px_rgb(0_0_0/0.7)] after:absolute after:-bottom-[5px] after:left-1/2 after:size-2 after:-translate-x-1/2 after:rotate-45 after:bg-inherit">
          {say}
        </span>
        <AnimatedChick pose={pose} className="size-16 md:size-[84px]" />
      </div>
    </div>
  );
}
