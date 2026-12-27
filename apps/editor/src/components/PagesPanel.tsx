import { useDraggable } from '@dnd-kit/core';
import { SortableContext, useSortable, verticalListSortingStrategy } from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import { ChevronRight, GripVertical, Link2, Pencil, Plus, Trash2 } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { addPage, addProfile, deletePage, deleteProfile, freshId, setValue } from '../model/ops.js';
import { addLinkInFreeCell, navEntry, navPreset, type NavTarget } from '../model/nav.js';
import { focusOf, useEditor, useEditorStore } from '../store/context.js';
import type { DragData } from './dnd.js';
import { toneVar } from './tones.js';

// ------------------------------------------------------------------ page tree

export function PagesPanel() {
  const doc = useEditor((s) => s.doc);
  const run = useEditor((s) => s.run);
  const select = useEditor((s) => s.select);
  if (!doc) return <div className="empty-note">No valid config loaded.</div>;
  const onAddProfile = (): void => {
    const id = freshId(
      doc.profiles.map((p) => p.id),
      'profile',
    );
    if (run(addProfile(doc, id, 'New profile'))) select({ profile: id, page: 'main', cell: null });
  };
  return (
    <div className="inspector" data-testid="pages-panel">
      <header className="insp-head">
        <div className="insp-text">
          <h2>Pages</h2>
          <p>
            Drag a page onto the device to add a key that opens it. Drag the grip to reorder,
            double-click to rename.
          </p>
        </div>
      </header>
      <div className="tree">
        {doc.profiles.map((p, pi) => (
          <ProfileNode key={p.id} pi={pi} />
        ))}
      </div>
      <div className="insp-foot">
        <button className="btn" onClick={onAddProfile}>
          <Plus size={16} /> New profile
        </button>
      </div>
    </div>
  );
}

function ProfileNode({ pi }: { pi: number }) {
  const profile = useEditor((s) => s.doc?.profiles[pi]);
  const doc = useEditor((s) => s.doc);
  const sel = useEditor((s) => s.selection);
  const run = useEditor((s) => s.run);
  const select = useEditor((s) => s.select);
  const [open, setOpen] = useState(true);
  const [renaming, setRenaming] = useState(false);
  const [armed, setArmed] = useState(false);
  if (!profile || !doc) return null;
  // Sorting runs in the app's one DndContext (App.tsx), so page rows can also drop on the device.
  const ids = profile.pages.map((g) => `sort:${profile.id}/${g.id}`);
  const onAddPage = (): void => {
    const id = freshId(
      profile.pages.map((g) => g.id),
      'page',
    );
    if (run(addPage(doc, pi, id, 'New page'))) {
      select({ profile: profile.id, page: id, cell: null });
      setOpen(true);
    }
  };
  const onDelete = (): void => {
    if (!armed) {
      setArmed(true);
      setTimeout(() => setArmed(false), 2500);
      return;
    }
    run(deleteProfile(doc, pi));
  };

  return (
    <div className="tree-profile">
      <div className={`tree-row profile ${sel?.profile === profile.id ? 'current' : ''}`}>
        <button
          className={`disclose ${open ? 'open' : ''}`}
          onClick={() => setOpen(!open)}
          aria-label={open ? 'Collapse' : 'Expand'}
        >
          <ChevronRight size={14} />
        </button>
        <span className="tone-dot" style={{ background: toneVar(profile.tone ?? 'neutral') }} />
        {renaming ? (
          <InlineEdit
            value={profile.name}
            onDone={(v) => {
              setRenaming(false);
              if (v) run(setValue(doc, ['profiles', pi, 'name'], v, 'Rename profile'));
            }}
          />
        ) : (
          <span
            className="tree-name"
            onDoubleClick={() => setRenaming(true)}
            title="Double-click to rename"
          >
            {profile.name}
          </span>
        )}
        <span className="tree-meta mono">{profile.when?.length ? 'auto' : ''}</span>
        <span className="tree-actions">
          <button className="icon-btn xs" onClick={() => setRenaming(true)} title="Rename profile">
            <Pencil size={12} />
          </button>
          {doc.profiles.length > 1 ? (
            <button
              className={`icon-btn xs ${armed ? 'danger' : ''}`}
              onClick={onDelete}
              title={armed ? 'Click again to delete' : 'Delete profile'}
            >
              <Trash2 size={12} />
            </button>
          ) : null}
          <button className="icon-btn xs" onClick={onAddPage} title="Add page">
            <Plus size={12} />
          </button>
        </span>
      </div>
      {open ? (
        <>
          <SortableContext items={ids} strategy={verticalListSortingStrategy}>
            <ul className="tree-pages">
              {profile.pages.map((g, gi) => (
                <PageNode key={g.id} pi={pi} gi={gi} sortId={ids[gi] ?? g.id} />
              ))}
            </ul>
          </SortableContext>
          <button className="link-btn tree-add" onClick={onAddPage}>
            <Plus size={14} /> Add page
          </button>
        </>
      ) : null}
    </div>
  );
}

function PageNode({ pi, gi, sortId }: { pi: number; gi: number; sortId: string }) {
  const doc = useEditor((s) => s.doc);
  const mirror = useEditor((s) => s.mirror);
  const sel = useEditor((s) => s.selection);
  const run = useEditor((s) => s.run);
  const select = useEditor((s) => s.select);
  const [renaming, setRenaming] = useState(false);
  const [armed, setArmed] = useState(false);
  const store = useEditorStore();
  const catalog = useEditor((s) => s.catalog);
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({
    id: sortId,
    data: { type: 'page-sort', pi, gi },
  });
  const profile = doc?.profiles[pi];
  const page = profile?.pages[gi];
  const target: NavTarget = { mode: 'page', profile: profile?.id ?? '', page: page?.id ?? '' };
  const link: DragData | undefined = doc
    ? {
        type: 'palette',
        kind: 'action',
        entry: {
          ...navEntry(doc, catalog, target),
          title: `Open ${page?.title ?? page?.id ?? ''}`,
        },
        preset: navPreset(doc, catalog, target),
      }
    : undefined;
  const drag = useDraggable({ id: `pagelink:${sortId}`, data: link, disabled: !link });
  if (!doc || !profile || !page) return null;
  const addLinkHere = (): void => {
    const s = store.getState();
    const f = focusOf(s);
    if (!s.doc || !f) return;
    const r = addLinkInFreeCell(s.doc, catalog, f.ref, target);
    if (!r) {
      s.toast(
        'info',
        'No free cell on the page you are editing; drag this page onto a key to replace it',
      );
      return;
    }
    if (s.run(r.cmd)) s.selectCell(r.at);
  };
  const active = sel?.profile === profile.id && sel.page === page.id;
  const shown = mirror?.profile === profile.id && mirror.page === page.id;
  const onDelete = (): void => {
    if (!armed) {
      setArmed(true);
      setTimeout(() => setArmed(false), 2500);
      return;
    }
    run(deletePage(doc, { pi, gi }));
  };
  return (
    <li
      ref={setNodeRef}
      style={{ transform: CSS.Translate.toString(transform), transition }}
      className={`tree-row page ${active ? 'active' : ''} ${isDragging ? 'dragging' : ''}`}
      onClick={() => select({ profile: profile.id, page: page.id, cell: null })}
      data-testid={`page-${profile.id}-${page.id}`}
    >
      <span className="grip" {...attributes} {...listeners} aria-label="Reorder page">
        <GripVertical size={12} />
      </span>
      <span
        ref={drag.setNodeRef}
        className={`page-link ${drag.isDragging ? 'dragging' : ''}`}
        {...drag.attributes}
        {...drag.listeners}
        aria-label={`Drag to add a key that opens ${page.title ?? page.id}`}
        title="Drag onto the device to add a key that opens this page"
        data-testid={`page-link-${profile.id}-${page.id}`}
      >
        <Link2 size={13} className="page-glyph" aria-hidden="true" />
      </span>
      {renaming ? (
        <InlineEdit
          value={page.title ?? page.id}
          onDone={(v) => {
            setRenaming(false);
            if (v) run(setValue(doc, ['profiles', pi, 'pages', gi, 'title'], v, 'Rename page'));
          }}
        />
      ) : (
        <span
          className="tree-name"
          onDoubleClick={() => setRenaming(true)}
          {...drag.listeners}
          title="Drag onto the device to add a key that opens this page"
        >
          {page.title ?? page.id}
        </span>
      )}
      {shown ? <span className="dot on" title="On the device now" /> : null}
      <span className="tree-meta mono">{page.keys.length}</span>
      <span className="tree-actions" onClick={(e) => e.stopPropagation()}>
        <button
          className="icon-btn xs"
          onClick={addLinkHere}
          title="Add a key that opens this page…"
          aria-label="Add a key that opens this page"
        >
          <Link2 size={12} />
        </button>
        <button className="icon-btn xs" onClick={() => setRenaming(true)} title="Rename page">
          <Pencil size={12} />
        </button>
        {profile.pages.length > 1 ? (
          <button
            className={`icon-btn xs ${armed ? 'danger' : ''}`}
            onClick={onDelete}
            title={armed ? 'Click again to delete' : 'Delete page'}
          >
            <Trash2 size={12} />
          </button>
        ) : null}
      </span>
    </li>
  );
}

function InlineEdit({ value, onDone }: { value: string; onDone: (v: string | null) => void }) {
  const [v, setV] = useState(value);
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => {
    ref.current?.select();
  }, []);
  return (
    <input
      ref={ref}
      className="inline-edit"
      value={v}
      autoFocus
      onClick={(e) => e.stopPropagation()}
      onChange={(e) => setV(e.target.value)}
      onBlur={() => onDone(v.trim() || null)}
      onKeyDown={(e) => {
        if (e.key === 'Enter') onDone(v.trim() || null);
        if (e.key === 'Escape') onDone(null);
      }}
    />
  );
}
