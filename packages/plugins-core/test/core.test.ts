import { beforeEach, describe, expect, it } from '@jest/globals';
import type { TileElement } from '@streamy/sdk';
import {
  StatsSampler,
  builtinPlugins,
  cpuPercent,
  formatRate,
  lowerLocalAction,
  parseNetstat,
  parsePmsetBatt,
  parseVmStat,
} from '../src/index.js';
import { TestHost, app } from './harness.js';

const types = (el: TileElement): string[] => el.children.map((c) => c.type);
const find = (el: TileElement, type: string): TileElement | undefined =>
  el.children.find((c) => c.type === type);

let h: TestHost;
beforeEach(async () => {
  h = new TestHost();
  for (const p of builtinPlugins) await h.load(p);
});

describe('registration', () => {
  it('publishes every built-in action and tile', () => {
    expect(h.actionIds().filter((x) => x.startsWith('core.'))).toEqual(
      [
        'brightness',
        'hotkey',
        'launch',
        'media',
        'multi',
        'nav',
        'shell',
        'type',
        'url',
        'volume',
      ].map((x) => `core.${x}`),
    );
    expect(h.actionIds().filter((x) => x.startsWith('caffeinate.'))).toEqual([
      'caffeinate.start',
      'caffeinate.stop',
    ]);
    expect(h.tileIds().filter((x) => x.startsWith('caffeinate.'))).toEqual(['caffeinate.status']);
    expect(h.tileIds().filter((x) => x.startsWith('core.'))).toEqual(
      ['app', 'brightness', 'clock', 'media', 'pomodoro', 'stats', 'volume'].map(
        (x) => `core.${x}`,
      ),
    );
    for (const v of [
      'sys:app.id',
      'sys:cpu',
      'sys:mem',
      'sys:battery',
      'media:volume',
      'media:muted',
      'host:locked',
      'caffeinate:active',
      'caffeinate:until',
      'caffeinate:minutes',
    ]) {
      expect(h.varDefs.has(v)).toBe(true);
    }
  });
});

describe('actions go through the bridge', () => {
  it('launch, url (adds https), hotkey sequence, type', async () => {
    expect(await h.invoke('core.launch', { app: 'com.apple.Safari' })).toEqual({ ok: true });
    await h.invoke('core.url', { url: 'example.com/x' });
    await h.invoke('core.url', { url: 'http://localhost:3000', app: 'com.apple.Safari' });
    await h.invoke('core.hotkey', { keys: ['cmd+k', 'cmd+shift+p'] });
    await h.invoke('core.type', { text: 'hello' });
    expect(h.mac.calls).toEqual([
      'launch com.apple.Safari',
      'openUrl https://example.com/x',
      'openUrl http://localhost:3000 com.apple.Safari',
      'keys cmd+k',
      'keys cmd+shift+p',
      'type hello',
    ]);
  });

  it('a TCC denial becomes the device toast message', async () => {
    h.mac.failWith = 'key chord cmd+k failed: not allowed to send keystrokes (1002)';
    expect(await h.invoke('core.hotkey', { keys: 'cmd+k' })).toEqual({
      ok: false,
      error: 'Allow keys in System Settings',
    });
  });

  it('bad params are rejected by the schema', async () => {
    const r = await h.invoke('core.media', { control: 'rewind' });
    expect(r.ok).toBe(false);
    expect((await h.invoke('core.brightness', {})).ok).toBe(false);
  });

  it('media and volume', async () => {
    await h.invoke('core.media', { control: 'next' });
    await h.invoke('core.volume', { delta: -10 });
    await h.invoke('core.volume', { toggleMute: true });
    await h.invoke('core.volume', { level: 50 });
    expect(h.mac.calls).toEqual([
      'media next',
      'setVolume {"delta":-10}',
      'setVolume {"muted":"toggle"}',
      'setVolume {"level":50}',
    ]);
    expect(h.mac.vol).toEqual({ level: 50, muted: true });
  });

  it('nav and brightness only run on the device', async () => {
    expect((await h.invoke('core.nav', { back: true })).ok).toBe(false);
    expect((await h.invoke('core.nav', { page: 'a', home: true })).ok).toBe(false);
  });
});

describe('core.shell', () => {
  it('is off by default and never reaches exec', async () => {
    const r = await h.invoke('core.shell', { run: 'echo hi' });
    expect(r).toMatchObject({ ok: false });
    expect(h.exec.calls).toHaveLength(0);
  });

  it('runs through zsh when enabled; exit code drives ok; last line is the toast', async () => {
    const h2 = new TestHost();
    h2.settings = { shell: true };
    await h2.load(builtinPlugins[0] as never);
    h2.exec.replies.push(() => ({
      code: 0,
      stdout: 'a\nlast line\n',
      stderr: '',
      timedOut: false,
    }));
    const r = await h2.invoke('core.shell', {
      run: 'pnpm test',
      cwd: '~/p',
      timeoutSec: 5,
      showOutput: true,
    });
    expect(r).toEqual({ ok: true, toast: 'last line' });
    expect(h2.exec.calls[0]).toMatchObject({
      cmd: 'pnpm test',
      opts: { cwd: '~/p', timeoutMs: 5000 },
    });
    h2.exec.replies.unshift(() => ({ code: 2, stdout: '', stderr: 'boom\n', timedOut: false }));
    expect(await h2.invoke('core.shell', { run: 'false' })).toEqual({ ok: false, error: 'boom' });
    h2.exec.replies.unshift(() => ({ code: 1, stdout: '', stderr: '', timedOut: true }));
    expect(await h2.invoke('core.shell', { run: 'sleep 9' })).toEqual({
      ok: false,
      error: 'Timed out',
    });
  });
});

describe('core.multi', () => {
  it('runs steps in order including delay, nav and nested if', async () => {
    h.vars.set('media:muted', true);
    const r = await h.invoke('core.multi', {
      steps: [
        { do: 'core.launch', with: { app: 'com.tinyspeck.slackmacgap' } },
        { delay: 1 },
        { do: 'core.hotkey', with: { keys: 'cmd+k' } },
        {
          if: 'media:muted',
          then: [{ do: 'core.volume', with: { level: 20 } }],
          else: [{ do: 'core.type', with: { text: 'no' } }],
        },
      ],
    });
    expect(r).toEqual({ ok: true });
    expect(h.mac.calls).toEqual([
      'launch com.tinyspeck.slackmacgap',
      'keys cmd+k',
      'setVolume {"level":20}',
    ]);
  });

  it('stops at the first error unless onError is continue', async () => {
    h.mac.failWith = 'nope';
    const stop = await h.invoke('core.multi', {
      steps: [
        { do: 'core.launch', with: { app: 'a.b' } },
        { do: 'core.launch', with: { app: 'c.d' } },
      ],
    });
    expect(stop).toEqual({ ok: false, error: 'nope' });
    expect(h.mac.calls).toEqual(['launch a.b']);
    h.mac.calls = [];
    const cont = await h.invoke('core.multi', {
      steps: [
        { do: 'core.launch', with: { app: 'a.b' }, onError: 'continue' },
        { do: 'core.launch', with: { app: 'c.d' }, onError: 'continue' },
      ],
    });
    expect(cont.ok).toBe(true);
    expect(h.mac.calls).toEqual(['launch a.b', 'launch c.d']);
  });

  it('confirm declined skips the rest quietly; unknown actions fail', async () => {
    h.confirmAnswer = false;
    const r = await h.invoke('core.multi', {
      steps: [{ do: 'core.launch', with: { app: 'a.b' }, confirm: 'Sure?' }],
    });
    expect(r).toEqual({ ok: true });
    expect(h.mac.calls).toEqual([]);
    expect(h.confirms).toEqual(['Sure?']);
    h.confirmAnswer = true;
    const bad = await h.invoke('core.multi', { steps: [{ do: 'x.y' }] });
    expect(bad).toEqual({ ok: false, error: 'Unknown action x.y' });
    const badIf = await h.invoke('core.multi', { steps: [{ if: 'a ==', then: [] }] });
    expect(badIf.ok).toBe(false);
  });
});

describe('tiles', () => {
  it('app tile is active while frontmost and launches on tap', async () => {
    h.mac.apps = [app('com.apple.Safari', 'Safari')];
    h.mac.front = app('com.apple.finder', 'Finder');
    const t = h.mountTile('core.app', { app: 'com.apple.Safari' });
    await Promise.resolve();
    await Promise.resolve();
    expect(find(t.view(), 'Label')?.props['text']).toBe('Safari');
    expect(t.view().props['active']).toBe(false);
    h.mac.setFront(app('com.apple.Safari', 'Safari'));
    expect(t.view().props).toMatchObject({ active: true });
    expect(find(t.view(), 'Icon')?.props['src']).toBe('app:com.apple.Safari');
    await t.press('tap');
    expect(h.mac.calls).toEqual(['launch com.apple.Safari']);
  });

  it('app tile shows a missing-app face when the app is not installed', async () => {
    h.mac.apps = [app('com.apple.Safari', 'Safari')];
    const t = h.mountTile('core.app', { app: 'com.nope.App' });
    await Promise.resolve();
    await Promise.resolve();
    expect(find(t.view(), 'Label')?.props['text']).toBe('Missing app');
    expect(t.view().props['disabled']).toBe(true);
  });

  it('clock lowers to a Clock element with its format and size', () => {
    const t = h.mountTile('core.clock', { format: '%H:%M', size: 'xxl' });
    expect(find(t.view(), 'Clock')?.props).toEqual({ format: '%H:%M', size: 'xxl' });
    expect(t.def.offline).toBe('keep');
  });

  it('volume tile reads the level, shows mute, and taps through applyVolume', async () => {
    const t = h.mountTile('core.volume', { toggleMute: true });
    await Promise.resolve();
    await Promise.resolve();
    expect(find(t.view(), 'Bar')?.props['value']).toBeCloseTo(0.3);
    await t.press('tap');
    expect(t.state()).toMatchObject({ muted: true });
    expect(t.view().props).toMatchObject({ tone: 'rose', active: true });
    expect(find(t.view(), 'Label')?.props['text']).toBe('Muted');
  });

  it('media tile', async () => {
    const t = h.mountTile('core.media', { control: 'prev' });
    expect(find(t.view(), 'Icon')?.props['src']).toBe('lucide:skip-back');
    await t.press('tap');
    expect(h.mac.calls).toEqual(['media prev']);
  });

  it('brightness tile keeps working offline and has no host tap', () => {
    const t = h.mountTile('core.brightness', { step: -20 });
    expect(t.def.offline).toBe('keep');
    expect(find(t.view(), 'Label')?.props['text']).toBe('-20%');
    expect(t.def.on).toBeUndefined();
  });

  it('pomodoro runs work -> rest -> idle on a device timer', async () => {
    const t = h.mountTile('core.pomodoro', { work: 25, rest: 5 });
    expect(types(t.view())).toEqual(['Icon', 'Label']);
    await t.press('tap');
    expect(t.timer?.state).toEqual({
      running: true,
      remainingMs: 1_500_000,
      durationMs: 1_500_000,
    });
    const v = t.view();
    expect(types(v)).toEqual(['Arc', 'Countdown', 'Label']);
    expect(find(v, 'Countdown')?.props['timer']).toBe(1);
    await t.press('tap');
    expect(t.timer?.state.running).toBe(false);
    await t.press('tap');
    expect(t.timer?.state.running).toBe(true);
    t.timer?.finish();
    expect(t.state()).toMatchObject({ phase: 'rest', done: 1 });
    expect(t.timer?.state.durationMs).toBe(300_000);
    expect(types(t.view())).toContain('Badge');
    t.timer?.finish();
    expect(t.state()).toMatchObject({ phase: 'idle' });
    await t.press('tap');
    await t.press('long');
    expect(t.state()).toMatchObject({ phase: 'idle' });
    expect(t.timer?.state.running).toBe(false);
    expect(t.flashes).toEqual(['pulse', 'ok']);
  });

  it('stats reads sys vars each second and keeps a bounded history', async () => {
    h = new TestHost();
    await h.load(builtinPlugins[0] as never);
    const t = h.mountTile('core.stats', { metric: 'cpu', history: 3 });
    expect(find(t.view(), 'Value')?.props['text']).toBe('--');
    for (const v of [10, 20, 30, 40]) {
      h.vars.set('sys:cpu', v);
      await h.advance(1000);
    }
    expect(t.state()).toMatchObject({ value: 40, history: [20, 30, 40] });
    expect(find(t.view(), 'Value')?.props['text']).toBe('40%');
    expect(find(t.view(), 'Spark')?.props['values']).toEqual([0.2, 0.3, 0.4]);
    const n = h.mountTile('core.stats', { metric: 'net' });
    h.vars.set('sys:net', 2_500_000);
    await h.advance(1000);
    expect(find(n.view(), 'Value')?.props['text']).toBe('2.5M');
  });
});

describe('system variables', () => {
  it('sys publishes frontmost app and periodic stats; media publishes volume', async () => {
    h.mac.setFront(app('com.apple.Safari', 'Safari'));
    expect(h.vars.get('sys:app.id')).toBe('com.apple.Safari');
    expect(h.vars.get('sys:app.name')).toBe('Safari');
    h.exec.replies.push((cmd) =>
      Array.isArray(cmd) && cmd[0] === 'pmset'
        ? {
            code: 0,
            stdout:
              "Now drawing from 'Battery Power'\n -InternalBattery-0\t87%; discharging; 4:00 remaining",
            stderr: '',
            timedOut: false,
          }
        : undefined,
    );
    await h.advance(30_000);
    expect(h.vars.get('media:volume')).toBe(30);
    expect(h.vars.get('media:muted')).toBe(false);
    expect(h.vars.get('sys:battery')).toBe(87);
  });
});

describe('local action lowering', () => {
  it('nav and brightness become device-local actions', () => {
    const pages = (p: string): number | undefined => (p === 'tools' ? 4 : undefined);
    expect(lowerLocalAction('core.nav', { page: 'tools' }, pages)).toEqual([1, 4]);
    expect(lowerLocalAction('core.nav', { page: 'zzz' }, pages)).toBeUndefined();
    expect(lowerLocalAction('core.nav', { back: true }, pages)).toEqual([2]);
    expect(lowerLocalAction('core.nav', { home: true }, pages)).toEqual([3]);
    expect(lowerLocalAction('core.brightness', { step: -20 }, pages)).toEqual([4, -51]);
    expect(lowerLocalAction('core.brightness', { level: 50 }, pages)).toBeUndefined();
    expect(lowerLocalAction('core.launch', {}, pages)).toBeUndefined();
  });

  it('nav passes its profile to the page lookup', () => {
    const lookup = (page: string, profile?: string): number | undefined =>
      page === 'main' ? (profile === 'agenda' ? 7 : 9) : undefined;
    expect(lowerLocalAction('core.nav', { page: 'main', profile: 'agenda' }, lookup)).toEqual([
      1, 7,
    ]);
    expect(lowerLocalAction('core.nav', { page: 'main' }, lookup)).toEqual([1, 9]);
  });
});

describe('stats parsing', () => {
  it('cpu delta', () => {
    expect(cpuPercent({ idle: 100, total: 200 }, { idle: 150, total: 300 })).toBe(50);
    expect(cpuPercent({ idle: 1, total: 1 }, { idle: 1, total: 1 })).toBe(0);
  });
  it('vm_stat', () => {
    const out = `Mach Virtual Memory Statistics: (page size of 16384 bytes)
Pages free:                               10.
Pages active:                            400.
Pages wired down:                        100.
Pages occupied by compressor:            100.
`;
    expect(parseVmStat(out, 1000 * 16384)).toBeCloseTo(60);
    expect(parseVmStat('garbage', 1000)).toBeUndefined();
  });
  it('pmset', () => {
    expect(
      parsePmsetBatt(
        "Now drawing from 'AC Power'\n -InternalBattery-0 (id=1)\t100%; charged; 0:00 remaining",
      ),
    ).toEqual({ percent: 100, charging: false, onAc: true });
    expect(
      parsePmsetBatt(
        "Now drawing from 'AC Power'\n -InternalBattery-0\t55%; charging; 1:00 remaining",
      )?.charging,
    ).toBe(true);
    expect(parsePmsetBatt("Now drawing from 'AC Power'")).toBeUndefined();
  });
  it('netstat sums non-loopback link rows', () => {
    const out = `Name       Mtu   Network       Address            Ipkts Ierrs     Ibytes    Opkts Oerrs     Obytes  Coll
lo0        16384 <Link#1>                          100     0       1000      100     0       1000     0
en0        1500  <Link#14>   aa:bb:cc:dd:ee:ff     200     0       5000      100     0       2000     0
en0        1500  192.168.1     192.168.1.5          200     -       5000      100     -       2000     -
utun3      1380  <Link#20>                           10     0        300       10     0        200     0
`;
    expect(parseNetstat(out)).toBe(7500);
    expect(formatRate(999)).toBe('999B');
    expect(formatRate(12_345)).toBe('12K');
    expect(formatRate(2_500_000)).toBe('2.5M');
  });
  it('sampler computes rates from successive samples', async () => {
    let t = 0;
    let idle = 0;
    let total = 0;
    let bytes = 0;
    const s = new StatsSampler({
      cpus: () => ({ idle, total }),
      totalMem: () => 1000 * 16384,
      nowMs: () => t,
      exec: (cmd) => {
        const out =
          cmd[0] === 'netstat'
            ? `en0 1500 <Link#1> a:b 1 0 ${bytes} 1 0 0 0\n`
            : 'Pages active: 100.\n';
        return Promise.resolve({ code: 0, stdout: out, stderr: '', timedOut: false });
      },
    });
    expect((await s.sample()).cpu).toBeUndefined();
    t = 1000;
    idle = 50;
    total = 100;
    bytes = 4000;
    const r = await s.sample();
    expect(r.cpu).toBe(50);
    expect(r.mem).toBeCloseTo(10);
    expect(r.net).toBe(4000);
  });
});
