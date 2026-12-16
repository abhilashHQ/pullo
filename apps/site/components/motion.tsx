'use client';

import { useEffect } from 'react';

/**
 * Opts the page into scroll motion: cards rise in, and the "how it works" sentence fills in word
 * by word. Skipped under prefers-reduced-motion, so the page renders fully revealed without it.
 */
export function Motion() {
  useEffect(() => {
    if (matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    const root = document.documentElement;
    root.dataset.motion = '';

    const io = new IntersectionObserver(
      (entries) =>
        entries.forEach((e) => {
          if (!e.isIntersecting) return;
          e.target.classList.add('in');
          io.unobserve(e.target);
        }),
      { threshold: 0.12 },
    );
    document.querySelectorAll('.rise').forEach((el) => io.observe(el));

    const sentence = document.querySelector<HTMLElement>('[data-reveal]');
    const units = sentence ? [...sentence.querySelectorAll('[data-u]')] : [];
    const paint = () => {
      if (!sentence) return;
      const r = sentence.getBoundingClientRect();
      const t = Math.min(
        1,
        Math.max(0, (innerHeight * 0.85 - r.top) / (r.height + innerHeight * 0.35)),
      );
      const n = Math.round(t * units.length);
      units.forEach((u, i) => u.classList.toggle('on', i < n));
    };
    addEventListener('scroll', paint, { passive: true });
    addEventListener('resize', paint);
    paint();

    return () => {
      io.disconnect();
      removeEventListener('scroll', paint);
      removeEventListener('resize', paint);
      delete root.dataset.motion;
    };
  }, []);

  return null;
}
