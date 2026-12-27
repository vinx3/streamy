// Host-side residency of the device's decoded asset cache (residency.ts, deck.ts): the planner on
// its own, then the real daemon against an in-memory device whose cache holds only two of the
// pages it cycles through. A page must never reach the screen with an asset missing.
import { afterAll, beforeAll, describe, expect, it, jest } from '@jest/globals';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { memoryDuplexPair } from '@streamy/protocol';
import { startDaemon } from '../src/daemon.js';
import type { Daemon } from '../src/daemon.js';
import { EndpointLink } from '../src/link/endpoint-link.js';
import { CACHE_MARGIN, ENTRY_OVERHEAD, planResidency } from '../src/residency.js';
import type { ResidentPage } from '../src/residency.js';
import { FakeDevice, referencedIds } from './fake-device.js';
import type { FakeDeviceOptions } from './fake-device.js';

jest.setTimeout(120_000);

const page = (id: number, assets: Record<string, number>): ResidentPage => ({
  id,
  assets: new Map(Object.entries(assets)),
});

describe('planResidency', () => {
  const o = ENTRY_OVERHEAD;

  it('keeps the shown page and the most recently shown pages that fit, in order', () => {
    const plan = planResidency(
      [page(1, { a: 100 }), page(2, { b: 100 }), page(3, { c: 100 }), page(4, { d: 100 })],
      3 * (100 + o),
    );
    expect(plan.keep).toEqual([1, 2, 3]);
    expect(plan.cold).toEqual([4]);
    expect(plan.bytes).toBe(3 * (100 + o));
  });

  it('drops the least recently shown pages first, and every page older than one that missed', () => {
    // page 3 does not fit next to 1 and 2; page 4 would, but it is older than 3
    const plan = planResidency(
      [page(1, { a: 100 }), page(2, { b: 100 }), page(3, { c: 500 }), page(4, { d: 10 })],
      400,
    );
    expect(plan.keep).toEqual([1, 2]);
    expect(plan.cold).toEqual([3, 4]);
  });

  it('counts an asset shared by two pages once (non-glass plates of one style and tone)', () => {
    const plan = planResidency(
      [page(1, { plate: 48_320, i1: 700 }), page(2, { plate: 48_320, i2: 700 })],
      48_320 + 1400 + 3 * o,
    );
    expect(plan.keep).toEqual([1, 2]);
    expect(plan.bytes).toBe(48_320 + 1400 + 3 * o);
  });

  it('counts glass plates in full: they are unique per key', () => {
    const glass = Object.fromEntries(Array.from({ length: 9 }, (_, i) => [`g${i}`, 48_320]));
    const flat = { plate: 48_320 };
    const plan = planResidency([page(1, flat), page(2, glass)], 9 * 48_320);
    expect(plan.keep).toEqual([1]);
    expect(plan.cold).toEqual([2]);
    expect(planResidency([page(2, glass)], 0).bytes).toBe(9 * (48_320 + o));
  });

  it('keeps the page on screen even when it alone is over budget', () => {
    const plan = planResidency([page(1, { a: 1000 }), page(2, { b: 1 })], 10);
    expect(plan.keep).toEqual([1]);
    expect(plan.cold).toEqual([2]);
  });
});

// Four plain pages in one profile, every page a different tone and its own labels, so no two
// pages share an asset; a fifth page on glass over the built-in background.
const keys = (prefix: string, tone: string, n = 6): string =>
  Array.from(
    { length: n },
    (_, i) =>
      `          - { id: k${i}, at: [${i % 3}, ${Math.floor(i / 3)}], do: core.hotkey, ` +
      `with: { keys: cmd+${i} }, face: { label: "${prefix} ${i}", tone: ${tone} } }`,
  ).join('\n');
const CONFIG = `version: 1
device: { port: auto, maxBaud: 115200, rotation: 0, brightness: 80 }
plugins: [core]
switching: { mode: manual }
profiles:
  - id: p
    name: P
    grid: [3, 3]
    pages:
      - id: a
        keys:
${keys('Alpha', 'azure')}
      - id: b
        keys:
${keys('Bravo', 'mint')}
      - id: c
        keys:
${keys('Charlie', 'rose')}
      - id: d
        keys:
${keys('Delta', 'amber')}
  - id: g
    name: G
    grid: [3, 3]
    background: { image: builtin:dusk }
    cards: glass
    pages:
      - id: glass
        keys:
${keys('Glass', 'violet', 3)}
`;

async function until(cond: () => boolean, what: string, ms = 15_000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timeout: ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

interface Rig {
  readonly d: Daemon;
  readonly dev: () => FakeDevice;
  readonly wire: (id: string) => number;
  readonly show: (profile: string, page: string) => Promise<void>;
}

async function rig(opts: FakeDeviceOptions, config = CONFIG): Promise<Rig> {
  const home = mkdtempSync(join(tmpdir(), 'streamy-residency-'));
  writeFileSync(join(home, 'streamy.yaml'), config);
  let dev: FakeDevice | undefined;
  const d = await startDaemon({
    home,
    device: 'auto',
    apiPort: 0,
    openEditor: false,
    fakeMac: true,
    console: false,
    watchConfig: false,
    linkFactory: (_o, h) => {
      const [a, b] = memoryDuplexPair();
      dev = new FakeDevice(b, 0x35493e2f, { maxBaud: 115200, ...opts });
      const link = new EndpointLink(
        a,
        { role: 'host', window: 1, maxBaud: 115200, badBauds: [], nonce: 0x1234 },
        h,
      );
      link.start();
      return link;
    },
  });
  await until(() => d.deck.lastSync !== undefined, 'first sync', 60_000);
  const device = (): FakeDevice => dev as FakeDevice;
  const wire = (id: string): number => {
    const pages = (d.deck.status()['pages'] ?? []) as unknown as { id: string; wire: number }[];
    const p = pages.find((x) => x.id === id);
    if (!p) throw new Error(`no page ${id}`);
    return p.wire;
  };
  const show = async (profile: string, pg: string): Promise<void> => {
    expect(d.deck.setEditing({ profile, page: pg })).toBe(true);
    await until(() => device().shown === wire(`${profile}/${pg}`), `${profile}/${pg} shown`);
    await d.deck.enqueue('settle', async () => undefined);
  };
  return { d, dev: device, wire, show };
}

const PLAIN = ['a', 'b', 'c', 'd'] as const;

describe('the daemon keeps the device cache to the pages that fit', () => {
  let r: Rig;
  let glassCache = 0;

  beforeAll(async () => {
    // measure each page's decoded size with an unlimited cache
    const big = await rig({});
    for (const p of PLAIN) await big.show('p', p);
    await big.show('g', 'glass');
    // decoded bytes of the union of some pages' assets, from the renderer's blobs (pages
    // share the neutral plate states; only labels and the tinted active plate differ)
    const dv = big.dev();
    const union = (ids: string[]): number => {
      const all = new Set<string>();
      for (const id of ids) for (const a of referencedIds(dv.pages.get(big.wire(id)))) all.add(a);
      let n = 0;
      for (const a of all) {
        const blob = big.d.deck.deps.renderer.blob(new Uint8Array(Buffer.from(a, 'hex')));
        if (!blob) throw new Error(`no blob ${a}`);
        n += blob.w * blob.h * ([0, 1, 2, 3][blob.fmt] ?? 0) + ENTRY_OVERHEAD;
      }
      return n;
    };
    const three = union(['p/a', 'p/b', 'p/c']);
    const four = union(['p/a', 'p/b', 'p/c', 'p/d']);
    // room for three plain pages (home `p/a`, always pinned, and two more), never four
    const budget = three + Math.floor((four - three) / 2);
    expect(four).toBeGreaterThan(budget);
    expect(union(['p/a', 'p/c', 'p/d'])).toBeLessThanOrEqual(budget);
    // the glass rig: the glass page and one plain page fit, not two plain pages beside it
    const withGlass = union(['g/glass', 'p/a']);
    const glassBudget = withGlass + Math.floor((union(['g/glass', 'p/a', 'p/b']) - withGlass) / 2);
    glassCache = Math.ceil(glassBudget / CACHE_MARGIN);
    await big.d.stop();
    big.dev().stop();
    r = await rig({ cacheBytes: Math.ceil(budget / CACHE_MARGIN) });
  });

  afterAll(async () => {
    await r.d.stop();
    r.dev().stop();
  });

  it('cycling through more pages than fit never shows a page with missing assets', async () => {
    const dev = r.dev();
    for (let round = 0; round < 3; round++) {
      for (const p of PLAIN) {
        await r.show('p', p);
        expect(dev.cacheUsed()).toBeLessThanOrEqual(dev.opts.cacheBytes ?? 0);
        // what is on screen is complete
        const shown = referencedIds(dev.pages.get(dev.shown));
        expect([...shown].filter((id) => !dev.assets.has(id))).toEqual([]);
      }
    }
    expect(dev.holes).toEqual([]);
    // the host made room with asset.drop: the device never had to evict on its own
    expect(dev.evictions).toBe(0);
    expect(dev.count('asset.drop')).toBeGreaterThan(0);
  });

  it('drops the least recently shown page first, never the pinned home page', async () => {
    const dev = r.dev();
    await r.show('p', 'b');
    await r.show('p', 'c');
    await r.show('p', 'd');
    // home (p/a, first page of the default profile) is pinned second; b is the oldest and goes
    expect(r.d.deck.residency().warm).toEqual(['p/d', 'p/a', 'p/c']);
    const only = (p: string): Set<string> => referencedIds(dev.pages.get(r.wire(p)));
    const kept = new Set([...only('p/a'), ...only('p/c'), ...only('p/d')]);
    const bOnly = [...only('p/b')].filter((id) => !kept.has(id));
    expect(bOnly.length).toBeGreaterThan(0);
    expect(bOnly.filter((id) => dev.assets.has(id))).toEqual([]);
    for (const p of ['p/a', 'p/c', 'p/d']) {
      expect([...only(p)].filter((id) => !dev.assets.has(id))).toEqual([]);
    }
    await r.show('p', 'c');
    expect(r.d.deck.residency().warm).toEqual(['p/c', 'p/a', 'p/d']);
    expect(dev.holes).toEqual([]);
  });

  it('the home gesture lands on a complete page with nothing to upload', async () => {
    const dev = r.dev();
    for (const p of ['b', 'c', 'd', 'b', 'c', 'd']) await r.show('p', p);
    expect(r.d.deck.setEditing(null)).toBe(true);
    const uploads = dev.uploads;
    const holes = dev.holes.length;
    dev.emit('ev.swipe', { e: 4, edge: true, from: dev.shown, to: null });
    await until(() => dev.shown === r.wire('p/a'), 'home shown');
    await r.d.deck.enqueue('settle', async () => undefined);
    expect(dev.uploads).toBe(uploads);
    expect(dev.holes.length).toBe(holes);
  });

  it('accounts a glass page cell by cell (unique plates) and still shows it whole', async () => {
    const g = await rig({ cacheBytes: glassCache });
    try {
      const dev = g.dev();
      await g.show('p', 'a');
      await g.show('g', 'glass');
      // a glass page draws the background into every cell: one unique plate per cell, so the
      // page holds about nine plates where a plain page of one tone shares one set
      const plates = (p: string): Set<string> => {
        const pg = dev.pages.get(g.wire(p)) as { n: { pl?: (Uint8Array | null)[] }[] } | undefined;
        return new Set(
          (pg?.n ?? []).flatMap((k) => (k.pl?.[0] ? [Buffer.from(k.pl[0]).toString('hex')] : [])),
        );
      };
      const glassPlates = plates('g/glass').size;
      expect(glassPlates).toBeGreaterThanOrEqual(3);
      expect(plates('p/a').size).toBe(1);
      const glass = g.d.deck.pageResidency('g', 'glass');
      const plain = g.d.deck.pageResidency('p', 'a');
      expect((glass?.bytes ?? 0) > 2 * (plain?.bytes ?? 0)).toBe(true);
      expect(g.d.deck.residency().warm).toEqual(['g/glass', 'p/a']);
      // b does not fit beside glass + a: home (p/a) is pinned, so glass goes cold
      await g.show('p', 'b');
      const warm = g.d.deck.residency().warm;
      expect(warm.slice(0, 2)).toEqual(['p/b', 'p/a']);
      expect(warm).not.toContain('g/glass'); // the freed room goes to plain pages
      await g.show('g', 'glass');
      expect(g.d.deck.residency().bytes).toBeLessThanOrEqual(g.d.deck.residency().budget);
      expect(dev.holes).toEqual([]);
      // (this cache is too tight for glass + home + the page leaving the screen at once: the
      // device may evict during that switch, never what is shown; the main rig covers home)
      expect(dev.cacheUsed()).toBeLessThanOrEqual(glassCache);
    } finally {
      await g.d.stop();
      g.dev().stop();
    }
  });

  it('answers ev.need for the shown page by uploading what is missing, without a re-put', async () => {
    const dev = r.dev();
    await r.show('p', 'a');
    const puts = dev.count('page.put');
    // the device lost one of the shown page's assets and says so
    const lost = [...referencedIds(dev.pages.get(dev.shown))][0] as string;
    dev.assets.delete(lost);
    dev.emit('ev.need', { n: [new Uint8Array(Buffer.from(lost, 'hex'))] });
    await until(() => dev.assets.has(lost), 'lost asset re-uploaded');
    expect(dev.count('page.put')).toBe(puts);
  });
});

// A stats tile (CPU) on a device with the native spark layer: the sparkline is a `spark` layer
// updated by `push` patches, never a rasterised ink re-uploaded every second.
const STATS = `version: 1
device: { port: auto, maxBaud: 115200, rotation: 0, brightness: 80 }
plugins: [core]
switching: { mode: manual }
profiles:
  - id: s
    name: S
    grid: [3, 3]
    pages:
      - id: main
        keys:
          - { id: cpu, at: [0, 0], tile: core.stats, with: { metric: cpu, history: 30 } }
          - { id: mem, at: [1, 0], tile: core.stats, with: { metric: mem, history: 30 } }
`;

describe('native sparklines', () => {
  it('lowers a stats tile to a spark layer and updates it without uploading assets', async () => {
    const s = await rig({ spark: true }, STATS);
    try {
      const dev = s.dev();
      const page = dev.pages.get(s.wire('s/main')) as { n: { n?: { y: number }[] }[] };
      expect(page.n[0]?.n?.some((l) => l.y === 7)).toBe(true);
      const uploads = dev.uploads;
      const patches = (): number => dev.count('page.patch');
      const p0 = patches();
      await until(() => patches() >= p0 + 3, 'three stats updates', 10_000);
      expect(dev.uploads).toBe(uploads);
      const pushes = dev.received.filter(
        (m) =>
          m.t === 'page.patch' &&
          JSON.stringify(m.body, (_k, v: unknown) =>
            v instanceof Uint8Array ? `#${v.length}` : v,
          ).includes('"push"'),
      );
      expect(pushes.length).toBeGreaterThan(0);
    } finally {
      await s.d.stop();
      s.dev().stop();
    }
  });

  it('keeps the rasterised sparkline for firmware without the spark layer', async () => {
    const s = await rig({}, STATS);
    try {
      const page = s.dev().pages.get(s.wire('s/main')) as { n: { n?: { y: number }[] }[] };
      expect(page.n[0]?.n?.some((l) => l.y === 7)).toBe(false);
    } finally {
      await s.d.stop();
      s.dev().stop();
    }
  });
});
