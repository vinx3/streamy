import {
  definePlugin,
  type ActionResult,
  type ExecOptions,
  type ExecResult,
  type PluginContext,
  type PluginModule,
  type TileElement,
} from '@streamy/sdk';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { ArtCache } from './art.js';
import { coverFace, nowPlayingFace, statusFace } from './faces.js';
import { DENIED_RE, parseCommand, parsePoll, type PollResult } from './parse.js';
import { POLL_SCRIPT, SPOTIFY_ID, commandScript, osascriptArgs, type Command } from './script.js';
import { progressOf, type Snapshot, type TrackSnapshot } from './state.js';

export const SpotifySettings = z.object({
  /** Download cover art (from Spotify's image hosts only). */
  art: z.boolean().default(true),
});
export type SpotifySettingsT = z.infer<typeof SpotifySettings>;

export interface SpotifyPluginOptions {
  /** Where covers are cached (the daemon passes `<home>/.streamy/cache/spotify`). */
  readonly cacheDir?: string;
  readonly now?: () => number;
  readonly exec?: (cmd: readonly string[], opts?: ExecOptions) => Promise<ExecResult>;
  readonly fetch?: typeof fetch;
}

/** Poll periods: a widget on screen, no widget, Spotify not running. */
export const POLL_ACTIVE_MS = 2000;
export const POLL_IDLE_MS = 10_000;
export const POLL_CLOSED_MS = 15_000;
const TICK_MS = 1000;
const OSA_TIMEOUT_MS = 8000;
const PERMISSION_HELP =
  'Spotify control is not allowed: open System Settings > Privacy & Security > Automation and ' +
  'allow your terminal app (the one running streamy) to control Spotify.';
const AUTOMATION_PANE =
  'x-apple.systempreferences:com.apple.preference.security?Privacy_Automation';

interface TileState {
  snap: Snapshot;
  now: number;
}

export function createSpotifyPlugin(options: SpotifyPluginOptions = {}): PluginModule {
  const clock = options.now ?? Date.now;
  return definePlugin({
    id: 'spotify',
    name: 'Spotify',
    version: '0.1.0',
    engine: '^0.1',
    settings: SpotifySettings,
    setup(ctx) {
      registerSpotify(ctx, options, clock);
    },
  });
}

function registerSpotify(
  ctx: PluginContext<SpotifySettingsT>,
  options: SpotifyPluginOptions,
  clock: () => number,
): void {
  const run = (lines: readonly string[]): Promise<ExecResult> => {
    const argv = osascriptArgs(lines);
    return (options.exec ?? ((c, o) => ctx.exec(c, o)))(argv, { timeoutMs: OSA_TIMEOUT_MS });
  };
  const art = new ArtCache({
    dir: options.cacheDir ?? join(tmpdir(), 'streamy-spotify'),
    ...(options.fetch ? { fetch: options.fetch } : {}),
    now: clock,
    log: { debug: (m, d) => ctx.log.debug(m, d) },
  });

  let snap: Snapshot = { phase: 'loading' };
  let nextPoll = 0;
  let busy = false;
  let mounted = 0;
  let lastPhase: Snapshot['phase'] | undefined;
  const listeners = new Set<() => void>();

  ctx.vars.define({
    title: { title: 'Track title', type: 'string', initial: '' },
    artist: { title: 'Track artist', type: 'string', initial: '' },
    album: { title: 'Track album', type: 'string', initial: '' },
    playing: { title: 'Playing', type: 'boolean', initial: false },
    running: { title: 'Spotify is running', type: 'boolean', initial: false },
    progress: { title: 'Track progress, 0 to 1', type: 'number', initial: 0 },
  });

  const publish = (): void => {
    const now = clock();
    const t = snap.phase === 'track' ? snap : undefined;
    ctx.vars.set('running', snap.phase === 'track' || snap.phase === 'stopped');
    ctx.vars.set('playing', t?.state === 'playing');
    ctx.vars.set('title', t?.track.name ?? '');
    ctx.vars.set('artist', t?.track.artist ?? '');
    ctx.vars.set('album', t?.track.album ?? '');
    ctx.vars.set('progress', t ? Math.round(progressOf(t, now) * 1000) / 1000 : 0);
    for (const l of [...listeners]) l();
  };

  const intervalFor = (s: Snapshot): number =>
    s.phase === 'track' || s.phase === 'stopped'
      ? mounted > 0
        ? POLL_ACTIVE_MS
        : POLL_IDLE_MS
      : POLL_CLOSED_MS;

  const applyArt = (id: string, file: string | undefined): void => {
    if (snap.phase === 'track' && snap.track.id === id && snap.art !== file) {
      snap = { ...snap, art: file };
      publish();
    }
  };

  const apply = (r: PollResult, at: number): void => {
    if (r.kind === 'ok') {
      if (r.track === undefined) {
        snap = { phase: 'stopped' };
      } else {
        const prev = snap.phase === 'track' && snap.track.id === r.track.id ? snap : undefined;
        snap = {
          phase: 'track',
          state: r.state === 'stopped' ? 'paused' : r.state,
          track: r.track,
          positionMs: r.positionMs,
          at,
          volume: r.volume,
          shuffling: r.shuffling,
          repeating: r.repeating,
          art: prev?.art,
        };
        if (prev === undefined && ctx.settings.get().art) {
          const id = r.track.id;
          void art.ensure(id, r.track.artUrl).then((f) => applyArt(id, f));
        }
      }
    } else if (r.kind === 'closed') snap = { phase: 'closed' };
    else if (r.kind === 'denied') snap = { phase: 'denied', message: r.message };
    else snap = { phase: 'error', message: r.message };
    if (snap.phase !== lastPhase) {
      if (snap.phase === 'denied') ctx.log.warn(PERMISSION_HELP);
      else if (snap.phase === 'error')
        ctx.log.error('spotify poll failed', { error: snap.message });
      else if (lastPhase === 'denied' || lastPhase === 'error') ctx.log.info('spotify ok');
      lastPhase = snap.phase;
    }
    nextPoll = at + intervalFor(snap);
    publish();
  };

  const poll = async (): Promise<void> => {
    if (busy) return;
    busy = true;
    try {
      apply(parsePoll(await run(POLL_SCRIPT)), clock());
    } finally {
      busy = false;
    }
  };

  const tick = async (): Promise<void> => {
    if (clock() >= nextPoll) await poll();
    else publish();
  };

  ctx.every(TICK_MS, tick);
  void poll().catch((e: unknown) => {
    ctx.log.error('spotify poll failed', { error: e instanceof Error ? e.message : String(e) });
  });

  // ---- commands -----------------------------------------------------------------------------
  const send = async (cmd: Command): Promise<ActionResult> => {
    let r: 'ok' | PollResult;
    try {
      r = parseCommand(await run(commandScript(cmd)));
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
    if (r === 'ok') {
      const t = snap.phase === 'track' ? snap : undefined;
      if (cmd === 'playpause' && t) {
        snap = {
          ...t,
          state: t.state === 'playing' ? 'paused' : 'playing',
          positionMs: positionAt(t),
          at: clock(),
        };
        publish();
      }
      nextPoll = 0; // read the real state on the next tick
      return { ok: true };
    }
    if (r.kind === 'closed') return { ok: false, error: 'Spotify is closed' };
    if (r.kind === 'denied') {
      ctx.log.warn(PERMISSION_HELP);
      return { ok: false, error: 'Allow control of Spotify' };
    }
    return { ok: false, error: r.kind === 'error' ? r.message : 'Spotify error' };
  };
  const positionAt = (t: TrackSnapshot): number =>
    Math.round(progressOf(t, clock()) * t.track.durationMs);

  const launch = async (): Promise<ActionResult> => {
    try {
      await ctx.mac.launch(SPOTIFY_ID);
      nextPoll = clock() + 1500;
      return { ok: true };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  };

  const openPermissionPane = async (): Promise<ActionResult> => {
    try {
      await ctx.mac.openUrl(AUTOMATION_PANE);
      return { ok: true };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  };

  /** Tap: play/pause, or launch / open the permission pane when that is what the face says. */
  const tap = (s: Snapshot): Promise<ActionResult> => {
    if (s.phase === 'closed') return launch();
    if (s.phase === 'denied') return openPermissionPane();
    if (s.phase === 'loading') return Promise.resolve({ ok: false, error: 'Loading' });
    if (s.phase === 'error') return Promise.resolve({ ok: false, error: s.message });
    return send('playpause');
  };

  const actions: ReadonlyArray<{
    id: string;
    title: string;
    cmd: Command;
    icon: `lucide:${string}`;
    label: string;
  }> = [
    {
      id: 'playPause',
      title: 'Play / pause',
      cmd: 'playpause',
      icon: 'lucide:play',
      label: 'Play',
    },
    { id: 'next', title: 'Next track', cmd: 'next', icon: 'lucide:skip-forward', label: 'Next' },
    {
      id: 'previous',
      title: 'Previous track',
      cmd: 'previous',
      icon: 'lucide:skip-back',
      label: 'Previous',
    },
    {
      id: 'toggleShuffle',
      title: 'Toggle shuffle',
      cmd: 'shuffle',
      icon: 'lucide:shuffle',
      label: 'Shuffle',
    },
    {
      id: 'toggleRepeat',
      title: 'Toggle repeat',
      cmd: 'repeat',
      icon: 'lucide:repeat',
      label: 'Repeat',
    },
  ];
  for (const a of actions) {
    ctx.action({
      id: a.id,
      title: a.title,
      description: `${a.title}, sent to Spotify itself (not the system media keys).`,
      icon: a.icon,
      params: z.object({}),
      face: () => ({ icon: a.icon, label: a.label }),
      run: () => send(a.cmd),
    });
  }

  // ---- tiles --------------------------------------------------------------------------------
  const attach = (tile: {
    setState(p: Partial<TileState>): void;
    onDispose(fn: () => void): void;
  }): void => {
    const sync = (): void => tile.setState({ snap, now: clock() });
    listeners.add(sync);
    mounted += 1;
    nextPoll = Math.min(nextPoll, clock() + POLL_ACTIVE_MS);
    tile.onDispose(() => {
      listeners.delete(sync);
      mounted -= 1;
    });
    sync();
  };
  const initial = (): TileState => ({ snap, now: clock() });

  ctx.tile({
    id: 'nowPlaying',
    title: 'Now playing',
    description:
      'Cover, title, artist and progress; tap plays or pauses, long-press opens Spotify.',
    icon: 'lucide:music',
    params: z.object({}),
    initial,
    setup: attach,
    view: ({ state, env }): TileElement => {
      const s = state.snap;
      const wide = env.span[0] >= 2;
      if (s.phase !== 'track') return statusFace(s, !wide);
      return wide ? nowPlayingFace(s, state.now) : coverFace(s);
    },
    on: {
      tap: (tile) => tap(tile.state.snap),
      long: () => launch(),
    },
  });

  ctx.tile({
    id: 'cover',
    title: 'Album cover',
    description: 'Full-key cover art with a play/pause glyph; tap plays or pauses.',
    icon: 'lucide:disc-3',
    params: z.object({}),
    initial,
    setup: attach,
    view: ({ state }): TileElement => {
      const s = state.snap;
      return s.phase === 'track' ? coverFace(s) : statusFace(s, true);
    },
    on: {
      tap: (tile) => tap(tile.state.snap),
      long: () => launch(),
    },
  });
}

export const spotifyPlugin: PluginModule = createSpotifyPlugin();
export { DENIED_RE };
