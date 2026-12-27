// An in-memory daemon behind the `StreamyClient` interface: used by the unit tests and by the
// `?demo` mode of `vite dev` (no daemon needed). It validates the few rules the editor relies
// on (rev, grid fit, overlaps) and emits the same events as the real one.
import type { EditingTarget, StreamyClient } from './client.js';
import type {
  AppInfo,
  BackgroundInfo,
  Catalog,
  CatalogEntry,
  Config,
  ConfigIssue,
  ConfigOp,
  DaemonStatus,
  Gesture,
  InstallOptions,
  InstallResult,
  KeyDef,
  PackInfo,
  PackShortcut,
  StreamEvent,
  WriteResult,
} from './types.js';
import { applyOps } from '../model/ops.js';
import { cellRect, gridGeom } from '../model/grid.js';

const str = (extra: Record<string, unknown> = {}): CatalogEntry['paramsSchema'] => ({
  type: 'string',
  ...extra,
});

const action = (
  id: string,
  title: string,
  icon: string,
  properties: Record<string, CatalogEntry['paramsSchema']>,
  required: string[] = [],
  extra: Partial<CatalogEntry> = {},
): CatalogEntry => ({
  id: `core.${id}`,
  title,
  icon,
  paramsSchema: { type: 'object', properties, required },
  defaultFace: { icon, label: title },
  ...extra,
});

export const FAKE_CATALOG: Catalog = {
  plugins: [
    {
      id: 'core',
      name: 'Core',
      status: 'ok',
      actions: [
        action('launch', 'Launch app', 'lucide:app-window', { app: str({ 'x-streamy': 'app' }) }, [
          'app',
        ]),
        action('url', 'Open URL', 'lucide:globe', {
          url: str({ description: 'https:// is added when missing' }),
          app: str({ 'x-streamy': 'app', description: 'Open in this app instead of the default' }),
        }),
        action(
          'hotkey',
          'Hotkey',
          'lucide:command',
          { keys: str({ 'x-streamy': 'hotkey', default: 'cmd+space' }) },
          ['keys'],
          { description: 'Press a key chord, e.g. cmd+shift+p. A list is a sequence.' },
        ),
        action('type', 'Type text', 'lucide:keyboard', {
          text: str({ 'x-streamy': 'multiline' }),
        }),
        action(
          'shell',
          'Shell command',
          'lucide:terminal',
          {
            run: str({ 'x-streamy': 'multiline', description: 'Runs through zsh -lc' }),
            timeoutSec: { type: 'number', minimum: 1, maximum: 3600 },
            showOutput: { type: 'boolean', description: 'Show the last line on the key' },
          },
          ['run'],
        ),
        action('media', 'Media', 'lucide:play', {
          control: {
            type: 'string',
            enum: ['playPause', 'next', 'previous'],
            default: 'playPause',
          },
        }),
        action('volume', 'Volume', 'lucide:volume-2', {
          delta: { type: 'integer', minimum: -100, maximum: 100 },
          toggleMute: { type: 'boolean' },
        }),
        action(
          'multi',
          'Multi-action',
          'lucide:layers',
          {
            steps: {
              type: 'array',
              'x-streamy': 'steps',
              items: { type: 'object' },
              default: [],
            },
          },
          ['steps'],
        ),
        action('nav', 'Navigate', 'lucide:layout-grid', {
          page: str({ 'x-streamy': 'page' }),
          profile: str(),
          back: { type: 'boolean' },
          home: { type: 'boolean' },
        }),
        action('brightness', 'Brightness', 'lucide:sun', {
          step: { type: 'integer', minimum: -100, maximum: 100, default: 20 },
        }),
      ],
      tiles: [
        action('clock', 'Clock', 'lucide:clock', {
          format: str({ 'x-streamy': 'template', default: '%H:%M' }),
          size: { type: 'string', enum: ['sm', 'md', 'lg', 'xl', 'xxl'] },
        }),
        action('pomodoro', 'Pomodoro', 'lucide:timer', {
          work: { type: 'integer', minimum: 1, maximum: 120, default: 25 },
          rest: { type: 'integer', minimum: 1, maximum: 60, default: 5 },
        }),
        action('stats', 'System stats', 'lucide:activity', {
          metric: { type: 'string', enum: ['cpu', 'mem', 'battery', 'net'], default: 'cpu' },
          history: { type: 'integer', minimum: 0, maximum: 120 },
        }),
        action('app', 'App', 'lucide:app-window', { app: str({ 'x-streamy': 'app' }) }, ['app']),
        action('media', 'Media', 'lucide:music', {
          control: {
            type: 'string',
            enum: ['playPause', 'next', 'previous'],
            default: 'playPause',
          },
        }),
      ],
    },
  ],
  tones: [
    { id: 'neutral', hex: '#EEF0F3' },
    { id: 'amber', hex: '#F3AE58' },
    { id: 'ember', hex: '#FF9F7F' },
    { id: 'rose', hex: '#FF99A7' },
    { id: 'orchid', hex: '#F59CD8' },
    { id: 'violet', hex: '#CBAAFF' },
    { id: 'azure', hex: '#83C1FF' },
    { id: 'cyan', hex: '#37D2F2' },
    { id: 'mint', hex: '#5ED8A9' },
    { id: 'lime', hex: '#A2CE72' },
  ],
  plateStyles: ['slab', 'tint', 'solid', 'ghost', 'bleed', 'glass'],
  grids: [2, 3, 4].flatMap((cols) => [2, 3, 4].map((rows) => ({ cols, rows }))),
};

export const FAKE_CONFIG: Config = {
  version: 1,
  device: {
    port: 'auto',
    maxBaud: 500000,
    rotation: 0,
    brightness: 80,
    idle: { dimAfterSec: 120, dimTo: 25, sleepAfterSec: 1800, goneAfterSec: 20 },
  },
  theme: 'obsidian',
  plugins: ['core'],
  switching: { mode: 'auto', debounceMs: 150 },
  profiles: [
    {
      id: 'desk',
      name: 'Desk',
      grid: [3, 3],
      pages: [
        {
          id: 'home',
          title: 'Desk',
          keys: [
            { id: 'editor', at: [0, 0], tile: 'core.app', with: { app: 'com.microsoft.VSCode' } },
            {
              id: 'terminal',
              at: [1, 0],
              tile: 'core.app',
              with: { app: 'com.mitchellh.ghostty' },
            },
            { id: 'browser', at: [2, 0], tile: 'core.app', with: { app: 'com.google.Chrome' } },
            { id: 'clock', at: [0, 1], tile: 'core.clock', with: { format: '%H:%M' } },
            { id: 'pomo', at: [1, 1], tile: 'core.pomodoro', with: { work: 25, rest: 5 } },
            { id: 'cpu', at: [2, 1], tile: 'core.stats', with: { metric: 'cpu', history: 30 } },
            {
              id: 'log',
              at: [0, 2],
              do: 'core.shell',
              with: { run: 'date >> /tmp/streamy.log' },
              face: { icon: 'lucide:terminal', label: 'Log time', tone: 'mint' },
            },
            { id: 'play', at: [1, 2], tile: 'core.media', with: { control: 'playPause' } },
            {
              id: 'more',
              at: [2, 2],
              do: 'core.nav',
              with: { page: 'tools' },
              face: { icon: 'lucide:chevron-right', label: 'More', tone: 'violet' },
            },
          ],
        },
        {
          id: 'tools',
          title: 'Tools',
          keys: [
            {
              id: 'spotlight',
              at: [0, 0],
              do: 'core.hotkey',
              with: { keys: 'cmd+space' },
              face: { icon: 'lucide:search', label: 'Spotlight' },
            },
            {
              id: 'back',
              at: [1, 2],
              do: 'core.nav',
              with: { back: true },
              face: { icon: 'lucide:arrow-left', label: 'Back' },
            },
          ],
        },
      ],
    },
    {
      id: 'code',
      name: 'Code',
      tone: 'azure',
      when: [{ app: 'com.microsoft.VSCode' }],
      grid: [3, 3],
      pages: [{ id: 'main', title: 'VS Code', keys: [] }],
    },
  ],
};

const FAKE_APPS: AppInfo[] = [
  { bundleId: 'com.google.Chrome', name: 'Google Chrome', path: '/Applications/Google Chrome.app' },
  { bundleId: 'com.mitchellh.ghostty', name: 'Ghostty', path: '/Applications/Ghostty.app' },
  { bundleId: 'com.spotify.client', name: 'Spotify', path: '/Applications/Spotify.app' },
  {
    bundleId: 'com.microsoft.VSCode',
    name: 'Visual Studio Code',
    path: '/Applications/VSCode.app',
  },
];

const LUCIDE = [
  'activity',
  'app-window',
  'arrow-left',
  'chevron-right',
  'clock',
  'command',
  'globe',
  'keyboard',
  'layers',
  'layout-grid',
  'music',
  'play',
  'search',
  'sun',
  'terminal',
  'timer',
  'volume-2',
  'volume-x',
];

export function validate(config: Config): ConfigIssue[] {
  const out: ConfigIssue[] = [];
  config.profiles.forEach((p, pi) =>
    p.pages.forEach((g, gi) => {
      const [cols, rows] = g.grid ?? p.grid;
      const taken = new Set<string>();
      g.keys.forEach((k, ki) => {
        const path = `profiles[${pi}].pages[${gi}].keys[${ki}].at`;
        const [sc, sr] = k.span ?? [1, 1];
        if (k.at[0] + sc > cols || k.at[1] + sr > rows) {
          out.push({ path, message: `Key at [${k.at[0]}, ${k.at[1]}] does not fit the grid` });
          return;
        }
        for (let y = k.at[1]; y < k.at[1] + sr; y++) {
          for (let x = k.at[0]; x < k.at[0] + sc; x++) {
            if (taken.has(`${x},${y}`)) out.push({ path, message: `Key overlaps at [${x}, ${y}]` });
            taken.add(`${x},${y}`);
          }
        }
        if ((k.do === undefined) === (k.tile === undefined)) {
          out.push({ path, message: 'A key needs exactly one of "tile" or "do"' });
        }
      });
    }),
  );
  return out;
}

export function configToYaml(config: Config): string {
  // Good enough for the demo and the tests: JSON is valid YAML.
  return `# streamy deck config (demo)\n${JSON.stringify(config, null, 2)}\n`;
}

const hot = (
  id: string,
  at: [number, number],
  keys: string,
  icon: string,
  label: string,
): KeyDef => ({
  id,
  at,
  do: 'core.hotkey',
  with: { keys },
  face: { icon: icon as NonNullable<KeyDef['face']>['icon'], label },
});

/** The packs the fake daemon offers: one installable, one for a missing app, one plugin pack. */
export const FAKE_PACK_PROFILES: Readonly<Record<string, Config['profiles'][number]>> = {
  slack: {
    id: 'slack',
    name: 'Slack',
    tone: 'orchid',
    when: [{ app: 'com.tinyspeck.slackmacgap' }],
    grid: [3, 2],
    pages: [
      {
        id: 'main',
        title: 'Slack',
        keys: [
          hot('jump', [0, 0], 'cmd+k', 'lucide:search', 'Jump to'),
          hot('unreads', [1, 0], 'cmd+shift+a', 'lucide:inbox', 'Unreads'),
          hot('threads', [2, 0], 'cmd+shift+t', 'lucide:messages-square', 'Threads'),
        ],
      },
    ],
  },
  spotify: {
    id: 'spotify',
    name: 'Spotify',
    tone: 'mint',
    when: [{ app: 'com.spotify.client' }],
    grid: [3, 2],
    pages: [{ id: 'main', keys: [hot('like', [0, 0], 'opt+shift+b', 'lucide:heart', 'Like')] }],
  },
  'google-calendar': {
    id: 'google-calendar',
    name: 'Calendar',
    tone: 'azure',
    grid: [3, 4],
    pages: [
      {
        id: 'agenda',
        title: 'Today',
        keys: [
          { id: 'now', at: [0, 0], span: [3, 1], tile: 'calendar.event', with: { index: 0 } },
          {
            id: 'back',
            at: [0, 3],
            do: 'core.nav',
            with: { back: true },
            face: { icon: 'lucide:arrow-left', label: 'Back' },
          },
        ],
      },
    ],
  },
};

export const FAKE_PACKS: readonly PackInfo[] = [
  {
    id: 'slack',
    name: 'Slack',
    description: 'Jump, search, unreads, threads and huddle controls.',
    icon: 'lucide:message-square',
    tone: 'orchid',
    category: 'communication',
    source: 'builtin',
    requires: { apps: ['com.tinyspeck.slackmacgap'], plugins: [] },
    installable: true,
    grid: [3, 2],
    keyCount: 3,
    follows: [{ bundleId: 'com.tinyspeck.slackmacgap', name: 'Slack' }],
  },
  {
    id: 'spotify',
    name: 'Spotify',
    description: 'Play, skip, volume and like.',
    icon: 'lucide:music',
    tone: 'mint',
    category: 'media',
    source: 'builtin',
    requires: { apps: ['com.spotify.client'], plugins: [] },
    installable: false,
    reason: 'Spotify is not installed on this Mac',
    grid: [3, 2],
    keyCount: 1,
    follows: [],
  },
  {
    id: 'google-calendar',
    name: 'Google Calendar',
    description: "Today's next three events.",
    icon: 'lucide:calendar-days',
    tone: 'azure',
    category: 'productivity',
    source: 'builtin',
    requires: { apps: [], plugins: ['calendar'] },
    installable: true,
    grid: [3, 3],
    keyCount: 3,
    follows: [],
  },
];

export interface FakeCall {
  readonly method: string;
  readonly body: unknown;
}

export class FakeClient implements StreamyClient {
  config: Config;
  rev = 1;
  calls: FakeCall[] = [];
  /** Force the next patch outcome (for flush tests). */
  nextPatch: WriteResult | Error | null = null;
  /** When set, patch calls wait for this promise before answering. */
  gate: Promise<void> | null = null;
  editing: EditingTarget | null = null;
  private listeners = new Set<(e: StreamEvent) => void>();
  private mirrorSeq = 0;

  constructor(config: Config = FAKE_CONFIG) {
    this.config = structuredClone(config);
  }

  emit(e: StreamEvent): void {
    for (const l of this.listeners) l(e);
  }

  /** Simulate a hand edit of the file: new rev, `config` event with source `file`. */
  editOnDisk(mutate: (c: Config) => void): void {
    const next = structuredClone(this.config);
    mutate(next);
    this.config = next;
    this.rev++;
    this.emit({ type: 'config', data: { rev: this.rev, source: 'file', errors: [] } });
  }

  async getConfig() {
    this.calls.push({ method: 'getConfig', body: null });
    return {
      rev: this.rev,
      config: structuredClone(this.config),
      yaml: configToYaml(this.config),
      errors: [],
    };
  }

  async patchConfig(baseRev: number, ops: readonly ConfigOp[]): Promise<WriteResult> {
    this.calls.push({ method: 'patchConfig', body: { baseRev, ops } });
    if (this.gate) await this.gate;
    const forced = this.nextPatch;
    this.nextPatch = null;
    if (forced instanceof Error) throw forced;
    if (forced) return forced;
    if (baseRev !== this.rev) return { kind: 'stale', rev: this.rev };
    let next: Config;
    try {
      next = applyOps(this.config, ops);
    } catch (e) {
      return { kind: 'invalid', errors: [{ path: '(root)', message: String(e) }] };
    }
    const errors = validate(next);
    if (errors.length > 0) return { kind: 'invalid', errors };
    this.config = next;
    this.rev++;
    const rev = this.rev;
    queueMicrotask(() => {
      this.emit({ type: 'config', data: { rev, source: 'api', errors: [] } });
      this.emitMirror();
    });
    return { kind: 'ok', rev };
  }

  async putYaml(baseRev: number, yaml: string): Promise<WriteResult> {
    this.calls.push({ method: 'putYaml', body: { baseRev, yaml } });
    if (baseRev !== this.rev) return { kind: 'stale', rev: this.rev };
    const body = yaml.replace(/^#.*$/gm, '');
    let next: Config;
    try {
      next = JSON.parse(body) as Config;
    } catch (e) {
      const m = /position (\d+)/.exec(String(e));
      const line = m ? body.slice(0, Number(m[1])).split('\n').length : 1;
      return { kind: 'invalid', errors: [{ path: '(syntax)', message: String(e), line }] };
    }
    const errors = validate(next);
    if (errors.length > 0) return { kind: 'invalid', errors };
    this.config = next;
    this.rev++;
    return { kind: 'ok', rev: this.rev };
  }

  async getCatalog(): Promise<Catalog> {
    return {
      ...FAKE_CATALOG,
      packs: Object.values(FAKE_PACK_PROFILES).map((p) => ({
        id: p.id,
        name: p.name,
        icon: FAKE_PACKS.find((x) => x.id === p.id)?.icon ?? 'lucide:package',
        ...(p.tone ? { tone: p.tone } : {}),
        plugins: [],
        keys: (p.pages[0]?.keys ?? []).map(({ at: _at, ...key }) => ({
          id: key.id ?? 'key',
          title: key.face?.label ?? key.id ?? 'Key',
          key: { ...key, id: key.id ?? 'key' },
        })),
      })),
    };
  }

  async getPacks(): Promise<readonly PackInfo[]> {
    this.calls.push({ method: 'getPacks', body: null });
    return FAKE_PACKS.map((p) => {
      const mine = this.config.profiles.find((x) => x.id === this.installed.get(p.id));
      return mine ? { ...p, installedAs: mine.id } : p;
    });
  }

  /** Pack id -> profile id, for packs installed through this fake. */
  installed = new Map<string, string>();

  async installPack(id: string, baseRev: number, opts: InstallOptions): Promise<InstallResult> {
    const { followApp } = opts;
    this.calls.push({ method: 'installPack', body: { id, baseRev, ...opts } });
    if (baseRev !== this.rev) return { kind: 'stale', rev: this.rev };
    const src = FAKE_PACK_PROFILES[id];
    const info = FAKE_PACKS.find((p) => p.id === id);
    if (!src || !info?.installable) {
      return { kind: 'invalid', errors: [{ path: '(pack)', message: info?.reason ?? 'no pack' }] };
    }
    const taken = new Set(this.config.profiles.map((p) => p.id));
    let pid = id;
    for (let n = 2; taken.has(pid); n++) pid = `${id}-${n}`;
    const { when, ...rest } = structuredClone(src);
    const follows = followApp && when !== undefined;
    const profile = { ...rest, id: pid, ...(follows ? { when } : {}) };
    const profiles = [...this.config.profiles, profile];
    // the launcher key: first free cell of the first page of the first profile
    let shortcut: PackShortcut | null = null;
    let shortcutNote: string | undefined;
    if (opts.addShortcut ?? !follows) {
      const target = structuredClone(profiles[0]);
      const page = target?.pages[0];
      const [cols, rows] = page?.grid ?? target?.grid ?? [3, 3];
      const taken = new Set((page?.keys ?? []).map((k) => `${k.at[0]},${k.at[1]}`));
      let at: [number, number] | undefined;
      for (let y = 0; y < rows && !at; y++) {
        for (let x = 0; x < cols && !at; x++) if (!taken.has(`${x},${y}`)) at = [x, y];
      }
      if (target && page && at) {
        const key = `open-${pid}`;
        page.keys.push({
          id: key,
          at,
          do: 'core.nav',
          with: { profile: pid, page: src.pages[0]?.id ?? 'main' },
          face: { label: src.name },
        });
        profiles[0] = target;
        shortcut = { profile: target.id, page: page.id, key, at };
      } else {
        shortcutNote = `No free cell on ${page?.title ?? target?.name ?? '?'}; add an "Open ${src.name}" key from the palette`;
      }
    }
    this.config = { ...this.config, profiles };
    this.installed.set(id, pid);
    this.rev++;
    const rev = this.rev;
    queueMicrotask(() => this.emit({ type: 'config', data: { rev, source: 'api', errors: [] } }));
    return { kind: 'ok', rev, profile: pid, shortcut, ...(shortcutNote ? { shortcutNote } : {}) };
  }

  packPreviewUrl(id: string) {
    const p = FAKE_PACK_PROFILES[id];
    if (!p) return pageSvg(this.config, '', '');
    return pageSvg({ ...this.config, profiles: [p] }, p.id, p.pages[0]?.id ?? '');
  }

  packIconUrl(id: string) {
    return iconSvg(`lucide:${id}`, 24);
  }

  /** Images "uploaded" through this fake, as `file:backgrounds/<name>` refs. */
  uploads: BackgroundInfo[] = [];

  async getBackgrounds(): Promise<readonly BackgroundInfo[]> {
    this.calls.push({ method: 'getBackgrounds', body: null });
    return [...FAKE_BACKGROUNDS, ...this.uploads];
  }

  backgroundThumbUrl(ref: string, px: number) {
    const [a, b] = FAKE_BG_COLORS[ref] ?? ['#3a3f4a', '#16181d'];
    return dataUrl(
      `<svg xmlns="http://www.w3.org/2000/svg" width="${px}" height="${px}">` +
        `<defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="${a}"/>` +
        `<stop offset="1" stop-color="${b}"/></linearGradient></defs>` +
        `<rect width="${px}" height="${px}" fill="url(#g)"/></svg>`,
    );
  }

  async uploadBackground(file: Blob, name: string): Promise<{ readonly ref: string }> {
    this.calls.push({ method: 'uploadBackground', body: { name, bytes: file.size } });
    const stem = name
      .toLowerCase()
      .replace(/\.[a-z0-9]+$/, '')
      .replace(/[^a-z0-9_-]+/g, '-');
    const ref = `file:backgrounds/${stem || 'background'}.jpg`;
    if (!this.uploads.some((u) => u.ref === ref)) {
      this.uploads.push({ ref, name: stem, kind: 'file', bytes: file.size });
    }
    return { ref };
  }

  /** Page cost the fake status reports (null: none yet). */
  cost: DaemonStatus['page'] = null;

  async getStatus(): Promise<DaemonStatus> {
    return {
      version: '0.1.0',
      rev: this.rev,
      device: { connected: true, baud: 500000, mode: 'live', brightness: 204, fw: '0.1.0' },
      switching: { mode: 'auto', paused: this.editing !== null },
      deck: { profile: 'desk', page: 'desk/home' },
      page: this.cost,
    };
  }

  async getApps() {
    return FAKE_APPS;
  }

  async searchIcons(q: string, set: 'lucide' | 'apps', limit = 60, offset = 0) {
    const all =
      set === 'apps'
        ? FAKE_APPS.map((a) => ({ ref: `app:${a.bundleId}`, name: a.name }))
        : LUCIDE.map((n) => ({ ref: `lucide:${n}`, name: n }));
    const hit = all.filter((i) => i.name.toLowerCase().includes(q.toLowerCase()));
    return { total: hit.length, items: hit.slice(offset, offset + limit) };
  }

  async previewKey() {
    return new Blob([]);
  }

  async setEditing(target: EditingTarget | null) {
    this.calls.push({ method: 'setEditing', body: target });
    this.editing = target;
    this.emitMirror();
  }

  releaseEditing() {
    this.calls.push({ method: 'releaseEditing', body: null });
    this.editing = null;
  }

  async press(profile: string, page: string, key: string, gesture: Gesture) {
    this.calls.push({ method: 'press', body: { profile, page, key, gesture } });
    this.emit({ type: 'key', data: { profile, page, key, gesture, source: 'editor' } });
    this.emit({ type: 'action', data: { profile, page, key, ok: true, ms: 12 } });
  }

  async setBrightness(value: number) {
    this.calls.push({ method: 'setBrightness', body: value });
  }

  iconUrl(ref: string, px: number, tone?: string) {
    return iconSvg(ref, px, tone);
  }

  previewPageUrl(profile: string, page: string) {
    return pageSvg(this.config, profile, page);
  }

  mirrorUrl() {
    const t = this.editing ?? { profile: 'desk', page: 'home' };
    return pageSvg(this.config, t.profile, t.page);
  }

  subscribe(onEvent: (e: StreamEvent) => void, onState: (s: 'open') => void) {
    this.listeners.add(onEvent);
    onState('open');
    queueMicrotask(() => {
      void this.getStatus().then((s) => onEvent({ type: 'status', data: s }));
      onEvent({ type: 'config', data: { rev: this.rev, source: 'api', errors: [] } });
    });
    return () => {
      this.listeners.delete(onEvent);
    };
  }

  private emitMirror(): void {
    const t = this.editing ?? { profile: 'desk', page: 'home' };
    this.emit({ type: 'mirror', data: { ...t, seq: ++this.mirrorSeq } });
  }
}

// ------------------------------------------------------------------ demo pictures

export const FAKE_BACKGROUNDS: readonly BackgroundInfo[] = [
  { ref: 'builtin:dusk', name: 'Dusk', kind: 'builtin' },
  { ref: 'builtin:ocean', name: 'Ocean', kind: 'builtin' },
  { ref: 'builtin:ember', name: 'Ember', kind: 'builtin' },
  { ref: 'builtin:forest', name: 'Forest', kind: 'builtin' },
  { ref: 'builtin:aurora', name: 'Aurora', kind: 'builtin' },
  { ref: 'builtin:graphite', name: 'Graphite', kind: 'builtin' },
];

const FAKE_BG_COLORS: Readonly<Record<string, readonly [string, string]>> = {
  'builtin:dusk': ['#1a1838', '#e89a5c'],
  'builtin:ocean': ['#06182a', '#1d8a92'],
  'builtin:ember': ['#160705', '#b84a1c'],
  'builtin:forest': ['#0e2418', '#06110b'],
  'builtin:aurora': ['#2ee6a0', '#8a5cff'],
  'builtin:graphite': ['#30343b', '#0d0e11'],
};

const TONE_HEX: Record<string, string> = Object.fromEntries(
  FAKE_CATALOG.tones.map((t) => [t.id, t.hex]),
);

const esc = (s: string): string =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

const dataUrl = (svg: string): string => `data:image/svg+xml;utf8,${encodeURIComponent(svg)}`;

function iconSvg(ref: string, px: number, tone?: string): string {
  const color = TONE_HEX[tone ?? 'neutral'] ?? '#EEF0F3';
  const letter = esc((ref.split(':')[1] ?? '?').charAt(0).toUpperCase());
  return dataUrl(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${px}" height="${px}" viewBox="0 0 48 48">` +
      `<rect x="6" y="6" width="36" height="36" rx="10" fill="none" stroke="${color}" stroke-width="3"/>` +
      `<text x="24" y="31" font-family="Inter,sans-serif" font-size="18" font-weight="600" ` +
      `fill="${color}" text-anchor="middle">${letter}</text></svg>`,
  );
}

function pageSvg(config: Config, profileId: string, pageId: string): string {
  const profile = config.profiles.find((p) => p.id === profileId);
  const page = profile?.pages.find((g) => g.id === pageId);
  const parts: string[] = [];
  if (profile && page) {
    const [cols, rows] = page.grid ?? profile.grid;
    const g = gridGeom(cols, rows, page.strip !== false);
    if (page.strip !== false) {
      parts.push(
        `<text x="16" y="20" font-family="Inter,sans-serif" font-size="16" font-weight="600" fill="#A0A5AC">${esc(page.title ?? page.id)}</text>`,
        `<text x="464" y="20" font-family="Inter,sans-serif" font-size="16" font-weight="600" fill="#A0A5AC" text-anchor="end">09:41</text>`,
      );
    }
    for (const k of page.keys) {
      const { body } = cellRect(g, k.at[0], k.at[1], k.span ?? [1, 1]);
      const tone = TONE_HEX[k.face?.tone ?? 'neutral'] ?? '#EEF0F3';
      const label = k.face?.label ?? (k.tile ?? k.do ?? '').split('.')[1] ?? '';
      const cx = body.x + body.w / 2;
      parts.push(
        `<rect x="${body.x}" y="${body.y}" width="${body.w}" height="${body.h}" rx="${g.radius}" fill="url(#slab)"/>`,
        `<path d="M${body.x + g.radius} ${body.y + 0.5} H${body.x + body.w - g.radius}" stroke="rgba(255,255,255,0.11)"/>`,
        `<circle cx="${cx}" cy="${body.y + body.h * 0.42}" r="${body.h * 0.14}" fill="none" stroke="${tone}" stroke-width="3"/>`,
        `<text x="${cx}" y="${body.y + body.h - 22}" font-family="Inter,sans-serif" font-size="16" font-weight="600" fill="#EEF0F3" text-anchor="middle">${esc(label)}</text>`,
        `<rect x="${cx - body.w * 0.2}" y="${body.y + body.h - 9}" width="${body.w * 0.4}" height="3" rx="1" fill="${tone}" opacity="0.3"/>`,
      );
    }
  }
  return dataUrl(
    `<svg xmlns="http://www.w3.org/2000/svg" width="480" height="480" viewBox="0 0 480 480">` +
      `<defs><linearGradient id="slab" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#22262D"/><stop offset="1" stop-color="#15181D"/></linearGradient></defs>` +
      `<rect width="480" height="480" fill="#050608"/>${parts.join('')}</svg>`,
  );
}
