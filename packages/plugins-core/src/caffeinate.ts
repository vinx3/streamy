import {
  Arc,
  Countdown,
  Icon,
  Label,
  Tile,
  definePlugin,
  type ActionResult,
  type DeviceTimer,
  type PluginModule,
} from '@streamy/sdk';
import { z } from 'zod';
import { describeError, fail, guard, ok } from './util.js';

/** The longest session we start, in minutes (24 h). */
export const CAFFEINATE_MAX_MINUTES = 1440;
const POLL_MS = 5000;
const SESSION_KEY = 'session';

const StartParams = z.object({
  minutes: z.number().int().positive().max(CAFFEINATE_MAX_MINUTES),
});

/** The one `caffeinate` process this plugin started, persisted in the plugin storage. */
interface Session {
  pid: number;
  until: number;
  minutes: number;
}

function parseSession(v: unknown): Session | undefined {
  if (typeof v !== 'object' || v === null) return undefined;
  const { pid, until, minutes } = v as Record<string, unknown>;
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 1) return undefined;
  if (typeof until !== 'number' || typeof minutes !== 'number') return undefined;
  return { pid, until, minutes };
}

export function describeDuration(minutes: number): string {
  if (minutes < 60) return `${minutes} min`;
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return m === 0 ? `${h} h` : `${h} h ${m} min`;
}

/** Compact time left for a key label: `45m`, `1h 12m`. */
export function formatLeft(ms: number): string {
  const total = Math.max(1, Math.ceil(ms / 60_000));
  if (total < 60) return `${total}m`;
  return `${Math.floor(total / 60)}h ${String(total % 60).padStart(2, '0')}m`;
}

interface CaffState {
  active: boolean;
  until: number;
  timer: DeviceTimer | undefined;
}

export const caffeinatePlugin: PluginModule = definePlugin({
  id: 'caffeinate',
  name: 'Caffeinate',
  version: '0.1.0',
  engine: '^0.1',
  setup(ctx) {
    ctx.vars.define({
      active: { title: 'Caffeinate running', type: 'boolean', initial: false },
      until: { title: 'Caffeinate ends at (epoch ms, 0 when off)', type: 'number', initial: 0 },
      minutes: { title: 'Caffeinate session length in minutes', type: 'number', initial: 0 },
      left: { title: 'Caffeinate time left, e.g. 1h 12m', type: 'string', initial: '' },
    });

    const readSession = (): Session | undefined => parseSession(ctx.storage.get(SESSION_KEY));

    /** Only a live process whose command is `caffeinate` counts, so a reused pid is never ours. */
    const isOurs = async (pid: number): Promise<boolean> => {
      const r = await ctx.exec(['ps', '-p', String(pid), '-o', 'comm='], { timeoutMs: 3000 });
      return r.code === 0 && /(^|\/)caffeinate$/.test(r.stdout.trim());
    };

    const killOurs = async (pid: number): Promise<void> => {
      if (await isOurs(pid)) await ctx.exec(['kill', String(pid)], { timeoutMs: 3000 });
    };

    const publish = (s: Session | undefined): void => {
      ctx.vars.set('active', s !== undefined);
      ctx.vars.set('until', s?.until ?? 0);
      ctx.vars.set('minutes', s?.minutes ?? 0);
      ctx.vars.set('left', s ? formatLeft(s.until - Date.now()) : '');
    };

    /** Reads the saved session; a dead or expired one is dropped. */
    const refresh = async (): Promise<Session | undefined> => {
      const s = readSession();
      if (s && s.until > Date.now() && (await isOurs(s.pid))) {
        publish(s);
        return s;
      }
      if (ctx.storage.get(SESSION_KEY)) {
        ctx.storage.set(SESSION_KEY, null);
      }
      publish(undefined);
      return undefined;
    };

    // Start, stop and poll never overlap.
    let chain: Promise<unknown> = Promise.resolve();
    const serial = <T>(fn: () => Promise<T>): Promise<T> => {
      const next = chain.then(fn, fn);
      chain = next.catch(() => undefined);
      return next;
    };
    const poll = (): Promise<void> =>
      serial(refresh).then(
        () => undefined,
        (e: unknown) => ctx.log.debug('caffeinate poll failed', { error: describeError(e) }),
      );

    ctx.every(POLL_MS, poll);
    void poll();

    ctx.action({
      id: 'start',
      title: 'Caffeinate',
      description: 'Keep the Mac awake for N minutes; replaces a session started here.',
      icon: 'lucide:coffee',
      params: StartParams,
      face: (p) => ({ icon: 'lucide:coffee', label: describeDuration(p.minutes) }),
      run: (p) =>
        serial(() =>
          guard(async (): Promise<ActionResult> => {
            const prev = readSession();
            if (prev) await killOurs(prev.pid);
            const secs = p.minutes * 60;
            const r = await ctx.exec(
              `nohup caffeinate -dimsu -t ${secs} </dev/null >/dev/null 2>&1 & echo $!`,
              { timeoutMs: 10_000 },
            );
            const pid = Number(r.stdout.trim().split('\n').pop());
            if (r.code !== 0 || !Number.isInteger(pid) || pid <= 1) {
              return fail(r.stderr.trim() || 'Could not start caffeinate');
            }
            const session: Session = { pid, until: Date.now() + secs * 1000, minutes: p.minutes };
            ctx.storage.set(SESSION_KEY, session as unknown as Record<string, number>);
            publish(session);
            return ok(`Awake for ${describeDuration(p.minutes)}`);
          }),
        ),
    });

    ctx.action({
      id: 'stop',
      title: 'Caffeinate off',
      description: 'Stop the session started by caffeinate.start. Other caffeinate processes stay.',
      icon: 'lucide:power',
      params: z.object({}),
      face: () => ({ icon: 'lucide:power', label: 'Off' }),
      run: () =>
        serial(() =>
          guard(async (): Promise<ActionResult> => {
            const s = readSession();
            if (s) await killOurs(s.pid);
            ctx.storage.set(SESSION_KEY, null);
            publish(undefined);
            return ok('Caffeinate off');
          }),
        ),
    });

    ctx.tile({
      id: 'status',
      title: 'Caffeinate status',
      description: 'Coffee icon; while awake a live countdown. Long-press stops it.',
      icon: 'lucide:coffee',
      params: z.object({}),
      offline: 'keep',
      initial: (): CaffState => ({ active: false, until: 0, timer: undefined }),
      setup(tile) {
        const timer = tile.deviceTimer();
        tile.setState({ timer });
        const sync = (): void => {
          const until = Number(ctx.vars.get('caffeinate:until') ?? 0);
          const left = until - Date.now();
          if (ctx.vars.get('caffeinate:active') === true && left > 0) {
            if (tile.state.until !== until) timer.start(left);
            tile.setState({ active: true, until });
          } else if (tile.state.active) {
            timer.reset();
            tile.setState({ active: false, until: 0 });
          }
        };
        sync();
        const subs = [
          ctx.vars.watch('caffeinate:until', sync),
          ctx.vars.watch('caffeinate:active', sync),
        ];
        tile.onDispose(() => subs.forEach((d) => d.dispose()));
      },
      exports: (s) => ({ active: s.active }),
      view: ({ state }) => {
        const t = state.timer;
        if (!state.active || t === undefined) {
          return Tile({
            plate: 'slab',
            tone: 'neutral',
            children: [
              Icon({ src: 'lucide:coffee', color: 'tone' }),
              Label({ children: 'Caffeinate' }),
            ],
          });
        }
        const { remainingMs, durationMs } = t.state;
        const value = durationMs > 0 ? Math.min(1, Math.max(0, remainingMs / durationMs)) : 1;
        return Tile({
          plate: 'tint',
          tone: 'amber',
          active: true,
          layout: 'meter',
          children: [
            Arc({ value, color: 'tone', timer: t }),
            Countdown({ timer: t, format: 'm:ss', size: 'lg' }),
            Label({ children: 'Awake' }),
          ],
        });
      },
      on: {
        long: (tile, inv) =>
          tile.state.active ? ctx.invoke('caffeinate.stop', {}, inv) : undefined,
      },
    });
  },
});
