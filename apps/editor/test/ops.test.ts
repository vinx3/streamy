import { describe, expect, it } from '@jest/globals';
import { FAKE_CONFIG } from '../src/api/fake.js';
import type { Config, KeyDef } from '../src/api/types.js';
import { newKeyFor, changeEntry } from '../src/model/keys.js';
import {
  addKey,
  addPage,
  applyOps,
  combine,
  deleteKey,
  deletePage,
  duplicateKey,
  invert,
  moveKey,
  movePage,
  replaceKey,
  resizeKey,
  setFace,
  setValue,
  type Command,
} from '../src/model/ops.js';
import { FAKE_CATALOG } from '../src/api/fake.js';

const ref = { pi: 0, gi: 0 };
const doc: Config = structuredClone(FAKE_CONFIG);
const keys = (c: Config): readonly KeyDef[] => c.profiles[0]?.pages[0]?.keys ?? [];

/** Applying a command then its inverse gives back the original document. */
function roundTrip(cmd: Command | null, base: Config = doc): Config {
  expect(cmd).not.toBeNull();
  const c = cmd as Command;
  const after = applyOps(base, c.ops);
  expect(applyOps(after, invert(c).ops)).toEqual(base);
  return after;
}

describe('applyOps', () => {
  it('does not mutate its input', () => {
    const before = JSON.stringify(doc);
    applyOps(doc, [{ op: 'remove', path: ['profiles', 0, 'pages', 0, 'keys', 0] }]);
    expect(JSON.stringify(doc)).toBe(before);
  });

  it('applies set, insert, remove and move like the daemon', () => {
    const out = applyOps({ a: [1, 2, 3], m: { x: 1 } }, [
      { op: 'set', path: ['m', 'y'], value: 2 },
      { op: 'insert', path: ['a'], index: 1, value: 9 },
      { op: 'remove', path: ['a', 0] },
      { op: 'move', from: ['a', 0], to: ['a', 2] },
    ]);
    expect(out).toEqual({ a: [2, 3, 9], m: { x: 1, y: 2 } });
  });

  it('rejects bad paths', () => {
    expect(() => applyOps({ a: [] }, [{ op: 'remove', path: ['a', 0] }])).toThrow();
    expect(() => applyOps({ a: 1 }, [{ op: 'insert', path: ['a'], index: 0, value: 1 }])).toThrow();
    expect(() => applyOps({}, [{ op: 'set', path: [], value: 1 }])).toThrow();
  });
});

describe('key commands', () => {
  it('add: inserts at the end, undo removes it', () => {
    const key: KeyDef = { id: 'new', at: [2, 2], do: 'core.media' };
    const page = { ...doc, profiles: [{ ...doc.profiles[0]!, pages: [{ id: 'p', keys: [] }] }] };
    const cmd = addKey(page as Config, ref, key);
    expect(cmd.ops).toEqual([
      { op: 'insert', path: ['profiles', 0, 'pages', 0, 'keys'], index: 0, value: key },
    ]);
    expect(cmd.inverse).toEqual([{ op: 'remove', path: ['profiles', 0, 'pages', 0, 'keys', 0] }]);
    roundTrip(cmd, page as Config);
  });

  it('delete: removes the key, undo puts it back at the same index', () => {
    const cmd = deleteKey(doc, ref, 3);
    expect(cmd?.ops).toEqual([{ op: 'remove', path: ['profiles', 0, 'pages', 0, 'keys', 3] }]);
    expect(cmd?.inverse[0]).toMatchObject({ op: 'insert', index: 3 });
    const after = roundTrip(cmd);
    expect(keys(after).map((k) => k.id)).not.toContain('clock');
  });

  it('move to an empty cell sets `at`', () => {
    const base = applyOps(doc, deleteKey(doc, ref, 8)!.ops); // free [2, 2]
    const cmd = moveKey(base, ref, 0, [2, 2]);
    expect(cmd?.ops).toEqual([
      { op: 'set', path: ['profiles', 0, 'pages', 0, 'keys', 0, 'at'], value: [2, 2] },
    ]);
    const after = roundTrip(cmd, base);
    expect(keys(after)[0]?.at).toEqual([2, 2]);
  });

  it('move onto another key swaps the two', () => {
    const cmd = moveKey(doc, ref, 0, [1, 1]);
    expect(cmd?.label).toBe('Swap keys');
    expect(cmd?.ops).toEqual([
      { op: 'set', path: ['profiles', 0, 'pages', 0, 'keys', 0, 'at'], value: [1, 1] },
      { op: 'set', path: ['profiles', 0, 'pages', 0, 'keys', 4, 'at'], value: [0, 0] },
    ]);
    const after = roundTrip(cmd);
    expect(keys(after)[0]?.at).toEqual([1, 1]);
    expect(keys(after)[4]?.at).toEqual([0, 0]);
  });

  it('move onto its own cell is a no-op', () => {
    expect(moveKey(doc, ref, 0, [0, 0])).toBeNull();
  });

  it('replace swaps the whole key and restores it on undo', () => {
    const next: KeyDef = { id: 'x', at: [0, 0], do: 'core.media' };
    const after = roundTrip(replaceKey(doc, ref, 0, next));
    expect(keys(after)[0]).toEqual(next);
  });

  it('face edit sets a field; an empty value removes it', () => {
    const set = setFace(doc, ref, 6, 'label', 'Stamp');
    expect(set?.ops).toEqual([
      { op: 'set', path: ['profiles', 0, 'pages', 0, 'keys', 6, 'face', 'label'], value: 'Stamp' },
    ]);
    expect(set?.inverse).toEqual([
      {
        op: 'set',
        path: ['profiles', 0, 'pages', 0, 'keys', 6, 'face', 'label'],
        value: 'Log time',
      },
    ]);
    roundTrip(set);
    const clear = setFace(doc, ref, 6, 'tone', '');
    expect(clear?.ops).toEqual([
      { op: 'remove', path: ['profiles', 0, 'pages', 0, 'keys', 6, 'face', 'tone'] },
    ]);
    roundTrip(clear);
    expect(setFace(doc, ref, 6, 'label', 'Log time')).toBeNull();
  });

  it('face edit on a key without a face creates the face map, undo removes it', () => {
    const cmd = setFace(doc, ref, 0, 'label', 'Code');
    expect(cmd?.ops).toEqual([
      { op: 'set', path: ['profiles', 0, 'pages', 0, 'keys', 0, 'face'], value: { label: 'Code' } },
    ]);
    expect(cmd?.inverse).toEqual([
      { op: 'remove', path: ['profiles', 0, 'pages', 0, 'keys', 0, 'face'] },
    ]);
    roundTrip(cmd);
  });

  it('duplicate copies into the next free cell with a unique id', () => {
    const base = applyOps(doc, deleteKey(doc, ref, 8)!.ops);
    const cmd = duplicateKey(base, ref, 6);
    const op = cmd?.ops[0];
    expect(op).toMatchObject({
      op: 'insert',
      value: { id: 'log-2', at: [2, 2], do: 'core.shell' },
    });
    roundTrip(cmd, base);
    expect(duplicateKey(doc, ref, 0)).toBeNull(); // page is full
  });

  it('combine runs inverses in reverse order', () => {
    const a = setValue(doc, ['vars'], { a: 1 }, 'a');
    const b = setValue(applyOps(doc, a!.ops), ['vars', 'b'], 2, 'b');
    const both = combine('both', [a, b]);
    expect(both?.inverse).toEqual([...b!.inverse, ...a!.inverse]);
    roundTrip(both);
  });
});

describe('resizing keys', () => {
  const tools = { pi: 0, gi: 1 }; // spotlight at [0, 0], back at [1, 2]
  const spot = (c: Config) => c.profiles[0]?.pages[1]?.keys[0];

  it('sets span, and undo removes it again', () => {
    const cmd = resizeKey(doc, tools, 0, [2, 2]);
    expect(cmd?.ops).toEqual([
      { op: 'set', path: ['profiles', 0, 'pages', 1, 'keys', 0, 'span'], value: [2, 2] },
    ]);
    expect(cmd?.inverse).toEqual([
      { op: 'remove', path: ['profiles', 0, 'pages', 1, 'keys', 0, 'span'] },
    ]);
    expect(spot(roundTrip(cmd))?.span).toEqual([2, 2]);
  });

  it('back to 1 x 1 removes span; the inverse restores the old size', () => {
    const wide = applyOps(doc, resizeKey(doc, tools, 0, [3, 1])!.ops);
    const cmd = resizeKey(wide, tools, 0, [1, 1]);
    expect(cmd?.ops).toEqual([
      { op: 'remove', path: ['profiles', 0, 'pages', 1, 'keys', 0, 'span'] },
    ]);
    expect(spot(roundTrip(cmd, wide))?.span).toBeUndefined();
  });

  it('refuses overlaps, leaving the grid, and no-op sizes', () => {
    expect(resizeKey(doc, tools, 0, [2, 3])).toBeNull(); // covers back at [1, 2]
    expect(resizeKey(doc, tools, 0, [4, 1])).toBeNull();
    expect(resizeKey(doc, tools, 0, [1, 1])).toBeNull();
  });
});

describe('page commands', () => {
  it('reorders pages with move, and back', () => {
    const cmd = movePage(0, 0, 1);
    const after = roundTrip(cmd);
    expect(after.profiles[0]?.pages.map((p) => p.id)).toEqual(['tools', 'home']);
  });

  it('adds and deletes pages', () => {
    const after = roundTrip(addPage(doc, 1, 'two', 'Two'));
    expect(after.profiles[1]?.pages.map((p) => p.id)).toEqual(['main', 'two']);
    roundTrip(deletePage(doc, { pi: 0, gi: 1 }));
    expect(deletePage(doc, { pi: 1, gi: 0 })).toBeNull(); // last page stays
  });
});

describe('keys from the catalog', () => {
  const media = FAKE_CATALOG.plugins[0]!.actions.find((a) => a.id === 'core.media')!;
  const hotkey = FAKE_CATALOG.plugins[0]!.actions.find((a) => a.id === 'core.hotkey')!;
  const clock = FAKE_CATALOG.plugins[0]!.tiles.find((a) => a.id === 'core.clock')!;

  it('a dropped action gets its default face and default params', () => {
    const k = newKeyFor(doc, ref, 'action', media, [1, 2]);
    expect(k).toEqual({
      id: 'media',
      at: [1, 2],
      do: 'core.media',
      with: { control: 'playPause' },
      face: { icon: 'lucide:play', label: 'Media' },
    });
    expect(newKeyFor(doc, ref, 'action', hotkey, [0, 0]).with).toEqual({ keys: 'cmd+space' });
  });

  it('a dropped tile uses `tile:` and a unique id', () => {
    const k = newKeyFor(doc, ref, 'tile', clock, [0, 0]);
    expect(k.tile).toBe('core.clock');
    expect(k.do).toBeUndefined();
    expect(k.id).toBe('clock-2');
  });

  it('changing the entry keeps id, place and face and resets params', () => {
    const cmd = changeEntry(doc, ref, 6, 'action', media);
    const after = roundTrip(cmd);
    expect(keys(after)[6]).toEqual({
      id: 'log',
      at: [0, 2],
      do: 'core.media',
      with: { control: 'playPause' },
      face: { icon: 'lucide:terminal', label: 'Log time', tone: 'mint' },
    });
  });
});
