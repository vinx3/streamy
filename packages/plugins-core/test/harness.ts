/** A tiny in-test plugin host: fake MacApi / exec, virtual clock, no real OS access. */
import type {
  ActionDefinition,
  ActionResult,
  AppInfo,
  DeviceTimer,
  Disposable,
  ExecOptions,
  ExecResult,
  Gesture,
  Invocation,
  Json,
  JsonObject,
  Logger,
  MacApi,
  PluginContext,
  PluginModule,
  TileDefinition,
  TileElement,
  TileInstance,
  VarValue,
} from '@streamy/sdk';
import type { z } from 'zod';

export class FakeMac implements MacApi {
  calls: string[] = [];
  vol = { level: 30, muted: false };
  front: AppInfo | undefined;
  apps: AppInfo[] = [];
  failWith: string | undefined;
  listeners = new Set<(a: AppInfo) => void>();
  private rec = (s: string): Promise<void> => {
    this.calls.push(s);
    return this.failWith ? Promise.reject(new Error(this.failWith)) : Promise.resolve();
  };
  launch = (id: string, o?: { activate?: boolean }): Promise<void> =>
    this.rec(`launch ${id}${o?.activate === false ? ' bg' : ''}`);
  openUrl = (u: string, o?: { app?: string }): Promise<void> =>
    this.rec(`openUrl ${u}${o?.app ? ` ${o.app}` : ''}`);
  sendKeys = (c: string): Promise<void> => this.rec(`keys ${c}`);
  typeText = (t: string): Promise<void> => this.rec(`type ${t}`);
  media = (c: string): Promise<void> => this.rec(`media ${c}`);
  volume = (): Promise<{ level: number; muted: boolean }> => Promise.resolve({ ...this.vol });
  setVolume = async (v: {
    level?: number;
    delta?: number;
    muted?: boolean | 'toggle';
  }): Promise<void> => {
    await this.rec(`setVolume ${JSON.stringify(v)}`);
    if (v.level !== undefined) this.vol.level = v.level;
    if (v.delta !== undefined)
      this.vol.level = Math.min(100, Math.max(0, this.vol.level + v.delta));
    if (v.muted === 'toggle') this.vol.muted = !this.vol.muted;
    else if (v.muted !== undefined) this.vol.muted = v.muted;
  };
  frontmost = (): AppInfo | undefined => this.front;
  onFrontmost = (cb: (a: AppInfo) => void): Disposable => {
    this.listeners.add(cb);
    return { dispose: () => void this.listeners.delete(cb) };
  };
  installedApps = (): Promise<readonly AppInfo[]> => Promise.resolve(this.apps);
  setFront(a: AppInfo): void {
    this.front = a;
    for (const cb of [...this.listeners]) cb(a);
  }
}

export class FakeExec {
  calls: Array<{ cmd: string | readonly string[]; opts: ExecOptions | undefined }> = [];
  replies: Array<(cmd: string | readonly string[]) => ExecResult | undefined> = [];
  run = (cmd: string | readonly string[], opts?: ExecOptions): Promise<ExecResult> => {
    this.calls.push({ cmd, opts });
    for (const r of this.replies) {
      const x = r(cmd);
      if (x) return Promise.resolve(x);
    }
    return Promise.resolve({ code: 0, stdout: '', stderr: '', timedOut: false });
  };
}

const silent: Logger = {
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
};

interface Timer {
  next: number;
  ms: number;
  fn: (s: AbortSignal) => void | Promise<void>;
  live: boolean;
}

class FakeDeviceTimer implements DeviceTimer {
  readonly id = 1;
  state = { running: false, remainingMs: 0, durationMs: 0 };
  private cbs = new Set<() => void>();
  start(d: number): void {
    this.state = { running: true, remainingMs: d, durationMs: d };
  }
  pause(): void {
    this.state = { ...this.state, running: false };
  }
  resume(): void {
    this.state = { ...this.state, running: true };
  }
  reset(): void {
    this.state = { running: false, remainingMs: 0, durationMs: 0 };
  }
  onDone(cb: () => void): Disposable {
    this.cbs.add(cb);
    return { dispose: () => void this.cbs.delete(cb) };
  }
  finish(): void {
    this.state = { ...this.state, running: false, remainingMs: 0 };
    for (const cb of [...this.cbs]) cb();
  }
}

export interface Mounted {
  readonly def: TileDefinition<z.ZodType, object>;
  readonly inst: TileInstance<unknown, object>;
  readonly timer: FakeDeviceTimer | undefined;
  view(): TileElement;
  state(): object;
  press(g: Gesture): Promise<ActionResult | void>;
  flashes: string[];
}

export class TestHost {
  readonly mac = new FakeMac();
  readonly exec = new FakeExec();
  vars = new Map<string, VarValue>();
  varDefs = new Map<string, unknown>();
  toasts: string[] = [];
  confirmAnswer = true;
  confirms: string[] = [];
  settings: JsonObject = {};
  storage = new Map<string, Json>();
  now = 0;
  private timers: Timer[] = [];
  private actions = new Map<string, ActionDefinition<z.ZodType>>();
  private tiles = new Map<string, TileDefinition<z.ZodType, object>>();
  private watchers = new Map<string, Set<(v: VarValue | undefined) => void>>();

  private setVar(ref: string, v: VarValue): void {
    this.vars.set(ref, v);
    for (const w of this.watchers.get(ref) ?? []) w(v);
  }

  async load(plugin: PluginModule): Promise<void> {
    const def = plugin.__streamyPlugin;
    const every = (ms: number, fn: Timer['fn']): Disposable => {
      const t: Timer = { next: this.now + ms, ms, fn, live: true };
      this.timers.push(t);
      return { dispose: () => void (t.live = false) };
    };
    const parsedSettings = (def.settings as z.ZodType | undefined)?.parse(this.settings) ?? {};
    const ctx = {
      id: def.id,
      log: silent,
      settings: {
        get: () => parsedSettings,
        onChange: (): Disposable => ({ dispose: () => undefined }),
      },
      storage: {
        get: (k: string): Json | undefined => this.storage.get(`${def.id}:${k}`),
        set: (k: string, v: Json): void => void this.storage.set(`${def.id}:${k}`, v),
      },
      vars: {
        define: (defs: Record<string, { initial?: VarValue }>): void => {
          for (const [k, d] of Object.entries(defs)) {
            this.varDefs.set(`${def.id}:${k}`, d);
            if (d.initial !== undefined) this.vars.set(`${def.id}:${k}`, d.initial);
          }
        },
        set: (name: string, v: VarValue): void => this.setVar(`${def.id}:${name}`, v),
        get: (ref: string): VarValue | undefined => this.vars.get(ref),
        watch: (ref: string, cb: (v: VarValue | undefined) => void): Disposable => {
          const set = this.watchers.get(ref) ?? new Set();
          set.add(cb);
          this.watchers.set(ref, set);
          return { dispose: () => void set.delete(cb) };
        },
      },
      mac: this.mac,
      exec: this.exec.run,
      invoke: (action: string, params: JsonObject, inv: Invocation) =>
        this.run(action, params, inv),
      every,
      action: (d: ActionDefinition<z.ZodType>) => void this.actions.set(`${def.id}.${d.id}`, d),
      tile: (d: TileDefinition<z.ZodType, object>) => void this.tiles.set(`${def.id}.${d.id}`, d),
      onDispose: () => undefined,
    };
    await (def.setup as (c: unknown) => void | Promise<void>)(
      ctx as unknown as PluginContext<unknown>,
    );
  }

  actionIds(): string[] {
    return [...this.actions.keys()].sort();
  }
  tileIds(): string[] {
    return [...this.tiles.keys()].sort();
  }
  action(id: string): ActionDefinition<z.ZodType> {
    const a = this.actions.get(id);
    if (!a) throw new Error(`no action ${id}`);
    return a;
  }

  invocation(gesture: Gesture = 'tap'): Invocation {
    return {
      gesture,
      source: 'device',
      key: { profile: 'p', page: 'pg', id: 'k' },
      signal: new AbortController().signal,
      progress: () => undefined,
      toast: (t) => void this.toasts.push(t),
      confirm: (t) => {
        this.confirms.push(t);
        return Promise.resolve(this.confirmAnswer);
      },
    };
  }

  private async run(id: string, params: JsonObject, inv: Invocation): Promise<ActionResult> {
    const a = this.actions.get(id);
    if (!a) return { ok: false, error: `Unknown action ${id}` };
    const p = a.params.safeParse(params);
    if (!p.success) return { ok: false, error: p.error.issues.map((i) => i.message).join('; ') };
    return ((await a.run(p.data, inv)) ?? { ok: true }) as ActionResult;
  }

  invoke(id: string, params: JsonObject, gesture: Gesture = 'tap'): Promise<ActionResult> {
    return this.run(id, params, this.invocation(gesture));
  }

  mountTile(id: string, params: JsonObject, opts?: { span?: readonly [number, number] }): Mounted {
    const def = this.tiles.get(id);
    if (!def) throw new Error(`no tile ${id}`);
    const p = def.params.parse(params);
    let state = def.initial(p);
    const flashes: string[] = [];
    let timer: FakeDeviceTimer | undefined;
    const inst: TileInstance<unknown, object> = {
      params: p,
      get state() {
        return state;
      },
      visible: true,
      setState: (patch) => {
        const next = typeof patch === 'function' ? patch(state) : patch;
        state = { ...state, ...next };
      },
      every: (ms, fn, o) => {
        const t: Timer = { next: this.now + ms, ms, fn, live: true };
        this.timers.push(t);
        if (o?.immediate) void fn(new AbortController().signal);
        return { dispose: () => void (t.live = false) };
      },
      deviceTimer: () => (timer = new FakeDeviceTimer()),
      flash: (k) => void flashes.push(k),
      onDispose: () => undefined,
    };
    const setup = def.setup?.(inst as never);
    void setup;
    const env = {
      w: 100,
      h: 100,
      span: opts?.span ?? ([1, 1] as const),
      cols: 3,
      theme: {} as never,
      caps: {} as never,
    };
    return {
      def,
      inst,
      get timer() {
        return timer;
      },
      view: () => def.view({ state, params: p, env }),
      state: () => state,
      press: async (g) => {
        const h = def.on?.[g];
        return h
          ? ((await h(inst as never, this.invocation(g))) as ActionResult | void)
          : undefined;
      },
      flashes,
    };
  }

  /** Advance the virtual clock, firing due timers in order. */
  async advance(ms: number): Promise<void> {
    const end = this.now + ms;
    for (;;) {
      const due = this.timers
        .filter((t) => t.live && t.next <= end)
        .sort((a, b) => a.next - b.next)[0];
      if (!due) break;
      this.now = due.next;
      due.next += due.ms;
      await due.fn(new AbortController().signal);
    }
    this.now = end;
  }
}

export const app = (bundleId: string, name = bundleId): AppInfo => ({
  bundleId,
  name,
  path: `/Applications/${name}.app`,
});
