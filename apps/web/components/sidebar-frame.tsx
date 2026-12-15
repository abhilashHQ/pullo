'use client';

import { LogOut, Menu, PanelLeft, SquarePen, X } from 'lucide-react';
import Link from 'next/link';
import { useEffect, useState, useSyncExternalStore, type ReactNode } from 'react';
import { logoutAction } from '@/app/login/actions';
import { tool } from '@/lib/ui';
import { Logo, LogoMark } from './logo';
import { ThemeToggle } from './theme-toggle';

const KEY = 'pullo.sidebar';
const EVENT = 'pullo-sidebar';

function readCollapsed(): boolean {
  try {
    return localStorage.getItem(KEY) === 'collapsed';
  } catch {
    return false;
  }
}

function subscribe(onChange: () => void) {
  window.addEventListener(EVENT, onChange);
  window.addEventListener('storage', onChange);
  return () => {
    window.removeEventListener(EVENT, onChange);
    window.removeEventListener('storage', onChange);
  };
}

function toggle() {
  try {
    localStorage.setItem(KEY, readCollapsed() ? 'open' : 'collapsed');
  } catch {}
  window.dispatchEvent(new Event(EVENT));
}

function Panel({
  list,
  account,
  corner,
}: {
  list: ReactNode;
  account: ReactNode;
  corner: ReactNode;
}) {
  return (
    <>
      <div className="flex h-14 shrink-0 items-center justify-between px-3.5">
        <Link href="/chat" aria-label="pullo">
          <Logo />
        </Link>
        {corner}
      </div>
      <nav aria-label="Main" className="shrink-0 px-2 pt-1">
        <Link
          href="/chat"
          className="flex h-8 w-full items-center gap-2.5 rounded-lg px-2.5 text-[13px] text-fg/75 transition-colors hover:bg-hover hover:text-fg"
        >
          <SquarePen className="size-4" />
          New chat
        </Link>
      </nav>
      <nav
        aria-label="Chats"
        className="no-scrollbar mt-3 min-h-0 min-w-0 flex-1 overflow-x-hidden overflow-y-auto px-2 pb-24"
      >
        {list}
      </nav>
      {account}
    </>
  );
}

export function SidebarFrame({ list, account }: { list: ReactNode; account: ReactNode }) {
  const collapsed = useSyncExternalStore(subscribe, readCollapsed, () => false);
  const [drawer, setDrawer] = useState(false);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'b') {
        e.preventDefault();
        toggle();
      }
      if (e.key === 'Escape') setDrawer(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  return (
    <>
      <header className="flex h-12 shrink-0 items-center gap-2 bg-chrome px-2.5 md:hidden">
        <button
          type="button"
          onClick={() => setDrawer(true)}
          className={tool}
          aria-label="Open sidebar"
          aria-expanded={drawer}
        >
          <Menu className="size-4" />
        </button>
        <Link href="/chat" aria-label="pullo" className="mr-auto">
          <Logo />
        </Link>
        <Link href="/chat" className={tool} aria-label="New chat" title="New chat">
          <SquarePen className="size-4" />
        </Link>
      </header>

      {drawer && (
        <div className="fixed inset-0 z-40 md:hidden" role="dialog" aria-modal aria-label="Sidebar">
          <button
            type="button"
            aria-label="Close sidebar"
            onClick={() => setDrawer(false)}
            className="absolute inset-0 bg-black/40"
          />
          <aside
            onClick={(e) => {
              if ((e.target as HTMLElement).closest('a')) setDrawer(false);
            }}
            className="drawer-in absolute inset-y-0 left-0 flex w-[min(17rem,85vw)] flex-col bg-chrome shadow-card"
          >
            <Panel
              list={list}
              account={account}
              corner={
                <button
                  type="button"
                  onClick={() => setDrawer(false)}
                  className={tool}
                  aria-label="Close sidebar"
                >
                  <X className="size-4" />
                </button>
              }
            />
          </aside>
        </div>
      )}

      {collapsed ? (
        <aside className="hidden w-[52px] shrink-0 flex-col items-center gap-1.5 bg-chrome py-3.5 md:flex">
          <Link href="/chat" aria-label="pullo" className="mb-2">
            <LogoMark />
          </Link>
          <button
            type="button"
            onClick={toggle}
            className={tool}
            title="Expand sidebar (Ctrl+B)"
            aria-label="Expand sidebar"
          >
            <PanelLeft className="size-4" />
          </button>
          <Link href="/chat" className={tool} title="New chat" aria-label="New chat">
            <SquarePen className="size-4" />
          </Link>
          <div className="mt-auto grid gap-1.5">
            <ThemeToggle />
            <form action={logoutAction}>
              <button className={tool} title="Sign out" aria-label="Sign out">
                <LogOut className="size-4" />
              </button>
            </form>
          </div>
        </aside>
      ) : (
        <aside
          aria-label="Sidebar"
          className="relative hidden w-64 shrink-0 flex-col bg-chrome md:flex"
        >
          <Panel
            list={list}
            account={account}
            corner={
              <button
                type="button"
                onClick={toggle}
                className={tool}
                title="Collapse sidebar (Ctrl+B)"
                aria-label="Collapse sidebar"
              >
                <PanelLeft className="size-4" />
              </button>
            }
          />
        </aside>
      )}
    </>
  );
}
