import {
  Icon,
  Label,
  Text,
  Tile,
  Value,
  definePlugin,
  type ActionResult,
  type ExecOptions,
  type ExecResult,
  type PluginContext,
  type PluginModule,
  type TileElement,
  type Tone,
} from '@streamy/sdk';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import {
  buildAgenda,
  clockText,
  dayLabel,
  lookaheadWindow,
  shortIn,
  subtitle,
  type AgendaEntry,
} from './agenda.js';
import { EventHelper, type HelperStatus, type RawEvent } from './helper.js';

export const CalendarSettings = z.object({
  /** Show all-day events (after the timed ones). */
  allDay: z.boolean().default(false),
  /** Only these calendars (by title) are read from the Mac. */
  calendars: z.array(z.string()).optional(),
  /** How many days ahead the agenda looks. */
  lookaheadDays: z.number().int().min(1).max(30).default(7),
  /** An event starting within this many minutes gets the warning tone. */
  soonMin: z.number().int().min(1).max(120).default(10),
});
export type CalendarSettingsT = z.infer<typeof CalendarSettings>;

export interface CalendarPluginOptions {
  /** Where the compiled helper is kept (the daemon passes its cache directory). */
  readonly cacheDir?: string;
  /** Clock, for tests. */
  readonly now?: () => number;
  /** Override of the helper runner, for tests; defaults to `ctx.exec`. */
  readonly exec?: (cmd: readonly string[], opts?: ExecOptions) => Promise<ExecResult>;
}

type Phase = 'loading' | HelperStatus;
interface Snapshot {
  readonly phase: Phase;
  readonly message: string | undefined;
  readonly events: readonly RawEvent[];
}
const LOADING: Snapshot = { phase: 'loading', message: undefined, events: [] };

const REFRESH_MS = 60_000;
const TICK_MS = 15_000;
const PERMISSION_HELP =
  'Calendar access is off: allow your terminal app (the one running streamy) under System ' +
  'Settings > Privacy & Security > Calendars, then it recovers within a minute.';

interface TileState {
  snap: Snapshot;
  now: number;
}
const EventParams = z.object({
  index: z.number().int().min(0).max(20).default(0),
  calendars: z.array(z.string()).optional(),
});
const NextParams = z.object({ calendars: z.array(z.string()).optional() });

const toneFor = (e: AgendaEntry): Tone =>
  e.state === 'now' ? 'azure' : e.state === 'soon' ? 'amber' : 'neutral';

/** Time of an agenda entry: the start for timed events, a short word for all-day ones. */
const emptyText = (days: number): string =>
  days === 1 ? 'Nothing today' : `Nothing in the next ${days} days`;

const leftText = (e: AgendaEntry): string => (e.allDay ? 'All day' : clockText(e.startMs));

export function createCalendarPlugin(options: CalendarPluginOptions = {}): PluginModule {
  const clock = options.now ?? Date.now;
  return definePlugin({
    id: 'calendar',
    name: 'Calendar',
    version: '0.1.0',
    engine: '^0.1',
    settings: CalendarSettings,
    setup(ctx) {
      registerCalendar(ctx, options, clock);
    },
  });
}

function registerCalendar(
  ctx: PluginContext<CalendarSettingsT>,
  options: CalendarPluginOptions,
  clock: () => number,
): void {
  const helper = new EventHelper({
    cacheDir: options.cacheDir ?? join(tmpdir(), 'streamy-calendar'),
    exec: options.exec ?? ((cmd, o) => ctx.exec(cmd, o)),
  });
  let snap: Snapshot = LOADING;
  const listeners = new Set<() => void>();
  let lastPhase: Phase = 'loading';

  ctx.vars.define({
    count: { title: 'Events in the lookahead agenda', type: 'number', initial: 0 },
    todayCount: { title: 'Timed events left today', type: 'number', initial: 0 },
    nextTitle: { title: 'Title of the next event', type: 'string', initial: '' },
    nextInMin: {
      title: 'Minutes until the next event starts (-1 when none)',
      type: 'number',
      initial: -1,
    },
    inMeeting: { title: 'An event is in progress', type: 'boolean', initial: false },
  });

  const agendaOf = (from: Snapshot, now: number, calendars?: readonly string[]): AgendaEntry[] => {
    const s = ctx.settings.get();
    return buildAgenda(from.events, {
      now,
      allDay: s.allDay,
      soonMin: s.soonMin,
      lookaheadDays: s.lookaheadDays,
      calendars,
    });
  };

  const publish = (): void => {
    const now = clock();
    const list = agendaOf(snap, now);
    const timed = list.filter((e) => !e.allDay);
    const upcoming = timed.find((e) => e.state !== 'now');
    ctx.vars.set('count', list.length);
    ctx.vars.set('todayCount', timed.filter((e) => e.dayOffset === 0).length);
    ctx.vars.set('nextTitle', (list.find((e) => !e.allDay) ?? list[0])?.title ?? '');
    ctx.vars.set('nextInMin', upcoming ? Math.ceil((upcoming.startMs - now) / 60_000) : -1);
    ctx.vars.set(
      'inMeeting',
      timed.some((e) => e.state === 'now'),
    );
    for (const l of [...listeners]) l();
  };

  const refresh = async (): Promise<void> => {
    const now = clock();
    const s = ctx.settings.get();
    const win = lookaheadWindow(now, s.lookaheadDays);
    const r = await helper.query({
      from: new Date(win.from),
      to: new Date(win.to),
      calendars: s.calendars,
    });
    snap = { phase: r.status, message: r.message, events: r.events };
    if (r.status !== lastPhase) {
      if (r.status === 'denied' || r.status === 'restricted') ctx.log.warn(PERMISSION_HELP);
      else if (r.status === 'error') {
        ctx.log.error('calendar helper failed', { error: r.message ?? 'unknown error' });
      } else ctx.log.info('calendar ok', { events: r.events.length });
      lastPhase = r.status;
    }
    publish();
  };

  ctx.every(REFRESH_MS, refresh);
  ctx.every(TICK_MS, publish);
  ctx.settings.onChange(() => void refresh());
  void refresh().catch((e: unknown) => {
    ctx.log.error('calendar refresh failed', { error: e instanceof Error ? e.message : String(e) });
  });

  const openLink = async (entry: AgendaEntry | undefined): Promise<ActionResult> => {
    if (!entry) return { ok: false, error: 'No more events' };
    if (!entry.link) return { ok: false, error: 'No meeting link' };
    try {
      await ctx.mac.openUrl(entry.link.url);
      return { ok: true };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  };

  /** Seconds since 2001-01-01 UTC, what the `calshow:` URL scheme takes. */
  const calendarDay = async (): Promise<ActionResult> => {
    try {
      await ctx.mac.openUrl(`calshow:${Math.floor(clock() / 1000) - 978_307_200}`);
      return { ok: true };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  };

  const needsAccess = (): TileElement =>
    Tile({
      plate: 'ghost',
      tone: 'rose',
      children: [
        Icon({ src: 'lucide:calendar-x', color: 'tone', size: 40 }),
        Label({ children: 'Calendar access needed', lines: 2 }),
      ],
    });
  const unavailable = (s: Snapshot): TileElement =>
    Tile({
      plate: 'ghost',
      tone: 'neutral',
      children: [
        Icon({ src: 'lucide:calendar-off', color: 'dim', size: 40 }),
        Label({
          children: s.phase === 'loading' ? 'Loading...' : 'Calendar unavailable',
          lines: 2,
        }),
      ],
    });
  /** Faces for the helper not delivering events; undefined when events can be shown. */
  const blocked = (s: Snapshot): TileElement | undefined => {
    if (s.phase === 'denied' || s.phase === 'restricted') return needsAccess();
    if (s.phase === 'error' || s.phase === 'loading') return unavailable(s);
    return undefined;
  };

  const attach = (tile: {
    setState(p: Partial<TileState>): void;
    onDispose(fn: () => void): void;
    every(ms: number, fn: () => void): { dispose(): void };
  }): void => {
    const sync = (): void => tile.setState({ snap, now: clock() });
    listeners.add(sync);
    tile.onDispose(() => void listeners.delete(sync));
    tile.every(TICK_MS, sync);
    sync();
  };

  const initial = (): TileState => ({ snap, now: clock() });

  // ---- calendar.event: a wide agenda row ------------------------------------------------------
  ctx.tile({
    id: 'event',
    title: 'Calendar event',
    description: "One row of today's agenda; tap opens the meeting link. Use span [3, 1].",
    icon: 'lucide:calendar-clock',
    params: EventParams,
    initial,
    setup: attach,
    view: ({ state, params, env }): TileElement => {
      const stop = blocked(state.snap);
      if (stop) return params.index === 0 ? stop : Tile({ plate: 'ghost', disabled: true });
      const e = agendaOf(state.snap, state.now, params.calendars)[params.index];
      if (!e) {
        return params.index === 0
          ? Tile({
              plate: 'ghost',
              tone: 'neutral',
              children: [
                Icon({ src: 'lucide:calendar-check', color: 'dim', size: 40 }),
                Label({ children: emptyText(ctx.settings.get().lookaheadDays), color: 'dim' }),
              ],
            })
          : Tile({ plate: 'ghost', disabled: true });
      }
      const wide = env.span[0] >= 2;
      const day = wide ? dayLabel(e) : undefined;
      return Tile({
        plate: e.state === 'now' ? 'tint' : 'slab',
        tone: toneFor(e),
        active: e.state === 'now',
        layout: wide ? 'row' : 'value',
        children: [
          Value({ children: leftText(e), size: e.allDay ? 'md' : 'lg', color: 'tone' }),
          Label({ children: e.title, lines: 2 }),
          wide ? Text({ children: subtitle(e, state.now), color: 'dim', size: 16 }) : false,
          // The day sits above the time, in the dim ink; the row layout places the Value
          // centred, so the label goes 22 px above its top edge.
          day
            ? Text({
                children: day,
                color: 'dim',
                size: 16,
                x: 14,
                y: Math.round((env.h - 10) / 2 - 42),
                w: 112,
              })
            : false,
          wide && e.link ? Icon({ src: 'lucide:video', color: 'tone', size: 40 }) : false,
        ],
      });
    },
    on: {
      tap: (tile) => {
        if (blocked(tile.state.snap)) return { ok: false, error: 'Calendar access needed' };
        return openLink(
          agendaOf(tile.state.snap, clock(), tile.params.calendars)[tile.params.index],
        );
      },
      long: () => calendarDay(),
    },
  });

  // ---- calendar.next: a 1x1 key ----------------------------------------------------------------
  ctx.tile({
    id: 'next',
    title: 'Next event',
    description: 'Time to the next event; tap opens its meeting link.',
    icon: 'lucide:calendar-clock',
    params: NextParams,
    initial,
    setup: attach,
    view: ({ state, params }): TileElement => {
      const stop = blocked(state.snap);
      if (stop) return stop;
      const e = agendaOf(state.snap, state.now, params.calendars)[0];
      if (!e) {
        return Tile({
          plate: 'ghost',
          tone: 'neutral',
          children: [
            Icon({ src: 'lucide:calendar-check', color: 'dim' }),
            Label({ children: 'Free', color: 'dim' }),
          ],
        });
      }
      return Tile({
        plate: e.state === 'now' ? 'tint' : 'slab',
        tone: toneFor(e),
        active: e.state === 'now',
        children: [
          Text({ children: e.title, size: 16, color: 'dim', align: 'center', x: 8, y: 8 }),
          Icon({ src: e.link ? 'lucide:video' : 'lucide:calendar-clock', color: 'tone', size: 44 }),
          Label({ children: shortIn(e, state.now), lines: 1 }),
        ],
      });
    },
    on: {
      tap: (tile) => {
        if (blocked(tile.state.snap)) return { ok: false, error: 'Calendar access needed' };
        return openLink(agendaOf(tile.state.snap, clock(), tile.params.calendars)[0]);
      },
      long: () => calendarDay(),
    },
  });
}

export const calendarPlugin: PluginModule = createCalendarPlugin();
