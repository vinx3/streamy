// Palette and tones (spec 6.3). The table is normative; a Jest test pins it.
import type { Theme } from '@streamy/types';

export interface ToneSpec {
  readonly ink: string;
  readonly tint: readonly [top: string, bottom: string];
  readonly solid: readonly [top: string, bottom: string];
  readonly press: readonly [top: string, bottom: string];
}

export const TONES: Readonly<Record<string, ToneSpec>> = {
  amber: {
    ink: '#F3AE58',
    tint: ['#34220B', '#211201'],
    solid: ['#E4982F', '#C07B03'],
    press: ['#190C01', '#241503'],
  },
  ember: {
    ink: '#FF9F7F',
    tint: ['#391E15', '#250F08'],
    solid: ['#F78863', '#D66741'],
    press: ['#1C0904', '#28110A'],
  },
  rose: {
    ink: '#FF99A7',
    tint: ['#391D21', '#250E11'],
    solid: ['#F78193', '#D66075'],
    press: ['#1C080B', '#281014'],
  },
  orchid: {
    ink: '#F59CD8',
    tint: ['#351D2D', '#220E1C'],
    solid: ['#E684C8', '#C664A9'],
    press: ['#190914', '#24111E'],
  },
  violet: {
    ink: '#CBAAFF',
    tint: ['#2A2139', '#191125'],
    solid: ['#BB93F7', '#9D73D7'],
    press: ['#120B1C', '#1C1428'],
  },
  azure: {
    ink: '#83C1FF',
    tint: ['#14283C', '#061727'],
    solid: ['#5FB0FE', '#3490E2'],
    press: ['#04101E', '#08192A'],
  },
  cyan: {
    ink: '#37D2F2',
    tint: ['#042C34', '#001A20'],
    solid: ['#00BFDF', '#099DB7'],
    press: ['#001318', '#001C23'],
  },
  mint: {
    ink: '#5ED8A9',
    tint: ['#0D2D21', '#011C11'],
    solid: ['#2DC794', '#02A578'],
    press: ['#00140C', '#031E14'],
  },
  lime: {
    ink: '#A2CE72',
    tint: ['#1F2B12', '#101A05'],
    solid: ['#8CBD53', '#6D9D2C'],
    press: ['#0A1203', '#121C07'],
  },
};

export const SLAB = {
  top: '#22262D',
  bottom: '#15181D',
  pressTop: '#101216',
  pressBottom: '#15181D',
} as const;

export const INK_ON_SOLID = '#0A0C10';

/** `neutral` has no hue: its tint is a lighter slab and its solid a light grey. */
export const NEUTRAL: ToneSpec = {
  ink: '#EEF0F3',
  tint: ['#2D323A', '#1C2026'],
  solid: ['#E9ECF0', '#C4C9D0'],
  press: [SLAB.pressTop, SLAB.pressBottom],
};

export const OBSIDIAN_THEME: Theme = {
  bg: '#050608',
  ink: '#EEF0F3',
  dim: '#A0A5AC',
  mute: '#5E646B',
  ok: '#5EDB81',
  warn: '#F4BF3F',
  err: '#FC5855',
  tones: {
    neutral: '#EEF0F3',
    ...Object.fromEntries(Object.entries(TONES).map(([k, v]) => [k, v.ink])),
  },
  rev: 1,
};

// ---------- colour helpers ----------

export type Rgb = readonly [r: number, g: number, b: number];

export function hexToRgb(hex: string): Rgb {
  const h = hex.replace('#', '');
  const n = parseInt(h.length === 3 ? [...h].map((c) => c + c).join('') : h, 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}
export function rgbToHex(c: Rgb): string {
  return `#${c.map((v) => Math.round(v).toString(16).padStart(2, '0')).join('')}`.toUpperCase();
}
export function hexToInt(hex: string): number {
  const [r, g, b] = hexToRgb(hex);
  return (r << 16) | (g << 8) | b;
}
export function intToHex(n: number): string {
  return rgbToHex([(n >> 16) & 255, (n >> 8) & 255, n & 255]);
}
export function rgba(hex: string, a: number): string {
  const [r, g, b] = hexToRgb(hex);
  return `rgba(${r},${g},${b},${a})`;
}
/** Mix `a` toward `b` by `t` (0..1). */
export function mixHex(a: string, b: string, t: number): string {
  const x = hexToRgb(a);
  const y = hexToRgb(b);
  return rgbToHex([x[0] + (y[0] - x[0]) * t, x[1] + (y[1] - x[1]) * t, x[2] + (y[2] - x[2]) * t]);
}

// ---------- OKLCH derivation (used for custom `#rrggbb` tones) ----------

const lin = (v: number): number => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
const gam = (v: number): number => (v <= 0.0031308 ? 12.92 * v : 1.055 * v ** (1 / 2.4) - 0.055);

export function hexToOklch(hex: string): [L: number, C: number, H: number] {
  const [r, g, b] = hexToRgb(hex).map((v) => lin(v / 255)) as [number, number, number];
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  const L = 0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s;
  const a = 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s;
  const bb = 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s;
  return [L, Math.hypot(a, bb), ((Math.atan2(bb, a) * 180) / Math.PI + 360) % 360];
}

function oklchToRgbLinear(L: number, C: number, H: number): [number, number, number] {
  const a = C * Math.cos((H * Math.PI) / 180);
  const b = C * Math.sin((H * Math.PI) / 180);
  const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3;
  return [
    4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
  ];
}

/** OKLCH to sRGB hex, reducing chroma until the colour is in gamut. */
export function oklchToHex(L: number, C: number, H: number): string {
  let c = C;
  for (let i = 0; i < 60; i++, c *= 0.96) {
    const rgb = oklchToRgbLinear(L, c, H);
    if (rgb.every((v) => v >= -0.0005 && v <= 1.0005)) {
      return rgbToHex(rgb.map((v) => gam(Math.min(1, Math.max(0, v))) * 255) as unknown as Rgb);
    }
  }
  const v = gam(Math.min(1, Math.max(0, L))) * 255;
  return rgbToHex([v, v, v]);
}

/** Derive a tone's plate colours from an arbitrary ink colour's hue (spec 6.3). */
export function deriveTone(inkHex: string): ToneSpec {
  const [, , H] = hexToOklch(inkHex);
  return {
    ink: inkHex.toUpperCase(),
    tint: [oklchToHex(0.27, 0.045, H), oklchToHex(0.2, 0.04, H)],
    solid: [oklchToHex(0.74, 0.145, H), oklchToHex(0.64, 0.15, H)],
    press: [oklchToHex(0.17, 0.035, H), oklchToHex(0.21, 0.04, H)],
  };
}

/** Resolve a tone name or `#hex` to its spec. Unknown names fall back to neutral. */
export function toneSpec(tone: string): ToneSpec {
  if (tone === 'neutral') return NEUTRAL;
  const known = TONES[tone];
  if (known) return known;
  if (/^#[0-9a-fA-F]{6}$/.test(tone)) return deriveTone(tone);
  return NEUTRAL;
}
