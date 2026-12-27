import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from '@jest/globals';
import {
  BLOB_HEADER,
  decodeBlob,
  encodeBlob,
  mix565,
  rgb565,
  rgbaToRgb565A8,
  rgbaToRgb565Dithered,
} from '../src/index.js';

/** Independent port of lv_color_16_16_mix using BigInt uint32 arithmetic. */
function refMix(fg: number, bg: number, mixIn: number): number {
  if (mixIn === 255) return fg;
  if (mixIn === 0) return bg;
  if (fg === bg) return fg;
  const M = 0xffffffffn;
  const mix = BigInt((mixIn + 4) >> 3);
  const b = (BigInt(bg) | (BigInt(bg) << 16n)) & 0x07e0f81fn;
  const f = (BigInt(fg) | (BigInt(fg) << 16n)) & 0x07e0f81fn;
  const o = (((((f - b) & M) * mix) & M) >> 5n) + b;
  const o2 = o & 0x07e0f81fn;
  return Number(((o2 >> 16n) | o2) & 0xffffn);
}

describe('blob format', () => {
  it('writes the 16-byte header and id = SHA-256[0..8]', () => {
    const px = new Uint8Array(8 * 4).fill(7);
    const b = encodeBlob(1, 8, 4, px);
    expect(Array.from(b.bytes.subarray(0, 4))).toEqual([0x53, 0x59, 0x41, 0x31]);
    const dv = new DataView(b.bytes.buffer, b.bytes.byteOffset);
    expect(b.bytes[4]).toBe(1);
    expect(b.bytes[5]).toBe(1); // compressible: deflate
    expect(dv.getUint16(6, true)).toBe(8);
    expect(dv.getUint16(8, true)).toBe(4);
    expect(dv.getUint32(12, true)).toBe(32);
    const sha = createHash('sha256').update(b.bytes).digest().subarray(0, 8);
    expect(Buffer.from(b.id).equals(sha)).toBe(true);
    expect(decodeBlob(b.bytes).pixels).toEqual(px);
  });

  it('keeps raw when deflate is not smaller', () => {
    const px = new Uint8Array(64);
    let s = 12345;
    for (let i = 0; i < px.length; i++) {
      s = (s * 1103515245 + 12345) >>> 0;
      px[i] = s >>> 24;
    }
    const b = encodeBlob(1, 8, 8, px);
    expect(b.bytes[5]).toBe(0);
    expect(b.bytes.length).toBe(BLOB_HEADER + 64);
  });

  it('rejects a wrong pixel length and decodes RGB565A8 sizes', () => {
    expect(() => encodeBlob(2, 4, 4, new Uint8Array(31))).toThrow();
    const b = encodeBlob(3, 4, 2, new Uint8Array(24));
    expect(new DataView(b.bytes.buffer).getUint32(12, true)).toBe(24);
    expect(decodeBlob(b.bytes).fmt).toBe(3);
  });

  it('is deterministic', () => {
    const px = new Uint8Array(100).map((_, i) => i % 5);
    expect(Buffer.from(encodeBlob(1, 10, 10, px).id).toString('hex')).toBe(
      Buffer.from(encodeBlob(1, 10, 10, px).id).toString('hex'),
    );
  });
});

describe('RGB565', () => {
  it('converts colours as the spec says', () => {
    expect(rgb565(255, 255, 255)).toBe(0xffff);
    expect(rgb565(0xff, 0, 0)).toBe(0xf800);
  });

  it('dithers a flat colour between two neighbouring levels', () => {
    const w = 8;
    const rgba = new Uint8Array(w * w * 4);
    for (let i = 0; i < w * w; i++) rgba.set([100, 100, 100, 255], i * 4);
    const out = rgbaToRgb565Dithered(rgba, w, w);
    const reds = new Set<number>();
    for (let i = 0; i < w * w; i++)
      reds.add((((out[i * 2 + 1] ?? 0) << 8) | (out[i * 2] ?? 0)) >> 11);
    expect(reds.size).toBe(2); // 100 * 31 / 255 = 12.16 -> {12, 13}
    const mean =
      [...Array(w * w).keys()].reduce(
        (s, i) => s + ((((out[i * 2 + 1] ?? 0) << 8) | (out[i * 2] ?? 0)) >> 11),
        0,
      ) /
      (w * w);
    expect(mean).toBeGreaterThan(12.0);
    expect(mean).toBeLessThan(12.5);
  });

  it('does not dither exact levels and appends the alpha plane', () => {
    const rgba = new Uint8Array([255, 255, 255, 128, 0, 0, 0, 255]);
    const out = rgbaToRgb565A8(rgba, 2, 1);
    expect(Array.from(out)).toEqual([0xff, 0xff, 0, 0, 128, 255]);
  });
});

describe('mix565 (normative LVGL blend)', () => {
  it('matches an independent uint32 port on 20000 random tuples', () => {
    let s = 99;
    const rnd = (n: number): number => {
      s = (s * 1664525 + 1013904223) >>> 0;
      return s % n;
    };
    for (let i = 0; i < 20000; i++) {
      const fg = rnd(65536);
      const bg = rnd(65536);
      const m = rnd(256);
      expect(mix565(fg, bg, m)).toBe(refMix(fg, bg, m));
    }
  });
  it('has the right edge behaviour', () => {
    expect(mix565(0x1234, 0xabcd, 255)).toBe(0x1234);
    expect(mix565(0x1234, 0xabcd, 0)).toBe(0xabcd);
    expect(mix565(0xffff, 0x0000, 128)).toBe(refMix(0xffff, 0, 128));
  });
});

describe('fixtures/blend/mix565.json', () => {
  it('matches the independent port on every tuple', () => {
    const fx = JSON.parse(
      readFileSync(new URL('../../../fixtures/blend/mix565.json', import.meta.url), 'utf8'),
    ) as { tuples: [number, number, number, number][] };
    expect(fx.tuples.length).toBe(4096);
    for (const [fg, bg, m, out] of fx.tuples) {
      expect(refMix(fg, bg, m)).toBe(out);
      expect(mix565(fg, bg, m)).toBe(out);
    }
  });
});
