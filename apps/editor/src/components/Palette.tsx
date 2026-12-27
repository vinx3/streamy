import { useDraggable } from '@dnd-kit/core';
import {
  AppWindow,
  ChevronDown,
  Compass,
  Clapperboard,
  Monitor,
  Puzzle,
  Search,
  Sparkles,
  Timer,
  X,
  type LucideIcon,
} from 'lucide-react';
import { useMemo, useState } from 'react';
import type { CatalogEntry, PackKey } from '../api/types.js';
import type { EntryKind } from '../model/keys.js';
import { duplicatesNav, linkedProfiles, navItems } from '../model/nav.js';
import { packGroups, presetKind, type PackGroup } from '../model/packs.js';
import { blurbOf, chipTone, paletteGroups, type PaletteGroup } from '../model/palette.js';
import { allEntries, useClient, useEditor } from '../store/context.js';
import type { DragData } from './dnd.js';
import { Segmented } from './controls.js';
import { toneVar } from './tones.js';

const GROUP_ICON: Readonly<Record<PaletteGroup['icon'], LucideIcon>> = {
  apps: AppWindow,
  media: Clapperboard,
  productivity: Timer,
  device: Monitor,
  more: Sparkles,
  plugin: Puzzle,
};

export function Palette() {
  const catalog = useEditor((s) => s.catalog);
  const [kind, setKind] = useState<EntryKind>('action');
  const [q, setQ] = useState('');
  const [closed, setClosed] = useState<ReadonlySet<string>>(new Set());
  const doc = useEditor((s) => s.doc);
  const editing = useEditor((s) => s.selection?.profile);
  const groups = useMemo(() => paletteGroups(catalog, kind, q), [catalog, kind, q]);
  const nav = useMemo(
    () => (kind === 'action' ? navItems(doc, catalog, editing, q) : []),
    [doc, catalog, editing, kind, q],
  );
  const packs = useMemo(() => {
    if (kind !== 'action') return [];
    // "Open <pack>" is already in Navigation when that pack's profile exists.
    const linked = linkedProfiles(nav);
    return packGroups(catalog, q)
      .map((g) => ({ ...g, items: g.items.filter((it) => !duplicatesNav(it.key, linked)) }))
      .filter((g) => g.items.length > 0);
  }, [catalog, kind, q, nav]);
  const navOpen = !closed.has('nav') || q.trim() !== '';
  // Pack groups start collapsed: there are many of them and they are long.
  const [openPacks, setOpenPacks] = useState<ReadonlySet<string>>(new Set());
  const togglePack = (id: string): void =>
    setOpenPacks((s) => {
      const n = new Set(s);
      if (n.has(id)) n.delete(id);
      else n.add(id);
      return n;
    });
  const toggle = (id: string): void =>
    setClosed((s) => {
      const n = new Set(s);
      if (n.has(id)) n.delete(id);
      else n.add(id);
      return n;
    });

  return (
    <aside className="palette" aria-label="Palette">
      <div className="palette-top">
        <Segmented
          label="Palette kind"
          stretch
          value={kind}
          onChange={setKind}
          options={[
            {
              value: 'action',
              label: (
                <>
                  Actions <span className="count">{allEntries(catalog, 'action').length}</span>
                </>
              ),
            },
            {
              value: 'tile',
              label: (
                <>
                  Widgets <span className="count">{allEntries(catalog, 'tile').length}</span>
                </>
              ),
            },
          ]}
        />
        <div className="search">
          <Search size={16} aria-hidden="true" />
          <input
            value={q}
            onChange={(e) => setQ(e.target.value)}
            placeholder={`Search ${kind === 'action' ? 'actions' : 'widgets'}`}
            aria-label="Search palette"
            spellCheck={false}
          />
          {q ? (
            <button className="icon-btn xs" onClick={() => setQ('')} aria-label="Clear search">
              <X size={14} />
            </button>
          ) : null}
        </div>
      </div>
      <div className="palette-scroll">
        {!catalog ? <PaletteSkeleton /> : null}
        {nav.length > 0 ? (
          <section className="pgroup" data-testid="palette-nav">
            <button
              className={`pgroup-head ${navOpen ? 'open' : ''}`}
              onClick={() => toggle('nav')}
              aria-expanded={navOpen}
            >
              <Compass size={16} aria-hidden="true" />
              <span>Navigation</span>
              <ChevronDown size={16} className="pgroup-caret" aria-hidden="true" />
            </button>
            {navOpen ? (
              <div className="pgroup-list">
                {nav.map((it) => (
                  <PaletteCard
                    key={it.entry.id}
                    kind="action"
                    entry={it.entry}
                    preset={it.preset}
                    {...(it.pick ? { pick: true } : {})}
                  />
                ))}
              </div>
            ) : null}
          </section>
        ) : null}
        {catalog && groups.length === 0 && packs.length === 0 && nav.length === 0 ? (
          <div className="empty-note">
            Nothing matches “{q}”. Try a shorter word, or switch to{' '}
            {kind === 'action' ? 'Widgets' : 'Actions'}.
          </div>
        ) : null}
        {groups.map((g) => {
          const Icon = GROUP_ICON[g.icon];
          const open = !closed.has(g.id) || q.trim() !== '';
          return (
            <section key={g.id} className="pgroup">
              <button
                className={`pgroup-head ${open ? 'open' : ''}`}
                onClick={() => toggle(g.id)}
                aria-expanded={open}
              >
                <Icon size={16} aria-hidden="true" />
                <span>{g.title}</span>
                <ChevronDown size={16} className="pgroup-caret" aria-hidden="true" />
              </button>
              {open && g.error ? <PluginError group={g} /> : null}
              {open ? (
                <div className="pgroup-list">
                  {g.entries.map((e) => (
                    <PaletteCard key={e.id} kind={kind} entry={e} />
                  ))}
                </div>
              ) : null}
            </section>
          );
        })}
        {packs.length > 0 ? <div className="pgroup-divider">From packs</div> : null}
        {packs.map((g) => (
          <PackPaletteGroup
            key={g.pack.id}
            group={g}
            open={openPacks.has(g.pack.id) || q.trim() !== ''}
            onToggle={() => togglePack(g.pack.id)}
          />
        ))}
      </div>
    </aside>
  );
}

function PackPaletteGroup(props: { group: PackGroup; open: boolean; onToggle: () => void }) {
  const client = useClient();
  const { pack, items, missing } = props.group;
  const [iconOk, setIconOk] = useState(true);
  return (
    <section className="pgroup" data-testid={`palette-pack-${pack.id}`}>
      <button
        className={`pgroup-head ${props.open ? 'open' : ''}`}
        onClick={props.onToggle}
        aria-expanded={props.open}
      >
        {iconOk ? (
          <img
            className="pgroup-img"
            src={client.iconUrl(pack.icon, 16, pack.tone)}
            width={16}
            height={16}
            alt=""
            onError={() => setIconOk(false)}
          />
        ) : (
          <Puzzle size={16} aria-hidden="true" />
        )}
        <span>{pack.name}</span>
        <span className="pgroup-count">{items.length}</span>
        <ChevronDown size={16} className="pgroup-caret" aria-hidden="true" />
      </button>
      {props.open && missing.length > 0 ? (
        <p className="pgroup-note">
          Needs the {missing.join(', ')} plugin; add the pack from Packs to turn it on.
        </p>
      ) : null}
      {props.open ? (
        <div className="pgroup-list">
          {items.map((it) => (
            <PaletteCard
              key={it.entry.id}
              kind={presetKind(it.key)}
              entry={it.entry}
              preset={it.key}
            />
          ))}
        </div>
      ) : null}
    </section>
  );
}

function PluginError({ group }: { group: PaletteGroup }) {
  const setDrawer = useEditor((s) => s.setDrawer);
  return (
    <p className="pgroup-note">
      {group.title} is not available right now: {group.error}{' '}
      <button className="link-btn" onClick={() => setDrawer(true, 'logs')}>
        Open the logs
      </button>
    </p>
  );
}

function PaletteCard({
  kind,
  entry,
  preset,
  pick,
}: {
  kind: EntryKind;
  entry: CatalogEntry;
  preset?: PackKey;
  pick?: boolean;
}) {
  const client = useClient();
  const data: DragData = {
    type: 'palette',
    kind,
    entry,
    ...(preset ? { preset } : {}),
    ...(pick ? { pick } : {}),
  };
  const { attributes, listeners, setNodeRef, isDragging } = useDraggable({
    id: `palette:${kind}:${entry.id}`,
    data,
  });
  const tone = chipTone(entry);
  return (
    <div
      ref={setNodeRef}
      className={`pcard ${isDragging ? 'dragging' : ''}`}
      data-testid={`palette-${entry.id}`}
      {...attributes}
      {...listeners}
    >
      <span className="chip" style={{ ['--c' as string]: toneVar(tone) }}>
        {entry.icon ? (
          <img
            src={client.iconUrl(entry.icon, 18, tone)}
            width={18}
            height={18}
            alt=""
            draggable={false}
          />
        ) : null}
      </span>
      <span className="pcard-text">
        <span className="pcard-title">{entry.title}</span>
        <span className="pcard-desc">{blurbOf(kind, entry)}</span>
      </span>
      <Footprint tone={tone} />
    </div>
  );
}

/** A tiny 3 x 3 glass with the default 1 x 1 footprint filled. */
function Footprint({ tone }: { tone: string }) {
  return (
    <svg className="footprint" width="26" height="22" viewBox="0 0 26 22" aria-hidden="true">
      <rect x="0.5" y="0.5" width="25" height="21" rx="4" className="fp-frame" />
      {[0, 1, 2].flatMap((r) =>
        [0, 1, 2].map((c) => (
          <rect
            key={`${c}${r}`}
            x={3 + c * 7}
            y={3 + r * 5.5}
            width="6"
            height="4.5"
            rx="1.2"
            className={c === 0 && r === 0 ? '' : 'fp-cell'}
            style={c === 0 && r === 0 ? { fill: toneVar(tone) } : undefined}
          />
        )),
      )}
    </svg>
  );
}

function PaletteSkeleton() {
  return (
    <div className="skeleton-list" aria-hidden="true">
      {Array.from({ length: 6 }, (_, i) => (
        <div key={i} className="skeleton-card" />
      ))}
    </div>
  );
}
