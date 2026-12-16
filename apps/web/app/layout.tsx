import type { Metadata } from 'next';
import { Geist_Mono } from 'next/font/google';
import { THEME_SCRIPT } from '@/lib/theme-script';
import './globals.css';

const geistMono = Geist_Mono({ variable: '--font-geist-mono', subsets: ['latin'] });

const SITE_URL = process.env.SITE_URL ?? 'https://vouch.example.com';

export const metadata: Metadata = {
  metadataBase: new URL(SITE_URL),
  title: 'vouch',
  description:
    'a coding agent that works in its own sealed sandbox, reruns your tests with only its diff applied, and opens the pull request once they pass.',
  openGraph: { type: 'website', siteName: 'vouch', url: '/' },
  twitter: { card: 'summary_large_image' },
};

export default function RootLayout({ children }: LayoutProps<'/'>) {
  return (
    <html
      lang="en"
      data-theme="light"
      suppressHydrationWarning
      className={`${geistMono.variable} h-full antialiased`}
    >
      <head>
        <script dangerouslySetInnerHTML={{ __html: THEME_SCRIPT }} />
        <link rel="preconnect" href="https://api.fontshare.com" crossOrigin="" />
        <link
          rel="stylesheet"
          href="https://api.fontshare.com/v2/css?f[]=switzer@400,500,600&display=swap"
        />
      </head>
      <body className="flex h-full overflow-hidden">{children}</body>
    </html>
  );
}
