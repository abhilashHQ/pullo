import Link from 'next/link';
import { Prop } from '@/components/pixel/pixel';
import { Scene } from '@/components/pixel/scene';

export default function NotFound() {
  return (
    <main className="relative isolate grid flex-1 place-items-center overflow-hidden px-6">
      <Scene
        light="meadow-day"
        dark="meadow-night"
        position="bottom"
        className="absolute inset-x-0 bottom-0 -z-10 h-[36vh] min-h-52"
      />
      <div className="grid justify-items-center gap-3 pb-[20vh] text-center">
        <Prop name="shell" size={120} title="an empty eggshell" />
        <div className="font-pixel text-5xl font-bold text-accent">404</div>
        <p className="text-muted">this one didn&apos;t hatch.</p>
        <Link
          href="/"
          className="mt-2 rounded-full bg-fg px-[18px] py-2.5 text-sm font-medium text-bg transition hover:opacity-90"
        >
          back to the coop
        </Link>
      </div>
    </main>
  );
}
