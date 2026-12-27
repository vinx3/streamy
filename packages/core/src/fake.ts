// FakeMac / FakeExec for `--fake-mac`: nothing touches the OS; calls are recorded (spec 5.3).
import type { ExecOptions, ExecResult } from '@streamy/sdk';
import type { AppInfo, Disposable } from '@streamy/types';
import type { MacBridge } from '@streamy/macos';

export interface RecordedCall {
  readonly method: string;
  readonly args: readonly unknown[];
}

export class FakeMac implements MacBridge {
  readonly kind = 'shell';
  readonly calls: RecordedCall[] = [];
  private front: AppInfo | undefined = {
    bundleId: 'com.apple.Terminal',
    name: 'Terminal',
    path: '/System/Applications/Utilities/Terminal.app',
  };
  private vol = { level: 30, muted: false };
  private readonly listeners = new Set<(a: AppInfo) => void>();
  /** What `installedApps` reports; `STREAMY_FAKE_APPS` or the test route sets it. */
  apps: readonly AppInfo[];

  constructor(apps: readonly AppInfo[] = fakeAppsFromEnv()) {
    this.apps = apps;
  }

  private rec(method: string, ...args: unknown[]): Promise<void> {
    this.calls.push({ method, args });
    return Promise.resolve();
  }
  launch(bundleId: string, opts?: { activate?: boolean }): Promise<void> {
    return this.rec('launch', bundleId, opts);
  }
  openUrl(url: string, opts?: { app?: string }): Promise<void> {
    return this.rec('openUrl', url, opts);
  }
  sendKeys(chord: string): Promise<void> {
    return this.rec('sendKeys', chord);
  }
  typeText(text: string): Promise<void> {
    return this.rec('typeText', text);
  }
  media(cmd: 'playPause' | 'next' | 'prev'): Promise<void> {
    return this.rec('media', cmd);
  }
  volume(): Promise<{ level: number; muted: boolean }> {
    return Promise.resolve({ ...this.vol });
  }
  async setVolume(v: {
    level?: number;
    delta?: number;
    muted?: boolean | 'toggle';
  }): Promise<void> {
    await this.rec('setVolume', v);
    if (v.level !== undefined) this.vol.level = v.level;
    if (v.delta !== undefined)
      this.vol.level = Math.max(0, Math.min(100, this.vol.level + v.delta));
    if (v.muted === 'toggle') this.vol.muted = !this.vol.muted;
    else if (v.muted !== undefined) this.vol.muted = v.muted;
  }
  frontmost(): AppInfo | undefined {
    return this.front;
  }
  onFrontmost(cb: (app: AppInfo) => void): Disposable {
    this.listeners.add(cb);
    return { dispose: () => void this.listeners.delete(cb) };
  }
  setFrontmost(app: AppInfo): void {
    this.front = app;
    for (const l of [...this.listeners]) l(app);
  }
  installedApps(): Promise<readonly AppInfo[]> {
    return Promise.resolve(this.apps);
  }
  onSession(): Disposable {
    return { dispose: () => undefined };
  }
  appIcon(): Promise<Uint8Array> {
    return Promise.reject(new Error('FakeMac has no app icons'));
  }
  dockApps(): Promise<readonly AppInfo[]> {
    return Promise.resolve([]);
  }
  permissions(): Promise<{
    accessibility: 'unknown';
    automation: 'unknown';
    grantee: string;
  }> {
    return Promise.resolve({ accessibility: 'unknown', automation: 'unknown', grantee: 'fake' });
  }
}

export interface ExecRule {
  readonly match: string;
  readonly code?: number;
  readonly stdout?: string;
  readonly stderr?: string;
  readonly delayMs?: number;
}

export class FakeExec {
  readonly calls: { cmd: string; cwd: string | undefined }[] = [];
  rules: ExecRule[] = [];

  run = async (cmd: string | readonly string[], opts?: ExecOptions): Promise<ExecResult> => {
    const text = typeof cmd === 'string' ? cmd : cmd.join(' ');
    this.calls.push({ cmd: text, cwd: opts?.cwd });
    const rule = this.rules.find((r) => text.startsWith(r.match));
    if (rule?.delayMs) await new Promise((r) => setTimeout(r, rule.delayMs));
    return {
      code: rule?.code ?? 0,
      stdout: rule?.stdout ?? '',
      stderr: rule?.stderr ?? '',
      timedOut: false,
    };
  };
}

/** `STREAMY_FAKE_APPS=com.tinyspeck.slackmacgap=Slack,com.apple.Safari`: apps FakeMac reports. */
export function fakeAppsFromEnv(
  env: string | undefined = process.env['STREAMY_FAKE_APPS'],
): AppInfo[] {
  if (!env) return [];
  return env
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0)
    .map((s) => {
      const [bundleId = s, name] = s.split('=');
      return {
        bundleId,
        name: name ?? bundleId.split('.').pop() ?? bundleId,
        path: `/Applications/${name ?? bundleId}.app`,
      };
    });
}
