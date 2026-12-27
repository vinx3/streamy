// The renderer: requests in, content-addressed asset blobs out (spec 4.2, 2.4).
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { createCanvas } from '@napi-rs/canvas';
import type { Theme } from '@streamy/types';
import {
  assetIdOf,
  decodeBlob,
  encodeBlob,
  idHex,
  rgb565ToRgb,
  rgbaToA8,
  rgbaToRgb565A8,
  rgbaToRgb565Dithered,
} from './blob.js';
import type { AssetBlob } from './blob.js';
import { blurFloat, buildBackdrop, floatToPng, meanColor } from './backdrop.js';
import type { BackdropParams, FloatImage } from './backdrop.js';
import { registerFonts } from './fonts.js';
import { drawBackdropPlate } from './glass.js';
import { drawInk, inkKey } from './ink.js';
import type { InkSources } from './ink.js';
import type { BackdropRef, InkRequest, KeyModel, PlateRequest } from './model.js';
import { drawRingA8, renderPlatePixels } from './plate.js';

/** Bump when drawing changes: part of every cache key. */
export const RENDER_VERSION = 1;

/** A page background to load: a built-in by name or an image file, and how to place it. */
export interface BackdropSpec extends BackdropParams {
  readonly source:
    | { readonly kind: 'builtin'; readonly name: string }
    | { readonly kind: 'file'; readonly path: string };
}

/** Bump when the background pipeline changes: part of every background key. */
const BACKDROP_VERSION = 1;
/** Bump when plates over a background are drawn differently (glass look, edges, dither). */
const GLASS_VERSION = 1;
/** Backgrounds (and their blurred copies) kept decoded in memory. */
const BACKDROP_KEEP = 8;

export interface RendererOptions {
  readonly cacheDir: string;
  readonly theme: Theme;
  readonly appIcon: (bundleId: string, px: number) => Promise<Uint8Array>;
}

const sha = (...parts: (string | Uint8Array)[]): string => {
  const h = createHash('sha256');
  for (const p of parts) h.update(p);
  return h.digest('hex');
};

export class Renderer {
  private readonly byKey = new Map<string, AssetBlob>();
  private readonly byId = new Map<string, AssetBlob>();
  private readonly src: InkSources;
  private readonly backdrops = new Map<string, FloatImage>();
  private readonly fileIds = new Map<string, { stamp: string; sha: string }>();

  constructor(private readonly opts: RendererOptions) {
    registerFonts();
    mkdirSync(opts.cacheDir, { recursive: true });
    this.src = { appIcon: opts.appIcon, file: (path) => readFile(path) };
  }

  /** Look up a blob rendered (or loaded) by this instance. */
  blob(id: Uint8Array): AssetBlob | undefined {
    return this.byId.get(idHex(id));
  }

  private async cached(key: string, make: () => Promise<AssetBlob>): Promise<AssetBlob> {
    const mem = this.byKey.get(key);
    if (mem) return mem;
    const path = join(this.opts.cacheDir, key.slice(0, 32));
    let blob: AssetBlob | undefined;
    if (existsSync(path)) {
      try {
        const bytes = new Uint8Array(readFileSync(path));
        const d = decodeBlob(bytes);
        blob = { id: assetIdOf(bytes), bytes, w: d.w, h: d.h, fmt: d.fmt };
      } catch {
        blob = undefined; // corrupt cache entry: re-render
      }
    }
    if (!blob) {
      blob = await make();
      writeFileSync(path, blob.bytes);
    }
    this.byKey.set(key, blob);
    this.byId.set(idHex(blob.id), blob);
    return blob;
  }

  /** Keep at most BACKDROP_KEEP decoded images, oldest first out. */
  private keep(key: string, img: FloatImage): FloatImage {
    this.backdrops.delete(key);
    this.backdrops.set(key, img);
    while (this.backdrops.size > BACKDROP_KEEP) {
      const first = this.backdrops.keys().next().value;
      if (first === undefined) break;
      this.backdrops.delete(first);
    }
    return img;
  }

  /** Content identity of a background source (files hashed once per mtime and size). */
  private async sourceId(spec: BackdropSpec): Promise<string> {
    if (spec.source.kind === 'builtin') return `builtin:${spec.source.name}`;
    const path = spec.source.path;
    const st = await stat(path);
    const stamp = `${st.mtimeMs}:${st.size}`;
    const known = this.fileIds.get(path);
    if (known?.stamp === stamp) return known.sha;
    const id = `file:${sha(await readFile(path))}`;
    this.fileIds.set(path, { stamp, sha: id });
    return id;
  }

  /**
   * Load a page background (decode, fit, blur, dim; cached by content and parameters) and
   * return the key plates refer to it by. Throws when the file is missing or not an image.
   */
  async backdrop(spec: BackdropSpec): Promise<BackdropRef> {
    const params = {
      fit: spec.fit,
      position: [spec.position[0], spec.position[1]],
      dim: spec.dim,
      blur: spec.blur,
    };
    const key = sha(
      'backdrop',
      String(BACKDROP_VERSION),
      await this.sourceId(spec),
      JSON.stringify(params),
    ).slice(0, 32);
    let img = this.backdrops.get(key);
    if (!img) {
      const source =
        spec.source.kind === 'builtin'
          ? spec.source
          : { kind: 'file' as const, bytes: new Uint8Array(await readFile(spec.source.path)) };
      img = await buildBackdrop(source, spec);
    }
    this.keep(key, img);
    return { key, fill: meanColor(img) };
  }

  /** The decoded background for `key`, if loaded. */
  backdropImage(key: string): FloatImage | undefined {
    return this.backdrops.get(key);
  }

  /** The background blurred by `sigma` px (cached next to it). */
  private backdropBlurred(key: string, sigma: number): FloatImage | undefined {
    const plain = this.backdrops.get(key);
    if (!plain) return undefined;
    const bk = `${key}@${sigma}`;
    const have = this.backdrops.get(bk);
    if (have) return have;
    const copy = { w: plain.w, h: plain.h, rgb: new Float32Array(plain.rgb) };
    blurFloat(copy.rgb, copy.w, copy.h, 3, sigma);
    return this.keep(bk, copy);
  }

  /** A square PNG of a background as it is placed on the screen, before dim and blur. */
  async backdropThumb(spec: BackdropSpec, px: number): Promise<Uint8Array> {
    const ref = await this.backdrop({ ...spec, dim: 0, blur: 0 });
    const img = this.backdrops.get(ref.key);
    if (!img) throw new Error('background not loaded');
    return floatToPng(img, px);
  }

  /** Opaque RGB565, cell-sized. */
  async plate(request: PlateRequest): Promise<AssetBlob> {
    const art = request.art ?? (request.artPath ? await readFile(request.artPath) : undefined);
    const req: PlateRequest = art ? { ...request, art } : request;
    const { art: _art, ...rest } = req;
    void _art;
    const key = sha(
      'plate',
      String(RENDER_VERSION),
      JSON.stringify(rest),
      this.opts.theme.bg,
      art ?? '',
    );
    const bd = req.backdrop;
    if (bd) {
      return this.cached(sha(key, 'glass', String(GLASS_VERSION)), async () => {
        const rgba = await drawBackdropPlate(req, this.opts.theme, {
          image: (k) => this.backdrops.get(k),
          blurred: (k, s) => this.backdropBlurred(k, s),
        });
        return encodeBlob(2, req.w, req.h, rgbaToRgb565Dithered(rgba, req.w, req.h, bd.x, bd.y), 1);
      });
    }
    return this.cached(key, async () =>
      encodeBlob(2, req.w, req.h, await renderPlatePixels(req, this.opts.theme), 1),
    );
  }

  /** A8 ring following the body shape. */
  ring(w: number, h: number, inset: number, radius: number): Promise<AssetBlob> {
    const key = sha('ring', String(RENDER_VERSION), `${w},${h},${inset},${radius}`);
    return this.cached(key, async () => encodeBlob(1, w, h, drawRingA8(w, h, inset, radius)));
  }

  /** A8 or RGB565A8 (or flattened RGB565) at the request's exact size. */
  async ink(req: InkRequest): Promise<AssetBlob> {
    const extra = await this.inputBytes(req);
    const key = sha('ink', String(RENDER_VERSION), inkKey(req), extra);
    return this.cached(key, async () => {
      const canvas = createCanvas(req.w, req.h);
      const ctx = canvas.getContext('2d');
      await drawInk(ctx, req, this.src);
      const rgba = new Uint8Array(ctx.getImageData(0, 0, req.w, req.h).data.buffer.slice(0));
      if (req.fmt === 1) return encodeBlob(1, req.w, req.h, rgbaToA8(rgba, req.w, req.h));
      if (req.fmt === 3) return encodeBlob(3, req.w, req.h, rgbaToRgb565A8(rgba, req.w, req.h));
      const flat = flatten(rgba, req.flatten ?? 0);
      return encodeBlob(2, req.w, req.h, rgbaToRgb565Dithered(flat, req.w, req.h));
    });
  }

  /** Bytes of external inputs, so a changed app icon changes the cache key. */
  private async inputBytes(req: InkRequest): Promise<Uint8Array> {
    const parts: Uint8Array[] = [];
    const visit = async (r: InkRequest): Promise<void> => {
      if (r.kind === 'app') parts.push(await this.opts.appIcon(r.bundleId, 256));
      else if (r.kind === 'file') parts.push(await readFile(r.path));
      else if (r.kind === 'group' || r.kind === 'shadow') {
        for (const i of r.items) await visit(i.req);
      }
    };
    await visit(req);
    return Buffer.concat(parts);
  }

  /** Render any request, plate or ink. */
  request(req: PlateRequest | InkRequest): Promise<AssetBlob> {
    return 'style' in req ? this.plate(req) : this.ink(req);
  }

  /** A single key (plate state 0, icon and label per 6.2) as a PNG, for the editor. */
  async previewKey(key: KeyModel, size: { w: number; h: number }): Promise<Uint8Array> {
    const { previewKeyPng } = await import('./preview.js');
    return previewKeyPng(this, key, size, this.opts.theme);
  }

  decodeToPng(blob: Uint8Array): Uint8Array {
    const d = decodeBlob(blob);
    const canvas = createCanvas(d.w, d.h);
    const ctx = canvas.getContext('2d');
    const img = ctx.createImageData(d.w, d.h);
    const n = d.w * d.h;
    for (let i = 0; i < n; i++) {
      if (d.fmt === 1) {
        img.data.set([255, 255, 255, d.pixels[i] ?? 0], i * 4);
      } else {
        const word = (d.pixels[i * 2] ?? 0) | ((d.pixels[i * 2 + 1] ?? 0) << 8);
        const [r, g, b] = rgb565ToRgb(word);
        img.data.set([r, g, b, d.fmt === 3 ? (d.pixels[n * 2 + i] ?? 0) : 255], i * 4);
      }
    }
    ctx.putImageData(img, 0, 0);
    return new Uint8Array(canvas.toBuffer('image/png'));
  }
}

/** Composite straight-alpha RGBA over a flat colour. */
function flatten(rgba: Uint8Array, bg: number): Uint8Array {
  const out = new Uint8Array(rgba.length);
  const br = (bg >> 16) & 255;
  const bgc = (bg >> 8) & 255;
  const bb = bg & 255;
  for (let i = 0; i < rgba.length; i += 4) {
    const a = (rgba[i + 3] ?? 0) / 255;
    out[i] = Math.round((rgba[i] ?? 0) * a + br * (1 - a));
    out[i + 1] = Math.round((rgba[i + 1] ?? 0) * a + bgc * (1 - a));
    out[i + 2] = Math.round((rgba[i + 2] ?? 0) * a + bb * (1 - a));
    out[i + 3] = 255;
  }
  return out;
}
