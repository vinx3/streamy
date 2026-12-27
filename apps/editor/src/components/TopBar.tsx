import { Eye, Layers, Package, PanelBottom, Pencil, Redo2, Settings2, Undo2 } from 'lucide-react';
import { useEditor } from '../store/context.js';
import { issueText } from '../store/store.js';
import { Segmented, Switch } from './controls.js';

export function TopBar() {
  const doc = useEditor((s) => s.doc);
  const sel = useEditor((s) => s.selection);
  const profile = doc?.profiles.find((p) => p.id === sel?.profile);
  const page = profile?.pages.find((g) => g.id === sel?.page);
  return (
    <header className="topbar">
      <h1 className="tb-title">
        <span>Editor</span>
        {profile && page ? <span className="tb-title-sub"> · {profile.name}</span> : null}
      </h1>
      <PageSelect />
      <ModeSwitch />
      <UndoRedo />
      <PanelButtons />
      <div className="tb-spacer" />
      <LinkDot />
      <FollowToggle />
      <SaveState />
    </header>
  );
}

function PageSelect() {
  const doc = useEditor((s) => s.doc);
  const sel = useEditor((s) => s.selection);
  const select = useEditor((s) => s.select);
  if (!doc) return null;
  return (
    <label className="tb-select">
      <span className="tb-caption">Editing</span>
      <select
        aria-label="Page being edited"
        value={sel ? `${sel.profile}/${sel.page}` : ''}
        onChange={(e) => {
          const [profile, page] = e.target.value.split('/');
          if (profile && page) select({ profile, page, cell: null });
        }}
      >
        {doc.profiles.map((p) => (
          <optgroup key={p.id} label={p.name}>
            {p.pages.map((g) => (
              <option key={g.id} value={`${p.id}/${g.id}`}>
                {p.name} / {g.title ?? g.id}
              </option>
            ))}
          </optgroup>
        ))}
      </select>
    </label>
  );
}

function ModeSwitch() {
  const mode = useEditor((s) => s.mode);
  const setMode = useEditor((s) => s.setMode);
  return (
    <Segmented
      label="Mode"
      value={mode}
      onChange={setMode}
      options={[
        {
          value: 'edit',
          label: (
            <>
              <Pencil size={14} /> Edit
            </>
          ),
          title: 'Edit the selected page',
        },
        {
          value: 'live',
          label: (
            <>
              <Eye size={14} /> Live
            </>
          ),
          title: 'Mirror the device; clicks press keys',
        },
      ]}
    />
  );
}

function UndoRedo() {
  const canUndo = useEditor((s) => s.undoStack.length > 0);
  const canRedo = useEditor((s) => s.redoStack.length > 0);
  const undoLabel = useEditor((s) => s.undoStack[s.undoStack.length - 1]?.label);
  const redoLabel = useEditor((s) => s.redoStack[s.redoStack.length - 1]?.label);
  const undo = useEditor((s) => s.undo);
  const redo = useEditor((s) => s.redo);
  return (
    <div className="tb-group">
      <button
        className="icon-btn"
        disabled={!canUndo}
        onClick={undo}
        title={canUndo ? `Undo ${undoLabel ?? ''} (⌘Z)` : 'Nothing to undo'}
        aria-label="Undo"
      >
        <Undo2 size={17} />
      </button>
      <button
        className="icon-btn"
        disabled={!canRedo}
        onClick={redo}
        title={canRedo ? `Redo ${redoLabel ?? ''} (⇧⌘Z)` : 'Nothing to redo'}
        aria-label="Redo"
      >
        <Redo2 size={17} />
      </button>
    </div>
  );
}

function PanelButtons() {
  const panel = useEditor((s) => s.panel);
  const cell = useEditor((s) => s.selection?.cell ?? null);
  const setPanel = useEditor((s) => s.setPanel);
  const drawerOpen = useEditor((s) => s.drawerOpen);
  const setDrawer = useEditor((s) => s.setDrawer);
  const errCount = useEditor((s) => s.errors.length);
  const on = (p: 'page' | 'pages' | 'packs'): boolean => cell === null && panel === p;
  return (
    <div className="tb-group">
      <button
        className={`text-btn ${on('pages') ? 'active' : ''}`}
        onClick={() => setPanel('pages')}
        title="Profiles and pages"
      >
        <Layers size={16} /> Pages
      </button>
      <button
        className={`text-btn ${on('page') ? 'active' : ''}`}
        onClick={() => setPanel('page')}
        title="Settings of this page"
      >
        <Settings2 size={16} /> Page
      </button>
      <button
        className={`text-btn ${on('packs') ? 'active' : ''}`}
        onClick={() => setPanel('packs')}
        title="Ready-made profiles for your apps"
      >
        <Package size={16} /> Packs
      </button>
      <button
        className={`text-btn ${drawerOpen ? 'on' : ''}`}
        onClick={() => setDrawer(!drawerOpen)}
        title="Events, logs and the YAML file"
      >
        <PanelBottom size={16} /> Tools
        {errCount > 0 ? <span className="dot err" /> : null}
      </button>
    </div>
  );
}

function LinkDot() {
  const status = useEditor((s) => s.status);
  const stream = useEditor((s) => s.stream);
  const phase = useEditor((s) => s.phase);
  const dev = status?.device;
  let tone = 'off';
  let text = 'Daemon offline';
  if (stream === 'open' || phase === 'ready') {
    if (dev?.connected) {
      tone = 'on';
      const baud = dev.baud ? ` · ${Math.round(dev.baud / 1000)}k` : '';
      text = `Device connected${baud}${dev.mode ? ` · ${dev.mode}` : ''}`;
    } else {
      tone = 'idle';
      text = 'No device attached';
    }
  }
  return (
    <span className={`link ${tone}`} title={text} data-testid="link">
      <span className="dot" />
      <span className="link-text">{dev?.connected ? 'Device' : 'No device'}</span>
    </span>
  );
}

function FollowToggle() {
  const follow = useEditor((s) => s.follow);
  const mode = useEditor((s) => s.mode);
  const setFollow = useEditor((s) => s.setFollow);
  return (
    <label
      className="tb-follow"
      title="When on, the device follows the frontmost app instead of the page being edited"
    >
      <Switch
        checked={follow}
        disabled={mode === 'live'}
        onChange={setFollow}
        label="Follow frontmost app"
      />
      <span>Follow app</span>
    </label>
  );
}

function SaveState() {
  const save = useEditor((s) => s.save);
  const saveError = useEditor((s) => s.saveError);
  const errors = useEditor((s) => s.errors);
  const pending = useEditor((s) => s.pending.length);
  let cls = '';
  let text = 'Saved';
  let title = 'Every change is saved to streamy.yaml';
  if (save === 'error') {
    cls = 'err';
    text = 'Not saved, retrying';
    title = saveError ?? '';
  } else if (save === 'saving') {
    cls = 'busy';
    text = pending > 0 ? 'Unsaved changes' : 'Saving…';
  } else if (errors.length > 0) {
    cls = 'err';
    text = `${errors.length} config error${errors.length > 1 ? 's' : ''}`;
    title = errors[0] ? issueText(errors[0]) : '';
  }
  return (
    <span className={`save ${cls}`} title={title} data-testid="save">
      {text}
    </span>
  );
}
