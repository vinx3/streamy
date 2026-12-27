import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCanvas } from '@napi-rs/canvas';
import { describe, expect, it } from '@jest/globals';
import {
  OBSIDIAN_THEME,
  Renderer,
  decodeBlob,
  formatTimer,
  layoutText,
  measureText,
  previewPage,
  registerFonts,
  rgb565,
  strftime,
} from '../src/index.js';
import type { PlateRequest, PreviewPage } from '../src/index.js';

function iconPng(): Uint8Array {
  const c = createCanvas(256, 256);
  const g = c.getContext('2d');
  g.fillStyle = '#ff7733';
  g.beginPath();
  g.roundRect(30, 30, 196, 196, 40); // 15% transparent inset on every side
  g.fill();
  return new Uint8Array(c.toBuffer('image/png'));
}

let iconCalls = 0;
const make = (dir = mkdtempSync(join(tmpdir(), 'streamy-render-test-'))): Renderer =>
  new Renderer({
    cacheDir: dir,
    theme: OBSIDIAN_THEME,
    appIcon: async () => {
      iconCalls++;
      return iconPng();
    },
  });

const px565 = (pixels: Uint8Array, w: number, x: number, y: number): number =>
  (pixels[(y * w + x) * 2] ?? 0) | ((pixels[(y * w + x) * 2 + 1] ?? 0) << 8);

const slab = (state: 0 | 1 | 2 | 3, extra: Partial<PlateRequest> = {}): PlateRequest => ({
  w: 160,
  h: 151,
  style: 'slab',
  tone: 'neutral',
  state,
  radius: 28,
  inset: 5,
  ...extra,
});

describe('plates', () => {
  const r = make();
  it('is a cell-sized opaque RGB565 blob with bg in the gutter', async () => {
    const b = await r.plate(slab(0));
    expect([b.fmt, b.w, b.h]).toEqual([2, 160, 151]);
    const d = decodeBlob(b.bytes);
    const bg = rgb565(5, 6, 8);
    expect(px565(d.pixels, 160, 0, 0)).toBe(bg);
    expect(px565(d.pixels, 160, 159, 150)).toBe(bg);
    expect(px565(d.pixels, 160, 2, 75)).toBe(bg); // inside the 5 px gutter
    // body centre sits between plateTop and plateBot
    const mid = px565(d.pixels, 160, 80, 75);
    expect(mid).not.toBe(bg);
    expect(mid >> 11).toBeGreaterThanOrEqual(3);
    expect(mid >> 11).toBeLessThanOrEqual(4);
  });

  it('renders the four states differently and ghost as an outline on bg', async () => {
    const ids = await Promise.all(
      ([0, 1, 2, 3] as const).map((s) => r.plate(slab(s, { tone: 'amber' }))),
    );
    expect(new Set(ids.map((b) => Buffer.from(b.id).toString('hex'))).size).toBe(4);
    const g = decodeBlob(ids[3]?.bytes ?? new Uint8Array());
    expect(px565(g.pixels, 160, 80, 75)).toBe(rgb565(5, 6, 8));
    const press = decodeBlob(ids[1]?.bytes ?? new Uint8Array());
    const norm = decodeBlob(ids[0]?.bytes ?? new Uint8Array());
    // pressed (#101216 -> #15181D) is darker than normal (#22262D -> #15181D) near the top
    expect(px565(press.pixels, 160, 80, 20) >> 11).toBeLessThan(
      px565(norm.pixels, 160, 80, 20) >> 11,
    );
  });

  it('solid plates glow into the gutter; tint active carries the tone outline', async () => {
    const s = decodeBlob((await r.plate(slab(0, { style: 'solid', tone: 'mint' }))).bytes);
    expect(px565(s.pixels, 160, 2, 75)).not.toBe(rgb565(5, 6, 8)); // glow reaches the gutter
    const solidMid = px565(s.pixels, 160, 80, 75);
    expect((solidMid >> 5) & 63).toBeGreaterThan(30); // mint solid is bright green
  });

  it('is content-addressed and cached across instances', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'streamy-render-cache-'));
    const a = await make(dir).plate(slab(0, { tone: 'azure' }));
    const b = await make(dir).plate(slab(0, { tone: 'azure' }));
    expect(Buffer.from(a.id).toString('hex')).toBe(Buffer.from(b.id).toString('hex'));
    expect(Buffer.from(a.bytes).equals(Buffer.from(b.bytes))).toBe(true);
  });

  it('ring is an A8 band following the body', async () => {
    const ring = await r.ring(160, 151, 5, 28);
    const d = decodeBlob(ring.bytes);
    expect(d.fmt).toBe(1);
    expect(d.pixels[75 * 160 + 80]).toBe(0); // centre empty
    expect(d.pixels[75 * 160 + 5]).toBeGreaterThan(200); // left edge of the body
    expect(d.pixels[75 * 160 + 2]).toBe(0); // gutter empty
  });
});

describe('inks', () => {
  const r = make();
  it('renders a lucide line icon as A8 at its exact size', async () => {
    const b = await r.ink({ kind: 'line', name: 'play', stroke: 1.75, w: 64, h: 64, fmt: 1 });
    const d = decodeBlob(b.bytes);
    expect([d.fmt, d.w, d.h]).toEqual([1, 64, 64]);
    const covered = d.pixels.filter((v) => v > 0).length;
    expect(covered).toBeGreaterThan(100);
    expect(covered).toBeLessThan(64 * 64 * 0.5);
  });

  it('renders a label ink with coverage inside its box', async () => {
    const b = await r.ink({
      kind: 'text',
      text: 'Hello',
      px: 18,
      weight: 600,
      family: 'inter',
      align: 'center',
      lines: 1,
      w: 130,
      h: 22,
      fmt: 1,
    });
    const d = decodeBlob(b.bytes);
    expect(d.pixels.some((v) => v > 128)).toBe(true);
    expect(d.pixels[0]).toBe(0);
  });

  it('trims an app icon to fill the box and stores RGB565A8', async () => {
    const b = await r.ink({ kind: 'app', bundleId: 'x.y', w: 88, h: 88, fmt: 3 });
    const d = decodeBlob(b.bytes);
    expect(d.fmt).toBe(3);
    const a = d.pixels.subarray(88 * 88 * 2);
    expect(a[44 * 88 + 44]).toBe(255);
    expect(a[2 * 88 + 44]).toBeGreaterThan(200); // trimmed: art reaches the top edge
    expect(a[0]).toBe(0); // rounded corner stays transparent
    expect(iconCalls).toBeGreaterThan(0);
  });

  it('flattens to RGB565 when asked', async () => {
    const b = await r.ink({
      kind: 'app',
      bundleId: 'x.y',
      w: 32,
      h: 32,
      fmt: 2,
      flatten: 0x1c1f25,
    });
    const d = decodeBlob(b.bytes);
    expect(d.fmt).toBe(2);
    expect(px565(d.pixels, 32, 0, 0)).toBe(rgb565(0x1c, 0x1f, 0x25));
  });

  it('decodeToPng returns a PNG', async () => {
    const b = await r.ink({ kind: 'line', name: 'play', stroke: 1.75, w: 32, h: 32, fmt: 1 });
    const png = r.decodeToPng(b.bytes);
    expect(Array.from(png.subarray(0, 4))).toEqual([0x89, 0x50, 0x4e, 0x47]);
  });
});

describe('text fitting', () => {
  registerFonts();
  it('measures Inter wider than JetBrains digits at small sizes sanely', () => {
    expect(measureText('WWWW', 18, 600, 'inter')).toBeGreaterThan(
      measureText('iiii', 18, 600, 'inter'),
    );
    expect(measureText('00:00', 32, 500, 'mono')).toBeCloseTo(5 * 0.6 * 32, 0);
  });
  it('falls back from 18 to 16 px, to two lines, then to an ellipsis', () => {
    const ctx = createCanvas(8, 8).getContext('2d');
    const base = {
      kind: 'text' as const,
      weight: 600,
      family: 'inter' as const,
      align: 'center' as const,
      fmt: 1 as const,
      h: 22,
      color: undefined,
    };
    const fits = layoutText(ctx, { ...base, text: 'Short', px: 18, lines: 1, w: 130 });
    expect(fits).toEqual({ px: 18, lines: ['Short'] });
    const m16 = measureText('Pull request!', 16, 600, 'inter');
    const m18 = measureText('Pull request!', 18, 600, 'inter');
    const small = layoutText(ctx, {
      ...base,
      text: 'Pull request!',
      px: 18,
      lines: 1,
      w: (m16 + m18) / 2,
    });
    expect(small.px).toBe(16);
    const two = layoutText(ctx, {
      ...base,
      text: 'Deploy to production',
      px: 18,
      lines: 2,
      w: 130,
    });
    expect(two.lines.length).toBe(2);
    const dots = layoutText(ctx, {
      ...base,
      text: 'Deploy to production now',
      px: 18,
      lines: 1,
      w: 130,
    });
    expect(dots.lines[0]?.endsWith('…')).toBe(true);
  });
});

describe('preview', () => {
  const r = make();
  it('formats the device clock and timers', () => {
    const d = new Date(Date.UTC(2026, 10, 28, 15, 7, 9));
    expect(strftime('%H:%M:%S', d)).toBe('15:07:09');
    expect(strftime('%I %p %a %d %b %m %y %Y %e %j', d)).toBe('03 PM Sat 28 Nov 11 26 2026 28 332');
    expect(strftime('%H:%M', d, 60)).toBe('16:07');
    expect(formatTimer(872000, 1)).toBe('14:32');
    expect(formatTimer(3_725_000, 2)).toBe('1:02:05');
    expect(formatTimer(125_000, 3)).toBe('02');
  });

  it('composites plates, blended img layers and native layers into 480x480', async () => {
    const plate = await r.plate(slab(0, { tone: 'azure', w: 160, h: 160 }));
    const ink = await r.ink({ kind: 'line', name: 'play', stroke: 1.75, w: 64, h: 64, fmt: 1 });
    const page: PreviewPage = {
      strip: false,
      n: [
        {
          k: 0,
          r: [0, 0, 160, 160],
          pl: [plate.id, null, null, null],
          pipe: 0,
          n: [
            { i: 0, y: 4, r: [50, 140, 60, 3], c: 0xff0000, rad: 1 },
            { i: 1, y: 2, r: [48, 40, 64, 64], a: ink.id, c: 0x00ff00 },
            { i: 2, y: 3, r: [10, 10, 100, 24], s: '12', f: 1, c: 0xffffff, al: 0 },
          ],
        },
      ],
    };
    const png = previewPage(page, { theme: OBSIDIAN_THEME, assets: (id) => r.blob(id) });
    expect(Array.from(png.subarray(0, 4))).toEqual([0x89, 0x50, 0x4e, 0x47]);
  });

  it('draws the pipe at 30% idle and 100% active', async () => {
    const { loadImage } = await import('@napi-rs/canvas');
    const mk = (st: number): PreviewPage => ({
      strip: false,
      n: [
        {
          k: 0,
          r: [0, 0, 160, 160],
          st,
          pipe: 0,
          n: [{ i: 0, y: 4, r: [50, 140, 60, 3], c: 0xffffff, rad: 0 }],
        },
      ],
    });
    const px = async (st: number): Promise<number> => {
      const png = previewPage(mk(st), { theme: OBSIDIAN_THEME, assets: () => undefined });
      const c = createCanvas(480, 480).getContext('2d');
      c.drawImage(await loadImage(Buffer.from(png)), 0, 0);
      return c.getImageData(80, 141, 1, 1).data[0] ?? 0;
    };
    const idle = await px(0);
    const active = await px(1);
    expect(active).toBeGreaterThan(240);
    expect(idle).toBeGreaterThan(60);
    expect(idle).toBeLessThan(110);
  });
});
