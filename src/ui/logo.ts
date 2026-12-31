/**
 * tessera-code mark — four mosaic tiles (tessera = a mosaic tile) in a 2×2 grid, after the app's TesseraMark:
 * blue → indigo → violet → pink gradients, the bottom-right tile tilted 8°. One geometry drives the terminal icon
 * (half-block characters, two pixels per cell) and the SVG/PNG assets (scripts/gen-assets.ts).
 *
 * Terminal pixel map: 24×24, four 9×9 tiles (subtle 1.2-pixel corner radius) with a 2-pixel grout gap and 2-pixel
 * outer margin; the bottom-right tile is tilted 8° and fits inside the margin without clipping. Each tile is a linear
 * gradient (from → to in tile-local uv space, two colors). Pixels are supersampled and partial coverage is blended
 * toward the app's dark background so the tilted tile stays smooth in the terminal instead of stair-stepping.
 */
const GRID = 24;
const TILE = 9;
const GAP = 2;
const MARGIN = 2;
const FAR = MARGIN + TILE + GAP;
const RADIUS = 1.2;
const SUBSAMPLES = 8;
const DARK_BG = '#0f1014';

interface Tile {
  char: string;
  /** tile origin in the pixel grid */
  x: number;
  y: number;
  /** rotation around the tile's own center (the app mark tilts the bottom-right tile 8°) */
  rotate?: number;
  /** gradient direction in tile-local uv space: from → to (colors: from → to) */
  from: [number, number];
  to: [number, number];
  colors: [string, string];
}

const TILES: Tile[] = [
  { char: 'a', x: MARGIN, y: MARGIN, from: [0, 0], to: [1, 1], colors: ['#6b8afd', '#4a52f0'] },
  { char: 'b', x: FAR, y: MARGIN, from: [1, 0], to: [0, 1], colors: ['#a06bfd', '#6b8afd'] },
  { char: 'c', x: MARGIN, y: FAR, from: [0, 1], to: [1, 0], colors: ['#8f7bff', '#c47bff'] },
  { char: 'd', x: FAR, y: FAR, rotate: 8, from: [1, 1], to: [0, 0], colors: ['#c47bff', '#ff8fa8'] },
];

function hexToRgb(hex: string): [number, number, number] {
  const n = parseInt(hex.slice(1), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

function mix(a: string, b: string, t: number): string {
  const ca = hexToRgb(a);
  const cb = hexToRgb(b);
  const channel = (i: number) => Math.round(ca[i]! + (cb[i]! - ca[i]!) * t);
  return `#${[0, 1, 2].map((i) => channel(i).toString(16).padStart(2, '0')).join('')}`;
}

const clamp01 = (v: number) => Math.max(0, Math.min(1, v));

/** The point's local position inside `tile` (0..TILE) when it falls in the rounded tile, else undefined. */
function tileLocal(tile: Tile, px: number, py: number): [number, number] | undefined {
  let x = px - tile.x;
  let y = py - tile.y;
  if (tile.rotate) {
    const c = TILE / 2;
    const a = (tile.rotate * Math.PI) / 180;
    const dx = x - c;
    const dy = y - c;
    x = dx * Math.cos(a) + dy * Math.sin(a) + c; // inverse of the tile's rotation
    y = -dx * Math.sin(a) + dy * Math.cos(a) + c;
  }
  const straight = TILE / 2 - RADIUS;
  const qx = Math.max(Math.abs(x - TILE / 2) - straight, 0);
  const qy = Math.max(Math.abs(y - TILE / 2) - straight, 0);
  return qx * qx + qy * qy <= RADIUS * RADIUS ? [x, y] : undefined;
}

/** The gradient color at local position (lx, ly) of `tile`. */
function gradientAt(tile: Tile, lx: number, ly: number): string {
  const u = clamp01(lx / TILE);
  const v = clamp01(ly / TILE);
  const gx = tile.to[0] - tile.from[0];
  const gy = tile.to[1] - tile.from[1];
  const t = clamp01(((u - tile.from[0]) * gx + (v - tile.from[1]) * gy) / (gx * gx + gy * gy || 1));
  return mix(tile.colors[0], tile.colors[1], t);
}

/** Supersampled color of one pixel: coverage blends the gradient with the dark background for smooth corners. */
function samplePixel(x: number, y: number): { char: string; color?: string } {
  let best: { tile: Tile; count: number; lx: number; ly: number } | undefined;
  for (const tile of TILES) {
    let count = 0;
    let lx = 0;
    let ly = 0;
    for (let sy = 0; sy < SUBSAMPLES; sy++) {
      for (let sx = 0; sx < SUBSAMPLES; sx++) {
        const hit = tileLocal(tile, x + (sx + 0.5) / SUBSAMPLES, y + (sy + 0.5) / SUBSAMPLES);
        if (!hit) continue;
        count++;
        lx += hit[0];
        ly += hit[1];
      }
    }
    if (count > (best?.count ?? 0)) best = { tile, count, lx: lx / count, ly: ly / count };
  }
  if (!best) return { char: '.' };
  const alpha = best.count / (SUBSAMPLES * SUBSAMPLES);
  const color = gradientAt(best.tile, best.lx, best.ly);
  return { char: best.tile.char, color: alpha >= 1 ? color : mix(DARK_BG, color, alpha) };
}

/** Pixel map of the mark: tile letters (a-d) and '.' for transparent — kept as rows for reference/tests. */
export const ICON_MAP: string[] = [];
const PIXEL_COLORS: Array<Array<string | undefined>> = [];
for (let y = 0; y < GRID; y++) {
  let row = '';
  const colors: Array<string | undefined> = [];
  for (let x = 0; x < GRID; x++) {
    const pixel = samplePixel(x, y);
    row += pixel.char;
    colors.push(pixel.color);
  }
  ICON_MAP.push(row);
  PIXEL_COLORS.push(colors);
}

/** Deterministic color of a pixel of the mark, or undefined for a transparent one. */
export function pixelColor(x: number, y: number): string | undefined {
  return PIXEL_COLORS[y]?.[x];
}

export const ICON_WIDTH = GRID;
export const ICON_HEIGHT = GRID;

export interface IconCell {
  char: string;
  fg?: string;
  bg?: string;
}

/** Icon as terminal cells: each cell is "▀" with the top pixel as foreground and the bottom one as background. */
export function iconCells(): IconCell[][] {
  const rows: IconCell[][] = [];
  for (let y = 0; y < ICON_HEIGHT; y += 2) {
    const row: IconCell[] = [];
    for (let x = 0; x < ICON_WIDTH; x++) {
      const top = pixelColor(x, y);
      const bottom = pixelColor(x, y + 1);
      if (top && bottom) row.push({ char: '▀', fg: top, bg: bottom });
      else if (top) row.push({ char: '▀', fg: top });
      else if (bottom) row.push({ char: '▄', fg: bottom });
      else row.push({ char: ' ' });
    }
    rows.push(row);
  }
  return rows;
}

/** Truecolor ANSI rendering for non-Ink output (REPL / print banners). */
export function iconAnsi(): string[] {
  return iconCells().map((row) =>
    row
      .map((cell) => {
        if (!cell.fg) return cell.char;
        const [r, g, b] = hexToRgb(cell.fg);
        const bg = cell.bg ? `\x1b[48;2;${hexToRgb(cell.bg).join(';')}m` : '';
        return `\x1b[38;2;${r};${g};${b}m${bg}${cell.char}\x1b[0m`;
      })
      .join(''),
  );
}

/** The four tiles in the 48-unit viewBox of the app's TesseraMark (SVG assets). */
const SVG_TILES: Array<{ x: number; y: number; rotate?: string; x1: number; y1: number; x2: number; y2: number; colors: [string, string] }> = [
  { x: 6, y: 6, x1: 0, y1: 0, x2: 1, y2: 1, colors: ['#6b8afd', '#4a52f0'] },
  { x: 25, y: 6, x1: 1, y1: 0, x2: 0, y2: 1, colors: ['#a06bfd', '#6b8afd'] },
  { x: 6, y: 25, x1: 0, y1: 1, x2: 1, y2: 0, colors: ['#8f7bff', '#c47bff'] },
  { x: 25.5, y: 25.5, rotate: 'rotate(8 34 34)', x1: 1, y1: 1, x2: 0, y2: 0, colors: ['#c47bff', '#ff8fa8'] },
];

function tileGradientDefs(): string {
  return SVG_TILES.map(
    (t, i) =>
      `<linearGradient id="tg${i + 1}" x1="${t.x1}" y1="${t.y1}" x2="${t.x2}" y2="${t.y2}"><stop offset="0" stop-color="${t.colors[0]}"/><stop offset="1" stop-color="${t.colors[1]}"/></linearGradient>`,
  ).join('\n');
}

function tileRects(): string {
  return SVG_TILES.map(
    (t, i) => `<rect x="${t.x}" y="${t.y}" width="17" height="17" rx="5" fill="url(#tg${i + 1})"${t.rotate ? ` transform="${t.rotate}"` : ''}/>`,
  ).join('\n');
}

/** SVG icon: the four-tile mark, optionally on a dark app-icon plate. */
export function iconSvg(size = 512, plate = true): string {
  const bg = plate ? `<rect width="${size}" height="${size}" rx="${size * 0.22}" fill="url(#plate)"/>\n` : '';
  const plateDef = plate
    ? `<linearGradient id="plate" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#0b1020"/><stop offset="1" stop-color="#1e1b4b"/></linearGradient>\n`
    : '';
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 ${size} ${size}">\n<title>tessera-code</title>\n<defs>\n${plateDef}${tileGradientDefs()}\n</defs>\n${bg}<g transform="scale(${size / 48})">\n${tileRects()}\n</g>\n</svg>\n`;
}

/** Social/preview thumbnail (1280x640): mark, name and tagline on a dark background. */
export function thumbnailSvg(version: string): string {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="1280" height="640" viewBox="0 0 1280 640">
<title>tessera-code</title>
<defs><linearGradient id="bg" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#0b1020"/><stop offset="1" stop-color="#1e1b4b"/></linearGradient>
${tileGradientDefs()}</defs>
<rect width="1280" height="640" fill="url(#bg)"/>
<g transform="translate(110 140) scale(7.5)">
${tileRects()}
</g>
<text x="540" y="290" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="84" font-weight="700" fill="#f8fafc">tessera-code</text>
<text x="544" y="352" font-family="ui-sans-serif, -apple-system, Helvetica, sans-serif" font-size="34" fill="#a5b4fc">Fast, precise coding agent in your terminal</text>
<text x="544" y="410" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="26" fill="#64748b">$ tessera-code · v${version}</text>
</svg>
`;
}
