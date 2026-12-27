// Installing a pack: append its profile to streamy.yaml as an ordinary profile. Nothing stays
// linked to the pack; the only trace is a `# from pack <id>` comment above the profile.
import type { Config } from '@streamy/config';
import type { Json, JsonObject } from '@streamy/types';
import { isMap, isSeq, type Document } from 'yaml';
import type { PackDef } from './format.js';

export interface InstallOptions {
  /** Keep the profile's `when` rules (show it while the app is frontmost). Default true. */
  readonly followApp?: boolean;
  /**
   * Installed bundle ids. When given, `when: [{ app }]` rules for apps that are not installed
   * are dropped (the Browser pack follows whichever browsers exist here).
   */
  readonly installedApps?: ReadonlySet<string>;
  /**
   * Also add a key that opens the new profile. Default: true when the installed profile has
   * no `when` rule (nothing would ever show it), else false.
   */
  readonly addShortcut?: boolean;
  /** Where that key goes. Default: the first page of the first profile (the default one). */
  readonly shortcutAt?: { readonly profile: string; readonly page: string };
}

/** The launcher key and where it goes (indexes into `profiles` and that profile's `pages`). */
export interface ShortcutPlan {
  readonly profile: string;
  readonly page: string;
  readonly pi: number;
  readonly gi: number;
  readonly key: JsonObject & { readonly id: string; readonly at: [number, number] };
}

export interface InstallPlan {
  readonly profileId: string;
  readonly profile: JsonObject;
  readonly addPlugins: readonly string[];
  /** The launcher key, or null when none is wanted or no cell is free. */
  readonly shortcut: ShortcutPlan | null;
  /** Why there is no launcher key although one was wanted. */
  readonly shortcutNote?: string;
}

/** The first free cell of a page, row by row, or undefined when the page is full. */
export function firstFreeCell(
  keys: readonly { at: readonly [number, number]; span?: readonly [number, number] }[],
  cols: number,
  rows: number,
): [number, number] | undefined {
  const taken = new Set<string>();
  for (const k of keys) {
    const [sc, sr] = k.span ?? [1, 1];
    for (let y = k.at[1]; y < k.at[1] + sr; y++) {
      for (let x = k.at[0]; x < k.at[0] + sc; x++) taken.add(`${x},${y}`);
    }
  }
  for (let y = 0; y < rows; y++) {
    for (let x = 0; x < cols; x++) if (!taken.has(`${x},${y}`)) return [x, y];
  }
  return undefined;
}

/**
 * The launcher key for a new profile. With `app` (the pack follows that app) it is a `core.app`
 * tile that focuses the app, and auto-switching then shows the profile; otherwise `core.nav` to
 * its first page, face from the pack.
 */
export function planShortcut(
  config: Config,
  pack: PackDef,
  profileId: string,
  at?: { readonly profile: string; readonly page: string },
  app?: string,
): { shortcut: ShortcutPlan } | { note: string } {
  const label = pack.profile.name;
  const fallback = `add an "Open ${label}" key from the palette`;
  const pi = at
    ? config.profiles.findIndex((p) => p.id === at.profile)
    : config.profiles.length > 0
      ? 0
      : -1;
  const target = config.profiles[pi];
  if (!target) return { note: `No profile "${at?.profile ?? ''}"; ${fallback}` };
  const start = at ? target.pages.findIndex((g) => g.id === at.page) : 0;
  if (start < 0) return { note: `No page "${at?.page ?? ''}" in ${target.name}; ${fallback}` };
  const firstPage = pack.profile.pages[0]?.id ?? 'main';
  for (let gi = start; gi < target.pages.length; gi++) {
    const page = target.pages[gi];
    if (!page) continue;
    const [cols, rows] = page.grid ?? target.grid;
    const cell = firstFreeCell(page.keys, cols, rows);
    if (!cell) continue;
    const taken = new Set(page.keys.map((k) => k.id));
    let id = `open-${profileId}`;
    for (let n = 2; taken.has(id); n++) id = `open-${profileId}-${n}`;
    const tone = pack.tone ?? pack.profile.tone;
    return {
      shortcut: {
        profile: target.id,
        page: page.id,
        pi,
        gi,
        key: {
          id,
          at: cell,
          ...(app !== undefined
            ? {
                tile: 'core.app',
                with: { app },
                ...(tone !== undefined ? { face: { tone } } : {}),
              }
            : {
                do: 'core.nav',
                with: { profile: profileId, page: firstPage },
                face: {
                  ...(pack.icon.startsWith('file:') ? {} : { icon: pack.icon }),
                  label,
                  ...(tone !== undefined ? { tone } : {}),
                },
              }),
        },
      },
    };
  }
  const where = target.pages[start]?.title ?? target.name;
  return { note: `No free cell on ${where}; ${fallback}` };
}

/** `slack`, then `slack-2`, `slack-3`, ... */
export function uniqueProfileId(config: Config, base: string): string {
  const taken = new Set(config.profiles.map((p) => p.id));
  if (!taken.has(base)) return base;
  for (let n = 2; ; n++) if (!taken.has(`${base}-${n}`)) return `${base}-${n}`;
}

/** What installing `pack` into `config` would add, without touching anything. */
export function planInstall(config: Config, pack: PackDef, opts: InstallOptions = {}): InstallPlan {
  const profileId = uniqueProfileId(config, pack.id);
  const src = structuredClone(pack.profileSource);
  const { when, ...rest } = src;
  let rules = Array.isArray(when) ? (when as readonly Json[]) : [];
  if (opts.installedApps) {
    const have = opts.installedApps;
    rules = rules.filter((r) => {
      const app =
        typeof r === 'object' && r !== null && !Array.isArray(r)
          ? (r as JsonObject)['app']
          : undefined;
      return typeof app !== 'string' || have.has(app);
    });
  }
  const follow = opts.followApp !== false && rules.length > 0;
  // Key order as people write it: id, name, tone, when, grid, pages, then anything else.
  const { name, tone, grid, pages, ...other } = rest;
  const profile: JsonObject = {
    id: profileId,
    ...(name !== undefined ? { name } : {}),
    ...(tone !== undefined ? { tone } : {}),
    ...(follow ? { when: rules } : {}),
    ...(grid !== undefined ? { grid } : {}),
    ...(pages !== undefined ? { pages } : {}),
    ...other,
  };
  const loaded = new Set(config.plugins);
  const addPlugins = pack.requires.plugins.filter((p) => !loaded.has(p));
  const wantShortcut = opts.addShortcut ?? !follow;
  if (!wantShortcut) return { profileId, profile, addPlugins, shortcut: null };
  const firstApp = rules
    .map((r) =>
      typeof r === 'object' && r !== null && !Array.isArray(r)
        ? (r as JsonObject)['app']
        : undefined,
    )
    .find((a): a is string => typeof a === 'string' && a.length > 0);
  const sc = planShortcut(config, pack, profileId, opts.shortcutAt, follow ? firstApp : undefined);
  return 'shortcut' in sc
    ? { profileId, profile, addPlugins, shortcut: sc.shortcut }
    : { profileId, profile, addPlugins, shortcut: null, shortcutNote: sc.note };
}

/**
 * Apply an install plan to the YAML document: the profile goes at the end of `profiles:` with
 * one flow-style line per key, and missing plugins are appended to `plugins:`.
 */
export function applyInstall(doc: Document, plan: InstallPlan, packId: string): void {
  const profiles = doc.get('profiles', true);
  if (!isSeq(profiles)) throw new Error('streamy.yaml has no profiles list');
  const node = doc.createNode(plan.profile);
  node.commentBefore = ` from pack ${packId}`;
  node.spaceBefore = true;
  const pages = node.get('pages', true);
  if (isSeq(pages)) {
    for (const page of pages.items) {
      if (!isMap(page)) continue;
      const keys = page.get('keys', true);
      if (!isSeq(keys)) continue;
      for (const k of keys.items) if (isMap(k)) k.flow = true;
    }
  }
  for (const field of ['when', 'grid']) {
    const v = node.get(field, true);
    if (isSeq(v)) v.flow = true;
  }
  profiles.items.push(node);

  if (plan.shortcut) {
    const { pi, gi, key } = plan.shortcut;
    const keys = doc.getIn(['profiles', pi, 'pages', gi, 'keys'], true);
    if (!isSeq(keys)) throw new Error('the target page has no keys list');
    const k = doc.createNode(key);
    if (isMap(k)) k.flow = true;
    keys.items.push(k);
  }

  if (plan.addPlugins.length === 0) return;
  const plugins = doc.get('plugins', true);
  if (isSeq(plugins)) {
    for (const p of plan.addPlugins) plugins.items.push(doc.createNode(p));
  } else {
    // `plugins:` defaults to [core] when it is absent.
    const list = doc.createNode(['core', ...plan.addPlugins]);
    list.flow = true;
    doc.set('plugins', list);
  }
}
