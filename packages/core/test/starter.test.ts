import { describe, expect, it } from '@jest/globals';
import { parseConfigText } from '@streamy/config';
import { HostDeviceTimer, expand } from '../src/deck.js';
import { developerStarter } from '../src/starter.js';

const app = (bundleId: string) => ({ bundleId, name: bundleId, path: `/Applications/${bundleId}` });

describe('developer starter config', () => {
  it('is a valid config with the developer keys', () => {
    const text = developerStarter({ installed: [], port: 'auto' });
    const parsed = parseConfigText(text);
    expect(parsed.errors).toEqual([]);
    const c = parsed.config;
    expect(c?.profiles.map((p) => p.id)).toEqual(['desk']);
    const keys = c?.profiles[0]?.pages.flatMap((p) => p.keys) ?? [];
    const kinds = new Set(keys.map((k) => k.tile ?? k.do));
    for (const k of [
      'core.app',
      'core.clock',
      'core.pomodoro',
      'core.stats',
      'core.shell',
      'core.media',
      'core.nav',
      'core.url',
      'core.hotkey',
      'core.volume',
      'core.multi',
      'core.brightness',
    ]) {
      expect(kinds.has(k)).toBe(true);
    }
    expect(c?.settings?.['core']?.['shell']).toBe(true);
  });

  it('uses installed apps and adds a VS Code profile when VS Code is present', () => {
    const text = developerStarter({
      installed: [app('com.microsoft.VSCode'), app('com.mitchellh.ghostty')],
      port: '/dev/cu.usbserial-110',
    });
    const c = parseConfigText(text).config;
    expect(c?.device.port).toBe('/dev/cu.usbserial-110');
    expect(c?.profiles.map((p) => p.id)).toEqual(['desk', 'code']);
    expect(c?.profiles[1]?.when).toEqual([{ app: 'com.microsoft.VSCode' }]);
    const home = c?.profiles[0]?.pages[0]?.keys ?? [];
    expect(home.find((k) => k.id === 'terminal')?.with).toEqual({ app: 'com.mitchellh.ghostty' });
  });
});

describe('templates and device timers', () => {
  it('expands ${...} in with-strings and leaves others alone', () => {
    const scope = (r: string): string | number | undefined =>
      r === 'sys:cpu' ? 42 : r === '$vars.name' ? 'deck' : undefined;
    expect(expand({ a: 'CPU ${sys:cpu}%', b: ['${$vars.name}', 3], c: 'plain' }, scope)).toEqual({
      a: 'CPU 42%',
      b: ['deck', 3],
      c: 'plain',
    });
  });

  it('tracks a countdown across pause and resume and fires done once', () => {
    let now = 1000;
    const pushed: number[] = [];
    const t = new HostDeviceTimer(
      3,
      (x) => pushed.push(x.wire().remMs),
      () => now,
    );
    let done = 0;
    t.onDone(() => (done += 1));
    t.start(60_000);
    now += 10_000;
    expect(t.state.remainingMs).toBe(50_000);
    t.pause();
    now += 5_000;
    expect(t.state).toEqual({ running: false, remainingMs: 50_000, durationMs: 60_000 });
    t.resume();
    expect(t.wire()).toEqual({ x: 3, durMs: 60_000, remMs: 50_000, run: true, dir: 0 });
    t.fireDone();
    t.fireDone();
    expect(done).toBe(1);
    expect(pushed).toEqual([60_000, 50_000, 50_000]);
    t.dispose();
  });
});
