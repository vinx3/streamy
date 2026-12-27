import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AppInfo, Disposable, Logger, MacApi } from '@streamy/types';
import { browserUrlScript, parseBrowserUrl } from './browser-url.js';
import { execCommand, spawnRunner, type ExecResult, type Runner } from './exec.js';
import { chordScript, typeScript } from './keys.js';
import {
  classifyKeyProbe,
  parseAppInfo,
  parseAsn,
  parseDockApps,
  parseMdfindApps,
  parseScreenLocked,
  parseVolumeSettings,
  type PermState,
} from './parse.js';

export type { PermState };

/** `MacBridge` of spec 4.2: `MacApi` plus session, icons, Dock and TCC status. */
export interface MacBridge extends MacApi {
  readonly kind: 'shell' | 'helper';
  onSession(cb: (e: 'lock' | 'unlock' | 'sleep' | 'wake') => void): Disposable;
  appIcon(bundleId: string, px: number): Promise<Uint8Array>;
  dockApps(): Promise<readonly AppInfo[]>;
  permissions(): Promise<{ accessibility: PermState; automation: PermState; grantee: string }>;
}

export interface ShellBridgeOptions {
  readonly log: Logger;
  readonly run?: Runner;
  /** Frontmost poll period; spec 4.7 says 400 ms. */
  readonly frontmostPollMs?: number;
  /** Lock poll period; spec 4.7 says 2 s. */
  readonly sessionPollMs?: number;
  /** Browser tab URL poll period while a supported browser is frontmost. */
  readonly urlPollMs?: number;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly execPath?: string;
}

const OSASCRIPT = '/usr/bin/osascript';
const JXA_ICON = `ObjC.import('AppKit');
function run(argv) {
  const img = $.NSWorkspace.sharedWorkspace.iconForFile(argv[0]);
  img.setSize({ width: 256, height: 256 });
  const rep = $.NSBitmapImageRep.alloc.initWithData(img.TIFFRepresentation);
  const png = rep.representationUsingTypeProperties($.NSBitmapImageFileTypePNG, $());
  png.writeToFileAtomically(argv[1], true);
  return 'ok';
}`;

const MEDIA_VERB: Readonly<Record<'playPause' | 'next' | 'prev', string>> = {
  playPause: 'playpause',
  next: 'next track',
  prev: 'previous track',
};

/** Script that drives whichever of Spotify / Music is running, without launching either. */
export function mediaScript(cmd: 'playPause' | 'next' | 'prev'): string {
  const verb = MEDIA_VERB[cmd];
  return [
    'if application "Spotify" is running then',
    `  tell application "Spotify" to ${verb}`,
    '  return "ok"',
    'else if application "Music" is running then',
    `  tell application "Music" to ${verb}`,
    '  return "ok"',
    'end if',
    'return "none"',
  ].join('\n');
}

const clamp = (n: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, n));

export class ShellBridge implements MacBridge {
  readonly kind = 'shell';
  private readonly run: Runner;
  private readonly log: Logger;
  private readonly frontPollMs: number;
  private readonly sessionPollMs: number;
  private readonly urlPollMs: number;
  private readonly env: Readonly<Record<string, string | undefined>>;
  private readonly execPath: string;
  private front: AppInfo | undefined;
  private frontListeners = new Set<(app: AppInfo) => void>();
  private frontTimer: ReturnType<typeof setInterval> | undefined;
  private frontBusy = false;
  private warnedUnparsable = false;
  private urlBusy = false;
  private urlCheckedAt = 0;
  private readonly warnedUrl = new Set<string>();
  private sessionListeners = new Set<(e: 'lock' | 'unlock' | 'sleep' | 'wake') => void>();
  private sessionTimer: ReturnType<typeof setInterval> | undefined;
  private sessionBusy = false;
  private locked: boolean | undefined;
  private appCache: readonly AppInfo[] | undefined;

  constructor(opts: ShellBridgeOptions) {
    this.log = opts.log;
    this.run = opts.run ?? spawnRunner;
    this.frontPollMs = opts.frontmostPollMs ?? 400;
    this.sessionPollMs = opts.sessionPollMs ?? 2000;
    this.urlPollMs = opts.urlPollMs ?? 1000;
    this.env = opts.env ?? process.env;
    this.execPath = opts.execPath ?? process.execPath;
  }

  private async osa(script: string): Promise<ExecResult> {
    return this.run(OSASCRIPT, ['-'], { input: script, timeoutMs: 10_000 });
  }

  private async osaOk(script: string, what: string): Promise<string> {
    const r = await this.osa(script);
    if (r.code !== 0 || r.timedOut) {
      throw new Error(`${what} failed: ${r.timedOut ? 'timed out' : r.stderr.trim()}`);
    }
    return r.stdout.trim();
  }

  async launch(bundleId: string, opts?: { activate?: boolean }): Promise<void> {
    const args = opts?.activate === false ? ['-g', '-b', bundleId] : ['-b', bundleId];
    const r = await this.run('/usr/bin/open', args, { timeoutMs: 10_000 });
    if (r.code !== 0) throw new Error(`open -b ${bundleId}: ${r.stderr.trim() || r.code}`);
  }

  async openUrl(url: string, opts?: { app?: string }): Promise<void> {
    if (!/^[a-z][a-z0-9+.-]*:/i.test(url)) throw new Error(`Not a URL: ${url}`);
    const args = opts?.app ? ['-b', opts.app, url] : [url];
    const r = await this.run('/usr/bin/open', args, { timeoutMs: 10_000 });
    if (r.code !== 0) throw new Error(`open ${url}: ${r.stderr.trim() || r.code}`);
  }

  async sendKeys(chord: string): Promise<void> {
    await this.osaOk(chordScript(chord), `key chord ${chord}`);
  }

  async typeText(text: string): Promise<void> {
    const script = typeScript(text);
    if (script === '') return;
    await this.osaOk(script, 'type text');
  }

  async media(cmd: 'playPause' | 'next' | 'prev'): Promise<void> {
    const out = await this.osaOk(mediaScript(cmd), `media ${cmd}`);
    if (out === 'none') throw new Error('No media app (Spotify or Music) is running');
  }

  async volume(): Promise<{ level: number; muted: boolean }> {
    return parseVolumeSettings(await this.osaOk('get volume settings', 'get volume'));
  }

  async setVolume(v: {
    level?: number;
    delta?: number;
    muted?: boolean | 'toggle';
  }): Promise<void> {
    const stmts: string[] = [];
    let level = v.level;
    let current: { level: number; muted: boolean } | undefined;
    if (level === undefined && v.delta !== undefined) {
      current = await this.volume();
      level = current.level + v.delta;
    }
    if (level !== undefined) {
      stmts.push(`set volume output volume ${Math.round(clamp(level, 0, 100))}`);
    }
    if (v.muted === 'toggle') {
      current ??= await this.volume();
      stmts.push(`set volume output muted ${current.muted ? 'false' : 'true'}`);
    } else if (typeof v.muted === 'boolean') {
      stmts.push(`set volume output muted ${v.muted ? 'true' : 'false'}`);
    }
    if (stmts.length === 0) return;
    await this.osaOk(stmts.join('\n'), 'set volume');
  }

  frontmost(): AppInfo | undefined {
    return this.front;
  }

  /** One poll step; exported for tests and for an initial synchronous-ish read. */
  async pollFrontmost(): Promise<AppInfo | undefined> {
    const front = await this.run('/usr/bin/lsappinfo', ['front'], { timeoutMs: 2000 });
    const asn = front.code === 0 ? parseAsn(front.stdout) : undefined;
    if (asn === undefined) return this.front;
    const info = await this.run(
      '/usr/bin/lsappinfo',
      ['info', '-only', 'bundleid', '-only', 'name', '-only', 'bundlepath', asn],
      { timeoutMs: 2000 },
    );
    const app = info.code === 0 ? parseAppInfo(info.stdout) : undefined;
    if (app === undefined) {
      if (info.code === 0 && info.stdout.trim() !== '' && !this.warnedUnparsable) {
        this.warnedUnparsable = true;
        this.log.warn('unrecognised lsappinfo output; frontmost app not updated', {
          output: info.stdout.slice(0, 200),
        });
      }
      return this.front;
    }
    const sameApp = this.front?.bundleId === app.bundleId;
    if (!sameApp) this.urlCheckedAt = 0;
    const url = sameApp ? this.front?.url : undefined;
    this.setFront(url === undefined ? app : { ...app, url });
    if (browserUrlScript(app.bundleId) !== undefined) this.maybeRefreshUrl(app.bundleId);
    return this.front;
  }

  /** Store `app` as frontmost and notify listeners when its bundle id or URL changed. */
  private setFront(app: AppInfo): void {
    if (this.front?.bundleId === app.bundleId && this.front.url === app.url) return;
    this.front = app;
    for (const cb of [...this.frontListeners]) {
      try {
        cb(app);
      } catch (e) {
        this.log.warn('frontmost listener threw', { error: String(e) });
      }
    }
  }

  /** Fire-and-forget URL read, at most one in flight and one per `urlPollMs`. */
  private maybeRefreshUrl(bundleId: string): void {
    const now = Date.now();
    if (this.urlBusy || now - this.urlCheckedAt < this.urlPollMs) return;
    this.urlBusy = true;
    this.urlCheckedAt = now;
    this.readBrowserUrl(bundleId)
      .then((url) => {
        const cur = this.front;
        if (cur?.bundleId !== bundleId) return;
        const base: AppInfo = { bundleId: cur.bundleId, name: cur.name, path: cur.path };
        this.setFront(url === undefined ? base : { ...base, url });
      })
      .catch((e: unknown) => this.log.warn('browser url poll failed', { error: String(e) }))
      .finally(() => {
        this.urlBusy = false;
      });
  }

  /** The active tab URL, or undefined on any failure (logged once per browser). */
  async readBrowserUrl(bundleId: string): Promise<string | undefined> {
    const script = browserUrlScript(bundleId);
    if (script === undefined) return undefined;
    const r = await this.run(OSASCRIPT, ['-'], { input: script, timeoutMs: 1500 });
    if (r.code !== 0 || r.timedOut) {
      if (!this.warnedUrl.has(bundleId)) {
        this.warnedUrl.add(bundleId);
        this.log.warn('cannot read browser tab url; url rules will not match', {
          bundleId,
          reason: r.timedOut ? 'timed out' : r.stderr.trim().slice(0, 200),
        });
      }
      return undefined;
    }
    return parseBrowserUrl(r.stdout);
  }

  onFrontmost(cb: (app: AppInfo) => void): Disposable {
    this.frontListeners.add(cb);
    if (this.frontTimer === undefined) {
      const tick = (): void => {
        if (this.frontBusy) return;
        this.frontBusy = true;
        this.pollFrontmost()
          .catch((e: unknown) => this.log.warn('frontmost poll failed', { error: String(e) }))
          .finally(() => {
            this.frontBusy = false;
          });
      };
      this.frontTimer = setInterval(tick, this.frontPollMs);
      this.frontTimer.unref();
      tick();
    } else if (this.front) {
      const app = this.front;
      queueMicrotask(() => {
        if (this.frontListeners.has(cb)) cb(app);
      });
    }
    return {
      dispose: () => {
        this.frontListeners.delete(cb);
        if (this.frontListeners.size === 0 && this.frontTimer !== undefined) {
          clearInterval(this.frontTimer);
          this.frontTimer = undefined;
        }
      },
    };
  }

  async installedApps(): Promise<readonly AppInfo[]> {
    if (this.appCache) return this.appCache;
    const r = await this.run(
      '/usr/bin/mdfind',
      [
        '-attr',
        'kMDItemCFBundleIdentifier',
        "kMDItemContentType == 'com.apple.application-bundle'",
      ],
      { timeoutMs: 20_000 },
    );
    if (r.code !== 0) throw new Error(`mdfind failed: ${r.stderr.trim()}`);
    this.appCache = parseMdfindApps(r.stdout);
    return this.appCache;
  }

  async dockApps(): Promise<readonly AppInfo[]> {
    const r = await this.run('/usr/bin/defaults', ['read', 'com.apple.dock', 'persistent-apps'], {
      timeoutMs: 5000,
    });
    if (r.code !== 0) return [];
    return parseDockApps(r.stdout);
  }

  private async appPath(bundleId: string): Promise<string | undefined> {
    const known =
      this.front?.bundleId === bundleId
        ? this.front
        : (await this.installedApps().catch(() => [])).find((a) => a.bundleId === bundleId);
    if (known?.path) return known.path;
    const r = await this.run(
      '/usr/bin/mdfind',
      [`kMDItemCFBundleIdentifier == '${bundleId.replace(/[^\w.-]/g, '')}'`],
      { timeoutMs: 5000 },
    );
    return r.stdout.split('\n').find((l) => l.endsWith('.app'));
  }

  /** PNG bytes of the app icon at `px` x `px`. JXA renders 256 px, `sips` resamples. */
  async appIcon(bundleId: string, px: number): Promise<Uint8Array> {
    const path = await this.appPath(bundleId);
    if (path === undefined) throw new Error(`App not found: ${bundleId}`);
    const dir = await mkdtemp(join(tmpdir(), 'streamy-icon-'));
    try {
      const raw = join(dir, 'raw.png');
      const out = join(dir, 'out.png');
      const jxa = join(dir, 'icon.js');
      await writeFile(jxa, JXA_ICON);
      const r = await this.run(OSASCRIPT, ['-l', 'JavaScript', jxa, path, raw], {
        timeoutMs: 10_000,
      });
      let src = raw;
      if (r.code !== 0) {
        this.log.debug('JXA icon failed, trying sips on the icns', { err: r.stderr.trim() });
        const icns = await this.run(
          '/usr/bin/defaults',
          ['read', `${path}/Contents/Info`, 'CFBundleIconFile'],
          { timeoutMs: 3000 },
        );
        const name = icns.stdout.trim().replace(/\.icns$/, '');
        src = `${path}/Contents/Resources/${name}.icns`;
      }
      const s = await this.run(
        '/usr/bin/sips',
        ['-s', 'format', 'png', '-z', String(px), String(px), src, '--out', out],
        { timeoutMs: 10_000 },
      );
      if (s.code !== 0) throw new Error(`sips failed for ${bundleId}: ${s.stderr.trim()}`);
      return new Uint8Array(await readFile(out));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  /** Lock / unlock by polling `ioreg`. Sleep and wake need the helper and are not emitted. */
  onSession(cb: (e: 'lock' | 'unlock' | 'sleep' | 'wake') => void): Disposable {
    this.sessionListeners.add(cb);
    if (this.sessionTimer === undefined) {
      this.sessionTimer = setInterval(() => {
        if (this.sessionBusy) return;
        this.sessionBusy = true;
        this.pollSession()
          .catch((e: unknown) => this.log.warn('session poll failed', { error: String(e) }))
          .finally(() => {
            this.sessionBusy = false;
          });
      }, this.sessionPollMs);
      this.sessionTimer.unref();
    }
    return {
      dispose: () => {
        this.sessionListeners.delete(cb);
        if (this.sessionListeners.size === 0 && this.sessionTimer !== undefined) {
          clearInterval(this.sessionTimer);
          this.sessionTimer = undefined;
        }
      },
    };
  }

  async pollSession(): Promise<boolean | undefined> {
    const r = await this.run('/usr/sbin/ioreg', ['-n', 'Root', '-d1'], { timeoutMs: 3000 });
    if (r.code !== 0) return this.locked;
    const now = parseScreenLocked(r.stdout);
    if (this.locked !== undefined && now !== this.locked) {
      for (const cb of [...this.sessionListeners]) cb(now ? 'lock' : 'unlock');
    }
    this.locked = now;
    return now;
  }

  /** The app whose TCC grant matters: the terminal that started the daemon, else `node`. */
  grantee(): string {
    const term = this.env['TERM_PROGRAM'];
    return term === undefined || term === '' ? this.execPath : term;
  }

  async permissions(): Promise<{
    accessibility: PermState;
    automation: PermState;
    grantee: string;
  }> {
    // `key code 60` is a bare modifier (right shift): harmless, but needs both grants.
    const r = await this.osa('tell application "System Events" to key code 60');
    return { ...classifyKeyProbe(r.code, r.stderr), grantee: this.grantee() };
  }
}

export function createMacBridge(opts: {
  helperPath?: string;
  log: Logger;
  run?: Runner;
}): Promise<MacBridge> {
  if (opts.helperPath) opts.log.warn('helper bridge is not part of this build; using ShellBridge');
  return Promise.resolve(
    new ShellBridge({ log: opts.log, ...(opts.run ? { run: opts.run } : {}) }),
  );
}

export { execCommand };
