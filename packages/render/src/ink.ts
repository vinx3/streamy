// Inks (spec 6.4): line icons, app icons, labels, text, badges, canvas, plus raster fallbacks for
// live layers. Everything draws white (A8 inks are tinted on the device) unless a colour is given.
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { createCanvas, loadImage } from '@napi-rs/canvas';
import type { Image, SKRSContext2D } from '@napi-rs/canvas';
import { blurFloat } from './backdrop.js';
import { INTER_STACK, MONO_STACK } from './fonts.js';
import type { InkRequest } from './model.js';
import { intToHex } from './tones.js';
import { traceRound } from './shapes.js';

const require_ = createRequire(import.meta.url);
let lucideDir: string | undefined;
const svgCache = new Map<string, string>();

export function lucideSvg(name: string): string {
  const hit = svgCache.get(name);
  if (hit) return hit;
  lucideDir ??= join(dirname(require_.resolve('lucide-static/package.json')), 'icons');
  const svg = readFileSync(join(lucideDir, `${name}.svg`), 'utf8');
  svgCache.set(name, svg);
  return svg;
}

export interface InkSources {
  appIcon(bundleId: string, px: number): Promise<Uint8Array>;
  file(path: string): Promise<Uint8Array>;
}

const CAP_HEIGHT = 0.727; // Inter and JetBrains Mono cap height / em

function fontCss(req: { px: number; weight: number; family: 'inter' | 'mono' }): string {
  return `${req.weight} ${req.px}px ${req.family === 'mono' ? MONO_STACK : INTER_STACK}`;
}

/** Greedy word wrap into at most `maxLines` lines; the last line is ellipsised if too wide. */
export function wrapLines(
  ctx: SKRSContext2D,
  text: string,
  width: number,
  maxLines: number,
): string[] {
  const words = text.split(/\s+/).filter((w) => w.length > 0);
  const lines: string[] = [];
  let i = 0;
  while (i < words.length && lines.length < maxLines) {
    if (lines.length === maxLines - 1) {
      lines.push(ellipsise(ctx, words.slice(i).join(' '), width));
      break;
    }
    let cur = words[i++] ?? '';
    while (i < words.length && ctx.measureText(`${cur} ${words[i] ?? ''}`).width <= width) {
      cur += ` ${words[i++] ?? ''}`;
    }
    lines.push(cur);
  }
  return lines.length > 0 ? lines : [''];
}

export function ellipsise(ctx: SKRSContext2D, text: string, width: number): string {
  if (ctx.measureText(text).width <= width) return text;
  let s = text;
  while (s.length > 1 && ctx.measureText(`${s}…`).width > width) s = s.slice(0, -1);
  return `${s.trimEnd()}…`;
}

type TextReq = Extract<InkRequest, { kind: 'text' }>;

/**
 * Label rules (spec 6.2): one line at `px`; if too wide, 16 px; then two lines at 16 px (when
 * allowed); then an ellipsis.
 */
export function layoutText(ctx: SKRSContext2D, req: TextReq): { px: number; lines: string[] } {
  const tryPx = (px: number): void => {
    ctx.font = fontCss({ ...req, px });
  };
  tryPx(req.px);
  if (ctx.measureText(req.text).width <= req.w) return { px: req.px, lines: [req.text] };
  const floor = Math.min(req.px, 16);
  if (req.px > floor) {
    tryPx(floor);
    if (ctx.measureText(req.text).width <= req.w) return { px: floor, lines: [req.text] };
  }
  tryPx(floor);
  if (req.lines === 2) {
    return { px: floor, lines: wrapLines(ctx, req.text, req.w, 2) };
  }
  return { px: floor, lines: [ellipsise(ctx, req.text, req.w)] };
}

function drawText(ctx: SKRSContext2D, req: TextReq, color: string): void {
  const { px, lines } = layoutText(ctx, req);
  ctx.font = fontCss({ ...req, px });
  ctx.fillStyle = color;
  ctx.textBaseline = 'alphabetic';
  ctx.textAlign = req.align;
  const lh = req.h / lines.length;
  const x = req.align === 'left' ? 0 : req.align === 'center' ? req.w / 2 : req.w;
  lines.forEach((line, i) => {
    const y = i * lh + (lh + CAP_HEIGHT * px) / 2;
    ctx.fillText(line, x, y);
  });
}

async function loadSvg(name: string, size: number, stroke: number): Promise<Image> {
  const svg = lucideSvg(name)
    .replace(/width="24"/, `width="${size}"`)
    .replace(/height="24"/, `height="${size}"`)
    .replace(/stroke-width="[^"]*"/, `stroke-width="${stroke}"`)
    .replace(/currentColor/g, '#ffffff');
  return loadImage(Buffer.from(svg));
}

/** Bounding box of pixels with alpha above a threshold. */
function opaqueBounds(
  data: Uint8ClampedArray,
  w: number,
  h: number,
): { x: number; y: number; w: number; h: number } {
  let x0 = w;
  let y0 = h;
  let x1 = -1;
  let y1 = -1;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if ((data[(y * w + x) * 4 + 3] ?? 0) > 8) {
        if (x < x0) x0 = x;
        if (x > x1) x1 = x;
        if (y < y0) y0 = y;
        if (y > y1) y1 = y;
      }
    }
  }
  if (x1 < 0) return { x: 0, y: 0, w, h };
  return { x: x0, y: y0, w: x1 - x0 + 1, h: y1 - y0 + 1 };
}

/** Draw a picture trimmed of transparent insets into the box (contain) or covering it. */
function drawPicture(
  ctx: SKRSContext2D,
  img: Image,
  w: number,
  h: number,
  fit: 'cover' | 'contain',
  radius = 0,
): void {
  const probe = createCanvas(img.width, img.height);
  const pctx = probe.getContext('2d');
  pctx.drawImage(img, 0, 0);
  const b = opaqueBounds(
    pctx.getImageData(0, 0, img.width, img.height).data,
    img.width,
    img.height,
  );
  const s = fit === 'cover' ? Math.max(w / b.w, h / b.h) : Math.min(w / b.w, h / b.h);
  const dw = b.w * s;
  const dh = b.h * s;
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  const clipped = fit === 'cover' || radius > 0;
  if (clipped) {
    ctx.save();
    ctx.beginPath();
    if (radius > 0) ctx.roundRect(0, 0, w, h, radius);
    else ctx.rect(0, 0, w, h);
    ctx.clip();
  }
  ctx.drawImage(probe, b.x, b.y, b.w, b.h, (w - dw) / 2, (h - dh) / 2, dw, dh);
  if (clipped) ctx.restore();
}

/** Stable per-request cache identity for anything that has no pure data form. */
export function inkKey(req: InkRequest): string {
  return JSON.stringify(req, (k, v: unknown) => (k === 'draw' ? '<fn>' : v));
}

export async function drawInk(
  ctx: SKRSContext2D,
  req: InkRequest,
  src: InkSources,
  color = 0xffffff,
): Promise<void> {
  const css = intToHex(color);
  switch (req.kind) {
    case 'line': {
      const img = await loadSvg(req.name, req.w, req.stroke);
      ctx.drawImage(img, 0, 0, req.w, req.h);
      if (color !== 0xffffff) {
        ctx.globalCompositeOperation = 'source-in';
        ctx.fillStyle = css;
        ctx.fillRect(0, 0, req.w, req.h);
        ctx.globalCompositeOperation = 'source-over';
      }
      return;
    }
    case 'app': {
      const bytes = await src.appIcon(req.bundleId, 256);
      drawPicture(ctx, await loadImage(Buffer.from(bytes)), req.w, req.h, 'contain');
      return;
    }
    case 'file': {
      const bytes = await src.file(req.path);
      drawPicture(ctx, await loadImage(Buffer.from(bytes)), req.w, req.h, req.fit, req.radius ?? 0);
      return;
    }
    case 'emoji': {
      const px = Math.round(req.h * 0.82);
      ctx.font = `${px}px "Apple Color Emoji"`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillStyle = '#fff';
      ctx.fillText(req.text, req.w / 2, req.h / 2 + px * 0.06);
      return;
    }
    case 'text':
      drawText(ctx, req, req.color !== undefined ? intToHex(req.color) : css);
      return;
    case 'badge': {
      ctx.font = fontCss({ px: req.px, weight: 600, family: 'inter' });
      traceRound(ctx, 0, 0, req.w, req.h, req.h / 2);
      ctx.fillStyle = '#fff';
      ctx.fill();
      // Text knocked out of the pill so the A8 ink carries both.
      ctx.globalCompositeOperation = 'destination-out';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'alphabetic';
      ctx.fillText(req.text, req.w / 2, (req.h + CAP_HEIGHT * req.px) / 2);
      ctx.globalCompositeOperation = 'source-over';
      return;
    }
    case 'canvas':
      req.draw(ctx, req.w, req.h);
      return;
    case 'arc': {
      const c = { x: req.w / 2, y: req.h / 2 };
      const r = Math.min(req.w, req.h) / 2 - req.stroke / 2;
      const rad = (d: number): number => (d * Math.PI) / 180;
      const sweep = (((req.a1 - req.a0) % 360) + 360) % 360 || 360;
      ctx.lineWidth = req.stroke;
      ctx.lineCap = 'round';
      ctx.strokeStyle = intToHex(req.track);
      ctx.beginPath();
      ctx.arc(c.x, c.y, r, rad(req.a0), rad(req.a0 + sweep));
      ctx.stroke();
      if (req.value > 0) {
        ctx.strokeStyle = intToHex(req.color);
        ctx.beginPath();
        ctx.arc(c.x, c.y, r, rad(req.a0), rad(req.a0 + (sweep * Math.min(1000, req.value)) / 1000));
        ctx.stroke();
      }
      return;
    }
    case 'bar': {
      const rr = Math.min(req.w, req.h) / 2;
      traceRound(ctx, 0, 0, req.w, req.h, rr);
      ctx.fillStyle = intToHex(req.track);
      ctx.fill();
      const f = Math.min(1000, Math.max(0, req.value)) / 1000;
      if (f > 0) {
        ctx.save();
        traceRound(ctx, 0, 0, req.w, req.h, rr);
        ctx.clip();
        ctx.fillStyle = intToHex(req.color);
        if (req.vertical) ctx.fillRect(0, req.h * (1 - f), req.w, req.h * f);
        else ctx.fillRect(0, 0, req.w * f, req.h);
        ctx.restore();
      }
      return;
    }
    case 'spark': {
      const n = req.values.length;
      if (n < 2) return;
      const pts = req.values.map((v, i): [number, number] => [
        (i * (req.w - 2)) / (n - 1) + 1,
        req.h - 2 - (Math.min(255, Math.max(0, v)) / 255) * (req.h - 4),
      ]);
      ctx.beginPath();
      pts.forEach(([x, y], i) => (i === 0 ? ctx.moveTo(x, y) : ctx.lineTo(x, y)));
      if (req.fill) {
        ctx.save();
        ctx.lineTo(req.w - 1, req.h);
        ctx.lineTo(1, req.h);
        ctx.closePath();
        ctx.fillStyle = intToHex(req.color);
        ctx.globalAlpha = 0.25;
        ctx.fill();
        ctx.restore();
      }
      ctx.beginPath();
      pts.forEach(([x, y], i) => (i === 0 ? ctx.moveTo(x, y) : ctx.lineTo(x, y)));
      ctx.strokeStyle = intToHex(req.color);
      ctx.lineWidth = 2;
      ctx.lineJoin = 'round';
      ctx.lineCap = 'round';
      ctx.stroke();
      return;
    }
    case 'shadow': {
      // coverage of every item, blurred; drawn white so the A8 plane carries it
      const tmp = createCanvas(req.w, req.h);
      const t = tmp.getContext('2d');
      for (const item of req.items) {
        t.save();
        t.translate(item.x, item.y);
        await drawInk(t, item.req, src, 0xffffff);
        t.restore();
      }
      const d = t.getImageData(0, 0, req.w, req.h);
      const a = new Float32Array(req.w * req.h);
      for (let i = 0; i < a.length; i++) a[i] = d.data[i * 4 + 3] ?? 0;
      blurFloat(a, req.w, req.h, 1, req.blur);
      for (let i = 0; i < a.length; i++) {
        d.data[i * 4] = 255;
        d.data[i * 4 + 1] = 255;
        d.data[i * 4 + 2] = 255;
        d.data[i * 4 + 3] = Math.min(255, Math.round((a[i] ?? 0) * 1.35));
      }
      ctx.putImageData(d, 0, 0);
      return;
    }
    case 'group':
      for (const item of req.items) {
        ctx.save();
        ctx.translate(item.x, item.y);
        await drawInk(ctx, item.req, src, item.color);
        ctx.restore();
      }
      return;
  }
}

let scratch: SKRSContext2D | undefined;

/** Width in px of `text` in the host fonts (the `Measure` the scene compiler accepts). */
export function measureText(
  text: string,
  px: number,
  weight: number,
  family: 'inter' | 'mono',
): number {
  scratch ??= createCanvas(8, 8).getContext('2d');
  scratch.font = fontCss({ px, weight, family });
  return scratch.measureText(text).width;
}
