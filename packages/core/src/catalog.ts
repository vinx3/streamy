// What the editor palette and forms are built from (docs/editor-spec.md 2.3): the plugin catalog
// with JSON Schema derived from each action's and tile's zod params, the installed-app list and
// the icon search.
import { PLATE_STYLES } from '@streamy/config';
import { lucideNames } from '@streamy/render';
import type { AppInfo, Theme } from '@streamy/types';
import { z } from 'zod';
import type { PluginHost } from './plugins.js';

export type JsonSchema = Record<string, unknown>;

export interface CatalogEntry {
  id: string;
  title: string;
  description?: string;
  icon?: string;
  paramsSchema: JsonSchema;
  defaultFace?: { icon?: string; label?: string; tone?: string };
}

export interface Catalog {
  plugins: {
    id: string;
    name: string;
    status: 'ok' | 'error';
    error?: string;
    actions: CatalogEntry[];
    tiles: CatalogEntry[];
  }[];
  tones: { id: string; hex: string }[];
  plateStyles: string[];
  grids: { cols: number; rows: number }[];
}

/**
 * Field hints. Plugin authors tag a zod schema with `.meta({ 'x-streamy-field': <hint> })` (the
 * `field.*` helpers of @streamy/sdk do), plus `x-streamy-multiline` / `x-streamy-template`
 * booleans on text. The JSON Schema served to the editor carries one `x-streamy` string per
 * property instead: `app | hotkey | icon | multiline | template | steps` (plus `color | file`
 * for fields the editor may treat as plain text). Multiline wins over template when both are
 * set; `x-streamy-template: true` is kept so the form can still show the template hint.
 * A union with a hotkey branch (a chord or a list of chords) is served as the hotkey string;
 * the list form stays valid in YAML and is checked by the daemon.
 */
function normalise(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(normalise);
  if (typeof node !== 'object' || node === null) return node;
  let n = { ...(node as Record<string, unknown>) };
  const anyOf = n['anyOf'];
  if (Array.isArray(anyOf)) {
    const hot = anyOf.find(
      (b): b is Record<string, unknown> =>
        typeof b === 'object' && b !== null && b['x-streamy-field'] === 'hotkey',
    );
    if (hot) {
      n = { ...n, ...hot };
      delete n['anyOf'];
    }
  }
  const field = n['x-streamy-field'];
  const multiline = n['x-streamy-multiline'] === true;
  const template = n['x-streamy-template'] === true;
  delete n['x-streamy-field'];
  delete n['x-streamy-multiline'];
  delete n['x-streamy-template'];
  if (typeof field === 'string') {
    const hint = field === 'text' ? (multiline ? 'multiline' : template ? 'template' : '') : field;
    if (hint) n['x-streamy'] = hint;
    if (template && hint === 'multiline') n['x-streamy-template'] = true;
    if (hint === 'steps') {
      const items = n['items'];
      const empty = typeof items !== 'object' || items === null || Object.keys(items).length === 0;
      if (empty) {
        n['items'] = {
          type: 'object',
          description: 'One step: { do, with } | { delay } | { nav } | { if, then, else }',
        };
      }
    }
  }
  for (const [k, v] of Object.entries(n)) {
    if (k === 'properties' && typeof v === 'object' && v !== null) {
      n[k] = Object.fromEntries(Object.entries(v).map(([pk, pv]) => [pk, normalise(pv)]));
    } else if (k === 'items' || k === 'anyOf' || k === 'oneOf' || k === 'allOf') {
      n[k] = normalise(v);
    } else if (k === 'additionalProperties' && typeof v === 'object') {
      n[k] = normalise(v);
    }
  }
  return n;
}

export function paramsJsonSchema(params: z.ZodType): JsonSchema {
  try {
    const raw = z.toJSONSchema(params, { io: 'input', unrepresentable: 'any' }) as JsonSchema;
    const out = normalise(raw) as JsonSchema;
    delete out['$schema'];
    return out;
  } catch {
    // a plugin built with another zod copy, or a schema with no JSON form
    return { type: 'object' };
  }
}

const GRIDS: { cols: number; rows: number }[] = [];
for (let cols = 2; cols <= 4; cols++)
  for (let rows = 2; rows <= 4; rows++) GRIDS.push({ cols, rows });

export function buildCatalog(host: PluginHost, theme: Theme): Catalog {
  const plugins: Catalog['plugins'] = host.status.map((st) => {
    const actions: CatalogEntry[] = [];
    const tiles: CatalogEntry[] = [];
    for (const [id, reg] of host.actions) {
      if (reg.plugin !== st.id) continue;
      const d = reg.def;
      actions.push({
        id,
        title: d.title,
        ...(d.description ? { description: d.description } : {}),
        ...(d.icon ? { icon: d.icon } : {}),
        paramsSchema: paramsJsonSchema(d.params),
        defaultFace: { ...(d.icon ? { icon: d.icon } : {}), label: d.title },
      });
    }
    for (const [id, reg] of host.tiles) {
      if (reg.plugin !== st.id) continue;
      const d = reg.def;
      tiles.push({
        id,
        title: d.title,
        ...(d.description ? { description: d.description } : {}),
        ...(d.icon ? { icon: d.icon } : {}),
        paramsSchema: paramsJsonSchema(d.params),
      });
    }
    const failed = st.status !== 'ok';
    return {
      id: st.id,
      name: st.name,
      status: failed ? 'error' : 'ok',
      ...(failed ? { error: st.error ?? 'suspended after repeated failures' } : {}),
      actions,
      tiles,
    };
  });
  return {
    plugins,
    tones: Object.entries(theme.tones).map(([id, hex]) => ({ id, hex })),
    plateStyles: [...PLATE_STYLES],
    grids: GRIDS,
  };
}

// ---------------------------------------------------------------------------------------------
// Apps and icons

/** Installed apps, sorted by name; the (slow) lookup is kept for a minute. */
export class AppList {
  private cache: { at: number; apps: AppInfo[] } | undefined;

  constructor(private readonly source: () => Promise<readonly AppInfo[]>) {}

  /** Forget the cached list (tests change the fake app list). */
  invalidate(): void {
    this.cache = undefined;
  }

  async get(): Promise<AppInfo[]> {
    if (this.cache && Date.now() - this.cache.at < 60_000) return this.cache.apps;
    const raw = await this.source();
    const apps = [...raw].sort(
      (a, b) =>
        a.name.localeCompare(b.name, 'en', { sensitivity: 'base' }) ||
        a.bundleId.localeCompare(b.bundleId),
    );
    this.cache = { at: Date.now(), apps };
    return apps;
  }
}

export interface IconItem {
  ref: string;
  name: string;
}

/** Prefix matches first, then substring matches; `arrow left` finds `arrow-left`. */
function rank(items: readonly IconItem[], q: string): IconItem[] {
  const needle = q.trim().toLowerCase().replace(/\s+/g, '-');
  if (needle === '') return [...items];
  const starts: IconItem[] = [];
  const has: IconItem[] = [];
  for (const it of items) {
    const n = it.name.toLowerCase().replace(/\s+/g, '-');
    if (n.startsWith(needle)) starts.push(it);
    else if (n.includes(needle) || it.ref.toLowerCase().includes(needle)) has.push(it);
  }
  return [...starts, ...has];
}

export function searchIcons(
  set: 'lucide' | 'apps',
  q: string,
  limit: number,
  offset: number,
  apps: readonly AppInfo[],
): { total: number; items: IconItem[] } {
  const all: IconItem[] =
    set === 'lucide'
      ? lucideNames().map((name) => ({ ref: `lucide:${name}`, name }))
      : apps.map((a) => ({ ref: `app:${a.bundleId}`, name: a.name }));
  const hits = rank(all, q);
  return { total: hits.length, items: hits.slice(offset, offset + limit) };
}
