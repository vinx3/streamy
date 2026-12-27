/** The rolling agenda: which events come next (today and the following days), in which state. */
import type { RawEvent } from './helper.js';
import { extractMeetingLink, type MeetingLink } from './links.js';

export type EntryState = 'now' | 'soon' | 'later' | 'allday';

export interface AgendaEntry {
  readonly id: string;
  readonly title: string;
  readonly startMs: number;
  readonly endMs: number;
  readonly allDay: boolean;
  readonly calendar: string;
  readonly calendarColor: string;
  readonly state: EntryState;
  /** Local calendar days from today to the day the event starts (0 for today or in progress). */
  readonly dayOffset: number;
  readonly link: MeetingLink | undefined;
}

export interface AgendaOptions {
  readonly now: number;
  readonly allDay: boolean;
  /** An event starting within this many minutes is `soon`. */
  readonly soonMin: number;
  /** How many days ahead events are listed; default 7. */
  readonly lookaheadDays?: number;
  readonly calendars?: readonly string[] | undefined;
}

/** Local midnight at or before `ms`, and the one after it. DST days are 23 or 25 hours long. */
export function dayBounds(ms: number): { start: number; end: number } {
  const d = new Date(ms);
  return {
    start: new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime(),
    end: new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1).getTime(),
  };
}

export const DEFAULT_LOOKAHEAD_DAYS = 7;

/** Whole local calendar days from `fromMs` to `toMs` (DST-safe: counts dates, not 24 h blocks). */
export function dayDiff(fromMs: number, toMs: number): number {
  const a = new Date(fromMs);
  const b = new Date(toMs);
  return Math.round(
    (Date.UTC(b.getFullYear(), b.getMonth(), b.getDate()) -
      Date.UTC(a.getFullYear(), a.getMonth(), a.getDate())) /
      86_400_000,
  );
}

/** The window to ask the helper for: now to the same local time `days` calendar days later. */
export function lookaheadWindow(now: number, days: number): { from: number; to: number } {
  const d = new Date(now);
  return {
    from: now,
    to: new Date(
      d.getFullYear(),
      d.getMonth(),
      d.getDate() + days,
      d.getHours(),
      d.getMinutes(),
      d.getSeconds(),
    ).getTime(),
  };
}

/**
 * The next events, rolling over day boundaries: in progress first, then upcoming ones by start
 * (today and the following days), and today's all-day events (when enabled) after today's timed
 * ones. An event counts when it has not ended and starts inside the lookahead window, so one that
 * began yesterday and is still running shows.
 */
export function buildAgenda(events: readonly RawEvent[], o: AgendaOptions): AgendaEntry[] {
  const { start: dayStart, end: dayEnd } = dayBounds(o.now);
  const windowEnd = lookaheadWindow(o.now, o.lookaheadDays ?? DEFAULT_LOOKAHEAD_DAYS).to;
  const soonMs = o.soonMin * 60_000;
  const out: Array<AgendaEntry & { key: number }> = [];
  for (const e of events) {
    if (o.calendars && o.calendars.length > 0 && !o.calendars.includes(e.calendar)) continue;
    const startMs = Date.parse(e.start);
    const endMs = Math.max(Date.parse(e.end), startMs);
    if (Number.isNaN(startMs) || Number.isNaN(endMs)) continue;
    let state: EntryState;
    let key = startMs;
    if (e.allDay) {
      if (!o.allDay || startMs >= windowEnd || endMs <= dayStart) continue;
      state = 'allday';
      // Today's all-day events sort after today's timed ones; later days sort by their date.
      if (startMs < dayEnd) key = dayEnd - 1;
    } else {
      if (startMs >= windowEnd) continue;
      const ended = endMs <= o.now && !(startMs === endMs && startMs >= o.now);
      if (ended) continue;
      state = startMs <= o.now ? 'now' : startMs - o.now <= soonMs ? 'soon' : 'later';
    }
    out.push({
      id: e.id,
      title: e.title,
      startMs,
      endMs,
      allDay: e.allDay,
      calendar: e.calendar,
      calendarColor: e.calendarColor,
      state,
      dayOffset: Math.max(0, dayDiff(o.now, startMs)),
      link: extractMeetingLink(e),
      key,
    });
  }
  const rank = (s: EntryState): number => (s === 'now' ? 0 : 1);
  return out
    .sort(
      (a, b) =>
        rank(a.state) - rank(b.state) ||
        a.key - b.key ||
        a.startMs - b.startMs ||
        a.endMs - b.endMs ||
        a.title.localeCompare(b.title),
    )
    .map(({ key: _key, ...entry }) => entry);
}

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] as const;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** `Tomorrow`, `Mon` (2 to 6 days out), `Mon 7 Dec` (a week or more); undefined for today. */
export function dayLabel(e: Pick<AgendaEntry, 'dayOffset' | 'startMs'>): string | undefined {
  if (e.dayOffset <= 0) return undefined;
  if (e.dayOffset === 1) return 'Tomorrow';
  const d = new Date(e.startMs);
  const wd = WEEKDAYS[d.getDay()] ?? '';
  return e.dayOffset < 7 ? wd : `${wd} ${d.getDate()} ${MONTHS[d.getMonth()] ?? ''}`;
}

const pad2 = (n: number): string => String(n).padStart(2, '0');

/** Local `HH:MM`. */
export function clockText(ms: number): string {
  const d = new Date(ms);
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

/** `45 min`, `1 h 05`. Rounds up so a running countdown never shows 0. */
export function durationText(ms: number): string {
  const min = Math.max(1, Math.ceil(ms / 60_000));
  if (min < 60) return `${min} min`;
  return `${Math.floor(min / 60)} h ${pad2(min % 60)}`;
}

/** The secondary line of an agenda row. */
export function subtitle(e: AgendaEntry, now: number): string {
  const day = dayLabel(e);
  if (e.state === 'allday') return day ? `${day} \u00b7 All day` : e.calendar || 'All day';
  const range = `${clockText(e.startMs)} - ${clockText(e.endMs)}`;
  if (e.state === 'now') return `now \u00b7 ${durationText(e.endMs - now)} left`;
  const until = e.startMs - now;
  if (until < 3_600_000) return `in ${durationText(until)} \u00b7 ${range}`;
  return day ? `${day} \u00b7 ${range}` : range;
}

/** Short text for a small key: `now`, `in 12m`, `in 2h`, `Tom 09:00`, `Mon 09:00`. */
export function shortIn(e: AgendaEntry, now: number): string {
  if (e.state === 'now') return 'now';
  const day = dayLabel(e);
  if (e.state === 'allday')
    return day ? (e.dayOffset === 1 ? 'Tom' : (day.split(' ')[0] ?? day)) : 'today';
  const min = Math.max(1, Math.ceil((e.startMs - now) / 60_000));
  if (min < 60) return `in ${min}m`;
  if (!day) return `in ${Math.floor(min / 60)}h`;
  const short =
    e.dayOffset === 1 ? 'Tom' : e.dayOffset < 7 ? day : day.split(' ').slice(1).join(' ');
  return `${short} ${clockText(e.startMs)}`;
}
