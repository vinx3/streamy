// Backgrounds and glass plates (docs/glass-spec.md 2).
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCanvas } from '@napi-rs/canvas';
import { describe, expect, it } from '@jest/globals';
import {
  BUILTINS,
  OBSIDIAN_THEME,
  Renderer,
  blurFloat,
  buildBackdrop,
  builtinImage,
  decodeBlob,
  idHex,
  rgb565ToRgb,
} from '../src/index.js';
import type { BackdropSpec, PlateRequest } from '../src/index.js';
import { fitImage } from '../src/backdrop.js';

const make = (): Renderer =>
  new Renderer({
    cacheDir: mkdtempSync(join(tmpdir(), 'streamy-glass-test-')),
    theme: OBSIDIAN_THEME,
    appIcon: () => Promise.reject(new Error('no icons here')),
  });

/** A PNG `w` x `h`: left half `left`, right half `right`. */
function halves(w: number, h: number, left: string, right: string): Uint8Array {
  const c = createCanvas(w, h);
  const g = c.getContext('2d');
  g.fillStyle = left;
  g.fillRect(0, 0, w / 2, h);
  g.fillStyle = right;
  g.fillRect(w / 2, 0, w / 2, h);
  return new Uint8Array(c.toBuffer('image/png'));
}

const solidPng = (color: string): Uint8Array => halves(64, 64, color, color);

const at = (img: { w: number; rgb: Float32Array }, x: number, y: number): number[] => {
  const o = (y * img.w + x) * 3;
  return [img.rgb[o] ?? 0, img.rgb[o + 1] ?? 0, img.rgb[o + 2] ?? 0].map(Math.round);
};

describe('background pipeline', () => {
  it('cover fills the square and the focal point picks the part that shows', async () => {
    // 4:1 image, red left half, blue right half; on a square only a quarter of it fits
    const png = halves(400, 100, '#ff0000', '#0000ff');
    const left = await fitImage(png, 'cover', [0, 50], 20);
    expect(at(left, 10, 10)).toEqual([255, 0, 0]);
    const right = await fitImage(png, 'cover', [100, 50], 20);
    expect(at(right, 10, 10)).toEqual([0, 0, 255]);
    const centre = await fitImage(png, 'cover', [50, 50], 20);
    expect(at(centre, 2, 10)).toEqual([255, 0, 0]);
    expect(at(centre, 17, 10)).toEqual([0, 0, 255]);
  });

  it('contain shows the whole image and fills the letterbox from a blurred copy', async () => {
    const png = halves(400, 100, '#ff0000', '#0000ff');
    const img = await fitImage(png, 'contain', [50, 50], 40);
    // the image is the middle band (40 x 10), both halves visible
    expect(at(img, 5, 20)).toEqual([255, 0, 0]);
    expect(at(img, 35, 20)).toEqual([0, 0, 255]);
    // the letterbox is not flat black
    const top = at(img, 20, 2);
    expect(top[0]! + top[2]!).toBeGreaterThan(60);
  });

  it('dim is a black overlay; blur keeps the mean and smooths edges', async () => {
    const png = solidPng('#c86432');
    const plain = await buildBackdrop(
      { kind: 'file', bytes: png },
      { fit: 'cover', position: [50, 50], dim: 0, blur: 0 },
    );
    const dimmed = await buildBackdrop(
      { kind: 'file', bytes: png },
      { fit: 'cover', position: [50, 50], dim: 50, blur: 0 },
    );
    expect(at(plain, 100, 100)).toEqual([200, 100, 50]);
    expect(at(dimmed, 100, 100)).toEqual([100, 50, 25]);
    const edge = new Float32Array(20 * 3);
    for (let x = 10; x < 20; x++) edge[x * 3] = 255;
    blurFloat(edge, 20, 1, 3, 2);
    expect(edge[9 * 3]).toBeGreaterThan(60);
    expect(edge[9 * 3]).toBeLessThan(200);
    expect(edge[0]).toBeLessThan(5);
    expect(edge[19 * 3]).toBeGreaterThan(250);
  });

  it('has six procedural built-ins, deterministic, with no hard bands', () => {
    expect(Object.keys(BUILTINS)).toEqual([
      'dusk',
      'ocean',
      'ember',
      'forest',
      'aurora',
      'graphite',
    ]);
    const a = builtinImage('dusk', 64);
    const b = builtinImage('dusk', 64);
    expect(Buffer.from(a.rgb.buffer).equals(Buffer.from(b.rgb.buffer))).toBe(true);
    // neighbouring rows never jump by more than a few levels
    let worst = 0;
    for (let y = 1; y < 64; y++) {
      const d = Math.abs(at(a, 32, y)[0]! - at(a, 32, y - 1)[0]!);
      worst = Math.max(worst, d);
    }
    expect(worst).toBeLessThan(12);
  });
});

describe('plates over a background', () => {
  const spec = (path: string, dim = 35): BackdropSpec => ({
    source: { kind: 'file', path },
    fit: 'cover',
    position: [50, 50],
    dim,
    blur: 0,
  });
  const plate = (
    key: string,
    x: number,
    y: number,
    style: PlateRequest['style'],
    extra: Partial<PlateRequest> = {},
  ): PlateRequest => ({
    w: 160,
    h: 151,
    style,
    tone: 'neutral',
    state: 0,
    radius: 28,
    inset: 5,
    backdrop: { key, x, y },
    ...(style === 'glass' ? { glass: { blur: 18, tint: 'auto', opacity: 38, edge: true } } : {}),
    ...extra,
  });
  const words = (bytes: Uint8Array): Uint16Array => {
    const d = decodeBlob(bytes);
    const out = new Uint16Array(d.w * d.h);
    for (let i = 0; i < out.length; i++) {
      out[i] = (d.pixels[i * 2] ?? 0) | ((d.pixels[i * 2 + 1] ?? 0) << 8);
    }
    return out;
  };

  it('glass differs from the plain crop inside the body and matches it outside', async () => {
    const r = make();
    const file = join(mkdtempSync(join(tmpdir(), 'streamy-bg-')), 'photo.png');
    writeFileSync(file, halves(480, 480, '#e0a060', '#3060c0'));
    const { key } = await r.backdrop(spec(file));
    // straddle the colour edge so the blur has something to do
    const glass = words((await r.plate(plate(key, 160, 179, 'glass'))).bytes);
    const none = words((await r.plate(plate(key, 160, 179, 'none'))).bytes);
    const idx = (x: number, y: number): number => y * 160 + x;
    for (const [x, y] of [
      [0, 0],
      [2, 75],
      [159, 150],
      [80, 1],
      [5, 5],
    ] as const) {
      expect(glass[idx(x, y)]).toBe(none[idx(x, y)]);
    }
    let differ = 0;
    for (let y = 30; y < 120; y++) {
      for (let x = 30; x < 130; x++) if (glass[idx(x, y)] !== none[idx(x, y)]) differ++;
    }
    expect(differ).toBeGreaterThan(90 * 100 * 0.9);
    // inside, glass is darker than the brightest part of the photo under it (legibility)
    const [gr] = rgb565ToRgb(glass[idx(40, 75)] ?? 0);
    const [nr] = rgb565ToRgb(none[idx(40, 75)] ?? 0);
    expect(gr).toBeLessThan(nr);
  });

  it('identical cells share one asset; a dim change re-renders the plates', async () => {
    const r = make();
    const file = join(mkdtempSync(join(tmpdir(), 'streamy-bg-')), 'flat.png');
    writeFileSync(file, solidPng('#406080'));
    const { key } = await r.backdrop(spec(file));
    const a = await r.plate(plate(key, 0, 28, 'glass'));
    const b = await r.plate(plate(key, 160, 28, 'glass'));
    expect(idHex(a.id)).toBe(idHex(b.id));
    const { key: k2 } = await r.backdrop(spec(file, 50));
    expect(k2).not.toBe(key);
    const c = await r.plate(plate(k2, 0, 28, 'glass'));
    expect(idHex(c.id)).not.toBe(idHex(a.id));
  });

  it('a background key is content-addressed: same bytes, same key', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'streamy-bg-'));
    writeFileSync(join(dir, 'a.png'), solidPng('#123456'));
    writeFileSync(join(dir, 'b.png'), solidPng('#123456'));
    const r = make();
    const a = await r.backdrop(spec(join(dir, 'a.png')));
    const b = await r.backdrop(spec(join(dir, 'b.png')));
    expect(a.key).toBe(b.key);
    expect(a.fill).toBe(b.fill);
  });

  it('refuses a file that is not an image', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'streamy-bg-'));
    writeFileSync(join(dir, 'x.png'), 'not an image');
    await expect(make().backdrop(spec(join(dir, 'x.png')))).rejects.toThrow();
    await expect(make().backdrop(spec(join(dir, 'missing.png')))).rejects.toThrow();
  });

  it('a shadow ink is the blurred coverage of its items', async () => {
    const r = make();
    const blob = await r.ink({
      kind: 'shadow',
      blur: 1.2,
      w: 40,
      h: 28,
      fmt: 1,
      items: [
        {
          x: 3,
          y: 3,
          req: {
            kind: 'text',
            text: 'Hi',
            px: 18,
            weight: 600,
            family: 'inter',
            align: 'left',
            lines: 1,
            w: 34,
            h: 22,
            fmt: 1,
          },
        },
      ],
    });
    const d = decodeBlob(blob.bytes);
    expect(d.fmt).toBe(1);
    expect(Math.max(...d.pixels)).toBeGreaterThan(100);
    expect(d.pixels[0]).toBe(0);
  });
});
