import Link from 'next/link';
import { Mascot } from '@/components/mascot';
import { button } from '@/lib/ui';

export default function NotFound() {
  return (
    <main className="grid flex-1 place-items-center bg-bg px-6">
      <div className="grid justify-items-center gap-1 pb-[12vh] text-center">
        <Mascot pose="failed" size={128} />
        <h1 className="text-[28px] font-normal tracking-tight">nothing here.</h1>
        <p className="text-sm text-muted">this page doesn&apos;t exist, or it moved.</p>
        <Link href="/" className={`${button('primary')} mt-4`}>
          back home
        </Link>
      </div>
    </main>
  );
}
