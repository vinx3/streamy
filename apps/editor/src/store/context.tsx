import { createContext, useContext, type ReactNode } from 'react';
import { useStore } from 'zustand';
import type { StreamyClient } from '../api/client.js';
import type { CatalogEntry, Catalog, Config, KeyDef } from '../api/types.js';
import { keyIndexAt } from '../model/grid.js';
import { gridOf, type PageRef } from '../model/ops.js';
import { resolvePage, type EditorActions, type EditorState, type EditorStore } from './store.js';

const StoreCtx = createContext<{ store: EditorStore; client: StreamyClient } | null>(null);

export function EditorProvider(props: {
  store: EditorStore;
  client: StreamyClient;
  children: ReactNode;
}) {
  return (
    <StoreCtx.Provider value={{ store: props.store, client: props.client }}>
      {props.children}
    </StoreCtx.Provider>
  );
}

function useCtx(): { store: EditorStore; client: StreamyClient } {
  const v = useContext(StoreCtx);
  if (!v) throw new Error('EditorProvider missing');
  return v;
}

export function useEditor<T>(selector: (s: EditorState & EditorActions) => T): T {
  return useStore(useCtx().store, selector);
}

export const useEditorStore = (): EditorStore => useCtx().store;
export const useClient = (): StreamyClient => useCtx().client;

// ------------------------------------------------------------------ derived selections

export interface Focus {
  readonly ref: PageRef;
  readonly cols: number;
  readonly rows: number;
  readonly strip: boolean;
  readonly profileId: string;
  readonly pageId: string;
  readonly cell: readonly [number, number] | null;
  /** Index into the page's keys of the key under the selected cell, or -1. */
  readonly ki: number;
  readonly key: KeyDef | undefined;
}

export function focusOf(s: EditorState): Focus | undefined {
  const ref = resolvePage(s.doc, s.selection);
  if (!ref || !s.doc || !s.selection) return undefined;
  const page = s.doc.profiles[ref.pi]?.pages[ref.gi];
  if (!page) return undefined;
  const [cols, rows] = gridOf(s.doc, ref);
  const cell = s.selection.cell;
  const ki = cell ? keyIndexAt(page.keys, cell[0], cell[1]) : -1;
  return {
    ref,
    cols,
    rows,
    strip: page.strip !== false,
    profileId: s.selection.profile,
    pageId: s.selection.page,
    cell,
    ki,
    key: ki >= 0 ? page.keys[ki] : undefined,
  };
}

/** `focusOf`, recomputed only when the doc or selection changes. */
export function useFocus(): Focus | undefined {
  const doc = useEditor((s) => s.doc);
  const selection = useEditor((s) => s.selection);
  return focusMemo(doc, selection);
}

let memo: { doc: unknown; sel: unknown; out: Focus | undefined } | undefined;
function focusMemo(doc: Config | null, selection: EditorState['selection']): Focus | undefined {
  if (memo && memo.doc === doc && memo.sel === selection) return memo.out;
  const out = focusOf({ doc, selection } as EditorState);
  memo = { doc, sel: selection, out };
  return out;
}

export type EntryKind = 'action' | 'tile';

export function findEntry(
  catalog: Catalog | null,
  kind: EntryKind,
  id: string | undefined,
): CatalogEntry | undefined {
  if (!catalog || !id) return undefined;
  for (const p of catalog.plugins) {
    const hit = (kind === 'action' ? p.actions : p.tiles).find((e) => e.id === id);
    if (hit) return hit;
  }
  return undefined;
}

export function allEntries(catalog: Catalog | null, kind: EntryKind): CatalogEntry[] {
  if (!catalog) return [];
  return catalog.plugins.flatMap((p) => (kind === 'action' ? p.actions : p.tiles));
}
