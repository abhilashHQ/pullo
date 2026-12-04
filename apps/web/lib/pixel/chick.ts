import type { Grid } from './sprites';

export const POSES = ['idle', 'work', 'wait', 'done', 'sleep', 'eat', 'egg'] as const;
export type Pose = (typeof POSES)[number];

type Pt = readonly [number, number];

const SIZE = 24;

/** Procedural 24×24 chick. frame 1 is the alternate frame (blink, laptop flicker, worm wiggle). */
export function chick(pose: Pose, frame: 0 | 1 = 0): Grid {
  const g: string[][] = Array.from({ length: SIZE }, () => Array<string>(SIZE).fill('.'));
  const set = (x: number, y: number, c: string) => {
    const row = g[y];
    if (row && x >= 0 && x < SIZE) row[x] = c;
  };
  const each = (pts: readonly Pt[], c: string) => pts.forEach(([x, y]) => set(x, y, c));

  const cx = 12,
    cy = 13,
    rx = 9.3,
    ry = 8.7;
  for (let y = 0; y < SIZE; y++)
    for (let x = 0; x < SIZE; x++) {
      const nx = (x + 0.5 - cx) / rx;
      const ny = (y + 0.5 - cy) / ry;
      const r = nx * nx + ny * ny;
      if (r > 1) continue;
      const v = nx * 0.5 + ny * 0.82 + (r > 0.82 ? 0.18 : 0);
      set(x, y, v < -0.48 ? 'H' : v < 0.32 ? 'Y' : v < 0.72 ? 'S' : 'D');
    }

  each(
    [
      [12, 3],
      [11, 3],
      [13, 1],
      [13, 4],
    ],
    'Y',
  );
  each(
    [
      [11, 2],
      [12, 1],
    ],
    'H',
  );
  each(
    [
      [4, 16],
      [5, 17],
      [19, 16],
    ],
    'S',
  );
  each(
    [
      [5, 18],
      [6, 19],
      [18, 17],
      [18, 18],
      [17, 19],
    ],
    'D',
  );
  each(
    [
      [5, 14],
      [6, 14],
      [17, 14],
      [18, 14],
    ],
    'B',
  );

  const eyes = {
    open() {
      for (const x of [7, 8, 15, 16]) for (const y of [11, 12, 13]) set(x, y, 'K');
      set(7, 11, 'W');
      set(15, 11, 'W');
    },
    blink() {
      for (const x of [7, 8, 15, 16]) set(x, 12, 'K');
    },
    happy() {
      each(
        [
          [6, 12],
          [7, 11],
          [8, 11],
          [9, 12],
          [14, 12],
          [15, 11],
          [16, 11],
          [17, 12],
        ],
        'K',
      );
    },
    closed() {
      each(
        [
          [6, 12],
          [7, 13],
          [8, 13],
          [9, 12],
          [14, 12],
          [15, 13],
          [16, 13],
          [17, 12],
        ],
        'K',
      );
    },
    down() {
      for (const x of [7, 8, 15, 16]) for (const y of [12, 13]) set(x, y, 'K');
    },
  };
  const beak = () => {
    each(
      [
        [10, 14],
        [11, 14],
        [12, 14],
      ],
      'O',
    );
    each(
      [
        [13, 14],
        [11, 15],
        [12, 15],
      ],
      'o',
    );
  };
  const feet = () => {
    each(
      [
        [9, 22],
        [14, 22],
      ],
      'o',
    );
    each(
      [
        [8, 23],
        [9, 23],
        [10, 23],
        [13, 23],
        [14, 23],
        [15, 23],
      ],
      'O',
    );
  };

  switch (pose) {
    case 'idle':
      (frame ? eyes.blink : eyes.open)();
      beak();
      feet();
      break;
    case 'done':
      eyes.happy();
      beak();
      feet();
      each(
        [
          [2, 5],
          [21, 4],
        ],
        'H',
      );
      each(
        [
          [20, 7],
          [3, 8],
        ],
        'Y',
      );
      break;
    case 'sleep':
      eyes.closed();
      beak();
      feet();
      break;
    case 'wait':
      (frame ? eyes.blink : eyes.open)();
      beak();
      feet();
      each(
        [
          [6, 9],
          [7, 9],
          [8, 8],
          [15, 8],
          [16, 9],
          [17, 9],
        ],
        'K',
      );
      each(
        [
          [20, 7],
          [19, 8],
          [20, 8],
          [20, 9],
        ],
        'C',
      );
      break;
    case 'work':
      eyes.down();
      beak();
      feet();
      for (let x = 5; x <= 18; x++) for (let y = 16; y <= 20; y++) set(x, y, y === 16 ? 'g' : 'G');
      set(11, 18, frame ? 'H' : 'L');
      set(12, 18, frame ? 'H' : 'L');
      for (let x = 3; x <= 20; x++) set(x, 21, 'T');
      each(
        [
          [4, 15],
          [19, 15],
        ],
        'S',
      );
      break;
    case 'eat': {
      eyes.happy();
      feet();
      each(
        [
          [10, 14],
          [11, 14],
          [12, 14],
        ],
        'O',
      );
      set(13, 14, 'o');
      each(
        [
          [11, 15],
          [12, 15],
        ],
        'K',
      );
      each(
        [
          [10, 16],
          [11, 16],
          [12, 16],
          [13, 16],
        ],
        'o',
      );
      const worm: Pt[] = frame
        ? [
            [14, 15],
            [15, 16],
            [15, 17],
            [16, 18],
            [16, 19],
          ]
        : [
            [14, 15],
            [15, 15],
            [16, 16],
            [16, 17],
            [17, 18],
          ];
      worm.forEach(([x, y], i) => set(x, y, i % 2 ? 'm' : 'M'));
      break;
    }
    case 'egg':
      eyes.open();
      beak();
      for (let y = 15; y < SIZE; y++) g[y]!.fill('.');
      for (let y = 14; y < SIZE; y++)
        for (let x = 0; x < SIZE; x++) {
          const nx = (x + 0.5 - 12) / 9.6;
          const ny = (y + 0.5 - 15) / 8.6;
          if (nx * nx + ny * ny > 1 || y > 22) continue;
          if (y < (x % 4 < 2 ? 15 : 16)) continue;
          set(x, y, nx * 0.6 + ny * 0.6 > 0.35 ? 'e' : 'E');
        }
      break;
  }
  return g.map((r) => r.join(''));
}

/** Which poses have a second frame, and how it is timed (in 180ms ticks). */
export const ANIM: Partial<Record<Pose, (tick: number) => 0 | 1>> = {
  idle: (t) => (t % 18 === 0 ? 1 : 0),
  wait: (t) => (t % 14 === 0 ? 1 : 0),
  work: (t) => (t % 2 ? 1 : 0),
  eat: (t) => (t % 4 < 2 ? 1 : 0),
};
