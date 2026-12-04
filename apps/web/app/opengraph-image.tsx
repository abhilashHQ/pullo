import { ImageResponse } from 'next/og';
import { chick } from '@/lib/pixel/chick';
import { dataUri, gridSvg } from '@/lib/pixel/svg';

export const alt =
  'pullo: point it at a repo, get a PR back. a pixel chick sits under a night sky over hills.';
export const size = { width: 1200, height: 630 };
export const contentType = 'image/png';

const INK = '#0b0b0d';
const W = 300;
const H = 158;

function rng(seed: number) {
  let s = seed;
  return () => (s = (s * 16807) % 2147483647) / 2147483647;
}

function hills(base: number, amp: number, f: number, ph: number, col: string, rim: string) {
  let out = '';
  for (let x = 0; x < W; x++) {
    const t = Math.round(
      base + amp * Math.sin(x * f + ph) + amp * 0.45 * Math.sin(x * f * 2.7 + ph * 1.9),
    );
    out += `<rect x="${x}" y="${t}" width="1.04" height="${H - t}" fill="${col}"/><rect x="${x}" y="${t}" width="1.04" height="1" fill="${rim}"/>`;
  }
  return out;
}

function night() {
  const r = rng(31);
  let stars = '';
  for (let i = 0; i < 90; i++) {
    const x = Math.floor(r() * W);
    const y = Math.floor(r() * 80);
    if (x < 190 && y > 14) continue;
    stars += `<rect x="${x}" y="${y}" width="1" height="1" fill="#fff3d6" opacity="${r() < 0.3 ? 1 : 0.6}"/>`;
  }
  const bands = ['#0b0b0d', '#0b0d24', '#11143a', '#191c4c', '#262764']
    .map((c, i) => `<rect x="0" y="${84 + i * 10}" width="${W}" height="${H}" fill="${c}"/>`)
    .join('');
  const moon = `<circle cx="250" cy="30" r="9" fill="#fff3d6"/><circle cx="247" cy="28" r="2" fill="#e6d6b0"/>`;
  return dataUri(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" shape-rendering="crispEdges"><rect width="${W}" height="${H}" fill="${INK}"/>${bands}${stars}${moon}` +
      hills(110, 6, 0.035, 1.2, '#232765', '#2d3277') +
      hills(126, 5, 0.05, 3.1, '#181b47', '#222659') +
      hills(144, 3, 0.07, 0.4, '#0f1128', '#1b1e3f') +
      `</svg>`,
  );
}

export default function Image() {
  return new ImageResponse(
    <div
      style={{
        width: '100%',
        height: '100%',
        display: 'flex',
        position: 'relative',
        background: INK,
      }}
    >
      {/* eslint-disable-next-line jsx-a11y/alt-text, @next/next/no-img-element */}
      <img
        src={night()}
        width={1200}
        height={632}
        style={{ position: 'absolute', top: 0, left: 0 }}
      />
      {/* eslint-disable-next-line jsx-a11y/alt-text, @next/next/no-img-element */}
      <img
        src={dataUri(gridSvg(chick('done')))}
        width={240}
        height={240}
        style={{ position: 'absolute', right: 120, bottom: 70 }}
      />
      <div
        style={{ display: 'flex', flexDirection: 'column', padding: '72px 80px', color: '#eeeef1' }}
      >
        <div
          style={{
            display: 'flex',
            fontSize: 34,
            fontWeight: 600,
            letterSpacing: '-0.04em',
            color: '#ffc531',
          }}
        >
          pullo
        </div>
        <div
          style={{
            display: 'flex',
            flexDirection: 'column',
            marginTop: 36,
            fontSize: 92,
            lineHeight: 0.98,
            letterSpacing: '-0.055em',
          }}
        >
          <span>point it at a repo.</span>
          <span>get a PR back.</span>
        </div>
        <div
          style={{ display: 'flex', marginTop: 28, fontSize: 26, color: '#9b9ba6', maxWidth: 640 }}
        >
          tests rerun in a sealed sandbox before the PR opens.
        </div>
      </div>
    </div>,
    size,
  );
}
