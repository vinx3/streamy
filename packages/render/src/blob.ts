// Asset blob format (spec 2.4): 16-byte header, raw or raw-deflate payload, id = SHA-256[0..8].
import { createHash } from 'node:crypto';
import { deflateRawSync, inflateRawSync } from 'node:zlib';

export interface AssetBlob {
  readonly id: Uint8Array;
  readonly bytes: Uint8Array;
  readonly w: number;
  readonly h: number;
  readonly fmt: 1 | 2 | 3;
}

export const BLOB_MAGIC = [0x53, 0x59, 0x41, 0x31] as const;
export const BLOB_HEADER = 16;

export const rawLength = (fmt: 1 | 2 | 3, w: number, h: number): number =>
  w * h * (fmt === 1 ? 1 : fmt === 2 ? 2 : 3);

export function assetIdOf(blob: Uint8Array): Uint8Array {
  return new Uint8Array(createHash('sha256').update(blob).digest().subarray(0, 8));
}
export const idHex = (id: Uint8Array): string => Buffer.from(id).toString('hex');

/**
 * Wrap pixels into a blob. `pixels`: A8 plane, RGB565 little-endian words, or the RGB565 plane
 * followed by the A8 plane. Deflates at level 9 and keeps the raw form when it is not smaller.
 */
export function encodeBlob(
  fmt: 1 | 2 | 3,
  w: number,
  h: number,
  pixels: Uint8Array,
  flags = 0,
): AssetBlob {
  const rawLen = rawLength(fmt, w, h);
  if (pixels.length !== rawLen) {
    throw new Error(`encodeBlob: ${pixels.length} pixel bytes, expected ${rawLen}`);
  }
  const deflated = deflateRawSync(pixels, { level: 9, memLevel: 9 });
  const useDeflate = deflated.length < pixels.length;
  const payload = useDeflate ? deflated : pixels;
  const bytes = new Uint8Array(BLOB_HEADER + payload.length);
  const dv = new DataView(bytes.buffer);
  bytes.set(BLOB_MAGIC, 0);
  bytes[4] = fmt;
  bytes[5] = useDeflate ? 1 : 0;
  dv.setUint16(6, w, true);
  dv.setUint16(8, h, true);
  dv.setUint16(10, flags, true);
  dv.setUint32(12, rawLen, true);
  bytes.set(payload, BLOB_HEADER);
  return { id: assetIdOf(bytes), bytes, w, h, fmt };
}

export interface DecodedBlob {
  readonly fmt: 1 | 2 | 3;
  readonly w: number;
  readonly h: number;
  readonly flags: number;
  readonly pixels: Uint8Array;
}

export function decodeBlob(blob: Uint8Array): DecodedBlob {
  if (blob.length < BLOB_HEADER || BLOB_MAGIC.some((b, i) => blob[i] !== b)) {
    throw new Error('decodeBlob: bad magic');
  }
  const dv = new DataView(blob.buffer, blob.byteOffset, blob.byteLength);
  const fmt = blob[4] as 1 | 2 | 3;
  const enc = blob[5];
  const w = dv.getUint16(6, true);
  const h = dv.getUint16(8, true);
  const flags = dv.getUint16(10, true);
  const rawLen = dv.getUint32(12, true);
  const payload = blob.subarray(BLOB_HEADER);
  const pixels = enc === 1 ? new Uint8Array(inflateRawSync(payload)) : new Uint8Array(payload);
  if (pixels.length !== rawLen || rawLen !== rawLength(fmt, w, h)) {
    throw new Error('decodeBlob: length mismatch');
  }
  return { fmt, w, h, flags, pixels };
}

// ---------- RGB565 conversion ----------

const BAYER4: readonly number[] = [0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5];

/** RGB888 channel to `bits` bits with a 4x4 ordered-dither threshold `t` in (0, 1). */
function quant(v: number, bits: number, t: number): number {
  const max = (1 << bits) - 1;
  return Math.min(max, Math.floor((v * max) / 255 + t));
}

/**
 * 4x4 ordered (Bayer) dither to little-endian RGB565 words. Alpha is ignored. `ox`, `oy` place
 * the pattern in screen space, so plates that tile a background keep one continuous pattern.
 */
export function rgbaToRgb565Dithered(
  rgba: Uint8Array,
  w: number,
  h: number,
  ox = 0,
  oy = 0,
): Uint8Array {
  const out = new Uint8Array(w * h * 2);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const t = ((BAYER4[((y + oy) & 3) * 4 + ((x + ox) & 3)] ?? 0) + 0.5) / 16;
      const i = (y * w + x) * 4;
      const r = quant(rgba[i] ?? 0, 5, t);
      const g = quant(rgba[i + 1] ?? 0, 6, t);
      const b = quant(rgba[i + 2] ?? 0, 5, t);
      const word = (r << 11) | (g << 5) | b;
      const o = (y * w + x) * 2;
      out[o] = word & 255;
      out[o + 1] = word >> 8;
    }
  }
  return out;
}

/** RGB565 plane (dithered) followed by the straight A8 plane. */
export function rgbaToRgb565A8(rgba: Uint8Array, w: number, h: number): Uint8Array {
  const plane = rgbaToRgb565Dithered(rgba, w, h);
  const out = new Uint8Array(w * h * 3);
  out.set(plane, 0);
  for (let i = 0; i < w * h; i++) out[w * h * 2 + i] = rgba[i * 4 + 3] ?? 0;
  return out;
}

export function rgbaToA8(rgba: Uint8Array, w: number, h: number): Uint8Array {
  const out = new Uint8Array(w * h);
  for (let i = 0; i < w * h; i++) out[i] = rgba[i * 4 + 3] ?? 0;
  return out;
}

export const rgb565 = (r: number, g: number, b: number): number =>
  ((r >> 3) << 11) | ((g >> 2) << 5) | (b >> 3);

export function rgb565ToRgb(word: number): [number, number, number] {
  const r = (word >> 11) & 31;
  const g = (word >> 5) & 63;
  const b = word & 31;
  return [(r << 3) | (r >> 2), (g << 2) | (g >> 4), (b << 3) | (b >> 2)];
}

/** LVGL 9.6.0 `lv_color_16_16_mix(fg, bg, mix)`; normative for img layers (spec 2.2). */
export function mix565(fg: number, bg: number, mixIn: number): number {
  if (mixIn === 255) return fg;
  if (mixIn === 0) return bg;
  if (fg === bg) return fg;
  const mix = (mixIn + 4) >> 3;
  const b = (bg | (bg << 16)) & 0x07e0f81f;
  const f = (fg | (fg << 16)) & 0x07e0f81f;
  const o = ((((((f - b) * mix) >>> 0) >>> 5) + b) & 0x07e0f81f) >>> 0;
  return ((o >>> 16) | o) & 0xffff;
}
