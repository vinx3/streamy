// Packs in the editor: gallery filtering, card state, and turning a pack's single key into a
// palette entry and then into a key on the page.
import type {
  Catalog,
  CatalogEntry,
  CatalogPack,
  Config,
  KeyDef,
  PackInfo,
  PackKey,
} from '../api/types.js';
import type { EntryKind } from './keys.js';
import { uniqueKeyId, type PageRef } from './ops.js';

export const CATEGORY_TITLE: Readonly<Record<string, string>> = {
  communication: 'Communication',
  media: 'Media',
  productivity: 'Productivity',
  dev: 'Developer',
  system: 'System',
  other: 'Other',
};
const CATEGORY_ORDER = ['communication', 'media', 'productivity', 'dev', 'system', 'other'];

/** Lucide icons to stand in for a pack whose icon cannot be drawn (an app not installed). */
export const CATEGORY_ICON: Readonly<Record<string, string>> = {
  communication: 'lucide:message-square',
  media: 'lucide:music',
  productivity: 'lucide:calendar-days',
  dev: 'lucide:code-xml',
  system: 'lucide:settings',
  other: 'lucide:package',
};

/** The category chips to show: "all" first, then the categories present, in a fixed order. */
export function packCategories(packs: readonly PackInfo[]): string[] {
  const have = new Set(packs.map((p) => p.category));
  return ['all', ...CATEGORY_ORDER.filter((c) => have.has(c))];
}

export function filterPacks(packs: readonly PackInfo[], category: string, q: string): PackInfo[] {
  const n = q.trim().toLowerCase();
  return packs.filter(
    (p) =>
      (category === 'all' || p.category === category) &&
      (n === '' ||
        [p.name, p.description, p.id, ...(p.follows ?? []).map((f) => f.name)].some((s) =>
          s.toLowerCase().includes(n),
        )),
  );
}

export type PackState = 'error' | 'added' | 'blocked' | 'ready';

/** What a gallery card offers: fix the pack, open the added profile, a reason, or "Add". */
export function packState(p: PackInfo, doc: Config | null): PackState {
  if (p.error) return 'error';
  if (p.installedAs && doc?.profiles.some((x) => x.id === p.installedAs)) return 'added';
  if (!p.installable) return 'blocked';
  return 'ready';
}

/** "Slack", "Chrome and Safari", "Chrome, Safari and Arc". */
export function followsText(p: PackInfo): string | undefined {
  const names = (p.follows ?? []).map((f) => f.name);
  if (names.length === 0) return undefined;
  if (names.length === 1) return names[0];
  return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1] ?? ''}`;
}

const NAMED: Readonly<Record<string, string>> = {
  cmd: '⌘',
  command: '⌘',
  meta: '⌘',
  shift: '⇧',
  ctrl: '⌃',
  control: '⌃',
  opt: '⌥',
  alt: '⌥',
  option: '⌥',
  escape: 'Esc',
  esc: 'Esc',
  return: '↩',
  enter: '⌤',
  tab: '⇥',
  space: 'Space',
  delete: '⌫',
  backspace: '⌫',
  left: '←',
  right: '→',
  up: '↑',
  down: '↓',
  leftbracket: '[',
  rightbracket: ']',
  grave: '`',
  comma: ',',
  period: '.',
  slash: '/',
  backslash: '\\',
  minus: '-',
  equal: '=',
  semicolon: ';',
  quote: "'",
  pageup: 'Page Up',
  pagedown: 'Page Down',
};

/** `cmd+shift+a` as `⌘⇧A`; named keys get their symbol. */
export function prettyChord(chord: string): string {
  const parts = chord.toLowerCase().split('+');
  if (chord.endsWith('++')) parts.splice(-2, 2, '+');
  return parts
    .map((p) => NAMED[p] ?? (p.length === 1 ? p.toUpperCase() : p.toUpperCase()))
    .join('');
}

/** One line for a palette card: the chord, the URL host, the control. */
export function describePackKey(k: PackKey): string {
  const w = k.with ?? {};
  switch (k.do) {
    case 'core.hotkey': {
      const keys = w['keys'];
      const list = Array.isArray(keys) ? keys.map(String) : [String(keys ?? '')];
      return list.map(prettyChord).join(' then ');
    }
    case 'core.url': {
      const u = String(w['url'] ?? '');
      try {
        return `Opens ${new URL(/^[a-z]+:/i.test(u) ? u : `https://${u}`).host || u}`;
      } catch {
        return `Opens ${u}`;
      }
    }
    case 'core.launch':
      return 'Opens the app';
    case 'core.nav':
      if (w['back'] === true) return 'Goes back';
      if (w['home'] === true) return 'Goes home';
      return `Opens ${String(w['profile'] ?? w['page'] ?? 'a page')}`;
    case 'core.media':
      return `Media: ${String(w['control'] ?? 'playPause').replace('playPause', 'play / pause')}`;
    case 'core.volume': {
      const d = w['delta'];
      if (typeof d === 'number') return `Volume ${d > 0 ? '+' : ''}${d}`;
      return w['toggleMute'] ? 'Toggle mute' : 'Volume';
    }
    default:
      return k.tile ? 'A live widget' : (k.do ?? '');
  }
}

/** A pack's single key as a palette entry; the key itself travels as the drag's `preset`. */
export function packEntry(pack: CatalogPack, k: CatalogPack['keys'][number]): CatalogEntry {
  const tone = k.key.face?.tone ?? pack.tone;
  return {
    id: `pack:${pack.id}/${k.id}`,
    title: k.title,
    description: describePackKey(k.key),
    icon: k.key.face?.icon ?? (k.key.tile ? 'lucide:layout-dashboard' : 'lucide:command'),
    paramsSchema: {},
    ...(tone ? { defaultFace: { tone } } : {}),
  };
}

export interface PackGroup {
  readonly pack: CatalogPack;
  readonly items: readonly { readonly entry: CatalogEntry; readonly key: PackKey }[];
  /** Plugins the keys need that the daemon has not loaded. */
  readonly missing: readonly string[];
}

/** One palette group per pack (Actions tab), filtered by the search text. */
export function packGroups(catalog: Catalog | null, q: string): PackGroup[] {
  if (!catalog?.packs) return [];
  const n = q.trim().toLowerCase();
  const loaded = new Set(catalog.plugins.filter((p) => p.status === 'ok').map((p) => p.id));
  const out: PackGroup[] = [];
  for (const pack of catalog.packs) {
    const packHit = n !== '' && pack.name.toLowerCase().includes(n);
    const items = pack.keys
      .map((k) => ({ entry: packEntry(pack, k), key: k.key }))
      .filter(
        ({ entry }) =>
          n === '' ||
          packHit ||
          [entry.title, entry.description ?? ''].some((s) => s.toLowerCase().includes(n)),
      );
    if (items.length === 0) continue;
    out.push({ pack, items, missing: (pack.plugins ?? []).filter((p) => !loaded.has(p)) });
  }
  return out;
}

export const presetKind = (k: PackKey): EntryKind => (k.tile !== undefined ? 'tile' : 'action');

/** The key a dropped pack key becomes: a fresh id on that page, placed at `at`, 1 x 1. */
export function keyFromPreset(
  doc: Config,
  ref: PageRef,
  preset: PackKey,
  at: [number, number],
): KeyDef {
  const key = { ...structuredClone(preset), id: uniqueKeyId(doc, ref, preset.id), at } as KeyDef;
  delete key.span;
  return key;
}
