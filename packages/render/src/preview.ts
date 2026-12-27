// Compose a DevicePage into a 480x480 PNG the way the device would (spec 2.2, 6.2, 6.5):
// RGB565 framebuffer, plates blitted, img layers blended with LVGL's normative mix, native
// layers (txt, rect, arc, bar, spark) approximated with Skia and quantised back to RGB565.
import { createCanvas, loadImage } from '@napi-rs/canvas';
import type { SKRSContext2D } from '@napi-rs/canvas';
import type { Theme } from '@streamy/types';
import { decodeBlob, mix565, rgb565, rgb565ToRgb } from './blob.js';
import type { AssetBlob } from './blob.js';
import { DEVICE_FONTS, registerFonts } from './fonts.js';
import { ellipsise, wrapLines } from './ink.js';
import type { KeyModel } from './model.js';
import type { Renderer } from './renderer.js';
import { traceRound } from './shapes.js';
import { hexToInt, intToHex, toneSpec } from './tones.js';

export interface PreviewLayer {
  readonly i: number;
  readonly y: number;
  readonly r: readonly [number, number, number, number];
  readonly st?: number;
  readonly a?: Uint8Array;
  readonly c?: number;
  readonly opa?: number;
  readonly s?: string;
  readonly f?: number;
  readonly al?: number;
  readonly wr?: number;
  readonly ml?: number;
  readonly src?: readonly [number, unknown];
  readonly rad?: number;
  readonly bw?: number;
  readonly bc?: number;
  readonly v?: number;
  readonly tc?: number;
  readonly wd?: number;
  readonly a0?: number;
  readonly a1?: number;
  readonly dir?: number;
  readonly d?: Uint8Array;
  readonly fo?: number;
}

export interface PreviewKey {
  readonly k: number;
  readonly r: readonly [number, number, number, number];
  readonly ins?: number;
  readonly pl?: readonly (Uint8Array | null)[];
  readonly fill?: number;
  readonly rad?: number;
  readonly pipe?: number;
  readonly st?: number;
  readonly n?: readonly PreviewLayer[];
}

export interface PreviewPage {
  readonly title?: string;
  readonly strip?: boolean;
  readonly tone?: number;
  readonly n: readonly PreviewKey[];
}

export interface PreviewOptions {
  readonly theme: Theme;
  /** Asset lookup by id (for example `renderer.blob`). */
  readonly assets: (id: Uint8Array) => AssetBlob | undefined;
  /** Wall clock for `time` sources. Default 2026-11-28 10:09 (UTC, tzMin 0). */
  readonly now?: Date;
  readonly tzMin?: number;
  /** Device timers by id for `src` 16..23 bindings. */
  readonly timers?: Readonly<Record<number, { remMs: number; durMs: number }>>;
  readonly pageCount?: number;
  readonly pageIndex?: number;
  readonly ghostOpa?: number;
  /** Keys shown pressed (plate 1, content moved down 2 px). */
  readonly pressed?: readonly number[];
}

const W = 480;
const H = 480;

const hex6 = (n: number): string => intToHex(n);

class Framebuffer {
  readonly px = new Uint16Array(W * H);

  fill(color: number): void {
    this.px.fill(color);
  }

  blit(x: number, y: number, w: number, h: number, src: Uint16Array): void {
    for (let r = 0; r < h; r++) {
      const dy = y + r;
      if (dy < 0 || dy >= H) continue;
      for (let c = 0; c < w; c++) {
        const dx = x + c;
        if (dx < 0 || dx >= W) continue;
        this.px[dy * W + dx] = src[r * w + c] ?? 0;
      }
    }
  }

  /** Run a Skia drawing over a region and quantise the result back (no dithering, as LVGL). */
  paint(x: number, y: number, w: number, h: number, draw: (ctx: SKRSContext2D) => void): void {
    const x0 = Math.max(0, Math.floor(x));
    const y0 = Math.max(0, Math.floor(y));
    const x1 = Math.min(W, Math.ceil(x + w));
    const y1 = Math.min(H, Math.ceil(y + h));
    const cw = x1 - x0;
    const ch = y1 - y0;
    if (cw <= 0 || ch <= 0) return;
    const canvas = createCanvas(cw, ch);
    const ctx = canvas.getContext('2d');
    const img = ctx.createImageData(cw, ch);
    for (let r = 0; r < ch; r++) {
      for (let c = 0; c < cw; c++) {
        const [R, G, B] = rgb565ToRgb(this.px[(y0 + r) * W + x0 + c] ?? 0);
        img.data.set([R, G, B, 255], (r * cw + c) * 4);
      }
    }
    ctx.putImageData(img, 0, 0);
    ctx.translate(-x0, -y0);
    draw(ctx);
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    const out = ctx.getImageData(0, 0, cw, ch).data;
    for (let r = 0; r < ch; r++) {
      for (let c = 0; c < cw; c++) {
        const i = (r * cw + c) * 4;
        this.px[(y0 + r) * W + x0 + c] = rgb565(out[i] ?? 0, out[i + 1] ?? 0, out[i + 2] ?? 0);
      }
    }
  }

  png(): Uint8Array {
    const canvas = createCanvas(W, H);
    const ctx = canvas.getContext('2d');
    const img = ctx.createImageData(W, H);
    for (let i = 0; i < W * H; i++) {
      const [r, g, b] = rgb565ToRgb(this.px[i] ?? 0);
      img.data.set([r, g, b, 255], i * 4);
    }
    ctx.putImageData(img, 0, 0);
    return new Uint8Array(canvas.toBuffer('image/png'));
  }
}

const rgb565Of = (c: number): number => rgb565((c >> 16) & 255, (c >> 8) & 255, c & 255);

// ---------- strftime and timers ----------

const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const p2 = (n: number): string => String(n).padStart(2, '0');

/** The strftime subset of spec 2.2: `%H %M %S %I %p %a %d %b %m %y %Y %e %j`. */
export function strftime(fmt: string, date: Date, tzMin = 0): string {
  const d = new Date(date.getTime() + tzMin * 60000);
  const h = d.getUTCHours();
  const yday = Math.floor(
    (Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) -
      Date.UTC(d.getUTCFullYear(), 0, 0)) /
      86400000,
  );
  return fmt.replace(/%([HMSIpadbmyYej])/g, (_m, c: string) => {
    switch (c) {
      case 'H':
        return p2(h);
      case 'M':
        return p2(d.getUTCMinutes());
      case 'S':
        return p2(d.getUTCSeconds());
      case 'I':
        return p2(h % 12 === 0 ? 12 : h % 12);
      case 'p':
        return h < 12 ? 'AM' : 'PM';
      case 'a':
        return DAYS[d.getUTCDay()] ?? '';
      case 'd':
        return p2(d.getUTCDate());
      case 'b':
        return MONTHS[d.getUTCMonth()] ?? '';
      case 'm':
        return p2(d.getUTCMonth() + 1);
      case 'y':
        return p2(d.getUTCFullYear() % 100);
      case 'Y':
        return String(d.getUTCFullYear());
      case 'e':
        return String(d.getUTCDate()).padStart(2, ' ');
      default:
        return String(yday).padStart(3, '0');
    }
  });
}

export function formatTimer(remMs: number, fmt: number): string {
  const s = Math.max(0, Math.ceil(remMs / 1000));
  if (fmt === 2) return `${Math.floor(s / 3600)}:${p2(Math.floor((s % 3600) / 60))}:${p2(s % 60)}`;
  if (fmt === 3) return p2(Math.floor(s / 60));
  return `${Math.floor(s / 60)}:${p2(s % 60)}`;
}

function layerText(l: PreviewLayer, o: PreviewOptions): string {
  const src = l.src;
  if (!src) return l.s ?? '';
  const [id, fmt] = src;
  if (id === 1 && typeof fmt === 'string') {
    return strftime(fmt, o.now ?? new Date(Date.UTC(2026, 10, 28, 10, 9, 0)), o.tzMin ?? 0);
  }
  if (id >= 16 && id <= 23) {
    const t = o.timers?.[id - 16];
    if (t) return formatTimer(t.remMs, typeof fmt === 'number' ? fmt : 1);
  }
  return l.s ?? '';
}

function layerValue(l: PreviewLayer, o: PreviewOptions): number {
  const src = l.src;
  if (src && src[0] >= 16 && src[0] <= 23) {
    const t = o.timers?.[src[0] - 16];
    if (t && t.durMs > 0) {
      const rem = Math.min(1, t.remMs / t.durMs);
      return Math.round((src[1] === 2 ? 1 - rem : rem) * 1000);
    }
  }
  return l.v ?? 0;
}

// ---------- native layers ----------

function drawTxt(
  ctx: SKRSContext2D,
  l: PreviewLayer,
  ox: number,
  oy: number,
  text: string,
  a: number,
): void {
  const [x, y, w, h] = l.r;
  const font = DEVICE_FONTS[l.f ?? 0] ?? DEVICE_FONTS[0];
  if (!font) return;
  ctx.save();
  ctx.globalAlpha = a;
  ctx.beginPath();
  ctx.rect(ox + x, oy + y, w, h);
  ctx.clip();
  ctx.font = font.css;
  ctx.fillStyle = hex6(l.c ?? 0xffffff);
  const al = l.al ?? 1;
  ctx.textAlign = al === 0 ? 'left' : al === 2 ? 'right' : 'center';
  ctx.textBaseline = 'alphabetic';
  const tx = al === 0 ? ox + x : al === 2 ? ox + x + w : ox + x + w / 2;
  const wr = l.wr ?? 0;
  const maxLines = wr === 2 ? Math.max(1, l.ml ?? 1) : 1;
  let lines = [text];
  if (wr === 2) lines = wrapLines(ctx, text, w, maxLines);
  else if (wr === 1) lines = [ellipsise(ctx, text, w)];
  const lh = font.lh;
  const total = lh * lines.length;
  const top = oy + y + (h - total) / 2;
  lines.forEach((line, i) => ctx.fillText(line, tx, top + i * lh + (lh + 0.727 * font.px) / 2));
  ctx.restore();
}

function drawRect(ctx: SKRSContext2D, l: PreviewLayer, ox: number, oy: number, a: number): void {
  const [x, y, w, h] = l.r;
  ctx.save();
  ctx.globalAlpha = a;
  traceRound(ctx, ox + x, oy + y, w, h, l.rad ?? 0);
  ctx.fillStyle = hex6(l.c ?? 0xffffff);
  ctx.fill();
  if ((l.bw ?? 0) > 0) {
    ctx.strokeStyle = hex6(l.bc ?? 0xffffff);
    ctx.lineWidth = l.bw ?? 0;
    traceRound(
      ctx,
      ox + x + (l.bw ?? 0) / 2,
      oy + y + (l.bw ?? 0) / 2,
      w - (l.bw ?? 0),
      h - (l.bw ?? 0),
      l.rad ?? 0,
    );
    ctx.stroke();
  }
  ctx.restore();
}

function drawArc(
  ctx: SKRSContext2D,
  l: PreviewLayer,
  ox: number,
  oy: number,
  v: number,
  a: number,
): void {
  const [x, y, w, h] = l.r;
  const sw = l.wd ?? 8;
  const r = Math.min(w, h) / 2 - sw / 2;
  const cx = ox + x + w / 2;
  const cy = oy + y + h / 2;
  const a0 = l.a0 ?? 135;
  const a1 = l.a1 ?? 45;
  const sweep = (((a1 - a0) % 360) + 360) % 360 || 360;
  const rad = (d: number): number => (d * Math.PI) / 180;
  ctx.save();
  ctx.globalAlpha = a;
  ctx.lineWidth = sw;
  ctx.lineCap = 'round';
  ctx.strokeStyle = hex6(l.tc ?? 0x333333);
  ctx.beginPath();
  ctx.arc(cx, cy, r, rad(a0), rad(a0 + sweep));
  ctx.stroke();
  if (v > 0) {
    ctx.strokeStyle = hex6(l.c ?? 0xffffff);
    ctx.beginPath();
    ctx.arc(cx, cy, r, rad(a0), rad(a0 + (sweep * v) / 1000));
    ctx.stroke();
  }
  ctx.restore();
}

function drawBar(
  ctx: SKRSContext2D,
  l: PreviewLayer,
  ox: number,
  oy: number,
  v: number,
  a: number,
): void {
  const [x, y, w, h] = l.r;
  ctx.save();
  ctx.globalAlpha = a;
  const rad = l.rad ?? Math.min(w, h) / 2;
  traceRound(ctx, ox + x, oy + y, w, h, rad);
  ctx.fillStyle = hex6(l.tc ?? 0x333333);
  ctx.fill();
  traceRound(ctx, ox + x, oy + y, w, h, rad);
  ctx.clip();
  ctx.fillStyle = hex6(l.c ?? 0xffffff);
  const f = Math.min(1000, Math.max(0, v)) / 1000;
  if (l.dir === 1) ctx.fillRect(ox + x, oy + y + h * (1 - f), w, h * f);
  else ctx.fillRect(ox + x, oy + y, w * f, h);
  ctx.restore();
}

function drawSpark(ctx: SKRSContext2D, l: PreviewLayer, ox: number, oy: number, a: number): void {
  const [x, y, w, h] = l.r;
  const d = l.d;
  if (!d || d.length < 2) return;
  const pts = Array.from(d, (v, i): [number, number] => [
    ox + x + 1 + (i * (w - 2)) / (d.length - 1),
    oy + y + h - 2 - (v / 255) * (h - 4),
  ]);
  ctx.save();
  ctx.globalAlpha = a;
  const color = hex6(l.c ?? 0xffffff);
  if ((l.fo ?? 0) > 0) {
    ctx.beginPath();
    pts.forEach(([px, py], i) => (i === 0 ? ctx.moveTo(px, py) : ctx.lineTo(px, py)));
    ctx.lineTo(ox + x + w - 1, oy + y + h);
    ctx.lineTo(ox + x + 1, oy + y + h);
    ctx.closePath();
    ctx.globalAlpha = (a * (l.fo ?? 0)) / 255;
    ctx.fillStyle = color;
    ctx.fill();
    ctx.globalAlpha = a;
  }
  ctx.beginPath();
  pts.forEach(([px, py], i) => (i === 0 ? ctx.moveTo(px, py) : ctx.lineTo(px, py)));
  ctx.strokeStyle = color;
  ctx.lineWidth = 2;
  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';
  ctx.stroke();
  ctx.restore();
}

/** Blend an asset onto the framebuffer with the normative RGB565 mix. */
function blitImg(
  fb: Framebuffer,
  blob: AssetBlob,
  x: number,
  y: number,
  tint: number,
  opa: number,
): void {
  const d = decodeBlob(blob.bytes);
  const n = d.w * d.h;
  const fg565 = rgb565Of(tint);
  for (let r = 0; r < d.h; r++) {
    for (let c = 0; c < d.w; c++) {
      const dx = x + c;
      const dy = y + r;
      if (dx < 0 || dx >= W || dy < 0 || dy >= H) continue;
      const i = r * d.w + c;
      let fg = fg565;
      let a = opa;
      if (d.fmt === 1) {
        a = Math.floor(((d.pixels[i] ?? 0) * opa) / 255);
      } else {
        fg = (d.pixels[i * 2] ?? 0) | ((d.pixels[i * 2 + 1] ?? 0) << 8);
        if (d.fmt === 3) a = Math.floor(((d.pixels[n * 2 + i] ?? 0) * opa) / 255);
      }
      const o = dy * W + dx;
      fb.px[o] = mix565(fg, fb.px[o] ?? 0, a);
    }
  }
}

function drawStrip(fb: Framebuffer, page: PreviewPage, o: PreviewOptions): void {
  const th = o.theme;
  fb.paint(0, 0, W, 28, (ctx) => {
    ctx.fillStyle = th.bg;
    ctx.fillRect(0, 0, W, 28);
    ctx.fillStyle = 'rgba(255,255,255,0.05)';
    ctx.fillRect(0, 27, W, 1);
    const tone = page.tone !== undefined ? hex6(page.tone) : th.ink;
    ctx.fillStyle = tone;
    ctx.beginPath();
    ctx.arc(16, 14, 4, 0, Math.PI * 2);
    ctx.fill();
    const f = DEVICE_FONTS[0];
    if (!f) return;
    ctx.font = f.css;
    ctx.textBaseline = 'alphabetic';
    ctx.textAlign = 'left';
    ctx.fillStyle = th.dim;
    ctx.fillText(page.title ?? '', 28, (28 + 0.727 * f.px) / 2);
    const count = o.pageCount ?? 0;
    if (count > 1) {
      const total = (count - 1) * 12 + 14 + 0;
      let x = 240 - total / 2;
      for (let i = 0; i < count; i++) {
        const active = i === (o.pageIndex ?? 0);
        ctx.fillStyle = active ? th.ink : th.mute;
        if (active) {
          traceRound(ctx, x, 11.5, 14, 5, 2.5);
          ctx.fill();
          x += 14 + 7;
        } else {
          ctx.beginPath();
          ctx.arc(x + 2.5, 14, 2.5, 0, Math.PI * 2);
          ctx.fill();
          x += 5 + 7;
        }
      }
    }
    ctx.textAlign = 'right';
    ctx.fillStyle = th.ink;
    ctx.fillText(
      strftime('%H:%M', o.now ?? new Date(Date.UTC(2026, 10, 28, 10, 9, 0)), o.tzMin ?? 0),
      452,
      (28 + 0.727 * f.px) / 2,
    );
    ctx.fillStyle = th.ok;
    ctx.beginPath();
    ctx.arc(465, 14, 3, 0, Math.PI * 2);
    ctx.fill();
  });
}

/** Composite a DevicePage the way the device would. Returns a 480x480 PNG. */
export function previewPage(page: PreviewPage, opts: PreviewOptions): Uint8Array {
  registerFonts();
  const fb = new Framebuffer();
  fb.fill(rgb565Of(hexToInt(opts.theme.bg)));
  const ghostOpa = opts.ghostOpa ?? 102;
  for (const key of page.n) {
    const st = key.st ?? 0;
    if (st & 0x10) continue;
    const [kx, ky, kw, kh] = key.r;
    const pressed = opts.pressed?.includes(key.k) ?? false;
    const ghost = (st & 2) !== 0;
    const active = (st & 1) !== 0;
    const slot = pressed ? 1 : ghost ? 3 : active ? 2 : 0;
    const id = key.pl?.[slot] ?? (slot === 0 ? null : (key.pl?.[0] ?? null));
    const blob = id ? opts.assets(id) : undefined;
    if (blob && blob.fmt === 2) {
      const d = decodeBlob(blob.bytes);
      const words = new Uint16Array(d.w * d.h);
      for (let i = 0; i < words.length; i++) {
        words[i] = (d.pixels[i * 2] ?? 0) | ((d.pixels[i * 2 + 1] ?? 0) << 8);
      }
      fb.blit(kx, ky, d.w, d.h, words);
    } else {
      const ins = key.ins ?? 5;
      fb.paint(kx, ky, kw, kh, (ctx) => {
        traceRound(ctx, kx + ins, ky + ins, kw - 2 * ins, kh - 2 * ins, key.rad ?? 28);
        ctx.fillStyle = hex6(key.fill ?? 0x1c1f25);
        ctx.fill();
      });
    }
    const dy = pressed ? 2 : 0;
    for (const l of key.n ?? []) {
      if ((l.st ?? 0) & 0x10) continue;
      let a = (l.opa ?? 255) / 255;
      if (l.i === key.pipe && l.y === 4) a *= active ? 1 : 77 / 255;
      if (ghost) a *= ghostOpa / 255;
      const ox = kx;
      const oy = ky + dy;
      switch (l.y) {
        case 2: {
          const img = l.a ? opts.assets(l.a) : undefined;
          if (img) {
            const opa = Math.round(a * 255);
            blitImg(fb, img, ox + l.r[0], oy + l.r[1], l.c ?? 0xffffff, opa);
          }
          break;
        }
        case 3:
          fb.paint(ox + l.r[0], oy + l.r[1], l.r[2], l.r[3], (ctx) =>
            drawTxt(ctx, l, ox, oy, layerText(l, opts), a),
          );
          break;
        case 4:
          fb.paint(ox + l.r[0] - 1, oy + l.r[1] - 1, l.r[2] + 2, l.r[3] + 2, (ctx) =>
            drawRect(ctx, l, ox, oy, a),
          );
          break;
        case 5:
          fb.paint(ox + l.r[0], oy + l.r[1], l.r[2], l.r[3], (ctx) =>
            drawArc(ctx, l, ox, oy, layerValue(l, opts), a),
          );
          break;
        case 6:
          fb.paint(ox + l.r[0], oy + l.r[1], l.r[2], l.r[3], (ctx) =>
            drawBar(ctx, l, ox, oy, layerValue(l, opts), a),
          );
          break;
        case 7:
          fb.paint(ox + l.r[0], oy + l.r[1], l.r[2], l.r[3], (ctx) => drawSpark(ctx, l, ox, oy, a));
          break;
        default:
          break; // unknown layer type: draws nothing (spec 1.6 rule 3)
      }
    }
  }
  if (page.strip !== false) drawStrip(fb, page, opts);
  return fb.png();
}

/** Single-key preview for the editor: plate state 0, icon at 42%, label above the bottom. */
export async function previewKeyPng(
  renderer: Renderer,
  key: KeyModel,
  size: { w: number; h: number },
  theme: Theme,
): Promise<Uint8Array> {
  registerFonts();
  const { w, h } = size;
  const face = key.face;
  const tone = face.tone && face.tone !== 'profile' ? face.tone : 'neutral';
  const ins = 5;
  const plate = await renderer.plate({
    w,
    h,
    style: face.plate ?? 'slab',
    tone,
    state: key.active ? 2 : 0,
    radius: 28,
    inset: ins,
  });
  const canvas = createCanvas(w, h);
  const ctx = canvas.getContext('2d');
  ctx.drawImage(await loadImage(Buffer.from(renderer.decodeToPng(plate.bytes))), 0, 0);
  const toneInk = hexToInt(
    tone === 'neutral' ? theme.ink : (theme.tones[tone] ?? toneSpec(tone).ink),
  );
  const bodyH = h - 2 * ins;
  const iconPx = 64;
  const iconName = face.icon?.startsWith('lucide:') ? face.icon.slice(7) : undefined;
  if (iconName) {
    const ink = await renderer.ink({
      kind: 'line',
      name: iconName,
      stroke: 1.75,
      w: iconPx,
      h: iconPx,
      fmt: 1,
    });
    const png = await loadImage(Buffer.from(renderer.decodeToPng(ink.bytes)));
    const tmp = createCanvas(iconPx, iconPx);
    const t = tmp.getContext('2d');
    t.drawImage(png, 0, 0);
    t.globalCompositeOperation = 'source-in';
    t.fillStyle = hex6(toneInk);
    t.fillRect(0, 0, iconPx, iconPx);
    ctx.drawImage(tmp, (w - iconPx) / 2, ins + bodyH * 0.42 - iconPx / 2);
  }
  if (face.label) {
    const lw = w - 2 * (ins + 10);
    const ink = await renderer.ink({
      kind: 'text',
      text: face.label,
      px: 18,
      weight: 600,
      family: 'inter',
      align: 'center',
      lines: 1,
      w: lw,
      h: 22,
      fmt: 1,
    });
    const png = await loadImage(Buffer.from(renderer.decodeToPng(ink.bytes)));
    const tmp = createCanvas(lw, 22);
    const t = tmp.getContext('2d');
    t.drawImage(png, 0, 0);
    t.globalCompositeOperation = 'source-in';
    t.fillStyle = theme.ink;
    t.fillRect(0, 0, lw, 22);
    ctx.drawImage(tmp, ins + 10, h - ins - 14 - 22);
  }
  return new Uint8Array(canvas.toBuffer('image/png'));
}
