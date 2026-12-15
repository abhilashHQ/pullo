import type { Metadata } from 'next';
import { Geist_Mono } from 'next/font/google';
import localFont from 'next/font/local';
import { THEME_SCRIPT } from '@/lib/theme-script';
import './globals.css';

const switzer = localFont({
  src: './fonts/Switzer-Variable.woff2',
  variable: '--font-switzer',
  weight: '100 900',
  display: 'swap',
});
const geistMono = Geist_Mono({ variable: '--font-geist-mono', subsets: ['latin'] });

const SITE_URL = process.env.SITE_URL ?? 'https://pullo.example.com';

export const metadata: Metadata = {
  metadataBase: new URL(SITE_URL),
  title: 'pullo',
  description:
    'a coding agent that works in its own sealed sandbox, reruns your tests with only its diff applied, and opens the pull request once they pass.',
  openGraph: { type: 'website', siteName: 'pullo', url: '/' },
  twitter: { card: 'summary_large_image' },
};

export default function RootLayout({ children }: LayoutProps<'/'>) {
  return (
    <html
      lang="en"
      data-theme="light"
      suppressHydrationWarning
      className={`${switzer.variable} ${geistMono.variable} h-full antialiased`}
    >
      <head>
        <script dangerouslySetInnerHTML={{ __html: THEME_SCRIPT }} />
      </head>
      <body className="flex h-full overflow-hidden">{children}</body>
    </html>
  );
}
