// Links between pages: core.nav keys, the page picker, and which pages can be reached at all.
// Pure functions over the config, so the editor's linking UI and its warnings are unit-tested.
import type { FaceDef, Json, JsonObject } from '@streamy/types';
import type { Catalog, CatalogEntry, Config, KeyDef, PackKey } from '../api/types.js';
import { keyIndexAt, nextFreeCell } from './grid.js';
import {
  addKey,
  combine,
  getIn,
  gridOf,
  keyPath,
  setValue,
  uniqueKeyId,
  type Command,
  type PageRef,
} from './ops.js';

export const NAV = 'core.nav';
const PAGE_ICON = 'lucide:layout-grid';
const BACK_ICON = 'lucide:arrow-left';
const HOME_ICON = 'lucide:house';

export type NavTarget =
  | { readonly mode: 'page'; readonly profile?: string; readonly page?: string }
  | { readonly mode: 'back' }
  | { readonly mode: 'home' };

/** What a nav key's params point at. A key with no target yet reads as an empty page target. */
export function navTarget(params: JsonObject | undefined): NavTarget {
  const w = params ?? {};
  if (w['back'] === true) return { mode: 'back' };
  if (w['home'] === true) return { mode: 'home' };
  const page = typeof w['page'] === 'string' ? w['page'] : undefined;
  const profile = typeof w['profile'] === 'string' ? w['profile'] : undefined;
  return { mode: 'page', ...(profile ? { profile } : {}), ...(page ? { page } : {}) };
}

/** The params for a target, with nothing stale left over (exactly one of page, back, home). */
export function navParams(t: NavTarget): Record<string, Json> {
  if (t.mode === 'back') return { back: true };
  if (t.mode === 'home') return { home: true };
  return {
    ...(t.profile ? { profile: t.profile } : {}),
    ...(t.page ? { page: t.page } : {}),
  };
}

export interface PageChoice {
  readonly profile: string;
  readonly page: string;
  readonly profileName: string;
  readonly title: string;
}

/** Every page, grouped by profile in config order: the page picker's options. */
export function pageChoices(doc: Config): PageChoice[] {
  return doc.profiles.flatMap((p) =>
    p.pages.map((g) => ({
      profile: p.id,
      page: g.id,
      profileName: p.name,
      title: g.title ?? g.id,
    })),
  );
}

/** "Calendar › Agenda". */
export function pageLabel(
  doc: Config,
  profile: string | undefined,
  page: string | undefined,
): string {
  const p = doc.profiles.find((x) => x.id === profile);
  const g = p?.pages.find((x) => x.id === page);
  if (!p || !g) return page ?? '';
  return `${p.name} › ${g.title ?? g.id}`;
}

/** The icon for a link to a profile: the pack's icon when the profile came from a pack. */
export function profileIcon(catalog: Catalog | null, profileId: string): string {
  return catalog?.packs?.find((x) => x.id === profileId)?.icon ?? PAGE_ICON;
}

/** The face a link to `t` gets by default. */
export function navFace(doc: Config, catalog: Catalog | null, t: NavTarget): FaceDef {
  if (t.mode === 'back') return { icon: BACK_ICON, label: 'Back' };
  if (t.mode === 'home') return { icon: HOME_ICON, label: 'Home' };
  const p = doc.profiles.find((x) => x.id === t.profile);
  const g = p?.pages.find((x) => x.id === t.page);
  const face: FaceDef = {
    icon: (p ? profileIcon(catalog, p.id) : PAGE_ICON) as FaceDef['icon'],
    label: g?.title ?? t.page ?? 'Page',
  };
  if (p?.tone) face.tone = p.tone;
  return face;
}

/** A ready-to-drop key that opens a page (or goes back / home). */
export function navPreset(
  doc: Config,
  catalog: Catalog | null,
  t: NavTarget,
  id?: string,
): PackKey {
  const base = t.mode === 'page' ? `open-${t.page ?? 'page'}` : t.mode;
  return {
    id: id ?? base,
    do: NAV,
    with: navParams(t),
    face: navFace(doc, catalog, t),
  };
}

/** A palette entry for a link, so pages drag like palette cards. */
export function navEntry(doc: Config, catalog: Catalog | null, t: NavTarget): CatalogEntry {
  const face = navFace(doc, catalog, t);
  const title =
    t.mode === 'back'
      ? 'Back'
      : t.mode === 'home'
        ? 'Home'
        : `Open ${doc.profiles.find((p) => p.id === t.profile)?.name ?? ''}`.trim();
  const description =
    t.mode === 'back'
      ? 'Return to the page you came from.'
      : t.mode === 'home'
        ? 'Go to the first page of the current profile.'
        : `Opens ${pageLabel(doc, t.profile, t.page)}.`;
  return {
    id: t.mode === 'page' ? `nav:${t.profile ?? ''}/${t.page ?? ''}` : `nav:${t.mode}`,
    title,
    description,
    icon: face.icon ?? PAGE_ICON,
    paramsSchema: {},
    ...(face.tone ? { defaultFace: { tone: face.tone } } : { defaultFace: { tone: 'mint' } }),
  };
}

export interface NavItem {
  readonly entry: CatalogEntry;
  readonly preset: PackKey;
  /** "Go to page…": after the drop, the inspector opens the page picker. */
  readonly pick?: boolean;
}

/**
 * The palette's Navigation group: "Go to page…", Back, Home, and "Open <profile>" for every
 * profile other than the one being edited (its first page).
 */
export function navItems(
  doc: Config | null,
  catalog: Catalog | null,
  editingProfile: string | undefined,
  q: string,
): NavItem[] {
  if (!doc) return [];
  const pickTarget = defaultLinkTarget(doc, editingProfile);
  const out: NavItem[] = [
    {
      entry: {
        id: 'nav:pick',
        title: 'Go to page…',
        description: 'A key that opens any page; pick which one after dropping it.',
        icon: PAGE_ICON,
        paramsSchema: {},
        defaultFace: { tone: 'mint' },
      },
      preset: navPreset(doc, catalog, pickTarget, 'open-page'),
      pick: true,
    },
  ];
  for (const t of [{ mode: 'back' }, { mode: 'home' }] as const) {
    out.push({ entry: navEntry(doc, catalog, t), preset: navPreset(doc, catalog, t) });
  }
  for (const p of doc.profiles) {
    if (p.id === editingProfile) continue;
    const first = p.pages[0];
    if (!first) continue;
    const t: NavTarget = { mode: 'page', profile: p.id, page: first.id };
    out.push({ entry: navEntry(doc, catalog, t), preset: navPreset(doc, catalog, t) });
  }
  const n = q.trim().toLowerCase();
  if (n === '') return out;
  return out.filter((i) =>
    [i.entry.title, i.entry.description ?? '', 'navigate page link'].some((s) =>
      s.toLowerCase().includes(n),
    ),
  );
}

/** Profiles the Navigation group already links to, so pack groups can skip their duplicates. */
export function linkedProfiles(items: readonly NavItem[]): Set<string> {
  const out = new Set<string>();
  for (const i of items) {
    const t = navTarget(i.preset.with as JsonObject | undefined);
    if (t.mode === 'page' && t.profile) out.add(t.profile);
  }
  return out;
}

/** True for a pack key that opens a profile the Navigation group already offers. */
export function duplicatesNav(key: PackKey, linked: ReadonlySet<string>): boolean {
  if (key.do !== NAV) return false;
  const t = navTarget(key.with as JsonObject | undefined);
  return t.mode === 'page' && t.profile !== undefined && linked.has(t.profile);
}

/**
 * A valid first target for a fresh link (core.nav needs one of page, back, home): the first page
 * of another profile, else another page of this one, else Home. The page picker opens right
 * after, so this is only a starting point.
 */
export function defaultLinkTarget(doc: Config, editingProfile: string | undefined): NavTarget {
  const other = doc.profiles.find((p) => p.id !== editingProfile && p.pages[0]);
  if (other?.pages[0]) return { mode: 'page', profile: other.id, page: other.pages[0].id };
  const own = doc.profiles.find((p) => p.id === editingProfile);
  const second = own?.pages[1];
  if (own && second) return { mode: 'page', profile: own.id, page: second.id };
  return { mode: 'home' };
}

// ------------------------------------------------------------------ editing a nav key

/** A face is "default" while its label is unset or one the editor would have written itself. */
export function isDefaultFace(doc: Config, face: FaceDef | undefined, old: NavTarget): boolean {
  const label = face?.label;
  if (label === undefined || label === '' || label === 'Navigate') return true;
  return (
    label === navFace(doc, null, old).label ||
    label === 'Back' ||
    label === 'Home' ||
    label === 'Page'
  );
}

/**
 * Point the nav key at `ki` to a new target: `with` is rewritten as a whole (so back/home and
 * page never mix), and the face follows when it is still the default. One undo step.
 */
export function setNavTarget(
  doc: Config,
  catalog: Catalog | null,
  ref: PageRef,
  ki: number,
  t: NavTarget,
  base: readonly (string | number)[] = [],
): Command | null {
  const kp = [...keyPath(ref, ki), ...base];
  const old = navTarget(getIn(doc, [...kp, 'with']) as JsonObject | undefined);
  const withCmd = setValue(doc, [...kp, 'with'], navParams(t), 'Change target');
  if (base.length > 0) return withCmd;
  const key = getIn(doc, keyPath(ref, ki)) as KeyDef | undefined;
  if (!key || !isDefaultFace(doc, key.face, old) || (t.mode === 'page' && !t.page)) {
    return withCmd;
  }
  const want = navFace(doc, catalog, t);
  const face: FaceDef = { ...(key.face ?? {}), ...want };
  if (!want.tone) delete face.tone;
  const faceCmd = setValue(doc, [...kp, 'face'], face as unknown as Json, 'Change target');
  return combine('Change target', [withCmd, faceCmd]);
}

/** Use the target page's title and icon as the key's face (the "offer" after a change). */
export function applyNavFace(
  doc: Config,
  catalog: Catalog | null,
  ref: PageRef,
  ki: number,
): Command | null {
  const key = getIn(doc, keyPath(ref, ki)) as KeyDef | undefined;
  if (!key) return null;
  const want = navFace(doc, catalog, navTarget(key.with));
  return setValue(
    doc,
    [...keyPath(ref, ki), 'face'],
    { ...(key.face ?? {}), ...want } as unknown as Json,
    'Use page as face',
  );
}

/** The face the target suggests, when it differs from what the key shows. */
export function suggestedFace(
  doc: Config,
  catalog: Catalog | null,
  key: KeyDef,
): FaceDef | undefined {
  const t = navTarget(key.with);
  if (t.mode === 'page' && !t.page) return undefined;
  const want = navFace(doc, catalog, t);
  return key.face?.label === want.label && key.face?.icon === want.icon ? undefined : want;
}

/** A key on page `ref` that opens `target`, at `at` (with a fresh id). */
export function linkKey(
  doc: Config,
  catalog: Catalog | null,
  ref: PageRef,
  target: NavTarget,
  at: [number, number],
): KeyDef {
  const preset = navPreset(doc, catalog, target);
  return { ...structuredClone(preset), id: uniqueKeyId(doc, ref, preset.id), at } as KeyDef;
}

/** Add a link to `target` in the first free cell of `ref`; null when the page is full. */
export function addLinkInFreeCell(
  doc: Config,
  catalog: Catalog | null,
  ref: PageRef,
  target: NavTarget,
): { cmd: Command; at: [number, number] } | null {
  const page = doc.profiles[ref.pi]?.pages[ref.gi];
  if (!page) return null;
  const [cols, rows] = gridOf(doc, ref);
  const at =
    keyIndexAt(page.keys, 0, 0) < 0
      ? ([0, 0] as [number, number])
      : nextFreeCell(page.keys, cols, rows);
  if (!at) return null;
  const cmd = addKey(doc, ref, linkKey(doc, catalog, ref, target, at));
  return { cmd: { ...cmd, label: 'Add link' }, at };
}

// ------------------------------------------------------------------ reachability

function navSteps(v: unknown, out: JsonObject[]): void {
  if (Array.isArray(v)) {
    for (const x of v) navSteps(x, out);
    return;
  }
  if (typeof v !== 'object' || v === null) return;
  const o = v as Record<string, unknown>;
  if (o['do'] === NAV) out.push((o['with'] ?? {}) as JsonObject);
  if ('nav' in o) {
    const nav = o['nav'];
    if (nav === 'back') out.push({ back: true });
    else if (nav === 'home') out.push({ home: true });
    else if (typeof nav === 'object' && nav !== null) out.push(nav as JsonObject);
  }
  for (const k of ['then', 'else', 'steps']) if (k in o) navSteps(o[k], out);
  if ('with' in o && o['do'] !== NAV)
    navSteps((o['with'] as Record<string, unknown>)['steps'], out);
}

/** Every nav target a key can trigger: its own action, gestures and multi-action steps. */
export function keyNavTargets(k: KeyDef): NavTarget[] {
  const found: JsonObject[] = [];
  if (k.do === NAV) found.push(k.with ?? {});
  else if (k.do) navSteps(k.with?.['steps'], found);
  if (k.on) for (const g of Object.values(k.on)) navSteps(g, found);
  return found.map(navTarget);
}

export interface Reach {
  /** A key elsewhere opens it, or its profile follows an app / expression, or it is home. */
  readonly reachable: boolean;
  readonly via: 'rule' | 'key' | 'none';
  /** A key on the page goes back or home, or the page is its profile's first page anyway. */
  readonly wayBack: boolean;
}

/**
 * Can the user get to this page, and away from it again? A page is reached by a nav key on any
 * other page (`profile`, when absent, is the key's own profile), or because its profile has
 * `when` rules (it shows by itself, and leaves when the app changes). The very first page of the
 * first profile is where the deck starts. A way back is a Back or Home key, or a link elsewhere.
 */
export function reachability(doc: Config, profileId: string, pageId: string): Reach {
  const pi = doc.profiles.findIndex((p) => p.id === profileId);
  const profile = doc.profiles[pi];
  const page = profile?.pages.find((g) => g.id === pageId);
  if (!profile || !page) return { reachable: false, via: 'none', wayBack: false };
  const wayBack = page.keys.some((k) =>
    keyNavTargets(k).some(
      (t) =>
        t.mode !== 'page' || t.profile !== profileId || (t.page !== undefined && t.page !== pageId),
    ),
  );
  if (pi === 0 && profile.pages[0]?.id === pageId)
    return { reachable: true, via: 'rule', wayBack: true };
  // A profile that follows an app or an expression shows by itself.
  if ((profile.when?.length ?? 0) > 0) return { reachable: true, via: 'rule', wayBack: true };
  for (const p of doc.profiles) {
    for (const g of p.pages) {
      if (p.id === profileId && g.id === pageId) continue;
      for (const k of g.keys) {
        for (const t of keyNavTargets(k)) {
          if (t.mode !== 'page' || !t.page) continue;
          const tp = t.profile ?? p.id;
          if (tp === profileId && t.page === pageId)
            return { reachable: true, via: 'key', wayBack };
        }
      }
    }
  }
  return { reachable: false, via: 'none', wayBack };
}

/** Where the "Add a key on …" fix goes: the deck's first page (the default one). */
export function defaultPageRef(doc: Config): PageRef | undefined {
  return doc.profiles[0]?.pages[0] ? { pi: 0, gi: 0 } : undefined;
}

/** The page `device.gestures.swipeUp` names (its profile's first page when it names none). */
export function swipeUpTarget(doc: Config): { profile: string; page: string | undefined } | null {
  const t = doc.device.gestures?.swipeUp;
  if (!t || t === 'off') return null;
  const page = t.page ?? doc.profiles.find((p) => p.id === t.profile)?.pages[0]?.id;
  return { profile: t.profile, page };
}

/** Point the swipe up from the bottom edge at a page, or with `null` turn the gesture off. */
export function setSwipeUp(
  doc: Config,
  to: { readonly profile: string; readonly page: string } | null,
): Command | null {
  const label = 'Edit swipe up gesture';
  if (to) {
    return setValue(
      doc,
      ['device', 'gestures', 'swipeUp'],
      { profile: to.profile, page: to.page },
      label,
    );
  }
  // nothing else in `gestures`: remove the block the gesture created
  const others = Object.keys(doc.device.gestures ?? {}).filter((k) => k !== 'swipeUp');
  return setValue(
    doc,
    others.length === 0 ? ['device', 'gestures'] : ['device', 'gestures', 'swipeUp'],
    undefined,
    label,
  );
}

/** True when firmware `fw` ("0.1.2") is older than `min`; false when it cannot be read. */
export function firmwareOlder(fw: string | undefined, min: string): boolean {
  const parse = (v: string): number[] | null => {
    const m = /^(\d+)\.(\d+)\.(\d+)/.exec(v);
    return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
  };
  const a = fw ? parse(fw) : null;
  const b = parse(min);
  if (!a || !b) return false;
  for (let i = 0; i < 3; i++) {
    const d = (a[i] ?? 0) - (b[i] ?? 0);
    if (d !== 0) return d < 0;
  }
  return false;
}
