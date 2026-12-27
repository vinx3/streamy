import { describe, expect, it } from '@jest/globals';
import {
  buildAgenda,
  dayBounds,
  dayDiff,
  dayLabel,
  lookaheadWindow,
  shortIn,
  subtitle,
} from '../src/agenda.js';
import type { RawEvent } from '../src/helper.js';

const at = (h: number, m = 0, dayOffset = 0): number =>
  new Date(2026, 10, 28 + dayOffset, h, m).getTime();
const ev = (id: string, start: number, end: number, extra: Partial<RawEvent> = {}): RawEvent => ({
  id,
  title: id,
  start: new Date(start).toISOString(),
  end: new Date(end).toISOString(),
  allDay: false,
  calendar: 'Work',
  calendarColor: '#112233',
  ...extra,
});
const opts = (now: number, extra: Partial<Parameters<typeof buildAgenda>[1]> = {}) => ({
  now,
  allDay: false,
  soonMin: 10,
  ...extra,
});
const ids = (l: readonly { id: string }[]): string[] => l.map((e) => e.id);

describe('buildAgenda', () => {
  const events = [
    ev('ended', at(8), at(9)),
    ev('running', at(9, 30), at(10, 30)),
    ev('soon', at(10, 8), at(11)),
    ev('later', at(14), at(15)),
    ev('tomorrow', at(9, 0, 1), at(10, 0, 1)),
  ];

  it('drops ended events, puts the running one first, rolls over to tomorrow', () => {
    const l = buildAgenda(events, opts(at(10)));
    expect(ids(l)).toEqual(['running', 'soon', 'later', 'tomorrow']);
    expect(l.map((e) => e.state)).toEqual(['now', 'soon', 'later', 'later']);
    expect(l.map((e) => e.dayOffset)).toEqual([0, 0, 0, 1]);
  });

  it('sorts upcoming events by start even when the input is shuffled', () => {
    const l = buildAgenda([...events].reverse(), opts(at(7)));
    expect(ids(l)).toEqual(['ended', 'running', 'soon', 'later', 'tomorrow']);
  });

  it('puts in-progress events before earlier-listed upcoming ones', () => {
    const l = buildAgenda(
      [ev('b', at(10, 5), at(11)), ev('long', at(8), at(12)), ev('a', at(10, 1), at(10, 2))],
      opts(at(10)),
    );
    expect(ids(l)).toEqual(['long', 'a', 'b']);
  });

  it('an event is in progress at its start and over at its end', () => {
    const e = [ev('x', at(10), at(11))];
    expect(buildAgenda(e, opts(at(10)))[0]?.state).toBe('now');
    expect(buildAgenda(e, opts(at(11) - 1))[0]?.state).toBe('now');
    expect(buildAgenda(e, opts(at(11)))).toEqual([]);
  });

  it('soon is within the threshold, inclusive', () => {
    const e = [ev('x', at(10, 10), at(11))];
    expect(buildAgenda(e, opts(at(10)))[0]?.state).toBe('soon');
    expect(buildAgenda(e, opts(at(9, 59)))[0]?.state).toBe('later');
    expect(buildAgenda(e, opts(at(10), { soonMin: 5 }))[0]?.state).toBe('later');
  });

  it('hides all-day events by default and lists them last when enabled', () => {
    const allDay = ev('holiday', at(0), at(0, 0, 1), { allDay: true });
    const list = [allDay, ev('t', at(15), at(16))];
    expect(ids(buildAgenda(list, opts(at(10))))).toEqual(['t']);
    const on = buildAgenda(list, opts(at(10), { allDay: true }));
    expect(ids(on)).toEqual(['t', 'holiday']);
    expect(on[1]?.state).toBe('allday');
  });

  it('keeps an all-day event until the day is over, drops yesterday, lists later days by date', () => {
    const y = ev('y', at(0, 0, -1), at(0), { allDay: true });
    const t = ev('t', at(0, 0, 1), at(0, 0, 2), { allDay: true });
    const today = ev('d', at(0), at(23, 59), { allDay: true });
    const tm = ev('tm', at(9, 0, 1), at(10, 0, 1));
    const l = buildAgenda([y, t, today, tm], opts(at(23, 30), { allDay: true }));
    // today's all-day goes after today's timed events but before nothing else: the later
    // day's all-day event sorts by its date, ahead of that day's timed one.
    expect(ids(l)).toEqual(['d', 't', 'tm']);
    expect(l.map((e) => e.dayOffset)).toEqual([0, 1, 1]);
    expect(ids(buildAgenda([y, t, today], opts(at(23, 30))))).toEqual([]);
  });

  it('midnight boundary: a running overnight event stays, one starting at midnight is tomorrow', () => {
    const overnight = ev('night', at(22), at(1, 0, 1));
    const midnight = ev('mid', at(0, 0, 1), at(1, 0, 1));
    const justBefore = ev('late', at(23, 30), at(23, 59));
    const l = buildAgenda([overnight, midnight, justBefore], opts(at(23, 15)));
    expect(ids(l)).toEqual(['night', 'late', 'mid']);
    expect(l.map((e) => e.dayOffset)).toEqual([0, 0, 1]);
    // After midnight the new day starts: yesterday's overnight event is still running.
    const after = buildAgenda([overnight, midnight], opts(at(0, 30, 1)));
    expect(ids(after)).toEqual(['night', 'mid']);
    expect(after.map((e) => e.state)).toEqual(['now', 'now']);
  });

  it('Saturday evening with only next-week events fills the rows from the next days', () => {
    const sat = new Date(2026, 10, 28, 20, 0).getTime(); // Saturday 28 Nov 2026
    const d = (day: number, h: number): number => new Date(2026, 10, day, h).getTime();
    const l = buildAgenda(
      [
        ev('tue', d(31, 9), d(31, 10)),
        ev('mon', d(30, 9), d(30, 10)),
        ev('hol', d(28, 0), d(29, 0), { allDay: true }),
        ev('far', d(40, 9), d(40, 10)),
      ],
      opts(sat),
    );
    expect(ids(l)).toEqual(['mon', 'tue']);
    expect(l.map((e) => e.state)).toEqual(['later', 'later']);
    expect(l.map((e) => e.dayOffset)).toEqual([2, 3]);
  });

  it('lookaheadDays bounds the window in calendar days', () => {
    const now = new Date(2026, 10, 28, 20, 0).getTime();
    const e = [ev('d3', at(9, 0, 3), at(10, 0, 3)), ev('d7', at(19, 0, 7), at(20, 0, 7))];
    expect(ids(buildAgenda(e, opts(now, { lookaheadDays: 1 })))).toEqual([]);
    expect(ids(buildAgenda(e, opts(now, { lookaheadDays: 2 })))).toEqual([]);
    expect(ids(buildAgenda(e, opts(now, { lookaheadDays: 3 })))).toEqual(['d3']);
    expect(ids(buildAgenda(e, opts(now)))).toEqual(['d3', 'd7']); // default 7
    expect(ids(buildAgenda(e, opts(now, { lookaheadDays: 30 })))).toEqual(['d3', 'd7']);
    const w = lookaheadWindow(now, 7);
    expect(w.to).toBe(new Date(2026, 11, 5, 20, 0).getTime());
  });

  it('an event spanning midnight is in progress today and keeps its day offset 0', () => {
    const e = ev('span', at(23), at(1, 0, 1));
    const before = buildAgenda([e], opts(at(22, 55)));
    expect(before[0]).toMatchObject({ state: 'soon', dayOffset: 0 });
    const during = buildAgenda([e], opts(at(0, 20, 1)));
    expect(during[0]).toMatchObject({ state: 'now', dayOffset: 0 });
    expect(subtitle(during[0]!, at(0, 20, 1))).toBe('now \u00b7 40 min left');
  });

  it('keeps a zero-length event until its start passes', () => {
    const z = ev('z', at(10), at(10));
    expect(ids(buildAgenda([z], opts(at(9, 59))))).toEqual(['z']);
    expect(ids(buildAgenda([z], opts(at(10, 1))))).toEqual([]);
  });

  it('filters by calendar title', () => {
    const l = [ev('w', at(11), at(12)), ev('p', at(11, 30), at(12), { calendar: 'Home' })];
    expect(ids(buildAgenda(l, opts(at(10), { calendars: ['Home'] })))).toEqual(['p']);
    expect(ids(buildAgenda(l, opts(at(10), { calendars: [] })))).toEqual(['w', 'p']);
  });

  it('attaches the meeting link', () => {
    const l = buildAgenda(
      [ev('m', at(11), at(12), { notes: 'https://meet.google.com/aaa-bbbb-ccc' })],
      opts(at(10)),
    );
    expect(l[0]?.link).toEqual({ url: 'https://meet.google.com/aaa-bbbb-ccc', kind: 'meet' });
  });

  it('ignores events with unparsable dates', () => {
    const bad = { ...ev('bad', at(10), at(11)), start: 'garbage' };
    expect(buildAgenda([bad], opts(at(10)))).toEqual([]);
  });
});

describe('text', () => {
  const [e] = buildAgenda([ev('x', at(14), at(15, 30))], opts(at(13, 48)));
  const [run] = buildAgenda([ev('r', at(13), at(14))], opts(at(13, 37)));
  const [far] = buildAgenda([ev('f', at(17), at(18))], opts(at(13)));
  it('subtitle', () => {
    expect(subtitle(e!, at(13, 48))).toBe('in 12 min · 14:00 - 15:30');
    expect(subtitle(run!, at(13, 37))).toBe('now · 23 min left');
    expect(subtitle(far!, at(13))).toBe('17:00 - 18:00');
    expect(subtitle({ ...run!, endMs: at(15, 5) }, at(13, 37))).toBe('now · 1 h 28 left');
  });
  it('shortIn', () => {
    expect(shortIn(e!, at(13, 48))).toBe('in 12m');
    expect(shortIn(run!, at(13, 37))).toBe('now');
    expect(shortIn(far!, at(13))).toBe('in 4h');
  });
  it('dayBounds is local midnight to midnight', () => {
    expect(dayBounds(at(15))).toEqual({ start: at(0), end: at(0, 0, 1) });
  });
});

describe('day labels', () => {
  const entry = (dayOffset: number, startMs: number, extra = {}) => ({
    ...buildAgenda([ev('x', startMs, startMs + 1800_000)], opts(at(10), { lookaheadDays: 30 }))[0]!,
    dayOffset,
    ...extra,
  });
  it('today has none, tomorrow, weekday names, then a short date', () => {
    expect(dayLabel(entry(0, at(14)))).toBeUndefined();
    expect(dayLabel(entry(1, at(9, 0, 1)))).toBe('Tomorrow');
    expect(dayLabel(entry(2, at(9, 0, 2)))).toBe('Mon'); // 30 Nov 2026 is a Monday
    expect(dayLabel(entry(6, at(9, 0, 6)))).toBe('Fri');
    expect(dayLabel(entry(7, at(9, 0, 7)))).toBe('Sat 5 Dec');
    expect(dayLabel(entry(10, at(9, 0, 10)))).toBe('Tue 8 Dec');
  });
  it('subtitles and short texts use the label', () => {
    const now = at(10);
    const tom = buildAgenda([ev('t', at(9, 0, 1), at(9, 30, 1))], opts(now))[0]!;
    const mon = buildAgenda([ev('m', at(9, 0, 2), at(9, 30, 2))], opts(now))[0]!;
    const far = buildAgenda(
      [ev('f', at(9, 0, 8), at(9, 30, 8))],
      opts(now, { lookaheadDays: 30 }),
    )[0]!;
    expect(subtitle(tom, now)).toBe('Tomorrow \u00b7 09:00 - 09:30');
    expect(subtitle(mon, now)).toBe('Mon \u00b7 09:00 - 09:30');
    expect(subtitle(far, now)).toBe('Sun 6 Dec \u00b7 09:00 - 09:30');
    expect(shortIn(tom, now)).toBe('Tom 09:00');
    expect(shortIn(mon, now)).toBe('Mon 09:00');
    expect(shortIn(far, now)).toBe('6 Dec 09:00');
  });
  it('an event within the hour across midnight keeps the "in N min" wording', () => {
    const now = at(23, 40);
    const e = buildAgenda([ev('x', at(0, 5, 1), at(0, 35, 1))], opts(now))[0]!;
    expect(e.dayOffset).toBe(1);
    expect(subtitle(e, now)).toBe('in 25 min \u00b7 00:05 - 00:35');
    expect(shortIn(e, now)).toBe('in 25m');
  });
  it('labels shift at midnight: tomorrow becomes today', () => {
    const e = ev('x', at(9, 0, 1), at(10, 0, 1));
    expect(dayLabel(buildAgenda([e], opts(at(23, 59)))[0]!)).toBe('Tomorrow');
    expect(dayLabel(buildAgenda([e], opts(at(0, 1, 1)))[0]!)).toBeUndefined();
  });
  it('all-day events on a later day say so', () => {
    const now = at(10);
    const e = buildAgenda(
      [ev('h', at(0, 0, 2), at(0, 0, 3), { allDay: true })],
      opts(now, { allDay: true }),
    )[0]!;
    expect(subtitle(e, now)).toBe('Mon \u00b7 All day');
    expect(shortIn(e, now)).toBe('Mon');
  });
});

describe('dayDiff', () => {
  it('counts calendar days, not 24 h blocks (DST)', () => {
    // Whatever the zone, local dates differ by exactly one across any 23 or 25 hour day.
    for (const [y, m, d] of [
      [2026, 2, 8],
      [2026, 2, 29],
      [2026, 9, 25],
      [2026, 10, 1],
      [2026, 9, 4],
    ] as const) {
      const a = new Date(y, m, d, 23, 30).getTime();
      const b = new Date(y, m, d + 1, 0, 30).getTime();
      expect(dayDiff(a, b)).toBe(1);
      expect(
        dayDiff(new Date(y, m, d, 0, 5).getTime(), new Date(y, m, d + 7, 23, 55).getTime()),
      ).toBe(7);
      const w = lookaheadWindow(new Date(y, m, d, 12).getTime(), 3);
      expect(w.to).toBe(new Date(y, m, d + 3, 12).getTime());
    }
  });
});
