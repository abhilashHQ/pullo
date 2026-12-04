'use client';

import { AnimatedChick } from '@/components/pixel/animated-chick';
import { Egg, Prop } from '@/components/pixel/pixel';
import type { PropName } from '@/lib/pixel/sprites';
import { useScrollProgress } from './use-scroll-progress';

const TEXT =
  'pullo [chick] eats bugs [worm] for breakfast. it reads your repo [nest] the way you would, works inside a sealed box [crate] and won’t ship until your own tests [egg] say so. then it drops the PR in your mailbox [mail]';

const WORDS = TEXT.split(' ');
const ICON = 'inline-block size-[0.9em] align-[-0.12em]';

export function Statement() {
  const [ref, p] = useScrollProgress<HTMLParagraphElement>(0.85, 0.35);
  return (
    <p
      ref={ref}
      className="max-w-[1040px] text-[34px] leading-[1.18] font-medium tracking-[-0.045em] md:text-[54px]"
    >
      {WORDS.map((w, i) => {
        const on = i / WORDS.length < p;
        const m = /^\[(\w+)\]$/.exec(w)?.[1];
        const body =
          m === 'chick' ? (
            <AnimatedChick pose="eat" className={ICON} />
          ) : m === 'egg' ? (
            <Egg state="pass" className={ICON} />
          ) : m ? (
            <Prop name={m as PropName} className={ICON} />
          ) : (
            w
          );
        return (
          <span
            key={i}
            className={`transition-opacity duration-300 ${on ? 'opacity-100' : 'opacity-15'}`}
          >
            {body}{' '}
          </span>
        );
      })}
    </p>
  );
}
