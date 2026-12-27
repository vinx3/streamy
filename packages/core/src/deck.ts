// Deck: the config turned into running keys (tile instances, `do:` faces with states), pages
// compiled to DevicePages with rendered assets, and the device kept in sync with them:
// bring-up reconcile (spec 1.8), coalesced patches, key events -> actions, device timers,
// app-aware profile switching (4.6) and fbCrc verification of rendered rects.
import { compile, compileTemplate } from '@streamy/expr';
import type { Compiled } from '@streamy/expr';
import { crc32, fnv1a32 } from '@streamy/protocol';
import { join, resolve, sep } from 'node:path';
import type { BodyValue, DeviceCaps, Message } from '@streamy/protocol';
import { V1_CAPS } from '@streamy/protocol';
import {
  OBSIDIAN_THEME,
  cropPng,
  decodeBlob,
  measureText,
  placeholderPng,
  previewPage,
} from '@streamy/render';
import { rawLength } from '@streamy/render';
import type { AssetBlob, BackdropSpec, Renderer } from '@streamy/render';
import {
  bindAssets,
  compilePage,
  gridGeometry,
  hexOf,
  pagePutMessage,
  pageUpdateMessage,
} from '@streamy/scene';
import type { BackdropRef, DevicePage, KeyModel, PageModel } from '@streamy/scene';
import type { Config, ConfigIssue, KeyDef, PageDef, ProfileDef } from '@streamy/config';
import { BACKGROUND_DEFAULTS, KeyDefSchema, formatPath, pageLook } from '@streamy/config';
import { lowerLocalAction } from '@streamy/plugins-core';
import type { ActionResult, DeviceTimer, Invocation, TileEnv, TileInstance } from '@streamy/sdk';
import type {
  ActionStep,
  AppInfo,
  Disposable,
  FaceDef,
  Gesture,
  Json,
  JsonObject,
  Logger,
  Theme,
  TileElement,
  VarValue,
} from '@streamy/types';
import { FX, TOAST } from './actions.js';
import type { ActionRunner } from './actions.js';
import { describeError } from './log.js';
import { pluginScope } from './plugins.js';
import type { AnyTile, PluginHost, VarStore } from './plugins.js';
import { DeviceError, LinkDownError, hex } from './session.js';
import { matchUrlGlob } from './url-match.js';
import { CACHE_MARGIN, DEFAULT_CACHE_BYTES, pageAssetIds, planResidency } from './residency.js';
import type { ResidentPage } from './residency.js';
import type { DeviceInfo, DeviceSession, UploadBlob } from './session.js';

// ---------------------------------------------------------------------------------------------
// Theme

export function resolveTheme(t: Config['theme']): Theme {
  if (typeof t === 'string') return OBSIDIAN_THEME;
  const tok = t.tokens ?? {};
  const { tones, ...rest } = tok;
  const base: Theme = {
    ...OBSIDIAN_THEME,
    ...Object.fromEntries(Object.entries(rest).filter(([, v]) => typeof v === 'string')),
    tones: { ...OBSIDIAN_THEME.tones, ...(tones ?? {}) },
  };
  return { ...base, rev: (fnv1a32(new TextEncoder().encode(JSON.stringify(base))) & 0x7fff) + 2 };
}

const hexInt = (h: string): number => parseInt(h.replace('#', '').slice(0, 6), 16);

export function themeBody(
  theme: Theme,
  pxBudget: number,
): {
  rev: number;
  bg: number;
  stripBg: number;
  stripFg: number;
  stripDim: number;
  mute: number;
  ok: number;
  warn: number;
  err: number;
  accent: number;
  pressDy: number;
  ghostOpa: number;
  flashMs: number;
  holdMs: number;
  pxBudget: number;
  tr: number;
} {
  return {
    rev: theme.rev,
    bg: hexInt(theme.bg),
    stripBg: hexInt(theme.bg),
    stripFg: hexInt(theme.ink),
    stripDim: hexInt(theme.dim),
    mute: hexInt(theme.mute),
    ok: hexInt(theme.ok),
    warn: hexInt(theme.warn),
    err: hexInt(theme.err),
    accent: hexInt(theme.tones['azure'] ?? theme.ink),
    pressDy: 2,
    ghostOpa: 102,
    flashMs: 212,
    holdMs: 80,
    pxBudget,
    tr: 1,
  };
}

/** `device.gestures.home` as the protocol's HomeGesture value (absent: edgeSwipeDown). */
export function homeGestureWire(home: 'edgeSwipeDown' | 'off' | undefined): number {
  return home === 'off' ? 0 : 1;
}

/** `device.gestures.swipeUp`: the page a swipe up from the bottom edge shows, if any. */
export type SwipeUpTarget = { readonly profile: string; readonly page?: string | undefined };
export function swipeUpTarget(
  g: { readonly swipeUp?: 'off' | SwipeUpTarget | undefined } | undefined,
): SwipeUpTarget | undefined {
  return g?.swipeUp && g.swipeUp !== 'off' ? g.swipeUp : undefined;
}

// ---------------------------------------------------------------------------------------------
// Device timers (spec 4.5 DeviceTimer, wire timer.set / ev.timer)

export class HostDeviceTimer implements DeviceTimer {
  private running = false;
  private remAt = 0;
  private startedAt = 0;
  private dur = 0;
  private readonly cbs = new Set<() => void>();
  private fallback: ReturnType<typeof setTimeout> | undefined;

  constructor(
    readonly id: number,
    private readonly push: (t: HostDeviceTimer) => void,
    private readonly now: () => number = Date.now,
  ) {}

  get state(): { running: boolean; remainingMs: number; durationMs: number } {
    const rem = this.running ? Math.max(0, this.remAt - (this.now() - this.startedAt)) : this.remAt;
    return { running: this.running, remainingMs: rem, durationMs: this.dur };
  }

  wire(): { x: number; durMs: number; remMs: number; run: boolean; dir: number } {
    const s = this.state;
    return { x: this.id, durMs: s.durationMs, remMs: s.remainingMs, run: s.running, dir: 0 };
  }

  private arm(): void {
    if (this.fallback) clearTimeout(this.fallback);
    this.fallback = undefined;
    if (!this.running) return;
    // ev.timer from the device normally ends the timer; this covers a missed event.
    this.fallback = setTimeout(() => {
      if (this.running && this.state.remainingMs === 0) this.fireDone();
    }, this.state.remainingMs + 1500);
    this.fallback.unref();
  }

  start(durationMs: number): void {
    this.dur = durationMs;
    this.remAt = durationMs;
    this.startedAt = this.now();
    this.running = true;
    this.arm();
    this.push(this);
  }
  pause(): void {
    if (!this.running) return;
    this.remAt = this.state.remainingMs;
    this.running = false;
    this.arm();
    this.push(this);
  }
  resume(): void {
    if (this.running || this.remAt <= 0) return;
    this.startedAt = this.now();
    this.running = true;
    this.arm();
    this.push(this);
  }
  reset(): void {
    this.running = false;
    this.remAt = 0;
    this.dur = 0;
    this.arm();
    this.push(this);
  }
  onDone(cb: () => void): Disposable {
    this.cbs.add(cb);
    return { dispose: () => void this.cbs.delete(cb) };
  }
  /** The device said this timer finished. */
  fireDone(): void {
    if (!this.running) return; // a duplicate ev.timer, or the fallback after it
    this.running = false;
    this.remAt = 0;
    this.arm();
    for (const cb of [...this.cbs]) cb();
  }
  /** Device timerState is the truth after a reconnect to the same boot. */
  adopt(run: boolean, remMs: number, durMs: number): void {
    this.running = run && remMs > 0;
    this.remAt = remMs;
    this.dur = durMs;
    this.startedAt = this.now();
    this.arm();
  }
  dispose(): void {
    if (this.fallback) clearTimeout(this.fallback);
    this.cbs.clear();
  }
}

// ---------------------------------------------------------------------------------------------
// Runtime records

interface PageRt {
  readonly profile: ProfileDef;
  readonly def: PageDef;
  readonly wireId: number;
  readonly cols: number;
  readonly rows: number;
  readonly strip: boolean;
  keys: KeyRt[];
}

interface KeyRt {
  readonly sig: string;
  readonly def: KeyDef;
  readonly id: string;
  page: PageRt;
  index: number;
  readonly kind: 'tile' | 'do' | 'missing';
  readonly missing?: string;
  readonly tile?: TileRt;
  readonly tileId?: string;
  /** Compiled `states[].when`. */
  readonly states: readonly { readonly when: Compiled; readonly set: KeyDef['states'] }[];
  readonly deps: readonly string[];
}

interface CompiledPage {
  readonly page: DevicePage;
  readonly blobs: readonly AssetBlob[];
  readonly warnings: readonly string[];
  readonly cost: PageCost;
}

/** What a page costs to bring up on a device that has none of its assets (glass-spec 2). */
export interface PageCost {
  readonly page: string;
  readonly assets: number;
  /** Encoded (deflated) bytes on the wire. */
  readonly assetBytes: number;
  /** Bytes the assets take in the device's decoded cache. */
  readonly decodedBytes: number;
  /** Estimated first-load time at the current link speed. */
  readonly coldLoadMs: number;
  readonly background: 'none' | 'ok' | 'missing';
}

/** Effective asset bytes per second over the link: 8N1 framing and protocol overhead. */
export const linkBytesPerSec = (baud: number): number => (baud / 10) * 0.8;
/** Per-asset round trip (offer, staging, ack) on top of the bytes. */
const ASSET_OVERHEAD_MS = 12;

/** `file:<rel>` under `<assets>/`, refusing anything that escapes it. */
export function backgroundPath(assetsDir: string, ref: string): string | undefined {
  if (!ref.startsWith('file:')) return undefined;
  const root = resolve(assetsDir);
  const p = resolve(root, ref.slice(5));
  return p.startsWith(root + sep) ? p : undefined;
}

export interface DeckDeps {
  readonly session: DeviceSession;
  readonly host: () => PluginHost;
  readonly vars: VarStore;
  readonly renderer: Renderer;
  readonly runner: ActionRunner;
  readonly log: Logger;
  readonly frontmost: () => AppInfo | undefined;
  /** `<config home>/assets`: where `file:` backgrounds live. */
  readonly assetsDir?: string;
}

class TileRt implements TileInstance<unknown, object> {
  state: object;
  private readonly disposers: (() => void)[] = [];
  private timer: HostDeviceTimer | undefined;
  disposed = false;

  constructor(
    readonly reg: { plugin: string; def: AnyTile },
    readonly params: unknown,
    private readonly deck: Deck,
    readonly key: () => KeyRt,
  ) {
    this.state = reg.def.initial(params);
  }

  get visible(): boolean {
    return this.deck.isVisible(this.key().page.wireId);
  }

  setState(patch: Partial<object> | ((prev: Readonly<object>) => Partial<object>)): void {
    if (this.disposed) return;
    const p = typeof patch === 'function' ? patch(this.state) : patch;
    this.state = { ...this.state, ...p };
    this.deck.markDirty(this.key().page.wireId);
  }

  every(
    ms: number,
    fn: (signal: AbortSignal) => void | Promise<void>,
    opts?: { immediate?: boolean; whenHidden?: 'pause' | 'slow' | 'run' },
  ): Disposable {
    const mode = opts?.whenHidden ?? 'pause';
    let n = 0;
    let busy = false;
    let ac = new AbortController();
    const host = this.deck.host();
    const tick = (): void => {
      if (busy || this.disposed) return;
      n += 1;
      if (!this.visible && (mode === 'pause' || (mode === 'slow' && n % 4 !== 0))) return;
      busy = true;
      ac = new AbortController();
      void host.guard(this.reg.plugin, () => fn(ac.signal)).finally(() => (busy = false));
    };
    const t = setInterval(tick, ms);
    if (opts?.immediate) setTimeout(tick, 0);
    const d = (): void => {
      clearInterval(t);
      ac.abort();
    };
    this.disposers.push(d);
    return { dispose: d };
  }

  deviceTimer(): DeviceTimer {
    this.timer ??= this.deck.allocTimer(() => this.deck.markDirty(this.key().page.wireId));
    return this.timer;
  }

  flash(kind: 'ok' | 'err' | 'warn' | 'pulse'): void {
    const k = this.key();
    this.deck.fx(k.page.wireId, k.index, FX[kind]);
  }

  onDispose(fn: () => void): void {
    this.disposers.push(fn);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const d of this.disposers.splice(0)) {
      try {
        d();
      } catch {
        // ignore
      }
    }
    if (this.timer) this.deck.freeTimer(this.timer);
  }
}

const GESTURE: Readonly<Record<number, Gesture>> = {
  1: 'down',
  2: 'up',
  3: 'tap',
  4: 'long',
  5: 'double',
};
/** A page or key named by an API caller does not exist. */
export class DeckLookupError extends Error {}

/** A key definition sent for preview does not validate. */
export class KeyPreviewError extends Error {
  constructor(readonly issues: readonly ConfigIssue[]) {
    super(issues.map((i) => `${i.path}: ${i.message}`).join('; '));
  }
}

export interface PressEvent {
  readonly profile: string;
  readonly page: string;
  readonly key: string;
  readonly gesture: Gesture;
  readonly source: Invocation['source'];
}
const MODES = ['', 'restore', 'live', 'stale', 'gone', 'offline', 'hostSleep', 'hostLock', 'safe'];

export interface VerifyRect {
  readonly key: string;
  readonly r: readonly [number, number, number, number];
  readonly want: number;
  readonly got: number;
  readonly match: boolean;
}

export interface VerifyResult {
  readonly page: number;
  readonly checked: number;
  readonly matched: number;
  readonly skipped: number;
  readonly rects: readonly VerifyRect[];
}

export class Deck {
  config: Config | undefined;
  theme: Theme = OBSIDIAN_THEME;
  pages: PageRt[] = [];
  activeProfile = '';
  private wantedShown: number | undefined;
  deviceShown: number | undefined;
  private pinned = false;
  private navStack: number[] = [];
  /** The profile opened by a key and kept through unrelated focus changes (see `landed`). */
  manualVisit: string | null = null;
  deviceMode = 0;
  deviceBri = 0;
  private readonly devicePages = new Map<number, DevicePage>();
  private deviceRevs = new Map<number, number>();
  private readonly compiled = new Map<number, CompiledPage>();
  /**
   * Pages whose assets are kept in the device's decoded cache, most recently shown first
   * (residency.ts). Other pages may have their model on the device but not their assets: those
   * are uploaded before the page is shown.
   */
  private warm: number[] = [];
  /**
   * Set by a home gesture that left an app's profile: the page it came from, while the home page
   * it went to is still shown. The same gesture then returns there (toggle).
   */
  private homeReturn: { readonly home: number; readonly page: number } | null = null;
  /** The same for the up gesture: `at` is its target page, `page` where it came from. */
  private upReturn: { readonly at: number; readonly page: number } | null = null;
  private readonly costs = new Map<number, PageCost>();
  private readonly dirty = new Set<number>();
  private flushTimer: ReturnType<typeof setTimeout> | undefined;
  private queue: Promise<void> = Promise.resolve();
  private readonly timers: (HostDeviceTimer | undefined)[] = new Array(8).fill(undefined);
  private readonly byRef = new Map<string, Set<KeyRt>>();
  private varSub: Disposable | undefined;
  private themeSentRev: number | undefined;
  private sceneRev = 1;
  private readonly warned = new Set<string>();
  private switchTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly log: Logger;
  lastSync: { at: string; ms: number; pages: number; uploaded: number } | undefined;
  /** The editor is showing this page on the device; app-aware switching is paused. */
  editing: { profile: string; page: string } | null = null;
  /** The shown page, or anything drawn on it, may have changed (the editor's mirror feed). */
  readonly mirrorListeners = new Set<() => void>();
  readonly pressListeners = new Set<(e: PressEvent) => void>();
  pushes = 0;
  patches = 0;

  constructor(readonly deps: DeckDeps) {
    this.log = deps.log;
    this.varSub = deps.vars.onAny((ref) => this.onVar(ref));
  }

  host(): PluginHost {
    return this.deps.host();
  }

  private get session(): DeviceSession {
    return this.deps.session;
  }

  private get caps(): DeviceCaps {
    return this.session.info?.caps ?? V1_CAPS;
  }

  // ------------------------------------------------------------------ config -> runtimes

  /** (Re)build the runtimes. Keys whose definition did not change keep their tile instance. */
  setConfig(config: Config, opts: { reuse: boolean }): void {
    this.config = config;
    this.theme = resolveTheme(config.theme);
    const old = new Map<string, KeyRt>();
    for (const p of this.pages) for (const k of p.keys) old.set(k.sig, k);
    if (!opts.reuse) {
      for (const k of old.values()) k.tile?.dispose();
      old.clear();
    }
    const used = new Set<string>();
    const ids = new Set<number>();
    const pages: PageRt[] = [];
    for (const profile of config.profiles) {
      for (const def of profile.pages) {
        const [cols, rows] = def.grid ?? profile.grid;
        let wireId = (fnv1a32(new TextEncoder().encode(`${profile.id}/${def.id}`)) % 0xffe0) + 1;
        while (ids.has(wireId)) wireId = (wireId % 0xffe0) + 1;
        ids.add(wireId);
        const pr: PageRt = {
          profile,
          def,
          wireId,
          cols,
          rows,
          strip: def.strip ?? true,
          keys: [],
        };
        pr.keys = def.keys.map((kd, i) => {
          const sig = JSON.stringify([profile.id, def.id, kd]);
          const prev = old.get(sig);
          if (prev && !used.has(sig)) {
            used.add(sig);
            prev.page = pr;
            prev.index = i;
            return prev;
          }
          return this.makeKey(pr, kd, i, sig);
        });
        pages.push(pr);
      }
    }
    for (const [sig, k] of old) if (!used.has(sig)) k.tile?.dispose();
    this.pages = pages;
    this.byRef.clear();
    for (const p of pages) for (const k of p.keys) for (const d of k.deps) this.addRef(d, k);
    this.compiled.clear();
    if (!config.profiles.some((p) => p.id === this.activeProfile)) {
      this.activeProfile = this.pickProfile(this.deps.frontmost()) ?? config.profiles[0]?.id ?? '';
      this.wantedShown = undefined;
      this.pinned = false;
    }
    if (this.wantedShown !== undefined && !pages.some((p) => p.wireId === this.wantedShown)) {
      this.wantedShown = undefined;
    }
    for (const p of pages) this.dirty.add(p.wireId);
    this.touch();
  }

  /** Tell the mirror feed that the shown picture may have changed. */
  private touch(): void {
    for (const l of [...this.mirrorListeners]) l();
  }

  private addRef(ref: string, k: KeyRt): void {
    const s = this.byRef.get(ref) ?? new Set();
    s.add(k);
    this.byRef.set(ref, s);
  }

  private keyId(kd: KeyDef): string {
    return kd.id ?? `${kd.at[0]},${kd.at[1]}`;
  }

  private makeKey(page: PageRt, def: KeyDef, index: number, sig: string): KeyRt {
    const states = (def.states ?? []).map((s) => ({ when: compile(s.when), set: [s] }));
    const deps = new Set<string>();
    for (const s of states) for (const d of s.when.deps) deps.add(d);
    for (const t of templatesIn(def.with ?? {})) for (const d of t.deps) deps.add(d);
    if (def.face?.label?.includes('${')) {
      for (const d of compileTemplate(def.face.label).deps) deps.add(d);
    }
    const base = { sig, def, id: this.keyId(def), page, index, states, deps: [...deps] };
    if (def.tile !== undefined) {
      const reg = this.host().tiles.get(def.tile);
      if (!reg) return { ...base, kind: 'missing', missing: `Missing ${def.tile}` };
      const parsed = reg.def.params.safeParse(expand(def.with ?? {}, (r) => this.scope(r)));
      if (!parsed.success) {
        const msg = parsed.error.issues[0]?.message ?? 'bad params';
        this.log.warn('tile params rejected', { key: `${page.def.id}/${base.id}`, error: msg });
        return { ...base, kind: 'missing', missing: 'Bad params' };
      }
      const ref: { key?: KeyRt } = {};
      const tile = new TileRt(reg, parsed.data, this, () => ref.key as KeyRt);
      const me: KeyRt = { ...base, kind: 'tile', tile, tileId: def.tile };
      ref.key = me;
      const setup = reg.def.setup;
      if (setup) void this.host().guard(reg.plugin, () => setup(tile));
      return me;
    }
    if (def.do !== undefined && !this.host().actions.has(def.do) && def.do !== 'core.nav') {
      return { ...base, kind: 'missing', missing: `Missing ${def.do}` };
    }
    return { ...base, kind: 'do' };
  }

  // ------------------------------------------------------------------ variables, scope

  scope(ref: string, self?: KeyRt): VarValue | undefined {
    if (ref.startsWith('$vars.')) {
      const v = this.config?.vars?.[ref.slice(6)];
      return v === undefined ? undefined : v;
    }
    if (ref === '$host.locked') return this.deps.vars.get('host:locked') ?? false;
    if (ref === '$host.asleep') return false;
    if (ref === '$device.mode') return MODES[this.deviceMode] ?? 'offline';
    if (ref === '$device.brightness') return Math.round(this.deviceBri / 2.55);
    if (ref.startsWith('$self.')) {
      const t = self?.tile;
      if (!t) return undefined;
      const ex = t.reg.def.exports?.(t.state) ?? {};
      return ex[ref.slice(6)];
    }
    return this.deps.vars.get(ref);
  }

  private onVar(ref: string): void {
    const ks = this.byRef.get(ref);
    if (ks) for (const k of ks) this.markDirty(k.page.wireId);
    if (this.config?.profiles.some((p) => p.when?.some((w) => 'expr' in w))) this.scheduleSwitch();
  }

  // ------------------------------------------------------------------ models and compile

  private pageModel(pr: PageRt): PageModel {
    return {
      id: pr.wireId,
      title: pr.def.title ?? pr.profile.name,
      cols: pr.cols,
      rows: pr.rows,
      strip: pr.strip,
      ...(pr.profile.tone ? { tone: pr.profile.tone } : {}),
      keys: pr.keys.map((k) => this.keyModel(k)),
    };
  }

  private gestureMask(k: KeyRt): number {
    let g = 1;
    if (k.kind === 'tile' && k.tile?.reg.def.on?.long) g |= 2;
    if (k.kind === 'do' && k.def.on?.long) g |= 2;
    return g;
  }

  private localAct(k: KeyRt): readonly number[] | undefined {
    const action =
      k.kind === 'do' ? k.def.do : k.tileId === 'core.brightness' ? k.tileId : undefined;
    if (action !== 'core.nav' && action !== 'core.brightness') return undefined;
    const params = (k.kind === 'tile' ? (k.tile?.params as JsonObject) : k.def.with) ?? {};
    return lowerLocalAction(
      action,
      params,
      (page, profile) =>
        (profile !== undefined
          ? this.pageOf(profile, page)
          : this.findPage(k.page.profile.id, page)
        )?.wireId,
    );
  }

  private keyModel(k: KeyRt): KeyModel {
    const kd = k.def;
    const off = kd.offline
      ? ({ dim: 0, keep: 1, hide: 2 } as const)[kd.offline]
      : k.tile?.reg.def.offline === 'keep'
        ? 1
        : 0;
    const act = this.localAct(k);
    const base = {
      id: k.id,
      at: [kd.at[0], kd.at[1]] as const,
      span: [kd.span?.[0] ?? 1, kd.span?.[1] ?? 1] as const,
      off: off as 0 | 1 | 2,
      g: this.gestureMask(k),
      ...(kd.trigger === 'down' ? { fire: 1 as const } : {}),
      ...(act ? { act } : {}),
      ...(kd.face?.plate ? { plate: kd.face.plate } : {}),
    };
    if (k.kind === 'missing') {
      return {
        ...base,
        face: {
          icon: 'lucide:circle-help',
          label: k.missing ?? 'Missing',
          plate: 'ghost',
          tone: 'neutral',
        },
        disabled: true,
      };
    }
    if (k.kind === 'tile' && k.tile) {
      const t = k.tile;
      const geo = gridGeometry(k.page.cols, k.page.rows, k.page.strip);
      const [, , w, h] = geo.cell(base.at[0], base.at[1], base.span[0], base.span[1]);
      const env: TileEnv = {
        w,
        h,
        span: base.span,
        cols: k.page.cols,
        theme: this.theme,
        caps: this.caps,
      };
      let el: TileElement;
      try {
        el = pluginScope.run(t.reg.plugin, () =>
          t.reg.def.view({ state: t.state, params: t.params, env }),
        );
      } catch (e) {
        this.host().recordFailure(t.reg.plugin, describeError(e));
        return {
          ...base,
          face: { icon: 'lucide:triangle-alert', label: 'Tile error', plate: 'ghost' },
          disabled: true,
        };
      }
      return { ...base, face: {}, tile: el };
    }
    // `do:` key: the implicit core.face tile (spec 4.6), with states applied.
    const reg = kd.do ? this.host().actions.get(kd.do) : undefined;
    const params = expand(kd.with ?? {}, (r) => this.scope(r, k));
    let face: FaceDef = {};
    try {
      const parsed = reg?.def.params.safeParse(params);
      if (reg?.def.face && parsed?.success) face = { ...reg.def.face(parsed.data) };
    } catch {
      face = {};
    }
    face = { ...face, ...(kd.face ?? {}) };
    let active = false;
    let disabled = false;
    for (const s of k.states) {
      let hit = false;
      try {
        hit = Boolean(s.when.evaluate((r) => this.scope(r, k)));
      } catch {
        hit = false;
      }
      if (!hit) continue;
      for (const st of s.set ?? []) {
        const { active: a, disabled: d, ...f } = st.set;
        face = { ...face, ...f };
        if (a !== undefined) active = a;
        if (d !== undefined) disabled = d;
      }
    }
    if (face.label?.includes('${')) {
      try {
        face = {
          ...face,
          label: String(compileTemplate(face.label).evaluate((r) => this.scope(r, k)) ?? ''),
        };
      } catch {
        // keep the raw label
      }
    }
    return { ...base, face, ...(active ? { active } : {}), ...(disabled ? { disabled } : {}) };
  }

  /** The page's background loaded into the renderer, or why there is none. */
  private async backdropOf(
    pr: PageRt,
    bg: NonNullable<ReturnType<typeof pageLook>['background']>,
  ): Promise<BackdropRef | undefined> {
    const spec: Omit<BackdropSpec, 'source'> = {
      fit: bg.fit ?? BACKGROUND_DEFAULTS.fit,
      position: bg.position ?? BACKGROUND_DEFAULTS.position,
      dim: bg.dim ?? BACKGROUND_DEFAULTS.dim,
      blur: bg.blur ?? BACKGROUND_DEFAULTS.blur,
    };
    try {
      let source: BackdropSpec['source'];
      if (bg.image.startsWith('builtin:')) {
        source = { kind: 'builtin', name: bg.image.slice(8) };
      } else {
        const path = backgroundPath(this.deps.assetsDir ?? join('.', 'assets'), bg.image);
        if (!path) throw new Error(`"${bg.image}" is not under the config assets folder`);
        source = { kind: 'file', path };
      }
      return await this.deps.renderer.backdrop({ ...spec, source });
    } catch (e) {
      const key = `bg:${pr.profile.id}/${pr.def.id}:${bg.image}`;
      if (!this.warned.has(key)) {
        this.warned.add(key);
        this.log.warn('page background unavailable; the page uses the theme background', {
          page: `${pr.profile.id}/${pr.def.id}`,
          image: bg.image,
          error: describeError(e),
        });
      }
      return undefined;
    }
  }

  /** Bytes per second the cost estimate assumes: the live link, else the configured maximum. */
  private linkRate(): number {
    return linkBytesPerSec(this.session.baud || (this.config?.device.maxBaud ?? 500_000));
  }

  async compile(pr: PageRt, remember = true): Promise<CompiledPage> {
    const look = pageLook(pr.profile, pr.def);
    const backdrop = look.background ? await this.backdropOf(pr, look.background) : undefined;
    const model: PageModel = {
      ...this.pageModel(pr),
      ...(backdrop ? { backdrop } : {}),
      ...(look.cards !== 'solid' ? { cards: look.cards } : {}),
      ...(backdrop ? { glass: look.glass } : {}),
    };
    const out = compilePage({
      page: model,
      theme: this.theme,
      caps: this.caps,
      grid: gridGeometry(pr.cols, pr.rows, pr.strip),
      measure: measureText,
    });
    for (const w of out.warnings) {
      const key = `${pr.def.id}:${w}`;
      if (!this.warned.has(key)) {
        this.warned.add(key);
        this.log.warn('compile warning', { page: pr.def.id, warning: w });
      }
    }
    const real = new Map<string, Uint8Array>();
    const blobs: AssetBlob[] = [];
    for (const ref of out.refs) {
      try {
        const blob = await this.deps.renderer.request(ref.req);
        real.set(hexOf(ref.id), blob.id);
        blobs.push(blob);
      } catch (e) {
        const key = `render:${JSON.stringify(ref.req).slice(0, 120)}`;
        if (!this.warned.has(key)) {
          this.warned.add(key);
          this.log.warn('asset render failed; the key falls back', {
            page: pr.def.id,
            error: describeError(e),
          });
        }
      }
    }
    const bound = bindAssets(out.page, real);
    // A request that failed to render keeps its placeholder id: drop those references so the
    // device draws its fallback instead of asking for an asset that does not exist.
    const realIds = new Set([...real.values()].map(hexOf));
    const isReal = (id: Uint8Array): boolean => realIds.has(hexOf(id));
    const page: DevicePage =
      real.size === out.refs.length
        ? bound
        : bindAssets(
            {
              ...bound,
              n: bound.n.map((k) => ({
                ...k,
                ...(k.pl ? { pl: k.pl.map((id) => (id && isReal(id) ? id : null)) } : {}),
                ...(k.n ? { n: k.n.filter((l) => !l.a || isReal(l.a)) } : {}),
              })),
            },
            new Map(),
          );
    // Only upload what the bound page references.
    const used = new Set<string>();
    for (const k of page.n) {
      for (const id of k.pl ?? []) if (id) used.add(hexOf(id));
      for (const l of k.n ?? []) if (l.a) used.add(hexOf(l.a));
    }
    const sent = blobs.filter((b) => used.has(hexOf(b.id)));
    const unique = [...new Map(sent.map((b) => [hexOf(b.id), b])).values()];
    const assetBytes = unique.reduce((n, b) => n + b.bytes.length, 0);
    const cost: PageCost = {
      page: `${pr.profile.id}/${pr.def.id}`,
      assets: unique.length,
      assetBytes,
      decodedBytes: unique.reduce((n, b) => n + rawLength(b.fmt, b.w, b.h), 0),
      coldLoadMs: Math.round(
        (assetBytes / this.linkRate()) * 1000 + unique.length * ASSET_OVERHEAD_MS,
      ),
      background: look.background ? (backdrop ? 'ok' : 'missing') : 'none',
    };
    const c: CompiledPage = { page, blobs: sent, warnings: out.warnings, cost };
    if (remember) this.compiled.set(pr.wireId, c);
    if (pr.wireId !== 0) this.costs.set(pr.wireId, cost);
    return c;
  }

  // ------------------------------------------------------------------ residency, profiles

  findPage(profile: string, page: string): PageRt | undefined {
    return (
      this.pages.find((p) => p.profile.id === profile && p.def.id === page) ??
      this.pages.find((p) => p.def.id === page)
    );
  }

  private activePages(): PageRt[] {
    return this.pages.filter((p) => p.profile.id === this.activeProfile);
  }

  private residentPages(): PageRt[] {
    const limit = Math.max(2, (this.session.info?.lim['pages'] ?? 24) - 2);
    const out = this.activePages();
    const seen = new Set<string>([this.activeProfile]);
    for (const p of this.pages) {
      if (out.length >= limit) break;
      if (seen.has(p.profile.id)) continue;
      seen.add(p.profile.id);
      out.push(p);
    }
    return out.slice(0, limit);
  }

  private targetShown(): PageRt | undefined {
    const act = this.activePages();
    const want = act.find((p) => p.wireId === this.wantedShown);
    if (want) return want;
    const cur = act.find((p) => p.wireId === this.deviceShown);
    return cur ?? act[0];
  }

  isVisible(wireId: number): boolean {
    return this.session.ready && this.deviceShown === wireId;
  }

  /** The profile shown for `app` with no manual visit: its rule's profile, else the first. */
  private pickProfile(app: AppInfo | undefined): string | undefined {
    return this.matchProfile(app) ?? this.config?.profiles[0]?.id;
  }

  /**
   * The profile whose `when` rule matches, or undefined (no default fallback). Rules with a
   * `url` are checked first (across all profiles), so a Meet tab wins over the generic Browser
   * profile whatever the profile order; then app and expr rules in profile order.
   */
  private matchProfile(app: AppInfo | undefined): string | undefined {
    const c = this.config;
    if (!c) return undefined;
    for (const p of c.profiles) {
      for (const w of p.when ?? []) {
        if (!('url' in w) || w.url === undefined) continue;
        if (app?.url === undefined || !matchUrlGlob(w.url, app.url)) continue;
        if ('app' in w && w.app !== app.bundleId) continue;
        return p.id;
      }
    }
    for (const p of c.profiles) {
      for (const w of p.when ?? []) {
        if ('url' in w && w.url !== undefined) continue;
        if ('app' in w && app && w.app === app.bundleId) return p.id;
        if ('expr' in w) {
          try {
            if (compile(w.expr).evaluate((r) => this.scope(r))) return p.id;
          } catch {
            // a bad expression never matches
          }
        }
      }
    }
    return undefined;
  }

  /**
   * Sticky manual navigation. A key that opens a page of another profile starts a "manual
   * visit": that profile stays shown through focus changes to apps no profile follows. A
   * matching app still takes over, and when it loses focus the deck returns to the visit.
   * Leaving the profile by key (back, home, nav) ends it.
   */
  private landed(to: PageRt, from: string | undefined): void {
    const id = to.profile.id;
    if (from === id) return;
    const auto = this.pickProfile(this.deps.frontmost());
    const next = id === auto ? null : id;
    if (next !== this.manualVisit) {
      this.log.info(next ? 'manual visit' : 'manual visit ended', { profile: next ?? from ?? '' });
    }
    this.manualVisit = next;
  }

  onFrontmost(): void {
    this.scheduleSwitch();
  }

  private scheduleSwitch(): void {
    if (this.switchTimer) clearTimeout(this.switchTimer);
    const ms = this.config?.switching.debounceMs ?? 150;
    this.switchTimer = setTimeout(() => this.switchNow(), ms);
    this.switchTimer.unref();
  }

  private switchNow(): void {
    if (!this.config || this.config.switching.mode === 'manual' || this.editing) return;
    const c = this.config;
    if (this.manualVisit && !c.profiles.some((p) => p.id === this.manualVisit)) {
      this.manualVisit = null;
    }
    const next = this.matchProfile(this.deps.frontmost()) ?? this.manualVisit ?? c.profiles[0]?.id;
    if (!next || next === this.activeProfile) return;
    this.log.info('profile switch', { from: this.activeProfile, to: next });
    this.homeReturn = null;
    this.upReturn = null;
    this.activeProfile = next;
    this.pinned = false;
    this.wantedShown = this.activePages()[0]?.wireId;
    this.touch();
    this.enqueue('profile switch', () => this.fullSync());
  }

  setProfile(id: string): boolean {
    if (!this.config?.profiles.some((p) => p.id === id)) return false;
    this.activeProfile = id;
    this.wantedShown = this.activePages()[0]?.wireId;
    this.touch();
    this.enqueue('profile set', () => this.fullSync());
    return true;
  }

  // ------------------------------------------------------------------ device sync

  enqueue(what: string, fn: () => Promise<void>): Promise<void> {
    const run = this.queue.then(fn).catch((e: unknown) => {
      if (e instanceof LinkDownError) {
        this.log.debug(`${what}: link went down`, {});
        return;
      }
      this.log.warn(`${what} failed`, { error: describeError(e) });
    });
    this.queue = run;
    return run;
  }

  markDirty(wireId: number): void {
    this.dirty.add(wireId);
    if (wireId === this.mirrorPage()?.wireId) this.touch();
    if (this.flushTimer) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = undefined;
      this.enqueue('patch flush', () => this.flushDirty());
    }, 33);
  }

  private async flushDirty(): Promise<void> {
    if (!this.session.ready) return;
    const resident = this.residentPages();
    const todo = resident.filter((p) => this.dirty.has(p.wireId));
    // the shown page first
    todo.sort(
      (a, b) => Number(b.wireId === this.deviceShown) - Number(a.wireId === this.deviceShown),
    );
    for (const p of todo) {
      this.dirty.delete(p.wireId);
      await this.syncPage(p);
    }
  }

  onReady(info: DeviceInfo, sameBoot: boolean): void {
    this.deviceRevs = new Map(info.scene.pageRevs);
    this.devicePages.clear();
    this.deviceShown = info.scene.shown || undefined;
    if (!sameBoot) {
      this.warm = [];
      this.themeSentRev = undefined;
      for (const t of this.timers) {
        if (t?.state.running) this.session.notify('timer.set', t.wire());
      }
    } else {
      for (const [x, run, rem, dur] of info.scene.timerState) this.timers[x]?.adopt(run, rem, dur);
    }
    this.touch();
    this.enqueue('bring-up', () => this.fullSync());
  }

  onLost(): void {
    this.devicePages.clear();
    this.touch();
  }

  // ------------------------------------------------------------------ asset residency

  /** Decoded bytes the host lets its warm pages fill in the device cache. */
  private cacheBudget(): number {
    const lim = this.session.info?.lim['cacheBytes'] ?? DEFAULT_CACHE_BYTES;
    return Math.floor(lim * CACHE_MARGIN);
  }

  /** The assets page `wireId` references on the device (and in its latest compile). */
  private residentOf(wireId: number, c?: CompiledPage): ResidentPage {
    const assets = new Map<string, number>();
    const cc = c ?? this.compiled.get(wireId);
    const sizes = new Map<string, number>();
    for (const b of cc?.blobs ?? []) sizes.set(hex(b.id), rawLength(b.fmt, b.w, b.h));
    const pages = [cc?.page, this.devicePages.get(wireId)];
    for (const page of pages) {
      if (!page) continue;
      for (const id of pageAssetIds(page)) {
        if (assets.has(id)) continue;
        let n = sizes.get(id);
        if (n === undefined) {
          const blob = this.deps.renderer.blob(new Uint8Array(Buffer.from(id, 'hex')));
          n = blob ? rawLength(blob.fmt, blob.w, blob.h) : 0;
        }
        assets.set(id, n);
      }
    }
    return { id: wireId, assets };
  }

  /**
   * Free every asset the device holds (as far as the host knows) that neither a warm page nor
   * the page on screen references: replaced inks and pages that went cold. Dead assets never
   * wait in the cache for eviction.
   */
  private sweep(): void {
    const keep = new Set<string>();
    const pages = new Set(this.warm);
    if (this.deviceShown !== undefined) pages.add(this.deviceShown);
    for (const w of pages) for (const id of this.residentOf(w).assets.keys()) keep.add(id);
    const drop = [...this.session.deviceAssets].filter((id) => !keep.has(id));
    if (drop.length === 0) return;
    this.session.dropAssets(drop);
    this.log.debug('assets dropped', { n: drop.length });
  }

  /**
   * Make `pr` the most recently shown warm page before it is shown: pages that no longer fit go
   * cold (least recently shown first) and their assets are dropped, then every asset of `pr` is
   * checked against the device and the missing ones uploaded. The page appears complete or not
   * at all (spec 1.8 reconcile order).
   */
  private async bringIn(pr: PageRt): Promise<void> {
    const c = await this.compile(pr);
    // The default profile's home page is pinned right after the page to show: the home gesture
    // must land on a complete page without waiting for uploads.
    const home = this.homePage();
    if (home && home !== pr && !this.compiled.has(home.wireId)) await this.compile(home);
    // then the page still on screen: its assets stay until page.show replaces it
    const pin = [home?.wireId, this.deviceShown].filter(
      (w): w is number => w !== undefined && w !== pr.wireId,
    );
    const order = [
      pr.wireId,
      ...new Set(pin),
      ...this.warm.filter((w) => w !== pr.wireId && !pin.includes(w)),
    ];
    const plan = planResidency(
      order.map((w) => this.residentOf(w, w === pr.wireId ? c : undefined)),
      this.cacheBudget(),
    );
    if (plan.cold.length > 0) {
      this.log.info('pages leave the device cache', {
        cold: plan.cold.length,
        bytes: plan.bytes,
        budget: this.cacheBudget(),
      });
    }
    this.warm = [...plan.keep];
    this.sweep();
    await this.session.ensureAssets(c.blobs, { verify: true });
  }

  /** The first page of the default profile (shown when no app rule matches): home. */
  private homePage(): PageRt | undefined {
    const def = this.config?.profiles[0]?.id;
    return def ? this.pages.find((p) => p.profile.id === def) : undefined;
  }

  /** Upload a page's assets ahead of time if it fits next to the warm pages; true if it did. */
  private async prefetch(pr: PageRt): Promise<boolean> {
    const c = await this.compile(pr);
    if (!this.warm.includes(pr.wireId)) {
      const order = [...this.warm, pr.wireId];
      const plan = planResidency(
        order.map((w) => this.residentOf(w, w === pr.wireId ? c : undefined)),
        this.cacheBudget(),
      );
      if (!plan.keep.includes(pr.wireId)) return false;
      this.warm = [...plan.keep];
    }
    // even when its model is current on the device (syncPage then sends nothing)
    await this.session.ensureAssets(c.blobs);
    return true;
  }

  /** Assets a page holds in the device cache when resident, and their decoded bytes. */
  pageResidency(profile: string, page: string): { assets: number; bytes: number } | undefined {
    const pr = this.pageOf(profile, page);
    if (!pr) return undefined;
    const plan = planResidency([this.residentOf(pr.wireId)], Number.MAX_SAFE_INTEGER);
    return { assets: this.residentOf(pr.wireId).assets.size, bytes: plan.bytes };
  }

  /** The warm pages, their decoded bytes and the budget (status, `streamy status`). */
  residency(): { budget: number; bytes: number; warm: string[] } {
    const plan = planResidency(
      this.warm.map((w) => this.residentOf(w)),
      Number.MAX_SAFE_INTEGER,
    );
    const name = (w: number): string => {
      const p = this.pages.find((x) => x.wireId === w);
      return p ? `${p.profile.id}/${p.def.id}` : String(w);
    };
    return { budget: this.cacheBudget(), bytes: plan.bytes, warm: this.warm.map(name) };
  }

  private isWarm(wireId: number): boolean {
    return this.warm.includes(wireId) || wireId === this.deviceShown;
  }

  /** Spec 1.8 steps 3-6. */
  async fullSync(): Promise<void> {
    const s = this.session;
    const info = s.info;
    const config = this.config;
    if (!s.ready || !info || !config) return;
    const t0 = Date.now();
    const sent0 = s.assetBytesSent;
    const tb = themeBody(this.theme, info.bench['pxBudget'] ?? 72480);
    if (this.themeSentRev !== tb.rev && info.scene.themeRev !== tb.rev) {
      await s.request('theme.set', tb, { retry: true });
    }
    this.themeSentRev = tb.rev;
    const d = config.device;
    const rot = d.rotation === 180 ? 180 : 0;
    await s.request(
      'sys.set',
      {
        bri: Math.round(d.brightness * 2.55),
        dimAfterS: d.idle.dimAfterSec,
        dimBri: Math.round(d.idle.dimTo * 2.55),
        sleepAfterS: d.idle.sleepAfterSec,
        goneMs: d.idle.goneAfterSec * 1000,
        ...(info.rot !== rot ? { rot } : {}),
        homeGesture: homeGestureWire(d.gestures?.home),
        // firmware before 0.1.3 skips the key and never reports the swipe
        swipeUp: swipeUpTarget(d.gestures) ? 1 : 0,
      },
      { retry: true },
    );
    const target = this.targetShown();
    const resident = this.residentPages();
    const ordered = target ? [target, ...resident.filter((p) => p !== target)] : resident;
    const order = this.activePages()
      .slice(0, 16)
      .map((p) => p.wireId);
    const home = order[0];
    // The page to show goes first and is shown before the others are uploaded: its assets are
    // made resident (and verified) before its model, and its model before page.show.
    if (target) {
      this.dirty.delete(target.wireId);
      await this.bringIn(target);
      await this.syncPage(target);
      if (home !== undefined) {
        this.sceneRev = (this.sceneRev + 1) & 0xffff;
        await s.request('scene.set', { rev: this.sceneRev, order, home }, { retry: true });
      }
      if (this.deviceShown !== target.wireId) await this.show(target);
    }
    for (const p of ordered) {
      if (p === target) continue;
      this.dirty.delete(p.wireId);
      await this.prefetch(p);
      await this.syncPage(p);
    }
    const keep = new Set(resident.map((p) => p.wireId));
    // A page whose model is dropped (not in this profile's resident set) keeps its assets warm
    // while they fit: switching back re-puts a model of a few hundred bytes, not its plates.
    this.warm = this.warm.filter((w) => this.pages.some((p) => p.wireId === w));
    const drop = [...this.deviceRevs.keys()].filter((p) => !keep.has(p));
    if (drop.length > 0) {
      s.notify('page.drop', { n: drop });
      for (const p of drop) {
        this.deviceRevs.delete(p);
        this.devicePages.delete(p);
      }
    }
    if (!target && home !== undefined) {
      this.sceneRev = (this.sceneRev + 1) & 0xffff;
      await s.request('scene.set', { rev: this.sceneRev, order, home }, { retry: true });
    }
    this.sweep();
    this.lastSync = {
      at: new Date().toISOString(),
      ms: Date.now() - t0,
      pages: ordered.length,
      uploaded: s.assetBytesSent - sent0,
    };
    this.log.info('device in sync', {
      profile: this.activeProfile,
      shown: this.deviceShown ?? 0,
      pages: ordered.length,
      ms: this.lastSync.ms,
      assetBytes: this.lastSync.uploaded,
    });
  }

  private async show(pr: PageRt): Promise<void> {
    const r = await this.session.request(
      'page.show',
      { p: pr.wireId, tr: 1, dir: 0 },
      { timeoutMs: 4000, retry: true },
    );
    this.deviceShown = pr.wireId;
    this.touch();
    this.log.info('page shown', {
      page: `${pr.profile.id}/${pr.def.id}`,
      frames: num(r['v']),
      ms: num(r['ms']),
    });
  }

  private async syncPage(pr: PageRt): Promise<void> {
    const s = this.session;
    const c = await this.compile(pr);
    const have = this.devicePages.get(pr.wireId);
    if (have && have.rev === c.page.rev) return;
    if (!have && this.deviceRevs.get(pr.wireId) === c.page.rev) {
      this.devicePages.set(pr.wireId, c.page);
      return;
    }
    // A cold page gets its model only: its assets are uploaded when it is next shown, so a page
    // nobody looks at (a stats tile ticking, a calendar refresh) never churns the cache.
    const warm = this.isWarm(pr.wireId);
    if (warm) await s.ensureAssets(c.blobs);
    const before = have ? pageAssetIds(have) : undefined;
    const msg = have ? pageUpdateMessage(have, c.page) : pagePutMessage(c.page);
    if (!msg) {
      this.devicePages.set(pr.wireId, c.page);
      return;
    }
    if (msg.t === 'page.patch') {
      s.notify('page.patch', msg.body);
      this.devicePages.set(pr.wireId, c.page);
      this.patches += 1;
    } else {
      await this.put(pr, c, warm);
    }
    // an ink replaced by this update is dead unless another warm page still uses it
    if (before && [...before].some((id) => !pageAssetIds(c.page).has(id))) this.sweep();
  }

  private async put(pr: PageRt, c: CompiledPage, warm: boolean): Promise<void> {
    const s = this.session;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const reply = await s.request('page.put', c.page, { timeoutMs: 5000, retry: true });
      const need = Array.isArray(reply['need'])
        ? (reply['need'] as readonly BodyValue[]).filter(
            (x): x is Uint8Array => x instanceof Uint8Array,
          )
        : [];
      this.pushes += 1;
      this.devicePages.set(pr.wireId, c.page);
      this.deviceRevs.set(pr.wireId, c.page.rev);
      if (need.length === 0 || !warm) return;
      this.log.info('device needs assets', { page: pr.def.id, n: need.length });
      s.forgetAssets(need);
      const wanted = new Set(need.map(hex));
      await s.ensureAssets(c.blobs.filter((b) => wanted.has(hex(b.id))) as UploadBlob[]);
    }
  }

  // ------------------------------------------------------------------ device events

  onEvent(m: Message): void {
    switch (m.t) {
      case 'ev.key': {
        const pr = this.pages.find((p) => p.wireId === m.body.p);
        const k = pr?.keys[m.body.k];
        if (!pr || !k) return;
        const fire = k.def.trigger === 'down';
        let g = GESTURE[m.body.e];
        if (fire && g === 'down') g = 'tap';
        else if (fire && g === 'tap') return;
        if (g === 'tap' || g === 'long' || g === 'double') {
          void this.pressKey(pr, k, g, 'device');
        }
        return;
      }
      case 'ev.page': {
        const before = this.pages.find((p) => p.wireId === this.deviceShown)?.profile.id;
        if (this.homeReturn && m.body.p !== this.homeReturn.home) this.homeReturn = null;
        if (this.upReturn && m.body.p !== this.upReturn.at) this.upReturn = null;
        this.deviceShown = m.body.p;
        this.touch();
        if (m.body.e === 2 || m.body.e === 3) {
          this.pinned = true;
          this.wantedShown = m.body.p;
          // A swipe or a device-local nav / back / home key: follow it to its profile.
          const pr = this.pages.find((p) => p.wireId === m.body.p);
          if (pr) {
            this.landed(pr, before ?? this.activeProfile);
            this.activeProfile = pr.profile.id;
            // The device showed it on its own: make it the most recent warm page and fill in
            // whatever it lacks (its keys draw their fallbacks until the assets land).
            this.enqueue('device nav', () => this.bringIn(pr));
          }
        }
        this.log.info('device page', { p: m.body.p, cause: m.body.e });
        return;
      }
      case 'ev.swipe':
        // a swipe down from the top edge is the home gesture (left / right swipes page on the
        // device itself and arrive as ev.page)
        if (m.body.e === 4 && this.config?.device.gestures?.home !== 'off') {
          void this.homeGesture();
        } else if (m.body.e === 3 && m.body.edge) {
          // a swipe up from the bottom edge: the page device.gestures.swipeUp names
          void this.upGesture();
        }
        return;
      case 'ev.timer': {
        const t = this.timers[m.body.x];
        if (t) t.fireDone();
        return;
      }
      case 'ev.state':
        this.deviceMode = m.body.e;
        this.deviceBri = m.body.bri;
        this.log.info('device mode', { mode: MODES[m.body.e] ?? m.body.e, bri: m.body.bri });
        return;
      case 'ev.need': {
        const ids = m.body.n ?? [];
        this.session.forgetAssets(ids);
        this.log.info('device ev.need', { assets: ids.length, page: m.body.p ?? 0 });
        if (m.body.p !== undefined) {
          // a page model the device evicted or never had: reconcile
          this.devicePages.delete(m.body.p);
          this.deviceRevs.delete(m.body.p);
          this.enqueue('ev.need', () => this.fullSync());
          return;
        }
        // Assets the shown page lacks (the device built it from a cache that had lost them):
        // upload them now; the device rebuilds each key as its asset lands. The page model is
        // fine and is not re-put.
        const shown = this.pages.find((p) => p.wireId === this.deviceShown);
        if (shown) this.enqueue('ev.need', () => this.bringIn(shown));
        return;
      }
      case 'ev.warn':
        this.log.warn('device warning', {
          e: m.body.e,
          p: m.body.p ?? 0,
          k: m.body.k ?? -1,
          s: m.body.s ?? '',
        });
        return;
      default:
        return;
    }
  }

  // ------------------------------------------------------------------ actions

  fx(p: number, k: number, e: number): void {
    this.session.notify('fx', { p, k, e });
  }

  toast(s: string, kind: keyof typeof TOAST): void {
    this.session.notify('toast', { s: s.slice(0, 90), e: TOAST[kind] });
  }

  /** `streamy press` / API: resolve a key and run it through the same path as a device tap. */
  async press(
    pageRef: string,
    keyRef: string,
    gesture: Gesture,
    source: Invocation['source'],
    profile?: string,
  ): Promise<ActionResult | null> {
    const [pp, pg] = pageRef.includes('/') ? pageRef.split('/', 2) : [profile, pageRef];
    const pr = this.findPage(pp ?? this.activeProfile, pg ?? pageRef);
    if (!pr) throw new DeckLookupError(`no page "${pageRef}"`);
    const k =
      pr.keys.find((x) => x.id === keyRef) ??
      (/^\d+$/.test(keyRef) ? pr.keys[Number(keyRef)] : undefined) ??
      pr.keys.find((x) => `${x.def.at[0]},${x.def.at[1]}` === keyRef);
    if (!k) throw new DeckLookupError(`no key "${keyRef}" on page ${pr.def.id}`);
    return this.pressKey(pr, k, gesture, source);
  }

  private async pressKey(
    pr: PageRt,
    k: KeyRt,
    gesture: Gesture,
    source: Invocation['source'],
  ): Promise<ActionResult | null> {
    const key = { profile: pr.profile.id, page: pr.def.id, id: k.id };
    for (const l of [...this.pressListeners]) {
      l({ profile: key.profile, page: key.page, key: key.id, gesture, source });
    }
    const feedback = {
      fx: (e: number) => this.fx(pr.wireId, k.index, e),
      toast: (s: string, kind: keyof typeof TOAST) => this.toast(s, kind),
    };
    const canConfirm = this.caps.feat.includes(4);
    const runner = this.deps.runner;
    if (k.kind === 'missing') return { ok: false, error: k.missing ?? 'missing' };
    if (k.kind === 'tile' && k.tile) {
      const t = k.tile;
      const h = t.reg.def.on?.[gesture];
      if (!h) {
        // a brightness tile is local on the device; emulate it for host-side presses
        if (k.tileId === 'core.brightness' && gesture === 'tap' && source !== 'device') {
          return runner.runKey(key, gesture, source, feedback, canConfirm, () =>
            this.brightness(t.params as JsonObject),
          );
        }
        return null;
      }
      return runner.runKey(key, gesture, source, feedback, canConfirm, async (inv) => {
        const r = await this.host().guard(t.reg.plugin, () => h(t, inv));
        return r ?? undefined;
      });
    }
    const kd = k.def;
    const steps: ActionStep | ActionStep[] | undefined =
      kd.on?.[gesture as 'tap' | 'long' | 'double'] ??
      (gesture === 'tap' && kd.do
        ? { do: kd.do, ...(kd.with ? { with: kd.with } : {}) }
        : undefined);
    if (!steps) return null;
    // A device-local home during a manual visit: the visit ends (the device may have gone to
    // the visit's own first page if a sync made it the scene home).
    if (
      source === 'device' &&
      kd.do === 'core.nav' &&
      kd.with?.['home'] === true &&
      this.manualVisit === pr.profile.id
    ) {
      this.manualVisit = null;
      this.scheduleSwitch();
    }
    // A local action already ran on the device; a device tap needs nothing from the host.
    if (source === 'device' && this.localAct(k) && !kd.on?.[gesture as 'tap']) return null;
    return runner.runKey(key, gesture, source, feedback, canConfirm, (inv) => {
      const list = Array.isArray(steps) ? steps : [steps];
      const one = list.length === 1 ? list[0] : undefined;
      if (one && 'do' in one && one.confirm === undefined && one.timeoutSec === undefined) {
        if (one.do === 'core.brightness') return this.brightness((one.with ?? {}) as JsonObject);
        const params = expand(one.with ?? {}, (r) => this.scope(r, k));
        return runner.invoke(one.do, params, inv);
      }
      return runner.invoke('core.multi', { steps: list as unknown as Json }, inv);
    });
  }

  private async brightness(params: JsonObject): Promise<ActionResult> {
    const step = typeof params['step'] === 'number' ? params['step'] : undefined;
    const level = typeof params['level'] === 'number' ? params['level'] : undefined;
    const cur = this.deviceBri || Math.round((this.config?.device.brightness ?? 80) * 2.55);
    const bri = Math.max(
      16,
      Math.min(
        255,
        level !== undefined ? Math.round(level * 2.55) : cur + Math.round((step ?? 0) * 2.55),
      ),
    );
    await this.session.request('sys.set', { bri }, { retry: true });
    this.deviceBri = bri;
    return { ok: true };
  }

  /** core.nav run on the host (multi-action steps, CLI / editor presses). */
  async nav(params: JsonObject, from: Invocation['key']): Promise<ActionResult> {
    let pr: PageRt | undefined;
    if (params['back'] === true) {
      const prev = this.navStack.pop();
      pr = this.pages.find((p) => p.wireId === prev) ?? this.activePages()[0];
    } else if (params['home'] === true) {
      // Home from a manual visit ends it: the first page of the profile the rules pick.
      const home = this.manualVisit ? this.pickProfile(this.deps.frontmost()) : undefined;
      pr = home ? this.pages.find((p) => p.profile.id === home) : this.activePages()[0];
    } else if (typeof params['page'] === 'string') {
      const profile = params['profile'];
      pr =
        typeof profile === 'string'
          ? this.pageOf(profile, params['page'])
          : this.findPage(from.profile, params['page']);
    }
    if (!pr) return { ok: false, error: 'No such page' };
    this.landed(pr, this.activeProfile);
    if (this.deviceShown !== undefined && params['back'] !== true)
      this.navStack.push(this.deviceShown);
    if (this.navStack.length > 16) this.navStack.shift();
    this.pinned = true;
    this.wantedShown = pr.wireId;
    if (pr.profile.id !== this.activeProfile) this.activeProfile = pr.profile.id;
    const target = pr;
    await this.enqueue('nav', async () => {
      if (!this.session.ready) return;
      await this.bringIn(target);
      await this.syncPage(target);
      await this.show(target);
    });
    return { ok: true };
  }

  /**
   * The home gesture: show the first page of the default profile (the one shown when no app
   * rule matches) as a manual visit, so it sticks while the app stays in front and app-following
   * resumes on the next focus change. Done again while that home page is still on screen and
   * the app with its own profile is still in front, it returns to where it came from. With
   * nothing to return to it says "Home" so the gesture never feels dead.
   */
  async homeGesture(): Promise<void> {
    const home = this.homePage();
    const def = home?.profile.id;
    if (!def || !home) return;
    if (this.deviceShown === home.wireId) {
      const app = this.matchProfile(this.deps.frontmost());
      const back = this.homeReturn;
      this.homeReturn = null;
      const pr =
        back && app && app !== def
          ? (this.pages.find((p) => p.wireId === back.page && p.profile.id === app) ??
            this.pages.find((p) => p.profile.id === app))
          : undefined;
      if (pr) {
        this.log.info('home gesture: back', { page: `${pr.profile.id}/${pr.def.id}` });
        await this.visit(pr, 'home gesture back');
        return;
      }
      this.log.info('home gesture: already home', {});
      this.toast('Home', 'info');
      return;
    }
    const from = this.deviceShown;
    this.log.info('home gesture', { page: `${home.profile.id}/${home.def.id}` });
    await this.visit(home, 'home gesture');
    this.homeReturn = from !== undefined ? { home: home.wireId, page: from } : null;
  }

  /**
   * The up gesture (a swipe up from the bottom edge): show the page `device.gestures.swipeUp`
   * names as a manual visit, like a launcher key would. Done again while that page is still on
   * screen it returns to the page it came from; with nothing to return to it says the page's
   * name. Returns false when no target is configured or it does not exist.
   */
  async upGesture(): Promise<boolean> {
    const t = swipeUpTarget(this.config?.device.gestures);
    if (!t) return false;
    const target =
      t.page !== undefined
        ? this.pageOf(t.profile, t.page)
        : this.pages.find((p) => p.profile.id === t.profile);
    if (!target) {
      this.log.warn('up gesture: no such page', { profile: t.profile, page: t.page ?? '' });
      this.toast('No such page', 'warn');
      return false;
    }
    if (this.deviceShown === target.wireId) {
      const back = this.upReturn;
      this.upReturn = null;
      const pr = back ? this.pages.find((p) => p.wireId === back.page) : undefined;
      if (pr) {
        this.log.info('up gesture: back', { page: `${pr.profile.id}/${pr.def.id}` });
        await this.visit(pr, 'up gesture back');
        return true;
      }
      this.toast(target.def.title ?? target.profile.name, 'info');
      return true;
    }
    const from = this.deviceShown;
    this.log.info('up gesture', { page: `${target.profile.id}/${target.def.id}` });
    await this.visit(target, 'up gesture');
    this.upReturn = from !== undefined ? { at: target.wireId, page: from } : null;
    return true;
  }

  /** Show `pr` (any profile) with the manual-visit rules of `landed`, through a full reconcile
   * so the swipe ring and scene home follow its profile. */
  private async visit(pr: PageRt, what: string): Promise<void> {
    this.landed(pr, this.activeProfile);
    this.pinned = true;
    this.wantedShown = pr.wireId;
    this.activeProfile = pr.profile.id;
    this.touch();
    await this.enqueue(what, () => this.fullSync());
  }

  // ------------------------------------------------------------------ timers

  allocTimer(onChange: () => void): HostDeviceTimer {
    const i = this.timers.findIndex((t) => t === undefined);
    if (i < 0) throw new Error('all 8 device timers are in use');
    const t = new HostDeviceTimer(i, (x) => {
      this.session.notify('timer.set', x.wire());
      onChange();
    });
    this.timers[i] = t;
    return t;
  }

  freeTimer(t: HostDeviceTimer): void {
    if (this.timers[t.id] === t) this.timers[t.id] = undefined;
    t.dispose();
  }

  timerStates(): { x: number; running: boolean; remainingMs: number; durationMs: number }[] {
    return this.timers.flatMap((t) => (t ? [{ x: t.id, ...t.state }] : []));
  }

  // ------------------------------------------------------------------ verification

  /** fbCrc of plate-only rects of the shown page against the rendered plate pixels. */
  async verify(): Promise<VerifyResult> {
    const s = this.session;
    const pr = this.pages.find((p) => p.wireId === this.deviceShown);
    if (!pr || !s.ready) throw new Error('no shown page to verify (device not in sync)');
    await this.queue;
    const c = this.compiled.get(pr.wireId) ?? (await this.compile(pr));
    const rects: VerifyRect[] = [];
    let skipped = 0;
    for (const key of c.page.n) {
      const st = key.st ?? 0;
      const want = (st & 1) !== 0 ? (key.pl?.[2] ?? key.pl?.[0]) : key.pl?.[0];
      const blob = want ? this.deps.renderer.blob(want) : undefined;
      const [kx, ky, kw, kh] = key.r;
      if (!blob || blob.w !== kw || blob.h !== kh || blob.fmt !== 2) {
        skipped += 1;
        continue;
      }
      const layers = key.n ?? [];
      const top = layers.reduce((m, l) => Math.min(m, l.r[1]), kh);
      const bottom = layers.reduce((m, l) => Math.max(m, l.r[1] + l.r[3]), 0);
      // the pressed / pipe effects stay inside layer rects; take the larger clear band
      let band: [number, number] = top >= kh - bottom ? [0, top] : [bottom, kh - bottom];
      band = [band[0], Math.min(band[1], 48)];
      if (band[1] < 2) {
        skipped += 1;
        continue;
      }
      const px = decodeBlob(blob.bytes).pixels;
      const sub = new Uint8Array(kw * band[1] * 2);
      for (let y = 0; y < band[1]; y += 1) {
        const src = (band[0] + y) * kw * 2;
        sub.set(px.subarray(src, src + kw * 2), y * kw * 2);
      }
      const r = [kx, ky + band[0], kw, band[1]] as const;
      const reply = await s.request('sys.cmd', { op: 5, r }, { timeoutMs: 3000 });
      const got = num(reply['crc']) >>> 0;
      const exp = crc32(sub) >>> 0;
      const kr = pr.keys[key.k];
      rects.push({ key: kr?.id ?? String(key.k), r, want: exp, got, match: got === exp });
    }
    return {
      page: pr.wireId,
      checked: rects.length,
      matched: rects.filter((r) => r.match).length,
      skipped,
      rects,
    };
  }

  // ------------------------------------------------------------------ editor support

  /** Strict lookup: both ids must match (`findPage` falls back to any page with that id). */
  pageOf(profile: string, page: string): PageRt | undefined {
    return this.pages.find((p) => p.profile.id === profile && p.def.id === page);
  }

  /**
   * `POST /api/v1/editing`: show a page on the device and pause app-aware switching, or resume
   * switching with `null`. False when the page does not exist.
   */
  setEditing(sel: { profile: string; page: string } | null): boolean {
    if (sel === null) {
      this.editing = null;
      this.touch();
      this.scheduleSwitch();
      return true;
    }
    const pr = this.pageOf(sel.profile, sel.page);
    if (!pr) return false;
    const same = this.activeProfile === pr.profile.id && this.deviceShown === pr.wireId;
    this.editing = { profile: pr.profile.id, page: pr.def.id };
    this.activeProfile = pr.profile.id;
    this.wantedShown = pr.wireId;
    this.touch();
    if (!same) this.enqueue('editing', () => this.fullSync());
    return true;
  }

  /** The page the device shows now (or the editing page when no device is attached). */
  mirrorPage(): PageRt | undefined {
    if (this.editing) {
      const pr = this.pageOf(this.editing.profile, this.editing.page);
      if (pr) return pr;
    }
    if (!this.session.ready) return undefined;
    return this.pages.find((p) => p.wireId === this.deviceShown);
  }

  private composePng(
    pr: PageRt,
    page: DevicePage,
    dots?: { count: number; index: number },
  ): Uint8Array {
    const now = new Date();
    const siblings = this.pages.filter((p) => p.profile.id === pr.profile.id);
    const timers: Record<number, { remMs: number; durMs: number }> = {};
    for (const t of this.timerStates()) timers[t.x] = { remMs: t.remainingMs, durMs: t.durationMs };
    return previewPage(page, {
      theme: this.theme,
      assets: (id) => this.deps.renderer.blob(id),
      now,
      tzMin: -now.getTimezoneOffset(),
      timers,
      pageCount: dots?.count ?? siblings.length,
      pageIndex: dots?.index ?? Math.max(0, siblings.indexOf(pr)),
    });
  }

  /**
   * A 480 x 480 PNG of the first page of a profile that is not in the config (a pack). Keys of
   * plugins that are not loaded are drawn from their `face`, or as a neutral placeholder.
   */
  async previewProfile(
    profile: ProfileDef,
    placeholder?: (kd: KeyDef) => FaceDef | undefined,
  ): Promise<Uint8Array> {
    const def = profile.pages[0];
    if (!def) throw new DeckLookupError(`profile "${profile.id}" has no pages`);
    const [cols, rows] = def.grid ?? profile.grid;
    const scratch: PageRt = {
      profile,
      def,
      wireId: 0,
      cols,
      rows,
      strip: def.strip ?? true,
      keys: [],
    };
    const host = this.host();
    scratch.keys = def.keys.map((kd, i) => {
      const known =
        kd.tile !== undefined
          ? host.tiles.has(kd.tile)
          : kd.do !== undefined
            ? host.actions.has(kd.do) || kd.do === 'core.nav'
            : true;
      if (known) return this.makeKey(scratch, kd, i, `pack-preview:${i}`);
      const face: FaceDef = {
        icon: 'lucide:puzzle',
        label: (kd.tile ?? kd.do ?? 'Key').split('.').pop() ?? 'Key',
        plate: 'slab',
        ...placeholder?.(kd),
        ...kd.face,
      };
      const def: KeyDef = { ...kd, do: 'preview.placeholder', face };
      delete def.tile;
      delete def.with;
      return {
        sig: `pack-preview:${i}`,
        def,
        id: kd.id ?? `${kd.at[0]},${kd.at[1]}`,
        page: scratch,
        index: i,
        kind: 'do',
        states: [],
        deps: [],
      };
    });
    try {
      const c = await this.compile(scratch, false);
      return this.composePng(scratch, c.page, { count: profile.pages.length, index: 0 });
    } finally {
      for (const k of scratch.keys) k.tile?.dispose();
    }
  }

  /** A 480 x 480 PNG of `pr` with the current values of its tiles and variables. */
  async previewPng(pr: PageRt): Promise<Uint8Array> {
    const c = await this.compile(pr, false);
    return this.composePng(pr, c.page);
  }

  /** The mirror picture: the shown page, or a "no device" placeholder. */
  async mirrorPng(): Promise<Uint8Array> {
    const pr = this.mirrorPage();
    return pr ? this.previewPng(pr) : placeholderPng(this.theme, 'No device');
  }

  /**
   * One key body at device size for a key definition that is not saved: the key is built on a
   * scratch page with the grid of `profile/page`, rendered, cropped and disposed.
   */
  async previewKey(profile: string, page: string, key: unknown): Promise<Uint8Array> {
    const src = this.pageOf(profile, page);
    if (!src) throw new DeckLookupError(`no page "${profile}/${page}"`);
    const parsed = KeyDefSchema.safeParse(key);
    if (!parsed.success) {
      throw new KeyPreviewError(
        parsed.error.issues.map((i) => ({ path: formatPath(i.path), message: i.message })),
      );
    }
    const def = parsed.data;
    const scratch: PageRt = { ...src, wireId: 0, strip: true, keys: [] };
    const k = this.makeKey(scratch, def, 0, 'preview');
    scratch.keys = [k];
    try {
      const c = await this.compile(scratch, false);
      const rect = c.page.n[0]?.r;
      if (!rect) throw new KeyPreviewError([{ path: 'at', message: 'The key has no cell' }]);
      return await cropPng(this.composePng(scratch, c.page), rect);
    } catch (e) {
      if (e instanceof RangeError) throw new KeyPreviewError([{ path: 'at', message: e.message }]);
      throw e;
    } finally {
      k.tile?.dispose();
    }
  }

  // ------------------------------------------------------------------ status

  /** Asset cost of the mirrored page (the editing page, else the shown one), once compiled. */
  pageCost(): PageCost | null {
    const pr = this.mirrorPage() ?? this.pages.find((p) => p.wireId === this.deviceShown);
    return pr ? (this.costs.get(pr.wireId) ?? null) : null;
  }

  status(): JsonObject {
    const shown = this.pages.find((p) => p.wireId === this.deviceShown);
    return {
      profile: this.activeProfile,
      page: shown ? `${shown.profile.id}/${shown.def.id}` : null,
      pinned: this.pinned,
      manualVisit: this.manualVisit,
      editing: this.editing,
      pages: this.pages.map((p) => ({
        id: `${p.profile.id}/${p.def.id}`,
        wire: p.wireId,
        keys: p.keys.map((k) => k.id),
        onDevice: this.deviceRevs.get(p.wireId) === this.compiled.get(p.wireId)?.page.rev,
      })),
      pushes: this.pushes,
      patches: this.patches,
      timers: this.timerStates(),
      lastSync: this.lastSync ?? null,
      residency: this.residency(),
    } as unknown as JsonObject;
  }

  dispose(): void {
    this.varSub?.dispose();
    if (this.flushTimer) clearTimeout(this.flushTimer);
    if (this.switchTimer) clearTimeout(this.switchTimer);
    for (const p of this.pages) for (const k of p.keys) k.tile?.dispose();
    this.pages = [];
    for (const t of this.timers) t?.dispose();
  }
}

const num = (v: BodyValue | undefined): number => (typeof v === 'number' ? v : 0);

function templatesIn(v: Json): Compiled[] {
  if (typeof v === 'string') {
    if (!v.includes('${')) return [];
    try {
      return [compileTemplate(v)];
    } catch {
      return [];
    }
  }
  if (Array.isArray(v)) return (v as readonly Json[]).flatMap((x) => templatesIn(x));
  if (v !== null && typeof v === 'object') return Object.values(v).flatMap((x) => templatesIn(x));
  return [];
}

/** Expand `${...}` templates in every string of a `with` object (spec 4.4). */
export function expand(v: JsonObject, scope: (ref: string) => VarValue | undefined): JsonObject {
  const walk = (x: Json): Json => {
    if (typeof x === 'string') {
      if (!x.includes('${')) return x;
      try {
        const r = compileTemplate(x).evaluate(scope);
        return r === null ? '' : String(r);
      } catch {
        return x;
      }
    }
    if (Array.isArray(x)) return (x as readonly Json[]).map(walk);
    if (x !== null && typeof x === 'object') {
      return Object.fromEntries(Object.entries(x).map(([k, y]) => [k, walk(y)]));
    }
    return x;
  };
  return walk(v) as JsonObject;
}

export { DeviceError };
