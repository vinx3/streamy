// Plates over a page background (docs/glass-spec.md 2). Outside the body every plate shows the
// plain background, so neighbouring cells meet without a seam. `glass` frosts the background
// inside the body: the blurred background, a tint at `opacity`, a faint sheen and a light edge.
// Other styles are drawn by `drawPlate` over the background crop instead of the flat theme bg.
import { createCanvas } from '@napi-rs/canvas';
import type { Theme } from '@streamy/types';
import type { FloatImage } from './backdrop.js';
import type { GlassLook, PlateRequest } from './model.js';
import { drawPlate, outline } from './plate.js';
import { traceBody } from './shapes.js';
import { hexToOklch, hexToRgb, intToHex, oklchToHex, rgba, toneSpec } from './tones.js';

export const GLASS_DEFAULT: GlassLook = { blur: 18, tint: 'auto', opacity: 38, edge: true };

/** Gaussian sigma for a glass `blur` setting: frosted enough to lose detail at the default. */
export const glassSigma = (blur: number): number => blur * 0.75;

/** Where plates find a background by key, plain and blurred (sigma in px). */
export interface BackdropSource {
  image(key: string): FloatImage | undefined;
  blurred(key: string, sigma: number): FloatImage | undefined;
}

/** Cell crop of a float image as opaque RGBA. */
function cropRgba(img: FloatImage, x: number, y: number, w: number, h: number): Uint8Array {
  const out = new Uint8Array(w * h * 4);
  for (let r = 0; r < h; r++) {
    const sy = Math.min(img.h - 1, Math.max(0, y + r));
    for (let c = 0; c < w; c++) {
      const sx = Math.min(img.w - 1, Math.max(0, x + c));
      const s = (sy * img.w + sx) * 3;
      const o = (r * w + c) * 4;
      out[o] = Math.round(img.rgb[s] ?? 0);
      out[o + 1] = Math.round(img.rgb[s + 1] ?? 0);
      out[o + 2] = Math.round(img.rgb[s + 2] ?? 0);
      out[o + 3] = 255;
    }
  }
  return out;
}

/** Body coverage (0..1) of the superellipse, anti-aliased. */
function bodyMask(req: PlateRequest): Float32Array {
  const { w, h, inset: n } = req;
  const canvas = createCanvas(w, h);
  const ctx = canvas.getContext('2d');
  traceBody(ctx, n, n, w - 2 * n, h - 2 * n, req.radius);
  ctx.fillStyle = '#fff';
  ctx.fill();
  const d = ctx.getImageData(0, 0, w, h).data;
  const m = new Float32Array(w * h);
  for (let i = 0; i < w * h; i++) m[i] = (d[i * 4 + 3] ?? 0) / 255;
  return m;
}

/**
 * The colour the glass is tinted toward. `auto` keeps the hue of what is under the card but
 * lowers its lightness and lifts its chroma a little, so the card reads as a darker, richer
 * piece of the same photo (the white ink then holds up over bright areas).
 */
export function glassTint(
  look: GlassLook,
  under: number,
  tone: string,
  accent: boolean,
  theme: Theme,
): string {
  if (accent) {
    const ink = toneSpec(tone).ink;
    const [, , H] = hexToOklch(theme.tones[tone] ?? ink);
    return oklchToHex(0.4, 0.1, H);
  }
  const t = look.tint;
  if (/^#[0-9a-fA-F]{6}$/.test(t)) return t.toUpperCase();
  if (t !== 'auto' && t !== 'neutral') {
    const ink = theme.tones[t] ?? toneSpec(t).ink;
    const [, , H] = hexToOklch(ink);
    return oklchToHex(0.34, 0.08, H);
  }
  const [L, C, H] = hexToOklch(intToHex(under));
  if (t === 'neutral') return oklchToHex(Math.min(0.3, L * 0.8), 0.006, H);
  return oklchToHex(Math.max(0.15, Math.min(0.32, L * 0.72)), Math.min(0.13, C * 1.8 + 0.02), H);
}

/** Glass body over the background crop, then the edge light; opaque RGBA. */
function drawGlass(
  req: PlateRequest,
  theme: Theme,
  plain: FloatImage,
  frosted: FloatImage,
): Uint8Array {
  const { w, h, inset: n } = req;
  const ox = req.backdrop?.x ?? 0;
  const oy = req.backdrop?.y ?? 0;
  const look = req.glass ?? GLASS_DEFAULT;
  const mask = bodyMask(req);
  // the tint is derived from the frosted pixels under the body
  let sr = 0;
  let sg = 0;
  let sb = 0;
  let sn = 0;
  for (let r = n; r < h - n; r++) {
    for (let c = n; c < w - n; c++) {
      const s = ((oy + r) * frosted.w + ox + c) * 3;
      sr += frosted.rgb[s] ?? 0;
      sg += frosted.rgb[s + 1] ?? 0;
      sb += frosted.rgb[s + 2] ?? 0;
      sn++;
    }
  }
  const ch = (v: number): number => Math.min(255, Math.max(0, Math.round(v / Math.max(1, sn))));
  const under = (ch(sr) << 16) | (ch(sg) << 8) | ch(sb);
  const accent = req.accent === true;
  const [tr, tg, tb] = hexToRgb(glassTint(look, under, req.tone, accent, theme));
  const a = Math.min(0.92, look.opacity / 100 + (accent ? 0.2 : 0));
  const bodyH = h - 2 * n;
  const out = new Uint8Array(w * h * 4);
  for (let r = 0; r < h; r++) {
    // a faint sheen from the top of the body, gone by its middle
    const v = (r - n) / bodyH;
    const sheen = v < 0.5 ? 0.05 * (1 - v / 0.5) ** 2 : 0;
    const sy = Math.min(plain.h - 1, Math.max(0, oy + r));
    for (let c = 0; c < w; c++) {
      const sx = Math.min(plain.w - 1, Math.max(0, ox + c));
      const s = (sy * plain.w + sx) * 3;
      const m = mask[r * w + c] ?? 0;
      const o = (r * w + c) * 4;
      for (let k = 0; k < 3; k++) {
        const base = plain.rgb[s + k] ?? 0;
        const tint = k === 0 ? tr : k === 1 ? tg : tb;
        let body = (frosted.rgb[s + k] ?? 0) * (1 - a) + tint * a;
        body += (255 - body) * sheen;
        out[o + k] = Math.min(255, Math.max(0, Math.round(base * (1 - m) + body * m)));
      }
      out[o + 3] = 255;
    }
  }
  if (!look.edge && !accent) return out;
  const canvas = createCanvas(w, h);
  const ctx = canvas.getContext('2d');
  const img = ctx.createImageData(w, h);
  img.data.set(out);
  ctx.putImageData(img, 0, 0);
  if (look.edge) glassEdge(ctx, req);
  if (accent) {
    const ink = theme.tones[req.tone] ?? toneSpec(req.tone).ink;
    outline(ctx, req, rgba(ink, 0.55));
  }
  return new Uint8Array(ctx.getImageData(0, 0, w, h).data.buffer.slice(0));
}

/** A 1 px light rim all round (brighter at the top) and a soft dark bottom edge. */
function glassEdge(
  ctx: ReturnType<ReturnType<typeof createCanvas>['getContext']>,
  req: PlateRequest,
): void {
  const { w, h, inset: n } = req;
  const bw = w - 2 * n;
  const bh = h - 2 * n;
  ctx.save();
  traceBody(ctx, n, n, bw, bh, req.radius);
  ctx.clip();
  const light = ctx.createLinearGradient(0, n, 0, n + bh);
  light.addColorStop(0, 'rgba(255,255,255,0.24)');
  light.addColorStop(0.4, 'rgba(255,255,255,0.07)');
  light.addColorStop(1, 'rgba(255,255,255,0.04)');
  ctx.strokeStyle = light;
  ctx.lineWidth = 2; // 1 px visible inside the clip
  traceBody(ctx, n, n, bw, bh, req.radius);
  ctx.stroke();
  const shade = ctx.createLinearGradient(0, n + bh * 0.75, 0, n + bh);
  shade.addColorStop(0, 'rgba(0,0,0,0)');
  shade.addColorStop(1, 'rgba(0,0,0,0.28)');
  ctx.strokeStyle = shade;
  ctx.lineWidth = 2;
  traceBody(ctx, n, n, bw, bh, req.radius);
  ctx.stroke();
  ctx.restore();
}

/** Any plate whose request carries a `backdrop`: opaque RGBA, cell-sized. */
export async function drawBackdropPlate(
  req: PlateRequest,
  theme: Theme,
  src: BackdropSource,
): Promise<Uint8Array> {
  const bd = req.backdrop;
  if (!bd) throw new Error('drawBackdropPlate: request has no backdrop');
  const plain = src.image(bd.key);
  if (!plain) throw new Error(`background ${bd.key.slice(0, 12)} is not loaded`);
  if (req.style === 'glass') {
    const sigma = glassSigma((req.glass ?? GLASS_DEFAULT).blur);
    const frosted = src.blurred(bd.key, sigma);
    if (!frosted) throw new Error(`background ${bd.key.slice(0, 12)} is not loaded`);
    return drawGlass(req, theme, plain, frosted);
  }
  return drawPlate(req, theme, cropRgba(plain, bd.x, bd.y, req.w, req.h));
}
