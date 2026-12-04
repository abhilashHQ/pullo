import type { Metadata } from 'next';
import Link from 'next/link';
import { Logo } from '@/components/logo';
import { Scene } from '@/components/pixel/scene';
import { LoginForm } from './login-form';

export const metadata: Metadata = { title: 'sign in · pullo' };

export default function LoginPage() {
  return (
    <main className="relative isolate grid flex-1 place-items-center overflow-hidden px-6">
      <Scene
        light="hero-day"
        dark="hero-night"
        position="bottom"
        className="absolute inset-0 -z-10"
      />
      <Link href="/" className="absolute top-6 left-6" aria-label="pullo home">
        <Logo />
      </Link>
      <LoginForm />
    </main>
  );
}
