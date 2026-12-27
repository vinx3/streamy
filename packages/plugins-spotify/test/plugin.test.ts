import { describe, expect, it } from '@jest/globals';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ExecResult, TileElement } from '@streamy/sdk';
import { TestHost } from '../../plugins-core/test/harness.js';
import {
  POLL_ACTIVE_MS,
  POLL_CLOSED_MS,
  POLL_IDLE_MS,
  createSpotifyPlugin,
} from '../src/plugin.js';
import { done, JPEG, pollOut, type PollFields } from './helpers.js';

const T0 = 1_800_000_000_000;
const flush = async (n = 4): Promise<void> => {
  for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r));
};
const child = (el: TileElement, type: string): TileElement | undefined =>
  el.children.find((c) => c.type === type);
const kids = (el: TileElement, type: string): TileElement[] =>
  el.children.filter((c) => c.type === type);
const text = (el: TileElement | undefined): string => String(el?.props['text'] ?? '');
const WIDE = { span: [3, 1] as const };

interface Rig {
  h: TestHost;
  polls: number;
  commands: string[];
  fetched: string[];
  /** The next poll answer; a function sees the virtual time. */
  next: (() => ExecResult) | ExecResult;
  cmdReply: ExecResult;
}

async function setup(
  first: PollFields | ExecResult | 'closed' = {},
  settings: Record<string, unknown> = {},
): Promise<Rig> {
  const h = new TestHost();
  h.settings = settings as never;
  const r: Rig = {
    h,
    polls: 0,
    commands: [],
    fetched: [],
    next: undefined as never,
    cmdReply: done('ok'),
  };
  const asResult = (x: PollFields | ExecResult | 'closed'): ExecResult =>
    x === 'closed' ? done('closed') : 'code' in x && 'stdout' in x ? x : done(pollOut(x));
  r.next = asResult(first);
  h.exec.replies.push((raw) => {
    const cmd = typeof raw === 'string' ? [raw] : raw;
    if (cmd[0] !== '/usr/bin/osascript') return undefined;
    const script = cmd.join('\n');
    if (script.includes('return "ok" & us')) {
      r.polls += 1;
      return typeof r.next === 'function' ? r.next() : r.next;
    }
    r.commands.push(cmd.filter((_, i) => i > 0 && cmd[i - 1] === '-e').join('\n'));
    return r.cmdReply;
  });
  const fetchFn = ((url: string) => {
    r.fetched.push(String(url));
    return Promise.resolve(new Response(Buffer.from(JPEG), { status: 200 }));
  }) as typeof fetch;
  await h.load(
    createSpotifyPlugin({
      cacheDir: mkdtempSync(join(tmpdir(), 'spotify-plugin-')),
      now: () => T0 + h.now,
      fetch: fetchFn,
    }),
  );
  await flush();
  return r;
}

describe('registration', () => {
  it('registers tiles, actions and variables', async () => {
    const r = await setup();
    expect(r.h.tileIds()).toEqual(['spotify.cover', 'spotify.nowPlaying']);
    expect(r.h.actionIds()).toEqual(
      ['next', 'playPause', 'previous', 'toggleRepeat', 'toggleShuffle'].map((x) => `spotify.${x}`),
    );
    for (const v of ['title', 'artist', 'album', 'playing', 'running', 'progress']) {
      expect(r.h.varDefs.has(`spotify:${v}`)).toBe(true);
    }
  });
});

describe('state machine and variables', () => {
  it('closed', async () => {
    const r = await setup('closed');
    expect(r.h.vars.get('spotify:running')).toBe(false);
    expect(r.h.vars.get('spotify:playing')).toBe(false);
    expect(r.h.vars.get('spotify:title')).toBe('');
  });

  it('playing', async () => {
    const r = await setup({ pos: 50_000, dur: 200_000, name: 'Hello', artist: 'Me', album: 'LP' });
    expect(r.h.vars.get('spotify:running')).toBe(true);
    expect(r.h.vars.get('spotify:playing')).toBe(true);
    expect(r.h.vars.get('spotify:title')).toBe('Hello');
    expect(r.h.vars.get('spotify:artist')).toBe('Me');
    expect(r.h.vars.get('spotify:album')).toBe('LP');
    expect(r.h.vars.get('spotify:progress')).toBe(0.25);
  });

  it('paused keeps the track but not playing; stopped has no track', async () => {
    let r = await setup({ state: 'paused', pos: 100_000 });
    expect(r.h.vars.get('spotify:playing')).toBe(false);
    expect(r.h.vars.get('spotify:title')).toBe('Song');
    expect(r.h.vars.get('spotify:progress')).toBe(0.5);
    r = await setup({ state: 'stopped', id: '', name: '', artist: '', album: '', art: '' });
    expect(r.h.vars.get('spotify:running')).toBe(true);
    expect(r.h.vars.get('spotify:title')).toBe('');
    expect(r.h.vars.get('spotify:progress')).toBe(0);
  });

  it('denied: not running, and a log line points at Automation', async () => {
    const r = await setup(done('', 1, 'Not authorized to send Apple events to Spotify. (-1743)'));
    expect(r.h.vars.get('spotify:running')).toBe(false);
    const t = r.h.mountTile('spotify.nowPlaying', {}, WIDE).view();
    expect(text(child(t, 'Label'))).toBe('Allow control of Spotify');
  });

  it('recovers when the app appears', async () => {
    const r = await setup('closed');
    r.next = done(pollOut({ name: 'Back' }));
    await r.h.advance(POLL_CLOSED_MS);
    expect(r.h.vars.get('spotify:title')).toBe('Back');
  });
});

describe('polling cadence', () => {
  it('10 s with no widget, 15 s when closed, 2 s with a widget', async () => {
    let r = await setup();
    expect(r.polls).toBe(1);
    await r.h.advance(POLL_IDLE_MS * 3);
    expect(r.polls).toBe(4);

    r = await setup('closed');
    await r.h.advance(POLL_CLOSED_MS * 2);
    expect(r.polls).toBe(3);

    r = await setup();
    r.h.mountTile('spotify.nowPlaying', {}, WIDE);
    await r.h.advance(10_000);
    expect(r.polls).toBe(1 + 10_000 / POLL_ACTIVE_MS);
  });

  it('a closed Spotify is still polled slowly even with a widget', async () => {
    const r = await setup('closed');
    r.h.mountTile('spotify.nowPlaying', {}, WIDE);
    const before = r.polls;
    await r.h.advance(30_000);
    // The widget pulls the next poll in to 2 s once, then it settles to the closed period.
    expect(r.polls - before).toBeLessThanOrEqual(3);
  });

  it('advances the position locally between polls', async () => {
    const r = await setup({ pos: 0, dur: 100_000 });
    const polls = r.polls;
    await r.h.advance(5000);
    expect(r.polls).toBe(polls); // no poll yet
    expect(r.h.vars.get('spotify:progress')).toBe(0.05);
    await r.h.advance(4000);
    expect(r.h.vars.get('spotify:progress')).toBe(0.09);
  });

  it('clamps at the duration', async () => {
    const r = await setup({ pos: 95_000, dur: 100_000 });
    r.next = done(pollOut({ pos: 95_000, dur: 100_000 }));
    await r.h.advance(9000);
    expect(r.h.vars.get('spotify:progress')).toBeLessThanOrEqual(1);
    const hold = r.polls;
    expect(hold).toBe(1);
  });

  it('a paused track does not advance', async () => {
    const r = await setup({ state: 'paused', pos: 20_000, dur: 100_000 });
    await r.h.advance(6000);
    expect(r.h.vars.get('spotify:progress')).toBe(0.2);
  });
});

describe('cover art', () => {
  it('fetches once per track, reuses the cache when it comes back', async () => {
    const r = await setup({ id: 'spotify:track:A' });
    await flush();
    expect(r.fetched).toHaveLength(1);
    expect(r.fetched[0]).toMatch(/^https:\/\/i\.scdn\.co\//);
    await r.h.advance(POLL_IDLE_MS); // same track again
    expect(r.fetched).toHaveLength(1);
    r.next = done(pollOut({ id: 'spotify:track:B', art: 'https://i.scdn.co/image/bbbb' }));
    await r.h.advance(POLL_IDLE_MS);
    await flush();
    expect(r.fetched).toHaveLength(2);
    r.next = done(pollOut({ id: 'spotify:track:A' }));
    await r.h.advance(POLL_IDLE_MS);
    await flush();
    expect(r.fetched).toHaveLength(2); // A came from the disk cache
    const face = r.h.mountTile('spotify.nowPlaying', {}, WIDE).view();
    expect(child(face, 'Image')?.props['src']).toEqual(expect.stringMatching(/\.img$/));
  });

  it('refuses a cover from another host and shows the stand-in icon', async () => {
    const r = await setup({ art: 'https://evil.example/cover.jpg' });
    await flush();
    expect(r.fetched).toHaveLength(0);
    const face = r.h.mountTile('spotify.nowPlaying', {}, WIDE).view();
    expect(child(face, 'Image')).toBeUndefined();
    expect(kids(face, 'Icon').map((i) => i.props['role'])).toEqual(['art']);
  });

  it('the art setting turns downloads off', async () => {
    const r = await setup({}, { art: false });
    await flush();
    expect(r.fetched).toHaveLength(0);
  });
});

describe('nowPlaying faces', () => {
  it('playing: active, mint, media layout, bar and times', async () => {
    const r = await setup({ pos: 83_000, dur: 225_000, name: 'Hello', artist: 'Me' });
    await flush();
    const v = r.h.mountTile('spotify.nowPlaying', {}, WIDE).view();
    expect(v.props).toMatchObject({ layout: 'media', tone: 'mint', active: true, plate: 'tint' });
    expect(text(child(v, 'Label'))).toBe('Hello');
    expect(text(child(v, 'Text'))).toBe('Me');
    expect(kids(v, 'Value').map(text)).toEqual(['1:23', '3:45']);
    expect(child(v, 'Bar')?.props['value']).toBeCloseTo(83 / 225, 3);
    expect(kids(v, 'Icon')).toHaveLength(0); // no pause glyph while playing
    expect(child(v, 'Image')).toBeDefined();
  });

  it('paused: dim, pause glyph, not active', async () => {
    const r = await setup({ state: 'paused' });
    const v = r.h.mountTile('spotify.nowPlaying', {}, WIDE).view();
    expect(v.props).toMatchObject({ tone: 'neutral', plate: 'slab' });
    expect(v.props['active']).toBeFalsy();
    const badge = kids(v, 'Icon').find((i) => i.props['role'] === 'badge');
    expect(badge?.props['src']).toBe('lucide:pause');
    expect(child(v, 'Bar')?.props['color']).toBe('dim');
  });

  it('the bar and the elapsed time move with the clock', async () => {
    const r = await setup({ pos: 0, dur: 100_000 });
    const t = r.h.mountTile('spotify.nowPlaying', {}, WIDE);
    expect(kids(t.view(), 'Value').map(text)).toEqual(['0:00', '1:40']);
    await r.h.advance(1000);
    expect(kids(t.view(), 'Value').map(text)).toEqual(['0:01', '1:40']);
    expect(child(t.view(), 'Bar')?.props['value']).toBeCloseTo(0.01, 3);
  });

  it('episodes without art use the podcast icon; long hours format h:mm:ss', async () => {
    const r = await setup({ id: 'spotify:episode:E', art: '', pos: 3_700_000, dur: 7_300_000 });
    const v = r.h.mountTile('spotify.nowPlaying', {}, WIDE).view();
    expect(kids(v, 'Icon')[0]?.props['src']).toBe('lucide:podcast');
    expect(kids(v, 'Value').map(text)).toEqual(['1:01:40', '2:01:40']);
  });

  it('status faces: closed, denied, nothing loaded, error', async () => {
    const label = (rr: Rig): string =>
      text(child(rr.h.mountTile('spotify.nowPlaying', {}, WIDE).view(), 'Label'));
    expect(label(await setup('closed'))).toBe('Spotify is closed');
    expect(label(await setup(done('', 1, 'Not authorized to send Apple events (-1743)')))).toBe(
      'Allow control of Spotify',
    );
    expect(label(await setup({ state: 'stopped', id: '', name: '' }))).toBe('Nothing playing');
    expect(label(await setup(done('garbage')))).toBe('Spotify unavailable');
  });

  it('a narrow key falls back to the compact cover face', async () => {
    const r = await setup('closed');
    const v = r.h.mountTile('spotify.nowPlaying', {}).view();
    expect(text(child(v, 'Label'))).toBe('Closed');
  });
});

describe('cover faces', () => {
  it('bleed with art, state glyph in the corner', async () => {
    const r = await setup({ state: 'paused' });
    await flush();
    const v = r.h.mountTile('spotify.cover', {}).view();
    expect(v.props).toMatchObject({ layout: 'bleed', plate: 'bleed' });
    expect(child(v, 'Image')).toBeDefined();
    const g = child(v, 'Icon');
    expect(g?.props).toMatchObject({ src: 'lucide:pause', role: 'badge' });
    const p = await setup({});
    await flush();
    expect(child(p.h.mountTile('spotify.cover', {}).view(), 'Icon')?.props['src']).toBe(
      'lucide:play',
    );
  });

  it('without art it is an ordinary face', async () => {
    const r = await setup({ art: '' });
    const v = r.h.mountTile('spotify.cover', {}).view();
    expect(v.props['layout']).toBeUndefined();
    expect(text(child(v, 'Label'))).toBe('Song');
  });
});

describe('taps and actions', () => {
  it('tap plays or pauses through Spotify itself and refreshes the face', async () => {
    const r = await setup({});
    const t = r.h.mountTile('spotify.nowPlaying', {}, WIDE);
    expect(await t.press('tap')).toEqual({ ok: true });
    expect(r.commands).toHaveLength(1);
    expect(r.commands[0]).toContain('playpause');
    expect(r.commands[0]).toContain('is not running then return "closed"');
    expect(r.h.mac.calls).toEqual([]);
    // optimistic flip, then the real state comes with the next poll
    const v = r.h.mountTile('spotify.nowPlaying', {}, WIDE).view();
    expect(v.props['active']).toBeFalsy();
    const before = r.polls;
    await r.h.advance(1000);
    expect(r.polls).toBe(before + 1);
  });

  it('tap on a closed Spotify launches it through the bridge, no script', async () => {
    const r = await setup('closed');
    expect(await r.h.mountTile('spotify.nowPlaying', {}, WIDE).press('tap')).toEqual({ ok: true });
    expect(r.h.mac.calls).toEqual(['launch com.spotify.client']);
    expect(r.commands).toEqual([]);
  });

  it('long press opens Spotify', async () => {
    const r = await setup({});
    await r.h.mountTile('spotify.nowPlaying', {}, WIDE).press('long');
    await r.h.mountTile('spotify.cover', {}).press('long');
    expect(r.h.mac.calls).toEqual(['launch com.spotify.client', 'launch com.spotify.client']);
  });

  it('tap on a denied face opens the Automation pane', async () => {
    const r = await setup(done('', 1, 'Not authorized to send Apple events (-1743)'));
    await r.h.mountTile('spotify.nowPlaying', {}, WIDE).press('tap');
    expect(r.h.mac.calls[0]).toMatch(/^openUrl x-apple\.systempreferences:.*Privacy_Automation/);
  });

  it('cover tap plays or pauses', async () => {
    const r = await setup({});
    await flush();
    await r.h.mountTile('spotify.cover', {}).press('tap');
    expect(r.commands[0]).toContain('playpause');
  });

  const table: Array<[string, string]> = [
    ['spotify.playPause', 'playpause'],
    ['spotify.next', 'next track'],
    ['spotify.previous', 'previous track'],
    ['spotify.toggleShuffle', 'set shuffling to not shuffling'],
    ['spotify.toggleRepeat', 'set repeating to not repeating'],
  ];
  for (const [id, line] of table) {
    it(`${id} sends "${line}" to Spotify`, async () => {
      const r = await setup({});
      expect(await r.h.invoke(id, {})).toEqual({ ok: true });
      expect(r.commands).toHaveLength(1);
      expect(r.commands[0]).toContain(line);
      expect(r.commands[0]).toContain('com.spotify.client');
    });
  }

  it('actions report closed, denied and failures', async () => {
    const r = await setup({});
    r.cmdReply = done('closed');
    expect(await r.h.invoke('spotify.next', {})).toEqual({ ok: false, error: 'Spotify is closed' });
    r.cmdReply = done('', 1, 'Not authorized to send Apple events (-1743)');
    expect(await r.h.invoke('spotify.next', {})).toEqual({
      ok: false,
      error: 'Allow control of Spotify',
    });
    r.cmdReply = done('', 1, 'weird failure');
    expect(await r.h.invoke('spotify.next', {})).toMatchObject({
      ok: false,
      error: 'weird failure',
    });
    r.cmdReply = done('???');
    expect((await r.h.invoke('spotify.next', {})).ok).toBe(false);
  });

  it('actions have default faces', async () => {
    const r = await setup({});
    expect(r.h.action('spotify.next').face?.({})).toMatchObject({ icon: 'lucide:skip-forward' });
    expect(r.h.action('spotify.toggleShuffle').face?.({})).toMatchObject({
      icon: 'lucide:shuffle',
    });
  });
});
