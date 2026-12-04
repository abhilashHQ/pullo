'use client';

import { useEffect, useRef, useState } from 'react';

/** 0..1 progress of an element through the viewport. Listens in capture so any scroll container counts. */
export function useScrollProgress<T extends HTMLElement>(start: number, span: number) {
  const ref = useRef<T>(null);
  const [p, setP] = useState(0);
  useEffect(() => {
    let raf = 0;
    const update = () => {
      raf = 0;
      const el = ref.current;
      if (!el) return;
      const r = el.getBoundingClientRect();
      const vh = window.innerHeight;
      setP(Math.min(1, Math.max(0, (vh * start - r.top) / (r.height + vh * span))));
    };
    const on = () => {
      if (!raf) raf = requestAnimationFrame(update);
    };
    update();
    window.addEventListener('scroll', on, { capture: true, passive: true });
    window.addEventListener('resize', on);
    return () => {
      window.removeEventListener('scroll', on, { capture: true });
      window.removeEventListener('resize', on);
      cancelAnimationFrame(raf);
    };
  }, [start, span]);
  return [ref, p] as const;
}
