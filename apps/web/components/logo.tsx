import { MascotHead } from './mascot';

export function LogoMark({ size = 28 }: { size?: number }) {
  return <MascotHead pose="idle" size={size} className="rounded-[8px]" />;
}

export function Logo() {
  return (
    <span className="flex items-center gap-2">
      <LogoMark />
      <span className="text-[15px] font-semibold tracking-tight">vouch</span>
    </span>
  );
}
