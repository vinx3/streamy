// Pages with a background and card styles (docs/glass-spec.md 1, 2).
import { describe, expect, it } from '@jest/globals';
import { V1_CAPS } from '@streamy/protocol';
import type { TileElement } from '@streamy/types';
import {
  DEFAULT_THEME,
  compilePage,
  emptyRuns,
  gridGeometry,
  hexOf,
  resolvePlate,
} from '../src/index.js';
import type { KeyModel, PageModel, PlateRequest } from '../src/index.js';

const el = (
  type: string,
  props: Record<string, string | number | boolean> = {},
  children: TileElement[] = [],
): TileElement => ({ type, props, children });
const stack = (label: string, props: Record<string, string | boolean> = {}): TileElement =>
  el('Tile', props, [el('Icon', { src: 'lucide:globe' }), el('Label', { children: label })]);
const key = (
  id: string,
  c: number,
  r: number,
  tile: TileElement,
  extra: Partial<KeyModel> = {},
): KeyModel => ({ id, at: [c, r], span: [1, 1], face: {}, tile, ...extra });
const BD = { key: 'bgkey', fill: 0x203040 };
const page = (keys: KeyModel[], over: Partial<PageModel> = {}): PageModel => ({
  id: 9,
  cols: 3,
  rows: 3,
  strip: true,
  keys,
  ...over,
});
const compile = (p: PageModel) =>
  compilePage({
    page: p,
    theme: DEFAULT_THEME,
    caps: V1_CAPS,
    grid: gridGeometry(p.cols, p.rows, p.strip),
  });
const plateOf = (out: ReturnType<typeof compile>, k: number): PlateRequest | undefined => {
  const id = out.page.n[k]?.pl?.[0];
  const ref = out.refs.find((r) => id && hexOf(r.id) === hexOf(id));
  return ref && 'style' in ref.req ? ref.req : undefined;
};

describe('resolvePlate', () => {
  it('maps tile styles onto the page cards; the face plate wins', () => {
    expect(resolvePlate(undefined, 'slab', 'glass', true)).toEqual({
      style: 'glass',
      accent: false,
    });
    expect(resolvePlate(undefined, 'tint', 'glass', true)).toEqual({
      style: 'glass',
      accent: true,
    });
    expect(resolvePlate(undefined, 'ghost', 'glass', true).style).toBe('ghost');
    expect(resolvePlate(undefined, 'solid', 'glass', true).style).toBe('solid');
    expect(resolvePlate(undefined, 'slab', 'none', true).style).toBe('none');
    expect(resolvePlate(undefined, 'ghost', 'none', true).style).toBe('none');
    expect(resolvePlate(undefined, 'slab', 'solid', true).style).toBe('slab');
    expect(resolvePlate('slab', 'tint', 'glass', true)).toEqual({ style: 'slab', accent: false });
    expect(resolvePlate('glass', 'slab', 'solid', true).style).toBe('glass');
  });

  it('without a background glass falls back to tint and none to ghost', () => {
    expect(resolvePlate(undefined, 'slab', 'glass', false)).toEqual({
      style: 'tint',
      accent: false,
    });
    expect(resolvePlate(undefined, 'slab', 'none', false).style).toBe('ghost');
    expect(resolvePlate('glass', 'slab', 'solid', false).style).toBe('tint');
  });
});

describe('compilePage with a background', () => {
  const keys = [
    key('a', 0, 0, stack('Web')),
    key('b', 1, 1, stack('Now', { plate: 'tint' }), { face: {} }),
    key('c', 0, 2, stack('Wide'), { span: [2, 1] }),
  ];

  it('one plate per key, cut from the background at the cell, glass by default', () => {
    const out = compile(page(keys, { backdrop: BD, cards: 'glass' }));
    const a = plateOf(out, 0);
    expect(a).toMatchObject({
      style: 'glass',
      w: 160,
      h: 151,
      backdrop: { key: 'bgkey', x: 0, y: 28 },
      glass: { blur: 18, tint: 'auto', opacity: 38, edge: true },
    });
    expect(plateOf(out, 1)).toMatchObject({
      style: 'glass',
      accent: true,
      backdrop: { x: 160, y: 179 },
    });
    for (const k of out.page.n.slice(0, 3)) expect(k.pl?.slice(1)).toEqual([null, null, null]);
    expect(out.page.n.every((k) => k.fill === BD.fill)).toBe(true);
  });

  it('turns empty cells into plate-only keys after the real keys', () => {
    const out = compile(page(keys, { backdrop: BD, cards: 'glass' }));
    expect(emptyRuns(page(keys))).toEqual([
      { c: 1, r: 0, cs: 2 },
      { c: 0, r: 1, cs: 1 },
      { c: 2, r: 1, cs: 1 },
      { c: 2, r: 2, cs: 1 },
    ]);
    const fillers = out.page.n.slice(3);
    expect(fillers).toHaveLength(4);
    for (const f of fillers) {
      expect(f.g).toBe(0);
      expect(f.n).toBeUndefined();
      expect(hexOf(f.pl?.[0] ?? new Uint8Array())).toBe(hexOf(f.pl?.[1] ?? new Uint8Array(1)));
      const req = out.refs.find((r) => hexOf(r.id) === hexOf(f.pl?.[0] ?? new Uint8Array()))?.req;
      expect(req).toMatchObject({ style: 'none', inset: 0, backdrop: { key: 'bgkey' } });
    }
    // no fillers and four plate states without a background
    const plain = compile(page(keys));
    expect(plain.page.n).toHaveLength(3);
    expect(plain.page.n[0]?.pl?.filter(Boolean).length).toBeGreaterThan(1);
  });

  it('shadows the inks on glass and none, not on solid cards', () => {
    const shadowLayers = (p: PageModel): number =>
      compile(p)
        .page.n.slice(0, 3)
        .flatMap((k) => k.n ?? [])
        .filter((l) => l.y === 2 && l.c === 0).length;
    expect(shadowLayers(page(keys, { backdrop: BD, cards: 'glass' }))).toBe(3);
    expect(shadowLayers(page(keys, { backdrop: BD, cards: 'none' }))).toBe(3);
    expect(shadowLayers(page(keys, { backdrop: BD, cards: 'solid' }))).toBe(0);
    expect(shadowLayers(page(keys))).toBe(0);
  });

  it('live text gets a dark copy one pixel down and right', () => {
    const clock = key('t', 0, 0, el('Tile', {}, [el('Clock', { format: '%H:%M' })]));
    const out = compile(page([clock], { backdrop: BD, cards: 'glass' }));
    const txt = (out.page.n[0]?.n ?? []).filter((l) => l.y === 3);
    expect(txt).toHaveLength(2);
    const [shade, ink] = txt;
    expect(shade?.c).toBe(0);
    expect(shade?.r[0]).toBe((ink?.r[0] ?? 0) + 1);
    expect(shade?.r[1]).toBe((ink?.r[1] ?? 0) + 1);
    expect(shade?.src).toEqual(ink?.src);
  });

  it('glass without a background compiles like tint, with no fillers', () => {
    const out = compile(page(keys, { cards: 'glass' }));
    expect(plateOf(out, 0)?.style).toBe('tint');
    expect(plateOf(out, 0)?.backdrop).toBeUndefined();
    expect(out.page.n).toHaveLength(3);
  });

  it('cards solid with no background is exactly the plain page', () => {
    const a = compile(page(keys));
    const b = compile(page(keys, { cards: 'solid' }));
    expect(b.page).toEqual(a.page);
    expect(b.refs.map((r) => hexOf(r.id))).toEqual(a.refs.map((r) => hexOf(r.id)));
  });
});
