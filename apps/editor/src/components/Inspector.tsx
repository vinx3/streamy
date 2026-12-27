import type { Json, JsonObject } from '@streamy/types';
import { Copy, Link2, MousePointer2, Plus, SquareDashed, Trash2 } from 'lucide-react';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import type { CatalogEntry, Config, KeyDef } from '../api/types.js';
import { canSpan } from '../model/grid.js';
import { changeEntry, entryIdOf, kindOf, newKeyFor, type EntryKind } from '../model/keys.js';
import {
  addKey,
  deleteKey,
  duplicateKey,
  keyPath,
  resizeKey,
  setValue,
  type Path,
} from '../model/ops.js';
import {
  NAV,
  addLinkInFreeCell,
  applyNavFace,
  defaultLinkTarget,
  defaultPageRef,
  firmwareOlder,
  linkKey,
  pageChoices,
  reachability,
  setNavTarget,
  setSwipeUp,
  suggestedFace,
  swipeUpTarget,
  type NavTarget,
} from '../model/nav.js';
import { blurbOf, chipTone } from '../model/palette.js';
import {
  allEntries,
  findEntry,
  useClient,
  useEditor,
  useFocus,
  type Focus,
} from '../store/context.js';
import { Row, Section, Segmented, Select, Slider, Stepper, Switch, TextInput } from './controls.js';
import { AppPicker, IconField, ParamsForm } from './forms.js';
import { PagesPanel } from './PagesPanel.js';
import { BackgroundSection, CardsSection } from './Look.js';
import { PacksPanel } from './PacksPanel.js';
import { TONE_INK, toneVar } from './tones.js';

type Tab = 'content' | 'face' | 'behaviour';

export function Inspector() {
  const doc = useEditor((s) => s.doc);
  const mode = useEditor((s) => s.mode);
  const panel = useEditor((s) => s.panel);
  const [tab, setTab] = useState<Tab>('content');
  const pagePicker = useEditor((s) => s.pagePicker);
  useEffect(() => {
    if (pagePicker) setTab('content');
  }, [pagePicker]);
  const f = useFocus();
  let body: ReactNode;
  if (!doc || !f) {
    body = (
      <div className="inspector-empty">
        <MousePointer2 size={22} />
        <p>Nothing to inspect yet.</p>
      </div>
    );
  } else if (f.cell && f.key) {
    body = <KeyInspector doc={doc} f={f} k={f.key} tab={tab} setTab={setTab} />;
  } else if (f.cell) {
    body = (
      <>
        <EmptyCell doc={doc} f={f} cell={f.cell} />
        <PagePanel doc={doc} f={f} compact />
      </>
    );
  } else if (panel === 'pages') {
    body = <PagesPanel />;
  } else if (panel === 'packs') {
    body = <PacksPanel />;
  } else {
    body = <PagePanel doc={doc} f={f} />;
  }
  return (
    <aside className={`inspector-pane ${mode === 'live' ? 'muted' : ''}`} aria-label="Inspector">
      {body}
    </aside>
  );
}

/** Run a set/remove at `path`, merging consecutive edits of the same field into one undo. */
function useEdit(): (path: Path, value: Json | undefined, label: string) => void {
  const run = useEditor((s) => s.run);
  const doc = useEditor((s) => s.doc);
  return (path, value, label) => {
    if (!doc) return;
    const cmd = setValue(doc, path, value, label);
    run(cmd ? { ...cmd, coalesce: path.join('.') } : null);
  };
}

function Chip({
  icon,
  tone,
  size = 20,
}: {
  icon: string | undefined;
  tone: string;
  size?: number;
}) {
  const client = useClient();
  return (
    <span className="chip lg" style={{ ['--c' as string]: toneVar(tone) }}>
      {icon ? (
        <img src={client.iconUrl(icon, size, tone)} width={size} height={size} alt="" />
      ) : null}
    </span>
  );
}

// ------------------------------------------------------------------ key

function KeyInspector(props: {
  doc: Config;
  f: Focus;
  k: KeyDef;
  tab: Tab;
  setTab: (t: Tab) => void;
}) {
  const { doc, f, k, tab, setTab } = props;
  const catalog = useEditor((s) => s.catalog);
  const run = useEditor((s) => s.run);
  const selectCell = useEditor((s) => s.selectCell);
  const kind = kindOf(k);
  const entry = findEntry(catalog, kind, entryIdOf(k));
  const kp = keyPath(f.ref, f.ki);
  const tone = k.face?.tone ?? (entry ? chipTone(entry) : 'neutral');
  return (
    <div className="inspector" data-testid="key-inspector">
      <header className="insp-head">
        <Chip icon={k.face?.icon ?? entry?.icon} tone={tone} />
        <div className="insp-text">
          <h2>{k.face?.label || entry?.title || k.id || 'Key'}</h2>
          <p>
            {entry
              ? `${entry.title}. ${blurbOf(kind, entry)}`
              : `${entryIdOf(k)} is not installed.`}
          </p>
        </div>
      </header>
      <div className="insp-tabs">
        <Segmented
          label="Inspector tab"
          stretch
          value={tab}
          onChange={setTab}
          options={[
            { value: 'content', label: 'Content' },
            { value: 'face', label: 'Face' },
            { value: 'behaviour', label: 'Behaviour' },
          ]}
        />
      </div>
      <div className="insp-body">
        {tab === 'content' ? <ContentTab doc={doc} f={f} k={k} kp={kp} entry={entry} /> : null}
        {tab === 'face' ? <FaceTab k={k} kp={kp} entry={entry} /> : null}
        {tab === 'behaviour' ? <BehaviourTab k={k} kp={kp} /> : null}
      </div>
      <footer className="insp-foot">
        <button
          className="btn"
          onClick={() => {
            const cmd = duplicateKey(doc, f.ref, f.ki);
            const op = cmd?.ops[0];
            if (run(cmd) && op?.op === 'insert') {
              const at = (op.value as { at?: [number, number] }).at;
              if (at) selectCell(at);
            }
          }}
          title="Duplicate into the next free cell (⌘D)"
        >
          <Copy size={16} /> Duplicate
        </button>
        <button
          className="btn primary"
          onClick={() => run(deleteKey(doc, f.ref, f.ki))}
          title="Delete (⌫)"
        >
          <Trash2 size={16} /> Delete
        </button>
      </footer>
    </div>
  );
}

function ContentTab(props: {
  doc: Config;
  f: Focus;
  k: KeyDef;
  kp: Path;
  entry: CatalogEntry | undefined;
}) {
  const { doc, f, k, kp, entry } = props;
  const catalog = useEditor((s) => s.catalog);
  const run = useEditor((s) => s.run);
  const edit = useEdit();
  const kind = kindOf(k);
  const switchTo = (nextKind: EntryKind, id: string): void => {
    const e = findEntry(catalog, nextKind, id);
    if (e) run(changeEntry(doc, f.ref, f.ki, nextKind, e));
  };
  const keys = doc.profiles[f.ref.pi]?.pages[f.ref.gi]?.keys ?? [];
  const span: [number, number] = [k.span?.[0] ?? 1, k.span?.[1] ?? 1];
  const fits = (s: [number, number]): boolean => canSpan(keys, f.ki, k.at, s, f.cols, f.rows);
  const resize = (s: [number, number]): void => {
    run(resizeKey(doc, f.ref, f.ki, s));
  };
  return (
    <>
      <Section>
        <Row label="Kind">
          {() => (
            <Segmented
              label="Kind"
              stretch
              value={kind}
              onChange={(v) => {
                const first = allEntries(catalog, v)[0];
                if (v !== kind && first) switchTo(v, first.id);
              }}
              options={[
                { value: 'action', label: 'Action' },
                { value: 'tile', label: 'Widget' },
              ]}
            />
          )}
        </Row>
        <Row label={kind === 'action' ? 'Action' : 'Widget'}>
          {(id) => (
            <EntrySelect
              id={id}
              kind={kind}
              value={entryIdOf(k)}
              onChange={(v) => switchTo(kind, v)}
            />
          )}
        </Row>
      </Section>
      <Section title="Settings">
        <ParamsForm
          entry={entry}
          value={k.with}
          onSet={(rel, v) => edit([...kp, 'with', ...rel], v, 'Edit setting')}
          {...(k.do === NAV
            ? { onTarget: (t: NavTarget) => run(setNavTarget(doc, catalog, f.ref, f.ki, t)) }
            : {})}
          testId="params-form"
        />
        {k.do === NAV ? <FaceOffer doc={doc} f={f} k={k} /> : null}
      </Section>
      <Section title="Size">
        <div className="steppers">
          <Stepper
            label="Width"
            value={span[0]}
            onChange={(w) => resize([w, span[1]])}
            canDec={span[0] > 1}
            canInc={fits([span[0] + 1, span[1]])}
          />
          <Stepper
            label="Height"
            value={span[1]}
            onChange={(h) => resize([span[0], h])}
            canDec={span[1] > 1}
            canInc={fits([span[0], span[1] + 1])}
          />
        </div>
        <p className="note">
          In grid cells, from [{k.at[0]}, {k.at[1]}]. You can also drag the round handle on the key.
        </p>
      </Section>
    </>
  );
}

/** After a link changes target, offer the target's title and icon when the face differs. */
function FaceOffer({ doc, f, k }: { doc: Config; f: Focus; k: KeyDef }) {
  const catalog = useEditor((s) => s.catalog);
  const run = useEditor((s) => s.run);
  const want = suggestedFace(doc, catalog, k);
  if (!want?.label) return null;
  return (
    <div className="offer">
      <span>
        The face says <b>{k.face?.label ?? 'nothing'}</b>.
      </span>
      <button
        className="link-btn"
        onClick={() => run(applyNavFace(doc, catalog, f.ref, f.ki))}
        data-testid="use-page-face"
      >
        Use “{want.label}” and its icon
      </button>
    </div>
  );
}

function EntrySelect(props: {
  id?: string;
  kind: EntryKind;
  value: string;
  onChange: (id: string) => void;
}) {
  const catalog = useEditor((s) => s.catalog);
  const options = (catalog?.plugins ?? []).flatMap((p) =>
    (props.kind === 'action' ? p.actions : p.tiles).map((e) => ({
      value: e.id,
      label: e.title,
      group: p.name,
    })),
  );
  if (props.value && !options.some((o) => o.value === props.value)) {
    options.unshift({ value: props.value, label: `${props.value} (not installed)`, group: '' });
  }
  return <Select id={props.id} value={props.value} onChange={props.onChange} options={options} />;
}

// ------------------------------------------------------------------ face

function ToneDots(props: {
  value: string | undefined;
  onChange: (v: string | undefined) => void;
  allowProfile?: boolean;
}) {
  const catalog = useEditor((s) => s.catalog);
  const tones = catalog?.tones.length ? catalog.tones.map((t) => t.id) : Object.keys(TONE_INK);
  const list = props.allowProfile === false ? tones : [...tones, 'profile'];
  return (
    <div className="dots" role="radiogroup" aria-label="Tone">
      <button
        type="button"
        role="radio"
        aria-checked={props.value === undefined}
        aria-label="Default tone"
        className={`dot-btn none ${props.value === undefined ? 'active' : ''}`}
        title="Default"
        onClick={() => props.onChange(undefined)}
      />
      {list.map((t) => (
        <button
          key={t}
          type="button"
          role="radio"
          aria-checked={props.value === t}
          className={`dot-btn ${props.value === t ? 'active' : ''} ${t === 'profile' ? 'profile' : ''}`}
          style={{ ['--c' as string]: toneVar(t) }}
          title={t === 'profile' ? 'The profile tone' : t}
          aria-label={t}
          onClick={() => props.onChange(t)}
        />
      ))}
    </div>
  );
}

const LAYOUTS = [
  { value: 'stack', label: 'Icon over label' },
  { value: 'hero', label: 'Hero value' },
  { value: 'value', label: 'Value with sparkline' },
  { value: 'meter', label: 'Meter' },
  { value: 'bleed', label: 'Full-bleed art' },
];

function FaceTab({ k, kp, entry }: { k: KeyDef; kp: Path; entry: CatalogEntry | undefined }) {
  const catalog = useEditor((s) => s.catalog);
  const edit = useEdit();
  const face = k.face ?? {};
  const set = (field: string, v: string | undefined, label: string): void =>
    edit([...kp, 'face', field], v === '' ? undefined : v, label);
  const plates = catalog?.plateStyles ?? ['slab', 'tint', 'solid', 'ghost', 'bleed'];
  return (
    <Section testId="face-section">
      <Row label="Icon">
        {() => (
          <IconField
            value={face.icon ?? ''}
            onChange={(v) => set('icon', v, 'Edit icon')}
            {...(face.tone ? { tone: face.tone } : {})}
          />
        )}
      </Row>
      <Row label="Label" hint="Supports {{ expressions }}, e.g. {{ sys:cpu }}%">
        {(id) => (
          <TextInput
            id={id}
            value={face.label ?? ''}
            onChange={(v) => set('label', v, 'Edit label')}
            placeholder={entry?.defaultFace?.label ?? 'From the widget'}
            aria-label="Label"
          />
        )}
      </Row>
      <Row label="Colour">
        {() => <ToneDots value={face.tone} onChange={(v) => set('tone', v, 'Edit tone')} />}
      </Row>
      <Row label="Plate">
        {() => (
          <Segmented
            label="Plate style"
            stretch
            size="sm"
            value={face.plate ?? 'slab'}
            onChange={(v) => set('plate', v === 'slab' ? undefined : v, 'Edit plate')}
            options={plates.map((p) => ({
              value: p,
              label: p.charAt(0).toUpperCase() + p.slice(1),
            }))}
          />
        )}
      </Row>
      <Row label="Layout">
        {(id) => (
          <Select
            id={id}
            value={face.layout ?? ''}
            onChange={(v) => set('layout', v, 'Edit layout')}
            placeholder="Automatic"
            options={LAYOUTS}
          />
        )}
      </Row>
      {k.face ? (
        <div className="center">
          <button
            className="link-btn quiet"
            onClick={() => edit([...kp, 'face'], undefined, 'Reset face')}
          >
            Reset face
          </button>
        </div>
      ) : null}
    </Section>
  );
}

// ------------------------------------------------------------------ behaviour

type GestureName = 'tap' | 'long';

function BehaviourTab({ k, kp }: { k: KeyDef; kp: Path }) {
  const edit = useEdit();
  const kind = kindOf(k);
  return (
    <>
      {kind === 'action' ? (
        <Section title="Gestures">
          <Gesture k={k} kp={kp} g="tap" />
          <Gesture k={k} kp={kp} g="long" />
        </Section>
      ) : (
        <Section title="Gestures">
          <p className="note">Widgets handle their own presses.</p>
        </Section>
      )}
      <StatesSection k={k} kp={kp} />
      <Section title="Advanced">
        <Row label="Key id">
          {(id) => (
            <TextInput
              id={id}
              mono
              value={k.id ?? ''}
              onChange={(v) => edit([...kp, 'id'], v === '' ? undefined : v, 'Rename key')}
              placeholder={`${k.at[0]},${k.at[1]}`}
            />
          )}
        </Row>
        {kind === 'action' ? (
          <Row label="Fires on">
            {() => (
              <Segmented
                label="Trigger"
                stretch
                value={k.trigger ?? 'up'}
                onChange={(v) =>
                  edit([...kp, 'trigger'], v === 'up' ? undefined : v, 'Edit trigger')
                }
                options={[
                  { value: 'up', label: 'Release' },
                  { value: 'down', label: 'Press' },
                ]}
              />
            )}
          </Row>
        ) : null}
        <Row label="When the Mac is away">
          {() => (
            <Segmented
              label="Offline"
              stretch
              value={k.offline ?? 'dim'}
              onChange={(v) =>
                edit([...kp, 'offline'], v === 'dim' ? undefined : v, 'Edit offline')
              }
              options={[
                { value: 'dim', label: 'Dim' },
                { value: 'keep', label: 'Keep' },
                { value: 'hide', label: 'Hide' },
              ]}
            />
          )}
        </Row>
      </Section>
    </>
  );
}

function Gesture({ k, kp, g }: { k: KeyDef; kp: Path; g: GestureName }) {
  const catalog = useEditor((s) => s.catalog);
  const edit = useEdit();
  const actions = allEntries(catalog, 'action');
  const raw = k.on?.[g];
  const name = g === 'tap' ? 'Tap' : 'Long press';
  const path = [...kp, 'on', g];
  if (raw === undefined) {
    return (
      <div className="gesture">
        <div className="gesture-head">
          <span className="gesture-name">{name}</span>
          <span className="dim">{g === 'tap' ? 'Runs the key action' : 'Does nothing'}</span>
          <button
            className="link-btn"
            onClick={() => {
              const first = actions.find((a) => a.id === k.do) ?? actions[0];
              if (first) edit(path, { do: first.id, with: {} }, `Add ${g} action`);
            }}
          >
            <Plus size={14} /> {g === 'tap' ? 'Override' : 'Add'}
          </button>
        </div>
      </div>
    );
  }
  const step = (Array.isArray(raw) ? undefined : raw) as JsonObject | undefined;
  if (!step || typeof step['do'] !== 'string') {
    return (
      <div className="gesture">
        <div className="gesture-head">
          <span className="gesture-name">{name}</span>
          <span className="dim">A step list; edit it in the YAML</span>
          <button
            className="icon-btn xs"
            onClick={() => edit(path, undefined, `Remove ${g}`)}
            aria-label="Remove"
          >
            <Trash2 size={14} />
          </button>
        </div>
      </div>
    );
  }
  const id = step['do'];
  return (
    <div className="gesture open">
      <div className="gesture-head">
        <span className="gesture-name">{name}</span>
        <button
          className="icon-btn xs"
          onClick={() => edit(path, undefined, `Remove ${g}`)}
          aria-label={`Remove ${name}`}
        >
          <Trash2 size={14} />
        </button>
      </div>
      <EntrySelect
        kind="action"
        value={id}
        onChange={(v) => edit(path, { do: v, with: {} }, `Change ${g} action`)}
      />
      <ParamsForm
        entry={findEntry(catalog, 'action', id)}
        value={step['with'] as JsonObject | undefined}
        onSet={(rel, v) => edit([...path, 'with', ...rel], v, `Edit ${g} setting`)}
      />
    </div>
  );
}

function StatesSection({ k, kp }: { k: KeyDef; kp: Path }) {
  const edit = useEdit();
  const states = k.states ?? [];
  const path = [...kp, 'states'];
  const list = states as unknown as Json[];
  return (
    <Section
      title="States"
      aside={
        <button
          className="link-btn"
          onClick={() =>
            edit(path, [...list, { when: 'media:muted', set: { active: true } }], 'Add state')
          }
        >
          <Plus size={14} /> Add state
        </button>
      }
    >
      {states.length === 0 ? (
        <p className="note">
          Change the face while an expression is true, for example{' '}
          <span className="mono">media:muted</span>.
        </p>
      ) : null}
      {states.map((st, i) => {
        const sp = [...path, i];
        return (
          <div className="state" key={i}>
            <div className="state-head">
              <span className="state-when mono">when</span>
              <TextInput
                mono
                aria-label={`State ${i + 1} expression`}
                value={st.when}
                onChange={(v) => edit([...sp, 'when'], v, 'Edit state')}
              />
              <button
                className="icon-btn xs"
                aria-label="Remove state"
                onClick={() =>
                  edit(
                    path,
                    states.length === 1 ? undefined : list.filter((_, j) => j !== i),
                    'Remove state',
                  )
                }
              >
                <Trash2 size={14} />
              </button>
            </div>
            <Row label="Label">
              {(id) => (
                <TextInput
                  id={id}
                  value={st.set.label ?? ''}
                  onChange={(v) => edit([...sp, 'set', 'label'], v || undefined, 'Edit state')}
                  placeholder="Unchanged"
                />
              )}
            </Row>
            <Row label="Icon">
              {() => (
                <IconField
                  value={st.set.icon ?? ''}
                  onChange={(v) => edit([...sp, 'set', 'icon'], v || undefined, 'Edit state')}
                />
              )}
            </Row>
            <Row label="Colour">
              {() => (
                <ToneDots
                  value={st.set.tone}
                  onChange={(v) => edit([...sp, 'set', 'tone'], v, 'Edit state')}
                />
              )}
            </Row>
            <Row label="Light the pipe" inline>
              {() => (
                <Switch
                  label="Active"
                  checked={st.set.active === true}
                  onChange={(v) =>
                    edit([...sp, 'set', 'active'], v ? true : undefined, 'Edit state')
                  }
                />
              )}
            </Row>
          </div>
        );
      })}
    </Section>
  );
}

// ------------------------------------------------------------------ empty cell

function EmptyCell({ doc, f, cell }: { doc: Config; f: Focus; cell: readonly [number, number] }) {
  const catalog = useEditor((s) => s.catalog);
  const client = useClient();
  const run = useEditor((s) => s.run);
  const add = (kind: EntryKind, e: CatalogEntry): void => {
    run(addKey(doc, f.ref, newKeyFor(doc, f.ref, kind, e, [cell[0], cell[1]])));
  };
  const quick = allEntries(catalog, 'action').slice(0, 6);
  const setPagePicker = useEditor((s) => s.setPagePicker);
  const linkHere = (): void => {
    const t = defaultLinkTarget(doc, f.profileId);
    const cmd = addKey(doc, f.ref, linkKey(doc, catalog, f.ref, t, [cell[0], cell[1]]));
    if (run({ ...cmd, label: 'Add link' })) setPagePicker(true);
  };
  return (
    <div className="inspector" data-testid="cell-inspector">
      <header className="insp-head">
        <span className="chip lg" style={{ ['--c' as string]: 'var(--coral)' }}>
          <SquareDashed size={18} />
        </span>
        <div className="insp-text">
          <h2>Empty cell</h2>
          <p>
            Column {cell[0] + 1}, row {cell[1] + 1}. Pick an action, or drag any card from the left
            onto it.
          </p>
        </div>
      </header>
      <Section title="Add a key here">
        <button className="link-card" onClick={linkHere} data-testid="link-to-page">
          <span className="chip" style={{ ['--c' as string]: 'var(--tone-mint, #5ed8a9)' }}>
            <Link2 size={16} />
          </span>
          <span className="link-card-text">
            <b>Link to a page</b>
            <span>A key that opens another page or profile, like your Calendar.</span>
          </span>
        </button>
        <div className="quick-grid">
          {quick.map((e) => (
            <button
              key={e.id}
              className="quick"
              onClick={() => add('action', e)}
              title={blurbOf('action', e)}
            >
              <span className="chip" style={{ ['--c' as string]: toneVar(chipTone(e)) }}>
                {e.icon ? (
                  <img
                    src={client.iconUrl(e.icon, 16, chipTone(e))}
                    width={16}
                    height={16}
                    alt=""
                  />
                ) : null}
              </span>
              <span>{e.title}</span>
            </button>
          ))}
        </div>
      </Section>
    </div>
  );
}

// ------------------------------------------------------------------ page and profile

function PagePanel({ doc, f, compact }: { doc: Config; f: Focus; compact?: boolean }) {
  const edit = useEdit();
  const select = useEditor((s) => s.select);
  const catalog = useEditor((s) => s.catalog);
  const profile = doc.profiles[f.ref.pi];
  const page = profile?.pages[f.ref.gi];
  if (!profile || !page) return null;
  const pp: Path = ['profiles', f.ref.pi, 'pages', f.ref.gi];
  const prof: Path = ['profiles', f.ref.pi];
  const grids = catalog?.grids ?? [];
  const colsAllowed = [...new Set(grids.map((g) => g.cols))].sort();
  const rowsAllowed = [...new Set(grids.map((g) => g.rows))].sort();
  const option = (cols: number, rows: number, n: number) => {
    const ok =
      grids.some((g) => g.cols === cols && g.rows === rows) &&
      page.keys.every(
        (k) => k.at[0] + (k.span?.[0] ?? 1) <= cols && k.at[1] + (k.span?.[1] ?? 1) <= rows,
      );
    return {
      value: n,
      label: String(n),
      disabled: !ok,
      title: ok ? `${cols} × ${rows}` : `Keys do not fit ${cols} × ${rows}`,
    };
  };
  const setGrid = (cols: number, rows: number): void =>
    edit([...pp, 'grid'], [cols, rows], 'Change grid');
  return (
    <div className="inspector" data-testid="page-inspector">
      {compact ? null : (
        <header className="insp-head plain">
          <div className="insp-text">
            <h2>Page</h2>
            <p>
              {profile.name} / {page.title ?? page.id}, {page.keys.length} key
              {page.keys.length === 1 ? '' : 's'}.
            </p>
          </div>
        </header>
      )}
      <div className="insp-body">
        {compact ? null : <ReachNotices doc={doc} f={f} />}
        <Section title={compact ? 'Page' : undefined}>
          <Row label="Title">
            {(id) => (
              <TextInput
                id={id}
                value={page.title ?? ''}
                onChange={(v) => edit([...pp, 'title'], v || undefined, 'Edit page title')}
                placeholder={page.id}
              />
            )}
          </Row>
          <Row label="Id" help="Navigation keys use it; renaming does not update them.">
            {(id) => (
              <TextInput
                id={id}
                mono
                value={page.id}
                onChange={(v) => {
                  if (!/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(v)) return;
                  edit([...pp, 'id'], v, 'Rename page id');
                  select({ profile: profile.id, page: v, cell: f.cell });
                }}
              />
            )}
          </Row>
          <Row label="Columns">
            {() => (
              <Segmented
                label="Columns"
                stretch
                value={f.cols}
                onChange={(c) => setGrid(c, f.rows)}
                options={colsAllowed.map((n) => option(n, f.rows, n))}
              />
            )}
          </Row>
          <Row label="Rows">
            {() => (
              <Segmented
                label="Rows"
                stretch
                value={f.rows}
                onChange={(r) => setGrid(f.cols, r)}
                options={rowsAllowed.map((n) => option(f.cols, n, n))}
              />
            )}
          </Row>
          <Row label="Status strip">
            {() => (
              <Segmented
                label="Status strip"
                stretch
                value={page.strip === false ? 'off' : 'on'}
                onChange={(v) =>
                  edit([...pp, 'strip'], v === 'on' ? undefined : false, 'Toggle strip')
                }
                options={[
                  { value: 'on', label: 'Shown' },
                  { value: 'off', label: 'Hidden' },
                ]}
              />
            )}
          </Row>
        </Section>
        {compact ? null : <BackgroundSection doc={doc} f={f} />}
        {compact ? null : <CardsSection doc={doc} f={f} />}
        <ProfileSection doc={doc} pi={f.ref.pi} prof={prof} />
        {compact ? null : <DeviceSection />}
      </div>
    </div>
  );
}

/** "Nothing opens this page yet" / "No way back from this page", each with a one-click fix. */
function ReachNotices({ doc, f }: { doc: Config; f: Focus }) {
  const catalog = useEditor((s) => s.catalog);
  const run = useEditor((s) => s.run);
  const select = useEditor((s) => s.select);
  const toast = useEditor((s) => s.toast);
  const reach = reachability(doc, f.profileId, f.pageId);
  const home = defaultPageRef(doc);
  const homeProfile = home ? doc.profiles[home.pi] : undefined;
  const homePage = home ? homeProfile?.pages[home.gi] : undefined;
  const notes: ReactNode[] = [];
  if (!reach.reachable && home && homeProfile && homePage) {
    const where = homePage.title ?? homePage.id;
    notes.push(
      <div className="notice" key="reach" data-testid="notice-unreachable">
        <b>Nothing opens this page yet</b>
        <span>No key links here and its profile follows no app, so the deck never shows it.</span>
        <button
          className="link-btn"
          onClick={() => {
            const r = addLinkInFreeCell(doc, catalog, home, {
              mode: 'page',
              profile: f.profileId,
              page: f.pageId,
            });
            if (!r)
              return toast('info', `${where} has no free cell; drag this page onto a key there`);
            if (run(r.cmd)) select({ profile: homeProfile.id, page: homePage.id, cell: r.at });
          }}
        >
          Add a key on {where}…
        </button>
      </div>,
    );
  }
  if (!reach.wayBack && reach.via !== 'rule') {
    notes.push(
      <div className="notice" key="back" data-testid="notice-no-way-back">
        <b>No way back from this page</b>
        <span>It has no Back or Home key, so once open it stays until an app takes over.</span>
        <button
          className="link-btn"
          onClick={() => {
            const r = addLinkInFreeCell(doc, catalog, f.ref, { mode: 'back' });
            if (!r) return toast('info', 'This page has no free cell for a Back key');
            if (run(r.cmd)) select({ profile: f.profileId, page: f.pageId, cell: r.at });
          }}
        >
          Add a Back key
        </button>
      </div>,
    );
  }
  return notes.length ? <div className="notices">{notes}</div> : null;
}

function ProfileSection({ doc, pi, prof }: { doc: Config; pi: number; prof: Path }) {
  const edit = useEdit();
  const profile = doc.profiles[pi];
  if (!profile) return null;
  const rules = (profile.when ?? []) as unknown as Json[];
  const setRules = (next: Json[]): void =>
    edit([...prof, 'when'], next.length === 0 ? undefined : next, 'Edit app rules');
  return (
    <Section title="Profile">
      <Row label="Name">
        {(id) => (
          <TextInput
            id={id}
            value={profile.name}
            onChange={(v) => v && edit([...prof, 'name'], v, 'Rename profile')}
          />
        )}
      </Row>
      <Row label="Default colour">
        {() => (
          <ToneDots
            allowProfile={false}
            value={profile.tone}
            onChange={(v) => edit([...prof, 'tone'], v, 'Edit profile tone')}
          />
        )}
      </Row>
      <Row
        label="Show automatically when"
        aside={
          <span className="row-actions">
            <button
              className="link-btn"
              onClick={() => setRules([...rules, { app: 'com.apple.finder' }])}
            >
              <Plus size={14} /> App
            </button>
            <button
              className="link-btn"
              onClick={() => setRules([...rules, { expr: 'sys:battery < 20' }])}
            >
              <Plus size={14} /> Rule
            </button>
          </span>
        }
      >
        {() =>
          rules.length === 0 ? (
            <p className="note">Never: this profile shows only when you pick it.</p>
          ) : (
            <div className="rules">
              {(profile.when ?? []).map((r, i) => (
                <div className="rule" key={i}>
                  {'expr' in r ? (
                    <TextInput
                      mono
                      aria-label="Rule expression"
                      value={r.expr}
                      onChange={(v) => {
                        const next = [...rules];
                        next[i] = { expr: v };
                        setRules(next);
                      }}
                    />
                  ) : 'url' in r ? (
                    <TextInput
                      mono
                      aria-label="Rule URL pattern"
                      value={r.url ?? ''}
                      onChange={(v) => {
                        const next = [...rules];
                        next[i] = 'app' in r ? { app: r.app, url: v } : { url: v };
                        setRules(next);
                      }}
                    />
                  ) : (
                    <AppPicker
                      value={r.app}
                      onChange={(v) => {
                        const next = [...rules];
                        next[i] = { app: v };
                        setRules(next);
                      }}
                    />
                  )}
                  <button
                    className="icon-btn xs"
                    aria-label="Remove rule"
                    onClick={() => setRules(rules.filter((_, j) => j !== i))}
                  >
                    <Trash2 size={14} />
                  </button>
                </div>
              ))}
            </div>
          )
        }
      </Row>
    </Section>
  );
}

/** Status reports raw 0..255 panel brightness; the command takes 0..100. */
const toPercent = (raw: number | null | undefined): number | undefined =>
  raw === null || raw === undefined ? undefined : raw > 100 ? Math.round(raw / 2.55) : raw;

function DeviceSection() {
  const client = useClient();
  const status = useEditor((s) => s.status);
  const dev = status?.device;
  const reported = toPercent(dev?.brightness);
  const [value, setValue] = useState<number | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  const shown = value ?? reported ?? 80;
  const change = (v: number): void => {
    setValue(v);
    clearTimeout(timer.current);
    timer.current = setTimeout(() => {
      client
        .setBrightness(v)
        .catch((e: unknown) => console.warn('streamy: brightness failed', { error: String(e) }))
        .finally(() => setValue(null));
    }, 150);
  };
  return (
    <Section
      title="Device"
      aside={
        <span className={`status-tag ${dev?.connected ? 'on' : ''}`}>
          <span className="dot" />
          {dev?.connected ? 'Connected' : 'Not connected'}
        </span>
      }
    >
      <Row label="Brightness">
        {(id) => (
          <Slider
            id={id}
            aria-label="Brightness"
            value={shown}
            min={0}
            max={100}
            step={1}
            unit="%"
            disabled={!dev?.connected}
            onChange={change}
          />
        )}
      </Row>
      {dev?.connected ? (
        <p className="note mono">
          {dev.baud ? `${Math.round(dev.baud / 1000)}k baud` : ''}
          {dev.mode ? ` · ${dev.mode}` : ''}
          {dev.fw ? ` · firmware ${dev.fw}` : ''}
        </p>
      ) : (
        <p className="note">Plug the deck in over USB; edits are saved either way.</p>
      )}
      <DeviceGestures fw={dev?.connected ? (dev.fw ?? undefined) : undefined} />
    </Section>
  );
}

/** Firmware that reports the swipe up from the bottom edge. */
const SWIPE_UP_FW = '0.1.3';

/** `device.gestures`: what the edge swipes on the deck do. */
function DeviceGestures({ fw }: { fw: string | undefined }) {
  const doc = useEditor((s) => s.doc);
  const run = useEditor((s) => s.run);
  const edit = useEdit();
  if (!doc) return null;
  const choices = pageChoices(doc);
  const target = swipeUpTarget(doc);
  const at = target
    ? choices.findIndex((c) => c.profile === target.profile && c.page === target.page)
    : -1;
  return (
    <>
      <Row label="Swipe up from the bottom edge" hint="Swipe up again to go back.">
        {(id) => (
          <Select
            id={id}
            aria-label="Swipe up from the bottom edge"
            value={at >= 0 ? String(at) : ''}
            placeholder="Off"
            options={choices.map((c, i) => ({
              value: String(i),
              label: c.title,
              group: c.profileName,
            }))}
            onChange={(v) => {
              const c = v === '' ? undefined : choices[Number(v)];
              run(setSwipeUp(doc, c ? { profile: c.profile, page: c.page } : null));
            }}
          />
        )}
      </Row>
      {target && at < 0 ? (
        <p className="note" data-testid="swipe-up-missing">
          The page this gesture opened no longer exists; pick another.
        </p>
      ) : null}
      {target && firmwareOlder(fw, SWIPE_UP_FW) ? (
        <p className="note" data-testid="swipe-up-firmware">
          This deck runs firmware {fw}; the swipe up needs {SWIPE_UP_FW} or newer.
        </p>
      ) : null}
      <Row label="Swipe down from the top edge goes home" inline>
        {() => (
          <Switch
            label="Swipe down from the top edge goes home"
            checked={doc.device.gestures?.home !== 'off'}
            onChange={(on) =>
              edit(
                ['device', 'gestures', 'home'],
                on ? 'edgeSwipeDown' : 'off',
                'Edit home gesture',
              )
            }
          />
        )}
      </Row>
    </>
  );
}
