import type { Metadata } from 'next';
import Link from 'next/link';
import { Logo } from '@/components/logo';
import { ThemeToggle } from '@/components/theme-toggle';
import { LoginForm } from './login-form';

export const metadata: Metadata = { title: 'sign in · pullo' };

export default function LoginPage() {
  return (
    <main className="relative grid flex-1 place-items-center overflow-y-auto bg-chrome px-4">
      <Link href="/" className="absolute top-4 left-4" aria-label="pullo home">
        <Logo />
      </Link>
      <ThemeToggle className="absolute top-4 right-4" />
      <LoginForm />
    </main>
  );
}
