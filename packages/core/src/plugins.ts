// Plugin host (spec 4.3, 4.5): loads built-in and user plugins, gives each a PluginContext,
// keeps the variable store and the action / tile registries. Every plugin callback runs inside
// AsyncLocalStorage carrying the plugin id, so a failure is attributed to its plugin.
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import type {
  ActionDefinition,
  ActionResult,
  ExecOptions,
  ExecResult,
  Invocation,
  PluginContext,
  PluginModule,
  TileDefinition,
} from '@streamy/sdk';
import type { Disposable, Json, JsonObject, Logger, MacApi, VarValue } from '@streamy/types';
import type { z } from 'zod';
import type { LogSink } from './log.js';
import { describeError } from './log.js';

export const pluginScope = new AsyncLocalStorage<string>();

// ---------------------------------------------------------------------------------------------
// Variables

export class VarStore {
  private readonly values = new Map<string, VarValue>();
  private readonly watchers = new Map<string, Set<(v: VarValue | undefined) => void>>();
  private readonly any = new Set<(ref: string, v: VarValue | undefined) => void>();

  get(ref: string): VarValue | undefined {
    return this.values.get(ref);
  }

  set(ref: string, v: VarValue): void {
    if (this.values.get(ref) === v && this.values.has(ref)) return;
    this.values.set(ref, v);
    for (const w of [...(this.watchers.get(ref) ?? [])]) w(v);
    for (const w of [...this.any]) w(ref, v);
  }

  define(ref: string, initial: VarValue | undefined): void {
    if (!this.values.has(ref)) this.values.set(ref, initial ?? null);
  }

  watch(ref: string, cb: (v: VarValue | undefined) => void): Disposable {
    const set = this.watchers.get(ref) ?? new Set();
    set.add(cb);
    this.watchers.set(ref, set);
    return { dispose: () => void set.delete(cb) };
  }

  onAny(cb: (ref: string, v: VarValue | undefined) => void): Disposable {
    this.any.add(cb);
    return { dispose: () => void this.any.delete(cb) };
  }

  snapshot(): Record<string, VarValue> {
    return Object.fromEntries(this.values);
  }
}

// ---------------------------------------------------------------------------------------------
// Registry and host

export interface Registered<T> {
  readonly plugin: string;
  readonly def: T;
}
export type AnyAction = ActionDefinition<z.ZodType>;
export type AnyTile = TileDefinition<z.ZodType, object>;

export interface PluginStatus {
  readonly id: string;
  readonly name: string;
  readonly version: string;
  status: 'ok' | 'error' | 'suspended';
  error?: string;
  readonly source: string;
}

export interface PluginHostDeps {
  readonly vars: VarStore;
  readonly mac: MacApi;
  readonly exec: (cmd: string | readonly string[], opts?: ExecOptions) => Promise<ExecResult>;
  readonly sink: LogSink;
  readonly stateFile: (id: string) => string;
  readonly invoke: (action: string, params: JsonObject, inv: Invocation) => Promise<ActionResult>;
}

interface Loaded {
  readonly id: string;
  readonly disposers: (() => void | Promise<void>)[];
  readonly settingsListeners: Set<(s: unknown) => void>;
  settings: unknown;
  readonly schema: z.ZodType | undefined;
}

export class PluginHost {
  readonly actions = new Map<string, Registered<AnyAction>>();
  readonly tiles = new Map<string, Registered<AnyTile>>();
  readonly status: PluginStatus[] = [];
  private readonly loaded: Loaded[] = [];
  private readonly failures = new Map<string, number[]>();
  private readonly suspendedUntil = new Map<string, number>();
  private readonly log: Logger;

  constructor(private readonly deps: PluginHostDeps) {
    this.log = deps.sink.logger('plugins');
  }

  /** Record a failure; five in 10 s suspend the plugin for 30 s (spec 4.3). */
  recordFailure(plugin: string, error: string): void {
    const now = Date.now();
    const list = (this.failures.get(plugin) ?? []).filter((t) => now - t < 10_000);
    list.push(now);
    this.failures.set(plugin, list);
    this.deps.sink.logger(plugin, 'plugin').error('plugin failure', { error });
    if (list.length >= 5) {
      this.suspendedUntil.set(plugin, now + 30_000);
      this.failures.set(plugin, []);
      const st = this.status.find((s) => s.id === plugin);
      if (st) st.status = 'suspended';
      this.log.warn('plugin suspended for 30 s', { plugin });
    }
  }

  suspended(plugin: string): boolean {
    const until = this.suspendedUntil.get(plugin);
    if (until === undefined) return false;
    if (Date.now() >= until) {
      this.suspendedUntil.delete(plugin);
      const st = this.status.find((s) => s.id === plugin);
      if (st && st.status === 'suspended') st.status = 'ok';
      return false;
    }
    return true;
  }

  /** Run `fn` attributed to `plugin`; exceptions are logged and counted, never thrown. */
  guard<T>(plugin: string, fn: () => T | Promise<T>): Promise<T | undefined> {
    return pluginScope.run(plugin, async () => {
      try {
        return await fn();
      } catch (e) {
        this.recordFailure(plugin, describeError(e));
        return undefined;
      }
    });
  }

  async load(
    modules: readonly { module: PluginModule; source: string }[],
    settings: Readonly<Record<string, JsonObject>>,
  ): Promise<void> {
    for (const { module, source } of modules) {
      const def = module.__streamyPlugin;
      const st: PluginStatus = {
        id: def.id,
        name: def.name,
        version: def.version,
        status: 'ok',
        source,
      };
      this.status.push(st);
      try {
        await pluginScope.run(def.id, () => this.setupOne(module, settings[def.id] ?? {}));
      } catch (e) {
        st.status = 'error';
        st.error = describeError(e);
        this.log.error('plugin setup failed', { plugin: def.id, error: st.error });
      }
    }
  }

  private readStorage(id: string): Record<string, Json> {
    try {
      const v = JSON.parse(readFileSync(this.deps.stateFile(id), 'utf8')) as unknown;
      return typeof v === 'object' && v !== null ? (v as Record<string, Json>) : {};
    } catch {
      return {};
    }
  }

  private async setupOne(module: PluginModule, rawSettings: JsonObject): Promise<void> {
    const def = module.__streamyPlugin;
    const schema = def.settings as z.ZodType | undefined;
    const parsed = schema ? schema.safeParse(rawSettings) : ({ success: true, data: {} } as const);
    if (!parsed.success) {
      throw new Error(`settings.${def.id}: ${parsed.error.issues[0]?.message ?? 'invalid'}`);
    }
    const entry: Loaded = {
      id: def.id,
      disposers: [],
      settingsListeners: new Set(),
      settings: parsed.data,
      schema,
    };
    this.loaded.push(entry);
    const store = this.readStorage(def.id);
    let storeTimer: ReturnType<typeof setTimeout> | undefined;
    const vars = this.deps.vars;
    const log = this.deps.sink.logger(def.id, 'plugin');
    const ctx: PluginContext<unknown> = {
      id: def.id,
      log,
      settings: {
        get: () => entry.settings,
        onChange: (cb) => {
          entry.settingsListeners.add(cb);
          return { dispose: () => void entry.settingsListeners.delete(cb) };
        },
      },
      storage: {
        get: (key) => store[key],
        set: (key, value) => {
          store[key] = value;
          if (storeTimer) clearTimeout(storeTimer);
          storeTimer = setTimeout(() => {
            try {
              const f = this.deps.stateFile(def.id);
              mkdirSync(resolve(f, '..'), { recursive: true });
              writeFileSync(f, JSON.stringify(store, null, 2));
            } catch (e) {
              log.warn('storage write failed', { error: describeError(e) });
            }
          }, 200);
        },
      },
      vars: {
        define: (defs) => {
          for (const [name, d] of Object.entries(defs)) vars.define(`${def.id}:${name}`, d.initial);
        },
        set: (name, value) => vars.set(`${def.id}:${name}`, value),
        get: (ref) => vars.get(ref),
        watch: (ref, cb) => vars.watch(ref, (v) => void this.guard(def.id, () => cb(v))),
      },
      mac: this.deps.mac,
      exec: (cmd, opts) => this.deps.exec(cmd, opts),
      invoke: (action, params, inv) => this.deps.invoke(action, params, inv),
      every: (ms, fn) => {
        let ac = new AbortController();
        let busy = false;
        const t = setInterval(() => {
          if (busy || this.suspended(def.id)) return;
          busy = true;
          ac = new AbortController();
          void this.guard(def.id, () => fn(ac.signal)).finally(() => {
            busy = false;
          });
        }, ms);
        const d = { dispose: () => (clearInterval(t), ac.abort()) };
        entry.disposers.push(() => d.dispose());
        return { dispose: () => void d.dispose() };
      },
      action: (a) => {
        this.actions.set(`${def.id}.${a.id}`, {
          plugin: def.id,
          def: a as unknown as AnyAction,
        });
      },
      tile: (t) => {
        this.tiles.set(`${def.id}.${t.id}`, {
          plugin: def.id,
          def: t as unknown as AnyTile,
        });
      },
      onDispose: (fn) => void entry.disposers.push(fn),
    };
    await (def.setup as (c: PluginContext<unknown>) => void | Promise<void>)(ctx);
  }

  /** New settings for already-loaded plugins (no reload). */
  updateSettings(settings: Readonly<Record<string, JsonObject>>): void {
    for (const p of this.loaded) {
      if (!p.schema) continue;
      const r = p.schema.safeParse(settings[p.id] ?? {});
      if (!r.success) {
        this.log.warn('settings rejected; keeping the old ones', { plugin: p.id });
        continue;
      }
      p.settings = r.data;
      for (const cb of p.settingsListeners) void this.guard(p.id, () => cb(r.data));
    }
  }

  async dispose(): Promise<void> {
    for (const p of this.loaded.splice(0)) {
      for (const d of p.disposers.splice(0)) await this.guard(p.id, d);
    }
    this.actions.clear();
    this.tiles.clear();
    this.status.splice(0);
  }
}

// ---------------------------------------------------------------------------------------------
// User plugins: bundled with esbuild, the SDK and zod shared with the daemon (spec 4.3)

const SHARED = /^(@streamy\/sdk(\/jsx-(dev-)?runtime)?|zod)$/;

export async function bundlePlugin(entry: string, home: string, cacheDir: string): Promise<string> {
  const abs = isAbsolute(entry) ? entry : resolve(home, entry);
  if (!existsSync(abs)) throw new Error(`plugin file not found: ${abs}`);
  const src = readFileSync(abs);
  const hash = createHash('sha256').update(src).digest('hex').slice(0, 12);
  const name = abs
    .split('/')
    .pop()
    ?.replace(/\.[^.]+$/, '');
  mkdirSync(cacheDir, { recursive: true });
  const out = join(cacheDir, `${name ?? 'plugin'}-${hash}.mjs`);
  if (existsSync(out)) return out;
  const esbuild = await import('esbuild');
  await esbuild.build({
    entryPoints: [abs],
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: 'node22',
    jsx: 'automatic',
    jsxImportSource: '@streamy/sdk',
    outfile: out,
    logLevel: 'silent',
    plugins: [
      {
        name: 'streamy-shared',
        setup(b) {
          b.onResolve({ filter: SHARED }, (args) => ({
            path: import.meta.resolve(args.path),
            external: true,
          }));
        },
      },
    ],
  });
  return out;
}

export async function importPlugin(file: string): Promise<PluginModule> {
  const mod = (await import(pathToFileURL(file).href)) as Record<string, unknown>;
  const cand = mod['default'] ?? Object.values(mod).find((v) => isModule(v));
  if (!isModule(cand)) throw new Error(`${file} does not export a plugin (definePlugin)`);
  return cand;
}

function isModule(v: unknown): v is PluginModule {
  return typeof v === 'object' && v !== null && '__streamyPlugin' in v;
}
