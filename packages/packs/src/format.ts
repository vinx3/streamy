// The pack format (docs/packs-spec.md section 2): one folder with `pack.yaml` and an optional
// `icon.png`. A pack is data a user may install from a stranger, so validation is strict: the
// profile must pass the same schema as a profile in streamy.yaml, and nothing in it may run a
// shell command, load plugin code or read files.
import {
  ConfigSchema,
  IconRefSchema,
  KeyDefSchema,
  ToneSchema,
  formatPath,
  type KeyDef,
  type ProfileDef,
} from '@streamy/config';
import type { Json, JsonObject } from '@streamy/types';
import { parseDocument } from 'yaml';
import { z } from 'zod';

export const PACK_CATEGORIES = [
  'communication',
  'media',
  'productivity',
  'dev',
  'system',
  'other',
] as const;
export type PackCategory = (typeof PACK_CATEGORIES)[number];

/** Actions a pack may never use: they run code on the Mac (spec 2, "Rules"). */
export const FORBIDDEN_ACTIONS: ReadonlySet<string> = new Set(['core.shell']);

const PACK_ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const PLUGIN_ID = /^[a-z][a-z0-9-]*$/;

/** A copy of `o` without `keys`. */
export function without<T extends object, K extends keyof T>(o: T, ...keys: K[]): Omit<T, K> {
  const out: Partial<T> = { ...o };
  for (const k of keys) delete out[k];
  return out as Omit<T, K>;
}

const isObject = (v: unknown): v is JsonObject =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

const PackFileSchema = z.strictObject({
  pack: z.literal(1, { message: 'pack: 1 is the only format version' }),
  id: z.string().regex(PACK_ID, 'Use lowercase letters, digits and "-" (kebab-case)'),
  name: z.string().min(1),
  description: z.string().default(''),
  icon: IconRefSchema,
  tone: ToneSchema.optional(),
  category: z.enum(PACK_CATEGORIES).default('other'),
  requires: z
    .strictObject({
      apps: z.array(z.string().min(1)).default([]),
      plugins: z
        .array(z.string().regex(PLUGIN_ID, 'A plugin id like "calendar"; packs cannot load files'))
        .default([]),
    })
    .default({ apps: [], plugins: [] }),
  profile: z.custom<JsonObject>(isObject, { message: 'Expected a profile object' }),
  keys: z.array(z.custom<JsonObject>(isObject, { message: 'Expected a key object' })).default([]),
  notes: z.string().optional(),
});

/** A single key offered in the palette: a normal key definition without a place. */
export type PackKey = Omit<KeyDef, 'at'> & { readonly id: string };

export interface PackExtraKey {
  readonly id: string;
  readonly title: string;
  readonly key: PackKey;
}

/** The profile body of a pack: a profile without its id (the installer picks one). */
export type PackProfile = Omit<ProfileDef, 'id'>;

export interface PackDef {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly icon: string;
  readonly tone?: string;
  readonly category: PackCategory;
  readonly requires: { readonly apps: readonly string[]; readonly plugins: readonly string[] };
  readonly profile: PackProfile;
  /** The profile exactly as written in pack.yaml (what the installer copies). */
  readonly profileSource: JsonObject;
  readonly keys: readonly PackExtraKey[];
  readonly notes?: string;
}

export class PackError extends Error {}

/** Every `do:` reachable from a value: keys, gesture steps and nested multi-action steps. */
export function actionsIn(v: Json | undefined, out: string[] = []): string[] {
  if (Array.isArray(v)) {
    for (const x of v as readonly Json[]) actionsIn(x, out);
  } else if (isObject(v)) {
    if (typeof v['do'] === 'string') out.push(v['do']);
    for (const x of Object.values(v)) actionsIn(x, out);
  }
  return out;
}

/** Plugin ids of every action and tile a key uses. */
function pluginsOf(key: JsonObject): string[] {
  const ids = actionsIn(key);
  if (typeof key['tile'] === 'string') ids.push(key['tile']);
  return ids.map((id) => id.split('.')[0] ?? id);
}

/** `file:` refs and `face.image` would read files from the user's disk; packs carry none. */
function fileRefIssue(v: Json | undefined, path: string): string | undefined {
  if (typeof v === 'string') {
    return v.startsWith('file:') ? `${path}: packs cannot reference files ("${v}")` : undefined;
  }
  if (Array.isArray(v)) {
    for (let i = 0; i < v.length; i++) {
      const bad = fileRefIssue((v as readonly Json[])[i], `${path}[${i}]`);
      if (bad) return bad;
    }
  } else if (isObject(v)) {
    for (const [k, x] of Object.entries(v)) {
      if (k === 'image' && x !== undefined) return `${path}.image: packs cannot reference files`;
      const bad = fileRefIssue(x, `${path}.${k}`);
      if (bad) return bad;
    }
  }
  return undefined;
}

function checkKeyRules(
  key: JsonObject,
  where: string,
  allowedPlugins: ReadonlySet<string>,
): string | undefined {
  for (const a of actionsIn(key)) {
    if (FORBIDDEN_ACTIONS.has(a)) return `${where}: packs cannot run shell commands (${a})`;
  }
  for (const p of pluginsOf(key)) {
    if (!allowedPlugins.has(p)) {
      return `${where}: uses plugin "${p}", which is not listed in requires.plugins`;
    }
  }
  if (typeof key['id'] !== 'string' || key['id'] === '') return `${where}: every key needs an id`;
  return fileRefIssue(key, where);
}

/** Validate a parsed pack.yaml value. Throws `PackError` with the first problem. */
export function validatePack(raw: unknown): PackDef {
  const r = PackFileSchema.safeParse(raw);
  if (!r.success) {
    const i = r.error.issues[0];
    throw new PackError(i ? `${formatPath(i.path)}: ${i.message}` : 'Invalid pack');
  }
  const p = r.data;
  const plugins = new Set(['core', ...p.requires.plugins]);

  const body = without(p.profile, 'id');
  const pages = Array.isArray(body['pages']) ? (body['pages'] as readonly Json[]) : [];
  pages.forEach((page, gi) => {
    const keys = isObject(page) && Array.isArray(page['keys']) ? page['keys'] : [];
    (keys as readonly Json[]).forEach((k, ki) => {
      if (!isObject(k)) return;
      const bad = checkKeyRules(k, `profile.pages[${gi}].keys[${ki}]`, plugins);
      if (bad) throw new PackError(bad);
    });
  });
  const bad = fileRefIssue(body, 'profile');
  if (bad) throw new PackError(bad);

  // The profile body must pass the same schema as a profile in streamy.yaml (fit, overlaps,
  // expressions and all), with the pack's plugins listed.
  const probe = ConfigSchema.safeParse({
    version: 1,
    plugins: [...plugins],
    profiles: [{ id: p.id, ...body }],
  });
  if (!probe.success) {
    const i = probe.error.issues[0];
    const path = i ? formatPath(i.path).replace(/^profiles\[0\]/, 'profile') : 'profile';
    throw new PackError(`${path}: ${i?.message ?? 'invalid profile'}`);
  }
  const profile = probe.data.profiles[0];
  if (!profile) throw new PackError('profile: missing');
  const profileBody = without(profile, 'id');
  // A profile no app rule shows is reached by a key; every page needs a way back out.
  if (!profile.when || profile.when.length === 0) {
    profile.pages.forEach((g, gi) => {
      if (!g.keys.some(isWayBack)) {
        throw new PackError(
          `profile.pages[${gi}]: a pack with no "when" rule needs a back or home key on every ` +
            'page ({ do: core.nav, with: { back: true } })',
        );
      }
    });
  }

  const seen = new Set<string>();
  const keys: PackExtraKey[] = p.keys.map((k, i) => {
    const where = `keys[${i}]`;
    const { title, ...rest } = k;
    if (typeof title !== 'string' || title === '') throw new PackError(`${where}.title: required`);
    if ('at' in rest) throw new PackError(`${where}.at: palette keys have no place`);
    const rule = checkKeyRules(rest, where, plugins);
    if (rule) throw new PackError(rule);
    const kr = KeyDefSchema.safeParse({ ...rest, at: [0, 0] });
    if (!kr.success) {
      const issue = kr.error.issues[0];
      throw new PackError(`${where}.${formatPath(issue?.path ?? [])}: ${issue?.message ?? ''}`);
    }
    const id = String(rest['id']);
    if (seen.has(id)) throw new PackError(`${where}.id: duplicate key id "${id}"`);
    seen.add(id);
    const key = without(kr.data, 'at');
    return { id, title, key: { ...key, id } };
  });

  return {
    id: p.id,
    name: p.name,
    description: p.description,
    icon: p.icon,
    ...(p.tone !== undefined ? { tone: p.tone } : {}),
    category: p.category,
    requires: { apps: p.requires.apps, plugins: p.requires.plugins },
    profile: profileBody,
    profileSource: body,
    keys,
    ...(p.notes !== undefined ? { notes: p.notes } : {}),
  };
}

/** A key that leaves the page: `core.nav` with `back` or `home`, as its action or tap step. */
export function isWayBack(k: KeyDef): boolean {
  if (k.do === 'core.nav' && (k.with?.['back'] === true || k.with?.['home'] === true)) return true;
  const tap = k.on?.tap;
  const steps = Array.isArray(tap) ? tap : tap ? [tap] : [];
  return steps.some((st) => {
    const o = st as unknown as Record<string, unknown>;
    if (o['nav'] === 'back' || o['nav'] === 'home') return true;
    const w = o['with'] as Record<string, unknown> | undefined;
    return o['do'] === 'core.nav' && (w?.['back'] === true || w?.['home'] === true);
  });
}

/** Parse and validate pack.yaml text. */
export function parsePack(text: string): PackDef {
  const doc = parseDocument(text);
  if (doc.errors.length > 0) {
    const e = doc.errors[0];
    const line = e?.linePos?.[0]?.line;
    throw new PackError(
      `YAML${line ? ` line ${line}` : ''}: ${(e?.message ?? '').split('\n')[0] ?? ''}`,
    );
  }
  return validatePack(doc.toJS() as unknown);
}

/** Every single key of a pack: the profile's keys (all pages) then the extra `keys`. */
export function packKeys(pack: PackDef): PackExtraKey[] {
  const out: PackExtraKey[] = [];
  const seen = new Set<string>();
  for (const page of pack.profile.pages) {
    for (const k of page.keys) {
      const key = without(k, 'at');
      const base = k.id ?? `${k.at[0]}-${k.at[1]}`;
      const id = seen.has(base) ? `${page.id}-${base}` : base;
      seen.add(id);
      out.push({ id, title: keyTitle(k), key: { ...key, id: base } });
    }
  }
  for (const k of pack.keys) {
    const id = seen.has(k.id) ? `extra-${k.id}` : k.id;
    seen.add(id);
    out.push({ ...k, id });
  }
  return out;
}

const TILE_ICONS: Readonly<Record<string, string>> = {
  'calendar.event': 'lucide:calendar-clock',
  'calendar.next': 'lucide:calendar-clock',
  'spotify.nowPlaying': 'lucide:music',
  'spotify.cover': 'lucide:disc-3',
};

/**
 * How a pack preview draws a tile whose plugin is not loaded yet (the Calendar pack before the
 * calendar plugin is on): its icon and a readable name instead of "Missing".
 */
export function placeholderFace(
  k: KeyDef,
): { icon?: `lucide:${string}`; label: string; tone?: 'neutral'; layout?: 'row' } | undefined {
  if (!k.tile) return undefined;
  const icon = TILE_ICONS[k.tile];
  const wide = (k.span?.[0] ?? 1) >= 2;
  return {
    ...(icon ? { icon: icon as `lucide:${string}` } : {}),
    label: keyTitle(k),
    tone: 'neutral',
    ...(wide ? { layout: 'row' as const } : {}),
  };
}

const TILE_TITLES: Readonly<Record<string, string>> = {
  'calendar.event': 'Agenda row',
  'calendar.next': 'Next event',
  'spotify.nowPlaying': 'Now playing',
  'spotify.cover': 'Album cover',
  'core.clock': 'Clock',
  'core.media': 'Media',
  'core.volume': 'Volume',
  'core.app': 'App',
};

function keyTitle(k: KeyDef): string {
  if (k.face?.label) return k.face.label;
  if (k.tile) {
    const base = TILE_TITLES[k.tile] ?? k.tile;
    const index = k.with?.['index'];
    return typeof index === 'number' ? `${base} ${index + 1}` : base;
  }
  return k.id ?? k.do ?? 'Key';
}
