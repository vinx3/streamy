// Page diff -> page.patch ops (spec 1.6 Op, 2.1). `'replace'` means the change cannot be
// expressed as ops (keys added or removed, geometry changed, layer order changed...).
import type { Body, BodyValue, Key, Layer, Op, Page, PagePatch, PagePut } from '@streamy/protocol';
import type { DevicePage } from './compile.js';

type Rec = Readonly<Record<string, unknown>>;

function same(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a instanceof Uint8Array && b instanceof Uint8Array) {
    return a.length === b.length && a.every((v, i) => v === b[i]);
  }
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((v, i) => same(v, b[i]));
  }
  if (a && b && typeof a === 'object' && typeof b === 'object') {
    const ka = Object.keys(a).filter((k) => (a as Rec)[k] !== undefined);
    const kb = Object.keys(b).filter((k) => (b as Rec)[k] !== undefined);
    return ka.length === kb.length && ka.every((k) => same((a as Rec)[k], (b as Rec)[k]));
  }
  return false;
}

/** Fields of `next` that differ from `prev`; undefined when a field vanished (not expressible). */
function changed(
  prev: Rec,
  next: Rec,
  skip: readonly string[],
): Record<string, unknown> | undefined {
  const out: Record<string, unknown> = {};
  for (const k of Object.keys(prev)) {
    if (skip.includes(k) || prev[k] === undefined) continue;
    if (next[k] === undefined) return undefined;
  }
  for (const k of Object.keys(next)) {
    if (skip.includes(k) || next[k] === undefined) continue;
    if (!same(prev[k], next[k])) out[k] = next[k];
  }
  return out;
}

const asBody = (o: Record<string, unknown>): Body => o as unknown as Body;

/** Spark data: append (`push`) when `next` extends or slides over `prev`. */
function sparkPush(prev: Uint8Array, next: Uint8Array): Uint8Array | undefined {
  if (next.length > prev.length && prev.every((v, i) => v === next[i])) {
    return next.slice(prev.length);
  }
  if (next.length === prev.length) {
    for (let n = 1; n <= Math.min(8, next.length - 1); n++) {
      let ok = true;
      for (let i = 0; i < next.length - n && ok; i++) ok = prev[i + n] === next[i];
      if (ok) return next.slice(next.length - n);
    }
  }
  return undefined;
}

function diffKey(prev: Key, next: Key): Op[] | 'replace' {
  if (!same(prev.r, next.r)) return 'replace';
  const ops: Op[] = [];
  const keyProps = changed(prev as unknown as Rec, next as unknown as Rec, ['k', 'r', 'n']);
  if (keyProps === undefined) return 'replace';
  const pl = prev.n ?? [];
  const nl = next.n ?? [];
  const prevById = new Map<number, Layer>(pl.map((l) => [l.i, l]));
  const nextById = new Map<number, Layer>(nl.map((l) => [l.i, l]));
  const surviving = nl.filter((l) => prevById.has(l.i));
  const prevSurviving = pl.filter((l) => nextById.has(l.i));
  if (!surviving.every((l, i) => prevSurviving[i]?.i === l.i)) return 'replace';
  const firstAdded = nl.findIndex((l) => !prevById.has(l.i));
  if (firstAdded >= 0 && nl.slice(firstAdded).some((l) => prevById.has(l.i))) return 'replace';

  for (const l of pl) if (!nextById.has(l.i)) ops.push([next.k, l.i, null]);
  if (Object.keys(keyProps).length > 0) ops.push([next.k, 255, asBody(keyProps)]);
  for (const l of surviving) {
    const p = prevById.get(l.i);
    if (!p) continue;
    if (p.y !== l.y) return 'replace';
    const props = changed(p as unknown as Rec, l as unknown as Rec, ['i', 'y']);
    if (props === undefined) return 'replace';
    if (props.d instanceof Uint8Array && p.d) {
      const push = sparkPush(p.d, props.d);
      if (push && Object.keys(props).length === 1) {
        ops.push([next.k, l.i, { push }]);
        continue;
      }
    }
    if (Object.keys(props).length > 0) ops.push([next.k, l.i, asBody(props)]);
  }
  for (const l of nl) {
    if (prevById.has(l.i)) continue;
    const { i, ...rest } = l;
    ops.push([next.k, i, asBody(rest as Record<string, unknown>)]);
  }
  return ops;
}

/** Ops that turn `prev` into `next`, or 'replace' for a full `page.put`. */
export function diffPage(prev: DevicePage, next: DevicePage): PagePatch['body']['n'] | 'replace' {
  if (
    prev.p !== next.p ||
    prev.role !== next.role ||
    prev.title !== next.title ||
    (prev.strip ?? true) !== (next.strip ?? true) ||
    prev.tone !== next.tone
  )
    return 'replace';
  const pk = new Map(prev.n.map((k) => [k.k, k]));
  if (prev.n.length !== next.n.length || next.n.some((k) => !pk.has(k.k))) return 'replace';
  const ops: Op[] = [];
  for (const k of next.n) {
    const p = pk.get(k.k);
    if (!p) return 'replace';
    const d = diffKey(p, k);
    if (d === 'replace') return 'replace';
    ops.push(...d);
  }
  return ops;
}

export type PageMessage = PagePut | PagePatch;

/** Full `page.put` for a page. */
export function pagePutMessage(page: DevicePage, id = 0): PagePut {
  return { t: 'page.put', id, body: page as Page };
}

/**
 * The cheapest message that brings the device from `prev` to `next`: nothing when the revs match,
 * a `page.patch` when the diff is expressible and smaller in ops than the page, else `page.put`.
 */
export function pageUpdateMessage(
  prev: DevicePage | undefined,
  next: DevicePage,
  id = 0,
): PageMessage | undefined {
  if (!prev) return pagePutMessage(next, id);
  if (prev.rev === next.rev) return undefined;
  const d = diffPage(prev, next);
  if (d === 'replace') return pagePutMessage(next, id);
  if (d.length === 0) return undefined;
  return { t: 'page.patch', id, body: { p: next.p, n: d } };
}

export type { BodyValue };
