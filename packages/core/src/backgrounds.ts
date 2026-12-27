// Page backgrounds for the editor (docs/glass-spec.md 3): the built-ins plus the images under
// `<config home>/assets/backgrounds/`, thumbnails, and uploads into that folder.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { extname, join } from 'node:path';
import { BUILTINS, probeImage } from '@streamy/render';
import type { BackdropSpec, Renderer } from '@streamy/render';
import { backgroundPath } from './deck.js';
import type { HandlerResult } from './api.js';

export interface BackgroundInfo {
  readonly ref: string;
  readonly name: string;
  readonly kind: 'builtin' | 'file';
  readonly bytes?: number;
}

const EXT_TYPE: Readonly<Record<string, 'png' | 'jpeg' | 'webp'>> = {
  '.png': 'png',
  '.jpg': 'jpeg',
  '.jpeg': 'jpeg',
  '.webp': 'webp',
};
const TYPE_EXT = { png: '.png', jpeg: '.jpg', webp: '.webp' } as const;

/** The image type from its magic bytes, or undefined. */
export function sniffImage(b: Uint8Array): 'png' | 'jpeg' | 'webp' | undefined {
  const at = (i: number): number => b[i] ?? -1;
  if (at(0) === 0x89 && at(1) === 0x50 && at(2) === 0x4e && at(3) === 0x47) return 'png';
  if (at(0) === 0xff && at(1) === 0xd8 && at(2) === 0xff) return 'jpeg';
  const ascii = (i: number, n: number): string => String.fromCharCode(...b.subarray(i, i + n));
  if (b.length >= 12 && ascii(0, 4) === 'RIFF' && ascii(8, 4) === 'WEBP') return 'webp';
  return undefined;
}

/** A safe file stem: lower case letters, digits, `-` and `_`, at most 48 characters. */
export function sanitizeName(name: string): string {
  const base = name.split(/[\\/]/).pop() ?? '';
  const stem = base.slice(0, base.length - extname(base).length || undefined);
  const clean = stem
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^[-_]+|[-_]+$/g, '')
    .slice(0, 48);
  return clean || 'background';
}

const title = (stem: string): string =>
  stem.replace(/[-_]+/g, ' ').replace(/^./, (c) => c.toUpperCase());

export class Backgrounds {
  readonly dir: string;

  constructor(
    private readonly assetsDir: string,
    private readonly renderer: Renderer,
  ) {
    this.dir = join(assetsDir, 'backgrounds');
  }

  list(): BackgroundInfo[] {
    const out: BackgroundInfo[] = Object.entries(BUILTINS).map(([id, b]) => ({
      ref: `builtin:${id}`,
      name: b.title,
      kind: 'builtin',
    }));
    if (!existsSync(this.dir)) return out;
    const files = readdirSync(this.dir)
      .filter((f) => EXT_TYPE[extname(f).toLowerCase()] !== undefined && !f.startsWith('.'))
      .sort();
    for (const f of files) {
      const st = statSync(join(this.dir, f));
      if (!st.isFile()) continue;
      out.push({
        ref: `file:backgrounds/${f}`,
        name: title(f.slice(0, -extname(f).length)),
        kind: 'file',
        bytes: st.size,
      });
    }
    return out;
  }

  /** A square PNG of `ref` as placed by `cover` at the centre. */
  async thumb(ref: string, px: number): Promise<HandlerResult> {
    let source: BackdropSpec['source'];
    if (ref.startsWith('builtin:')) {
      const name = ref.slice(8);
      if (!BUILTINS[name]) return { status: 404, json: { error: `no built-in "${name}"` } };
      source = { kind: 'builtin', name };
    } else {
      const path = backgroundPath(this.assetsDir, ref);
      if (!path) return { status: 400, json: { error: 'ref is builtin:<name> or file:<path>' } };
      if (!existsSync(path)) return { status: 404, json: { error: `no file for "${ref}"` } };
      source = { kind: 'file', path };
    }
    try {
      const png = await this.renderer.backdropThumb(
        { source, fit: 'cover', position: [50, 50], dim: 0, blur: 0 },
        px,
      );
      return {
        status: 200,
        body: png,
        contentType: 'image/png',
        headers: { 'cache-control': 'max-age=60' },
      };
    } catch (e) {
      return { status: 415, json: { error: e instanceof Error ? e.message : String(e) } };
    }
  }

  /**
   * Store an uploaded image as `backgrounds/<sanitised name>.<ext>`. The bytes must be a PNG,
   * JPEG or WebP that Skia decodes (415 otherwise). Identical bytes under the same name reuse
   * the file; a different image under a taken name gets a numbered name.
   */
  async upload(name: string, body: unknown): Promise<HandlerResult> {
    if (!(body instanceof Uint8Array) || body.length === 0) {
      return { status: 415, json: { error: 'send the image bytes as the request body' } };
    }
    const type = sniffImage(body);
    if (!type) return { status: 415, json: { error: 'only PNG, JPEG and WebP images' } };
    try {
      await probeImage(body);
    } catch {
      return { status: 415, json: { error: 'the image could not be decoded' } };
    }
    mkdirSync(this.dir, { recursive: true });
    const stem = sanitizeName(name);
    const ext = TYPE_EXT[type];
    const digest = (b: Uint8Array): string => createHash('sha256').update(b).digest('hex');
    const want = digest(body);
    for (let n = 1; n < 1000; n++) {
      const file = `${stem}${n === 1 ? '' : `-${n}`}${ext}`;
      const path = join(this.dir, file);
      if (existsSync(path) && digest(new Uint8Array(readFileSync(path))) !== want) continue;
      if (!existsSync(path)) writeFileSync(path, body);
      return { status: 200, json: { ref: `file:backgrounds/${file}`, bytes: body.length } };
    }
    return { status: 409, json: { error: 'too many images with that name' } };
  }
}
