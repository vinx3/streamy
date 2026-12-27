// streamyd: wires config, plugins, the deck, the device session, the link worker and the API.
import { readFileSync, writeFileSync, unlinkSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { ConfigPatchError, ConfigStore } from '@streamy/config';
import type { Config, ConfigIssue, ConfigOp, LoadedConfig } from '@streamy/config';
import { createMacBridge, execCommand } from '@streamy/macos';
import type { MacBridge } from '@streamy/macos';
import { createCalendarPlugin } from '@streamy/plugins-calendar';
import { createClaudePlugin } from '@streamy/plugins-claude';
import { createSpotifyPlugin } from '@streamy/plugins-spotify';
import { placeholderFace } from '@streamy/packs';
import { builtinPlugins } from '@streamy/plugins-core';
import { Renderer, iconPng } from '@streamy/render';
import type { ExecOptions, ExecResult, PluginModule } from '@streamy/sdk';
import type { Gesture, JsonObject } from '@streamy/types';
import { ActionRunner } from './actions.js';
import { startApi } from './api.js';
import type { Handler, HandlerResult } from './api.js';
import { Backgrounds } from './backgrounds.js';
import { AppList, buildCatalog, searchIcons } from './catalog.js';
import { Deck, DeckLookupError, KeyPreviewError, resolveTheme } from './deck.js';
import { EventHub, Throttle } from './events.js';
import { FakeExec, FakeMac } from './fake.js';
import type { ExecRule } from './fake.js';
import { ChildLink } from './link/child-link.js';
import type { DeviceLink, LinkHandlers, OpenLinkOptions } from './link/types.js';
import { LogSink, describeError } from './log.js';
import type { LogLevel } from './log.js';
import { ensureToken, homePaths, readLinkState, writeLinkState } from './paths.js';
import { PackService } from './packs.js';
import { PluginHost, VarStore, bundlePlugin, importPlugin, pluginScope } from './plugins.js';
import { DeviceSession } from './session.js';

export const VERSION = '0.1.0';

export interface DaemonOptions {
  readonly home: string;
  readonly device: 'auto' | 'sim' | string;
  readonly apiPort: number;
  readonly openEditor: boolean;
  readonly fakeMac: boolean;
  readonly baud?: number;
  readonly corrupt?: number;
  /** Additive: overrides `device.maxBaud`. */
  readonly maxBaud?: number;
  /** Additive (tests): build the link in-process instead of the worker. */
  readonly linkFactory?: (opts: OpenLinkOptions, h: LinkHandlers) => DeviceLink;
  readonly consoleLevel?: LogLevel;
  readonly console?: boolean;
  /** Additive (tests): do not watch streamy.yaml. */
  readonly watchConfig?: boolean;
  /** Additive: directory of the built editor. Default `apps/editor/dist` of this repository. */
  readonly editorDir?: string;
}

export interface Daemon {
  readonly apiUrl: string;
  readonly token: string;
  stop(): Promise<void>;
  /** Additive: in-process access for `push-test`, tests and the CLI. */
  readonly deck: Deck;
  readonly session: DeviceSession;
  readonly sink: LogSink;
  readonly store: ConfigStore;
}

const GESTURES: readonly Gesture[] = ['tap', 'long', 'double', 'down', 'up'];

export async function startDaemon(opts: DaemonOptions): Promise<Daemon> {
  if (opts.device === 'sim') {
    throw new Error('--sim needs @streamy/simulator, which is not part of this build');
  }
  const paths = homePaths(opts.home);
  const sink = new LogSink({
    file: paths.daemonLog,
    deviceFile: paths.deviceLog,
    consoleLevel: opts.consoleLevel ?? 'info',
    console: opts.console ?? true,
  });
  const log = sink.logger('daemon');
  const devLog = sink.logger('device', 'device');
  const token = ensureToken(paths);
  const store = await ConfigStore.open(paths.home, { watch: opts.watchConfig ?? true });
  let config: Config = store.current().config;

  const fakeExec = new FakeExec();
  const mac: MacBridge = opts.fakeMac
    ? new FakeMac()
    : await createMacBridge({ log: sink.logger('macos') });
  const exec = (cmd: string | readonly string[], o?: ExecOptions): Promise<ExecResult> =>
    opts.fakeMac ? fakeExec.run(cmd, o) : execCommand(cmd, o ?? {});
  if (!opts.fakeMac && 'pollFrontmost' in mac) {
    await (mac as MacBridge & { pollFrontmost(): Promise<unknown> }).pollFrontmost().catch(() => {
      // frontmost stays unknown until the next poll
    });
  }

  // App icons are re-read for every ink cache key; keep them for the daemon's life.
  const icons = new Map<string, Promise<Uint8Array>>();
  const appIcon = (bundleId: string, px: number): Promise<Uint8Array> => {
    const k = `${bundleId}@${px}`;
    let p = icons.get(k);
    if (!p) {
      p = mac.appIcon(bundleId, px);
      p.catch(() => icons.delete(k));
      icons.set(k, p);
    }
    return p;
  };
  const renderer = new Renderer({
    cacheDir: paths.assetCache,
    theme: resolveTheme(config.theme),
    appIcon,
  });

  const vars = new VarStore();
  let host: PluginHost;
  // eslint-disable-next-line prefer-const
  let deck: Deck;
  const runner = new ActionRunner(
    () => host,
    { nav: (params, from) => deck.nav(params, from) },
    sink.logger('actions'),
  );
  const newHost = (): PluginHost =>
    new PluginHost({
      vars,
      mac,
      exec,
      sink,
      stateFile: paths.pluginState,
      invoke: (a, p, inv) => runner.invoke(a, p, inv),
    });
  host = newHost();

  const loadPlugins = async (c: Config): Promise<void> => {
    const mods: { module: PluginModule; source: string }[] = [];
    for (const entry of c.plugins) {
      if (entry === 'core') {
        for (const m of builtinPlugins) mods.push({ module: m, source: 'builtin' });
        continue;
      }
      if (entry === 'calendar') {
        const cacheDir = join(paths.dot, 'cache', 'helpers');
        mods.push({ module: createCalendarPlugin({ cacheDir }), source: 'builtin' });
        continue;
      }
      if (entry === 'claude') {
        mods.push({ module: createClaudePlugin({ home: paths.home }), source: 'builtin' });
        continue;
      }
      if (entry === 'spotify') {
        const cacheDir = join(paths.dot, 'cache', 'spotify');
        mods.push({ module: createSpotifyPlugin({ cacheDir }), source: 'builtin' });
        continue;
      }
      try {
        const file = await bundlePlugin(entry, paths.home, paths.pluginCache);
        mods.push({ module: await importPlugin(file), source: entry });
      } catch (e) {
        log.error('plugin load failed', { plugin: entry, error: describeError(e) });
      }
    }
    await host.load(mods, (c.settings ?? {}) as Readonly<Record<string, JsonObject>>);
  };
  await loadPlugins(config);

  const linkState = readLinkState(paths);
  const session = new DeviceSession(
    sink.logger('session'),
    {
      ready: (info, sameBoot) => {
        writeLinkState(paths, { ...readLinkState(paths), lastBootId: info.bootId });
        deck.onReady(info, sameBoot);
      },
      lost: () => deck.onLost(),
      event: (m) => deck.onEvent(m),
      text: (line) => devLog.info(line),
      deviceLog: (level, tag, text) => {
        const lv = level <= 1 ? 'error' : level === 2 ? 'warn' : level >= 4 ? 'debug' : 'info';
        sink.write({ at: new Date().toISOString(), level: lv, source: 'device', tag, msg: text });
      },
      badBaud: (baud) => {
        const s = readLinkState(paths);
        const bad = new Set(s.badBauds ?? []);
        bad.add(baud);
        writeLinkState(paths, { ...s, badBauds: [...bad] });
        log.warn('baud rung marked bad', { baud });
      },
      port: (open, path, error) => {
        if (open) log.info('serial port open', { path: path ?? '' });
        else log.warn('serial port unavailable', { path: path ?? '', error: error ?? '' });
      },
    },
    `streamyd/${VERSION}@${hostname().split('.')[0] ?? 'mac'}`.slice(0, 40),
    linkState.lastBootId,
  );

  deck = new Deck({
    session,
    host: () => host,
    vars,
    renderer,
    runner,
    log: sink.logger('deck'),
    frontmost: () => mac.frontmost(),
    assetsDir: join(paths.home, 'assets'),
  });
  deck.setConfig(config, { reuse: false });

  const frontSub = mac.onFrontmost(() => deck.onFrontmost());
  const sessSub = mac.onSession((e) => {
    if (e === 'lock' || e === 'unlock') vars.set('host:locked', e === 'lock');
    session.notify('sys.host', { e: e === 'lock' ? 4 : e === 'sleep' ? 3 : 1 });
  });

  // Hot reload: plugins reload only when their list or settings change; keys whose definition
  // did not change keep their tile instance (pomodoro keeps counting through an edit).
  const storeSub = store.onChange((loaded: LoadedConfig, source) => {
    if (loaded.errors.length > 0) {
      const e = loaded.errors[0];
      log.warn('config error; the last good config stays live', {
        path: e?.path ?? '',
        line: e?.line ?? 0,
        message: e?.message ?? '',
      });
      deck.toast(`Config error${e?.line ? ` line ${e.line}` : ''}: ${e?.message ?? ''}`, 'err');
      return;
    }
    const prev = config;
    config = loaded.config;
    log.info('config changed', { rev: loaded.rev, source });
    void (async () => {
      const pluginsChanged = JSON.stringify(prev.plugins) !== JSON.stringify(config.plugins);
      const settingsChanged = JSON.stringify(prev.settings) !== JSON.stringify(config.settings);
      if (pluginsChanged) {
        deck.setConfig(config, { reuse: false });
        await host.dispose();
        host = newHost();
        await loadPlugins(config);
        deck.setConfig(config, { reuse: false });
      } else {
        if (settingsChanged) {
          host.updateSettings((config.settings ?? {}) as Readonly<Record<string, JsonObject>>);
        }
        deck.setConfig(config, { reuse: true });
      }
      await deck.enqueue('config reload', () => deck.fullSync());
    })();
  });

  // ---- editor push channel (docs/editor-spec.md 2.4)
  let configSource: 'api' | 'file' = 'file';
  let mirrorSeq = 0;
  const configEvent = (): {
    rev: number;
    source: 'api' | 'file';
    errors: readonly ConfigIssue[];
  } => {
    const c = store.current();
    return { rev: c.rev, source: configSource, errors: c.errors };
  };
  const mirrorEvent = (): { profile: string | null; page: string | null; seq: number } => {
    const pr = deck.mirrorPage();
    return { profile: pr?.profile.id ?? null, page: pr?.def.id ?? null, seq: mirrorSeq };
  };
  let lastStatus = '';
  let statusTimer: ReturnType<typeof setInterval> | undefined;
  const hub = new EventHub(
    () => [
      ['status', status()],
      ['config', configEvent()],
      ['mirror', mirrorEvent()],
    ],
    (n) => {
      if (n > 0 && !statusTimer) {
        lastStatus = JSON.stringify(status());
        statusTimer = setInterval(() => {
          const now = status();
          const text = JSON.stringify(now);
          if (text === lastStatus) return;
          lastStatus = text;
          hub.publish('status', now);
        }, 500);
        statusTimer.unref();
      } else if (n === 0 && statusTimer) {
        clearInterval(statusTimer);
        statusTimer = undefined;
      }
    },
  );
  const mirrorThrottle = new Throttle(() => {
    mirrorSeq += 1;
    hub.publish('mirror', mirrorEvent());
  }, 250);
  deck.mirrorListeners.add(() => mirrorThrottle.poke());
  deck.pressListeners.add((e) => hub.publish('key', e));
  const offRun = runner.onRun((r) =>
    hub.publish('action', {
      profile: r.key.profile,
      page: r.key.page,
      key: r.key.id,
      ok: r.result.ok,
      ...(r.result.ok
        ? r.result.toast
          ? { message: r.result.toast }
          : {}
        : { message: r.result.error }),
      ms: r.ms,
    }),
  );
  const offLog = sink.onRecord((r) =>
    hub.publish('log', {
      at: Date.parse(r.at),
      level: r.level,
      source: r.source,
      tag: r.tag,
      msg: r.msg,
      ...(r.data ? { data: r.data } : {}),
    }),
  );
  const eventsSub = store.onChange((loaded, source) => {
    configSource = source;
    hub.publish('config', { rev: loaded.rev, source, errors: loaded.errors });
  });

  const apps = new AppList(() => mac.installedApps());
  const backgrounds = new Backgrounds(join(paths.home, 'assets'), renderer);
  const packs = new PackService({
    home: paths.home,
    store,
    host: () => host,
    apps: () => apps.get(),
  });

  const onRejection = (e: unknown): void => {
    const plugin = pluginScope.getStore();
    if (plugin) host.recordFailure(plugin, describeError(e));
    else log.error('unhandled rejection', { error: describeError(e) });
  };
  const onException = (e: Error): void => {
    const plugin = pluginScope.getStore();
    if (plugin) host.recordFailure(plugin, e.message);
    else log.error('uncaught exception', { error: e.message, stack: e.stack ?? '' });
  };
  process.on('unhandledRejection', onRejection);
  process.on('uncaughtException', onException);

  const linkOpts: OpenLinkOptions = {
    port: opts.device === 'auto' ? config.device.port : opts.device,
    maxBaud: opts.maxBaud ?? opts.baud ?? config.device.maxBaud,
    window: 1,
    ...(linkState.lastBaud !== undefined ? { lastBaud: linkState.lastBaud } : {}),
    badBauds: linkState.badBauds ?? [],
  };
  let fatal: string | undefined;
  const link: DeviceLink = opts.linkFactory
    ? opts.linkFactory(linkOpts, session.handlers())
    : new ChildLink(linkOpts, session.handlers(), (error) => {
        fatal = error;
        log.error('link process failed', { error });
      });
  session.attach(link);
  const beat = setInterval(() => link.beat(), 500);

  const status = (): JsonObject => {
    const info = session.info;
    const ls = link.stats();
    return {
      version: VERSION,
      rev: store.current().rev,
      configErrors: store.current().errors.map((e) => ({
        path: e.path,
        message: e.message,
        line: e.line ?? 0,
      })),
      device: {
        connected: session.ready,
        sim: false,
        fw: info?.fw ?? null,
        bootId: info ? info.bootId.toString(16) : null,
        baud: session.baud,
        mode:
          ['', 'restore', 'live', 'stale', 'gone', 'offline', 'hostSleep', 'hostLock', 'safe'][
            deck.deviceMode
          ] ?? null,
        brightness: deck.deviceBri,
        safe: info?.safe ?? false,
      },
      link: { ...ls, fatal: fatal ?? null },
      switching: { mode: config.switching.mode, paused: deck.editing !== null },
      assetBytesSent: session.assetBytesSent,
      assetsSent: session.assetsSent,
      assetsDropped: session.assetsDropped,
      page: deck.pageCost(),
      deck: deck.status(),
      plugins: host.status.map((s) => ({ ...s })),
    } as unknown as JsonObject;
  };

  const clampInt = (v: string | null, def: number, min: number, max: number): number => {
    const n = v === null || v === '' ? def : Math.floor(Number(v));
    return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : def;
  };
  const OPS = new Set(['set', 'remove', 'insert', 'move']);
  const isPath = (p: unknown): boolean =>
    Array.isArray(p) && p.every((k) => typeof k === 'string' || Number.isInteger(k));
  /** Shape check of `ops` from the wire; the document itself is validated by the store. */
  const parseOps = (v: unknown): ConfigOp[] | string => {
    if (!Array.isArray(v)) return 'ops must be an array';
    for (const o of v as Record<string, unknown>[]) {
      if (typeof o !== 'object' || o === null || typeof o['op'] !== 'string' || !OPS.has(o['op'])) {
        return 'each op needs op: set | remove | insert | move';
      }
      const paths = o['op'] === 'move' ? [o['from'], o['to']] : [o['path']];
      if (!paths.every(isPath)) return 'op paths are arrays of keys and indexes';
      if (o['op'] === 'insert' && !Number.isInteger(o['index'])) return 'insert needs an index';
      if ((o['op'] === 'set' || o['op'] === 'insert') && o['value'] === undefined) {
        return `${o['op']} needs a value`;
      }
    }
    return v as ConfigOp[];
  };
  /** 200 `{ rev }`, 409 `{ rev }` on a stale baseRev, 422 `{ errors }` when invalid. */
  const writeResult = async (
    write: () => Promise<{ rev: number } | { conflict: number }>,
  ): Promise<HandlerResult> => {
    try {
      const r = await write();
      if ('conflict' in r) return { status: 409, json: { rev: r.conflict } };
      return { status: 200, json: { rev: r.rev } };
    } catch (e) {
      if (e instanceof ConfigPatchError) return { status: 422, json: { errors: e.issues } };
      throw e;
    }
  };
  const png = (bytes: Uint8Array, headers?: Record<string, string>): HandlerResult => ({
    status: 200,
    body: bytes,
    contentType: 'image/png',
    ...(headers ? { headers } : {}),
  });
  const bad = (error: string, status = 400): HandlerResult => ({ status, json: { error } });

  const handler: Handler = async ({ method, path, query, body, origin }) => {
    const b = (body ?? {}) as Record<string, unknown>;
    if (method === 'GET' && path === '/api/v1/status') return { status: 200, json: status() };
    if (method === 'GET' && path === '/api/v1/config') {
      const c = store.current();
      return {
        status: 200,
        json: { rev: c.rev, config: c.config, yaml: c.yaml, errors: c.errors },
      };
    }
    if (method === 'GET' && path === '/api/v1/vars') return { status: 200, json: vars.snapshot() };
    if (method === 'GET' && path === '/api/v1/logs') {
      const src = query.get('source');
      const n = Number(query.get('limit') ?? '200');
      const recs = sink.recent((r) => !src || r.source === src);
      return { status: 200, json: recs.slice(-n) };
    }
    if (method === 'GET' && path === '/api/v1/actions') {
      return { status: 200, json: runner.history.slice(-50) };
    }
    if (method === 'POST' && path === '/api/v1/device/press') {
      const gesture = (typeof b['gesture'] === 'string' ? b['gesture'] : 'tap') as Gesture;
      if (!GESTURES.includes(gesture)) return { status: 400, json: { error: 'bad gesture' } };
      // The editor sends no `source`; a browser request (it carries an Origin) is the editor.
      const source =
        b['source'] === 'editor' || (b['source'] === undefined && origin) ? 'editor' : 'cli';
      try {
        const result = await deck.press(
          String(b['page'] ?? ''),
          String(b['key'] ?? ''),
          gesture,
          source,
          typeof b['profile'] === 'string' ? b['profile'] : undefined,
        );
        return { status: 200, json: { result } };
      } catch (e) {
        if (e instanceof DeckLookupError) return bad(e.message, 404);
        throw e;
      }
    }
    if (method === 'POST' && path === '/api/v1/device/command') {
      const op = String(b['op'] ?? '');
      if (op === 'verify') return { status: 200, json: await deck.verify() };
      if (op === 'resync') {
        await deck.enqueue('resync', () => deck.fullSync());
        return { status: 200, json: { ok: true } };
      }
      if (op === 'stats') return { status: 200, json: await session.request('sys.stats', {}) };
      if (op === 'fbCrc') {
        const r = b['r'];
        if (!Array.isArray(r) || r.length !== 4) return { status: 400, json: { error: 'r' } };
        const rect = r.map(Number) as unknown as readonly [number, number, number, number];
        return { status: 200, json: await session.request('sys.cmd', { op: 5, r: rect }) };
      }
      if (op === 'bench') return { status: 200, json: await session.request('sys.cmd', { op: 4 }) };
      if (op === 'brightness') {
        const level = Number(b['value'] ?? b['level']);
        if (!Number.isFinite(level) || level < 0 || level > 100) return bad('value is 0..100');
        if (!session.ready) return { status: 200, json: { ok: true, applied: false } };
        await session.request('sys.set', { bri: Math.round(level * 2.55) });
        return { status: 200, json: { ok: true, applied: true } };
      }
      if (op === 'homeGesture') {
        // what the device's swipe down from the top edge does (ev.swipe e 4)
        await deck.homeGesture();
        return { status: 200, json: { ok: true, page: deck.status()['page'] ?? null } };
      }
      if (op === 'swipeUp') {
        // what the device's swipe up from the bottom edge does (ev.swipe e 3)
        const ok = await deck.upGesture();
        return { status: 200, json: { ok, page: deck.status()['page'] ?? null } };
      }
      if (op === 'profile') {
        return { status: 200, json: { ok: deck.setProfile(String(b['profile'] ?? '')) } };
      }
      return { status: 400, json: { error: `unknown op ${op}` } };
    }

    // ---- editor API (docs/editor-spec.md 2.2)
    if (method === 'POST' && path === '/api/v1/config/patch') {
      const baseRev = b['baseRev'];
      if (typeof baseRev !== 'number' || !Number.isInteger(baseRev)) return bad('baseRev');
      const ops = parseOps(b['ops']);
      if (typeof ops === 'string') return bad(ops);
      return writeResult(() => store.patch(baseRev, ops));
    }
    if (method === 'PUT' && path === '/api/v1/config/yaml') {
      const baseRev = b['baseRev'];
      if (typeof baseRev !== 'number' || !Number.isInteger(baseRev)) return bad('baseRev');
      if (typeof b['yaml'] !== 'string') return bad('yaml');
      const yaml = b['yaml'];
      return writeResult(() => store.replaceYaml(baseRev, yaml));
    }
    if (method === 'GET' && path === '/api/v1/catalog') {
      return { status: 200, json: { ...buildCatalog(host, deck.theme), packs: packs.catalog() } };
    }

    // ---- packs (docs/packs-spec.md section 5)
    if (method === 'GET' && path === '/api/v1/packs') {
      return { status: 200, json: await packs.list() };
    }
    const packRoute = /^\/api\/v1\/packs\/([a-z0-9-]+)\/(preview\.png|icon\.png|install)$/.exec(
      path,
    );
    if (packRoute) {
      const [, id = '', what] = packRoute;
      const rec = packs.record(id);
      if (!rec) return bad(`no pack "${id}"`, 404);
      if (method === 'GET' && what === 'preview.png') {
        if (!rec.pack) return bad(rec.error ?? 'invalid pack', 422);
        const profile = { id: rec.pack.id, ...rec.pack.profile };
        return png(await deck.previewProfile(profile, placeholderFace));
      }
      if (method === 'GET' && what === 'icon.png') {
        if (!rec.iconFile) return bad(`pack "${id}" has no icon.png`, 404);
        return png(new Uint8Array(readFileSync(rec.iconFile)), { 'cache-control': 'max-age=60' });
      }
      if (method === 'POST' && what === 'install') {
        const baseRev = b['baseRev'];
        if (typeof baseRev !== 'number' || !Number.isInteger(baseRev)) return bad('baseRev');
        if (b['followApp'] !== undefined && typeof b['followApp'] !== 'boolean') {
          return bad('followApp is a boolean');
        }
        if (b['addShortcut'] !== undefined && typeof b['addShortcut'] !== 'boolean') {
          return bad('addShortcut is a boolean');
        }
        const at = b['shortcutAt'] as Record<string, unknown> | undefined;
        if (
          at !== undefined &&
          (typeof at !== 'object' ||
            at === null ||
            typeof at['profile'] !== 'string' ||
            typeof at['page'] !== 'string')
        ) {
          return bad('shortcutAt is { profile, page }');
        }
        try {
          return await packs.install(id, baseRev, {
            followApp: b['followApp'] !== false,
            ...(typeof b['addShortcut'] === 'boolean' ? { addShortcut: b['addShortcut'] } : {}),
            ...(at
              ? { shortcutAt: { profile: String(at['profile']), page: String(at['page']) } }
              : {}),
          });
        } catch (e) {
          if (e instanceof ConfigPatchError) return { status: 422, json: { errors: e.issues } };
          throw e;
        }
      }
      return undefined;
    }
    if (method === 'GET' && path === '/api/v1/apps') {
      const list = await apps.get();
      return {
        status: 200,
        json: list.map((a) => ({ bundleId: a.bundleId, name: a.name, path: a.path })),
      };
    }
    if (method === 'GET' && path === '/api/v1/icons') {
      const set = query.get('set') ?? 'lucide';
      if (set !== 'lucide' && set !== 'apps') return bad('set is lucide or apps');
      const limit = clampInt(query.get('limit'), 60, 1, 500);
      const offset = clampInt(query.get('offset'), 0, 0, 1_000_000);
      const list = set === 'apps' ? await apps.get() : [];
      return { status: 200, json: searchIcons(set, query.get('q') ?? '', limit, offset, list) };
    }
    if (method === 'GET' && path === '/api/v1/icons/render') {
      const ref = query.get('ref') ?? '';
      if (!/^(lucide|app|emoji):.+/.test(ref))
        return bad('ref is lucide:<name>, app:<id> or emoji:<c>');
      const px = clampInt(query.get('px'), 48, 8, 512);
      const toneId = query.get('tone') || 'neutral';
      const color = deck.theme.tones[toneId] ?? (/^#[0-9a-f]{3,8}$/i.test(toneId) ? toneId : '');
      if (!color) return bad(`unknown tone "${toneId}"`);
      try {
        return png(await iconPng(renderer, ref, px, color), { 'cache-control': 'max-age=3600' });
      } catch (e) {
        return bad(describeError(e), 404);
      }
    }
    if (method === 'GET' && path === '/api/v1/preview/page') {
      const profile = query.get('profile') || deck.activeProfile;
      const first = deck.pages.find((p) => p.profile.id === profile)?.def.id;
      const pr = deck.pageOf(profile, query.get('page') || first || '');
      if (!pr) return bad(`no page "${profile}/${query.get('page') ?? ''}"`, 404);
      return png(await deck.previewPng(pr));
    }
    if (method === 'POST' && path === '/api/v1/preview/key') {
      if (typeof b['profile'] !== 'string' || typeof b['page'] !== 'string')
        return bad('profile, page');
      try {
        return png(await deck.previewKey(b['profile'], b['page'], b['key']));
      } catch (e) {
        if (e instanceof KeyPreviewError) return { status: 422, json: { errors: e.issues } };
        if (e instanceof DeckLookupError) return bad(e.message, 404);
        throw e;
      }
    }
    if (method === 'GET' && path === '/api/v1/mirror.png') return png(await deck.mirrorPng());

    // ---- backgrounds (docs/glass-spec.md 3)
    if (method === 'GET' && path === '/api/v1/backgrounds') {
      return { status: 200, json: backgrounds.list() };
    }
    if (method === 'GET' && path === '/api/v1/backgrounds/thumb') {
      return backgrounds.thumb(query.get('ref') ?? '', clampInt(query.get('px'), 160, 16, 480));
    }
    if (method === 'POST' && path === '/api/v1/upload') {
      return backgrounds.upload(query.get('name') ?? 'background', body);
    }
    if (method === 'POST' && path === '/api/v1/editing') {
      if (body === null || body === undefined) {
        deck.setEditing(null);
        return { status: 200, json: { ok: true } };
      }
      if (typeof b['profile'] !== 'string' || typeof b['page'] !== 'string') {
        return bad('body is { profile, page } or null');
      }
      if (!deck.setEditing({ profile: b['profile'], page: b['page'] })) {
        return bad(`no page "${b['profile']}/${b['page']}"`, 404);
      }
      return { status: 200, json: { ok: true } };
    }
    if (opts.fakeMac && mac instanceof FakeMac) {
      if (method === 'POST' && path === '/api/v1/test/apps') {
        const list = Array.isArray(b['apps']) ? (b['apps'] as unknown[]) : [];
        mac.apps = list
          .filter((a): a is Record<string, unknown> => typeof a === 'object' && a !== null)
          .map((a) => ({
            bundleId: String(a['bundleId'] ?? ''),
            name: String(a['name'] ?? a['bundleId'] ?? ''),
            path: String(a['path'] ?? ''),
          }));
        apps.invalidate();
        return { status: 200, json: { ok: true } };
      }
      if (method === 'POST' && path === '/api/v1/test/frontmost') {
        mac.setFrontmost({
          bundleId: String(b['bundleId'] ?? ''),
          name: String(b['name'] ?? ''),
          path: '',
          ...(typeof b['url'] === 'string' ? { url: b['url'] } : {}),
        });
        return { status: 200, json: { ok: true } };
      }
      if (method === 'POST' && path === '/api/v1/test/exec-script') {
        fakeExec.rules = (Array.isArray(b['rules']) ? b['rules'] : []) as ExecRule[];
        return { status: 200, json: { ok: true } };
      }
      if (method === 'GET' && path === '/api/v1/test/calls') {
        return { status: 200, json: { mac: mac.calls, exec: fakeExec.calls } };
      }
    }
    return undefined;
  };
  const api = await startApi(opts.apiPort, token, handler, {
    events: hub,
    ...(opts.editorDir ? { editorDir: opts.editorDir } : {}),
  });
  writeFileSync(paths.apiFile, `${JSON.stringify({ url: api.url, pid: process.pid })}\n`);
  log.info('daemon up', {
    api: api.url,
    home: paths.home,
    port: linkOpts.port,
    maxBaud: linkOpts.maxBaud,
    profile: deck.activeProfile,
  });

  let stopped = false;
  return {
    apiUrl: api.url,
    token,
    deck,
    session,
    sink,
    store,
    async stop(): Promise<void> {
      if (stopped) return;
      stopped = true;
      clearInterval(beat);
      if (statusTimer) clearInterval(statusTimer);
      mirrorThrottle.dispose();
      offRun();
      offLog();
      eventsSub.dispose();
      session.notify('sys.host', { e: 5 });
      await new Promise((r) => setTimeout(r, 30));
      await link.close();
      session.dispose();
      frontSub.dispose();
      sessSub.dispose();
      storeSub.dispose();
      store.close();
      deck.dispose();
      await host.dispose();
      await api.close();
      process.off('unhandledRejection', onRejection);
      process.off('uncaughtException', onException);
      if ('stop' in mac && typeof (mac as { stop?: unknown }).stop === 'function') {
        (mac as unknown as { stop(): void }).stop();
      }
      try {
        unlinkSync(paths.apiFile);
      } catch {
        // already gone
      }
      log.info('daemon stopped', {});
    },
  };
}
