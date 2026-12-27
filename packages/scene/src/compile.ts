// Page compilation: PageModel -> DevicePage + the asset requests it refers to (spec 2.1, 2.4).
import { encodeMessage, fnv1a32 } from '@streamy/protocol';
import type { DeviceCaps, Key, Layer, Page, PagePut } from '@streamy/protocol';
import type { Theme } from '@streamy/types';
import type {
  GlassLook,
  GridGeometry,
  InkRequest,
  PageModel,
  PlateRequest,
} from '../../render/src/model.js';
import { hexOf, placeholderId, requestKey } from './assets.js';
import type { AssetRef, AssetRequest } from './assets.js';
import { lowerKey } from './lower.js';
import type { LowerContext, PlatePlan } from './lower.js';
import { hexInt } from './theme.js';
import type { Measure } from './text.js';

export type DevicePage = Page;

export interface CompileInput {
  readonly page: PageModel;
  readonly theme: Theme;
  readonly caps: DeviceCaps;
  readonly grid: GridGeometry;
  /** Additive: exact text measurement from the renderer. */
  readonly measure?: Measure;
  /** Additive: the real asset id of a request once it has been rendered. */
  readonly resolve?: (req: AssetRequest) => Uint8Array | undefined;
  /** Additive: decoded plate bytes allowed per built page (default 786,432, spec 2.4). */
  readonly plateBudget?: number;
}

export interface CompileOutput {
  readonly page: DevicePage;
  readonly inks: readonly InkRequest[];
  readonly plates: readonly PlateRequest[];
  /** Every asset the page refers to, with the id it carries (placeholder until rendered). */
  readonly refs: readonly AssetRef[];
  readonly warnings: readonly string[];
}

export const PLATE_BUDGET = 786_432;
const MAX_PLATE_TONES = 4;
/** Drop order when over budget: pressed, ghost, active (spec 2.4). */
const DROP_ORDER = [1, 3, 2] as const;

/** Which tone a plate state depends on; tone-independent states share one neutral asset. */
function plateTone(style: string, state: number, tone: string): string {
  if (style === 'ghost') return 'neutral';
  if (style === 'slab') return state === 2 ? tone : 'neutral';
  return tone;
}

/** Where a cell sits on the page background (absent: the flat theme `bg`). */
interface BackdropAt {
  readonly key: string;
  readonly x: number;
  readonly y: number;
  readonly glass: GlassLook;
}

function plateRequest(
  plan: PlatePlan,
  state: 0 | 1 | 2 | 3,
  tone: string,
  bd?: BackdropAt,
): PlateRequest {
  const glassy = plan.style === 'glass' || plan.style === 'none';
  return {
    w: plan.w,
    h: plan.h,
    style: plan.style,
    tone: glassy && !plan.accent ? 'neutral' : plateTone(plan.style, state, tone),
    state,
    radius: plan.radius,
    inset: plan.inset,
    ...(plan.artPath ? { artPath: plan.artPath } : {}),
    ...(bd ? { backdrop: { key: bd.key, x: bd.x, y: bd.y } } : {}),
    ...(bd && plan.style === 'glass' ? { glass: bd.glass } : {}),
    ...(plan.accent ? { accent: true } : {}),
  };
}

/** Default glass tuning (docs/glass-spec.md 1); duplicated from render to keep scene pure. */
const GLASS: GlassLook = { blur: 18, tint: 'auto', opacity: 38, edge: true };

/**
 * Cells no key covers, merged into horizontal runs: on a page with a background each run becomes
 * a plate-only key (no layers, no gestures) so the background reaches every pixel.
 */
export function emptyRuns(
  page: Pick<PageModel, 'cols' | 'rows' | 'keys'>,
): { c: number; r: number; cs: number }[] {
  const taken = new Set<string>();
  for (const k of page.keys) {
    for (let y = k.at[1]; y < k.at[1] + k.span[1]; y++) {
      for (let x = k.at[0]; x < k.at[0] + k.span[0]; x++) taken.add(`${x},${y}`);
    }
  }
  const runs: { c: number; r: number; cs: number }[] = [];
  for (let r = 0; r < page.rows; r++) {
    let c = 0;
    while (c < page.cols) {
      if (taken.has(`${c},${r}`)) {
        c++;
        continue;
      }
      const start = c;
      while (c < page.cols && !taken.has(`${c},${r}`)) c++;
      runs.push({ c: start, r, cs: c - start });
    }
  }
  return runs;
}

const dist = (a: number, b: number): number => {
  const d = (s: number): number => ((a >> s) & 255) - ((b >> s) & 255);
  return d(16) ** 2 + d(8) ** 2 + d(0) ** 2;
};

/** Reduce the distinct tone-dependent plate tones to MAX_PLATE_TONES (spec 2.4). */
function quantiseTones(plans: readonly PlatePlan[], theme: Theme): Map<string, string> {
  const count = new Map<string, number>();
  for (const p of plans) {
    if (p.style === 'ghost' || p.tone === 'neutral') continue;
    count.set(p.tone, (count.get(p.tone) ?? 0) + 1);
  }
  const map = new Map<string, string>();
  const ranked = [...count.entries()].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1));
  const keep = ranked.slice(0, MAX_PLATE_TONES).map(([t]) => t);
  const inkOf = (t: string): number =>
    hexInt(theme.tones[t] ?? (t.startsWith('#') ? t : theme.ink));
  for (const [t] of ranked) {
    if (keep.includes(t)) map.set(t, t);
    else {
      const best = keep.reduce(
        (b, k) => (dist(inkOf(t), inkOf(k)) < dist(inkOf(t), inkOf(b)) ? k : b),
        keep[0] ?? t,
      );
      map.set(t, best);
    }
  }
  return map;
}

const bytesOf = (r: PlateRequest): number => r.w * r.h * 2;

/** The key's flat fallback colour (spec 2.2): near the plate's body colour. */
function fallbackFill(plan: PlatePlan, theme: Theme): number | undefined {
  if (plan.style === 'slab' || plan.style === 'ghost') return undefined;
  const ink = hexInt(theme.tones[plan.tone] ?? (plan.tone.startsWith('#') ? plan.tone : theme.ink));
  const bg = hexInt(theme.bg);
  const t = plan.style === 'solid' ? 0.85 : 0.14;
  const ch = (s: number): number =>
    Math.round(((bg >> s) & 255) * (1 - t) + ((ink >> s) & 255) * t);
  return (ch(16) << 16) | (ch(8) << 8) | ch(0);
}

/** CBOR hash of a key's face: `pl`, `pipe`, `st` and every layer (spec 2.1). Position-free. */
export function faceHash(key: Key): number {
  const probe: Key = {
    k: 0,
    r: [0, 0, 0, 0],
    ...(key.pl ? { pl: key.pl } : {}),
    ...(key.pipe !== undefined ? { pipe: key.pipe } : {}),
    ...(key.st !== undefined ? { st: key.st } : {}),
    ...(key.n ? { n: key.n } : {}),
  };
  return fnv1a32(encodeMessage({ t: 'page.put', id: 0, body: { p: 0, rev: 0, n: [probe] } }));
}

/** `page.rev`: FNV-1a 32 over the CBOR of the page with `rev` removed (spec 2.1). */
export function pageRev(page: Omit<Page, 'rev'>): number {
  const msg = { t: 'page.put', id: 0, body: page } as unknown as PagePut;
  return fnv1a32(encodeMessage(msg));
}

export function compilePage(input: CompileInput): CompileOutput {
  const { page, theme, caps, grid } = input;
  const backdrop = page.backdrop;
  const cards = page.cards ?? 'solid';
  const ctx: LowerContext = {
    theme,
    caps,
    grid,
    ...(page.tone ? { pageTone: page.tone } : {}),
    ...(input.measure ? { measure: input.measure } : {}),
    ...(input.resolve ? { resolve: input.resolve } : {}),
    ...(backdrop || cards !== 'solid' ? { look: { cards, backdrop: backdrop !== undefined } } : {}),
  };
  // On a page with a background every plate is unique to its cell: one plate per key, and the
  // device derives pressed (18% darker) and ghost from it instead of a second upload.
  const states = backdrop ? ([0] as const) : ([0, 1, 2, 3] as const);
  const glass = page.glass ?? GLASS;
  const at = (k: number): BackdropAt | undefined => {
    const km = page.keys[k];
    if (!backdrop || !km) return undefined;
    const [x, y] = grid.cell(km.at[0], km.at[1], km.span[0], km.span[1]);
    return { key: backdrop.key, x, y, glass };
  };
  const lowered = page.keys.map((km) => lowerKey(km, ctx));
  const warnings = lowered.flatMap((l, i) =>
    l.warnings.map((w) => `${page.keys[i]?.id ?? i}: ${w}`),
  );

  // Plates: quantise tones, then fit the decoded-byte budget by dropping states.
  const toneMap = backdrop
    ? new Map<string, string>()
    : quantiseTones(
        lowered.map((l) => l.plan),
        theme,
      );
  const planTone = (p: PlatePlan): string => toneMap.get(p.tone) ?? p.tone;
  const dropped = new Set<number>();
  const requestsFor = (): Map<string, PlateRequest> => {
    const m = new Map<string, PlateRequest>();
    lowered.forEach((l, k) => {
      for (const s of states) {
        if (dropped.has(s)) continue;
        const r = plateRequest(l.plan, s, planTone(l.plan), at(k));
        m.set(requestKey(r), r);
      }
    });
    return m;
  };
  const budget = input.plateBudget ?? PLATE_BUDGET;
  let plateSet = requestsFor();
  const total = (): number => [...plateSet.values()].reduce((s, r) => s + bytesOf(r), 0);
  for (const s of DROP_ORDER) {
    if (total() <= budget) break;
    dropped.add(s);
    plateSet = requestsFor();
  }
  if (total() > budget) warnings.push(`plates still ${total()} B over budget ${budget} B`);

  const refs = new Map<string, AssetRef>();
  const addRef = (req: AssetRequest): Uint8Array => {
    const id = input.resolve?.(req) ?? placeholderId(req);
    refs.set(hexOf(id), { id, req });
    return id;
  };
  const keys: Key[] = lowered.map((l, k) => {
    const km = page.keys[k];
    const pl = ([0, 1, 2, 3] as const).map((s) => {
      if (dropped.has(s) || !(states as readonly number[]).includes(s)) return null;
      return addRef(plateRequest(l.plan, s, planTone(l.plan), at(k)));
    });
    for (const r of l.inks) refs.set(hexOf(r.id), r);
    const fill = backdrop ? backdrop.fill : fallbackFill(l.plan, theme);
    const base: Key = { ...l.key, k, pl, ...(fill !== undefined ? { fill } : {}) };
    void km;
    return { ...base, h: faceHash(base) };
  });
  if (backdrop) {
    // Empty cells: plate-only keys showing the background. Gesture mask 0 sends nothing, and
    // `pl[1]` is the same asset so a touch there does not darken the cell.
    for (const run of emptyRuns(page)) {
      if (keys.length >= 25) {
        warnings.push('no key slot left for an empty cell; it shows the theme background');
        break;
      }
      const r = grid.cell(run.c, run.r, run.cs, 1);
      const id = addRef({
        w: r[2],
        h: r[3],
        style: 'none',
        tone: 'neutral',
        state: 0,
        radius: 0,
        inset: 0,
        backdrop: { key: backdrop.key, x: r[0], y: r[1] },
      });
      const base: Key = {
        k: keys.length,
        r,
        ins: 0,
        rad: 0,
        g: 0,
        pl: [id, id, null, null],
        fill: backdrop.fill,
      };
      keys.push({ ...base, h: faceHash(base) });
    }
  }

  const body: Omit<Page, 'rev'> = {
    p: page.id,
    ...(page.role ? { role: page.role } : {}),
    ...(page.title ? { title: page.title.slice(0, 32) } : {}),
    ...(page.strip ? {} : { strip: false }),
    ...(page.tone
      ? {
          tone: hexInt(
            theme.tones[page.tone] ?? (page.tone.startsWith('#') ? page.tone : theme.ink),
          ),
        }
      : {}),
    n: keys,
  };
  const devicePage: DevicePage = { ...body, rev: pageRev(body) };
  const all = [...refs.values()];
  return {
    page: devicePage,
    inks: all.map((r) => r.req).filter((r): r is InkRequest => !('style' in r)),
    plates: all.map((r) => r.req).filter((r): r is PlateRequest => 'style' in r),
    refs: all,
    warnings,
  };
}

/** Swap placeholder ids for the real ones (`real` maps hex placeholder -> id) and re-rev. */
export function bindAssets(page: DevicePage, real: ReadonlyMap<string, Uint8Array>): DevicePage {
  const sw = (id: Uint8Array | null | undefined): Uint8Array | null | undefined =>
    id ? (real.get(hexOf(id)) ?? id) : id;
  const keys = page.n.map((k): Key => {
    const pl = k.pl?.map((id) => sw(id) ?? null);
    const n = k.n?.map((l): Layer => (l.a ? { ...l, a: sw(l.a) as Uint8Array } : l));
    const { h: _h, ...rest } = k;
    void _h;
    const next: Key = { ...rest, ...(pl ? { pl } : {}), ...(n ? { n } : {}) };
    return { ...next, h: faceHash(next) };
  });
  const { rev: _rev, ...rest } = page;
  void _rev;
  const body: Omit<Page, 'rev'> = { ...rest, n: keys };
  return { ...body, rev: pageRev(body) };
}

/** Every asset id the page references (plates, inks), unique, in first-use order. */
export function pageAssetIds(page: DevicePage): Uint8Array[] {
  const seen = new Map<string, Uint8Array>();
  for (const k of page.n) {
    for (const id of k.pl ?? []) if (id) seen.set(hexOf(id), id);
    if (k.ring) seen.set(hexOf(k.ring), k.ring);
    for (const l of k.n ?? []) if (l.a) seen.set(hexOf(l.a), l.a);
  }
  return [...seen.values()];
}
