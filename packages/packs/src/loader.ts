// Finding packs: the built-in ones shipped in this package and the user's own under
// `<config home>/packs/<id>/`. A user pack with the same id replaces the built-in one.
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseDocument } from 'yaml';
import { PACK_CATEGORIES, PackError, parsePack, type PackDef } from './format.js';

export type PackSource = 'builtin' | 'user';

/** One folder that looked like a pack. `pack` is set when it is valid, `error` otherwise. */
export interface PackRecord {
  readonly id: string;
  readonly dir: string;
  readonly source: PackSource;
  readonly pack?: PackDef;
  readonly error?: string;
  /** Best-effort fields for listing a pack that failed validation. */
  readonly name: string;
  readonly description: string;
  readonly icon?: string;
  /** Absolute path of `icon.png` when the folder has one. */
  readonly iconFile?: string;
}

/** `packages/packs/packs`, resolved from this file. */
export const BUILTIN_PACKS_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'packs');

/** `<home>/packs`. */
export const userPacksDir = (home: string): string => join(home, 'packs');

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v !== '' ? v : undefined;
}

/** Read one pack folder. Never throws: problems come back as `error`. */
export function readPackDir(dir: string, source: PackSource): PackRecord | undefined {
  const file = join(dir, 'pack.yaml');
  if (!existsSync(file)) return undefined;
  const folder = dir.split(/[/\\]/).pop() ?? dir;
  const png = join(dir, 'icon.png');
  const iconFile = existsSync(png) ? png : undefined;
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch (e) {
    return {
      id: folder,
      dir,
      source,
      error: `cannot read pack.yaml: ${e instanceof Error ? e.message : String(e)}`,
      name: folder,
      description: '',
      ...(iconFile ? { iconFile } : {}),
    };
  }
  try {
    const pack = parsePack(text);
    return {
      id: pack.id,
      dir,
      source,
      pack,
      name: pack.name,
      description: pack.description,
      icon: pack.icon,
      ...(iconFile ? { iconFile } : {}),
    };
  } catch (e) {
    let raw: Record<string, unknown> = {};
    try {
      const v: unknown = parseDocument(text).toJS();
      if (typeof v === 'object' && v !== null) raw = v as Record<string, unknown>;
    } catch {
      // keep the folder name
    }
    const icon = str(raw['icon']);
    return {
      id: str(raw['id']) ?? folder,
      dir,
      source,
      error: e instanceof PackError ? e.message : `unexpected: ${String(e)}`,
      name: str(raw['name']) ?? folder,
      description: str(raw['description']) ?? '',
      ...(icon ? { icon } : {}),
      ...(iconFile ? { iconFile } : {}),
    };
  }
}

function scan(root: string | undefined, source: PackSource): PackRecord[] {
  if (!root || !existsSync(root)) return [];
  const out: PackRecord[] = [];
  let names: string[];
  try {
    names = readdirSync(root).sort();
  } catch {
    return [];
  }
  for (const name of names) {
    if (name.startsWith('.')) continue;
    const dir = join(root, name);
    try {
      if (!statSync(dir).isDirectory()) continue;
    } catch {
      continue;
    }
    const rec = readPackDir(dir, source);
    if (rec) out.push(rec);
  }
  return out;
}

export interface PackDirs {
  readonly builtin?: string;
  readonly user?: string;
}

const categoryRank = (r: PackRecord): number =>
  PACK_CATEGORIES.indexOf(r.pack?.category ?? 'other');

/**
 * All packs, by category (communication, media, productivity, dev, system, other) and then by
 * name; a user pack replaces the built-in pack with its id.
 */
export function loadPacks(dirs: PackDirs = {}): PackRecord[] {
  const byId = new Map<string, PackRecord>();
  for (const rec of scan(dirs.builtin ?? BUILTIN_PACKS_DIR, 'builtin')) byId.set(rec.id, rec);
  for (const rec of scan(dirs.user, 'user')) byId.set(rec.id, rec);
  return [...byId.values()].sort(
    (a, b) =>
      categoryRank(a) - categoryRank(b) ||
      a.name.localeCompare(b.name, 'en', { sensitivity: 'base' }) ||
      (a.id < b.id ? -1 : 1),
  );
}
