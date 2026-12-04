import Image from 'next/image';
import day from '@/assets/bg/meadow-day.webp';
import night from '@/assets/bg/meadow-night.webp';

const IMG = 'object-cover object-[center_70%]';

/** Painted meadow behind the hero. Both images render and CSS on data-theme shows one. */
export function MeadowBackdrop({ className = '' }: { className?: string }) {
  return (
    <div
      aria-hidden
      className={`pointer-events-none overflow-hidden [mask-image:linear-gradient(to_bottom,transparent,#000_16%,#000_88%,transparent)] ${className}`}
    >
      <Image
        src={day}
        alt=""
        fill
        sizes="100vw"
        placeholder="blur"
        fetchPriority="high"
        className={`only-light ${IMG}`}
      />
      <Image
        src={night}
        alt=""
        fill
        sizes="100vw"
        placeholder="blur"
        fetchPriority="high"
        className={`only-dark ${IMG}`}
      />
    </div>
  );
}
