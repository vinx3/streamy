import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { FakeClient } from '../src/api/fake.js';
import type { ConfigOp } from '../src/api/types.js';
import { deleteKey, setFace } from '../src/model/ops.js';
import { createEditorStore, FLUSH_MS, type EditorStore } from '../src/store/store.js';

const ref = { pi: 0, gi: 0 };

async function ready(): Promise<{ client: FakeClient; store: EditorStore }> {
  const client = new FakeClient();
  const store = createEditorStore(client);
  await store.getState().init();
  return { client, store };
}

/** Let promise chains settle (fake timers do not advance microtasks by themselves). */
async function settle(): Promise<void> {
  for (let i = 0; i < 10; i++) await Promise.resolve();
}

const patches = (c: FakeClient): { baseRev: number; ops: ConfigOp[] }[] =>
  c.calls.filter((x) => x.method === 'patchConfig').map((x) => x.body as never);

const label = (s: EditorStore): string | undefined =>
  s.getState().doc?.profiles[0]?.pages[0]?.keys[6]?.face?.label;

beforeEach(() => {
  jest.useFakeTimers();
});
afterEach(() => {
  jest.useRealTimers();
});

describe('store: load and selection', () => {
  it('loads config and catalog and selects the page the device shows', async () => {
    const { store, client } = await ready();
    const s = store.getState();
    expect(s.phase).toBe('ready');
    expect(s.rev).toBe(1);
    expect(s.catalog?.plugins[0]?.id).toBe('core');
    expect(s.selection).toEqual({ profile: 'desk', page: 'home', cell: null });
    // Edit mode, not following: the device is asked to show the edited page.
    expect(client.editing).toEqual({ profile: 'desk', page: 'home' });
  });

  it('switching to Live releases the device; back to Edit pins it again', async () => {
    const { store, client } = await ready();
    store.getState().setMode('live');
    expect(client.editing).toBeNull();
    expect(store.getState().follow).toBe(true);
    store.getState().setMode('edit');
    expect(client.editing).toEqual({ profile: 'desk', page: 'home' });
  });
});

describe('store: optimistic edits and flush (spec 3.3)', () => {
  it('applies locally at once and sends one patch 400 ms after the last edit', async () => {
    const { store, client } = await ready();
    const doc = store.getState().doc!;
    store.getState().run(setFace(doc, ref, 6, 'label', 'A'));
    expect(label(store)).toBe('A');
    jest.advanceTimersByTime(FLUSH_MS - 100);
    store.getState().run(setFace(store.getState().doc!, ref, 6, 'tone', 'rose'));
    jest.advanceTimersByTime(FLUSH_MS - 1);
    expect(patches(client)).toHaveLength(0);
    expect(store.getState().save).toBe('saving');
    jest.advanceTimersByTime(1);
    await settle();
    const sent = patches(client);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.baseRev).toBe(1);
    expect(sent[0]?.ops).toHaveLength(2);
    expect(store.getState().rev).toBe(2);
    expect(store.getState().save).toBe('saved');
    expect(client.config.profiles[0]?.pages[0]?.keys[6]?.face?.label).toBe('A');
  });

  it('200: adopts the new rev and refreshes the picture', async () => {
    const { store } = await ready();
    const seq = store.getState().previewSeq;
    store.getState().run(setFace(store.getState().doc!, ref, 6, 'label', 'B'));
    jest.advanceTimersByTime(FLUSH_MS);
    await settle();
    expect(store.getState().rev).toBe(2);
    expect(store.getState().previewSeq).toBeGreaterThan(seq);
    expect(store.getState().pending).toHaveLength(0);
  });

  it('409: refetches, drops the queue and says the file changed', async () => {
    const { store, client } = await ready();
    client.editOnDisk((c) => {
      c.profiles[0]!.pages[0]!.keys[6]!.face!.label = 'From disk';
    });
    // the config event is ignored while we have a pending edit
    store.getState().run(setFace(store.getState().doc!, ref, 6, 'label', 'Mine'));
    jest.advanceTimersByTime(FLUSH_MS);
    await settle();
    const s = store.getState();
    expect(s.rev).toBe(2);
    expect(label(store)).toBe('From disk');
    expect(s.pending).toHaveLength(0);
    expect(s.undoStack).toHaveLength(0);
    expect(s.toasts.map((t) => t.text)).toContain('File changed on disk, reloaded');
  });

  it('422: undoes the command locally and shows the first error', async () => {
    const { store, client } = await ready();
    client.nextPatch = {
      kind: 'invalid',
      errors: [{ path: 'profiles[0].pages[0].keys[6].face.label', message: 'bad template' }],
    };
    store.getState().run(setFace(store.getState().doc!, ref, 6, 'label', '{{ oops'));
    expect(label(store)).toBe('{{ oops');
    jest.advanceTimersByTime(FLUSH_MS);
    await settle();
    const s = store.getState();
    expect(label(store)).toBe('Log time');
    expect(s.rev).toBe(1);
    expect(s.undoStack).toHaveLength(0);
    expect(s.toasts[0]).toMatchObject({
      kind: 'error',
      text: 'profiles[0].pages[0].keys[6].face.label: bad template',
    });
  });

  it('network errors keep the edit queued and retry', async () => {
    const { store, client } = await ready();
    client.nextPatch = new Error('offline');
    store.getState().run(setFace(store.getState().doc!, ref, 6, 'label', 'C'));
    jest.advanceTimersByTime(FLUSH_MS);
    await settle();
    expect(store.getState().save).toBe('error');
    expect(store.getState().pending).toHaveLength(1);
    jest.advanceTimersByTime(2000);
    await settle();
    expect(store.getState().save).toBe('saved');
    expect(client.config.profiles[0]?.pages[0]?.keys[6]?.face?.label).toBe('C');
  });

  it('edits made while a patch is in flight go in the next patch', async () => {
    const { store, client } = await ready();
    let open: () => void = () => undefined;
    client.gate = new Promise<void>((r) => (open = r));
    store.getState().run(setFace(store.getState().doc!, ref, 6, 'label', 'D'));
    jest.advanceTimersByTime(FLUSH_MS);
    await settle();
    store.getState().run(setFace(store.getState().doc!, ref, 6, 'tone', 'lime'));
    client.gate = null;
    open();
    await settle();
    jest.advanceTimersByTime(FLUSH_MS);
    await settle();
    const sent = patches(client);
    expect(sent).toHaveLength(2);
    expect(sent[1]?.baseRev).toBe(2);
    expect(client.config.profiles[0]?.pages[0]?.keys[6]?.face?.tone).toBe('lime');
  });
});

describe('store: undo and redo', () => {
  it('undo applies the inverse locally and sends it; redo re-applies', async () => {
    const { store, client } = await ready();
    store.getState().run(deleteKey(store.getState().doc!, ref, 6));
    jest.advanceTimersByTime(FLUSH_MS);
    await settle();
    expect(client.config.profiles[0]?.pages[0]?.keys).toHaveLength(8);
    store.getState().undo();
    expect(store.getState().doc?.profiles[0]?.pages[0]?.keys).toHaveLength(9);
    jest.advanceTimersByTime(FLUSH_MS);
    await settle();
    expect(client.config.profiles[0]?.pages[0]?.keys[6]?.id).toBe('log');
    store.getState().redo();
    jest.advanceTimersByTime(FLUSH_MS);
    await settle();
    expect(client.config.profiles[0]?.pages[0]?.keys).toHaveLength(8);
    expect(store.getState().redoStack).toHaveLength(0);
  });

  it('typing in one field is one undo step', async () => {
    const { store } = await ready();
    for (const v of ['L', 'Lo', 'Log']) {
      const cmd = setFace(store.getState().doc!, ref, 6, 'label', v);
      store.getState().run(cmd ? { ...cmd, coalesce: 'label' } : null);
    }
    expect(store.getState().undoStack).toHaveLength(1);
    store.getState().undo();
    expect(label(store)).toBe('Log time');
  });
});

describe('store: events', () => {
  it('a config event from the file with a newer rev reloads, keeping the selection', async () => {
    const { store, client } = await ready();
    store.getState().selectCell([0, 2]);
    client.editOnDisk((c) => {
      c.profiles[0]!.pages[0]!.keys[6]!.face!.label = 'Edited by hand';
    });
    await settle();
    expect(store.getState().rev).toBe(2);
    expect(label(store)).toBe('Edited by hand');
    expect(store.getState().selection?.cell).toEqual([0, 2]);
  });

  it('collects key and action events, newest first', async () => {
    const { store, client } = await ready();
    await client.press('desk', 'home', 'log', 'tap');
    const feed = store.getState().feed;
    expect(feed.map((f) => f.kind)).toEqual(['action', 'key']);
  });

  it('a mirror event for the edited page refreshes the preview', async () => {
    const { store, client } = await ready();
    const seq = store.getState().previewSeq;
    client.emit({ type: 'mirror', data: { profile: 'desk', page: 'home', seq: 9 } });
    expect(store.getState().previewSeq).toBe(seq + 1);
    client.emit({ type: 'mirror', data: { profile: 'code', page: 'main', seq: 10 } });
    expect(store.getState().previewSeq).toBe(seq + 1);
  });
});
