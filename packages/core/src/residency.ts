// Host-side model of the device's decoded asset cache (spec 2.4). The host renders every asset,
// so it knows each one's decoded size; the device reports its cache size in `lim.cacheBytes`.
// The deck keeps the shown page plus as many recently shown pages as fit ("warm" pages), drops
// the rest explicitly with asset.drop, and uploads a page's assets before showing it.
import type { DevicePage } from '@streamy/scene';

/** Share of `lim.cacheBytes` the host plans to fill: the rest absorbs arena overhead and
 * fragmentation (mixed 48 KB plates and 1 KB inks in one TLSF pool). */
export const CACHE_MARGIN = 0.85;
/** Bytes the device's arena spends per entry on top of the pixels (TLSF header, alignment). */
export const ENTRY_OVERHEAD = 16;
/** `lim.cacheBytes` of firmware that does not report it (0.1.0 and earlier). */
export const DEFAULT_CACHE_BYTES = 3_145_728;

/** Asset ids (hex) a device page references, the plates of every state included. */
export function pageAssetIds(page: DevicePage): Set<string> {
  const out = new Set<string>();
  const hx = (b: Uint8Array): string => Buffer.from(b).toString('hex');
  for (const k of page.n) {
    for (const id of k.pl ?? []) if (id) out.add(hx(id));
    if (k.ring) out.add(hx(k.ring));
    for (const l of k.n ?? []) if (l.a) out.add(hx(l.a));
  }
  return out;
}

export interface ResidentPage {
  readonly id: number;
  /** hex asset id -> decoded bytes in the device cache */
  readonly assets: ReadonlyMap<string, number>;
}

export interface ResidencyPlan {
  /** Pages that stay warm, in the order given (most recently shown first). */
  readonly keep: readonly number[];
  /** Pages that no longer fit, in the order given. */
  readonly cold: readonly number[];
  /** Decoded bytes of the union of the kept pages' assets. */
  readonly bytes: number;
}

/**
 * Walk `order` (the page to show first, then the most recently shown) and keep pages while their
 * assets still fit in `budget` together with the pages already kept; from the first page that
 * does not fit on, every older page goes cold (least recently shown first out). Assets shared
 * between pages (non-glass plates of the same style, tone and size) count once; glass plates are
 * unique per key and count in full. The first page is always kept, even alone over budget: it is the one on
 * screen.
 */
export function planResidency(order: readonly ResidentPage[], budget: number): ResidencyPlan {
  const held = new Map<string, number>();
  let bytes = 0;
  const keep: number[] = [];
  const cold: number[] = [];
  for (const [i, p] of order.entries()) {
    let extra = 0;
    for (const [id, n] of p.assets) if (!held.has(id)) extra += n + ENTRY_OVERHEAD;
    if (cold.length > 0 || (i > 0 && bytes + extra > budget)) {
      cold.push(p.id);
      continue;
    }
    for (const [id, n] of p.assets) held.set(id, n);
    bytes += extra;
    keep.push(p.id);
  }
  return { keep, cold, bytes };
}
