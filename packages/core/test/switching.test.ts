// Launcher keys and sticky manual navigation (docs/packs-spec.md section 5.1): the real daemon
// against an in-memory device. `agenda` follows no app and is reached by a key on Desk; `chat`
// follows an app and has a page with the same id, so `core.nav` must name its profile.
import { afterAll, beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { memoryDuplexPair } from '@streamy/protocol';
import { startDaemon } from '../src/daemon.js';
import type { Daemon } from '../src/daemon.js';
import { EndpointLink } from '../src/link/endpoint-link.js';
import { FakeDevice } from './fake-device.js';

jest.setTimeout(60_000);

const CONFIG = `version: 1
device: { port: auto, maxBaud: 115200, rotation: 0, brightness: 80,
  gestures: { swipeUp: { profile: agenda } } }
plugins: [core]
switching: { mode: auto, debounceMs: 40 }
profiles:
  - id: desk
    name: Desk
    grid: [3, 3]
    pages:
      - id: home
        keys:
          - { id: open-agenda, at: [0, 0], do: core.nav, with: { profile: agenda, page: main },
              face: { icon: lucide:calendar-days, label: Calendar } }
          - { id: vol, at: [1, 0], do: core.volume, with: { delta: 6 } }
  - id: chat
    name: Chat
    when: [{ app: com.tinyspeck.slackmacgap }]
    grid: [3, 3]
    pages:
      - id: main
        keys:
          - { id: jump, at: [0, 0], do: core.hotkey, with: { keys: cmd+k } }
  - id: agenda
    name: Agenda
    grid: [3, 3]
    pages:
      - id: main
        keys:
          - { id: back, at: [0, 0], do: core.nav, with: { back: true } }
          - { id: home, at: [1, 0], do: core.nav, with: { home: true } }
`;

async function until(cond: () => boolean, what: string, ms = 10_000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timeout: ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}
const pause = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

let d: Daemon;
let dev: FakeDevice | undefined;
const device = (): FakeDevice => dev as FakeDevice;
const wire = (id: string): number => {
  const pages = (d.deck.status()['pages'] ?? []) as unknown as { id: string; wire: number }[];
  const p = pages.find((x) => x.id === id);
  if (!p) throw new Error(`no page ${id}`);
  return p.wire;
};
const front = async (bundleId: string): Promise<void> => {
  await fetch(`${d.apiUrl}/api/v1/test/frontmost`, {
    method: 'POST',
    headers: { authorization: `Bearer ${d.token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ bundleId, name: bundleId }),
  });
};
const shows = (id: string): Promise<void> =>
  until(() => device().shown === wire(id), `${id} shown (device shows ${device().shown})`);
const press = async (profile: string, page: string, key: string): Promise<void> => {
  expect((await d.deck.press(page, key, 'tap', 'cli', profile))?.ok).toBe(true);
};

beforeAll(async () => {
  const home = mkdtempSync(join(tmpdir(), 'streamy-switching-'));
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

beforeEach(async () => {
  // Start every case on Desk with an app no profile follows in front.
  await front('com.apple.Terminal');
  // a home gesture's visit is to Desk itself: nothing to press, just end it
  if (d.deck.manualVisit === 'desk') d.deck.manualVisit = null;
  else if (d.deck.manualVisit) await press(d.deck.activeProfile, 'main', 'home');
  await shows('desk/home');
  expect(d.deck.manualVisit).toBeNull();
});

describe('launcher keys', () => {
  it('lowers to a device-local nav to the named profile, not the first page called main', () => {
    const page = device().pages.get(wire('desk/home')) as { n: { act?: number[] }[] };
    expect(page.n[0]?.act).toEqual([1, wire('agenda/main')]);
  });

  it('pressing the launcher shows the profile; back returns to where you came from', async () => {
    await press('desk', 'home', 'open-agenda');
    await shows('agenda/main');
    expect(d.deck.activeProfile).toBe('agenda');
    expect(d.deck.manualVisit).toBe('agenda');
    await press('agenda', 'main', 'back');
    await shows('desk/home');
    expect(d.deck.manualVisit).toBeNull();
  });
});

describe('sticky manual navigation', () => {
  it('a manual visit survives a focus change to an app no profile follows', async () => {
    await press('desk', 'home', 'open-agenda');
    await shows('agenda/main');
    await front('com.apple.Notes');
    await pause(300);
    await front('com.apple.finder');
    await pause(300);
    expect(device().shown).toBe(wire('agenda/main'));
    expect(d.deck.activeProfile).toBe('agenda');
  });

  it('a followed app takes over; when it loses focus the visit comes back', async () => {
    await press('desk', 'home', 'open-agenda');
    await shows('agenda/main');
    await front('com.tinyspeck.slackmacgap');
    await shows('chat/main');
    expect(d.deck.manualVisit).toBe('agenda');
    await front('com.apple.Notes');
    await shows('agenda/main');
  });

  it('home ends the visit, and focus changes then follow the rules again', async () => {
    await press('desk', 'home', 'open-agenda');
    await shows('agenda/main');
    await press('agenda', 'main', 'home');
    await shows('desk/home');
    expect(d.deck.manualVisit).toBeNull();
    await front('com.tinyspeck.slackmacgap');
    await shows('chat/main');
    await front('com.apple.Notes');
    await shows('desk/home');
  });

  it('without a manual visit, app-aware switching is unchanged', async () => {
    await front('com.tinyspeck.slackmacgap');
    await shows('chat/main');
    expect(d.deck.manualVisit).toBeNull();
    await front('com.apple.Notes');
    await shows('desk/home');
    expect(d.deck.activeProfile).toBe('desk');
  });

  it('follows device-local navigation reported by ev.page', async () => {
    const dv = device();
    // the device ran the launcher key on its own and reports the page it went to
    dv.shown = wire('agenda/main');
    dv.emit('ev.page', { p: wire('agenda/main'), rev: 0, e: 3 });
    await until(() => d.deck.manualVisit === 'agenda', 'visit from the device');
    expect(d.deck.activeProfile).toBe('agenda');
    await front('com.apple.Notes');
    await pause(300);
    expect(dv.shown).toBe(wire('agenda/main'));
    // and its local back
    dv.shown = wire('desk/home');
    dv.emit('ev.page', { p: wire('desk/home'), rev: 0, e: 3 });
    await until(() => d.deck.manualVisit === null, 'visit ended on the device');
    expect(d.deck.activeProfile).toBe('desk');
  });
});

describe('home gesture (swipe down from the top edge)', () => {
  const gesture = (): void =>
    device().emit('ev.swipe', { e: 4, edge: true, from: device().shown, to: null });

  it('is enabled on the device through sys.set by default', () => {
    expect(device().last('sys.set')?.homeGesture).toBe(1);
  });

  it('from an app profile goes to the default profile home and sticks', async () => {
    await front('com.tinyspeck.slackmacgap');
    await shows('chat/main');
    gesture();
    await shows('desk/home');
    expect(d.deck.activeProfile).toBe('desk');
    expect(d.deck.manualVisit).toBe('desk');
    await pause(300);
    expect(device().shown).toBe(wire('desk/home'));
  });

  it('done again while the app is still in front returns to its profile', async () => {
    await front('com.tinyspeck.slackmacgap');
    await shows('chat/main');
    gesture();
    await shows('desk/home');
    gesture();
    await shows('chat/main');
    expect(d.deck.manualVisit).toBeNull();
    expect(d.deck.activeProfile).toBe('chat');
  });

  it('app-following resumes on the next focus change', async () => {
    await front('com.tinyspeck.slackmacgap');
    await shows('chat/main');
    gesture();
    await shows('desk/home');
    await front('com.apple.Notes');
    await pause(200);
    await front('com.tinyspeck.slackmacgap');
    await shows('chat/main');
  });

  it('on home with nothing to return to it acknowledges with a toast', async () => {
    const toasts = device().count('toast');
    gesture();
    await until(() => device().count('toast') > toasts, 'toast');
    expect(device().last('toast')?.s).toBe('Home');
    expect(device().shown).toBe(wire('desk/home'));
  });
});

describe('up gesture (swipe up from the bottom edge)', () => {
  const gesture = (): void =>
    device().emit('ev.swipe', { e: 3, edge: true, from: device().shown, to: null });

  it('is enabled on the device through sys.set when a target is configured', () => {
    expect(device().last('sys.set')?.swipeUp).toBe(1);
  });

  it('shows the configured page as a manual visit and sticks', async () => {
    gesture();
    await shows('agenda/main');
    expect(d.deck.activeProfile).toBe('agenda');
    expect(d.deck.manualVisit).toBe('agenda');
    await front('com.apple.Notes');
    await pause(300);
    expect(device().shown).toBe(wire('agenda/main'));
  });

  it('done again returns to the page it came from', async () => {
    await front('com.tinyspeck.slackmacgap');
    await shows('chat/main');
    gesture();
    await shows('agenda/main');
    gesture();
    await shows('chat/main');
    expect(d.deck.manualVisit).toBeNull();
    expect(d.deck.activeProfile).toBe('chat');
  });

  it('on the target with nothing to return to it acknowledges with a toast', async () => {
    // reached by its key: the gesture has nowhere to go back to
    await press('desk', 'home', 'open-agenda');
    await shows('agenda/main');
    const toasts = device().count('toast');
    gesture();
    await until(() => device().count('toast') > toasts, 'toast');
    expect(device().last('toast')?.s).toBe('Agenda');
    expect(device().shown).toBe(wire('agenda/main'));
  });

  it('the home gesture still goes home from the target', async () => {
    gesture();
    await shows('agenda/main');
    device().emit('ev.swipe', { e: 4, edge: true, from: device().shown, to: null });
    await shows('desk/home');
  });
});
