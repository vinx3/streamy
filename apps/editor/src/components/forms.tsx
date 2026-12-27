// Forms generated from catalog `paramsSchema` (spec 3.4), plus the app and icon pickers.
import type { Json, JsonObject } from '@streamy/types';
import { ArrowDown, ArrowUp, Check, ChevronDown, Plus, Search, Trash2, X } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import type { AppInfo, CatalogEntry } from '../api/types.js';
import { NAV, navParams, navTarget, pageChoices, pageLabel, type NavTarget } from '../model/nav.js';
import { fieldsFor, type FieldSpec } from '../model/schema-form.js';
import { defaultParams } from '../model/schema-form.js';
import { allEntries, findEntry, useClient, useEditor } from '../store/context.js';
import { NumberInput, Row, Segmented, Select, Slider, Switch, TextInput } from './controls.js';

export type Setter = (rel: readonly (string | number)[], value: Json | undefined) => void;

const asString = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);

const asObject = (v: unknown): JsonObject =>
  typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as JsonObject) : {};

export function ParamsForm(props: {
  entry: CatalogEntry | undefined;
  value: JsonObject | undefined;
  onSet: Setter;
  /** Point a core.nav key somewhere in one step (params and face); else params are set one by one. */
  onTarget?: (t: NavTarget) => void;
  testId?: string;
}) {
  const fields = useMemo(() => fieldsFor(props.entry?.paramsSchema), [props.entry]);
  const value = asObject(props.value);
  const setTarget = (t: NavTarget): void => {
    if (props.onTarget) return props.onTarget(t);
    const next = navParams(t);
    for (const k of new Set([...Object.keys(value), ...Object.keys(next)])) {
      if (['page', 'profile', 'back', 'home'].includes(k)) props.onSet([k], next[k]);
    }
  };
  if (props.entry?.id === NAV) {
    return (
      <div className="form" data-testid={props.testId}>
        <NavControl params={value} onTarget={setTarget} />
      </div>
    );
  }
  if (!props.entry) {
    return (
      <div className="empty-note">
        Unknown to the catalog. Its params are kept as they are; edit them in the YAML tab.
      </div>
    );
  }
  if (fields.length === 0) return <div className="empty-note">No parameters.</div>;
  return (
    <div className="form" data-testid={props.testId}>
      {fields.map((f) =>
        f.kind === 'page' ? (
          <Row key={f.name} label={f.label} required={f.required} help={f.help}>
            {() => (
              <PagePicker
                profile={f.profileField ? asString(value[f.profileField]) : undefined}
                page={asString(value[f.name])}
                onPick={(profile, page) => {
                  props.onSet([f.name], page);
                  if (f.profileField) props.onSet([f.profileField], profile);
                }}
              />
            )}
          </Row>
        ) : (
          <FieldControl
            key={f.name}
            spec={f}
            value={value[f.name]}
            onChange={(v) => props.onSet([f.name], v)}
            onSetIn={(rel, v) => props.onSet([f.name, ...rel], v)}
          />
        ),
      )}
    </div>
  );
}

/** The value's JSON type does not match the field (e.g. a list where a string is expected). */
function mismatched(spec: FieldSpec, v: Json | undefined): boolean {
  if (v === undefined || v === null) return false;
  switch (spec.kind) {
    case 'text':
    case 'select':
    case 'app':
    case 'icon':
    case 'multiline':
    case 'template':
    case 'hotkey':
    case 'page':
      return typeof v !== 'string' && !(spec.kind === 'select' && spec.options?.includes(v));
    case 'number':
    case 'slider':
      return typeof v !== 'number';
    case 'switch':
      return typeof v !== 'boolean';
    case 'steps':
      return !Array.isArray(v);
    case 'json':
      return false;
  }
}

export function FieldControl(props: {
  spec: FieldSpec;
  value: Json | undefined;
  onChange: (v: Json | undefined) => void;
  onSetIn?: Setter;
}) {
  const { spec, value, onChange } = props;
  const kind = mismatched(spec, value) ? 'json' : spec.kind;
  const rowProps = {
    label: spec.label,
    required: spec.required,
    help: spec.help,
    hint: spec.hint,
    inline: kind === 'switch',
    ...(kind === 'slider' && value !== undefined && !spec.required
      ? {
          aside: (
            <button className="link-btn" onClick={() => onChange(undefined)}>
              Reset
            </button>
          ),
        }
      : {}),
  };
  const str = typeof value === 'string' ? value : '';
  const textChange = (v: string): void => onChange(v === '' && !spec.required ? undefined : v);
  return (
    <div className={`field field-${kind}`} data-field={spec.name}>
      <Row {...rowProps}>
        {(id) => {
          switch (kind) {
            case 'text':
              return (
                <TextInput
                  id={id}
                  value={str}
                  onChange={textChange}
                  placeholder={spec.default !== undefined ? String(spec.default) : ''}
                />
              );
            case 'template':
            case 'hotkey':
              return (
                <TextInput
                  id={id}
                  mono
                  value={str}
                  onChange={textChange}
                  placeholder={spec.default !== undefined ? String(spec.default) : ''}
                />
              );
            case 'multiline':
              return (
                <textarea
                  id={id}
                  className="input mono"
                  rows={3}
                  spellCheck={false}
                  value={str}
                  onChange={(e) => textChange(e.target.value)}
                />
              );
            case 'select':
              return (
                <Select
                  id={id}
                  value={value === undefined ? '' : String(value)}
                  onChange={(v) => {
                    const hit = spec.options?.find((o) => String(o) === v);
                    onChange(v === '' ? undefined : (hit ?? v));
                  }}
                  placeholder={
                    spec.required
                      ? undefined
                      : spec.default !== undefined
                        ? `Default (${String(spec.default)})`
                        : 'Not set'
                  }
                  options={(spec.options ?? []).map((o) => ({
                    value: String(o),
                    label: String(o),
                  }))}
                />
              );
            case 'number':
              return (
                <NumberInput
                  id={id}
                  value={typeof value === 'number' ? value : undefined}
                  onChange={onChange}
                  {...(spec.min !== undefined ? { min: spec.min } : {})}
                  {...(spec.max !== undefined ? { max: spec.max } : {})}
                  {...(spec.step !== undefined ? { step: spec.step } : {})}
                  integer={spec.integer === true}
                />
              );
            case 'slider': {
              const n =
                typeof value === 'number'
                  ? value
                  : typeof spec.default === 'number'
                    ? spec.default
                    : (spec.min ?? 0);
              const min = spec.min ?? 0;
              const max = spec.max ?? 100;
              return (
                <Slider
                  id={id}
                  value={n}
                  min={min}
                  max={max}
                  step={spec.step ?? 'any'}
                  onChange={onChange}
                />
              );
            }
            case 'switch':
              return (
                <Switch
                  checked={value === true}
                  onChange={(v) => onChange(v ? true : spec.required ? false : undefined)}
                  label={spec.label}
                />
              );
            case 'app':
              return <AppPicker id={id} value={str} onChange={textChange} />;
            case 'icon':
              return <IconField value={str} onChange={textChange} />;
            case 'steps':
              return (
                <StepsField
                  value={Array.isArray(value) ? (value as Json[]) : []}
                  onChange={onChange}
                  onSetIn={props.onSetIn}
                />
              );
            case 'page':
              return <PagePicker page={str || undefined} onPick={(_p, page) => textChange(page)} />;
            case 'json':
              return <JsonField id={id} value={value} onChange={onChange} />;
          }
        }}
      </Row>
    </div>
  );
}

function JsonField(props: {
  id: string;
  value: Json | undefined;
  onChange: (v: Json | undefined) => void;
}) {
  const text = props.value === undefined ? '' : JSON.stringify(props.value, null, 1);
  const [draft, setDraft] = useState(text);
  const [bad, setBad] = useState<string | null>(null);
  useEffect(() => {
    setDraft(text);
    setBad(null);
  }, [text]);
  return (
    <>
      <textarea
        id={props.id}
        className={`input mono ${bad ? 'invalid' : ''}`}
        rows={Math.min(8, Math.max(2, draft.split('\n').length))}
        spellCheck={false}
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={() => {
          if (draft.trim() === '') return props.onChange(undefined);
          try {
            props.onChange(JSON.parse(draft) as Json);
            setBad(null);
          } catch (e) {
            setBad(e instanceof Error ? e.message : 'Invalid JSON');
          }
        }}
      />
      <div className="row-hint">JSON, applied when the field loses focus</div>
      {bad ? <div className="row-error">{bad}</div> : null}
    </>
  );
}

// ------------------------------------------------------------------ steps

type StepKind = 'do' | 'delay' | 'other';
const stepKind = (s: Json): StepKind => {
  const o = asObject(s);
  if (typeof o['do'] === 'string') return 'do';
  if (typeof o['delay'] === 'number') return 'delay';
  return 'other';
};

function StepsField(props: {
  value: Json[];
  onChange: (v: Json | undefined) => void;
  onSetIn: Setter | undefined;
}) {
  const catalog = useEditor((s) => s.catalog);
  const actions = allEntries(catalog, 'action');
  const steps = props.value;
  const replace = (next: Json[]): void => props.onChange(next);
  const move = (i: number, d: -1 | 1): void => {
    const j = i + d;
    if (j < 0 || j >= steps.length) return;
    const next = [...steps];
    const [a] = next.splice(i, 1);
    if (a !== undefined) next.splice(j, 0, a);
    replace(next);
  };
  const add = (kind: 'do' | 'delay'): void => {
    const first = actions.find((a) => a.id !== 'core.multi');
    const step: Json =
      kind === 'delay'
        ? { delay: 250 }
        : first
          ? { do: first.id, with: defaultParams(first.paramsSchema) }
          : { delay: 250 };
    replace([...steps, step]);
  };
  return (
    <div className="steps">
      {steps.length === 0 ? <div className="empty-note">No steps yet.</div> : null}
      <ol>
        {steps.map((step, i) => {
          const o = asObject(step);
          const kind = stepKind(step);
          const setIn: Setter = (rel, v) => props.onSetIn?.([i, ...rel], v);
          return (
            <li key={i} className="step">
              <div className="step-head">
                <span className="step-n mono">{i + 1}</span>
                {kind === 'do' ? (
                  <Select
                    aria-label={`Step ${i + 1} action`}
                    value={String(o['do'])}
                    onChange={(id) => {
                      const e = actions.find((a) => a.id === id);
                      const next = [...steps];
                      next[i] = { do: id, with: e ? defaultParams(e.paramsSchema) : {} };
                      replace(next);
                    }}
                    options={actions
                      .filter((a) => a.id !== 'core.multi')
                      .map((a) => ({ value: a.id, label: a.title }))}
                  />
                ) : kind === 'delay' ? (
                  <div className="step-delay">
                    <span className="dim">Wait</span>
                    <NumberInput
                      value={typeof o['delay'] === 'number' ? o['delay'] : 0}
                      onChange={(v) => setIn(['delay'], v ?? 0)}
                      min={0}
                      integer
                    />
                    <span className="dim mono">ms</span>
                  </div>
                ) : (
                  <span className="dim">Custom step (edit in YAML)</span>
                )}
                <span className="step-tools">
                  <button
                    className="icon-btn xs"
                    onClick={() => move(i, -1)}
                    disabled={i === 0}
                    aria-label="Move step up"
                  >
                    <ArrowUp size={12} />
                  </button>
                  <button
                    className="icon-btn xs"
                    onClick={() => move(i, 1)}
                    disabled={i === steps.length - 1}
                    aria-label="Move step down"
                  >
                    <ArrowDown size={12} />
                  </button>
                  <button
                    className="icon-btn xs"
                    onClick={() => replace(steps.filter((_, j) => j !== i))}
                    aria-label="Remove step"
                  >
                    <Trash2 size={12} />
                  </button>
                </span>
              </div>
              {kind === 'do' ? (
                <div className="step-body">
                  <ParamsForm
                    entry={findEntry(catalog, 'action', String(o['do']))}
                    value={asObject(o['with'])}
                    onSet={(rel, v) => setIn(['with', ...rel], v)}
                  />
                </div>
              ) : null}
            </li>
          );
        })}
      </ol>
      <div className="steps-add">
        <button className="btn sm" onClick={() => add('do')}>
          <Plus size={12} /> Action
        </button>
        <button className="btn sm" onClick={() => add('delay')}>
          <Plus size={12} /> Delay
        </button>
      </div>
    </div>
  );
}

// ------------------------------------------------------------------ page picker

/** core.nav as one control: where to go, and for "Go to page" which page. */
export function NavControl(props: { params: JsonObject; onTarget: (t: NavTarget) => void }) {
  const doc = useEditor((s) => s.doc);
  const sel = useEditor((s) => s.selection);
  const t = navTarget(props.params);
  const choose = (mode: NavTarget['mode']): void => {
    if (mode === t.mode) return;
    if (mode !== 'page') return props.onTarget({ mode });
    // Back to "Go to page": start on another page so the key stays valid.
    const first = doc
      ? pageChoices(doc).find((c) => !(c.profile === sel?.profile && c.page === sel.page))
      : undefined;
    props.onTarget(
      first ? { mode: 'page', profile: first.profile, page: first.page } : { mode: 'home' },
    );
  };
  return (
    <div className="nav-control" data-testid="nav-control">
      <Row label="Goes to">
        {() => (
          <Segmented
            label="Goes to"
            stretch
            value={t.mode}
            onChange={choose}
            options={[
              { value: 'page', label: 'Go to page' },
              { value: 'back', label: 'Back' },
              { value: 'home', label: 'Home' },
            ]}
          />
        )}
      </Row>
      {t.mode === 'page' ? (
        <Row label="Page">
          {() => (
            <PagePicker
              profile={t.profile}
              page={t.page}
              onPick={(profile, page) => props.onTarget({ mode: 'page', profile, page })}
            />
          )}
        </Row>
      ) : (
        <p className="note">
          {t.mode === 'back'
            ? 'Returns to the page shown before this one.'
            : 'Opens the first page of the profile on screen.'}
        </p>
      )}
    </div>
  );
}

/** Every page of the deck, grouped by profile; picking one writes both profile and page. */
export function PagePicker(props: {
  profile?: string | undefined;
  page?: string | undefined;
  onPick: (profile: string, page: string) => void;
}) {
  const doc = useEditor((s) => s.doc);
  const sel = useEditor((s) => s.selection);
  const wantOpen = useEditor((s) => s.pagePicker);
  const setPagePicker = useEditor((s) => s.setPagePicker);
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState('');
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!wantOpen) return;
    setOpen(true);
    setPagePicker(false);
    box.current?.scrollIntoView?.({ block: 'nearest' });
  }, [wantOpen, setPagePicker]);
  useEffect(() => {
    if (!open) return;
    const close = (e: PointerEvent): void => {
      if (box.current && !box.current.contains(e.target as Node)) setOpen(false);
    };
    window.addEventListener('pointerdown', close);
    return () => window.removeEventListener('pointerdown', close);
  }, [open]);
  if (!doc) return null;
  // Without `profile`, a page id means the key's own profile.
  const profile = props.profile ?? sel?.profile;
  const choices = pageChoices(doc);
  const n = q.trim().toLowerCase();
  const hits = choices.filter(
    (c) => n === '' || [c.title, c.page, c.profileName].some((x) => x.toLowerCase().includes(n)),
  );
  const groups = new Map<string, typeof hits>();
  for (const c of hits) groups.set(c.profileName, [...(groups.get(c.profileName) ?? []), c]);
  const current = choices.find((c) => c.profile === profile && c.page === props.page);
  return (
    <div className="picker" ref={box}>
      <button
        type="button"
        className="picker-btn"
        onClick={() => setOpen(!open)}
        aria-expanded={open}
        aria-label="Choose a page"
        data-testid="page-picker"
      >
        <span className="picker-text">
          {current ? (
            <>
              {current.profileName} › {current.title}{' '}
              <span className="mono dim">{current.page}</span>
            </>
          ) : props.page ? (
            <span className="mono">{pageLabel(doc, profile, props.page)} (missing)</span>
          ) : (
            <span className="dim">Choose a page</span>
          )}
        </span>
        <ChevronDown size={14} className="dim" />
      </button>
      {open ? (
        <div className="picker-pop" role="listbox" aria-label="Pages">
          <div className="search">
            <Search size={13} />
            <input
              autoFocus
              value={q}
              onChange={(e) => setQ(e.target.value)}
              placeholder="Search pages and profiles"
              spellCheck={false}
              onKeyDown={(e) => {
                if (e.key === 'Escape') setOpen(false);
                if (e.key === 'Enter' && hits[0]) {
                  props.onPick(hits[0].profile, hits[0].page);
                  setOpen(false);
                }
              }}
            />
          </div>
          <div className="picker-list">
            {hits.length === 0 ? <div className="empty-note">No page matches.</div> : null}
            {[...groups.entries()].map(([name, list]) => (
              <div key={name} className="picker-group">
                <div className="picker-group-title">{name}</div>
                {list.map((c) => {
                  const here = c.profile === sel?.profile && c.page === sel.page;
                  const on = c === current;
                  return (
                    <button
                      key={`${c.profile}/${c.page}`}
                      type="button"
                      role="option"
                      aria-selected={on}
                      className={`picker-item ${on ? 'current' : ''}`}
                      data-testid={`pick-${c.profile}-${c.page}`}
                      onClick={() => {
                        props.onPick(c.profile, c.page);
                        setOpen(false);
                      }}
                    >
                      <span className="picker-item-text">
                        <span>
                          {c.profileName} › {c.title}
                        </span>
                        <span className="mono dim">
                          {c.profile}/{c.page}
                          {here ? ' · this page' : ''}
                        </span>
                      </span>
                      {on ? <Check size={14} className="accent" /> : null}
                    </button>
                  );
                })}
              </div>
            ))}
          </div>
        </div>
      ) : null}
    </div>
  );
}

// ------------------------------------------------------------------ app picker

let appsCache: Promise<readonly AppInfo[]> | undefined;

function useApps(): readonly AppInfo[] | null {
  const client = useClient();
  const [apps, setApps] = useState<readonly AppInfo[] | null>(null);
  useEffect(() => {
    appsCache ??= client.getApps().catch((e: unknown) => {
      appsCache = undefined;
      console.warn('streamy: app list failed', { error: String(e) });
      return [];
    });
    let live = true;
    void appsCache.then((a) => live && setApps(a));
    return () => {
      live = false;
    };
  }, [client]);
  return apps;
}

export function AppPicker(props: { id?: string; value: string; onChange: (v: string) => void }) {
  const client = useClient();
  const apps = useApps();
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState('');
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const close = (e: PointerEvent): void => {
      if (box.current && !box.current.contains(e.target as Node)) setOpen(false);
    };
    window.addEventListener('pointerdown', close);
    return () => window.removeEventListener('pointerdown', close);
  }, [open]);
  const current = apps?.find((a) => a.bundleId === props.value);
  const needle = q.trim().toLowerCase();
  const hits = (apps ?? []).filter(
    (a) =>
      needle === '' ||
      a.name.toLowerCase().includes(needle) ||
      a.bundleId.toLowerCase().includes(needle),
  );
  return (
    <div className="picker" ref={box}>
      <button
        id={props.id}
        type="button"
        className="picker-btn"
        onClick={() => setOpen(!open)}
        aria-expanded={open}
      >
        {props.value ? (
          <img src={client.iconUrl(`app:${props.value}`, 18)} width={18} height={18} alt="" />
        ) : null}
        <span className="picker-text">
          {current?.name ??
            (props.value ? (
              <span className="mono">{props.value}</span>
            ) : (
              <span className="dim">Choose an app</span>
            ))}
        </span>
        <ChevronDown size={14} className="dim" />
      </button>
      {open ? (
        <div className="picker-pop">
          <div className="search">
            <Search size={13} />
            <input
              autoFocus
              value={q}
              onChange={(e) => setQ(e.target.value)}
              placeholder="Search apps or bundle ids"
              spellCheck={false}
              onKeyDown={(e) => {
                if (e.key === 'Escape') setOpen(false);
                if (e.key === 'Enter' && hits[0]) {
                  props.onChange(hits[0].bundleId);
                  setOpen(false);
                }
              }}
            />
          </div>
          <div className="picker-list">
            {apps === null ? <div className="empty-note">Loading apps…</div> : null}
            {apps !== null && hits.length === 0 ? (
              <div className="empty-note">No installed app matches.</div>
            ) : null}
            {hits.slice(0, 80).map((a) => (
              <button
                key={a.bundleId}
                type="button"
                className={`picker-item ${a.bundleId === props.value ? 'current' : ''}`}
                onClick={() => {
                  props.onChange(a.bundleId);
                  setOpen(false);
                }}
              >
                <img
                  src={client.iconUrl(`app:${a.bundleId}`, 20)}
                  width={20}
                  height={20}
                  alt=""
                  loading="lazy"
                />
                <span className="picker-item-text">
                  <span>{a.name}</span>
                  <span className="mono dim">{a.bundleId}</span>
                </span>
                {a.bundleId === props.value ? <Check size={14} className="accent" /> : null}
              </button>
            ))}
          </div>
        </div>
      ) : null}
    </div>
  );
}

// ------------------------------------------------------------------ icon picker

export function IconField(props: { value: string; onChange: (v: string) => void; tone?: string }) {
  const client = useClient();
  const [open, setOpen] = useState(false);
  return (
    <div className="icon-field">
      <div className="icon-field-row">
        <button
          type="button"
          className={`icon-well ${open ? 'open' : ''}`}
          onClick={() => setOpen(!open)}
          aria-label="Choose icon"
          aria-expanded={open}
        >
          {props.value ? (
            <img src={client.iconUrl(props.value, 24, props.tone)} width={24} height={24} alt="" />
          ) : (
            <span className="dim">None</span>
          )}
        </button>
        <span className="icon-ref mono">{props.value || 'default'}</span>
        {props.value ? (
          <button
            className="icon-btn xs"
            onClick={() => props.onChange('')}
            aria-label="Clear icon"
            title="Use the default icon"
          >
            <X size={12} />
          </button>
        ) : null}
      </div>
      {open ? (
        <IconPicker
          value={props.value}
          tone={props.tone}
          onPick={(ref) => {
            props.onChange(ref);
            setOpen(false);
          }}
        />
      ) : null}
    </div>
  );
}

const PAGE = 48;

function IconPicker(props: {
  value: string;
  tone: string | undefined;
  onPick: (ref: string) => void;
}) {
  const client = useClient();
  const [set, setSet] = useState<'lucide' | 'apps'>(
    props.value.startsWith('app:') ? 'apps' : 'lucide',
  );
  const [q, setQ] = useState('');
  const [items, setItems] = useState<{ ref: string; name: string }[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(false);
  useEffect(() => {
    let live = true;
    setLoading(true);
    const t = setTimeout(() => {
      client
        .searchIcons(q, set, PAGE, 0)
        .then((r) => {
          if (!live) return;
          setItems([...r.items]);
          setTotal(r.total);
        })
        .catch(() => live && setItems([]))
        .finally(() => live && setLoading(false));
    }, 120);
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [client, q, set]);
  const more = (): void => {
    void client
      .searchIcons(q, set, PAGE, items.length)
      .then((r) => setItems((xs) => [...xs, ...r.items]));
  };
  return (
    <div className="icon-picker">
      <div className="icon-picker-head">
        <div className="search">
          <Search size={13} />
          <input
            autoFocus
            value={q}
            onChange={(e) => setQ(e.target.value)}
            placeholder="Search icons"
            spellCheck={false}
          />
        </div>
        <div className="tabs-mini">
          <button className={set === 'lucide' ? 'active' : ''} onClick={() => setSet('lucide')}>
            Lucide
          </button>
          <button className={set === 'apps' ? 'active' : ''} onClick={() => setSet('apps')}>
            Apps
          </button>
        </div>
      </div>
      <div className={`icon-grid ${loading ? 'loading' : ''}`}>
        {items.map((i) => (
          <button
            key={i.ref}
            type="button"
            className={`icon-cell ${i.ref === props.value ? 'current' : ''}`}
            title={i.name}
            onClick={() => props.onPick(i.ref)}
          >
            <img
              src={client.iconUrl(i.ref, 22, set === 'lucide' ? props.tone : undefined)}
              width={22}
              height={22}
              alt={i.name}
              loading="lazy"
            />
          </button>
        ))}
        {!loading && items.length === 0 ? <div className="empty-note">No icons match.</div> : null}
      </div>
      <div className="icon-picker-foot">
        <span className="mono dim">
          {items.length} / {total}
        </span>
        {items.length < total ? (
          <button className="btn sm" onClick={more}>
            Load more
          </button>
        ) : null}
      </div>
    </div>
  );
}
