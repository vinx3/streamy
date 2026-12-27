// Test assets in the spec 2.4 blob format, plus the RGB565 helpers used to predict fbCrc values.
import { createHash } from 'node:crypto';
import { deflateRawSync } from 'node:zlib';

export const FMT_A8 = 1;
export const FMT_RGB565 = 2;

export interface Blob {
  readonly bytes: Uint8Array;
  readonly id: Uint8Array;
  readonly fmt: number;
  readonly w: number;
  readonly h: number;
  /** Decoded pixels (RGB565 little-endian words, or A8 coverage bytes). */
  readonly pixels: Uint8Array;
}

export function rgb565(rgb: number): number {
  const r = (rgb >> 16) & 0xff;
  const g = (rgb >> 8) & 0xff;
  const b = rgb & 0xff;
  return ((r >> 3) << 11) | ((g >> 2) << 5) | (b >> 3);
}

export function makeBlob(fmt: number, w: number, h: number, pixels: Uint8Array): Blob {
  const deflated = deflateRawSync(pixels, { level: 9, memLevel: 9 });
  const useDeflate = deflated.length < pixels.length;
  const payload = useDeflate ? new Uint8Array(deflated) : pixels;
  const bytes = new Uint8Array(16 + payload.length);
  const v = new DataView(bytes.buffer);
  bytes.set([0x53, 0x59, 0x41, 0x31], 0);
  bytes[4] = fmt;
  bytes[5] = useDeflate ? 1 : 0;
  v.setUint16(6, w, true);
  v.setUint16(8, h, true);
  v.setUint16(10, 0, true);
  v.setUint32(12, pixels.length, true);
  bytes.set(payload, 16);
  const id = new Uint8Array(createHash('sha256').update(bytes).digest().subarray(0, 8));
  return { bytes, id, fmt, w, h, pixels };
}

/** A cell-sized opaque plate: page background in the gutter, a vertical gradient body. */
export function plateBlob(w: number, h: number, ins: number, rad: number): Blob {
  const px = new Uint8Array(w * h * 2);
  const top = [0x22, 0x26, 0x2d];
  const bot = [0x15, 0x18, 0x1d];
  const bg = rgb565(0x050608);
  const inside = (x: number, y: number): boolean => {
    const x0 = ins;
    const y0 = ins;
    const x1 = w - ins - 1;
    const y1 = h - ins - 1;
    if (x < x0 || x > x1 || y < y0 || y > y1) return false;
    const cx = x < x0 + rad ? x0 + rad : x > x1 - rad ? x1 - rad : x;
    const cy = y < y0 + rad ? y0 + rad : y > y1 - rad ? y1 - rad : y;
    return (x - cx) ** 2 + (y - cy) ** 2 <= rad * rad;
  };
  for (let y = 0; y < h; y += 1) {
    const t = y / (h - 1);
    const c = top.map((a, i) => Math.round(a + ((bot[i] as number) - a) * t)) as number[];
    // 4x4 ordered dither, as the host renderer does (spec 2.4)
    for (let x = 0; x < w; x += 1) {
      const bayer = [0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5][(y % 4) * 4 + (x % 4)];
      const d = ((bayer as number) - 7.5) / 2;
      const r = Math.max(0, Math.min(255, Math.round((c[0] as number) + d)));
      const g = Math.max(0, Math.min(255, Math.round((c[1] as number) + d / 2)));
      const b = Math.max(0, Math.min(255, Math.round((c[2] as number) + d)));
      const v = inside(x, y) ? rgb565((r << 16) | (g << 8) | b) : bg;
      px[(y * w + x) * 2] = v & 0xff;
      px[(y * w + x) * 2 + 1] = v >> 8;
    }
  }
  return makeBlob(FMT_RGB565, w, h, px);
}

/** An opaque RGB565 "photo": colour quadrants plus a diagonal, raw-incompressible-ish. */
export function photoBlob(w: number, h: number): Blob {
  const px = new Uint8Array(w * h * 2);
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      const q = (x < w / 2 ? 0 : 1) + (y < h / 2 ? 0 : 2);
      const base = [0xfc5855, 0x5edb81, 0x83c1ff, 0xf4bf3f][q] as number;
      const v = x === y || x === w - 1 - y ? 0xffff : rgb565(base) ^ ((x * 7 + y * 13) & 0x1f);
      px[(y * w + x) * 2] = v & 0xff;
      px[(y * w + x) * 2 + 1] = v >> 8;
    }
  }
  return makeBlob(FMT_RGB565, w, h, px);
}

/** An A8 line-icon stand-in: an anti-aliased filled circle with a hole. */
export function iconBlob(size: number): Blob {
  const px = new Uint8Array(size * size);
  const c = (size - 1) / 2;
  const ro = size / 2 - 1;
  const ri = size / 5;
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const d = Math.hypot(x - c, y - c);
      const outer = Math.max(0, Math.min(1, ro - d + 0.5));
      const inner = Math.max(0, Math.min(1, d - ri + 0.5));
      px[y * size + x] = Math.round(255 * outer * inner);
    }
  }
  return makeBlob(FMT_A8, size, size, px);
}

/** fbCrc input: the RGB565 little-endian bytes of a sub-rect of a blob's pixels. */
export function subRect565(b: Blob, x: number, y: number, w: number, h: number): Uint8Array {
  const out = new Uint8Array(w * h * 2);
  for (let j = 0; j < h; j += 1) {
    const src = ((y + j) * b.w + x) * 2;
    out.set(b.pixels.subarray(src, src + w * 2), j * w * 2);
  }
  return out;
}

export function solid565(rgb: number, w: number, h: number): Uint8Array {
  const v = rgb565(rgb);
  const out = new Uint8Array(w * h * 2);
  for (let i = 0; i < w * h; i += 1) {
    out[i * 2] = v & 0xff;
    out[i * 2 + 1] = v >> 8;
  }
  return out;
}

export const hex = (b: Uint8Array): string => Buffer.from(b).toString('hex');
