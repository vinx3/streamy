// Text metrics without a rasteriser: a conservative width estimate, and font glyph coverage.
import type { DeviceCaps } from '@streamy/protocol';

/** Optional exact measurement supplied by the renderer: width in px of `text`. */
export type Measure = (
  text: string,
  px: number,
  weight: number,
  family: 'inter' | 'mono',
) => number;

const NARROW = new Set("iIl.,:;'|!jtf ()[]1’");
const WIDE = new Set('mwMW@%');

/** Inter 600 advance estimate in em, slightly pessimistic. */
export function estimateWidth(
  text: string,
  px: number,
  _weight = 600,
  family: 'inter' | 'mono' = 'inter',
): number {
  if (family === 'mono') return [...text].length * 0.6 * px;
  let em = 0;
  for (const ch of text) {
    if (NARROW.has(ch)) em += 0.32;
    else if (WIDE.has(ch)) em += 0.9;
    else if (ch >= 'A' && ch <= 'Z') em += 0.7;
    else if (ch.charCodeAt(0) > 0x2e80) em += 1;
    else em += 0.58;
  }
  return em * px;
}

export function fontCovers(caps: DeviceCaps, fontId: number, text: string): boolean {
  const f = caps.fonts.find((x) => x[0] === fontId);
  if (!f) return false;
  for (const ch of text) {
    const cp = ch.codePointAt(0) ?? 0;
    if (!f[2].some(([lo, hi]) => cp >= lo && cp <= hi)) return false;
  }
  return true;
}

/** Characters a strftime format can produce, by code (spec 2.2). */
export function strftimeAlphabet(format: string): string {
  let out = '';
  for (let i = 0; i < format.length; i++) {
    const c = format.charAt(i);
    if (c !== '%') {
      out += c;
      continue;
    }
    const code = format.charAt(++i);
    if ('HMSdmyYej'.includes(code)) out += '0123456789 ';
    else if (code === 'I') out += '0123456789';
    else if (code === 'p') out += 'AMP';
    else if (code === 'a') out += 'SunMonTueWedThuFriSat';
    else if (code === 'b') out += 'JanFebMarAprMayJunJulAugSepOctNovDec';
    else out += code === '%' ? '%' : '?';
  }
  return out;
}
