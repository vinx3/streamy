// Edits as commands: each carries the `ConfigOp`s sent to the daemon and the ops that undo it.
// `applyOps` mirrors packages/config's YAML op semantics on the plain JSON config, so the editor
// can show an edit before the daemon has saved it.
import type { Config, ConfigOp, KeyDef } from '../api/types.js';
import type { Json } from '@streamy/types';
import { canSpan, keyIndexAt, nextFreeCell } from './grid.js';

export type Path = readonly (string | number)[];

export interface Command {
  readonly label: string;
  readonly ops: readonly ConfigOp[];
  readonly inverse: readonly ConfigOp[];
  /** Consecutive commands with the same key (typing in one field) merge into one undo step. */
  readonly coalesce?: string;
}

type Mutable = Record<string | number, unknown>;

const isContainer = (v: unknown): v is Mutable => typeof v === 'object' && v !== null;

export function getIn(root: unknown, path: Path): unknown {
  let at: unknown = root;
  for (const p of path) {
    if (!isContainer(at)) return undefined;
    at = (at as Mutable)[p];
  }
  return at;
}

export class OpError extends Error {}

function parentOf(root: unknown, path: Path): { parent: Mutable; key: string | number } {
  if (path.length === 0) throw new OpError('Empty path');
  const parent = getIn(root, path.slice(0, -1));
  if (!isContainer(parent)) throw new OpError(`No collection at ${path.slice(0, -1).join('.')}`);
  return { parent, key: path[path.length - 1] as string | number };
}

function setPath(root: Mutable, path: Path, value: unknown): void {
  let at: Mutable = root;
  for (let i = 0; i < path.length - 1; i++) {
    const p = path[i] as string | number;
    const next = at[p];
    if (!isContainer(next)) {
      const fresh: Mutable = typeof path[i + 1] === 'number' ? ([] as unknown as Mutable) : {};
      at[p] = fresh;
      at = fresh;
    } else {
      at = next;
    }
  }
  at[path[path.length - 1] as string | number] = value;
}

function removePath(root: unknown, path: Path): unknown {
  const { parent, key } = parentOf(root, path);
  if (Array.isArray(parent)) {
    if (typeof key !== 'number' || key < 0 || key >= parent.length) {
      throw new OpError(`No item ${String(key)}`);
    }
    return parent.splice(key, 1)[0];
  }
  if (!(key in parent)) throw new OpError(`Nothing at ${path.join('.')}`);
  const old = parent[key];
  delete parent[key];
  return old;
}

/** Apply ops to a copy of `doc`; the input is never mutated. Throws OpError like the daemon. */
export function applyOps<T>(doc: T, ops: readonly ConfigOp[]): T {
  const root = structuredClone(doc) as unknown as Mutable;
  for (const op of ops) {
    switch (op.op) {
      case 'set':
        if (op.path.length === 0) throw new OpError('Cannot replace the document root');
        setPath(root, op.path, structuredClone(op.value));
        break;
      case 'remove':
        removePath(root, op.path);
        break;
      case 'insert': {
        const seq = getIn(root, op.path);
        if (!Array.isArray(seq)) throw new OpError(`${op.path.join('.')} is not a list`);
        if (op.index < 0 || op.index > seq.length)
          throw new OpError(`Index ${op.index} out of range`);
        seq.splice(op.index, 0, structuredClone(op.value));
        break;
      }
      case 'move': {
        const node = getIn(root, op.from);
        if (node === undefined) throw new OpError(`Nothing at ${op.from.join('.')}`);
        removePath(root, op.from);
        const { parent, key } = parentOf(root, op.to);
        if (Array.isArray(parent)) {
          if (typeof key !== 'number') throw new OpError('Target needs a list index');
          parent.splice(Math.min(Math.max(key, 0), parent.length), 0, node);
        } else {
          parent[key] = node;
        }
        break;
      }
    }
  }
  return root as unknown as T;
}

const json = (v: unknown): Json => structuredClone(v) as Json;

export function sameValue(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/**
 * Set (or with `undefined`, remove) one value. Missing parents are created by setting the
 * shallowest missing ancestor, so undo removes exactly what was added.
 */
export function setValue(
  doc: unknown,
  path: Path,
  value: Json | undefined,
  label: string,
): Command | null {
  const old = getIn(doc, path);
  if (value === undefined) {
    if (old === undefined) return null;
    return {
      label,
      ops: [{ op: 'remove', path }],
      inverse: [{ op: 'set', path, value: json(old) }],
    };
  }
  if (old !== undefined && sameValue(old, value)) return null;
  let k = path.length - 1;
  while (k > 0 && !isContainer(getIn(doc, path.slice(0, k)))) k--;
  if (k === path.length - 1) {
    return {
      label,
      ops: [{ op: 'set', path, value }],
      inverse:
        old === undefined ? [{ op: 'remove', path }] : [{ op: 'set', path, value: json(old) }],
    };
  }
  const head = path.slice(0, k + 1);
  let nested: Json = value;
  for (let i = path.length - 1; i > k; i--) {
    const p = path[i] as string | number;
    nested = typeof p === 'number' ? [nested] : { [p]: nested };
  }
  return {
    label,
    ops: [{ op: 'set', path: head, value: nested }],
    inverse: [{ op: 'remove', path: head }],
  };
}

/** Several commands as one undo step. Inverse ops run in reverse order. */
export function combine(label: string, cmds: readonly (Command | null)[]): Command | null {
  const real = cmds.filter((c): c is Command => c !== null);
  if (real.length === 0) return null;
  return {
    label,
    ops: real.flatMap((c) => c.ops),
    inverse: [...real].reverse().flatMap((c) => c.inverse),
  };
}

export const invert = (c: Command): Command => ({
  label: c.label,
  ops: c.inverse,
  inverse: c.ops,
});

// ------------------------------------------------------------------ addressing

export interface PageRef {
  readonly pi: number;
  readonly gi: number;
}

export const pagePath = (r: PageRef): Path => ['profiles', r.pi, 'pages', r.gi];
export const keysPath = (r: PageRef): Path => [...pagePath(r), 'keys'];
export const keyPath = (r: PageRef, ki: number): Path => [...keysPath(r), ki];

export function pageOf(
  doc: Config,
  r: PageRef,
): Config['profiles'][number]['pages'][number] | undefined {
  return doc.profiles[r.pi]?.pages[r.gi];
}

export function gridOf(doc: Config, r: PageRef): [number, number] {
  const profile = doc.profiles[r.pi];
  const page = profile?.pages[r.gi];
  const g = page?.grid ?? profile?.grid ?? [3, 3];
  return [g[0], g[1]];
}

const keysOf = (doc: Config, r: PageRef): readonly KeyDef[] => pageOf(doc, r)?.keys ?? [];

/** The id a key is addressed by on the wire when it has none (`packages/core` deck). */
export const wireKeyId = (k: KeyDef): string => k.id ?? `${k.at[0]},${k.at[1]}`;

export function uniqueKeyId(doc: Config, r: PageRef, wanted: string): string {
  const taken = new Set(keysOf(doc, r).map((k) => k.id));
  const base = wanted.replace(/[^A-Za-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '') || 'key';
  if (!taken.has(base)) return base;
  for (let n = 2; ; n++) if (!taken.has(`${base}-${n}`)) return `${base}-${n}`;
}

// ------------------------------------------------------------------ key commands

export function addKey(doc: Config, r: PageRef, key: KeyDef): Command {
  const n = keysOf(doc, r).length;
  return {
    label: 'Add key',
    ops: [{ op: 'insert', path: keysPath(r), index: n, value: json(key) }],
    inverse: [{ op: 'remove', path: keyPath(r, n) }],
  };
}

export function replaceKey(doc: Config, r: PageRef, ki: number, key: KeyDef): Command | null {
  const old = keysOf(doc, r)[ki];
  if (!old) return null;
  return {
    label: 'Replace key',
    ops: [{ op: 'set', path: keyPath(r, ki), value: json(key) }],
    inverse: [{ op: 'set', path: keyPath(r, ki), value: json(old) }],
  };
}

export function deleteKey(doc: Config, r: PageRef, ki: number): Command | null {
  const old = keysOf(doc, r)[ki];
  if (!old) return null;
  return {
    label: 'Delete key',
    ops: [{ op: 'remove', path: keyPath(r, ki) }],
    inverse: [{ op: 'insert', path: keysPath(r), index: ki, value: json(old) }],
  };
}

/** Move the key at `ki` so it starts at `to`; swap when another key starts there. */
export function moveKey(
  doc: Config,
  r: PageRef,
  ki: number,
  to: readonly [number, number],
): Command | null {
  const keys = keysOf(doc, r);
  const k = keys[ki];
  if (!k) return null;
  const from = k.at;
  if (from[0] === to[0] && from[1] === to[1]) return null;
  const other = keyIndexAt(keys, to[0], to[1]);
  const moveOne = setValue(doc, [...keyPath(r, ki), 'at'], [to[0], to[1]], 'Move key');
  if (other < 0 || other === ki) return moveOne;
  return combine('Swap keys', [
    moveOne,
    setValue(doc, [...keyPath(r, other), 'at'], [from[0], from[1]], 'Swap keys'),
  ]);
}

/**
 * Resize a key to `span` (snapped cells). 1 x 1 removes `span`. Null when the size is unchanged,
 * leaves the grid or would cover another key.
 */
export function resizeKey(
  doc: Config,
  r: PageRef,
  ki: number,
  span: readonly [number, number],
): Command | null {
  const keys = keysOf(doc, r);
  const k = keys[ki];
  if (!k) return null;
  const [cols, rows] = gridOf(doc, r);
  if (!canSpan(keys, ki, k.at, span, cols, rows)) return null;
  const one = span[0] === 1 && span[1] === 1;
  const cmd = setValue(
    doc,
    [...keyPath(r, ki), 'span'],
    one ? undefined : [span[0], span[1]],
    'Resize key',
  );
  return cmd;
}

export function duplicateKey(doc: Config, r: PageRef, ki: number): Command | null {
  const keys = keysOf(doc, r);
  const k = keys[ki];
  if (!k) return null;
  const [cols, rows] = gridOf(doc, r);
  const at = nextFreeCell(keys, cols, rows, k.at);
  if (!at) return null;
  const copy: KeyDef = { ...structuredClone(k), at };
  delete copy.span;
  if (k.id !== undefined) copy.id = uniqueKeyId(doc, r, k.id);
  return { ...addKey(doc, r, copy), label: 'Duplicate key' };
}

/** Set (or clear with `undefined`) a field of the key's face. Empty strings clear. */
export function setFace(
  doc: Config,
  r: PageRef,
  ki: number,
  field: 'icon' | 'label' | 'tone' | 'plate' | 'layout',
  value: string | undefined,
): Command | null {
  const v = value === '' ? undefined : value;
  return setValue(doc, [...keyPath(r, ki), 'face', field], v, `Edit ${field}`);
}

// ------------------------------------------------------------------ page and profile commands

export function movePage(pi: number, from: number, to: number): Command | null {
  if (from === to) return null;
  const base = ['profiles', pi, 'pages'];
  return {
    label: 'Reorder pages',
    ops: [{ op: 'move', from: [...base, from], to: [...base, to] }],
    inverse: [{ op: 'move', from: [...base, to], to: [...base, from] }],
  };
}

export function addPage(doc: Config, pi: number, id: string, title: string): Command | null {
  const profile = doc.profiles[pi];
  if (!profile) return null;
  const n = profile.pages.length;
  return {
    label: 'Add page',
    ops: [
      { op: 'insert', path: ['profiles', pi, 'pages'], index: n, value: { id, title, keys: [] } },
    ],
    inverse: [{ op: 'remove', path: ['profiles', pi, 'pages', n] }],
  };
}

export function deletePage(doc: Config, r: PageRef): Command | null {
  const profile = doc.profiles[r.pi];
  const page = profile?.pages[r.gi];
  if (!profile || !page || profile.pages.length < 2) return null;
  return {
    label: 'Delete page',
    ops: [{ op: 'remove', path: pagePath(r) }],
    inverse: [{ op: 'insert', path: ['profiles', r.pi, 'pages'], index: r.gi, value: json(page) }],
  };
}

export function addProfile(doc: Config, id: string, name: string): Command {
  const n = doc.profiles.length;
  const grid = doc.profiles[0]?.grid ?? [3, 3];
  const value: Json = {
    id,
    name,
    grid: [grid[0], grid[1]],
    pages: [{ id: 'main', title: name, keys: [] }],
  };
  return {
    label: 'Add profile',
    ops: [{ op: 'insert', path: ['profiles'], index: n, value }],
    inverse: [{ op: 'remove', path: ['profiles', n] }],
  };
}

export function deleteProfile(doc: Config, pi: number): Command | null {
  const profile = doc.profiles[pi];
  if (!profile || doc.profiles.length < 2) return null;
  return {
    label: 'Delete profile',
    ops: [{ op: 'remove', path: ['profiles', pi] }],
    inverse: [{ op: 'insert', path: ['profiles'], index: pi, value: json(profile) }],
  };
}

/** A fresh id like `page-2` that is not taken in `ids`. */
export function freshId(ids: readonly string[], base: string): string {
  const taken = new Set(ids);
  if (!taken.has(base)) return base;
  for (let n = 2; ; n++) if (!taken.has(`${base}-${n}`)) return `${base}-${n}`;
}
