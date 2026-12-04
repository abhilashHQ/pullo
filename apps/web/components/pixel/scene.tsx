'use client';

import { useEffect, useRef } from 'react';
import { SCENES, kit, type SceneName } from '@/lib/pixel/scenes';
import { useReducedMotion, useTheme } from '@/lib/theme';

const TWINKLE_MS = 900;

/**
 * A dithered pixel scene: one canvas per layer, scaled up with nearest-neighbour.
 * `light` and `dark` pick the scene per theme. Layers drift with scroll when `parallax` is set.
 */
export function Scene({
  light,
  dark = light,
  parallax = false,
  grain = true,
  className = '',
  position = 'center',
}: {
  light: SceneName;
  dark?: SceneName;
  parallax?: boolean;
  grain?: boolean;
  className?: string;
  position?: 'center' | 'top' | 'bottom';
}) {
  const theme = useTheme();
  const still = useReducedMotion();
  const name = theme === 'dark' ? dark : light;
  const def = SCENES[name];
  const root = useRef<HTMLDivElement>(null);
  const canvases = useRef<(HTMLCanvasElement | null)[]>([]);

  useEffect(() => {
    let tick = 0;
    const paint = () => {
      def.layers.forEach((layer, i) => {
        const cv = canvases.current[i];
        const ctx = cv?.getContext('2d');
        if (!cv || !ctx) return;
        cv.width = def.w;
        cv.height = def.h;
        ctx.imageSmoothingEnabled = false;
        layer.paint(kit(ctx, def.w, def.h), tick);
      });
    };
    paint();
    if (!('animated' in def) || still) return;
    const id = setInterval(() => {
      tick++;
      const cv = canvases.current[0];
      const ctx = cv?.getContext('2d');
      if (ctx) def.layers[0]?.paint(kit(ctx, def.w, def.h), tick);
    }, TWINKLE_MS);
    return () => clearInterval(id);
  }, [def, still]);

  useEffect(() => {
    if (!parallax || still) return;
    let raf = 0;
    const update = () => {
      raf = 0;
      const el = root.current;
      if (!el) return;
      const r = el.getBoundingClientRect();
      const vh = window.innerHeight;
      if (r.bottom < 0 || r.top > vh) return;
      def.layers.forEach((layer, i) => {
        const cv = canvases.current[i];
        if (cv)
          cv.style.transform = `translateY(${(r.top - vh / 2) * layer.k}px) scale(${1 + layer.k})`;
      });
    };
    const onScroll = () => {
      if (!raf) raf = requestAnimationFrame(update);
    };
    update();
    window.addEventListener('scroll', onScroll, { capture: true, passive: true });
    window.addEventListener('resize', onScroll);
    return () => {
      window.removeEventListener('scroll', onScroll, { capture: true });
      window.removeEventListener('resize', onScroll);
      cancelAnimationFrame(raf);
    };
  }, [def, parallax, still]);

  const objectPos =
    position === 'top' ? 'object-top' : position === 'bottom' ? 'object-bottom' : 'object-center';

  return (
    <div
      ref={root}
      aria-hidden
      className={`pointer-events-none overflow-hidden ${grain ? 'grain' : ''} ${className}`}
    >
      {def.layers.map((_, i) => (
        <canvas
          key={`${name}-${i}`}
          ref={(el) => {
            canvases.current[i] = el;
          }}
          className={`pixelated absolute inset-0 size-full object-cover ${objectPos} will-change-transform`}
        />
      ))}
    </div>
  );
}
