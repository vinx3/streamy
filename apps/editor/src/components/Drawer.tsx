import { ChevronDown, ChevronUp, CircleAlert, CircleCheck, RotateCcw, Zap } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import type { ConfigIssue, LogLevel } from '../api/types.js';
import { useEditor } from '../store/context.js';
import type { DrawerTab, FeedItem } from '../store/store.js';
import { issueText } from '../store/store.js';
import { Segmented } from './controls.js';

export function Drawer() {
  const open = useEditor((s) => s.drawerOpen);
  const tab = useEditor((s) => s.drawerTab);
  const setDrawer = useEditor((s) => s.setDrawer);
  const feedCount = useEditor((s) => s.feed.length);
  const errCount = useEditor((s) => s.errors.length);
  const tabs: { id: DrawerTab; label: string; badge?: string; tone?: string }[] = [
    { id: 'events', label: 'Events', ...(feedCount ? { badge: String(feedCount) } : {}) },
    { id: 'logs', label: 'Logs' },
    { id: 'yaml', label: 'YAML', ...(errCount ? { badge: String(errCount), tone: 'err' } : {}) },
  ];
  return (
    <section className={`drawer ${open ? 'open' : 'closed'}`} aria-label="Drawer">
      <div className="drawer-tabs" role="tablist">
        {tabs.map((t) => (
          <button
            key={t.id}
            role="tab"
            aria-selected={open && tab === t.id}
            className={open && tab === t.id ? 'active' : ''}
            onClick={() => setDrawer(!(open && tab === t.id), t.id)}
          >
            {t.label}
            {t.badge ? <span className={`badge ${t.tone ?? ''}`}>{t.badge}</span> : null}
          </button>
        ))}
        <div className="drawer-spacer" />
        <button
          className="icon-btn sm"
          onClick={() => setDrawer(!open)}
          aria-label={open ? 'Collapse drawer' : 'Expand drawer'}
        >
          {open ? <ChevronDown size={14} /> : <ChevronUp size={14} />}
        </button>
      </div>
      {open ? (
        <div className="drawer-body">
          {tab === 'events' ? <EventsTab /> : tab === 'logs' ? <LogsTab /> : <YamlTab />}
        </div>
      ) : null}
    </section>
  );
}

const clock = (at: number): string => {
  const d = new Date(at);
  const p = (n: number, w = 2): string => String(n).padStart(w, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.${p(d.getMilliseconds(), 3)}`;
};

function EventsTab() {
  const feed = useEditor((s) => s.feed);
  if (feed.length === 0) {
    return (
      <div className="drawer-empty">
        <Zap size={16} />
        <span>
          Key presses and action results show up here. Press a key on the device, or switch to Live
          and click one.
        </span>
      </div>
    );
  }
  return (
    <div className="feed" role="log">
      {feed.map((e: FeedItem) => (
        <div key={e.n} className={`feed-row ${e.kind}`}>
          <span className="mono dim">{clock(e.at)}</span>
          {e.kind === 'key' ? (
            <>
              <span className="feed-kind">key</span>
              <span className="mono">
                {e.profile}/{e.page}/{e.key}
              </span>
              <span className="tag">{e.gesture}</span>
              <span className="dim">from {e.source}</span>
            </>
          ) : (
            <>
              <span className={`feed-kind ${e.ok ? 'ok' : 'err'}`}>
                {e.ok ? <CircleCheck size={12} /> : <CircleAlert size={12} />}
                {e.ok ? 'ok' : 'failed'}
              </span>
              <span className="mono">
                {e.profile}/{e.page}/{e.key}
              </span>
              <span className="mono dim">{e.ms} ms</span>
              {e.message ? <span className={e.ok ? '' : 'err-text'}>{e.message}</span> : null}
            </>
          )}
        </div>
      ))}
    </div>
  );
}

const LEVELS: readonly LogLevel[] = ['debug', 'info', 'warn', 'error'];

function LogsTab() {
  const logs = useEditor((s) => s.logs);
  const [min, setMin] = useState<LogLevel>('info');
  const end = useRef<HTMLDivElement>(null);
  const shown = useMemo(() => {
    const floor = LEVELS.indexOf(min);
    return logs.filter((l) => LEVELS.indexOf(l.level) >= floor);
  }, [logs, min]);
  useEffect(() => {
    end.current?.scrollIntoView({ block: 'end' });
  }, [shown.length]);
  return (
    <div className="logs">
      <div className="logs-bar">
        <Segmented
          label="Minimum level"
          size="sm"
          value={min}
          onChange={setMin}
          options={LEVELS.map((l) => ({ value: l, label: l }))}
        />
        <span className="mono dim">
          {shown.length} / {logs.length}
        </span>
      </div>
      {shown.length === 0 ? (
        <div className="drawer-empty">
          <span>No log lines at {min} or above since the editor opened.</span>
        </div>
      ) : (
        <div className="log-lines mono" role="log">
          {shown.map((l, i) => (
            <div key={i} className={`log-line lv-${l.level}`}>
              <span className="dim">{clock(l.at)}</span>
              <span className="lv">{l.level}</span>
              <span className="src">
                {l.source}:{l.tag}
              </span>
              <span className="msg">{l.msg}</span>
            </div>
          ))}
          <div ref={end} />
        </div>
      )}
    </div>
  );
}

function YamlTab() {
  const yaml = useEditor((s) => s.yaml);
  const errors = useEditor((s) => s.errors);
  const applyYaml = useEditor((s) => s.applyYaml);
  const [draft, setDraft] = useState(yaml);
  const [dirty, setDirty] = useState(false);
  const [issues, setIssues] = useState<readonly ConfigIssue[]>([]);
  const [busy, setBusy] = useState(false);
  const area = useRef<HTMLTextAreaElement>(null);
  const gutter = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!dirty) setDraft(yaml);
  }, [yaml, dirty]);
  const shownIssues = dirty || issues.length > 0 ? issues : errors;
  const badLines = new Set(
    shownIssues.map((e) => e.line).filter((l): l is number => l !== undefined),
  );
  const lines = draft.split('\n').length;

  const jump = (line: number | undefined): void => {
    const el = area.current;
    if (!el || line === undefined) return;
    const offset =
      draft
        .split('\n')
        .slice(0, line - 1)
        .join('\n').length + (line > 1 ? 1 : 0);
    el.focus();
    el.setSelectionRange(offset, offset);
    el.scrollTop = Math.max(0, (line - 3) * 18);
  };
  const apply = async (): Promise<void> => {
    setBusy(true);
    try {
      const errs = await applyYaml(draft);
      setIssues(errs);
      if (errs.length === 0) setDirty(false);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="yaml">
      <div className="yaml-editor">
        <div className="yaml-gutter mono" ref={gutter} aria-hidden="true">
          {Array.from({ length: lines }, (_, i) => (
            <div key={i} className={badLines.has(i + 1) ? 'bad' : ''}>
              {i + 1}
            </div>
          ))}
        </div>
        <textarea
          ref={area}
          className="yaml-text mono"
          spellCheck={false}
          value={draft}
          aria-label="streamy.yaml"
          onScroll={(e) => {
            if (gutter.current) gutter.current.scrollTop = e.currentTarget.scrollTop;
          }}
          onChange={(e) => {
            setDraft(e.target.value);
            setDirty(true);
            setIssues([]);
          }}
          onKeyDown={(e) => {
            if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
              e.preventDefault();
              void apply();
            }
          }}
        />
      </div>
      <div className="yaml-side">
        <div className="yaml-actions">
          <button className="btn primary sm" disabled={!dirty || busy} onClick={() => void apply()}>
            Apply
          </button>
          <button
            className="btn sm"
            disabled={!dirty || busy}
            onClick={() => {
              setDraft(yaml);
              setDirty(false);
              setIssues([]);
            }}
          >
            <RotateCcw size={12} /> Revert
          </button>
        </div>
        <div className="yaml-status">
          {shownIssues.length === 0 ? (
            <span className="ok-text">
              <CircleCheck size={13} /> {dirty ? 'Unsaved changes' : 'Valid'}
            </span>
          ) : (
            <ul className="issues" data-testid="yaml-errors">
              {shownIssues.map((e, i) => (
                <li key={i}>
                  <button onClick={() => jump(e.line)}>
                    <span className="mono issue-line">
                      {e.line !== undefined ? `L${e.line}` : '·'}
                    </span>
                    <span>{issueText(e)}</span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
        <div className="yaml-hint dim">⌘↵ to apply</div>
      </div>
    </div>
  );
}
