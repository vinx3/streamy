// Backgrounds and glass end to end in the daemon (docs/glass-spec.md 2, 3, 5): compile, preview,
// cost, the three routes, and the guarantee that a page without a background is unchanged.
import { afterAll, beforeAll, describe, expect, it, jest } from '@jest/globals';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { encodeMessage } from '@streamy/protocol';
import { flatPng, imagePixels } from '@streamy/render';
import { pagePutMessage } from '@streamy/scene';
import { startDaemon } from '../src/daemon.js';
import type { Daemon } from '../src/daemon.js';
import { sanitizeName, sniffImage } from '../src/backgrounds.js';
import type { DeviceLink } from '../src/link/types.js';
import { EMPTY_STATS } from '../src/link/types.js';

jest.setTimeout(90_000);

const noLink: DeviceLink = {
  send: () => Promise.resolve(false),
  beat: () => undefined,
  stats: () => EMPTY_STATS,
  close: () => Promise.resolve(),
};

const png = flatPng;

// Pages the regression hashes below were recorded from, with the code before backgrounds
// existed. They must compile to the same page.put bytes and the same asset bytes.
const PLAIN = `version: 1
plugins: [ core ]
profiles:
  - id: mix
    name: Mix
    grid: [ 4, 4 ]
    pages:
      - id: a
        title: Styles
        keys:
          - { id: s1, at: [0, 0], do: core.url, with: { url: "https://a.b" }, face: { icon: lucide:globe, label: Slab, tone: cyan } }
          - { id: s2, at: [1, 0], do: core.url, with: { url: "https://a.b" }, face: { icon: lucide:globe, label: Tint, tone: amber, plate: tint } }
          - { id: s3, at: [2, 0], do: core.url, with: { url: "https://a.b" }, face: { icon: lucide:globe, label: Solid, tone: lime, plate: solid } }
          - { id: s4, at: [3, 0], do: core.url, with: { url: "https://a.b" }, face: { icon: lucide:globe, label: Ghost, plate: ghost } }
          - { id: s5, at: [0, 1], span: [2, 2], tile: core.clock, with: { format: "%H:%M", size: xl } }
          - { id: s6, at: [2, 1], span: [2, 1], tile: core.stats, with: { metric: mem, history: 30 } }
          - { id: s7, at: [3, 3], do: core.url, with: { url: "https://a.b" }, face: { label: Only label, tone: rose, plate: tint } }
      - id: b
        title: Five
        grid: [ 5, 5 ]
        strip: false
        keys:
          - { id: t1, at: [0, 0], do: core.url, with: { url: "https://a.b" }, face: { icon: lucide:star, label: Five, tone: violet } }
          - { id: t2, at: [4, 4], tile: core.pomodoro, with: { work: 25, rest: 5 } }
`;
const BEFORE: Readonly<Record<string, { msg: string; blobs: string }>> = {
  'mix/a': { msg: '324ea09e5780be86', blobs: 'ca484e20851492ea' },
  'mix/b': { msg: '7543aea7a223f20b', blobs: 'dccc2a48f78d36a9' },
};

const LOOK = `version: 1
plugins: [ core ]
profiles:
  - id: desk
    name: Desk
    grid: [ 3, 3 ]
    background: { image: file:backgrounds/flat.png, dim: 0 }
    cards: glass
    pages:
      - id: home
        title: Desk
        keys:
          - { id: a, at: [0, 0], do: core.url, with: { url: "https://a.b" }, face: { icon: lucide:globe, label: Web } }
          - { id: b, at: [1, 1], tile: core.clock, with: { format: "%H:%M" } }
          - { id: c, at: [0, 2], span: [2, 1], do: core.url, with: { url: "https://a.b" }, face: { label: Wide, plate: tint, tone: azure } }
      - id: missing
        background: { image: file:backgrounds/nope.jpg }
        keys:
          - { id: a, at: [0, 0], do: core.url, with: { url: "https://a.b" }, face: { label: Web } }
      - id: dusk
        background: { image: builtin:dusk }
        keys:
          - { id: a, at: [0, 0], do: core.url, with: { url: "https://a.b" }, face: { label: Web } }
`;

async function daemonWith(yaml: string, files: Record<string, Uint8Array> = {}): Promise<Daemon> {
  const home = mkdtempSync(join(tmpdir(), 'streamy-glass-'));
  writeFileSync(join(home, 'streamy.yaml'), yaml);
  for (const [rel, bytes] of Object.entries(files)) {
    mkdirSync(join(home, 'assets', 'backgrounds'), { recursive: true });
    writeFileSync(join(home, 'assets', rel), bytes);
  }
  return startDaemon({
    home,
    device: join(home, 'no-such-port'),
    apiPort: 0,
    openEditor: false,
    fakeMac: true,
    console: false,
    watchConfig: false,
    linkFactory: () => noLink,
  });
}

const sha16 = (parts: readonly Uint8Array[]): string => {
  const h = createHash('sha256');
  for (const p of parts) h.update(p);
  return h.digest('hex').slice(0, 16);
};

describe('a page without a background', () => {
  it('compiles to the same page.put and asset bytes as before backgrounds existed', async () => {
    for (const yaml of [
      PLAIN,
      PLAIN.replace('grid: [ 4, 4 ]', 'grid: [ 4, 4 ]\n    cards: solid'),
    ]) {
      const d = await daemonWith(yaml);
      try {
        for (const pr of d.deck.pages) {
          const id = `${pr.profile.id}/${pr.def.id}`;
          const c = await d.deck.compile(pr, false);
          const msg = sha16([encodeMessage(pagePutMessage(c.page) as never)]);
          expect({ id, msg, blobs: sha16(c.blobs.map((b) => b.bytes)) }).toEqual({
            id,
            ...BEFORE[id],
          });
          expect(c.cost.background).toBe('none');
        }
      } finally {
        await d.stop();
      }
    }
  });
});

describe('a page with a background and glass cards', () => {
  let d: Daemon;
  beforeAll(async () => {
    d = await daemonWith(LOOK, { 'backgrounds/flat.png': png(64, 64, '#406080') });
  });
  afterAll(async () => {
    await d.stop();
  });
  const page = (id: string) => {
    const pr = d.deck.pages.find((p) => p.def.id === id);
    if (!pr) throw new Error(id);
    return pr;
  };

  it('uploads one plate per key and lets the device derive pressed and ghost', async () => {
    const c = await d.deck.compile(page('home'), false);
    const keys = c.page.n.slice(0, 3);
    for (const k of keys) {
      expect(k.pl?.[0]).toBeTruthy();
      expect(k.pl?.slice(1)).toEqual([null, null, null]);
    }
  });

  it('fills empty cells with plate-only keys that send nothing and do not darken', async () => {
    const c = await d.deck.compile(page('home'), false);
    const fillers = c.page.n.slice(3);
    // empty: row 0 cols 1-2, row 1 col 0 and col 2, row 2 col 2
    expect(fillers.map((k) => k.r)).toEqual([
      [160, 28, 320, 151],
      [0, 179, 160, 151],
      [320, 179, 160, 151],
      [320, 330, 160, 150],
    ]);
    for (const k of fillers) {
      expect(k.g).toBe(0);
      expect(k.n).toBeUndefined();
      expect(k.pl?.[1]).toEqual(k.pl?.[0]);
    }
    expect(c.page.n.map((k) => k.k)).toEqual(c.page.n.map((_, i) => i));
  });

  it('every pixel outside the card bodies shows the background; the strip stays', async () => {
    const pr = page('home');
    const img = await imagePixels(await d.deck.previewPng(pr));
    const px = (x: number, y: number): number[] => [
      ...img.data.slice((y * 480 + x) * 4, (y * 480 + x) * 4 + 3),
    ];
    const near = (a: number[], b: number[]): boolean =>
      a.every((v, i) => Math.abs(v - (b[i] ?? 0)) <= 8);
    const want = [0x40, 0x60, 0x80];
    // gutters between cells, the outer edge, inside empty cells
    for (const [x, y] of [
      [160, 100],
      [159, 100],
      [2, 300],
      [478, 470],
      [240, 30],
      [400, 100],
      [80, 250],
      [400, 400],
      [319, 470],
    ] as const) {
      expect({ x, y, ok: near(px(x, y), want) }).toEqual({ x, y, ok: true });
    }
    // the strip is the theme background, as the device draws it
    expect(near(px(200, 10), [5, 6, 8])).toBe(true);
  });

  it('a missing image is a warning: the page uses the theme background', async () => {
    const c = await d.deck.compile(page('missing'), false);
    expect(c.cost.background).toBe('missing');
    expect(c.page.n).toHaveLength(1);
    const logs = (await (
      await fetch(`${d.apiUrl}/api/v1/logs`, { headers: { authorization: `Bearer ${d.token}` } })
    ).json()) as { msg: string }[];
    expect(logs.some((l) => l.msg.includes('page background unavailable'))).toBe(true);
  });

  it('reports the cost of the page the editor shows in status.page', async () => {
    const auth = { authorization: `Bearer ${d.token}` };
    const r = await fetch(`${d.apiUrl}/api/v1/editing`, {
      method: 'POST',
      headers: { ...auth, 'content-type': 'application/json' },
      body: JSON.stringify({ profile: 'desk', page: 'dusk' }),
    });
    expect(r.status).toBe(200);
    await fetch(`${d.apiUrl}/api/v1/preview/page?profile=desk&page=dusk`, { headers: auth });
    const s = (await (await fetch(`${d.apiUrl}/api/v1/status`, { headers: auth })).json()) as {
      page: { page: string; assetBytes: number; coldLoadMs: number; background: string };
    };
    expect(s.page.page).toBe('desk/dusk');
    expect(s.page.background).toBe('ok');
    expect(s.page.assetBytes).toBeGreaterThan(1000);
    // 40 KB/s at the default 500 kbaud
    expect(s.page.coldLoadMs).toBeGreaterThanOrEqual(
      Math.round((s.page.assetBytes / 40_000) * 1000),
    );
  });
});

describe('background routes', () => {
  let d: Daemon;
  let home: string;
  const auth = (): Record<string, string> => ({ authorization: `Bearer ${d.token}` });
  beforeAll(async () => {
    d = await daemonWith(LOOK, { 'backgrounds/flat.png': png(64, 64, '#406080') });
    home = dirname(d.store.path);
  });
  afterAll(async () => {
    await d.stop();
  });

  it('lists the built-ins and the images in assets/backgrounds', async () => {
    const r = await fetch(`${d.apiUrl}/api/v1/backgrounds`, { headers: auth() });
    expect(r.status).toBe(200);
    const list = (await r.json()) as { ref: string; kind: string; bytes?: number }[];
    expect(list.filter((b) => b.kind === 'builtin').map((b) => b.ref)).toEqual([
      'builtin:dusk',
      'builtin:ocean',
      'builtin:ember',
      'builtin:forest',
      'builtin:aurora',
      'builtin:graphite',
    ]);
    const file = list.find((b) => b.ref === 'file:backgrounds/flat.png');
    expect(file?.kind).toBe('file');
    expect(file?.bytes).toBeGreaterThan(0);
  });

  it('serves thumbnails at the asked size', async () => {
    for (const ref of ['builtin:aurora', 'file:backgrounds/flat.png']) {
      const r = await fetch(
        `${d.apiUrl}/api/v1/backgrounds/thumb?ref=${encodeURIComponent(ref)}&px=96`,
        { headers: auth() },
      );
      expect(r.status).toBe(200);
      expect(r.headers.get('content-type')).toBe('image/png');
      const b = Buffer.from(await r.arrayBuffer());
      expect([b.readUInt32BE(16), b.readUInt32BE(20)]).toEqual([96, 96]);
    }
    const bad = await fetch(`${d.apiUrl}/api/v1/backgrounds/thumb?ref=builtin:nope`, {
      headers: auth(),
    });
    expect(bad.status).toBe(404);
    const escape = await fetch(
      `${d.apiUrl}/api/v1/backgrounds/thumb?ref=${encodeURIComponent('file:../streamy.yaml')}`,
      { headers: auth() },
    );
    expect(escape.status).toBe(400);
  });

  it('stores an upload under a sanitised name and returns its ref', async () => {
    const body = png(32, 32, '#ff0000');
    const r = await fetch(
      `${d.apiUrl}/api/v1/upload?name=${encodeURIComponent('../../Évil Name!.PNG')}`,
      { method: 'POST', headers: { ...auth(), 'content-type': 'image/png' }, body },
    );
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ ref: 'file:backgrounds/evil-name.png', bytes: body.length });
    // same bytes again: same file; different bytes under the same name: a numbered name
    const again = await fetch(`${d.apiUrl}/api/v1/upload?name=evil-name.png`, {
      method: 'POST',
      headers: auth(),
      body,
    });
    expect(((await again.json()) as { ref: string }).ref).toBe('file:backgrounds/evil-name.png');
    const other = await fetch(`${d.apiUrl}/api/v1/upload?name=evil-name.png`, {
      method: 'POST',
      headers: auth(),
      body: png(32, 32, '#00ff00'),
    });
    expect(((await other.json()) as { ref: string }).ref).toBe('file:backgrounds/evil-name-2.png');
    const dir = join(home, 'assets', 'backgrounds');
    expect(readdirSync(dir).sort()).toEqual(['evil-name-2.png', 'evil-name.png', 'flat.png']);
    expect(existsSync(join(home, 'evil-name.png'))).toBe(false);
  });

  it('refuses what is not a PNG, JPEG or WebP image (415) and bodies over 12 MB (413)', async () => {
    const post = (body: Uint8Array, h: Record<string, string> = auth()) =>
      fetch(`${d.apiUrl}/api/v1/upload?name=x`, { method: 'POST', headers: h, body });
    expect((await post(new TextEncoder().encode('hello'))).status).toBe(415);
    const fake = png(8, 8, '#fff').slice(0, 40); // PNG magic, truncated: does not decode
    expect((await post(fake)).status).toBe(415);
    expect((await post(new Uint8Array(0))).status).toBe(415);
    const big = new Uint8Array(12 * 1024 * 1024 + 1);
    big.set(png(8, 8, '#fff'));
    expect((await post(big)).status).toBe(413);
    expect(readdirSync(join(home, 'assets', 'backgrounds'))).not.toContain('x.png');
  });

  it('needs the token and refuses foreign origins', async () => {
    const body = png(8, 8, '#fff');
    const none = await fetch(`${d.apiUrl}/api/v1/upload?name=t`, { method: 'POST', body });
    expect(none.status).toBe(401);
    const list = await fetch(`${d.apiUrl}/api/v1/backgrounds`);
    expect(list.status).toBe(401);
    const thumb = await fetch(
      `${d.apiUrl}/api/v1/backgrounds/thumb?ref=builtin:dusk&token=${d.token}`,
    );
    expect(thumb.status).toBe(200);
    const foreign = await fetch(`${d.apiUrl}/api/v1/upload?name=t`, {
      method: 'POST',
      headers: { ...auth(), origin: 'https://evil.example' },
      body,
    });
    expect(foreign.status).toBe(403);
  });
});

describe('upload helpers', () => {
  it('sniffs PNG, JPEG and WebP by magic bytes', () => {
    expect(sniffImage(png(2, 2, '#000'))).toBe('png');
    expect(sniffImage(Uint8Array.from([0xff, 0xd8, 0xff, 0xe0]))).toBe('jpeg');
    expect(sniffImage(new TextEncoder().encode('RIFF\0\0\0\0WEBPVP8 '))).toBe('webp');
    expect(sniffImage(new TextEncoder().encode('GIF89a'))).toBeUndefined();
  });

  it('sanitises names to a safe stem', () => {
    expect(sanitizeName('My Photo (1).JPG')).toBe('my-photo-1');
    expect(sanitizeName('../../etc/passwd')).toBe('passwd');
    expect(sanitizeName('...')).toBe('background');
    expect(sanitizeName('São Paulo.webp')).toBe('sao-paulo');
  });
});
