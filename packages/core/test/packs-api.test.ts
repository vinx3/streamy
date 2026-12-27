// Packs in the daemon (docs/packs-spec.md section 5): listing, preview, install, catalog and a
// user pack overriding a built-in one. Temp home, fake macOS, no serial port.
import { afterAll, beforeAll, describe, expect, it, jest } from '@jest/globals';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseConfigText } from '@streamy/config';
import { parseChord } from '@streamy/macos';
import { lucideNames } from '@streamy/render';
import { startDaemon } from '../src/daemon.js';
import type { Daemon } from '../src/daemon.js';
import type { DeviceLink } from '../src/link/types.js';
import { EMPTY_STATS } from '../src/link/types.js';
import type { CatalogPack, PackInfo } from '../src/packs.js';

jest.setTimeout(60_000);

const noLink: DeviceLink = {
  send: () => Promise.resolve(false),
  beat: () => undefined,
  stats: () => EMPTY_STATS,
  close: () => Promise.resolve(),
};

let d: Daemon;
let home: string;

const call = (method: string, path: string, body?: unknown): Promise<Response> =>
  fetch(`${d.apiUrl}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${d.token}`,
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
const json = async <T>(r: Response): Promise<T> => (await r.json()) as T;
const packs = async (): Promise<PackInfo[]> => json<PackInfo[]>(await call('GET', '/api/v1/packs'));
const rev = async (): Promise<number> =>
  (await json<{ rev: number }>(await call('GET', '/api/v1/config'))).rev;

const setApps = (apps: { bundleId: string; name: string }[]): Promise<Response> =>
  call('POST', '/api/v1/test/apps', { apps });

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), 'streamy-packs-api-'));
  d = await startDaemon({
    home,
    device: join(home, 'no-such-port'),
    apiPort: 0,
    openEditor: false,
    fakeMac: true,
    console: false,
    watchConfig: false,
    linkFactory: () => noLink,
  });
  await setApps([
    { bundleId: 'com.tinyspeck.slackmacgap', name: 'Slack' },
    { bundleId: 'com.microsoft.VSCode', name: 'Visual Studio Code' },
    { bundleId: 'com.apple.Safari', name: 'Safari' },
  ]);
});

afterAll(async () => {
  await d.stop();
});

describe('GET /api/v1/packs', () => {
  it('lists every built-in pack with the documented shape', async () => {
    const list = await packs();
    expect(list.map((p) => p.id).sort()).toEqual([
      'browser',
      'claude',
      'google-calendar',
      'google-meet',
      'slack',
      'spotify',
      'vscode',
    ]);
    for (const p of list) {
      expect(p.error).toBeUndefined();
      expect(p.source).toBe('builtin');
      expect(typeof p.name).toBe('string');
      expect(typeof p.description).toBe('string');
      expect(p.icon).toMatch(/^(lucide|app):/);
      expect(p.grid).toHaveLength(2);
      expect(p.keyCount).toBeGreaterThan(0);
      expect(Array.isArray(p.requires.apps)).toBe(true);
      expect(Array.isArray(p.requires.plugins)).toBe(true);
    }
    const slack = list.find((p) => p.id === 'slack');
    expect(slack).toMatchObject({ installable: true, category: 'communication' });
    expect(slack?.follows).toEqual([{ bundleId: 'com.tinyspeck.slackmacgap', name: 'Slack' }]);
    expect(list.find((p) => p.id === 'browser')?.follows?.map((f) => f.name)).toEqual(['Safari']);
  });

  it('a missing required app makes a pack not installable, but it still previews', async () => {
    const spotify = (await packs()).find((p) => p.id === 'spotify');
    expect(spotify?.installable).toBe(false);
    expect(spotify?.reason).toMatch(/Spotify is not installed/);
    const r = await call('GET', '/api/v1/packs/spotify/preview.png');
    expect(r.status).toBe(200);
    expect(r.headers.get('content-type')).toBe('image/png');
    const b = Buffer.from(await r.arrayBuffer());
    expect(b.readUInt32BE(16)).toBe(480);
    expect(b.readUInt32BE(20)).toBe(480);
    const refused = await call('POST', '/api/v1/packs/spotify/install', { baseRev: await rev() });
    expect(refused.status).toBe(422);
  });

  it('previews every pack, including one whose plugin is not loaded', async () => {
    for (const p of await packs()) {
      const r = await call('GET', `/api/v1/packs/${p.id}/preview.png`);
      expect({ id: p.id, status: r.status }).toEqual({ id: p.id, status: 200 });
    }
    expect((await call('GET', '/api/v1/packs/nope/preview.png')).status).toBe(404);
  });
});

describe('catalog', () => {
  it('offers the single keys of every pack; their chords parse and icons exist', async () => {
    const cat = await json<{ packs: CatalogPack[] }>(await call('GET', '/api/v1/catalog'));
    const lucide = new Set(lucideNames());
    expect(cat.packs.length).toBe(7);
    const slack = cat.packs.find((p) => p.id === 'slack');
    expect(slack?.keys.length).toBeGreaterThan(6);
    for (const p of cat.packs) {
      for (const k of p.keys) {
        expect(k.title.length).toBeGreaterThan(0);
        expect('at' in k.key).toBe(false);
        const icon = k.key.face?.icon;
        if (icon?.startsWith('lucide:')) expect(lucide.has(icon.slice(7))).toBe(true);
        if (k.key.do === 'core.hotkey') {
          const keys = k.key.with?.['keys'];
          for (const c of Array.isArray(keys) ? keys : [keys]) {
            expect(() => parseChord(String(c))).not.toThrow();
          }
        }
      }
    }
  });
});

describe('POST /api/v1/packs/:id/install', () => {
  it('appends the profile, follows the app and refuses a stale baseRev', async () => {
    const base = await rev();
    const stale = await call('POST', '/api/v1/packs/slack/install', { baseRev: base - 1 });
    expect(stale.status).toBe(409);
    expect(await json<{ rev: number }>(stale)).toEqual({ rev: base });

    const r = await call('POST', '/api/v1/packs/slack/install', { baseRev: base });
    expect(r.status).toBe(200);
    expect(await json<{ rev: number; profile: string }>(r)).toEqual({
      rev: base + 1,
      profile: 'slack',
      shortcut: null,
    });
    const text = readFileSync(join(home, 'streamy.yaml'), 'utf8');
    expect(text).toMatch(/# from pack slack\n {2}- id: slack\n/);
    const parsed = parseConfigText(text);
    expect(parsed.errors).toEqual([]);
    const prof = parsed.config?.profiles.find((p) => p.id === 'slack');
    expect(prof?.when).toEqual([{ app: 'com.tinyspeck.slackmacgap' }]);
    expect(prof?.pages[0]?.keys.length).toBeGreaterThan(5);

    const slack = (await packs()).find((p) => p.id === 'slack');
    expect(slack?.installedAs).toBe('slack');

    // again, without following the app: a second profile with a unique id
    const again = await call('POST', '/api/v1/packs/slack/install', {
      baseRev: await rev(),
      followApp: false,
    });
    expect(await json<{ profile: string }>(again)).toMatchObject({ profile: 'slack-2' });
    const second = parseConfigText(readFileSync(join(home, 'streamy.yaml'), 'utf8'));
    expect(second.config?.profiles.find((p) => p.id === 'slack-2')?.when).toBeUndefined();
  });

  it('adds a required plugin and, with no app rule, a key that opens the profile', async () => {
    const r = await call('POST', '/api/v1/packs/google-calendar/install', { baseRev: await rev() });
    expect(r.status).toBe(200);
    const body = await json<{
      profile: string;
      shortcut: { profile: string; page: string; key: string; at: [number, number] } | null;
    }>(r);
    const parsed = parseConfigText(readFileSync(join(home, 'streamy.yaml'), 'utf8'));
    expect(parsed.config?.plugins).toEqual(['core', 'calendar']);
    expect(parsed.config?.profiles.find((p) => p.id === 'google-calendar')?.when).toBeUndefined();
    const desk = parsed.config?.profiles[0];
    expect(body.shortcut).toMatchObject({
      profile: desk?.id,
      page: desk?.pages[0]?.id,
      key: 'open-google-calendar',
    });
    const key = desk?.pages[0]?.keys.find((k) => k.id === 'open-google-calendar');
    expect(key).toMatchObject({
      at: body.shortcut?.at,
      do: 'core.nav',
      with: { profile: 'google-calendar', page: 'agenda' },
      face: { label: 'Calendar' },
    });
    // the palette offers the same key for placing by hand
    const cat = await json<{ packs: CatalogPack[] }>(await call('GET', '/api/v1/catalog'));
    const open = cat.packs.find((p) => p.id === 'google-calendar')?.keys[0];
    expect(open).toMatchObject({ id: 'open-profile', title: 'Open Google Calendar' });
    // pressing it opens the profile
    const pressed = await call('POST', '/api/v1/device/press', {
      profile: desk?.id,
      page: desk?.pages[0]?.id,
      key: 'open-google-calendar',
      gesture: 'tap',
    });
    expect(pressed.status).toBe(200);
    expect(d.deck.activeProfile).toBe('google-calendar');
    expect(d.deck.manualVisit).toBe('google-calendar');
  });

  it('places the key on a named page, or explains why there is none', async () => {
    const r = await call('POST', '/api/v1/packs/google-meet/install', {
      baseRev: await rev(),
      addShortcut: true,
      shortcutAt: { profile: 'desk', page: 'nope' },
    });
    expect(r.status).toBe(200);
    expect(await json<{ shortcut: unknown; shortcutNote: string }>(r)).toMatchObject({
      shortcut: null,
      shortcutNote: 'No page "nope" in Desk; add an "Open Meet" key from the palette',
    });
    const off = await call('POST', '/api/v1/packs/google-meet/install', {
      baseRev: await rev(),
      addShortcut: false,
    });
    expect(await json<{ shortcut: unknown }>(off)).toMatchObject({ shortcut: null });
    expect(
      (await call('POST', '/api/v1/packs/google-meet/install', { baseRev: 1, addShortcut: 'x' }))
        .status,
    ).toBe(400);
  });

  it('rejects bad bodies and unknown packs', async () => {
    expect((await call('POST', '/api/v1/packs/slack/install', {})).status).toBe(400);
    expect(
      (await call('POST', '/api/v1/packs/slack/install', { baseRev: 1, followApp: 'yes' })).status,
    ).toBe(400);
    expect((await call('POST', '/api/v1/packs/nope/install', { baseRev: 1 })).status).toBe(404);
  });
});

describe('user packs', () => {
  it('a user pack replaces the built-in one with its id; a shell key is refused', async () => {
    const dir = join(home, 'packs', 'spotify');
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, 'pack.yaml'),
      [
        'pack: 1',
        'id: spotify',
        'name: My Spotify',
        'icon: lucide:music',
        'category: media',
        'profile:',
        '  name: Music',
        '  when: [{ app: com.spotify.client }]',
        '  grid: [2, 2]',
        '  pages:',
        '    - id: main',
        '      keys:',
        '        - { id: play, at: [0, 0], do: core.media, with: { control: playPause } }',
        '',
      ].join('\n'),
    );
    const evil = join(home, 'packs', 'evil');
    mkdirSync(evil, { recursive: true });
    writeFileSync(
      join(evil, 'pack.yaml'),
      readFileSync(join(dir, 'pack.yaml'), 'utf8')
        .replace('id: spotify', 'id: evil')
        .replace(
          'do: core.media, with: { control: playPause }',
          'do: core.shell, with: { run: ls }',
        ),
    );
    const list = await packs();
    const mine = list.find((p) => p.id === 'spotify');
    expect(mine).toMatchObject({ source: 'user', name: 'My Spotify', installable: true });
    const bad = list.find((p) => p.id === 'evil');
    expect(bad?.installable).toBe(false);
    expect(bad?.error).toMatch(/shell/);
    expect(
      (await call('POST', '/api/v1/packs/evil/install', { baseRev: await rev() })).status,
    ).toBe(422);
  });
});
