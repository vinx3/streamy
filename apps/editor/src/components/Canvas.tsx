import { useDraggable, useDroppable } from '@dnd-kit/core';
import {
  Copy,
  Eraser,
  FileWarning,
  MoreHorizontal,
  Plug,
  Plus,
  RefreshCw,
  Trash2,
} from 'lucide-react';
import {
  type DragEvent as ReactDragEvent,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
} from 'react';
import type { KeyDef } from '../api/types.js';
import {
  allCells,
  canSpan,
  cellRect,
  gridGeom,
  hitCell,
  keyIndexAt,
  spanTo,
  type GridGeom,
  type Rect,
} from '../model/grid.js';
import { deleteKey, duplicateKey, keyPath, resizeKey, setValue, wireKeyId } from '../model/ops.js';
import { useClient, useEditor, useEditorStore, useFocus, type Focus } from '../store/context.js';
import type { DragData, DropData } from './dnd.js';
import { Segmented } from './controls.js';
import { useUploadBackground } from './Look.js';
import { costText, effectiveLook } from '../model/look.js';

const BEZEL = 18;

export function Canvas({ drag, over }: { drag: DragData | null; over: DropData | null }) {
  const zoom = useEditor((s) => s.zoom);
  const setZoom = useEditor((s) => s.setZoom);
  const phase = useEditor((s) => s.phase);
  const stage = useRef<HTMLDivElement>(null);
  const [room, setRoom] = useState({ w: 0, h: 0 });
  useLayoutEffect(() => {
    const el = stage.current;
    if (!el) return;
    const ro = new ResizeObserver(([entry]) => {
      if (entry) setRoom({ w: entry.contentRect.width, h: entry.contentRect.height });
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const need = 480 + BEZEL * 2 + 32;
  const fits2x = room.w >= 960 + BEZEL * 2 + 32 && room.h >= 960 + BEZEL * 2 + 32;
  // 1x shrinks to fit when the Tools drawer or a small window leaves less room than the glass.
  const fit = room.w > 0 ? Math.min(1, (room.w - 8) / need, (room.h - 8) / need) : 1;
  const scale = zoom === 2 ? 2 : Math.max(0.5, Math.round(fit * 100) / 100);
  useEffect(() => {
    if (zoom === 2 && !fits2x && room.w > 0) setZoom(1);
  }, [zoom, fits2x, room.w, setZoom]);

  return (
    <section className="canvas" aria-label="Device">
      <div className="stage" ref={stage}>
        {phase === 'failed' ? <OfflineCard /> : <Device drag={drag} over={over} zoom={scale} />}
      </div>
      <div className="canvas-status">
        <StatusLine />
        <div className="canvas-status-spacer" />
        <Segmented
          label="Zoom"
          size="sm"
          value={zoom}
          onChange={setZoom}
          options={[
            { value: 1, label: '1x' },
            {
              value: 2,
              label: '2x',
              disabled: !fits2x,
              title: fits2x ? 'Device pixels at 2x' : 'Needs a larger window',
            },
          ]}
        />
      </div>
    </section>
  );
}

function StatusLine() {
  const doc = useEditor((s) => s.doc);
  const mode = useEditor((s) => s.mode);
  const save = useEditor((s) => s.save);
  const pending = useEditor((s) => s.pending.length);
  const mirror = useEditor((s) => s.mirror);
  const f = useFocus();
  if (mode === 'live') {
    return (
      <span className="dim">
        {mirror?.page
          ? `Live · ${mirror.profile ?? ''} / ${mirror.page} · click a key to press it, hold for a long press`
          : 'Live · the device is not showing a page right now'}
      </span>
    );
  }
  const page = f && doc ? doc.profiles[f.ref.pi]?.pages[f.ref.gi] : undefined;
  if (!f || !page) return <span />;
  const saveText =
    save === 'error'
      ? 'Not saved'
      : save === 'saving'
        ? pending
          ? 'Unsaved changes'
          : 'Saving…'
        : 'Saved';
  return (
    <>
      <span>
        {page.keys.length} of {f.cols * f.rows} keys
      </span>
      <span className="dim">{saveText}</span>
      <span className="dim">
        {f.cols} × {f.rows} grid ·{' '}
        {page.keys.length === 0 ? 'drag an action from the left' : 'drag keys to move or swap'}
      </span>
    </>
  );
}

/** Keeps the old picture until the new one has loaded, so refreshes never flash. */
function useLoadedImage(url: string | null): { src: string | null; failed: boolean } {
  const [shown, setShown] = useState<{ src: string | null; failed: boolean }>({
    src: null,
    failed: false,
  });
  useEffect(() => {
    if (!url) return;
    let live = true;
    const img = new Image();
    img.onload = () => {
      if (live) setShown({ src: url, failed: false });
    };
    img.onerror = () => {
      if (live) setShown((s) => ({ src: s.src, failed: true }));
    };
    img.src = url;
    return () => {
      live = false;
    };
  }, [url]);
  return shown;
}

function Device({
  drag,
  over,
  zoom,
}: {
  drag: DragData | null;
  over: DropData | null;
  zoom: number;
}) {
  const client = useClient();
  const phase = useEditor((s) => s.phase);
  const doc = useEditor((s) => s.doc);
  const mode = useEditor((s) => s.mode);
  const previewSeq = useEditor((s) => s.previewSeq);
  const mirror = useEditor((s) => s.mirror);
  const selectCell = useEditor((s) => s.selectCell);
  const setDrawer = useEditor((s) => s.setDrawer);
  const status = useEditor((s) => s.status);
  const upload = useUploadBackground();
  const [dropping, setDropping] = useState(false);
  const f = useFocus();

  const url =
    mode === 'live'
      ? client.mirrorUrl(mirror?.seq ?? 0)
      : f
        ? client.previewPageUrl(f.profileId, f.pageId, previewSeq)
        : null;
  const picture = useLoadedImage(phase === 'ready' ? url : null);
  const size = 480 * zoom;

  let content;
  if (phase === 'loading') {
    content = <div className="screen-loading" />;
  } else if (!doc) {
    content = (
      <div className="screen-message">
        <FileWarning size={28} />
        <p>streamy.yaml has errors</p>
        <button className="btn" onClick={() => setDrawer(true, 'yaml')}>
          Open the YAML file
        </button>
      </div>
    );
  } else {
    content = (
      <>
        {picture.src ? (
          <img
            className={`screen-img ${zoom >= 2 ? 'pixelated' : ''}`}
            src={picture.src}
            width={size}
            height={size}
            alt="Device preview"
            data-testid="preview"
            draggable={false}
          />
        ) : null}
        {mode === 'edit' && f ? (
          <EditOverlay focus={f} zoom={zoom} drag={drag} over={over} src={picture.src ?? ''} />
        ) : null}
        {mode === 'live' ? <LiveOverlay zoom={zoom} /> : null}
      </>
    );
  }

  // The cost line: what this page's background costs to bring up on the device.
  const cost = status?.page;
  const image = doc && f ? effectiveLook(doc, f.ref).background?.image : undefined;
  const costLine =
    mode === 'edit' && f && image && cost && cost.page === `${f.profileId}/${f.pageId}` ? (
      cost.background === 'missing' ? (
        <div className="canvas-warn" data-testid="page-cost">
          The background image could not be read; the page uses the theme background.
        </div>
      ) : (
        <div className="canvas-cost" data-testid="page-cost">
          {image.startsWith('builtin:')
            ? `${image.charAt(8).toUpperCase()}${image.slice(9)} background`
            : 'Photo page'}{' '}
          · {costText(cost.assetBytes, cost.coldLoadMs)}
        </div>
      )
    ) : null;
  const isFileDrag = (e: ReactDragEvent): boolean =>
    mode === 'edit' && [...e.dataTransfer.types].includes('Files');

  return (
    <div
      className={`device-wrap ${dropping ? 'dropping' : ''}`}
      onDragOver={(e) => {
        if (!isFileDrag(e)) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = 'copy';
        setDropping(true);
      }}
      onDragLeave={(e) => {
        if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
        setDropping(false);
      }}
      onDrop={(e) => {
        if (!isFileDrag(e)) return;
        e.preventDefault();
        setDropping(false);
        const file = e.dataTransfer.files[0];
        if (file) void upload(file);
      }}
    >
      <div className={`device ${mode}`} style={{ padding: BEZEL }}>
        <span className="device-port" aria-hidden="true" />
        <div
          className="screen"
          style={{ width: size, height: size }}
          onClick={(e) => {
            if (e.target === e.currentTarget) selectCell(null);
          }}
        >
          {content}
        </div>
      </div>
      {picture.failed ? (
        <div className="canvas-warn">The daemon did not return a picture for this page.</div>
      ) : null}
      {costLine}
    </div>
  );
}

const px = (r: Rect, z: number): CSSProperties => ({
  left: r.x * z,
  top: r.y * z,
  width: r.w * z,
  height: r.h * z,
});

function EditOverlay(props: {
  focus: Focus;
  zoom: number;
  drag: DragData | null;
  over: DropData | null;
  src: string;
}) {
  const { focus: f, zoom, drag, over } = props;
  const doc = useEditor((s) => s.doc);
  const page = doc?.profiles[f.ref.pi]?.pages[f.ref.gi];
  const [resize, setResize] = useState<[number, number] | null>(null);
  const box = useRef<HTMLDivElement>(null);
  if (!page) return null;
  const g = gridGeom(f.cols, f.rows, f.strip);
  const key = f.ki >= 0 ? f.key : undefined;
  const span: [number, number] = resize ?? [key?.span?.[0] ?? 1, key?.span?.[1] ?? 1];
  const sel = f.cell
    ? key
      ? cellRect(g, key.at[0], key.at[1], span)
      : cellRect(g, f.cell[0], f.cell[1])
    : undefined;

  // Where a drag would land: the footprint of the dragged thing at the hovered cell.
  let target: { rect: Rect; ok: boolean } | null = null;
  if (drag && over) {
    if (drag.type === 'palette') {
      target = { rect: cellRect(g, over.col, over.row).body, ok: true };
    } else {
      const k = page.keys[drag.ki];
      const sp: [number, number] = [k?.span?.[0] ?? 1, k?.span?.[1] ?? 1];
      const other = keyIndexAt(page.keys, over.col, over.row);
      const swap = other >= 0 && other !== drag.ki && sp[0] === 1 && sp[1] === 1;
      const ok = swap || canSpan(page.keys, drag.ki, [over.col, over.row], sp, f.cols, f.rows);
      target = { rect: cellRect(g, over.col, over.row, sp).body, ok };
    }
  }

  return (
    <div className="overlay" ref={box} style={{ ['--r' as string]: `${g.radius * zoom}px` }}>
      {allCells(g).map((c) => (
        <CellSlot
          key={`${c.col},${c.row}`}
          col={c.col}
          row={c.row}
          rect={c}
          zoom={zoom}
          keys={page.keys}
          drag={drag}
        />
      ))}
      {page.keys.map((k, ki) => (
        <KeyHandle
          key={`${ki}:${k.id ?? ''}`}
          k={k}
          ki={ki}
          g={g}
          zoom={zoom}
          src={props.src}
          selected={f.ki === ki}
        />
      ))}
      {target ? (
        <div
          className={`drop-target ${target.ok ? 'ok' : 'bad'}`}
          style={px(target.rect, zoom)}
          aria-hidden="true"
        />
      ) : null}
      {sel && !drag ? (
        <div
          className={`sel ${key ? 'on-key' : 'on-cell'} ${resize ? 'resizing' : ''}`}
          style={px(sel.body, zoom)}
        >
          {key ? (
            <>
              <span className="sel-badge mono" data-testid="size-badge">
                {span[0]}×{span[1]}
              </span>
              <KeyMenu focus={f} />
              <ResizeHandle focus={f} k={key} g={g} zoom={zoom} box={box} onPreview={setResize} />
            </>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

function CellSlot(props: {
  col: number;
  row: number;
  rect: { body: Rect; cell: Rect };
  zoom: number;
  keys: readonly KeyDef[];
  drag: DragData | null;
}) {
  const { col, row, rect, zoom, keys, drag } = props;
  const selectCell = useEditor((s) => s.selectCell);
  const data: DropData = { col, row };
  const { setNodeRef } = useDroppable({ id: `cell:${col},${row}`, data });
  const occupied = keyIndexAt(keys, col, row) >= 0;
  const body = { ...rect.body, x: rect.body.x - rect.cell.x, y: rect.body.y - rect.cell.y };
  return (
    <div
      ref={setNodeRef}
      className={`slot ${occupied ? 'filled' : 'empty'} ${drag ? 'dragging' : ''}`}
      style={px(rect.cell, zoom)}
      data-testid={`cell-${col}-${row}`}
      onClick={() => selectCell([col, row])}
    >
      <div className="slot-body" style={px(body, zoom)}>
        {!occupied && !drag ? <Plus size={22} className="slot-plus" /> : null}
      </div>
    </div>
  );
}

function KeyHandle(props: {
  k: KeyDef;
  ki: number;
  g: GridGeom;
  zoom: number;
  src: string;
  selected: boolean;
}) {
  const { k, ki, g, zoom } = props;
  const selectCell = useEditor((s) => s.selectCell);
  const { body } = cellRect(g, k.at[0], k.at[1], k.span ?? [1, 1]);
  const data: DragData = { type: 'key', ki, src: props.src, body, radius: g.radius, zoom };
  const { attributes, listeners, setNodeRef, isDragging } = useDraggable({
    id: `key:${ki}:${k.id ?? ''}`,
    data,
  });
  return (
    <div
      ref={setNodeRef}
      className={`key-handle ${isDragging ? 'source' : ''} ${props.selected ? 'selected' : ''}`}
      style={px(body, zoom)}
      data-testid={`key-${k.id ?? `${k.at[0]}-${k.at[1]}`}`}
      aria-label={`Key ${k.face?.label ?? k.id ?? ''}`}
      {...attributes}
      {...listeners}
      onClick={(e) => {
        e.stopPropagation();
        selectCell([k.at[0], k.at[1]]);
      }}
    />
  );
}

function KeyMenu({ focus: f }: { focus: Focus }) {
  const doc = useEditor((s) => s.doc);
  const run = useEditor((s) => s.run);
  const selectCell = useEditor((s) => s.selectCell);
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const close = (e: PointerEvent): void => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    window.addEventListener('pointerdown', close);
    return () => window.removeEventListener('pointerdown', close);
  }, [open]);
  if (!doc) return null;
  const act = (fn: () => void): void => {
    fn();
    setOpen(false);
  };
  return (
    <div className="sel-menu" ref={ref}>
      <button
        className="sel-more"
        aria-label="Key menu"
        aria-expanded={open}
        onClick={(e) => {
          e.stopPropagation();
          setOpen(!open);
        }}
      >
        <MoreHorizontal size={14} />
      </button>
      {open ? (
        <div className="menu" role="menu">
          <button
            role="menuitem"
            onClick={() =>
              act(() => {
                const cmd = duplicateKey(doc, f.ref, f.ki);
                const op = cmd?.ops[0];
                if (run(cmd) && op?.op === 'insert') {
                  const at = (op.value as { at?: [number, number] }).at;
                  if (at) selectCell(at);
                }
              })
            }
          >
            <Copy size={14} /> Duplicate
          </button>
          <button
            role="menuitem"
            onClick={() =>
              act(() =>
                run(setValue(doc, [...keyPath(f.ref, f.ki), 'face'], undefined, 'Clear face')),
              )
            }
          >
            <Eraser size={14} /> Clear face
          </button>
          <button
            role="menuitem"
            className="danger"
            onClick={() => act(() => run(deleteKey(doc, f.ref, f.ki)))}
          >
            <Trash2 size={14} /> Delete
          </button>
        </div>
      ) : null}
    </div>
  );
}

/** Drag the round handle to change `span`, snapped to cells; overlaps and overflow are refused. */
function ResizeHandle(props: {
  focus: Focus;
  k: KeyDef;
  g: GridGeom;
  zoom: number;
  box: RefObject<HTMLDivElement | null>;
  onPreview: (span: [number, number] | null) => void;
}) {
  const { focus: f, k, g, zoom, box, onPreview } = props;
  const store = useEditorStore();
  const last = useRef<[number, number] | null>(null);
  const keysNow = (): readonly KeyDef[] =>
    store.getState().doc?.profiles[f.ref.pi]?.pages[f.ref.gi]?.keys ?? [];
  const spanAt = (e: ReactPointerEvent<HTMLButtonElement>): [number, number] | null => {
    const r = box.current?.getBoundingClientRect();
    if (!r) return null;
    const x = Math.min(479, Math.max(0, (e.clientX - r.left) / zoom));
    const y = Math.min(479, Math.max(g.top, (e.clientY - r.top) / zoom));
    const cell = hitCell(g, x, y);
    return cell ? spanTo(k.at, cell) : null;
  };
  return (
    <button
      className="sel-resize"
      aria-label="Resize key"
      data-testid="resize-handle"
      onClick={(e) => e.stopPropagation()}
      onPointerDown={(e) => {
        e.stopPropagation();
        e.preventDefault();
        e.currentTarget.setPointerCapture(e.pointerId);
        last.current = null;
      }}
      onPointerMove={(e) => {
        if (!e.currentTarget.hasPointerCapture(e.pointerId)) return;
        const want = spanAt(e);
        if (want && canSpan(keysNow(), f.ki, k.at, want, f.cols, f.rows)) {
          last.current = want;
          onPreview(want);
        }
      }}
      onPointerUp={(e) => {
        e.currentTarget.releasePointerCapture(e.pointerId);
        const want = last.current;
        onPreview(null);
        last.current = null;
        const s = store.getState();
        if (want && s.doc) s.run(resizeKey(s.doc, f.ref, f.ki, want));
      }}
    />
  );
}

function LiveOverlay({ zoom }: { zoom: number }) {
  const client = useClient();
  const doc = useEditor((s) => s.doc);
  const mirror = useEditor((s) => s.mirror);
  const toast = useEditor((s) => s.toast);
  const [pressed, setPressed] = useState<string | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const longFired = useRef(false);
  const profile = doc?.profiles.find((p) => p.id === mirror?.profile);
  const page = profile?.pages.find((g) => g.id === mirror?.page);
  if (!profile || !page) return null;
  const [cols, rows] = page.grid ?? profile.grid;
  const g = gridGeom(cols, rows, page.strip !== false);
  const press = (k: KeyDef, gesture: 'tap' | 'long'): void => {
    client
      .press(profile.id, page.id, wireKeyId(k), gesture)
      .catch((e: unknown) => toast('error', `Press failed: ${String(e)}`));
  };
  return (
    <div className="overlay live" style={{ ['--r' as string]: `${g.radius * zoom}px` }}>
      {page.keys.map((k) => {
        const id = wireKeyId(k);
        const { body } = cellRect(g, k.at[0], k.at[1], k.span ?? [1, 1]);
        return (
          <button
            key={id}
            className={`live-key ${pressed === id ? 'pressed' : ''}`}
            style={px(body, zoom)}
            aria-label={`Press ${k.face?.label ?? id}`}
            onPointerDown={() => {
              setPressed(id);
              longFired.current = false;
              timer.current = setTimeout(() => {
                longFired.current = true;
                press(k, 'long');
              }, 500);
            }}
            onPointerUp={() => {
              clearTimeout(timer.current);
              setPressed(null);
              if (!longFired.current) press(k, 'tap');
            }}
            onPointerLeave={() => {
              clearTimeout(timer.current);
              setPressed(null);
            }}
          />
        );
      })}
    </div>
  );
}

function OfflineCard() {
  const init = useEditor((s) => s.init);
  const error = useEditor((s) => s.loadError);
  return (
    <div className="offline-card" role="alert">
      <div className="chip lg" style={{ ['--c' as string]: 'var(--coral)' }}>
        <Plug size={20} />
      </div>
      <h2>Can't reach the streamy daemon</h2>
      <p className="dim">
        The editor talks to the daemon on this Mac. Start it, then retry. Open the editor from the
        URL that <span className="mono">streamy up</span> prints so the token is included.
      </p>
      <pre className="mono">streamy up --open</pre>
      {error ? <p className="mono err-text">{error}</p> : null}
      <button className="btn primary" onClick={() => void init()}>
        <RefreshCw size={16} /> Retry
      </button>
    </div>
  );
}
