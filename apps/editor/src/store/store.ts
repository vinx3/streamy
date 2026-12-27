// Editor state (spec 3.3). A vanilla Zustand store built around one `StreamyClient`, so tests
// drive it with a fake client and fake timers.
import { createStore, type StoreApi } from 'zustand/vanilla';
import type { EditingTarget, StreamyClient } from '../api/client.js';
import type {
  ActionEvent,
  Catalog,
  Config,
  ConfigIssue,
  DaemonStatus,
  KeyEvent,
  LogEvent,
  MirrorEvent,
  StreamEvent,
  StreamState,
} from '../api/types.js';
import { applyOps, invert, OpError, type Command, type PageRef } from '../model/ops.js';

export const FLUSH_MS = 400;
const RETRY_MS = 2000;
const MAX_EVENTS = 200;
const MAX_LOGS = 500;
const COALESCE_MS = 1200;

export type Mode = 'edit' | 'live';
export type SaveState = 'saved' | 'saving' | 'error';
export type DrawerTab = 'events' | 'logs' | 'yaml';
/** What the inspector shows when no cell is selected. */
export type Panel = 'page' | 'pages' | 'packs';

export interface Selection {
  readonly profile: string;
  readonly page: string;
  /** Selected cell, or null for "the page itself". */
  readonly cell: readonly [number, number] | null;
}

export interface Toast {
  readonly id: number;
  readonly kind: 'info' | 'error';
  readonly text: string;
}

export type FeedItem =
  | ({ readonly kind: 'key'; readonly at: number; readonly n: number } & KeyEvent)
  | ({ readonly kind: 'action'; readonly at: number; readonly n: number } & ActionEvent);

interface Queued {
  /** What was applied locally and is sent to the daemon. */
  readonly cmd: Command;
  /** The undo or redo stack entry this came from, removed again if the daemon rejects it. */
  readonly entry: Command;
}

export interface EditorState {
  readonly phase: 'loading' | 'ready' | 'failed';
  readonly loadError: string | null;
  readonly doc: Config | null;
  readonly rev: number;
  readonly yaml: string;
  readonly errors: readonly ConfigIssue[];
  readonly catalog: Catalog | null;
  readonly status: DaemonStatus | null;
  readonly stream: StreamState;
  readonly selection: Selection | null;
  readonly mode: Mode;
  readonly follow: boolean;
  readonly pending: readonly Queued[];
  readonly inflight: readonly Queued[] | null;
  readonly undoStack: readonly Command[];
  readonly redoStack: readonly Command[];
  readonly save: SaveState;
  readonly saveError: string | null;
  readonly toasts: readonly Toast[];
  readonly previewSeq: number;
  readonly mirror: MirrorEvent | null;
  readonly feed: readonly FeedItem[];
  readonly logs: readonly LogEvent[];
  readonly zoom: 1 | 2;
  readonly drawerOpen: boolean;
  readonly drawerTab: DrawerTab;
  readonly panel: Panel;
  /** Set when a fresh link key should open its page picker in the inspector. */
  readonly pagePicker: boolean;
}

export interface EditorActions {
  init(): Promise<void>;
  dispose(): void;
  reload(): Promise<void>;
  run(cmd: Command | null): boolean;
  undo(): void;
  redo(): void;
  flush(): Promise<void>;
  applyYaml(yaml: string): Promise<readonly ConfigIssue[]>;
  /** Add a pack's profile to the config and select it. Resolves to the new profile id. */
  installPack(id: string, followApp: boolean, addShortcut?: boolean): Promise<string | null>;
  select(sel: Selection | null): void;
  selectCell(cell: readonly [number, number] | null): void;
  setMode(mode: Mode): void;
  setFollow(follow: boolean): void;
  setZoom(zoom: 1 | 2): void;
  setDrawer(open: boolean, tab?: DrawerTab): void;
  setPanel(panel: Panel): void;
  setPagePicker(open: boolean): void;
  toast(kind: Toast['kind'], text: string): void;
  dismissToast(id: number): void;
  handleEvent(e: StreamEvent): void;
}

export type EditorStore = StoreApi<EditorState & EditorActions>;

/** Indices of the selected page in `doc`, if it still exists. */
export function resolvePage(doc: Config | null, sel: Selection | null): PageRef | undefined {
  if (!doc || !sel) return undefined;
  const pi = doc.profiles.findIndex((p) => p.id === sel.profile);
  const gi = pi < 0 ? -1 : (doc.profiles[pi]?.pages.findIndex((g) => g.id === sel.page) ?? -1);
  return pi < 0 || gi < 0 ? undefined : { pi, gi };
}

function defaultSelection(doc: Config | null, status: DaemonStatus | null): Selection | null {
  const first = doc?.profiles[0];
  if (!doc || !first) return null;
  const shown = status?.deck?.page ?? null;
  if (shown) {
    const [profile, page] = shown.split('/');
    const p = doc.profiles.find((x) => x.id === profile);
    if (p?.pages.some((g) => g.id === page)) return { profile: p.id, page: page ?? '', cell: null };
  }
  return { profile: first.id, page: first.pages[0]?.id ?? '', cell: null };
}

/** Keep the selection when its page still exists; otherwise fall back to the first page. */
function reconcile(
  doc: Config | null,
  sel: Selection | null,
  status: DaemonStatus | null,
): Selection | null {
  if (sel && resolvePage(doc, sel)) return sel;
  if (sel && doc) {
    const p = doc.profiles.find((x) => x.id === sel.profile);
    if (p?.pages[0]) return { profile: p.id, page: p.pages[0].id, cell: null };
  }
  return defaultSelection(doc, status);
}

/** The daemon names pages `profile/page` in status; accept that form in `mirror` too. */
export function normalizeMirror(m: MirrorEvent): MirrorEvent {
  if (m.page && m.page.includes('/')) {
    const [profile, page] = m.page.split('/');
    return { ...m, profile: m.profile ?? profile ?? null, page: page ?? null };
  }
  return m;
}

export const issueText = (e: ConfigIssue): string =>
  e.path && e.path !== '(root)' ? `${e.path}: ${e.message}` : e.message;

export function createEditorStore(client: StreamyClient): EditorStore {
  let flushTimer: ReturnType<typeof setTimeout> | undefined;
  let unsubscribe: (() => void) | undefined;
  let lastEditing = 'unset';
  let toastSeq = 0;
  let feedSeq = 0;
  let lastRunAt = 0;

  const store = createStore<EditorState & EditorActions>()((set, get) => {
    const scheduleFlush = (ms = FLUSH_MS): void => {
      if (flushTimer !== undefined) clearTimeout(flushTimer);
      flushTimer = setTimeout(() => {
        flushTimer = undefined;
        void get().flush();
      }, ms);
    };

    const syncEditing = (): void => {
      const s = get();
      const ref = resolvePage(s.doc, s.selection);
      const target: EditingTarget | null =
        s.mode === 'edit' && !s.follow && ref && s.selection
          ? { profile: s.selection.profile, page: s.selection.page }
          : null;
      const k = JSON.stringify(target);
      if (k === lastEditing) return;
      lastEditing = k;
      client.setEditing(target).catch((e: unknown) => {
        lastEditing = 'unset';
        console.warn('streamy: editing request failed', { error: String(e) });
      });
    };

    /** Apply a command locally. False (and a toast) when it does not apply to the doc. */
    const applyLocal = (cmd: Command): boolean => {
      const doc = get().doc;
      if (!doc) return false;
      try {
        set({ doc: applyOps(doc, cmd.ops) });
        return true;
      } catch (e) {
        get().toast('error', e instanceof OpError ? e.message : String(e));
        return false;
      }
    };

    const enqueue = (cmd: Command, entry: Command): void => {
      set((s) => ({ pending: [...s.pending, { cmd, entry }], save: 'saving' }));
      scheduleFlush();
    };

    /** Undo queued work locally, newest first (used when the daemon rejects it). */
    const revert = (items: readonly Queued[]): void => {
      let doc = get().doc;
      if (!doc) return;
      for (const q of [...items].reverse()) {
        try {
          doc = applyOps(doc, q.cmd.inverse);
        } catch (e) {
          console.warn('streamy: could not revert locally', { error: String(e) });
        }
      }
      const drop = new Set(items.map((q) => q.entry));
      set((s) => ({
        doc,
        undoStack: s.undoStack.filter((c) => !drop.has(c)),
        redoStack: s.redoStack.filter((c) => !drop.has(c)),
      }));
    };

    return {
      phase: 'loading',
      loadError: null,
      doc: null,
      rev: 0,
      yaml: '',
      errors: [],
      catalog: null,
      status: null,
      stream: 'connecting',
      selection: null,
      mode: 'edit',
      follow: false,
      pending: [],
      inflight: null,
      undoStack: [],
      redoStack: [],
      save: 'saved',
      saveError: null,
      toasts: [],
      previewSeq: 0,
      mirror: null,
      feed: [],
      logs: [],
      zoom: 1,
      drawerOpen: false,
      drawerTab: 'events',
      panel: 'page',
      pagePicker: false,

      async init() {
        unsubscribe = client.subscribe(
          (e) => get().handleEvent(e),
          (stream) => set({ stream }),
        );
        try {
          const [cfg, catalog, status] = await Promise.all([
            client.getConfig(),
            client.getCatalog(),
            client.getStatus().catch(() => null),
          ]);
          const doc = cfg.config;
          set({
            phase: 'ready',
            doc,
            rev: cfg.rev,
            yaml: cfg.yaml,
            errors: cfg.errors,
            catalog,
            status: status ?? get().status,
            selection: reconcile(doc, get().selection, status),
            drawerTab: doc ? get().drawerTab : 'yaml',
            drawerOpen: doc ? get().drawerOpen : true,
          });
          syncEditing();
        } catch (e) {
          set({ phase: 'failed', loadError: e instanceof Error ? e.message : String(e) });
        }
      },

      dispose() {
        unsubscribe?.();
        unsubscribe = undefined;
        if (flushTimer !== undefined) clearTimeout(flushTimer);
        client.releaseEditing();
        lastEditing = 'unset';
      },

      async reload() {
        const cfg = await client.getConfig();
        set((s) => ({
          doc: cfg.config,
          rev: cfg.rev,
          yaml: cfg.yaml,
          errors: cfg.errors,
          selection: reconcile(cfg.config, s.selection, s.status),
          previewSeq: s.previewSeq + 1,
        }));
        syncEditing();
      },

      run(cmd) {
        if (!cmd || !applyLocal(cmd)) return false;
        const s = get();
        const last = s.undoStack[s.undoStack.length - 1];
        const now = Date.now();
        if (cmd.coalesce && last?.coalesce === cmd.coalesce && now - lastRunAt < COALESCE_MS) {
          // One undo step for a burst of typing: newest ops, oldest inverse.
          const merged: Command = { ...cmd, inverse: last.inverse };
          const remap = (q: Queued): Queued => (q.entry === last ? { ...q, entry: merged } : q);
          set({
            undoStack: [...s.undoStack.slice(0, -1), merged],
            redoStack: [],
            pending: s.pending.map(remap),
            inflight: s.inflight ? s.inflight.map(remap) : null,
          });
          lastRunAt = now;
          enqueue(cmd, merged);
          return true;
        }
        lastRunAt = now;
        set({ undoStack: [...s.undoStack, cmd], redoStack: [] });
        enqueue(cmd, cmd);
        return true;
      },

      undo() {
        const s = get();
        const cmd = s.undoStack[s.undoStack.length - 1];
        if (!cmd) return;
        const inv = invert(cmd);
        if (!applyLocal(inv)) return;
        set({ undoStack: s.undoStack.slice(0, -1), redoStack: [...s.redoStack, cmd] });
        enqueue(inv, cmd);
      },

      redo() {
        const s = get();
        const cmd = s.redoStack[s.redoStack.length - 1];
        if (!cmd) return;
        if (!applyLocal(cmd)) return;
        set({ redoStack: s.redoStack.slice(0, -1), undoStack: [...s.undoStack, cmd] });
        enqueue(cmd, cmd);
      },

      async flush() {
        const s = get();
        if (s.inflight || s.pending.length === 0) return;
        const batch = s.pending;
        set({ pending: [], inflight: batch, save: 'saving' });
        let res;
        try {
          res = await client.patchConfig(
            s.rev,
            batch.flatMap((q) => q.cmd.ops),
          );
        } catch (e) {
          set((st) => ({
            inflight: null,
            pending: [...batch, ...st.pending],
            save: 'error',
            saveError: e instanceof Error ? e.message : String(e),
          }));
          scheduleFlush(RETRY_MS);
          return;
        }
        if (res.kind === 'ok') {
          set((st) => ({
            inflight: null,
            rev: res.rev,
            // The config event may have raced ahead of this response; refresh the picture anyway.
            previewSeq: st.previewSeq + 1,
            save: st.pending.length > 0 ? 'saving' : 'saved',
            saveError: null,
          }));
          if (get().pending.length > 0) scheduleFlush(0);
          return;
        }
        if (res.kind === 'stale') {
          if (flushTimer !== undefined) clearTimeout(flushTimer);
          set({ inflight: null, pending: [], undoStack: [], redoStack: [], save: 'saved' });
          get().toast('info', 'File changed on disk, reloaded');
          await get()
            .reload()
            .catch((e: unknown) => get().toast('error', `Reload failed: ${String(e)}`));
          return;
        }
        // 422: nothing was written. Undo the batch (and anything queued on top of it) locally.
        if (flushTimer !== undefined) clearTimeout(flushTimer);
        const later = get().pending;
        set({ inflight: null, pending: [] });
        revert([...batch, ...later]);
        set({ save: 'saved', saveError: null });
        const first = res.errors[0];
        get().toast('error', first ? issueText(first) : 'The daemon rejected the edit');
      },

      async applyYaml(yaml) {
        await get().flush();
        const res = await client.putYaml(get().rev, yaml);
        if (res.kind === 'ok') {
          set({ rev: res.rev, undoStack: [], redoStack: [] });
          await get().reload();
          get().toast('info', 'YAML applied');
          return [];
        }
        if (res.kind === 'stale') {
          await get().reload();
          return [{ path: '(root)', message: 'The file changed on disk; reloaded. Apply again.' }];
        }
        return res.errors;
      },

      async installPack(id, followApp, addShortcut) {
        await get().flush();
        if (get().pending.length > 0) await get().flush();
        const res = await client.installPack(id, get().rev, {
          followApp,
          ...(addShortcut !== undefined ? { addShortcut } : {}),
        });
        if (res.kind === 'stale') {
          await get().reload();
          get().toast('info', 'The file changed on disk; reloaded. Add the pack again.');
          return null;
        }
        if (res.kind === 'invalid') {
          const first = res.errors[0];
          get().toast('error', first ? issueText(first) : 'The pack could not be added');
          return null;
        }
        set({ rev: res.rev });
        await get().reload();
        const p = get().doc?.profiles.find((x) => x.id === res.profile);
        const page = p?.pages[0];
        if (p && page) get().select({ profile: p.id, page: page.id, cell: null });
        const name = p?.name ?? res.profile;
        const sc = res.shortcut;
        const host = sc ? get().doc?.profiles.find((x) => x.id === sc.profile) : undefined;
        const where = host?.pages.find((g) => g.id === sc?.page)?.title ?? host?.name;
        get().toast(
          'info',
          sc
            ? `Added ${name}. A key that opens it is on ${where ?? sc.page}, ` +
                `column ${sc.at[0] + 1}, row ${sc.at[1] + 1}.`
            : res.shortcutNote
              ? `Added ${name}. ${res.shortcutNote}.`
              : `Added ${name} to the deck`,
        );
        return res.profile;
      },

      select(selection) {
        set({ selection });
        syncEditing();
      },

      selectCell(cell) {
        const sel = get().selection;
        if (!sel) return;
        set({ selection: { ...sel, cell } });
      },

      setMode(mode) {
        set({ mode, follow: mode === 'live' });
        syncEditing();
      },

      setFollow(follow) {
        set({ follow });
        syncEditing();
      },

      setZoom(zoom) {
        set({ zoom });
      },

      setPagePicker(pagePicker) {
        set({ pagePicker });
      },

      setPanel(panel) {
        const sel = get().selection;
        set({ panel, ...(sel ? { selection: { ...sel, cell: null } } : {}) });
      },

      setDrawer(open, tab) {
        set((s) => ({ drawerOpen: open, drawerTab: tab ?? s.drawerTab }));
      },

      toast(kind, text) {
        const id = ++toastSeq;
        set((s) => ({ toasts: [...s.toasts.slice(-3), { id, kind, text }] }));
        setTimeout(() => get().dismissToast(id), kind === 'error' ? 6000 : 3500);
      },

      dismissToast(id) {
        set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) }));
      },

      handleEvent(e) {
        switch (e.type) {
          case 'status':
            set({ status: e.data });
            return;
          case 'config': {
            const s = get();
            const idle = s.pending.length === 0 && s.inflight === null;
            if (s.phase !== 'ready') return;
            if (e.data.rev > s.rev && idle) {
              void get()
                .reload()
                .catch((err: unknown) => get().toast('error', `Reload failed: ${String(err)}`));
            } else if (e.data.rev === s.rev) {
              // Our own write landed: the picture and the YAML text are now stale.
              set({ previewSeq: s.previewSeq + 1, errors: e.data.errors });
              if (idle) {
                client
                  .getConfig()
                  .then((cfg) => {
                    if (cfg.rev === get().rev) set({ yaml: cfg.yaml });
                  })
                  .catch(() => undefined);
              }
            }
            return;
          }
          case 'mirror': {
            const s = get();
            const sel = s.selection;
            const m = normalizeMirror(e.data);
            const same = sel && m.profile === sel.profile && m.page === sel.page;
            set({ mirror: m, ...(same ? { previewSeq: s.previewSeq + 1 } : {}) });
            return;
          }
          case 'key':
          case 'action': {
            const item = { kind: e.type, at: Date.now(), n: ++feedSeq, ...e.data } as FeedItem;
            set((s) => ({ feed: [item, ...s.feed].slice(0, MAX_EVENTS) }));
            return;
          }
          case 'log':
            set((s) => ({ logs: [...s.logs, e.data].slice(-MAX_LOGS) }));
            return;
        }
      },
    };
  });
  return store;
}
