import { toRects, type Grid } from './sprites';

/** Pixel grid as a standalone SVG string, for places that need a file or data URI (icon, OG card). */
export function gridSvg(grid: Grid, extra = ''): string {
  const w = grid[0]?.length ?? 0;
  const rects = toRects(grid)
    .map(
      (r) => `<rect x="${r.x}" y="${r.y}" width="${r.w + 0.04}" height="1.04" fill="${r.fill}"/>`,
    )
    .join('');
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${grid.length}" shape-rendering="crispEdges">${extra}${rects}</svg>`;
}

export const dataUri = (svg: string) =>
  `data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}`;
