import { Resvg } from '@resvg/resvg-js';

export interface CardOptions {
  width: number;
  height: number;
  /** Font files to use. When absent, installed system fonts are used. */
  fontFiles?: string[];
  fontFamily: string;
}

const BACKGROUNDS = ['#1f2937', '#1e3a5f', '#3b1f4a', '#1f4a3b', '#4a3b1f'];

const escapeXml = (text: string) =>
  text.replace(
    /[<>&'"]/g,
    (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', "'": '&apos;', '"': '&quot;' })[c] ?? c,
  );

/** Greedy word wrap; words longer than a line are kept whole rather than split. */
export function wrapText(text: string, maxChars: number): string[] {
  const lines: string[] = [];
  let line = '';
  for (const word of text.trim().split(/\s+/).filter(Boolean)) {
    if (!line) line = word;
    else if (line.length + 1 + word.length <= maxChars) line += ` ${word}`;
    else {
      lines.push(line);
      line = word;
    }
  }
  if (line) lines.push(line);
  return lines;
}

/** Font size by text length, so long scenes still fit without truncating anything. */
export function layout(text: string, width: number): { fontSize: number; lines: string[] } {
  for (const fontSize of [72, 60, 52, 44, 38]) {
    const maxChars = Math.floor((width - 160) / (fontSize * 0.56));
    const lines = wrapText(text, maxChars);
    if (lines.length * fontSize * 1.3 <= width * 1.1) return { fontSize, lines };
  }
  const fontSize = 32;
  return { fontSize, lines: wrapText(text, Math.floor((width - 160) / (fontSize * 0.56))) };
}

/**
 * One storyboard scene as an SVG card: the scene text centred on a solid background, and on the
 * first card a disclosure badge (e.g. "Ad" / "Iklan"). Nothing else is drawn, so the video shows
 * exactly the on-screen text that compliance checked.
 */
export function cardSvg(
  text: string,
  index: number,
  options: CardOptions & { badge?: string },
): string {
  const { width, height } = options;
  const { fontSize, lines } = layout(text, width);
  const lineHeight = fontSize * 1.3;
  const top = height / 2 - ((lines.length - 1) * lineHeight) / 2;
  const tspans = lines
    .map(
      (line, i) =>
        `<tspan x="${width / 2}" y="${(top + i * lineHeight).toFixed(1)}">${escapeXml(line)}</tspan>`,
    )
    .join('');
  const badge =
    options.badge && index === 0
      ? `<rect x="60" y="120" rx="18" width="${options.badge.length * 30 + 60}" height="80" fill="#ffffff" fill-opacity="0.92"/>` +
        `<text x="90" y="176" font-size="44" font-weight="bold" fill="#111827" font-family="${options.fontFamily}">${escapeXml(options.badge)}</text>`
      : '';
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">` +
    `<rect width="100%" height="100%" fill="${BACKGROUNDS[index % BACKGROUNDS.length]}"/>` +
    badge +
    `<text text-anchor="middle" dominant-baseline="middle" font-size="${fontSize}" font-weight="bold" fill="#ffffff" ` +
    `font-family="${options.fontFamily}">${tspans}</text></svg>`
  );
}

export function renderCardPng(svg: string, options: CardOptions): Buffer {
  const resvg = new Resvg(svg, {
    fitTo: { mode: 'width', value: options.width },
    font: options.fontFiles?.length
      ? {
          fontFiles: options.fontFiles,
          loadSystemFonts: false,
          defaultFontFamily: options.fontFamily,
        }
      : { loadSystemFonts: true },
  });
  return resvg.render().asPng();
}
