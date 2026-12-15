import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ImageResponse } from 'next/og';

export const alt =
  'pullo: point it at a repo, get a PR back. a knitted cloud in a yellow hard hat holds a wrench and a code sign.';
export const size = { width: 1200, height: 630 };
export const contentType = 'image/png';

export default async function Image() {
  const mascot = await readFile(join(process.cwd(), 'assets/mascot/og-hero.png'), 'base64');
  return new ImageResponse(
    <div
      style={{
        width: '100%',
        height: '100%',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        padding: '0 80px',
        background: '#181818',
        color: '#f2f2f2',
      }}
    >
      <div style={{ display: 'flex', flexDirection: 'column', maxWidth: 680 }}>
        <div style={{ display: 'flex', fontSize: 34, fontWeight: 600, letterSpacing: '-0.03em' }}>
          pullo
        </div>
        <div
          style={{
            display: 'flex',
            flexDirection: 'column',
            marginTop: 36,
            fontSize: 84,
            lineHeight: 1,
            letterSpacing: '-0.045em',
          }}
        >
          <span>point it at a repo.</span>
          <span>get a PR back.</span>
        </div>
        <div style={{ display: 'flex', marginTop: 28, fontSize: 26, color: '#a6a6a6' }}>
          tests rerun in a sealed sandbox before the PR opens.
        </div>
      </div>
      {/* eslint-disable-next-line jsx-a11y/alt-text, @next/next/no-img-element */}
      <img src={`data:image/png;base64,${mascot}`} width={360} height={360} />
    </div>,
    size,
  );
}
