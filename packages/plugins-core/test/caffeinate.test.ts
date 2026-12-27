import { beforeEach, describe, expect, it } from '@jest/globals';
import type { ExecResult } from '@streamy/sdk';
import { caffeinatePlugin, formatLeft } from '../src/index.js';
import { TestHost } from './harness.js';

const res = (code: number, stdout = ''): ExecResult => ({
  code,
  stdout,
  stderr: '',
  timedOut: false,
});
const cmds = (h: TestHost): string[] =>
  h.exec.calls.map((c) => (typeof c.cmd === 'string' ? c.cmd : c.cmd.join(' ')));

let h: TestHost;
/** pids that `ps` reports as a live caffeinate */
let alive: Set<string>;
beforeEach(async () => {
  h = new TestHost();
  alive = new Set();
  h.exec.replies.push((cmd) => {
    if (typeof cmd === 'string') return cmd.includes('caffeinate') ? res(0, '4242\n') : undefined;
    if (cmd[0] === 'ps') {
      const pid = cmd[2] ?? '';
      return alive.has(pid) ? res(0, '/usr/bin/caffeinate\n') : res(1);
    }
    return undefined;
  });
  await h.load(caffeinatePlugin);
  h.exec.calls.length = 0;
});

describe('caffeinate.start', () => {
  it('starts a detached caffeinate and records the session', async () => {
    const before = Date.now();
    const r = await h.invoke('caffeinate.start', { minutes: 60 });
    expect(r).toEqual({ ok: true, toast: 'Awake for 1 h' });
    expect(cmds(h)).toEqual([
      'nohup caffeinate -dimsu -t 3600 </dev/null >/dev/null 2>&1 & echo $!',
    ]);
    const s = h.storage.get('caffeinate:session') as {
      pid: number;
      until: number;
      minutes: number;
    };
    expect(s.pid).toBe(4242);
    expect(s.minutes).toBe(60);
    expect(s.until).toBeGreaterThanOrEqual(before + 3_600_000);
    alive.add('4242');
    await h.advance(5000);
    expect(h.vars.get('caffeinate:active')).toBe(true);
    expect(h.vars.get('caffeinate:minutes')).toBe(60);
    expect(h.vars.get('caffeinate:until')).toBe(s.until);
  });

  it('kills the previous session it started, and only that pid', async () => {
    h.storage.set('caffeinate:session', { pid: 777, until: Date.now() + 60_000, minutes: 5 });
    alive.add('777');
    expect(await h.invoke('caffeinate.start', { minutes: 30 })).toEqual({
      ok: true,
      toast: 'Awake for 30 min',
    });
    expect(cmds(h)).toEqual([
      'ps -p 777 -o comm=',
      'kill 777',
      'nohup caffeinate -dimsu -t 1800 </dev/null >/dev/null 2>&1 & echo $!',
    ]);
    expect(cmds(h).some((c) => c.includes('pkill'))).toBe(false);
    expect((h.storage.get('caffeinate:session') as { pid: number }).pid).toBe(4242);
  });

  it('rejects bad durations through the normal fail path', async () => {
    for (const minutes of [0, -5, 1.5, 1441, Number.NaN]) {
      const r = await h.invoke('caffeinate.start', { minutes });
      expect(r.ok).toBe(false);
    }
    expect(await h.invoke('caffeinate.start', {})).toMatchObject({ ok: false });
    expect(await h.invoke('caffeinate.start', { minutes: 1440 })).toMatchObject({ ok: true });
    expect(h.exec.calls).toHaveLength(1);
  });

  it('fails when no pid comes back', async () => {
    h.exec.replies.unshift((cmd) => (typeof cmd === 'string' ? res(1) : undefined));
    expect(await h.invoke('caffeinate.start', { minutes: 5 })).toMatchObject({ ok: false });
    expect(h.storage.get('caffeinate:session')).toBeUndefined();
  });
});

describe('caffeinate.stop', () => {
  it('kills only the recorded pid and clears the session', async () => {
    h.storage.set('caffeinate:session', { pid: 321, until: Date.now() + 60_000, minutes: 5 });
    alive.add('321');
    expect(await h.invoke('caffeinate.stop', {})).toEqual({ ok: true, toast: 'Caffeinate off' });
    expect(cmds(h)).toEqual(['ps -p 321 -o comm=', 'kill 321']);
    expect(h.storage.get('caffeinate:session')).toBeNull();
    expect(h.vars.get('caffeinate:active')).toBe(false);
  });

  it('does not kill a pid that is no longer a caffeinate', async () => {
    h.storage.set('caffeinate:session', { pid: 321, until: Date.now() + 60_000, minutes: 5 });
    await h.invoke('caffeinate.stop', {});
    expect(cmds(h)).toEqual(['ps -p 321 -o comm=']);
  });
});

describe('poll', () => {
  it('reports a live session', async () => {
    const until = Date.now() + 90 * 60_000;
    h.storage.set('caffeinate:session', { pid: 55, until, minutes: 120 });
    alive.add('55');
    await h.advance(5000);
    expect(h.vars.get('caffeinate:active')).toBe(true);
    expect(h.vars.get('caffeinate:until')).toBe(until);
    expect(h.vars.get('caffeinate:left')).toBe('1h 30m');
  });

  it('marks a dead pid inactive and drops the state', async () => {
    h.storage.set('caffeinate:session', { pid: 55, until: Date.now() + 60_000, minutes: 5 });
    await h.advance(5000);
    expect(h.vars.get('caffeinate:active')).toBe(false);
    expect(h.vars.get('caffeinate:until')).toBe(0);
    expect(h.storage.get('caffeinate:session')).toBeNull();
  });

  it('drops an expired session without touching ps', async () => {
    h.storage.set('caffeinate:session', { pid: 55, until: Date.now() - 1, minutes: 5 });
    alive.add('55');
    await h.advance(5000);
    expect(h.vars.get('caffeinate:active')).toBe(false);
    expect(h.storage.get('caffeinate:session')).toBeNull();
  });
});

describe('caffeinate.status tile', () => {
  it('shows a coffee icon when idle and a countdown when awake', async () => {
    const t = h.mountTile('caffeinate.status', {});
    expect(t.view().children.map((c) => c.type)).toEqual(['Icon', 'Label']);
    await h.invoke('caffeinate.start', { minutes: 30 });
    expect(t.timer?.state.running).toBe(true);
    expect(t.timer?.state.durationMs).toBeGreaterThan(1_790_000);
    expect(t.view().children.map((c) => c.type)).toEqual(['Arc', 'Countdown', 'Label']);
    await h.invoke('caffeinate.stop', {});
    expect(t.timer?.state.running).toBe(false);
    expect(t.view().children.map((c) => c.type)).toEqual(['Icon', 'Label']);
  });
});

describe('formatLeft', () => {
  it('rounds up to whole minutes', () => {
    expect(formatLeft(30_000)).toBe('1m');
    expect(formatLeft(45 * 60_000)).toBe('45m');
    expect(formatLeft(65 * 60_000)).toBe('1h 05m');
  });
});
