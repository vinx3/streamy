// Editor helpers (daemon API): the icon catalogue, single-icon PNGs, a placeholder picture and a
// PNG crop. Pure additions; nothing here is used on the device path.
import { readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { createCanvas, loadImage } from '@napi-rs/canvas';
import type { Theme } from '@streamy/types';
import { INTER_STACK, registerFonts } from './fonts.js';
import type { Renderer } from './renderer.js';

const require_ = createRequire(import.meta.url);
let names: readonly string[] | undefined;
let nameSet: ReadonlySet<string> | undefined;

/** Every Lucide icon name (sorted), read once from `lucide-static`. */
export function lucideNames(): readonly string[] {
  if (!names) {
    const dir = join(dirname(require_.resolve('lucide-static/package.json')), 'icons');
    names = readdirSync(dir)
      .filter((f) => f.endsWith('.svg'))
      .map((f) => f.slice(0, -4))
      .sort();
    nameSet = new Set(names);
  }
  return names;
}

export function hasLucide(name: string): boolean {
  lucideNames();
  return nameSet?.has(name) ?? false;
}

/**
 * A transparent PNG of one icon ref: `lucide:<name>` is tinted with `color`; `app:<bundle id>`
 * and `emoji:<char>` keep their own colours. Throws for anything else.
 */
export async function iconPng(
  renderer: Renderer,
  ref: string,
  px: number,
  color: string,
): Promise<Uint8Array> {
  const colon = ref.indexOf(':');
  const kind = colon < 0 ? '' : ref.slice(0, colon);
  const rest = colon < 0 ? '' : ref.slice(colon + 1);
  if (rest === '') throw new Error(`Bad icon ref "${ref}"`);
  if (kind === 'lucide') {
    if (!hasLucide(rest)) throw new Error(`No Lucide icon "${rest}"`);
    const ink = await renderer.ink({
      kind: 'line',
      name: rest,
      stroke: 1.75,
      w: px,
      h: px,
      fmt: 1,
    });
    const src = await loadImage(Buffer.from(renderer.decodeToPng(ink.bytes)));
    const canvas = createCanvas(px, px);
    const ctx = canvas.getContext('2d');
    ctx.drawImage(src, 0, 0);
    ctx.globalCompositeOperation = 'source-in';
    ctx.fillStyle = color;
    ctx.fillRect(0, 0, px, px);
    return new Uint8Array(canvas.toBuffer('image/png'));
  }
  if (kind === 'app') {
    const ink = await renderer.ink({ kind: 'app', bundleId: rest, w: px, h: px, fmt: 3 });
    return renderer.decodeToPng(ink.bytes);
  }
  if (kind === 'emoji') {
    const ink = await renderer.ink({ kind: 'emoji', text: rest, w: px, h: px, fmt: 3 });
    return renderer.decodeToPng(ink.bytes);
  }
  throw new Error(`Unsupported icon ref "${ref}"`);
}

/** A 480 x 480 picture with a centred caption, for "nothing to show". */
export function placeholderPng(theme: Theme, text: string): Uint8Array {
  registerFonts();
  const canvas = createCanvas(480, 480);
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = theme.bg;
  ctx.fillRect(0, 0, 480, 480);
  ctx.fillStyle = theme.mute;
  ctx.font = `600 22px ${INTER_STACK}`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(text, 240, 240);
  return new Uint8Array(canvas.toBuffer('image/png'));
}

/** Cut `[x, y, w, h]` out of a PNG. */
export async function cropPng(
  png: Uint8Array,
  r: readonly [number, number, number, number],
): Promise<Uint8Array> {
  const [x, y, w, h] = r;
  const img = await loadImage(Buffer.from(png));
  const canvas = createCanvas(w, h);
  canvas.getContext('2d').drawImage(img, x, y, w, h, 0, 0, w, h);
  return new Uint8Array(canvas.toBuffer('image/png'));
}
