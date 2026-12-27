// Building keys from catalog entries.
import type { FaceDef } from '@streamy/types';
import type { CatalogEntry, Config, FaceHint, KeyDef } from '../api/types.js';
import { replaceKey, uniqueKeyId, type Command, type PageRef } from './ops.js';
import { defaultParams } from './schema-form.js';

export type EntryKind = 'action' | 'tile';

export function faceFrom(hint: FaceHint | undefined): FaceDef | undefined {
  if (!hint) return undefined;
  const face: FaceDef = {};
  if (hint.icon) face.icon = hint.icon as FaceDef['icon'];
  if (hint.label) face.label = hint.label;
  if (hint.tone) face.tone = hint.tone as FaceDef['tone'];
  return Object.keys(face).length > 0 ? face : undefined;
}

export const kindOf = (k: KeyDef): EntryKind => (k.tile !== undefined ? 'tile' : 'action');
export const entryIdOf = (k: KeyDef): string => k.tile ?? k.do ?? '';

/** A new key for a palette entry dropped at `at`: default params, the entry's default face. */
export function newKeyFor(
  doc: Config,
  ref: PageRef,
  kind: EntryKind,
  entry: CatalogEntry,
  at: [number, number],
): KeyDef {
  const short = entry.id.split('.').pop() ?? 'key';
  const key: KeyDef = { id: uniqueKeyId(doc, ref, short), at };
  if (kind === 'action') key.do = entry.id;
  else key.tile = entry.id;
  const params = defaultParams(entry.paramsSchema);
  if (Object.keys(params).length > 0) key.with = params;
  const face = faceFrom(entry.defaultFace);
  if (face) key.face = face;
  return key;
}

/** Switch a key to another action or tile, keeping its id, place and face. */
export function changeEntry(
  doc: Config,
  ref: PageRef,
  ki: number,
  kind: EntryKind,
  entry: CatalogEntry,
): Command | null {
  const old = doc.profiles[ref.pi]?.pages[ref.gi]?.keys[ki];
  if (!old) return null;
  const next: KeyDef = { ...structuredClone(old) };
  delete next.do;
  delete next.tile;
  delete next.with;
  if (kind === 'tile') delete next.on;
  if (kind === 'action') next.do = entry.id;
  else next.tile = entry.id;
  const params = defaultParams(entry.paramsSchema);
  if (Object.keys(params).length > 0) next.with = params;
  if (!next.face) {
    const face = faceFrom(entry.defaultFace);
    if (face) next.face = face;
  }
  const cmd = replaceKey(doc, ref, ki, next);
  return cmd ? { ...cmd, label: `Change to ${entry.title}` } : null;
}
