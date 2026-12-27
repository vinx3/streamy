// How the palette groups and describes catalog entries. Core entries get friendly categories and
// one-line blurbs; every other plugin becomes one group named after the plugin.
import type { Catalog, CatalogEntry } from '../api/types.js';
import type { EntryKind } from './keys.js';

export type CategoryId = 'apps' | 'media' | 'productivity' | 'device' | 'more';

export interface PaletteGroup {
  readonly id: string;
  readonly title: string;
  /** A lucide icon name for the group header (see components/Palette.tsx). */
  readonly icon: CategoryId | 'plugin';
  readonly entries: readonly CatalogEntry[];
  /** Set when the plugin failed to load: shown as a dim note instead of cards. */
  readonly error?: string;
}

const CORE_CATEGORY: Readonly<Record<string, CategoryId>> = {
  'core.launch': 'apps',
  'core.url': 'apps',
  'core.hotkey': 'apps',
  'core.type': 'apps',
  'core.shell': 'apps',
  'core.app': 'apps',
  'core.stats': 'apps',
  'core.media': 'media',
  'core.volume': 'media',
  'core.multi': 'productivity',
  'core.clock': 'productivity',
  'core.pomodoro': 'productivity',
  'core.nav': 'device',
  'core.brightness': 'device',
};

const CATEGORY_TITLE: Readonly<Record<CategoryId, string>> = {
  apps: 'Apps & system',
  media: 'Media',
  productivity: 'Productivity',
  device: 'Device',
  more: 'More from Core',
};

const ORDER: readonly CategoryId[] = ['apps', 'media', 'productivity', 'device', 'more'];

/** Short descriptions for core entries whose catalog entry has none. */
const BLURB: Readonly<Record<string, string>> = {
  'action:core.launch': 'Open an app, or bring it to the front.',
  'action:core.url': 'Open a web page, optionally in a chosen browser.',
  'action:core.hotkey': 'Press a key chord, like cmd+shift+p.',
  'action:core.type': 'Type a piece of text into the frontmost app.',
  'action:core.shell': 'Run a shell command on this Mac.',
  'action:core.media': 'Play, pause or skip whatever is playing.',
  'action:core.volume': 'Step the volume or toggle mute.',
  'action:core.multi': 'Run several steps in order, with delays.',
  'action:core.nav': 'Go to another page, back, or home.',
  'action:core.brightness': 'Dim or brighten the deck itself.',
  'tile:core.app': 'An app icon that shows when it is running.',
  'tile:core.clock': 'The time, large and always current.',
  'tile:core.pomodoro': 'A focus timer with work and rest rounds.',
  'tile:core.stats': 'CPU, memory, battery or network, with history.',
  'tile:core.media': 'Now playing, with a play / pause control.',
  'tile:core.volume': 'Current volume as a meter; press to change it.',
  'tile:core.brightness': 'Deck brightness with a quick step.',
};

export function blurbOf(kind: EntryKind, e: CatalogEntry): string {
  return e.description ?? BLURB[`${kind}:${e.id}`] ?? `From the ${e.id.split('.')[0]} plugin.`;
}

export function matches(e: CatalogEntry, kind: EntryKind, q: string): boolean {
  const n = q.trim().toLowerCase();
  if (n === '') return true;
  return [e.title, e.id, blurbOf(kind, e)].some((s) => s.toLowerCase().includes(n));
}

export function paletteGroups(catalog: Catalog | null, kind: EntryKind, q: string): PaletteGroup[] {
  if (!catalog) return [];
  const out: PaletteGroup[] = [];
  const core = catalog.plugins.find((p) => p.id === 'core');
  if (core) {
    const list = kind === 'action' ? core.actions : core.tiles;
    for (const cat of ORDER) {
      const entries = list.filter(
        (e) => (CORE_CATEGORY[e.id] ?? 'more') === cat && matches(e, kind, q),
      );
      if (entries.length > 0) {
        out.push({ id: `core:${cat}`, title: CATEGORY_TITLE[cat], icon: cat, entries });
      }
    }
  }
  for (const p of catalog.plugins) {
    if (p.id === 'core') continue;
    const entries = (kind === 'action' ? p.actions : p.tiles).filter((e) => matches(e, kind, q));
    if (p.status === 'error') {
      out.push({
        id: p.id,
        title: p.name,
        icon: 'plugin',
        entries: [],
        error: p.error ?? 'This plugin failed to load.',
      });
    } else if (entries.length > 0) {
      out.push({ id: p.id, title: p.name, icon: 'plugin', entries });
    }
  }
  return out;
}

/** The icon chip tint of an entry: its default tone, else its category's. */
export function chipTone(e: CatalogEntry): string {
  if (e.defaultFace?.tone) return e.defaultFace.tone;
  switch (CORE_CATEGORY[e.id]) {
    case 'apps':
      return 'azure';
    case 'media':
      return 'orchid';
    case 'productivity':
      return 'amber';
    case 'device':
      return 'mint';
    default:
      return 'violet';
  }
}
