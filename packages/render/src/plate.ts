// Plates (spec 6.2): opaque, cell-sized, superellipse body, gradient, rim light and shade,
// 4x4 ordered dither to RGB565.
import { createCanvas, loadImage } from '@napi-rs/canvas';
import type { SKRSContext2D } from '@napi-rs/canvas';
import type { Theme } from '@streamy/types';
import { rgb565, rgbaToRgb565Dithered } from './blob.js';
import type { PlateRequest } from './model.js';
import { traceBody } from './shapes.js';
import { SLAB, hexToRgb, mixHex, rgba, toneSpec } from './tones.js';

function vgrad(
  ctx: SKRSContext2D,
  y0: number,
  y1: number,
  top: string,
  bottom: string,
): ReturnType<SKRSContext2D['createLinearGradient']> {
  const g = ctx.createLinearGradient(0, y0, 0, y1);
  g.addColorStop(0, top);
  g.addColorStop(1, bottom);
  return g;
}

export function rimLight(ctx: SKRSContext2D, req: PlateRequest): void {
  const { w, h, inset: n } = req;
  const bodyH = h - 2 * n;
  ctx.save();
  traceBody(ctx, n, n, w - 2 * n, bodyH, req.radius);
  ctx.clip();
  const g = ctx.createLinearGradient(0, n, 0, n + bodyH / 2);
  g.addColorStop(0, 'rgba(255,255,255,0.11)');
  g.addColorStop(1, 'rgba(255,255,255,0)');
  ctx.strokeStyle = g;
  ctx.lineWidth = 2;
  traceBody(ctx, n, n, w - 2 * n, bodyH, req.radius);
  ctx.stroke();
  ctx.restore();
}

export function rimShade(ctx: SKRSContext2D, req: PlateRequest): void {
  const { w, h, inset: n } = req;
  const bodyH = h - 2 * n;
  ctx.save();
  traceBody(ctx, n, n, w - 2 * n, bodyH, req.radius);
  ctx.clip();
  const g = ctx.createLinearGradient(0, n + bodyH * 0.72, 0, n + bodyH);
  g.addColorStop(0, 'rgba(0,0,0,0)');
  g.addColorStop(1, 'rgba(0,0,0,0.4)');
  ctx.strokeStyle = g;
  ctx.lineWidth = 2;
  traceBody(ctx, n, n, w - 2 * n, bodyH, req.radius);
  ctx.stroke();
  ctx.restore();
}

export function outline(ctx: SKRSContext2D, req: PlateRequest, color: string): void {
  const { w, h, inset: n } = req;
  ctx.save();
  traceBody(ctx, n, n, w - 2 * n, h - 2 * n, req.radius);
  ctx.clip();
  ctx.strokeStyle = color;
  ctx.lineWidth = 2;
  traceBody(ctx, n, n, w - 2 * n, h - 2 * n, req.radius);
  ctx.stroke();
  ctx.restore();
}

function fillBody(
  ctx: SKRSContext2D,
  req: PlateRequest,
  top: string,
  bottom: string,
  glow?: string,
): void {
  const { w, h, inset: n } = req;
  if (glow) {
    ctx.shadowColor = glow;
    ctx.shadowBlur = 10; // sigma = blur / 2 = 5 px
  }
  traceBody(ctx, n, n, w - 2 * n, h - 2 * n, req.radius);
  ctx.fillStyle = vgrad(ctx, n, h - n, top, bottom);
  ctx.fill();
  ctx.shadowColor = 'rgba(0,0,0,0)';
  ctx.shadowBlur = 0;
}

async function bleed(ctx: SKRSContext2D, req: PlateRequest, bg: string): Promise<void> {
  const { w, h, inset: n } = req;
  const bw = w - 2 * n;
  const bh = h - 2 * n;
  ctx.save();
  traceBody(ctx, n, n, bw, bh, req.radius);
  ctx.clip();
  if (req.art) {
    const img = await loadImage(Buffer.from(req.art));
    const s = Math.max(bw / img.width, bh / img.height);
    ctx.drawImage(
      img,
      n + (bw - img.width * s) / 2,
      n + (bh - img.height * s) / 2,
      img.width * s,
      img.height * s,
    );
  } else {
    ctx.fillStyle = vgrad(ctx, n, h - n, SLAB.top, SLAB.bottom);
    ctx.fillRect(n, n, bw, bh);
  }
  // 40 px bottom scrim, black 0 -> 55%
  const g = ctx.createLinearGradient(0, h - n - 40, 0, h - n);
  g.addColorStop(0, 'rgba(0,0,0,0)');
  g.addColorStop(1, 'rgba(0,0,0,0.55)');
  ctx.fillStyle = g;
  ctx.fillRect(n, h - n - 40, bw, 40);
  if (req.state === 1) {
    ctx.fillStyle = 'rgba(0,0,0,0.18)';
    ctx.fillRect(n, n, bw, bh);
  } else if (req.state === 3) {
    ctx.fillStyle = rgba(bg, 0.65);
    ctx.fillRect(n, n, bw, bh);
  }
  ctx.restore();
}

/**
 * Draw a plate to an RGBA buffer (opaque). `base` (cell-sized RGBA) replaces the flat theme `bg`
 * under the plate: the page background on pages that have one.
 */
export async function drawPlate(
  req: PlateRequest,
  theme: Theme,
  base?: Uint8Array,
): Promise<Uint8Array> {
  const { w, h } = req;
  const canvas = createCanvas(w, h);
  const ctx = canvas.getContext('2d');
  if (base) {
    const img = ctx.createImageData(w, h);
    img.data.set(base);
    ctx.putImageData(img, 0, 0);
  } else {
    ctx.fillStyle = theme.bg;
    ctx.fillRect(0, 0, w, h);
  }
  const tone = toneSpec(req.tone);
  const style = req.style;
  const glowColor = rgba(tone.solid[0], 0.35);

  // `ghost` style maps states onto ghost / slab-pressed; resolve to an effective look.
  let look:
    | 'slab'
    | 'slabPress'
    | 'tint'
    | 'tintPress'
    | 'tintActive'
    | 'solid'
    | 'solidPress'
    | 'ghost'
    | 'bleed';
  if (style === 'none') return new Uint8Array(ctx.getImageData(0, 0, w, h).data.buffer.slice(0));
  if (style === 'bleed') look = 'bleed';
  else if (req.state === 3) look = 'ghost';
  else if (style === 'ghost') look = req.state === 1 ? 'slabPress' : 'ghost';
  else if (style === 'slab')
    look = req.state === 1 ? 'slabPress' : req.state === 2 ? 'tint' : 'slab';
  else if (style === 'tint' || style === 'glass')
    look = req.state === 1 ? 'tintPress' : req.state === 2 ? 'tintActive' : 'tint';
  else look = req.state === 1 ? 'solidPress' : 'solid';

  switch (look) {
    case 'slab':
      fillBody(ctx, req, SLAB.top, SLAB.bottom);
      rimLight(ctx, req);
      rimShade(ctx, req);
      break;
    case 'slabPress': {
      fillBody(ctx, req, SLAB.pressTop, SLAB.pressBottom);
      const n = req.inset;
      ctx.save();
      traceBody(ctx, n, n, w - 2 * n, h - 2 * n, req.radius);
      ctx.clip();
      ctx.fillStyle = 'rgba(0,0,0,0.35)';
      ctx.fillRect(n, n, w - 2 * n, 2);
      ctx.restore();
      rimShade(ctx, req);
      break;
    }
    case 'tint':
      fillBody(ctx, req, tone.tint[0], tone.tint[1]);
      rimLight(ctx, req);
      rimShade(ctx, req);
      break;
    case 'tintPress':
      fillBody(ctx, req, tone.press[0], tone.press[1]);
      rimShade(ctx, req);
      break;
    case 'tintActive':
      fillBody(ctx, req, tone.tint[0], tone.tint[1]);
      rimLight(ctx, req);
      rimShade(ctx, req);
      outline(ctx, req, rgba(tone.ink, 0.6));
      break;
    case 'solid':
      fillBody(ctx, req, tone.solid[0], tone.solid[1], glowColor);
      rimLight(ctx, req);
      rimShade(ctx, req);
      break;
    case 'solidPress':
      fillBody(
        ctx,
        req,
        mixHex(tone.solid[0], '#000000', 0.12),
        mixHex(tone.solid[1], '#000000', 0.12),
      );
      rimShade(ctx, req);
      break;
    case 'ghost':
      outline(ctx, req, 'rgba(255,255,255,0.08)');
      break;
    case 'bleed':
      await bleed(ctx, req, theme.bg);
      rimLight(ctx, req);
      if (req.state === 2) outline(ctx, req, rgba(tone.ink, 0.6));
      break;
  }
  return new Uint8Array(ctx.getImageData(0, 0, w, h).data.buffer.slice(0));
}

export async function renderPlatePixels(req: PlateRequest, theme: Theme): Promise<Uint8Array> {
  const rgba = await drawPlate(req, theme);
  const out = rgbaToRgb565Dithered(rgba, req.w, req.h);
  // Pixels that are exactly the page background stay flat (no dither): the gutter then matches
  // the strip and every other flat `bg` area bit for bit.
  const [br, bgc, bb] = hexToRgb(theme.bg);
  const flat = rgb565(br, bgc, bb);
  for (let i = 0; i < req.w * req.h; i++) {
    if (rgba[i * 4] === br && rgba[i * 4 + 1] === bgc && rgba[i * 4 + 2] === bb) {
      out[i * 2] = flat & 255;
      out[i * 2 + 1] = flat >> 8;
    }
  }
  return out;
}

/** A8 ring following the body shape, 2 px wide (spec 6.2 item 6). */
export function drawRingA8(w: number, h: number, inset: number, radius: number): Uint8Array {
  const canvas = createCanvas(w, h);
  const ctx = canvas.getContext('2d');
  ctx.save();
  traceBody(ctx, inset, inset, w - 2 * inset, h - 2 * inset, radius);
  ctx.clip();
  ctx.strokeStyle = '#fff';
  ctx.lineWidth = 4; // 2 px visible inside the clip
  traceBody(ctx, inset, inset, w - 2 * inset, h - 2 * inset, radius);
  ctx.stroke();
  ctx.restore();
  const data = ctx.getImageData(0, 0, w, h).data;
  const out = new Uint8Array(w * h);
  for (let i = 0; i < w * h; i++) out[i] = data[i * 4 + 3] ?? 0;
  return out;
}
