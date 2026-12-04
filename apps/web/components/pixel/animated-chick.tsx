'use client';

import { useEffect, useState } from 'react';
import { ANIM, type Pose } from '@/lib/pixel/chick';
import { useReducedMotion } from '@/lib/theme';
import { Chick } from './pixel';

const TICK_MS = 180;

export function AnimatedChick({
  pose = 'idle',
  ...rest
}: {
  pose?: Pose;
  size?: number;
  className?: string;
  title?: string;
}) {
  const [tick, setTick] = useState(1);
  const still = useReducedMotion();
  const anim = ANIM[pose];

  useEffect(() => {
    if (!anim || still) return;
    const id = setInterval(() => setTick((t) => t + 1), TICK_MS);
    return () => clearInterval(id);
  }, [anim, still]);

  return <Chick pose={pose} frame={anim && !still ? anim(tick) : 0} {...rest} />;
}
