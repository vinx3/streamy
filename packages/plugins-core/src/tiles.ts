import {
  Arc,
  Badge,
  Bar,
  Clock,
  Countdown,
  Icon,
  Label,
  Spark,
  Tile,
  Value,
  field,
  type DeviceTimer,
  type IconRef,
  type PluginContext,
  type Tone,
} from '@streamy/sdk';
import { z } from 'zod';
import {
  BrightnessParams,
  MediaParams,
  VolumeParams,
  applyVolume,
  type CoreSettingsT,
} from './actions.js';
import { formatRate } from './stats.js';
import { describeError, fail, guard, ok } from './util.js';

const MEDIA_ICON: Record<'playPause' | 'next' | 'prev', IconRef> = {
  playPause: 'lucide:play',
  next: 'lucide:skip-forward',
  prev: 'lucide:skip-back',
};
const MEDIA_LABEL = { playPause: 'Play', next: 'Next', prev: 'Prev' } as const;

const lastPart = (bundle: string): string => bundle.split('.').pop() ?? bundle;

export function registerTiles(ctx: PluginContext<CoreSettingsT>): void {
  // ---- core.media -------------------------------------------------------------------------
  ctx.tile({
    id: 'media',
    title: 'Media',
    icon: 'lucide:play',
    params: MediaParams,
    initial: () => ({}),
    view: ({ params }) =>
      Tile({
        plate: 'slab',
        tone: 'violet',
        children: [
          Icon({ src: MEDIA_ICON[params.control], color: 'tone' }),
          Label({ children: MEDIA_LABEL[params.control] }),
        ],
      }),
    on: { tap: (tile) => guard(() => ctx.mac.media(tile.params.control)) },
  });

  // ---- core.volume ------------------------------------------------------------------------
  interface VolState {
    level: number;
    muted: boolean;
  }
  ctx.tile({
    id: 'volume',
    title: 'Volume',
    icon: 'lucide:volume-2',
    params: VolumeParams,
    initial: (): VolState => ({ level: 0, muted: false }),
    setup(tile) {
      const refresh = async (): Promise<void> => {
        try {
          tile.setState(await ctx.mac.volume());
        } catch (e) {
          ctx.log.debug('volume read failed', { error: describeError(e) });
        }
      };
      tile.every(1500, refresh, { immediate: true, whenHidden: 'slow' });
    },
    exports: (s) => ({ level: s.level, muted: s.muted }),
    view: ({ state }) =>
      Tile({
        plate: state.muted ? 'tint' : 'slab',
        tone: state.muted ? 'rose' : 'azure',
        active: state.muted,
        layout: 'meter',
        children: [
          Icon({
            src: state.muted
              ? 'lucide:volume-x'
              : state.level < 34
                ? 'lucide:volume-1'
                : 'lucide:volume-2',
            color: 'tone',
          }),
          Bar({ value: state.muted ? 0 : state.level / 100, color: 'tone' }),
          Label({ children: state.muted ? 'Muted' : `${state.level}%` }),
        ],
      }),
    on: {
      tap: (tile) =>
        guard(async () => {
          await applyVolume(ctx.mac, tile.params);
          tile.setState(await ctx.mac.volume());
        }),
    },
  });

  // ---- core.brightness (device-local; the daemon lowers taps) -------------------------------
  ctx.tile({
    id: 'brightness',
    title: 'Brightness',
    icon: 'lucide:sun',
    params: BrightnessParams,
    offline: 'keep',
    initial: () => ({}),
    view: ({ params }) =>
      Tile({
        plate: 'slab',
        tone: 'amber',
        children: [
          Icon({ src: (params.step ?? 0) < 0 ? 'lucide:sun-dim' : 'lucide:sun', color: 'tone' }),
          Label({
            children:
              params.step !== undefined
                ? `${params.step > 0 ? '+' : ''}${params.step}%`
                : `${params.level}%`,
          }),
        ],
      }),
  });

  // ---- core.app -----------------------------------------------------------------------------
  interface AppState {
    name: string;
    front: boolean;
    missing: boolean;
  }
  ctx.tile({
    id: 'app',
    title: 'App',
    description: 'App icon; lit while frontmost; tap launches',
    icon: 'lucide:app-window',
    params: z.object({ app: field.app().min(1) }),
    initial: (p): AppState => ({
      name: lastPart(p.app),
      front: ctx.mac.frontmost()?.bundleId === p.app,
      missing: false,
    }),
    setup(tile) {
      const sub = ctx.mac.onFrontmost((a) => {
        tile.setState({ front: a.bundleId === tile.params.app });
      });
      tile.onDispose(() => sub.dispose());
      ctx.mac
        .installedApps()
        .then((apps) => {
          const found = apps.find((a) => a.bundleId === tile.params.app);
          if (found) tile.setState({ name: found.name, missing: false });
          else if (apps.length > 0) tile.setState({ missing: true });
        })
        .catch((e: unknown) => ctx.log.debug('app list failed', { error: describeError(e) }));
    },
    exports: (s) => ({ front: s.front }),
    view: ({ state, params }) =>
      state.missing
        ? Tile({
            plate: 'ghost',
            tone: 'neutral',
            disabled: true,
            children: [
              Icon({ src: 'lucide:circle-help', color: 'dim' }),
              Label({ children: 'Missing app' }),
            ],
          })
        : Tile({
            plate: state.front ? 'tint' : 'slab',
            tone: state.front ? 'profile' : 'neutral',
            active: state.front,
            children: [Icon({ src: `app:${params.app}` }), Label({ children: state.name })],
          }),
    on: { tap: (tile) => guard(() => ctx.mac.launch(tile.params.app)) },
  });

  // ---- core.clock ---------------------------------------------------------------------------
  ctx.tile({
    id: 'clock',
    title: 'Clock',
    icon: 'lucide:clock',
    params: z.object({
      format: z.string().min(1).default('%H:%M'),
      size: z.enum(['sm', 'md', 'lg', 'xl', 'xxl']).default('lg'),
    }),
    offline: 'keep',
    initial: () => ({}),
    view: ({ params }) =>
      Tile({
        plate: 'slab',
        tone: 'neutral',
        layout: 'value',
        children: [Clock({ format: params.format, size: params.size })],
      }),
  });

  // ---- core.pomodoro ------------------------------------------------------------------------
  interface PomoState {
    phase: 'idle' | 'work' | 'rest';
    done: number;
    timer: DeviceTimer | undefined;
  }
  const PHASE: Record<PomoState['phase'], { tone: Tone; label: string }> = {
    idle: { tone: 'neutral', label: 'Focus' },
    work: { tone: 'ember', label: 'Work' },
    rest: { tone: 'mint', label: 'Rest' },
  };
  ctx.tile({
    id: 'pomodoro',
    title: 'Pomodoro',
    description: 'Tap start / pause / resume, long-press reset. Keeps counting without the host.',
    icon: 'lucide:timer',
    params: z.object({
      work: z.number().positive().max(240).default(25),
      rest: z.number().positive().max(240).default(5),
    }),
    offline: 'keep',
    initial: (): PomoState => ({ phase: 'idle', done: 0, timer: undefined }),
    setup(tile) {
      const timer = tile.deviceTimer();
      tile.setState({ timer });
      const sub = timer.onDone(() => {
        const s = tile.state;
        if (s.phase === 'work') {
          tile.setState({ phase: 'rest', done: s.done + 1 });
          timer.start(tile.params.rest * 60_000);
          tile.flash('pulse');
        } else if (s.phase === 'rest') {
          tile.setState({ phase: 'idle' });
          tile.flash('ok');
        }
      });
      tile.onDispose(() => sub.dispose());
    },
    exports: (s) => ({ phase: s.phase, done: s.done }),
    view: ({ state }) => {
      const { tone, label } = PHASE[state.phase];
      const t = state.timer;
      const running = state.phase !== 'idle' && t !== undefined;
      return Tile({
        plate: running ? 'tint' : 'slab',
        tone,
        active: running && t.state.running,
        layout: 'meter',
        children: [
          running ? Arc({ value: fraction(t), color: 'tone', timer: t }) : false,
          running
            ? Countdown({ timer: t, format: 'm:ss', size: 'lg' })
            : Icon({ src: 'lucide:timer', color: 'tone' }),
          Label({ children: label }),
          state.done > 0 ? Badge({ children: String(state.done), color: 'tone' }) : false,
        ],
      });
    },
    on: {
      tap: (tile) => {
        const t = tile.state.timer;
        if (t === undefined) return fail('Timer unavailable');
        if (tile.state.phase === 'idle') {
          tile.setState({ phase: 'work' });
          t.start(tile.params.work * 60_000);
        } else if (t.state.running) t.pause();
        else t.resume();
        return ok();
      },
      long: (tile) => {
        tile.state.timer?.reset();
        tile.setState({ phase: 'idle' });
        return ok();
      },
    },
  });

  // ---- core.stats ---------------------------------------------------------------------------
  interface StatsState {
    value: number | undefined;
    history: number[];
  }
  const METRIC = {
    cpu: { ref: 'sys:cpu', label: 'CPU', tone: 'azure', icon: 'lucide:cpu' },
    mem: { ref: 'sys:mem', label: 'MEM', tone: 'violet', icon: 'lucide:memory-stick' },
    battery: { ref: 'sys:battery', label: 'BAT', tone: 'lime', icon: 'lucide:battery' },
    net: { ref: 'sys:net', label: 'NET', tone: 'cyan', icon: 'lucide:activity' },
  } as const;
  ctx.tile({
    id: 'stats',
    title: 'System stats',
    icon: 'lucide:activity',
    params: z.object({
      metric: z.enum(['cpu', 'mem', 'battery', 'net']),
      history: z.number().int().min(2).max(120).default(30),
    }),
    initial: (): StatsState => ({ value: undefined, history: [] }),
    setup(tile) {
      const read = (): void => {
        const v = ctx.vars.get(METRIC[tile.params.metric].ref as `${string}:${string}`);
        if (typeof v !== 'number') return;
        const cap = tile.params.history;
        tile.setState((prev) => ({ value: v, history: [...prev.history, v].slice(-cap) }));
      };
      tile.every(1000, read, { immediate: true, whenHidden: 'pause' });
    },
    exports: (s) => ({ value: s.value ?? 0 }),
    view: ({ state, params }) => {
      const m = METRIC[params.metric];
      const text =
        state.value === undefined
          ? '--'
          : params.metric === 'net'
            ? formatRate(state.value)
            : `${Math.round(state.value)}%`;
      const scale = params.metric === 'net' ? Math.max(1, ...state.history) : 100;
      return Tile({
        plate: 'slab',
        tone: m.tone,
        layout: 'value',
        children: [
          Value({ children: text, size: 'lg', color: 'tone' }),
          Spark({
            values: state.history.map((x) => x / scale),
            capacity: params.history,
            fill: true,
            color: 'tone',
          }),
          Label({ children: m.label, color: 'dim' }),
        ],
      });
    },
  });
}

function fraction(t: DeviceTimer): number {
  const { remainingMs, durationMs } = t.state;
  return durationMs > 0 ? Math.min(1, Math.max(0, remainingMs / durationMs)) : 1;
}
