import { chick, type Pose } from '@/lib/pixel/chick';
import {
  EGGS,
  PROPS,
  S16,
  toRects,
  type EggState,
  type Grid,
  type PropName,
  type SmallSprite,
} from '@/lib/pixel/sprites';

type Common = { size?: number; className?: string; title?: string };

export function PixelSvg({ grid, size, className, title }: Common & { grid: Grid }) {
  const w = grid[0]?.length ?? 0;
  const h = grid.length;
  return (
    <svg
      viewBox={`0 0 ${w} ${h}`}
      width={size}
      height={size === undefined ? undefined : (size * h) / w}
      className={`pixelated ${className ?? ''}`}
      shapeRendering="crispEdges"
      role={title ? 'img' : undefined}
      aria-label={title}
      aria-hidden={title ? undefined : true}
    >
      {toRects(grid).map((r) => (
        <rect
          key={`${r.x}-${r.y}`}
          x={r.x}
          y={r.y}
          width={r.w + 0.04}
          height={1.04}
          fill={r.fill}
        />
      ))}
    </svg>
  );
}

/** 24-grid chick for 40px and up. Use Sprite for anything smaller. */
export function Chick({
  pose = 'idle',
  frame = 0,
  ...rest
}: Common & { pose?: Pose; frame?: 0 | 1 }) {
  return <PixelSvg grid={chick(pose, frame)} {...rest} />;
}

/** 16-grid hinted sprite for 32px and below. */
export function Sprite({ name, ...rest }: Common & { name: SmallSprite }) {
  return <PixelSvg grid={S16[name]} {...rest} />;
}

export function Prop({ name, ...rest }: Common & { name: PropName }) {
  return <PixelSvg grid={PROPS[name]} {...rest} />;
}

export function Egg({ state, ...rest }: Common & { state: EggState }) {
  return <PixelSvg grid={EGGS[state]} {...rest} />;
}

export function eggList(pass: number, fail = 0, wait = 0): EggState[] {
  return [
    ...Array<EggState>(pass).fill('pass'),
    ...Array<EggState>(fail).fill('fail'),
    ...Array<EggState>(wait).fill('wait'),
  ];
}

/** A test run: one egg per test. Green tick passes, red crack fails, plain is pending. */
export function EggCarton({ eggs, className }: { eggs: EggState[]; className?: string }) {
  const pass = eggs.filter((e) => e === 'pass').length;
  return (
    <div
      className={`grid grid-cols-7 gap-0.5 rounded-xl bg-tray px-2 pt-2 pb-2.5 shadow-[inset_0_-4px_0_var(--tray-d)] ${className ?? ''}`}
      role="img"
      aria-label={`${pass} of ${eggs.length} tests pass`}
    >
      {eggs.map((e, i) => (
        <Egg key={i} state={e} className="h-auto w-full" />
      ))}
    </div>
  );
}
