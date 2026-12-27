import { describe, expect, it } from '@jest/globals';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TileElement } from '@streamy/sdk';
import { TestHost } from '../../plugins-core/test/harness.js';
import type { RawEvent } from '../src/helper.js';
import { createCalendarPlugin } from '../src/plugin.js';

const T0 = new Date(2026, 10, 28, 10, 0).getTime();
const at = (h: number, m = 0): number => new Date(2026, 10, 28, h, m).getTime();
const ev = (id: string, start: number, end: number, extra: Partial<RawEvent> = {}): RawEvent => ({
  id,
  title: `Event ${id}`,
  start: new Date(start).toISOString(),
  end: new Date(end).toISOString(),
  allDay: false,
  calendar: 'Work',
  calendarColor: '#112233',
  ...extra,
});

const MEET = 'https://meet.google.com/abc-defg-hij';
const flush = (): Promise<void> => new Promise((r) => setImmediate(r));
const child = (el: TileElement, type: string): TileElement | undefined =>
  el.children.find((c) => c.type === type);
const text = (el: TileElement | undefined): string => String(el?.props['text'] ?? '');
const WIDE = { span: [3, 1] as const };

let h: TestHost;
let reply: { stdout: string; calls: number };

async function setup(
  events: readonly RawEvent[] | { status: string; message?: string },
  settings: Record<string, unknown> = {},
): Promise<void> {
  h = new TestHost();
  h.settings = settings as never;
  reply = {
    stdout: JSON.stringify(
      Array.isArray(events) ? { status: 'ok', events } : { ...events, events: [] },
    ),
    calls: 0,
  };
  const cacheDir = mkdtempSync(join(tmpdir(), 'cal-plugin-'));
  h.exec.replies.push((cmd) => {
    if (cmd[0] === '/usr/bin/swiftc') {
      writeFileSync(cmd[3] as string, 'bin');
      return { code: 0, stdout: '', stderr: '', timedOut: false };
    }
    reply.calls += 1;
    return { code: 0, stdout: reply.stdout, stderr: '', timedOut: false };
  });
  await h.load(createCalendarPlugin({ cacheDir, now: () => T0 + h.now }));
  await flush();
  await flush();
}

describe('registration and polling', () => {
  it('registers the tiles and variables', async () => {
    await setup([]);
    expect(h.tileIds()).toEqual(['calendar.event', 'calendar.next']);
    for (const v of ['count', 'nextTitle', 'nextInMin', 'inMeeting']) {
      expect(h.varDefs.has(`calendar:${v}`)).toBe(true);
    }
  });

  it('polls on start and every 60 s, and passes now .. now + 7 days as the window', async () => {
    await setup([ev('a', at(11), at(12))]);
    expect(reply.calls).toBe(1);
    const first = h.exec.calls.find((c) => c.cmd[0] !== '/usr/bin/swiftc');
    const args = first?.cmd as readonly string[];
    expect(args[args.indexOf('--from') + 1]).toBe(new Date(T0).toISOString());
    expect(args[args.indexOf('--to') + 1]).toBe(new Date(2026, 11, 5, 10, 0).toISOString());
    await h.advance(60_000);
    expect(reply.calls).toBe(2);
    await h.advance(120_000);
    expect(reply.calls).toBe(4);
  });

  it('passes the calendars setting to the helper', async () => {
    await setup([], { calendars: ['Work'] });
    const run = h.exec.calls.find((c) => c.cmd[0] !== '/usr/bin/swiftc');
    expect(run?.cmd.slice(-2)).toEqual(['--calendars', 'Work']);
  });
});

describe('rollover', () => {
  const tomorrow = (h: number, m = 0): number => new Date(2026, 10, 29, h, m).getTime();
  const mon = (h: number): number => new Date(2026, 10, 30, h).getTime();
  const far = (h: number): number => new Date(2026, 11, 4, h).getTime(); // Fri 4 Dec

  it('rows 0..2 are the next three things across days, with day labels', async () => {
    await setup([
      ev('far', far(9), far(10)),
      ev('tom', tomorrow(9), tomorrow(9, 30), { url: MEET }),
      ev('mon', mon(14), mon(15)),
    ]);
    const rows = [0, 1, 2].map((i) => h.mountTile('calendar.event', { index: i }, WIDE).view());
    expect(rows.map((r) => text(child(r, 'Label')))).toEqual([
      'Event tom',
      'Event mon',
      'Event far',
    ]);
    const labels = rows.map((r) => r.children.filter((c) => c.type === 'Text').map((c) => text(c)));
    expect(labels[0]).toEqual(['Tomorrow \u00b7 09:00 - 09:30', 'Tomorrow']);
    expect(labels[1]).toEqual(['Mon \u00b7 14:00 - 15:00', 'Mon']);
    expect(labels[2]).toEqual(['Fri \u00b7 09:00 - 10:00', 'Fri']);
    expect(rows.map((r) => text(child(r, 'Value')))).toEqual(['09:00', '14:00', '09:00']);
    for (const r of rows) {
      expect(r.props['tone']).toBe('neutral');
      expect(r.props['active']).toBeFalsy();
    }
    // The day label is a separate, dim, 16 px text left of the title column.
    const day = rows[0]?.children.filter((c) => c.type === 'Text')[1];
    expect(day?.props).toMatchObject({ size: 16, color: 'dim', x: 14 });
  });

  it('today rows carry no day label', async () => {
    await setup([ev('a', at(15), at(16))]);
    const v = h.mountTile('calendar.event', { index: 0 }, WIDE).view();
    expect(v.children.filter((c) => c.type === 'Text')).toHaveLength(1);
  });

  it('a later-day all-day event shows its day and "All day"', async () => {
    await setup([ev('h', mon(0), mon(23), { allDay: true })], { allDay: true });
    const v = h.mountTile('calendar.event', { index: 0 }, WIDE).view();
    expect(text(child(v, 'Value'))).toBe('All day');
    expect(v.children.filter((c) => c.type === 'Text').map((c) => text(c))).toEqual([
      'Mon \u00b7 All day',
      'Mon',
    ]);
  });

  it('labels shift at midnight without a new poll', async () => {
    await setup([ev('tom', tomorrow(9), tomorrow(10))]);
    const t = h.mountTile('calendar.event', { index: 0 }, WIDE);
    expect(
      t
        .view()
        .children.filter((c) => c.type === 'Text')
        .map((c) => text(c)),
    ).toEqual(['Tomorrow \u00b7 09:00 - 10:00', 'Tomorrow']);
    const polls = reply.calls;
    await h.advance(14 * 3_600_000 + 30_000); // 00:00:30 the next day
    expect(reply.calls).toBeGreaterThan(polls);
    expect(
      t
        .view()
        .children.filter((c) => c.type === 'Text')
        .map((c) => text(c)),
    ).toEqual(['09:00 - 10:00']);
  });

  it('the next key shows the day and time', async () => {
    await setup([ev('tom', tomorrow(9), tomorrow(10))]);
    expect(text(child(h.mountTile('calendar.next', {}).view(), 'Label'))).toBe('Tom 09:00');
    await setup([ev('mon', mon(9), mon(10))]);
    expect(text(child(h.mountTile('calendar.next', {}).view(), 'Label'))).toBe('Mon 09:00');
  });

  it('lookaheadDays narrows the agenda, the helper window and the empty text', async () => {
    await setup([ev('mon', mon(9), mon(10))], { lookaheadDays: 1 });
    const run = h.exec.calls.find((c) => c.cmd[0] !== '/usr/bin/swiftc');
    const a = run?.cmd as readonly string[];
    expect(a[a.indexOf('--to') + 1]).toBe(new Date(2026, 10, 29, 10, 0).toISOString());
    // the fake helper ignores the window; the agenda filters on its own
    const first = h.mountTile('calendar.event', { index: 0 }, WIDE).view();
    expect(text(child(first, 'Label'))).toBe('Nothing today');
  });

  it('rejects lookaheadDays outside 1..30', async () => {
    for (const bad of [0, 31, 1.5]) {
      await expect(setup([], { lookaheadDays: bad })).rejects.toThrow();
    }
  });

  it('count covers the lookahead, todayCount only the timed events left today', async () => {
    await setup(
      [
        ev('run', at(9), at(10, 30)),
        ev('today', at(15), at(16)),
        ev('hol', at(0), tomorrow(0), { allDay: true }),
        ev('tom', tomorrow(9), tomorrow(10)),
        ev('mon', mon(9), mon(10)),
      ],
      { allDay: true },
    );
    expect(h.vars.get('calendar:count')).toBe(5);
    expect(h.vars.get('calendar:todayCount')).toBe(2);
    expect(h.vars.get('calendar:nextInMin')).toBe(300);
    await setup([ev('tom', tomorrow(9), tomorrow(10))]);
    expect(h.vars.get('calendar:count')).toBe(1);
    expect(h.vars.get('calendar:todayCount')).toBe(0);
    expect(h.vars.get('calendar:nextTitle')).toBe('Event tom');
    expect(h.vars.get('calendar:nextInMin')).toBe(23 * 60);
  });
});

describe('variables', () => {
  it('count, nextTitle, nextInMin and inMeeting follow the agenda and the clock', async () => {
    await setup([ev('run', at(9, 30), at(10, 30)), ev('next', at(10, 45), at(11))]);
    expect(h.vars.get('calendar:count')).toBe(2);
    expect(h.vars.get('calendar:inMeeting')).toBe(true);
    expect(h.vars.get('calendar:nextTitle')).toBe('Event run');
    expect(h.vars.get('calendar:nextInMin')).toBe(45);
    await h.advance(31 * 60_000); // 10:31, the first event is over
    expect(h.vars.get('calendar:count')).toBe(1);
    expect(h.vars.get('calendar:inMeeting')).toBe(false);
    expect(h.vars.get('calendar:nextTitle')).toBe('Event next');
    expect(h.vars.get('calendar:nextInMin')).toBe(14);
  });

  it('are empty when there are no events', async () => {
    await setup([]);
    expect(h.vars.get('calendar:count')).toBe(0);
    expect(h.vars.get('calendar:nextTitle')).toBe('');
    expect(h.vars.get('calendar:nextInMin')).toBe(-1);
    expect(h.vars.get('calendar:inMeeting')).toBe(false);
  });

  it('all-day events are hidden unless the setting is on', async () => {
    const day = ev('hol', at(0), new Date(2026, 10, 29).getTime(), { allDay: true });
    await setup([day]);
    expect(h.vars.get('calendar:count')).toBe(0);
    await setup([day], { allDay: true });
    expect(h.vars.get('calendar:count')).toBe(1);
    expect(h.vars.get('calendar:inMeeting')).toBe(false);
  });
});

describe('calendar.event faces', () => {
  it('in progress: accent tone, active, time left, video icon', async () => {
    await setup([ev('run', at(9, 37), at(10, 23), { url: MEET })]);
    const t = h.mountTile('calendar.event', { index: 0 }, WIDE);
    const v = t.view();
    expect(v.props).toMatchObject({ tone: 'azure', active: true, layout: 'row', plate: 'tint' });
    expect(text(child(v, 'Value'))).toBe('09:37');
    expect(text(child(v, 'Label'))).toBe('Event run');
    expect(text(child(v, 'Text'))).toBe('now · 23 min left');
    expect(child(v, 'Icon')?.props['src']).toBe('lucide:video');
  });

  it('starting within 10 minutes: warning tone, countdown', async () => {
    await setup([ev('soon', at(10, 8), at(10, 30))]);
    const v = h.mountTile('calendar.event', { index: 0 }, WIDE).view();
    expect(v.props).toMatchObject({ tone: 'amber', layout: 'row' });
    expect(v.props['active']).toBeFalsy();
    expect(text(child(v, 'Text'))).toBe('in 8 min · 10:08 - 10:30');
    expect(child(v, 'Icon')).toBeUndefined();
  });

  it('later: neutral, plain time range', async () => {
    await setup([ev('late', at(15), at(16))]);
    const v = h.mountTile('calendar.event', { index: 0 }, WIDE).view();
    expect(v.props['tone']).toBe('neutral');
    expect(text(child(v, 'Text'))).toBe('15:00 - 16:00');
  });

  it('index picks the nth event; empty slots show the empty text only in the first row', async () => {
    await setup([ev('a', at(11), at(12)), ev('b', at(13), at(14))]);
    expect(text(child(h.mountTile('calendar.event', { index: 1 }, WIDE).view(), 'Label'))).toBe(
      'Event b',
    );
    const third = h.mountTile('calendar.event', { index: 2 }, WIDE).view();
    expect(third.props['disabled']).toBe(true);
    expect(third.children).toEqual([]);
    await setup([]);
    const first = h.mountTile('calendar.event', { index: 0 }, WIDE).view();
    expect(text(child(first, 'Label'))).toBe('Nothing in the next 7 days');
    expect(first.props['plate']).toBe('ghost');
  });

  it('the calendars param filters the rows', async () => {
    await setup([ev('w', at(11), at(12)), ev('p', at(12), at(13), { calendar: 'Home' })]);
    const v = h.mountTile('calendar.event', { index: 0, calendars: ['Home'] }, WIDE).view();
    expect(text(child(v, 'Label'))).toBe('Event p');
  });

  it('all-day events use the small value and the calendar name', async () => {
    await setup([ev('hol', at(0), new Date(2026, 10, 29).getTime(), { allDay: true })], {
      allDay: true,
    });
    const v = h.mountTile('calendar.event', { index: 0 }, WIDE).view();
    expect(text(child(v, 'Value'))).toBe('All day');
    expect(child(v, 'Value')?.props['size']).toBe('md');
    expect(text(child(v, 'Text'))).toBe('Work');
  });

  it('a key that is not wide falls back to the value layout without the row parts', async () => {
    await setup([ev('a', at(11), at(12), { url: MEET })]);
    const v = h.mountTile('calendar.event', { index: 0 }).view();
    expect(v.props['layout']).toBe('value');
    expect(child(v, 'Text')).toBeUndefined();
    expect(child(v, 'Icon')).toBeUndefined();
  });

  it('refreshes with the clock: the face turns amber, then active', async () => {
    await setup([ev('a', at(10, 30), at(11))]);
    const t = h.mountTile('calendar.event', { index: 0 }, WIDE);
    expect(t.view().props['tone']).toBe('neutral');
    await h.advance(21 * 60_000);
    expect(t.view().props['tone']).toBe('amber');
    await h.advance(10 * 60_000);
    expect(t.view().props).toMatchObject({ tone: 'azure', active: true });
  });
});

describe('calendar.next faces', () => {
  it('shows icon, short countdown and title', async () => {
    await setup([ev('a', at(10, 12), at(11), { location: MEET })]);
    const v = h.mountTile('calendar.next', {}).view();
    expect(text(child(v, 'Label'))).toBe('in 12m');
    expect(text(child(v, 'Text'))).toBe('Event a');
    expect(child(v, 'Icon')?.props['src']).toBe('lucide:video');
    expect(v.props['tone']).toBe('neutral');
  });
  it('now, and free', async () => {
    await setup([ev('a', at(9), at(11))]);
    const v = h.mountTile('calendar.next', {}).view();
    expect(text(child(v, 'Label'))).toBe('now');
    expect(v.props).toMatchObject({ tone: 'azure', active: true });
    await setup([]);
    expect(text(child(h.mountTile('calendar.next', {}).view(), 'Label'))).toBe('Free');
  });
});

describe('taps', () => {
  it('open the meeting link through the bridge', async () => {
    await setup([
      ev('a', at(10, 30), at(11), { notes: `Join ${MEET}.` }),
      ev('b', at(12), at(13), { location: 'https://acme.zoom.us/j/42' }),
    ]);
    const t0 = h.mountTile('calendar.event', { index: 0 }, WIDE);
    expect(await t0.press('tap')).toEqual({ ok: true });
    const t1 = h.mountTile('calendar.event', { index: 1 }, WIDE);
    expect(await t1.press('tap')).toEqual({ ok: true });
    expect(await h.mountTile('calendar.next', {}).press('tap')).toEqual({ ok: true });
    expect(h.mac.calls).toEqual([
      `openUrl ${MEET}`,
      'openUrl https://acme.zoom.us/j/42',
      `openUrl ${MEET}`,
    ]);
  });

  it('use the clock at tap time, not at the last render', async () => {
    await setup([
      ev('a', at(10, 5), at(10, 20), { url: MEET }),
      ev('b', at(11), at(12), { url: 'https://x.zoom.us/j/1' }),
    ]);
    const t = h.mountTile('calendar.event', { index: 0 }, WIDE);
    h.now = 30 * 60_000; // 10:30, after the first event ended, before the next poll
    await t.press('tap');
    expect(h.mac.calls).toEqual(['openUrl https://x.zoom.us/j/1']);
  });

  it('without a link: error feedback "No meeting link", nothing opened', async () => {
    await setup([ev('a', at(11), at(12))]);
    expect(await h.mountTile('calendar.event', { index: 0 }, WIDE).press('tap')).toEqual({
      ok: false,
      error: 'No meeting link',
    });
    expect(h.mac.calls).toEqual([]);
  });

  it('on an empty slot: error feedback, nothing opened', async () => {
    await setup([]);
    expect(await h.mountTile('calendar.event', { index: 2 }, WIDE).press('tap')).toEqual({
      ok: false,
      error: 'No more events',
    });
    expect(h.mac.calls).toEqual([]);
  });

  it('a failing open becomes an error result', async () => {
    await setup([ev('a', at(11), at(12), { url: MEET })]);
    h.mac.failWith = 'open failed';
    expect(await h.mountTile('calendar.event', { index: 0 }, WIDE).press('tap')).toEqual({
      ok: false,
      error: 'open failed',
    });
  });

  it('long press opens the Calendar app at today', async () => {
    await setup([]);
    expect(await h.mountTile('calendar.event', { index: 0 }, WIDE).press('long')).toEqual({
      ok: true,
    });
    const secs = Math.floor(T0 / 1000) - 978_307_200;
    expect(h.mac.calls).toEqual([`openUrl calshow:${secs}`]);
  });
});

describe('permission and error states', () => {
  for (const status of ['denied', 'restricted']) {
    it(`${status}: tiles show "Calendar access needed", taps fail, variables stay empty`, async () => {
      await setup({ status, message: 'x' });
      const v = h.mountTile('calendar.event', { index: 0 }, WIDE).view();
      expect(text(child(v, 'Label'))).toBe('Calendar access needed');
      expect(v.props['tone']).toBe('rose');
      // Only the first row says it; the other rows stay quiet.
      expect(h.mountTile('calendar.event', { index: 1 }, WIDE).view().children).toEqual([]);
      expect(text(child(h.mountTile('calendar.next', {}).view(), 'Label'))).toBe(
        'Calendar access needed',
      );
      expect(await h.mountTile('calendar.event', { index: 0 }, WIDE).press('tap')).toEqual({
        ok: false,
        error: 'Calendar access needed',
      });
      expect(h.mac.calls).toEqual([]);
      expect(h.vars.get('calendar:count')).toBe(0);
    });
  }

  it('a helper error shows "Calendar unavailable"', async () => {
    await setup({ status: 'error', message: 'boom' });
    const v = h.mountTile('calendar.event', { index: 0 }, WIDE).view();
    expect(text(child(v, 'Label'))).toBe('Calendar unavailable');
  });

  it('garbage output is an error state, and a later good poll recovers', async () => {
    await setup([ev('a', at(11), at(12))]);
    reply.stdout = 'not json';
    await h.advance(60_000);
    await flush();
    const t = h.mountTile('calendar.event', { index: 0 }, WIDE);
    expect(text(child(t.view(), 'Label'))).toBe('Calendar unavailable');
    reply.stdout = JSON.stringify({ status: 'ok', events: [ev('a', at(11), at(12))] });
    await h.advance(60_000);
    await flush();
    expect(text(child(h.mountTile('calendar.event', { index: 0 }, WIDE).view(), 'Label'))).toBe(
      'Event a',
    );
  });

  it('a missing compiler is an error state', async () => {
    h = new TestHost();
    h.exec.replies.push(() => ({ code: 127, stdout: '', stderr: 'ENOENT', timedOut: false }));
    await h.load(
      createCalendarPlugin({
        cacheDir: mkdtempSync(join(tmpdir(), 'cal-plugin-')),
        now: () => T0 + h.now,
      }),
    );
    await flush();
    await flush();
    const v = h.mountTile('calendar.event', { index: 0 }, WIDE).view();
    expect(text(child(v, 'Label'))).toBe('Calendar unavailable');
  });
});
