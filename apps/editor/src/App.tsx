import {
  DndContext,
  DragOverlay,
  PointerSensor,
  pointerWithin,
  useSensor,
  useSensors,
  type DragEndEvent,
  type DragOverEvent,
  type DragStartEvent,
  type Modifier,
} from '@dnd-kit/core';
import { getEventCoordinates } from '@dnd-kit/utilities';
import { useEffect, useState } from 'react';
import { useStore } from 'zustand';
import type { StreamyClient } from './api/client.js';
import { Canvas } from './components/Canvas.js';
import { DragGhost, type DragData, type DropData } from './components/dnd.js';
import { Drawer } from './components/Drawer.js';
import { Inspector } from './components/Inspector.js';
import { Palette } from './components/Palette.js';
import { Toasts } from './components/Toasts.js';
import { applyThemeTones } from './components/tones.js';
import { TopBar } from './components/TopBar.js';
import { canSpan, keyIndexAt } from './model/grid.js';
import { newKeyFor } from './model/keys.js';
import { keyFromPreset } from './model/packs.js';
import { addKey, movePage, moveKey, replaceKey } from './model/ops.js';
import { EditorProvider, focusOf } from './store/context.js';
import { useShortcuts } from './store/shortcuts.js';
import type { EditorStore } from './store/store.js';

/** Data of a sortable page row in the Pages panel (`useSortable` adds `sortable` itself). */
interface PageSort {
  readonly type: 'page-sort';
  readonly pi: number;
  readonly gi: number;
}

export function App(props: { store: EditorStore; client: StreamyClient }) {
  const { store, client } = props;
  useEffect(() => {
    void store.getState().init();
    const release = (): void => client.releaseEditing();
    window.addEventListener('beforeunload', release);
    return () => {
      window.removeEventListener('beforeunload', release);
      store.getState().dispose();
    };
  }, [store, client]);

  return (
    <EditorProvider store={store} client={client}>
      <Shell store={store} />
    </EditorProvider>
  );
}

/** Palette drags show a pill centred just under the pointer, like a label on the cursor. */
const pillUnderCursor: Modifier = ({ activatorEvent, draggingNodeRect, transform }) => {
  if (!activatorEvent || !draggingNodeRect) return transform;
  const at = getEventCoordinates(activatorEvent);
  if (!at) return transform;
  return {
    ...transform,
    x: transform.x + at.x - draggingNodeRect.left - draggingNodeRect.width / 2,
    y: transform.y + at.y - draggingNodeRect.top + 18,
  };
};

function Shell({ store }: { store: EditorStore }) {
  useShortcuts(store);
  const catalog = useStore(store, (s) => s.catalog);
  // The Packs gallery gets a wider right pane; the device stays in view.
  const gallery = useStore(store, (s) => s.panel === 'packs' && !s.selection?.cell);
  useEffect(() => applyThemeTones(catalog, document.documentElement), [catalog]);
  const [drag, setDrag] = useState<DragData | null>(null);
  const [over, setOver] = useState<DropData | null>(null);
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 4 } }));

  const onStart = (e: DragStartEvent): void => {
    const d = e.active.data.current as DragData | PageSort | undefined;
    setDrag(d && d.type !== 'page-sort' ? d : null);
  };
  const onOver = (e: DragOverEvent): void => {
    const o = e.over?.data.current as DropData | PageSort | undefined;
    setOver(o && 'col' in o ? o : null);
  };
  const onEnd = (e: DragEndEvent): void => {
    setDrag(null);
    setOver(null);
    const raw = e.active.data.current as DragData | PageSort | undefined;
    if (raw?.type === 'page-sort') {
      // Reordering pages in the Pages panel (sortable rows share this DndContext).
      const to = e.over?.data.current as PageSort | undefined;
      if (to?.type === 'page-sort' && to.pi === raw.pi && to.gi !== raw.gi) {
        store.getState().run(movePage(raw.pi, raw.gi, to.gi));
      }
      return;
    }
    const data = raw;
    const o = e.over?.data.current as DropData | PageSort | undefined;
    const drop = o && 'col' in o ? o : undefined;
    if (!data || !drop) return;
    const s = store.getState();
    const f = focusOf(s);
    if (!s.doc || !f) return;
    const page = s.doc.profiles[f.ref.pi]?.pages[f.ref.gi];
    if (!page) return;
    const at: [number, number] = [drop.col, drop.row];
    if (data.type === 'palette') {
      const key = data.preset
        ? keyFromPreset(s.doc, f.ref, data.preset, at)
        : newKeyFor(s.doc, f.ref, data.kind, data.entry, at);
      const occupied = keyIndexAt(page.keys, drop.col, drop.row);
      const old = page.keys[occupied];
      const cmd = old
        ? replaceKey(s.doc, f.ref, occupied, {
            ...key,
            at: old.at,
            ...(old.span ? { span: old.span } : {}),
          })
        : addKey(s.doc, f.ref, key);
      if (s.run(cmd)) {
        s.selectCell(old ? [old.at[0], old.at[1]] : at);
        if (data.pick) s.setPagePicker(true);
      }
      return;
    }
    const k = page.keys[data.ki];
    if (!k) return;
    const span: [number, number] = [k.span?.[0] ?? 1, k.span?.[1] ?? 1];
    const other = keyIndexAt(page.keys, drop.col, drop.row);
    const swap = other >= 0 && other !== data.ki && span[0] === 1 && span[1] === 1;
    if (!swap && !canSpan(page.keys, data.ki, at, span, f.cols, f.rows)) {
      s.toast('info', `A ${span[0]}×${span[1]} key does not fit there`);
      return;
    }
    const target = page.keys[other];
    if (swap && target?.span && (target.span[0] > 1 || target.span[1] > 1)) {
      s.toast('info', 'Only keys of the same size can swap');
      return;
    }
    if (s.run(moveKey(s.doc, f.ref, data.ki, at))) s.selectCell(at);
  };

  return (
    <DndContext
      sensors={sensors}
      collisionDetection={pointerWithin}
      onDragStart={onStart}
      onDragOver={onOver}
      onDragEnd={onEnd}
      onDragCancel={() => {
        setDrag(null);
        setOver(null);
      }}
    >
      <div className="app">
        <div className="frame">
          <TopBar />
          <div className={`panes ${gallery ? 'wide-right' : ''}`}>
            <Palette />
            <main className="centre">
              <Canvas drag={drag} over={over} />
              <Drawer />
              <Toasts />
            </main>
            <Inspector />
          </div>
        </div>
      </div>
      <DragOverlay
        dropAnimation={null}
        modifiers={drag?.type === 'palette' ? [pillUnderCursor] : []}
      >
        {drag ? <DragGhost data={drag} /> : null}
      </DragOverlay>
    </DndContext>
  );
}
