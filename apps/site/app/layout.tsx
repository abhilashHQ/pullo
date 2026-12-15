import type { Metadata } from 'next';
import { Geist_Mono, Pixelify_Sans } from 'next/font/google';
import { THEME_SCRIPT } from '@/lib/theme-script';
import './globals.css';

const geistMono = Geist_Mono({ variable: '--font-geist-mono', subsets: ['latin'] });
const pixelify = Pixelify_Sans({
  variable: '--font-pixelify',
  subsets: ['latin'],
  weight: ['500', '700'],
});

export const metadata: Metadata = {
  metadataBase: new URL('https://pullo-agent.vercel.app'),
  title: 'pullo · point it at a repo, get a PR back',
  description:
    'a cloud coding agent. point it at a GitHub repo, ask in chat, watch it work in a sandbox, get a pull request. with permission modes, a Codex runtime and multi-tenant fair scheduling.',
  openGraph: { type: 'website', siteName: 'pullo', url: '/' },
};

export default function RootLayout({ children }: LayoutProps<'/'>) {
  return (
    <html
      lang="en"
      data-theme="light"
      suppressHydrationWarning
      className={`${geistMono.variable} ${pixelify.variable} antialiased`}
    >
      <head>
        <script dangerouslySetInnerHTML={{ __html: THEME_SCRIPT }} />
        <link rel="preconnect" href="https://api.fontshare.com" crossOrigin="" />
        <link
          rel="stylesheet"
          href="https://api.fontshare.com/v2/css?f[]=general-sans@400,500,600&display=swap"
        />
      </head>
      <body>{children}</body>
    </html>
  );
}
