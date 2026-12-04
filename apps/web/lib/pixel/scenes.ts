import { PAL, type Grid } from './sprites';

const BAYER = [
  [0, 8, 2, 10],
  [12, 4, 14, 6],
  [3, 11, 1, 9],
  [15, 7, 13, 5],
] as const;

const bayer = (x: number, y: number) => BAYER[y & 3]![x & 3]!;

function rng(seed: number) {
  let s = seed;
  return () => (s = (s * 16807) % 2147483647) / 2147483647;
}

export type Kit = ReturnType<typeof kit>;

export function kit(ctx: CanvasRenderingContext2D, w: number, h: number) {
  const k = {
    w,
    h,
    px(x: number, y: number, col: string) {
      ctx.fillStyle = col;
      ctx.fillRect(x | 0, y | 0, 1, 1);
    },
    rect(x: number, y: number, ww: number, hh: number, col: string) {
      ctx.fillStyle = col;
      ctx.fillRect(x | 0, y | 0, ww | 0, hh | 0);
    },
    /** Bayer-dithered vertical blend through `cols`, rows y0..y1. */
    grad(y0: number, y1: number, cols: readonly string[]) {
      for (let y = y0; y < y1; y++) {
        const t = ((y - y0) / Math.max(1, y1 - y0 - 1)) * (cols.length - 1);
        const i = Math.min(cols.length - 2, Math.floor(t));
        const f = t - i;
        for (let x = 0; x < w; x++)
          k.px(x, y, f * 16 > bayer(x, y) + 0.5 ? cols[i + 1]! : cols[i]!);
      }
    },
    hills(
      base: number,
      amp: number,
      f: number,
      ph: number,
      col: string,
      rim?: string,
      rnd?: () => number,
    ) {
      const tops: number[] = [];
      for (let x = 0; x < w; x++) {
        const t = Math.round(
          base +
            amp * Math.sin(x * f + ph) +
            amp * 0.45 * Math.sin(x * f * 2.7 + ph * 1.9) +
            (rnd && rnd() < 0.08 ? -1 : 0),
        );
        tops.push(t);
        k.rect(x, t, 1, h - t, col);
        if (rim) k.px(x, t, rim);
      }
      return tops;
    },
    disc(cx: number, cy: number, r: number, col: string) {
      for (let y = -r; y <= r; y++)
        for (let x = -r; x <= r; x++)
          if (x * x + y * y <= r * r + r * 0.6) k.px(cx + x, cy + y, col);
    },
    halo(cx: number, cy: number, r0: number, r1: number, col: string) {
      for (let y = -r1; y <= r1; y++)
        for (let x = -r1; x <= r1; x++) {
          const d = Math.sqrt(x * x + y * y);
          if (d <= r0 || d > r1) continue;
          const f = 1 - (d - r0) / (r1 - r0);
          if (f * 16 > bayer(cx + x, cy + y) + 6.5) k.px(cx + x, cy + y, col);
        }
    },
    sprite(rows: Grid, x0: number, y0: number) {
      rows.forEach((row, y) =>
        [...row].forEach((ch, x) => {
          const c = PAL[ch];
          if (ch !== '.' && c) k.px(x0 + x, y0 + y, c);
        }),
      );
    },
  };
  return k;
}

function stars(k: Kit, n: number, maxY: number, col: string, seed: number, twinkle = 0) {
  const r = rng(seed);
  for (let i = 0; i < n; i++) {
    const x = Math.floor(r() * k.w);
    const y = Math.floor(r() * maxY);
    const big = r() < 0.12;
    if ((i + twinkle) % 7 === 0) continue;
    k.px(x, y, col);
    if (big) {
      const dim = `${col}99`;
      k.px(x - 1, y, dim);
      k.px(x + 1, y, dim);
      k.px(x, y - 1, dim);
      k.px(x, y + 1, dim);
    }
  }
}

function coop(k: Kit, x: number, y: number, day: boolean) {
  const [wood, woodd, roof, roofd] = day
    ? ['#d2513f', '#a93c30', '#7a2b28', '#5e201e']
    : ['#5b3f3a', '#47302d', '#8a3b3b', '#6d2c2c'];
  for (let r = 0; r < 7; r++) k.rect(x + 6 - r, y - 18 + r, r * 2 + 2, 1, r % 2 ? roofd : roof);
  k.rect(x, y - 11, 14, 11, wood);
  for (let yy = y - 9; yy < y; yy += 3) k.rect(x, yy, 14, 1, woodd);
  k.rect(x + 2, y - 9, 4, 4, '#ffc531');
  k.rect(x + 3, y - 9, 1, 4, '#c97a00');
  k.rect(x + 2, y - 7, 4, 1, '#c97a00');
  k.rect(x + 9, y - 6, 3, 6, '#241d1c');
  k.rect(x + 12, y - 1, 5, 1, woodd);
  k.rect(x + 15, y, 4, 1, woodd);
}

function fence(k: Kit, y: number, col: string, colD: string, step = 8) {
  k.rect(0, y, k.w, 1, col);
  k.rect(0, y + 3, k.w, 1, colD);
  for (let x = 2; x < k.w; x += step) {
    k.rect(x, y - 2, 2, 8, col);
    k.px(x + 1, y - 2, colD);
  }
}

function grass(k: Kit, tops: number[], col: string, seed: number) {
  const r = rng(seed);
  tops.forEach((t, x) => {
    if (r() < 0.22) k.px(x, t - 1, col);
    if (r() < 0.05) k.px(x, t - 2, col);
  });
}

function flowers(k: Kit, tops: number[], seed: number, cols: readonly string[]) {
  const r = rng(seed);
  tops.forEach((t, x) => {
    if (r() < 0.025) k.px(x, t + 2 + Math.floor(r() * 5), cols[Math.floor(r() * cols.length)]!);
  });
}

function cloud(k: Kit, x: number, y: number, s: number, col: string, under: string) {
  k.rect(x, y, 10 * s, 2 * s, col);
  k.rect(x + 2 * s, y - 2 * s, 5 * s, 2 * s, col);
  k.rect(x + 6 * s, y - s, 3 * s, s, col);
  k.rect(x + s, y + 2 * s, 9 * s, s, under);
}

/** Small chick in a scene, drawn at native 1px = 1 scene pixel scale. */
const TINY = ['..YY..', '.YYYY.', 'YKYYKY', 'YYOOYY', '.SSSS.', '.O..O.'];
function tinyChick(k: Kit, x: number, y: number) {
  k.sprite(TINY, x, y);
}

export type Layer = { k: number; paint: (kit: Kit, tick: number) => void };
export type SceneDef = { w: number; h: number; layers: Layer[]; animated?: boolean };

const PAGE_LIGHT = '#fbfaf7';
const PAGE_DARK = '#0b0b0d';
const MEADOW = ['#ff6fa0', '#ffffff', '#ffc531'];

function nightSky(s: Kit, twinkle: number) {
  s.grad(0, s.h, [
    PAGE_DARK,
    PAGE_DARK,
    '#0b0d24',
    '#11143a',
    '#191c4c',
    '#262764',
    '#3a3275',
    '#55407f',
  ]);
  stars(s, 150, 80, '#fff3d6', 3, twinkle);
  s.halo(232, 30, 8, 20, '#2a2d66');
  s.halo(232, 30, 8, 14, '#3a3c7a');
  s.disc(232, 30, 8, '#fff3d6');
  s.disc(229, 28, 2, '#e6d6b0');
  s.disc(236, 33, 1, '#e6d6b0');
  s.px(234, 26, '#e6d6b0');
}

export const SCENES = {
  'hero-day': {
    w: 300,
    h: 160,
    layers: [
      {
        k: 0,
        paint(s) {
          s.grad(0, s.h, [
            PAGE_LIGHT,
            PAGE_LIGHT,
            '#e6f4ff',
            '#c9e9ff',
            '#addcff',
            '#94d1ff',
            '#a3dcff',
            '#c4ecff',
          ]);
          s.halo(232, 34, 9, 22, '#fff1c2');
          s.halo(232, 34, 9, 15, '#ffe08a');
          s.disc(232, 34, 9, '#ffc531');
          s.disc(229, 31, 3, '#ffe08a');
          cloud(s, 30, 52, 2, '#ffffff', '#ffd6e7');
          cloud(s, 150, 40, 1, '#ffffff', '#ffd6e7');
          cloud(s, 262, 70, 1, '#ffffff', '#ffd6e7');
        },
      },
      {
        k: 0.06,
        paint(a) {
          a.hills(106, 6, 0.035, 1.2, '#b6e27a', '#cdee98', rng(5));
          a.grad(146, a.h, ['#b6e27a', PAGE_LIGHT]);
        },
      },
      {
        k: 0.14,
        paint(b) {
          const t = b.hills(122, 5, 0.05, 3.1, '#7fcf5a', '#9be15d', rng(6));
          flowers(b, t, 8, ['#ffffff', '#ff6fa0']);
          coop(b, 52, t[58]! + 1, true);
          tinyChick(b, 214, t[216]! - 5);
          b.grad(146, b.h, ['#7fcf5a', PAGE_LIGHT]);
        },
      },
      {
        k: 0.24,
        paint(c) {
          const t = c.hills(142, 3, 0.07, 0.4, '#3fb35c', '#58c96e', rng(7));
          grass(c, t, '#58c96e', 9);
          flowers(c, t, 10, MEADOW);
          fence(c, 138, '#fff3d6', '#d9c7a0', 9);
          c.grad(148, c.h, ['#3fb35c', PAGE_LIGHT]);
        },
      },
    ],
  },
  'hero-night': {
    w: 300,
    h: 160,
    animated: true,
    layers: [
      { k: 0, paint: (s, t) => nightSky(s, t) },
      {
        k: 0.06,
        paint(a) {
          a.hills(106, 6, 0.035, 1.2, '#232765', '#2d3277', rng(5));
          a.grad(146, a.h, ['#232765', PAGE_DARK]);
        },
      },
      {
        k: 0.14,
        paint(b) {
          const t = b.hills(122, 5, 0.05, 3.1, '#181b47', '#222659', rng(6));
          coop(b, 52, t[58]! + 1, false);
          b.rect(70, t[70]! - 1, 1, 1, '#ffc531');
          b.grad(146, b.h, ['#181b47', PAGE_DARK]);
        },
      },
      {
        k: 0.24,
        paint(c) {
          const t = c.hills(142, 3, 0.07, 0.4, '#0f1128', '#1b1e3f', rng(7));
          grass(c, t, '#1b1e3f', 9);
          fence(c, 138, '#2a2a45', '#1d1d33', 9);
          c.grad(148, c.h, ['#0f1128', PAGE_DARK]);
        },
      },
    ],
  },
  dusk: {
    w: 300,
    h: 110,
    layers: [
      {
        k: 0,
        paint(s) {
          s.grad(0, s.h, [
            '#1d1b46',
            '#3a2a63',
            '#6b3a72',
            '#a8487a',
            '#e2667a',
            '#ff8f6b',
            '#ffb36b',
            '#ffd38a',
          ]);
          stars(s, 40, 30, '#fff3d6', 11);
          s.disc(240, 70, 11, '#ffc531');
          s.halo(240, 70, 11, 18, '#ffb36b');
        },
      },
      { k: 0.05, paint: (a) => void a.hills(72, 5, 0.04, 2, '#4b2f63', '#5b3a72', rng(12)) },
      {
        k: 0.1,
        paint(b) {
          const t = b.hills(88, 2, 0.06, 1, '#2a1f3d', '#3a2b52', rng(13));
          grass(b, t, '#3a2b52', 4);
          b.rect(0, 96, b.w, 14, '#1d1729');
          fence(b, 84, '#e6d6b0', '#b59f7a', 12);
        },
      },
    ],
  },
  sunrise: {
    w: 300,
    h: 160,
    layers: [
      {
        k: 0,
        paint(s) {
          s.grad(0, s.h, [
            '#2a6fdb',
            '#3f8fea',
            '#62acf2',
            '#8fc8f5',
            '#c4dff2',
            '#ffd9a8',
            '#ffc27a',
            '#ffb066',
          ]);
          cloud(s, 14, 40, 2, '#ffffff', '#ffd6e7');
          cloud(s, 236, 30, 2, '#ffffff', '#ffd6e7');
          cloud(s, 262, 64, 1, '#ffffff', '#ffd6e7');
          s.halo(150, 122, 16, 30, '#ffe08a');
          s.disc(150, 122, 16, '#ffc531');
        },
      },
      { k: 0.08, paint: (a) => void a.hills(112, 7, 0.03, 0.8, '#7fcf5a', '#9be15d', rng(21)) },
      {
        k: 0.16,
        paint(b) {
          const t = b.hills(128, 4, 0.05, 2.2, '#3fb35c', '#58c96e', rng(22));
          grass(b, t, '#58c96e', 23);
          flowers(b, t, 24, MEADOW);
        },
      },
    ],
  },
  'mini-night': {
    w: 120,
    h: 60,
    layers: [
      {
        k: 0,
        paint(k) {
          k.grad(0, k.h, ['#0b0d24', '#11143a', '#1d2147', '#3a3275']);
          stars(k, 40, 34, '#fff3d6', 31);
          k.disc(96, 14, 5, '#fff3d6');
          const t = k.hills(46, 3, 0.08, 1, '#181b47', '#222659');
          coop(k, 20, t[24]! + 1, false);
        },
      },
    ],
  },
  'mini-dusk': {
    w: 120,
    h: 60,
    layers: [
      {
        k: 0,
        paint(k) {
          k.grad(0, k.h, ['#3a2a63', '#a8487a', '#ff8f6b', '#ffd38a']);
          k.disc(84, 40, 7, '#ffc531');
          k.hills(44, 3, 0.07, 2, '#4b2f63', '#5b3a72');
          k.hills(52, 2, 0.1, 1, '#2a1f3d', '#3a2b52');
          fence(k, 50, '#e6d6b0', '#b59f7a', 8);
        },
      },
    ],
  },
  'mini-day': {
    w: 120,
    h: 60,
    layers: [
      {
        k: 0,
        paint(k) {
          k.grad(0, k.h, ['#62acf2', '#8fc8f5', '#c4dff2', '#e8f4ff']);
          cloud(k, 12, 14, 1, '#ffffff', '#ffd6e7');
          cloud(k, 70, 9, 1, '#ffffff', '#ffd6e7');
          k.hills(40, 4, 0.06, 0.5, '#9be15d', '#b8f07a');
          const t = k.hills(49, 2, 0.1, 2, '#3fb35c', '#58c96e');
          flowers(k, t, 5, MEADOW);
        },
      },
    ],
  },
  'mini-og': {
    w: 120,
    h: 60,
    layers: [
      {
        k: 0,
        paint(k) {
          k.grad(0, k.h, ['#0b0d24', '#11143a', '#1d2147', '#3a3275']);
          stars(k, 40, 34, '#fff3d6', 31);
          k.disc(96, 14, 5, '#fff3d6');
          k.hills(46, 3, 0.08, 1, '#181b47', '#222659');
        },
      },
    ],
  },
  /** Ground strip that sits under app pages: grass, fence, a coop, page-coloured sky. */
  'meadow-day': {
    w: 300,
    h: 70,
    layers: [
      {
        k: 0,
        paint(k) {
          k.grad(0, 40, [PAGE_LIGHT, PAGE_LIGHT, '#e6f4ff', '#c9e9ff']);
          k.rect(0, 40, k.w, 30, '#c9e9ff');
          cloud(k, 40, 22, 1, '#ffffff', '#ffd6e7');
          cloud(k, 210, 14, 1, '#ffffff', '#ffd6e7');
          k.hills(44, 4, 0.035, 1.2, '#b6e27a', '#cdee98', rng(41));
          const t = k.hills(54, 3, 0.05, 3.1, '#7fcf5a', '#9be15d', rng(42));
          coop(k, 238, t[244]! + 1, true);
          flowers(k, t, 43, ['#ffffff', '#ff6fa0']);
          const f = k.hills(63, 2, 0.07, 0.4, '#3fb35c', '#58c96e', rng(44));
          grass(k, f, '#58c96e', 45);
          fence(k, 60, '#fff3d6', '#d9c7a0', 9);
          tinyChick(k, 64, f[66]! - 6);
        },
      },
    ],
  },
  'meadow-night': {
    w: 300,
    h: 70,
    animated: true,
    layers: [
      {
        k: 0,
        paint(k, tick) {
          k.grad(0, 44, [PAGE_DARK, PAGE_DARK, '#0b0d24', '#11143a', '#191c4c']);
          k.rect(0, 44, k.w, 26, '#191c4c');
          stars(k, 60, 34, '#fff3d6', 51, tick);
          k.disc(60, 16, 4, '#fff3d6');
          k.hills(44, 4, 0.035, 1.2, '#232765', '#2d3277', rng(41));
          const t = k.hills(54, 3, 0.05, 3.1, '#181b47', '#222659', rng(42));
          coop(k, 238, t[244]! + 1, false);
          k.rect(256, t[256]! - 1, 1, 1, '#ffc531');
          const f = k.hills(63, 2, 0.07, 0.4, '#0f1128', '#1b1e3f', rng(44));
          grass(k, f, '#1b1e3f', 45);
          fence(k, 60, '#2a2a45', '#1d1d33', 9);
        },
      },
    ],
  },
} satisfies Record<string, SceneDef>;

export type SceneName = keyof typeof SCENES;

export function paintBigText(
  ctx: CanvasRenderingContext2D,
  text: string,
  shadow: string,
  font: Record<string, Grid>,
) {
  const k = kit(ctx, text.length * 6 + 1, 9);
  const draw = (dx: number, dy: number, col: (y: number) => string) =>
    [...text].forEach((ch, i) =>
      font[ch]?.forEach((row, y) =>
        [...row].forEach((b, x) => {
          if (b === '1') k.px(i * 6 + x + dx, y + dy, col(y));
        }),
      ),
    );
  draw(1, 1, () => shadow);
  draw(0, 0, (y) => (y < 2 ? '#ffe08a' : y < 5 ? '#ffc531' : '#e89b0c'));
}
