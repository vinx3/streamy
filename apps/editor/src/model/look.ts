// A page's look (docs/glass-spec.md 1): background, card style and glass tuning, set on the page
// or on its profile (every page of the profile then inherits it). Pure functions that return
// undoable commands, like ops.ts.
import type { Json } from '@streamy/types';
import type { Config } from '../api/types.js';
import {
  applyOps,
  combine,
  getIn,
  pagePath,
  setValue,
  type Command,
  type PageRef,
  type Path,
} from './ops.js';

export type LookScope = 'page' | 'profile';
export type Cards = 'glass' | 'solid' | 'none';

const FIELDS = ['background', 'cards', 'glass'] as const;
type Field = (typeof FIELDS)[number];

export const BG_DEFAULTS = { dim: 35, blur: 0 } as const;
export const GLASS_DEFAULTS = { blur: 18, tint: 'auto', opacity: 38 } as const;

export interface Background {
  readonly image: string;
  readonly fit?: 'cover' | 'contain';
  readonly position?: readonly [number, number];
  readonly dim?: number;
  readonly blur?: number;
}
export interface Glass {
  readonly blur?: number;
  readonly tint?: string;
  readonly opacity?: number;
  readonly edge?: boolean;
}

export const profilePath = (r: PageRef): Path => ['profiles', r.pi];
export const lookPath = (r: PageRef, scope: LookScope): Path =>
  scope === 'page' ? pagePath(r) : profilePath(r);

const fieldAt = (doc: Config, r: PageRef, scope: LookScope, f: Field): unknown =>
  getIn(doc, [...lookPath(r, scope), f]);

/** Where the look controls write: the profile when only it has a look, else the page. */
export function lookScope(doc: Config, r: PageRef): LookScope {
  const page = FIELDS.some((f) => fieldAt(doc, r, 'page', f) !== undefined);
  const profile = FIELDS.some((f) => fieldAt(doc, r, 'profile', f) !== undefined);
  return !page && profile ? 'profile' : 'page';
}

/** What the page shows: its own settings over its profile's (as the daemon resolves it). */
export function effectiveLook(
  doc: Config,
  r: PageRef,
): { background: Background | undefined; cards: Cards; glass: Glass } {
  const get = <T>(f: Field): T | undefined =>
    (fieldAt(doc, r, 'page', f) ?? fieldAt(doc, r, 'profile', f)) as T | undefined;
  return {
    background: get<Background>('background'),
    cards: get<Cards>('cards') ?? 'solid',
    glass: {
      ...(fieldAt(doc, r, 'profile', 'glass') as Glass | undefined),
      ...(fieldAt(doc, r, 'page', 'glass') as Glass | undefined),
    },
  };
}

/** Set (or with `undefined` remove) `field.sub...` at the scope. */
export function setLook(
  doc: Config,
  r: PageRef,
  scope: LookScope,
  path: readonly [Field, ...string[]],
  value: Json | undefined,
  label: string,
): Command | null {
  return setValue(doc, [...lookPath(r, scope), ...path], value, label);
}

/** Pick a background image (keeping dim and blur), or `null` for none. */
export function chooseBackground(
  doc: Config,
  r: PageRef,
  scope: LookScope,
  ref: string | null,
): Command | null {
  if (ref === null) return setLook(doc, r, scope, ['background'], undefined, 'Remove background');
  const cur = fieldAt(doc, r, scope, 'background') as Background | undefined;
  return setLook(
    doc,
    r,
    scope,
    ['background'],
    { ...(cur ?? {}), image: ref } as unknown as Json,
    'Change background',
  );
}

/** Card style. `solid` is the default, so it is removed unless it must override the profile. */
export function chooseCards(doc: Config, r: PageRef, scope: LookScope, v: Cards): Command | null {
  const inherited =
    scope === 'page' ? (fieldAt(doc, r, 'profile', 'cards') as Cards | undefined) : undefined;
  const value = v === 'solid' && (inherited === undefined || inherited === 'solid') ? undefined : v;
  return setLook(doc, r, scope, ['cards'], value, 'Change cards');
}

/**
 * Move the look to the other scope: "Whole profile" lifts the page's settings onto the profile
 * (every page inherits them); "This page" moves the profile's settings onto this page only.
 */
export function moveLook(doc: Config, r: PageRef, to: LookScope): Command | null {
  const from: LookScope = to === 'page' ? 'profile' : 'page';
  const cmds: (Command | null)[] = [];
  let next: Config = doc;
  const step = (cmd: Command | null): void => {
    if (!cmd) return;
    cmds.push(cmd);
    next = applyOps(next, cmd.ops);
  };
  for (const f of FIELDS) {
    const v = fieldAt(doc, r, from, f);
    if (v === undefined) continue;
    const own = fieldAt(doc, r, to, f);
    // keep what the page shows now: its own value wins over the profile's
    let value: unknown;
    if (f === 'glass') {
      value =
        to === 'page'
          ? { ...(v as object), ...(own as object) }
          : { ...(own as object), ...(v as object) };
    } else value = to === 'page' ? (own ?? v) : v;
    step(setValue(next, [...lookPath(r, to), f], value as Json, 'Move look'));
    step(setValue(next, [...lookPath(r, from), f], undefined, 'Move look'));
  }
  return combine(to === 'profile' ? 'Apply look to the profile' : 'Apply look to this page', cmds);
}

/** "310 KB · about 8 s first load" for the line under the device. */
export function costText(bytes: number, ms: number): string {
  const kb = Math.max(1, Math.round(bytes / 1024));
  const s = ms / 1000;
  const time = s < 1 ? 'under 1 s' : `about ${Math.round(s)} s`;
  return `${kb} KB · ${time} first load`;
}
