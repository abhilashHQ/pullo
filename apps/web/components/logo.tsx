import type { SmallSprite } from '@/lib/pixel/sprites';
import { Sprite } from './pixel/pixel';

export function LogoMark({
  className = 'size-6',
  sprite = 'head',
}: {
  className?: string;
  sprite?: SmallSprite;
}) {
  return <Sprite name={sprite} className={className} />;
}

export function Logo() {
  return (
    <span className="flex items-center gap-2.5">
      <LogoMark className="w-[26px]" />
      <span className="text-[19px] font-semibold tracking-[-0.04em]">pullo</span>
    </span>
  );
}
