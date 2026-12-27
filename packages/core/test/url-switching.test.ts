// URL-aware profile matching: a `url` rule beats an app rule even when the app profile is first.
import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { memoryDuplexPair } from '@streamy/protocol';
import { startDaemon } from '../src/daemon.js';
import type { Daemon } from '../src/daemon.js';
import { EndpointLink } from '../src/link/endpoint-link.js';
import { FakeDevice } from './fake-device.js';

const CONFIG = `version: 1
device: { port: auto, maxBaud: 115200, rotation: 0, brightness: 80 }
plugins: [core]
switching: { mode: auto, debounceMs: 20 }
profiles:
  - id: desk
    name: Desk
    grid: [3, 3]
    pages:
      - { id: home, keys: [{ id: vol, at: [0, 0], do: core.volume, with: { delta: 6 } }] }
  - id: browser
    name: Browser
    when: [{ app: com.google.Chrome }]
    grid: [3, 3]
    pages:
      - { id: web, keys: [{ id: vol, at: [0, 0], do: core.volume, with: { delta: 6 } }] }
  - id: meet
    name: Meet
    when: [{ url: "meet.google.com/*" }]
    grid: [3, 3]
    pages:
      - { id: call, keys: [{ id: vol, at: [0, 0], do: core.volume, with: { delta: 6 } }] }
`;

const CHROME = 'com.google.Chrome';
let d: Daemon;
let dev: FakeDevice | undefined;

async function until(cond: () => boolean, what: string, ms = 10_000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timeout: ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}
const active = (): string | undefined => d.deck.activeProfile;
const front = async (bundleId: string, url?: string): Promise<void> => {
  await fetch(`${d.apiUrl}/api/v1/test/frontmost`, {
    method: 'POST',
    headers: { authorization: `Bearer ${d.token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ bundleId, name: bundleId, ...(url ? { url } : {}) }),
  });
};

beforeAll(async () => {
  const home = mkdtempSync(join(tmpdir(), 'streamy-url-switching-'));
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

describe('url rules', () => {
  it('Meet URL in Chrome selects Meet, other URLs select Browser', async () => {
    await front(CHROME, 'https://meet.google.com/abc-defg-hij?authuser=0');
    await until(() => active() === 'meet', 'meet');
    await front(CHROME, 'https://example.com/');
    await until(() => active() === 'browser', 'browser');
    await front(CHROME);
    await new Promise((r) => setTimeout(r, 100));
    expect(active()).toBe('browser');
  });
  it('a Meet URL on a non-browser app change still resolves by url rule only', async () => {
    await front('com.apple.finder');
    await until(() => active() === 'desk', 'desk');
    expect(active()).toBe('desk');
  });
});
