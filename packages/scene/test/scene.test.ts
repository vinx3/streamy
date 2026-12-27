import { describe, expect, it } from '@jest/globals';
import { BASELINE_CAPS, V1_CAPS, decodeMessage, encodeMessage } from '@streamy/protocol';
import type { Layer, Page } from '@streamy/protocol';
import type { TileElement } from '@streamy/types';
import { TONES } from '../../render/src/tones.js';
import {
  DEFAULT_THEME,
  bindAssets,
  compilePage,
  diffPage,
  gridGeometry,
  hexOf,
  lowerToCaps,
  pageAssetIds,
  pageUpdateMessage,
} from '../src/index.js';
import type { KeyModel, PageModel } from '../src/index.js';

const el = (
  type: string,
  props: Record<string, string | number | boolean | number[]> = {},
  children: TileElement[] = [],
): TileElement => ({ type, props, children });
const stack = (icon: string, label: string, props = {}): TileElement =>
  el('Tile', props, [el('Icon', { src: icon }), el('Label', { children: label })]);
const key = (
  id: string,
  c: number,
  r: number,
  tile: TileElement,
  extra: Partial<KeyModel> = {},
): KeyModel => ({ id, at: [c, r], span: [1, 1], face: {}, tile, ...extra });
const page = (keys: KeyModel[], over: Partial<PageModel> = {}): PageModel => ({
  id: 7,
  cols: 3,
  rows: 3,
  strip: true,
  keys,
  ...over,
});

const compile = (p: PageModel, caps = V1_CAPS) =>
  compilePage({ page: p, theme: DEFAULT_THEME, caps, grid: gridGeometry(p.cols, p.rows, p.strip) });

describe('gridGeometry (spec 6.1)', () => {
  it('tiles the area with the table sizes', () => {
    const g = gridGeometry(3, 3, true);
    expect(g.cell(0, 0, 1, 1)).toEqual([0, 28, 160, 151]);
    expect(g.cell(0, 1, 1, 1)).toEqual([0, 179, 160, 151]);
    expect(g.cell(0, 2, 1, 1)).toEqual([0, 330, 160, 150]);
    expect([g.ins, g.radius]).toEqual([5, 28]);
    expect(g.cell(0, 0, 3, 3)).toEqual([0, 28, 480, 452]);
  });
  it('handles 2x2, 4x4, 5x5 and no strip', () => {
    expect(gridGeometry(2, 2, true).cell(0, 0, 1, 1)).toEqual([0, 28, 240, 226]);
    const g4 = gridGeometry(4, 4, true);
    expect(g4.cell(1, 1, 1, 1)).toEqual([120, 141, 120, 113]);
    expect([g4.ins, g4.radius]).toEqual([4, 22]);
    const g5 = gridGeometry(5, 5, true);
    expect(g5.cell(0, 0, 1, 1)).toEqual([0, 28, 96, 91]);
    expect(g5.cell(0, 4, 1, 1)[3]).toBe(90);
    expect([g5.ins, g5.radius]).toEqual([3, 18]);
    expect(gridGeometry(3, 3, false).cell(0, 0, 1, 1)).toEqual([0, 0, 160, 160]);
  });
  it('covers the whole area for every grid size', () => {
    for (let c = 2; c <= 5; c++) {
      for (let r = 2; r <= 5; r++) {
        const g = gridGeometry(c, r, true);
        let area = 0;
        for (let i = 0; i < c; i++)
          for (let j = 0; j < r; j++) {
            const [, , w, h] = g.cell(i, j, 1, 1);
            area += w * h;
          }
        expect(area).toBe(480 * 452);
      }
    }
  });
  it('rejects out-of-range sizes', () => {
    expect(() => gridGeometry(1, 3, true)).toThrow();
  });
});

describe('theme tokens', () => {
  it('tone inks equal the render table', () => {
    for (const [name, t] of Object.entries(TONES)) expect(DEFAULT_THEME.tones[name]).toBe(t.ink);
  });
});

describe('compilePage', () => {
  const p = page([key('a', 0, 0, stack('lucide:play', 'Run', { tone: 'mint' }), { active: true })]);

  it('builds the key record of 6.2 for a 3x3 stack tile', () => {
    const out = compile(p);
    const k = out.page.n[0];
    expect(k?.r).toEqual([0, 28, 160, 151]);
    expect(k?.st).toBe(1);
    expect(k?.pipe).toBe(0);
    expect(k?.ins).toBeUndefined(); // default 5
    const [pipe, icon, label] = k?.n ?? [];
    // pipe: 3 high, 40% of the 150 px body, centred, 6 px above the body bottom, radius 1
    expect(pipe).toMatchObject({ i: 0, y: 4, rad: 1, r: [50, 5 + 141 - 6 - 3, 60, 3] });
    expect(pipe?.c).toBe(0x5ed8a9);
    // icon 64 px centred at 42% of the body height
    expect(icon?.y).toBe(2);
    expect(icon?.r[2]).toBe(64);
    expect(icon?.r[0]).toBe(5 + 75 - 32);
    expect((icon?.r[1] ?? 0) + 32).toBe(Math.round(5 + 141 * 0.42));
    expect(icon?.c).toBe(0x5ed8a9);
    // label: 130 wide (10 px padding), box ends 14 px above the body bottom
    expect(label?.r[0]).toBe(15);
    expect(label?.r[2]).toBe(130);
    expect((label?.r[1] ?? 0) + (label?.r[3] ?? 0)).toBe(5 + 141 - 14);
    expect(label?.c).toBe(0xeef0f3);
  });

  it('requests four plates and the inks, with ids that bind to the page', () => {
    const out = compile(p);
    expect(out.plates.map((r) => r.state).sort()).toEqual([0, 1, 2, 3]);
    const k = out.page.n[0];
    expect(k?.pl?.length).toBe(4);
    expect(k?.pl?.every((id) => id && id.length === 8)).toBe(true);
    expect(out.inks.map((i) => i.kind).sort()).toEqual(['line', 'text']);
    const ids = pageAssetIds(out.page).map(hexOf);
    expect(new Set(ids).size).toBe(ids.length);
    for (const r of out.refs) expect(ids).toContain(hexOf(r.id));
  });

  it('shares tone-independent slab plates between tones', () => {
    const two = page([
      key('a', 0, 0, stack('lucide:play', 'A', { tone: 'mint' })),
      key('b', 1, 0, stack('lucide:play', 'B', { tone: 'rose' })),
    ]);
    const out = compile(two);
    const slabStates = out.plates.filter((r) => r.style === 'slab');
    // states 0, 1, 3 shared (neutral), state 2 per tone: 3 + 2 requests
    expect(slabStates.length).toBe(5);
  });

  it('is deterministic and rev follows content', () => {
    const a = compile(p).page;
    const b = compile(p).page;
    expect(a.rev).toBe(b.rev);
    const c = compile(
      page([key('a', 0, 0, stack('lucide:play', 'Go', { tone: 'mint' }), { active: true })]),
    ).page;
    expect(c.rev).not.toBe(a.rev);
    expect(a.n[0]?.h).toBeDefined();
  });

  it('applies grid-class sizes: 4x4 uses 48 px icons and ins 4', () => {
    const p4 = page([key('a', 0, 0, stack('lucide:play', 'Run'))], { cols: 4, rows: 4 });
    const k = compile(p4).page.n[0];
    expect(k?.ins).toBe(4);
    expect(k?.rad).toBe(22);
    expect(k?.n?.[1]?.r[2]).toBe(48);
  });

  it('maps tile flags to state bits, gestures, offline mode and actions', () => {
    const out = compile(
      page([
        key('a', 0, 0, stack('lucide:play', 'X'), {
          disabled: true,
          busy: true,
          g: 3,
          fire: 1,
          off: 1,
          act: [1, 9],
        }),
      ]),
    );
    const k = out.page.n[0];
    expect([k?.st, k?.g, k?.fire, k?.off, k?.act]).toEqual([6, 3, 1, 1, [1, 9]]);
  });

  it('page-level fields: hidden strip, title, tone', () => {
    const d = compile(
      page([key('a', 0, 0, stack('lucide:play', 'X'))], {
        strip: false,
        title: 'Dev',
        tone: 'amber',
      }),
    ).page;
    expect(d.strip).toBe(false);
    expect(d.title).toBe('Dev');
    expect(d.tone).toBe(0xf3ae58);
  });

  it('uses ink-on-solid for ink and tone on solid plates', () => {
    const out = compile(
      page([key('a', 0, 0, stack('lucide:play', 'X', { plate: 'solid', tone: 'amber' }))]),
    );
    const [pipe, icon, label] = out.page.n[0]?.n ?? [];
    expect([pipe?.c, icon?.c, label?.c]).toEqual([0x0a0c10, 0x0a0c10, 0x0a0c10]);
  });

  it('drops plate states in the spec order when over budget', () => {
    const keys = Array.from({ length: 9 }, (_, i) =>
      key(
        `k${i}`,
        i % 3,
        Math.floor(i / 3),
        stack('lucide:play', 'X', { tone: Object.keys(TONES)[i] ?? 'amber', plate: 'tint' }),
      ),
    );
    const full = compilePage({
      page: page(keys),
      theme: DEFAULT_THEME,
      caps: V1_CAPS,
      grid: gridGeometry(3, 3, true),
      plateBudget: 10_000_000,
    });
    const tight = compilePage({
      page: page(keys),
      theme: DEFAULT_THEME,
      caps: V1_CAPS,
      grid: gridGeometry(3, 3, true),
    });
    const states = (o: typeof full): number[] => [...new Set(o.plates.map((r) => r.state))].sort();
    expect(states(full)).toEqual([0, 1, 2, 3]);
    // 4 tones max: tint plates per tone x 4 states x ~48 KB = 773 KB or less: within budget, 4 tones
    const tones = new Set(tight.plates.filter((r) => r.style === 'tint').map((r) => r.tone));
    expect(tones.size).toBeLessThanOrEqual(4);
    const bytes = tight.plates.reduce((s, r) => s + r.w * r.h * 2, 0);
    expect(bytes).toBeLessThanOrEqual(786_432);
    const smallBudget = compilePage({
      page: page(keys),
      theme: DEFAULT_THEME,
      caps: V1_CAPS,
      grid: gridGeometry(3, 3, true),
      plateBudget: 200_000,
    });
    expect(states(smallBudget).includes(1)).toBe(false);
    expect(states(smallBudget).includes(0)).toBe(true);
    expect(smallBudget.page.n[0]?.pl?.[1]).toBeNull();
  });

  it('bindAssets swaps placeholders for real ids and re-revs', () => {
    const out = compile(p);
    const real = new Map<string, Uint8Array>();
    out.refs.forEach((r, i) => real.set(hexOf(r.id), new Uint8Array(8).fill(i + 1)));
    const bound = bindAssets(out.page, real);
    expect(bound.rev).not.toBe(out.page.rev);
    const ids = pageAssetIds(bound);
    expect(ids.every((id) => id[0] !== 0xff || id.every((b) => b === id[0]))).toBe(true);
    expect(ids.length).toBe(out.refs.length);
  });

  it('uses `resolve` for real ids when supplied', () => {
    const out = compilePage({
      page: p,
      theme: DEFAULT_THEME,
      caps: V1_CAPS,
      grid: gridGeometry(3, 3, true),
      resolve: () => new Uint8Array(8).fill(9),
    });
    expect(pageAssetIds(out.page).length).toBe(1);
  });

  it('page.put of the compiled page round-trips through the protocol codec', () => {
    const d = compile(p).page;
    const bytes = encodeMessage({ t: 'page.put', id: 1, body: d });
    expect(bytes.length).toBeLessThan(12_288);
    const back = decodeMessage(bytes);
    expect(back.t).toBe('page.put');
    if (back.t === 'page.put') expect(back.body.n[0]?.n?.length).toBe(3);
  });
});

describe('layouts', () => {
  const lay = (layout: string, kids: TileElement[]) =>
    compile(page([key('a', 0, 0, el('Tile', { layout, tone: 'azure' }, kids))])).page.n[0]?.n ?? [];

  it('hero: caption top-left, num56 value centred at 46%', () => {
    const l = lay('hero', [
      el('Label', { children: 'CPU' }),
      el('Value', { children: '37%', size: 'xl' }),
    ]);
    const cap = l.find((x) => x.y === 2);
    const val = l.find((x) => x.y === 3);
    expect(cap?.r.slice(0, 2)).toEqual([17, 15]);
    expect(val).toMatchObject({ f: 3, s: '37%', al: 1 });
    expect((val?.r[1] ?? 0) + 34).toBe(Math.round(5 + 141 * 0.46));
  });

  it.each(['stack', 'hero', 'value'])(
    '%s: app icon and its label never overlap, label sits below the icon',
    (layout) => {
      const l = lay(layout, [
        el('Icon', { src: 'app:com.microsoft.VSCode' }),
        el('Label', { children: 'Visual Studio Code' }),
      ]);
      const statics = l.filter((x) => x.y === 2);
      const icon = statics.find((x) => x.r[2] === 88);
      const text = statics.find((x) => x !== icon);
      expect(icon).toBeDefined();
      expect(text).toBeDefined();
      const [ix, iy, iw, ih] = icon?.r ?? [0, 0, 0, 0];
      const [tx, ty, tw, th] = text?.r ?? [0, 0, 0, 0];
      const apart = ix + iw <= tx || tx + tw <= ix || iy + ih <= ty || ty + th <= iy;
      expect(apart).toBe(true);
      expect(ty).toBeGreaterThanOrEqual(iy + ih);
    },
  );

  it('value: num32 value left aligned with a native sparkline along the bottom', () => {
    const l = lay('value', [
      el('Label', { children: 'CPU' }),
      el('Value', { children: '37%', size: 'lg' }),
      el('Spark', { values: [1, 2, 3, 2, 5], fill: true }),
    ]);
    const val = l.find((x) => x.y === 3);
    const spark = l.find((x) => x.y === 7);
    expect(val).toMatchObject({ f: 2, al: 0 });
    expect(spark?.r[3]).toBe(28);
    expect(spark?.d?.length).toBe(5);
    expect(spark?.fo).toBeGreaterThan(0);
  });

  describe('media (now playing)', () => {
    const kidsOf = (art: boolean, badge: boolean): TileElement[] => [
      art
        ? el('Image', { src: '/tmp/cover.img', fit: 'cover' })
        : el('Icon', { src: 'lucide:music', role: 'art' }),
      el('Label', { text: 'A fairly long song title that wraps', lines: 2 }),
      el('Text', { text: 'Some Artist', size: 18, color: 'dim' }),
      badge ? el('Icon', { src: 'lucide:pause', role: 'badge', size: 28 }) : el('Fragment'),
      el('Value', { text: '1:23', size: 'sm' }),
      el('Value', { text: '3:45', size: 'sm' }),
      el('Bar', { value: 0.4 }),
    ];
    const media = (kids: TileElement[], span: [number, number] = [3, 1]) =>
      lowerToCaps(el('Tile', { layout: 'media', tone: 'mint' }, kids), V1_CAPS, {
        span,
        grid: gridGeometry(3, 3, true),
      });

    it('art is a flush rounded square at the left, text never under it', () => {
      const lk = media(kidsOf(true, true));
      const layers = lk.key.n ?? [];
      const art = lk.inks.find((i) => i.req.kind === 'file');
      expect(art?.req).toMatchObject({ kind: 'file', fit: 'cover', radius: 12, w: 117, h: 117 });
      const statics = layers.filter((l) => l.y === 2);
      const artLayer = statics.find((l) => l.r[2] === 117 && l.r[3] === 117);
      expect(artLayer?.r.slice(0, 2)).toEqual([17, 17]);
      const text = statics.filter((l) => l !== artLayer && l.r[2] !== 28);
      for (const t of text) expect(t.r[0]).toBeGreaterThanOrEqual(17 + 117 + 14);
      // bottom row sits on the art's bottom edge, the bar between the two times
      const bar = layers.find((l) => l.y === 6);
      expect(bar?.r[3]).toBe(6);
      expect((bar?.r[1] ?? 0) + 6).toBeLessThanOrEqual(17 + 117);
      const vals = layers.filter((l) => l.y === 3);
      expect(vals.map((v) => v.s)).toEqual(['1:23', '3:45']);
      expect(vals[0]?.al).toBe(0);
      expect(vals[1]?.al).toBe(2);
      expect(bar?.r[0] ?? 0).toBeGreaterThan((vals[0]?.r[0] ?? 0) + (vals[0]?.r[2] ?? 0) - 1);
      expect((bar?.r[0] ?? 0) + (bar?.r[2] ?? 0)).toBeLessThanOrEqual(vals[1]?.r[0] ?? 0);
      // nothing touches the key's right edge
      for (const l of layers) expect(l.r[0] + l.r[2]).toBeLessThanOrEqual(480 - 17);
    });

    it('the badge sits in the top-right corner and the text stops before it', () => {
      const layers = media(kidsOf(true, true)).key.n ?? [];
      const badge = layers.find((l) => l.y === 2 && l.r[2] === 28);
      expect(badge?.r[0]).toBeGreaterThan(400);
      expect(badge?.r[1]).toBeLessThan(40);
      const title = layers.filter((l) => l.y === 2 && l.r[2] !== 28 && l.r[2] !== 117)[0];
      expect((title?.r[0] ?? 0) + (title?.r[2] ?? 0)).toBeLessThanOrEqual(badge?.r[0] ?? 0);
    });

    it('without art the icon with role art takes the square', () => {
      const lk = media(kidsOf(false, false));
      expect(lk.inks.some((i) => i.req.kind === 'file')).toBe(false);
      const icon = (lk.key.n ?? []).find((l) => l.y === 2 && l.r[2] === 56);
      expect(icon).toBeDefined();
      expect(icon?.r[0] ?? 0).toBeGreaterThan(17);
      expect(icon?.r[0] ?? 0).toBeLessThan(17 + 117);
    });

    it('a 2-column key drops the times and the bar takes the text width', () => {
      const layers = media(kidsOf(true, false), [2, 1]).key.n ?? [];
      expect(layers.filter((l) => l.y === 3)).toHaveLength(0);
      const bar = layers.find((l) => l.y === 6);
      expect(bar?.r[2]).toBeGreaterThan(60);
    });
  });

  describe('bleed with a corner badge', () => {
    it('puts the glyph bottom-right and keeps the art on the plate', () => {
      const lk = lowerToCaps(
        el('Tile', { layout: 'bleed', plate: 'bleed' }, [
          el('Image', { src: '/tmp/cover.img' }),
          el('Icon', { src: 'lucide:pause', role: 'badge', size: 28 }),
        ]),
        V1_CAPS,
      );
      expect(lk.plan.artPath).toBe('/tmp/cover.img');
      const g = (lk.key.n ?? []).find((l) => l.y === 2);
      expect(g?.r[0]).toBeGreaterThan(100);
      expect(g?.r[1]).toBeGreaterThan(90);
    });
  });

  describe('Image with a radius', () => {
    it('passes the radius to the ink request', () => {
      const lk = lowerToCaps(
        el('Tile', {}, [el('Image', { src: '/tmp/a.png', x: 5, y: 5, w: 60, h: 60, radius: 9 })]),
        V1_CAPS,
      );
      expect(lk.inks[0]?.req).toMatchObject({ kind: 'file', radius: 9, w: 60, h: 60 });
    });
  });

  describe('row (wide keys)', () => {
    const rowKids = (): TileElement[] => [
      el('Value', { text: '14:30', size: 'lg' }),
      el('Label', { text: 'Weekly planning', lines: 2 }),
      el('Text', { text: 'in 12 min \u00b7 14:30 - 15:00', color: 'dim', size: 16 }),
      el('Icon', { src: 'lucide:video', size: 40 }),
    ];
    const wide = (kids: TileElement[]): readonly Layer[] =>
      compile(
        page([
          key('a', 0, 0, el('Tile', { layout: 'row', tone: 'azure' }, kids), { span: [3, 1] }),
        ]),
      ).page.n[0]?.n ?? [];

    it('lays out time | title + secondary line | icon without overlap, inside the key', () => {
      const l = wide(rowKids());
      const time = l.find((x) => x.y === 3);
      const statics = l.filter((x) => x.y === 2);
      expect(time).toMatchObject({ f: 2, s: '14:30', al: 0 });
      expect(time?.r[0]).toBe(19);
      expect(statics).toHaveLength(3);
      const icon = statics.find((x) => x.r[2] === 40);
      const [title, sub] = statics.filter((x) => x !== icon).sort((a, b) => a.r[1] - b.r[1]);
      // title above the secondary line, same column, both right of the time and left of the icon
      expect(title?.r[0]).toBe(sub?.r[0]);
      expect((title?.r[1] ?? 0) + (title?.r[3] ?? 0)).toBeLessThanOrEqual(sub?.r[1] ?? 0);
      expect(title?.r[0] ?? 0).toBeGreaterThanOrEqual((time?.r[0] ?? 0) + (time?.r[2] ?? 0));
      const textRight = (title?.r[0] ?? 0) + (title?.r[2] ?? 0);
      expect(textRight).toBeLessThanOrEqual(icon?.r[0] ?? 0);
      expect(icon?.r[0] ?? 0).toBeGreaterThan(400);
      for (const x of l) {
        expect(x.r[0] + x.r[2]).toBeLessThanOrEqual(475);
        expect(x.r[1] + x.r[3]).toBeLessThanOrEqual(141);
      }
      // text is never below the 16 px minimum
      expect(sub?.r[3]).toBeGreaterThanOrEqual(16);
    });

    it('every part is optional: without time and icon the text column starts at the left', () => {
      const l = wide(rowKids().slice(1, 3));
      expect(l.some((x) => x.y === 3)).toBe(false);
      const title = l.filter((x) => x.y === 2).sort((a, b) => a.r[1] - b.r[1])[0];
      expect(title?.r[0]).toBe(19);
      expect(title?.r[2]).toBe(470 - 28);
    });

    it('the secondary Text is placed by the layout, not by the free-placement rule', () => {
      const l = wide(rowKids());
      const sub = l.filter((x) => x.y === 2).sort((a, b) => a.r[1] - b.r[1])[1];
      expect(sub?.r[0]).toBeGreaterThan(100);
    });
  });

  it('meter: 96 px arc, stroke 8, 135 to 45 degrees, bound to a timer', () => {
    const l = lay('meter', [
      el('Arc', { value: 0.5, timer: 2 }),
      el('Countdown', { timer: 2, format: 'm:ss', size: 'md', remMs: 90_000 }),
      el('Label', { children: 'Focus' }),
    ]);
    const arc = l.find((x) => x.y === 5);
    expect(arc).toMatchObject({ v: 500, wd: 8, a0: 135, a1: 45, src: [18, 1] });
    expect(arc?.r[2]).toBe(96);
    const t = l.find((x) => x.y === 3);
    expect(t).toMatchObject({ s: '1:30', f: 1, src: [18, 1] });
  });

  it('clock lowers to a bound txt and shrinks to a font that fits', () => {
    const out = compile(
      page([
        key(
          'a',
          0,
          0,
          el('Tile', { layout: 'hero' }, [el('Clock', { format: '%H:%M', size: 'xl' })]),
        ),
      ]),
    );
    const t = out.page.n[0]?.n?.find((x) => x.y === 3);
    expect(t?.src).toEqual([1, '%H:%M']);
    expect(t?.f).toBe(2); // num56 is 168 px wide for 5 glyphs: too wide for 134 px
    expect(out.warnings.join()).toMatch(/does not fit/);
  });

  it('bleed puts the artwork in the plate', () => {
    const out = compile(
      page([
        key(
          'a',
          0,
          0,
          el('Tile', { layout: 'bleed', plate: 'bleed' }, [
            el('Image', { src: '/tmp/art.png' }),
            el('Label', { children: 'Album' }),
          ]),
        ),
      ]),
    );
    expect(out.plates.every((r) => r.artPath === '/tmp/art.png')).toBe(true);
  });
});

describe('lowering by caps', () => {
  it('rasters a Value whose glyphs the font lacks, native otherwise', () => {
    const tile = el('Tile', {}, [el('Value', { children: 'Zebra é', size: 'lg' })]);
    const lowered = lowerToCaps(tile, V1_CAPS);
    expect(lowered.key.n?.some((l) => l.y === 3)).toBe(false); // num32 has no letters
    expect(lowered.inks.some((i) => i.req.kind === 'text')).toBe(true);
    const native = lowerToCaps(
      el('Tile', {}, [el('Value', { children: '42%', size: 'lg' })]),
      V1_CAPS,
    );
    expect(native.key.n?.some((l) => l.y === 3 && l.s === '42%')).toBe(true);
  });

  it('rasters arcs, bars and sparks on the baseline caps and flattens colour inks', () => {
    const tile = el('Tile', { layout: 'meter' }, [
      el('Arc', { value: 0.5 }),
      el('Label', { children: 'X' }),
      el('Icon', { src: 'app:com.x.y' }),
    ]);
    const low = lowerToCaps(tile, BASELINE_CAPS);
    expect(low.key.n?.some((l) => l.y === 5)).toBe(false);
    const kinds = low.inks.map((i) => i.req.kind);
    expect(kinds).toContain('arc');
    const app = low.inks.find((i) => i.req.kind === 'app');
    expect(app?.req.fmt).toBe(2);
    expect(app?.req).toHaveProperty('flatten');
  });

  it('merges static elements into one ink when a key would exceed 8 layers', () => {
    const kids = Array.from({ length: 9 }, (_, i) =>
      el('Text', { children: `t${i}`, x: 10, y: 5 + i * 12, size: 16, w: 80 }),
    );
    const low = lowerToCaps(el('Tile', {}, kids), V1_CAPS);
    expect((low.key.n ?? []).length).toBeLessThanOrEqual(8);
    expect(low.inks.some((i) => i.req.kind === 'group')).toBe(true);
    expect(low.warnings.join()).toMatch(/merged/);
  });

  it('keeps unknown elements out of the layers and says so', () => {
    const low = lowerToCaps(el('Tile', {}, [el('Hologram')]), V1_CAPS);
    expect(low.warnings.join()).toMatch(/unknown element/);
  });
});

describe('diffPage', () => {
  const base = (): Page =>
    compile(
      page([
        key(
          'a',
          0,
          0,
          el('Tile', { layout: 'value' }, [
            el('Label', { children: 'CPU' }),
            el('Value', { children: '37%', size: 'lg' }),
            el('Spark', { values: [1, 2, 3, 4], capacity: 8 }),
          ]),
        ),
        key('b', 1, 0, stack('lucide:play', 'Run')),
      ]),
    ).page;
  const withLayer = (
    pg: Page,
    k: number,
    fn: (l: Layer) => Layer,
    pred: (l: Layer) => boolean,
  ): Page => ({
    ...pg,
    n: pg.n.map((kk) => (kk.k === k ? { ...kk, n: kk.n?.map((l) => (pred(l) ? fn(l) : l)) } : kk)),
  });

  it('is empty for identical pages', () => {
    expect(diffPage(base(), base())).toEqual([]);
  });

  it('emits one op for a text change', () => {
    const a = base();
    const b = withLayer(
      a,
      0,
      (l) => ({ ...l, s: '38%' }),
      (l) => l.y === 3,
    );
    const ops = diffPage(a, b);
    expect(ops).toEqual([[0, a.n[0]?.n?.find((l) => l.y === 3)?.i, { s: '38%' }]]);
  });

  it('emits a key-level op (i = 255) for state changes', () => {
    const a = base();
    const b = { ...a, n: a.n.map((k) => (k.k === 1 ? { ...k, st: 1 } : k)) };
    expect(diffPage(a, b)).toEqual([[1, 255, { st: 1 }]]);
  });

  it('appends sparkline samples as a push', () => {
    const a = base();
    const spark = a.n[0]?.n?.find((l) => l.y === 7);
    expect(spark?.d).toBeDefined();
    const slide = withLayer(
      a,
      0,
      (l) => ({ ...l, d: Uint8Array.from([...(l.d ?? []).slice(1), 99]) }),
      (l) => l.y === 7,
    );
    const ops = diffPage(a, slide);
    expect(ops).toEqual([[0, spark?.i, { push: Uint8Array.from([99]) }]]);
    const grown = withLayer(
      a,
      0,
      (l) => ({ ...l, d: Uint8Array.from([...(l.d ?? []), 7]) }),
      (l) => l.y === 7,
    );
    expect(diffPage(a, grown)).toEqual([[0, spark?.i, { push: Uint8Array.from([7]) }]]);
  });

  it('removes and appends layers, but replaces when order would change', () => {
    const a = base();
    const removed = { ...a, n: a.n.map((k) => (k.k === 1 ? { ...k, n: k.n?.slice(0, -1) } : k)) };
    const last = a.n[1]?.n?.at(-1);
    expect(diffPage(a, removed)).toEqual([[1, last?.i, null]]);
    const added: Layer = { i: 9, y: 4, r: [0, 0, 4, 4], c: 0xff0000 };
    const appended = {
      ...a,
      n: a.n.map((k) => (k.k === 1 ? { ...k, n: [...(k.n ?? []), added] } : k)),
    };
    expect(diffPage(a, appended)).toEqual([[1, 9, { y: 4, r: [0, 0, 4, 4], c: 0xff0000 }]]);
    const middle = {
      ...a,
      n: a.n.map((k) => (k.k === 1 ? { ...k, n: [added, ...(k.n ?? [])] } : k)),
    };
    expect(diffPage(a, middle)).toBe('replace');
  });

  it('replaces when keys, geometry or page fields change', () => {
    const a = base();
    expect(diffPage(a, { ...a, n: a.n.slice(0, 1) })).toBe('replace');
    expect(diffPage(a, { ...a, title: 'x' })).toBe('replace');
    expect(diffPage(a, { ...a, n: a.n.map((k) => ({ ...k, r: [0, 0, 1, 1] as const })) })).toBe(
      'replace',
    );
  });

  it('chooses put, patch or nothing for a device', () => {
    const a = base();
    expect(pageUpdateMessage(undefined, a, 3)?.t).toBe('page.put');
    expect(pageUpdateMessage(a, a)).toBeUndefined();
    const b = {
      ...withLayer(
        a,
        0,
        (l) => ({ ...l, s: '40%' }),
        (l) => l.y === 3,
      ),
      rev: a.rev + 1,
    };
    const m = pageUpdateMessage(a, b, 4);
    expect(m?.t).toBe('page.patch');
    if (m) {
      const back = decodeMessage(encodeMessage(m));
      expect(back.t).toBe('page.patch');
    }
    const c = { ...a, rev: a.rev + 1, title: 'new' };
    expect(pageUpdateMessage(a, c)?.t).toBe('page.put');
  });
});
