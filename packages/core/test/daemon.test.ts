// End to end on the host: the real daemon (config, plugins-core, scene, render, session, deck,
// API) against an in-memory device that runs the protocol's device-role reducer.
import { afterAll, beforeAll, describe, expect, it, jest } from '@jest/globals';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { memoryDuplexPair } from '@streamy/protocol';
import { startDaemon } from '../src/daemon.js';
import type { Daemon } from '../src/daemon.js';
import { EndpointLink } from '../src/link/endpoint-link.js';
import { FakeDevice } from './fake-device.js';

jest.setTimeout(60_000);

const CONFIG = `version: 1
device: { port: auto, maxBaud: 115200, rotation: 0, brightness: 80 }
plugins: [core]
settings:
  core: { shell: true }
profiles:
  - id: desk
    name: Desk
    grid: [3, 3]
    pages:
      - id: home
        keys:
          - { id: clock, at: [0, 0], tile: core.clock, with: { format: "%H:%M" } }
          - { id: pomo, at: [1, 0], tile: core.pomodoro, with: { work: 25, rest: 5 } }
          - { id: cpu, at: [2, 0], tile: core.stats, with: { metric: cpu } }
          - { id: log, at: [0, 1], do: core.shell, with: { run: echo hi },
              face: { icon: lucide:terminal, label: Log } }
          - { id: more, at: [1, 1], do: core.nav, with: { page: tools },
              face: { icon: lucide:chevron-right, label: More } }
      - id: tools
        keys:
          - { id: back, at: [0, 0], do: core.nav, with: { back: true },
              face: { icon: lucide:arrow-left, label: Back } }
  - id: code
    name: Code
    when: [{ app: com.microsoft.VSCode }]
    grid: [3, 3]
    pages:
      - id: main
        keys:
          - { id: palette, at: [0, 0], do: core.hotkey, with: { keys: cmd+shift+p },
              face: { icon: lucide:command, label: Palette } }
`;

async function until(cond: () => boolean, what: string, ms = 20_000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timeout: ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

let d: Daemon;
let dev: FakeDevice | undefined;
let home: string;
const wire = (id: string): number => {
  const pages = (d.deck.status()['pages'] ?? []) as unknown as { id: string; wire: number }[];
  const p = pages.find((x) => x.id === id);
  if (!p) throw new Error(`no page ${id}`);
  return p.wire;
};
const api = async (method: string, path: string, body?: unknown): Promise<unknown> => {
  const r = await fetch(`${d.apiUrl}${path}`, {
    method,
    headers: { authorization: `Bearer ${d.token}`, 'content-type': 'application/json' },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  return r.json();
};

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), 'streamy-core-test-'));
  writeFileSync(join(home, 'streamy.yaml'), CONFIG);
  d = await startDaemon({
    home,
    device: 'auto',
    apiPort: 0,
    openEditor: false,
    fakeMac: true,
    console: false,
    watchConfig: false,
    linkFactory: (_opts, h) => {
      const [a, b] = memoryDuplexPair();
      dev = new FakeDevice(b);
      const link = new EndpointLink(
        a,
        { role: 'host', window: 1, maxBaud: 115200, badBauds: [], nonce: 0x1234 },
        h,
      );
      link.start();
      return link;
    },
  });
  await until(() => d.deck.lastSync !== undefined, 'first sync');
});

afterAll(async () => {
  await d.stop();
  dev?.stop();
});

describe('daemon against an in-memory device', () => {
  it('brings the device up: theme, settings, assets, pages, scene and the home page', () => {
    const device = dev as FakeDevice;
    expect(device.count('sys.hello')).toBe(1);
    expect(device.count('theme.set')).toBe(1);
    expect(device.last('sys.set')?.bri).toBe(204);
    expect(device.shown).toBe(wire('desk/home'));
    expect(device.last('scene.set')?.order).toEqual([wire('desk/home'), wire('desk/tools')]);
    // resident: every desk page plus the first page of the other profile
    expect([...device.pages.keys()].sort()).toEqual(
      [wire('desk/home'), wire('desk/tools'), wire('code/main')].sort(),
    );
    // every asset a put page references was uploaded first and verified by SHA-256
    for (const page of device.pages.values()) {
      const keys = page['n'] as { pl?: (Uint8Array | null)[]; n?: { a?: Uint8Array }[] }[];
      for (const k of keys) {
        for (const id of [...(k.pl ?? []), ...(k.n ?? []).map((l) => l.a)]) {
          if (id) expect(device.assets.has(Buffer.from(id).toString('hex'))).toBe(true);
        }
      }
    }
  });

  it('runs a shell key pressed through the API with ok feedback on the key', async () => {
    const r = (await api('POST', '/api/v1/device/press', { page: 'home', key: 'log' })) as {
      result: { ok: boolean };
    };
    expect(r.result.ok).toBe(true);
    const calls = (await api('GET', '/api/v1/test/calls')) as { exec: { cmd: string }[] };
    expect(calls.exec.some((c) => c.cmd === 'echo hi')).toBe(true);
    await until(
      () =>
        (dev as FakeDevice).received.some((m) => m.t === 'fx' && m.body.k === 3 && m.body.e === 1),
      'fx ok on key 3',
    );
  });

  it('runs the action for a tap event from the device', async () => {
    const device = dev as FakeDevice;
    const before = ((await api('GET', '/api/v1/test/calls')) as { exec: unknown[] }).exec.length;
    device.emit('ev.key', { p: wire('desk/home'), k: 3, e: 3, ms: 80, upMs: 1000 });
    await until(() => d.deck.deps.runner.history.length >= 2, 'device tap ran');
    const after = ((await api('GET', '/api/v1/test/calls')) as { exec: unknown[] }).exec.length;
    expect(after).toBe(before + 1);
  });

  it('starts the pomodoro device timer and patches the tile', async () => {
    const device = dev as FakeDevice;
    const res = await d.deck.press('home', 'pomo', 'tap', 'cli');
    expect(res?.ok).toBe(true);
    await until(() => device.last('timer.set')?.run === true, 'timer.set run');
    expect(device.last('timer.set')?.durMs).toBe(25 * 60_000);
    await until(() => device.count('page.patch') > 0, 'a page.patch for the tile');
  });

  it('hot-reloads a hand edit of streamy.yaml onto the device', async () => {
    const device = dev as FakeDevice;
    const puts = device.count('page.put') + device.count('page.patch');
    const f = join(home, 'streamy.yaml');
    writeFileSync(f, readFileSync(f, 'utf8').replace('label: Log }', 'label: Logbook }'));
    await d.store.reload();
    await until(() => device.count('page.put') + device.count('page.patch') > puts, 'update');
    expect(d.store.current().rev).toBe(2);
  });

  it('switches profile when the frontmost app matches', async () => {
    const device = dev as FakeDevice;
    await api('POST', '/api/v1/test/frontmost', { bundleId: 'com.microsoft.VSCode', name: 'Code' });
    await until(() => device.shown === wire('code/main'), 'code profile shown');
    expect(device.last('scene.set')?.order).toEqual([wire('code/main')]);
    await api('POST', '/api/v1/test/frontmost', { bundleId: 'com.apple.Terminal', name: 'T' });
    await until(() => device.shown === wire('desk/home'), 'desk profile back');
  });

  it('navigates with core.nav from a host-side press', async () => {
    const device = dev as FakeDevice;
    expect((await d.deck.press('home', 'more', 'tap', 'cli'))?.ok).toBe(true);
    await until(() => device.shown === wire('desk/tools'), 'tools shown');
    expect((await d.deck.press('tools', 'back', 'tap', 'cli'))?.ok).toBe(true);
    await until(() => device.shown === wire('desk/home'), 'home again');
  });

  it('refuses API calls without the token', async () => {
    const r = await fetch(`${d.apiUrl}/api/v1/status`);
    expect(r.status).toBe(401);
    const o = await fetch(`${d.apiUrl}/api/v1/status`, {
      headers: { authorization: `Bearer ${d.token}`, origin: 'http://evil.example' },
    });
    expect(o.status).toBe(403);
  });
});
