import Image, { type StaticImageData } from 'next/image';
import doneHead from '@/assets/mascot/done-head.webp';
import done from '@/assets/mascot/done.webp';
import failedHead from '@/assets/mascot/failed-head.webp';
import failed from '@/assets/mascot/failed.webp';
import hero from '@/assets/mascot/hero.webp';
import idleHead from '@/assets/mascot/idle-head.webp';
import idle from '@/assets/mascot/idle.webp';
import waitingHead from '@/assets/mascot/waiting-head.webp';
import waiting from '@/assets/mascot/waiting.webp';
import workingHead from '@/assets/mascot/working-head.webp';
import working from '@/assets/mascot/working.webp';
import type { RunStatus } from '@/lib/types';

export type Pose = 'idle' | 'working' | 'waiting' | 'done' | 'failed';

const FULL: Record<Pose | 'hero', StaticImageData> = { idle, working, waiting, done, failed, hero };
const HEAD: Record<Pose, StaticImageData> = {
  idle: idleHead,
  working: workingHead,
  waiting: waitingHead,
  done: doneHead,
  failed: failedHead,
};

const ALT: Record<Pose | 'hero', string> = {
  idle: 'the pullo cloud, ready',
  working: 'the pullo cloud at work',
  waiting: 'the pullo cloud, waiting for you',
  done: 'the pullo cloud, done',
  failed: 'the pullo cloud, stuck',
  hero: 'the pullo cloud with a wrench and a code sign',
};

export function poseFor(status: RunStatus | null): Pose {
  switch (status) {
    case 'running':
      return 'working';
    case 'waiting':
      return 'waiting';
    case 'succeeded':
      return 'done';
    case 'failed':
    case 'error':
      return 'failed';
    default:
      return 'idle';
  }
}

/** The full pose, for 40px and up. Below that the detail turns to mush, so use MascotHead. */
export function Mascot({
  pose,
  size,
  className = '',
  decorative = false,
  eager = false,
}: {
  pose: Pose | 'hero';
  size: number;
  className?: string;
  decorative?: boolean;
  /** Above the fold: load at once and at high priority. */
  eager?: boolean;
}) {
  return (
    <Image
      src={FULL[pose]}
      alt={decorative ? '' : ALT[pose]}
      width={size}
      height={size}
      {...(eager ? { loading: 'eager' as const, fetchPriority: 'high' as const } : {})}
      draggable={false}
      className={`select-none ${className}`}
    />
  );
}

/** The head and hat crop in a rounded tile, for 34px and under. */
export function MascotHead({
  pose,
  size = 28,
  className = '',
  title,
}: {
  pose: Pose;
  size?: number;
  className?: string;
  title?: string;
}) {
  return (
    <span
      className={`relative inline-block shrink-0 overflow-hidden rounded-[30%] bg-surface-3 ${className}`}
      style={{ width: size, height: size }}
      title={title}
    >
      <Image
        src={HEAD[pose]}
        alt={title ?? ''}
        width={size}
        height={size}
        draggable={false}
        className="size-full select-none"
      />
    </span>
  );
}
