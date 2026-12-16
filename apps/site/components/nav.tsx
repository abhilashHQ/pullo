'use client';

import { Menu, X } from 'lucide-react';
import Image from 'next/image';
import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import idleHead from '@/assets/mascot/idle-head.webp';
import { ADRS, LINKS, REPO } from '@/lib/links';

function subscribeScroll(cb: () => void) {
  addEventListener('scroll', cb, { passive: true });
  return () => removeEventListener('scroll', cb);
}

export function Logo() {
  return (
    <span className="logo">
      <span className="logo-mark">
        <Image src={idleHead} alt="" width={28} height={28} />
      </span>
      vouch
    </span>
  );
}

export function Nav() {
  const scrolled = useSyncExternalStore(
    subscribeScroll,
    () => scrollY > 240,
    () => false,
  );
  const [open, setOpen] = useState(false);
  const pill = useRef<HTMLElement>(null);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(false);
    const onDown = (e: PointerEvent) => {
      if (!pill.current?.contains(e.target as Node)) setOpen(false);
    };
    addEventListener('keydown', onKey);
    addEventListener('pointerdown', onDown);
    return () => {
      removeEventListener('keydown', onKey);
      removeEventListener('pointerdown', onDown);
    };
  }, [open]);

  return (
    <header className={`nav${scrolled ? ' scrolled' : ''}`}>
      <div className="wrap">
        <a href="#top" aria-label="vouch, back to top">
          <Logo />
        </a>
        <nav className="nav-pill" aria-label="Main" ref={pill}>
          <button
            className="menu"
            type="button"
            aria-expanded={open}
            aria-controls="nav-menu"
            onClick={() => setOpen((o) => !o)}
          >
            {open ? <X size={16} aria-hidden /> : <Menu size={16} aria-hidden />}
            <span className="lbl">Menu</span>
            <span className="sr-only">{open ? 'Close menu' : 'Open menu'}</span>
          </button>
          <div className="links">
            {LINKS.map((l) => (
              <a key={l.href} href={l.href}>
                {l.label}
              </a>
            ))}
          </div>
          <div id="nav-menu" className="nav-menu" hidden={!open}>
            {LINKS.map((l) => (
              <a key={l.href} href={l.href} onClick={() => setOpen(false)}>
                {l.label}
              </a>
            ))}
            <a href={ADRS} onClick={() => setOpen(false)}>
              Decision records
            </a>
          </div>
          <a className="cta" href={REPO}>
            <i aria-hidden />
            Read the code
          </a>
        </nav>
        <div className="nav-right">
          <a href={ADRS} className="hide-md">
            ADRs
          </a>
          <a href={REPO} className="btn white sm">
            Star on GitHub
          </a>
        </div>
      </div>
    </header>
  );
}
