// Page backgrounds (docs/glass-spec.md 2): decode, fit to 480 x 480 by `fit` and `position`,
// blur, dim. Kept as float RGB so the glass blur and the RGB565 dither see no 8-bit steps.
// Built-in backgrounds are generated here (soft multi-stop gradients, glows, gentle noise).
import { createCanvas, loadImage } from '@napi-rs/canvas';
import { hexToRgb } from './tones.js';

export const SCREEN = 480;

export type BackdropSource =
  | { readonly kind: 'builtin'; readonly name: string }
  | { readonly kind: 'file'; readonly bytes: Uint8Array };

export interface BackdropParams {
  readonly fit: 'cover' | 'contain';
  /** Focal point in percent of the image, [x, y]. */
  readonly position: readonly [number, number];
  /** 0..100: black overlay. */
  readonly dim: number;
  /** 0..40 px on the background itself (Gaussian sigma = blur / 2). */
  readonly blur: number;
}

/** Float RGB (0..255) planes, interleaved, `w * h * 3` long. */
export interface FloatImage {
  readonly w: number;
  readonly h: number;
  readonly rgb: Float32Array;
}

// ------------------------------------------------------------------ blur

/** Box sizes whose three passes approximate a Gaussian of `sigma` (Kovesi). */
function boxesFor(sigma: number, n = 3): number[] {
  const wIdeal = Math.sqrt((12 * sigma * sigma) / n + 1);
  let wl = Math.floor(wIdeal);
  if (wl % 2 === 0) wl -= 1;
  const wu = wl + 2;
  const mIdeal = (12 * sigma * sigma - n * wl * wl - 4 * n * wl - 3 * n) / (-4 * wl - 4);
  const m = Math.round(mIdeal);
  return Array.from({ length: n }, (_, i) => (i < m ? wl : wu));
}

/** One running-sum box pass along rows (`horizontal`) or columns, edges clamped. */
function boxPass(
  src: Float32Array,
  dst: Float32Array,
  w: number,
  h: number,
  ch: number,
  r: number,
  horizontal: boolean,
): void {
  const len = horizontal ? w : h;
  const lines = horizontal ? h : w;
  const step = horizontal ? ch : w * ch;
  const inv = 1 / (2 * r + 1);
  for (let line = 0; line < lines; line++) {
    const base = horizontal ? line * w * ch : line * ch;
    for (let c = 0; c < ch; c++) {
      const at = (i: number): number =>
        src[base + Math.min(len - 1, Math.max(0, i)) * step + c] ?? 0;
      let acc = 0;
      for (let i = -r; i <= r; i++) acc += at(i);
      for (let i = 0; i < len; i++) {
        dst[base + i * step + c] = acc * inv;
        acc += at(i + r + 1) - at(i - r);
      }
    }
  }
}

/** Gaussian blur (three box passes each way) of an interleaved float image, in place. */
export function blurFloat(px: Float32Array, w: number, h: number, ch: number, sigma: number): void {
  if (sigma < 0.3) return;
  const tmp = new Float32Array(px.length);
  for (const size of boxesFor(sigma)) {
    const r = (size - 1) / 2;
    if (r < 1) continue;
    boxPass(px, tmp, w, h, ch, r, true);
    boxPass(tmp, px, w, h, ch, r, false);
  }
}

// ------------------------------------------------------------------ built-ins

interface Glow {
  readonly x: number;
  readonly y: number;
  readonly r: number;
  readonly color: string;
  readonly a: number;
}
interface Builtin {
  readonly title: string;
  /** Top to bottom along the gradient axis. */
  readonly stops: readonly (readonly [at: number, color: string])[];
  /** Gradient direction in degrees from vertical (0 = top to bottom). */
  readonly angle: number;
  readonly glows: readonly Glow[];
}

/** Procedural backgrounds: no bundled photos, no licensing (docs/glass-spec.md 1). */
export const BUILTINS: Readonly<Record<string, Builtin>> = {
  dusk: {
    title: 'Dusk',
    angle: 0,
    stops: [
      [0, '#1A1838'],
      [0.45, '#5A3462'],
      [0.8, '#C7684F'],
      [1, '#E89A5C'],
    ],
    glows: [
      { x: 0.68, y: 0.86, r: 0.42, color: '#FFB46A', a: 0.55 },
      { x: 0.12, y: 0.18, r: 0.5, color: '#4B3A8C', a: 0.45 },
    ],
  },
  ocean: {
    title: 'Ocean',
    angle: 15,
    stops: [
      [0, '#06182A'],
      [0.5, '#0B4462'],
      [1, '#1D8A92'],
    ],
    glows: [
      { x: 0.82, y: 0.2, r: 0.45, color: '#3FC6D8', a: 0.35 },
      { x: 0.2, y: 0.9, r: 0.5, color: '#0A2E66', a: 0.5 },
    ],
  },
  ember: {
    title: 'Ember',
    angle: -20,
    stops: [
      [0, '#160705'],
      [0.55, '#55160B'],
      [1, '#B84A1C'],
    ],
    glows: [
      { x: 0.2, y: 0.85, r: 0.5, color: '#FF8A3A', a: 0.5 },
      { x: 0.85, y: 0.15, r: 0.4, color: '#7A1E3A', a: 0.4 },
    ],
  },
  forest: {
    title: 'Forest',
    angle: 0,
    stops: [
      [0, '#0E2418'],
      [0.5, '#173A24'],
      [1, '#06110B'],
    ],
    glows: [
      { x: 0.35, y: 0.1, r: 0.55, color: '#9CC46A', a: 0.4 },
      { x: 0.85, y: 0.7, r: 0.45, color: '#2F6B4A', a: 0.4 },
    ],
  },
  aurora: {
    title: 'Aurora',
    angle: 0,
    stops: [
      [0, '#070A1A'],
      [1, '#0B1024'],
    ],
    glows: [
      { x: 0.25, y: 0.35, r: 0.55, color: '#2EE6A0', a: 0.45 },
      { x: 0.75, y: 0.25, r: 0.5, color: '#8A5CFF', a: 0.5 },
      { x: 0.6, y: 0.85, r: 0.45, color: '#1A6BD6', a: 0.35 },
    ],
  },
  graphite: {
    title: 'Graphite',
    angle: 25,
    stops: [
      [0, '#30343B'],
      [0.6, '#1A1C21'],
      [1, '#0D0E11'],
    ],
    glows: [{ x: 0.2, y: 0.12, r: 0.55, color: '#5A6478', a: 0.35 }],
  },
};

/** Deterministic hash noise in -1..1. */
function noise(x: number, y: number, c: number): number {
  let h = (x * 374761393 + y * 668265263 + c * 2147483647) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  h ^= h >>> 16;
  return ((h & 0xffff) / 0xffff) * 2 - 1;
}

/** Render a built-in background at `size` (float RGB). */
export function builtinImage(name: string, size = SCREEN): FloatImage {
  const b = BUILTINS[name];
  if (!b) throw new Error(`no built-in background "${name}"`);
  const stops = b.stops.map(([at, c]) => [at, hexToRgb(c)] as const);
  const glows = b.glows.map((g) => ({ ...g, rgb: hexToRgb(g.color) }));
  const rad = (b.angle * Math.PI) / 180;
  const dx = Math.sin(rad);
  const dy = Math.cos(rad);
  const rgb = new Float32Array(size * size * 3);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const u = x / (size - 1);
      const v = y / (size - 1);
      // position along the gradient axis, 0..1
      const t = Math.min(1, Math.max(0, (u - 0.5) * dx + (v - 0.5) * dy + 0.5));
      let k = 0;
      while (k < stops.length - 2 && t > (stops[k + 1]?.[0] ?? 1)) k++;
      const [a0, c0] = stops[k] ?? [0, [0, 0, 0] as const];
      const [a1, c1] = stops[Math.min(k + 1, stops.length - 1)] ?? [1, c0];
      const f = a1 > a0 ? Math.min(1, Math.max(0, (t - a0) / (a1 - a0))) : 0;
      const s = f * f * (3 - 2 * f); // smoothstep between stops
      const o = (y * size + x) * 3;
      for (let ch = 0; ch < 3; ch++) {
        let val = (c0[ch] ?? 0) * (1 - s) + (c1[ch] ?? 0) * s;
        for (const g of glows) {
          const d = Math.hypot(u - g.x, v - g.y) / g.r;
          if (d < 1) {
            const w = (1 - d * d) ** 2 * g.a; // soft falloff, screen blend
            val = val + ((g.rgb[ch] ?? 0) - val) * w;
          }
        }
        rgb[o + ch] = val + noise(x, y, ch) * 1.2;
      }
    }
  }
  return { w: size, h: size, rgb };
}

// ------------------------------------------------------------------ photos

/** Decode and place an image on a `size` square by `fit` and the focal point (float RGB). */
export async function fitImage(
  bytes: Uint8Array,
  fit: 'cover' | 'contain',
  position: readonly [number, number],
  size = SCREEN,
): Promise<FloatImage> {
  const img = await loadImage(Buffer.from(bytes));
  if (!img.width || !img.height) throw new Error('not an image');
  const canvas = createCanvas(size, size);
  const ctx = canvas.getContext('2d');
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  const place = (scale: number): [number, number, number, number] => {
    const w = img.width * scale;
    const h = img.height * scale;
    // the focal point lands as close to its own spot on the screen as the image allows
    const fx = (position[0] ?? 50) / 100;
    const fy = (position[1] ?? 50) / 100;
    const x = Math.min(0, Math.max(size - w, fx * size - fx * w));
    const y = Math.min(0, Math.max(size - h, fy * size - fy * h));
    return [w > size ? x : (size - w) / 2, h > size ? y : (size - h) / 2, w, h];
  };
  const cover = Math.max(size / img.width, size / img.height);
  if (fit === 'contain') {
    // the letterbox shows a heavily blurred cover copy instead of a flat bar
    const [cx, cy, cw, chh] = place(cover);
    ctx.drawImage(img, cx, cy, cw, chh);
    const under = toFloat(ctx.getImageData(0, 0, size, size).data, size, size);
    blurFloat(under.rgb, size, size, 3, 24);
    ctx.putImageData(toImageData(ctx, under), 0, 0);
    const [x, y, w, h] = place(Math.min(size / img.width, size / img.height));
    ctx.drawImage(img, x, y, w, h);
  } else {
    const [x, y, w, h] = place(cover);
    ctx.drawImage(img, x, y, w, h);
  }
  return toFloat(ctx.getImageData(0, 0, size, size).data, size, size);
}

function toFloat(data: Uint8ClampedArray, w: number, h: number): FloatImage {
  const rgb = new Float32Array(w * h * 3);
  for (let i = 0; i < w * h; i++) {
    rgb[i * 3] = data[i * 4] ?? 0;
    rgb[i * 3 + 1] = data[i * 4 + 1] ?? 0;
    rgb[i * 3 + 2] = data[i * 4 + 2] ?? 0;
  }
  return { w, h, rgb };
}

function toImageData(
  ctx: ReturnType<ReturnType<typeof createCanvas>['getContext']>,
  img: FloatImage,
): ReturnType<typeof ctx.createImageData> {
  const out = ctx.createImageData(img.w, img.h);
  for (let i = 0; i < img.w * img.h; i++) {
    out.data[i * 4] = img.rgb[i * 3] ?? 0;
    out.data[i * 4 + 1] = img.rgb[i * 3 + 1] ?? 0;
    out.data[i * 4 + 2] = img.rgb[i * 3 + 2] ?? 0;
    out.data[i * 4 + 3] = 255;
  }
  return out;
}

/** The full pipeline: source -> 480 x 480 float RGB with blur and dim applied. */
export async function buildBackdrop(
  source: BackdropSource,
  p: BackdropParams,
): Promise<FloatImage> {
  const img =
    source.kind === 'builtin'
      ? builtinImage(source.name)
      : await fitImage(source.bytes, p.fit, p.position);
  blurFloat(img.rgb, img.w, img.h, 3, p.blur / 2);
  const k = 1 - Math.min(100, Math.max(0, p.dim)) / 100;
  if (k !== 1) for (let i = 0; i < img.rgb.length; i++) img.rgb[i] = (img.rgb[i] ?? 0) * k;
  return img;
}

/** Mean colour of a rect as 0xRRGGBB. */
export function meanColor(img: FloatImage, x = 0, y = 0, w = img.w, h = img.h): number {
  let r = 0;
  let g = 0;
  let b = 0;
  let n = 0;
  for (let yy = Math.max(0, y); yy < Math.min(img.h, y + h); yy++) {
    for (let xx = Math.max(0, x); xx < Math.min(img.w, x + w); xx++) {
      const o = (yy * img.w + xx) * 3;
      r += img.rgb[o] ?? 0;
      g += img.rgb[o + 1] ?? 0;
      b += img.rgb[o + 2] ?? 0;
      n++;
    }
  }
  if (n === 0) return 0;
  const c = (v: number): number => Math.min(255, Math.max(0, Math.round(v / n)));
  return (c(r) << 16) | (c(g) << 8) | c(b);
}

/** An 8-bit RGBA PNG of a float image scaled to `px` (thumbnails). */
export function floatToPng(img: FloatImage, px: number): Uint8Array {
  const src = createCanvas(img.w, img.h);
  const sctx = src.getContext('2d');
  sctx.putImageData(toImageData(sctx, img), 0, 0);
  const out = createCanvas(px, px);
  const ctx = out.getContext('2d');
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(src, 0, 0, px, px);
  return new Uint8Array(out.toBuffer('image/png'));
}

/** Decode once to prove the bytes are an image Skia can read; returns its size. */
export async function probeImage(bytes: Uint8Array): Promise<{ w: number; h: number }> {
  const img = await loadImage(Buffer.from(bytes));
  if (!img.width || !img.height) throw new Error('not an image');
  return { w: img.width, h: img.height };
}

/** RGBA pixels of an encoded image (PNG, JPEG, WebP). */
export async function imagePixels(
  bytes: Uint8Array,
): Promise<{ w: number; h: number; data: Uint8ClampedArray }> {
  const img = await loadImage(Buffer.from(bytes));
  const c = createCanvas(img.width, img.height);
  const ctx = c.getContext('2d');
  ctx.drawImage(img, 0, 0);
  return { w: img.width, h: img.height, data: ctx.getImageData(0, 0, img.width, img.height).data };
}

/** A flat-colour PNG (fixtures, placeholders). */
export function flatPng(w: number, h: number, color: string): Uint8Array {
  const c = createCanvas(w, h);
  const ctx = c.getContext('2d');
  ctx.fillStyle = color;
  ctx.fillRect(0, 0, w, h);
  return new Uint8Array(c.toBuffer('image/png'));
}
