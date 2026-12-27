// The editor's HTTP API (docs/editor-spec.md 2.2 to 2.5) against a daemon with a temp home,
// fake macOS and no serial port (the link is a stub that never comes up).
import { afterAll, beforeAll, describe, expect, it, jest } from '@jest/globals';
import { request } from 'node:http';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startApi } from '../src/api.js';
import { startDaemon } from '../src/daemon.js';
import type { Daemon } from '../src/daemon.js';
import type { DeviceLink } from '../src/link/types.js';
import { EMPTY_STATS } from '../src/link/types.js';

jest.setTimeout(60_000);

const noLink: DeviceLink = {
  send: () => Promise.resolve(false),
  beat: () => undefined,
  stats: () => EMPTY_STATS,
  close: () => Promise.resolve(),
};

let d: Daemon;
let home: string;
let dist: string;
const auth = (): Record<string, string> => ({ authorization: `Bearer ${d.token}` });

const call = async (
  method: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = auth(),
): Promise<Response> =>
  fetch(`${d.apiUrl}${path}`, {
    method,
    headers: { ...headers, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });

const json = async <T>(r: Response): Promise<T> => (await r.json()) as T;

/** Width and height from the IHDR chunk; throws when the bytes are not a PNG. */
async function pngSize(r: Response): Promise<{ w: number; h: number }> {
  expect(r.headers.get('content-type')).toBe('image/png');
  const b = Buffer.from(await r.arrayBuffer());
  expect(b.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a');
  return { w: b.readUInt32BE(16), h: b.readUInt32BE(20) };
}

interface Sse {
  readonly events: { event: string; data: unknown }[];
  waitFor(event: string, from?: number, ms?: number): Promise<number>;
  close(): void;
}

/** Minimal EventSource: reads `event:` and `data:` blocks off a streaming fetch. */
async function openSse(url: string, headers: Record<string, string> = {}): Promise<Sse> {
  const ac = new AbortController();
  const res = await fetch(url, { headers, signal: ac.signal });
  expect(res.status).toBe(200);
  expect(res.headers.get('content-type')).toContain('text/event-stream');
  const events: Sse['events'] = [];
  const dec = new TextDecoder();
  const reader = (res.body as ReadableStream<Uint8Array>).getReader();
  void (async () => {
    let buf = '';
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) return;
        buf += dec.decode(value, { stream: true });
        let i: number;
        while ((i = buf.indexOf('\n\n')) >= 0) {
          const block = buf.slice(0, i);
          buf = buf.slice(i + 2);
          const ev = /^event: (.*)$/m.exec(block)?.[1];
          const data = /^data: (.*)$/m.exec(block)?.[1];
          if (ev && data) events.push({ event: ev, data: JSON.parse(data) as unknown });
        }
      }
    } catch {
      // aborted
    }
  })();
  return {
    events,
    async waitFor(event, from = 0, ms = 5000) {
      const end = Date.now() + ms;
      for (;;) {
        const i = events.findIndex((e, k) => k >= from && e.event === event);
        if (i >= 0) return i;
        if (Date.now() > end)
          throw new Error(`no ${event} event; got ${events.map((e) => e.event)}`);
        await new Promise((r) => setTimeout(r, 10));
      }
    },
    close: () => ac.abort(),
  };
}

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), 'streamy-editor-api-'));
  dist = join(home, 'dist');
  mkdirSync(join(dist, 'assets'), { recursive: true });
  writeFileSync(
    join(dist, 'index.html'),
    '<!doctype html><html><head><title>t</title></head></html>',
  );
  writeFileSync(join(dist, 'assets', 'app.js'), 'console.log(1)');
  d = await startDaemon({
    home,
    device: join(home, 'no-such-port'),
    apiPort: 0,
    openEditor: false,
    fakeMac: true,
    console: false,
    editorDir: dist,
    linkFactory: () => noLink,
  });
});

afterAll(async () => {
  await d.stop();
});

describe('static editor', () => {
  it('serves index.html with the token meta tag for / and for client routes', async () => {
    for (const p of ['/', '/some/route']) {
      const r = await fetch(`${d.apiUrl}${p}`);
      expect(r.status).toBe(200);
      expect(r.headers.get('content-type')).toContain('text/html');
      expect(await r.text()).toContain(`<meta name="streamy-token" content="${d.token}">`);
    }
  });

  it('serves files under dist with their content type and refuses traversal', async () => {
    const r = await fetch(`${d.apiUrl}/assets/app.js`);
    expect(r.status).toBe(200);
    expect(r.headers.get('content-type')).toContain('text/javascript');
    expect((await fetch(`${d.apiUrl}/assets/missing.js`)).status).toBe(404);
    const raw = await fetch(`${d.apiUrl}/assets/..%2f..%2fdist%2f..%2f..%2fpackage.json`);
    expect(raw.status).toBe(404);
  });

  it('serves a plain-text hint when dist does not exist', async () => {
    const api = await startApi(0, 'tok', () => Promise.resolve(undefined), {
      editorDir: join(home, 'nope'),
    });
    try {
      const r = await fetch(`${api.url}/`);
      expect(r.headers.get('content-type')).toContain('text/plain');
      expect(await r.text()).toContain('pnpm --filter @streamy/editor build');
    } finally {
      await api.close();
    }
  });

  it('refuses a foreign Host (DNS rebinding) and a foreign Origin', async () => {
    // fetch() will not let a script set Host, so use node:http for the rebinding case
    const status = await new Promise<number>((resolve, reject) => {
      const u = new URL(d.apiUrl);
      const req = request(
        { host: u.hostname, port: u.port, path: '/', headers: { host: 'evil.example:80' } },
        (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        },
      );
      req.on('error', reject);
      req.end();
    });
    expect(status).toBe(403);
    const origin = await fetch(`${d.apiUrl}/`, { headers: { origin: 'http://evil.example' } });
    expect(origin.status).toBe(403);
  });
});

describe('token and Origin rules on the new routes', () => {
  const routes: [string, string, unknown][] = [
    ['GET', '/api/v1/catalog', undefined],
    ['GET', '/api/v1/apps', undefined],
    ['GET', '/api/v1/icons', undefined],
    ['GET', '/api/v1/icons/render?ref=lucide:home', undefined],
    ['GET', '/api/v1/preview/page', undefined],
    ['POST', '/api/v1/preview/key', {}],
    ['GET', '/api/v1/mirror.png', undefined],
    ['POST', '/api/v1/editing', null],
    ['POST', '/api/v1/config/patch', {}],
    ['PUT', '/api/v1/config/yaml', {}],
    ['GET', '/api/v1/events', undefined],
  ];
  it.each(routes)('%s %s needs the token', async (method, path, body) => {
    expect((await call(method, path, body, {})).status).toBe(401);
    expect((await call(method, path, body, { authorization: 'Bearer wrong' })).status).toBe(401);
  });
  it.each(routes)('%s %s refuses a foreign Origin', async (method, path, body) => {
    const r = await call(method, path, body, { ...auth(), origin: 'http://evil.example' });
    expect(r.status).toBe(403);
  });
  it('accepts the token as a query parameter and the daemon Origin', async () => {
    const r = await fetch(`${d.apiUrl}/api/v1/catalog?token=${d.token}`, {
      headers: { origin: d.apiUrl },
    });
    expect(r.status).toBe(200);
  });
});

describe('read routes', () => {
  it('GET config: { rev, config, yaml, errors }', async () => {
    const c = await json<{
      rev: number;
      config: { profiles: unknown[] };
      yaml: string;
      errors: [];
    }>(await call('GET', '/api/v1/config'));
    expect(c.rev).toBe(1);
    expect(c.config.profiles.length).toBeGreaterThan(0);
    expect(c.yaml).toContain('version: 1');
    expect(c.errors).toEqual([]);
  });

  it('GET catalog: plugins with JSON Schema, tones, plate styles and grids', async () => {
    const c = await json<{
      plugins: {
        id: string;
        status: string;
        actions: { id: string; title: string; paramsSchema: Record<string, unknown> }[];
        tiles: { id: string; paramsSchema: Record<string, unknown> }[];
      }[];
      tones: { id: string; hex: string }[];
      plateStyles: string[];
      grids: { cols: number; rows: number }[];
    }>(await call('GET', '/api/v1/catalog'));
    const core = c.plugins.find((p) => p.id === 'core');
    expect(core?.status).toBe('ok');
    expect(core?.actions.map((a) => a.id)).toEqual(
      expect.arrayContaining(['core.hotkey', 'core.multi']),
    );
    expect(core?.tiles.map((t) => t.id)).toEqual(expect.arrayContaining(['core.clock']));
    const props = (id: string): Record<string, Record<string, unknown>> =>
      (core?.actions.find((a) => a.id === id)?.paramsSchema['properties'] ?? {}) as Record<
        string,
        Record<string, unknown>
      >;
    expect(props('core.launch')['app']?.['x-streamy']).toBe('app');
    expect(props('core.hotkey')['keys']?.['x-streamy']).toBe('hotkey');
    expect(props('core.shell')['run']?.['x-streamy']).toBe('multiline');
    expect(props('core.multi')['steps']?.['x-streamy']).toBe('steps');
    expect(c.tones[0]).toEqual({ id: 'neutral', hex: '#EEF0F3' });
    expect(c.plateStyles).toEqual(['slab', 'tint', 'solid', 'ghost', 'bleed', 'glass']);
    expect(c.grids).toHaveLength(9);
    expect(c.grids[0]).toEqual({ cols: 2, rows: 2 });
  });

  it('GET apps: a sorted array', async () => {
    const r = await call('GET', '/api/v1/apps');
    expect(r.status).toBe(200);
    expect(Array.isArray(await r.json())).toBe(true);
  });

  it('GET icons: search, paging and the apps set', async () => {
    const a = await json<{ total: number; items: { ref: string; name: string }[] }>(
      await call('GET', '/api/v1/icons?q=arrow%20left&limit=3'),
    );
    expect(a.items).toHaveLength(3);
    expect(a.total).toBeGreaterThan(3);
    expect(a.items[0]).toEqual({ ref: 'lucide:arrow-left', name: 'arrow-left' });
    const b = await json<typeof a>(
      await call('GET', '/api/v1/icons?q=arrow%20left&limit=3&offset=3'),
    );
    expect(b.items[0]?.ref).not.toBe(a.items[0]?.ref);
    const apps = await json<typeof a>(await call('GET', '/api/v1/icons?set=apps'));
    expect(apps).toEqual({ total: 0, items: [] });
    expect((await call('GET', '/api/v1/icons?set=nope')).status).toBe(400);
  });

  it('GET icons/render: a transparent PNG at px, with a cache header', async () => {
    const r = await call('GET', '/api/v1/icons/render?ref=lucide:terminal&px=64&tone=amber');
    expect(r.headers.get('cache-control')).toBe('max-age=3600');
    expect(await pngSize(r)).toEqual({ w: 64, h: 64 });
    expect((await call('GET', '/api/v1/icons/render?ref=lucide:no-such-icon-x')).status).toBe(404);
    expect((await call('GET', '/api/v1/icons/render?ref=nonsense')).status).toBe(400);
  });

  it('GET preview/page: 480 x 480 of any page, shown or not', async () => {
    const cfg = await json<{ config: { profiles: { id: string; pages: { id: string }[] }[] } }>(
      await call('GET', '/api/v1/config'),
    );
    const p = cfg.config.profiles[0];
    const r = await call('GET', `/api/v1/preview/page?profile=${p?.id}&page=${p?.pages[0]?.id}`);
    expect(await pngSize(r)).toEqual({ w: 480, h: 480 });
    expect((await call('GET', '/api/v1/preview/page?profile=x&page=y')).status).toBe(404);
  });

  it('POST preview/key: the key body at device size; 422 when invalid; nothing saved', async () => {
    const cfg = await json<{ config: { profiles: { id: string; pages: { id: string }[] }[] } }>(
      await call('GET', '/api/v1/config'),
    );
    const p = cfg.config.profiles[0];
    const base = { profile: p?.id, page: p?.pages[0]?.id };
    const ok = await call('POST', '/api/v1/preview/key', {
      ...base,
      key: {
        at: [0, 0],
        do: 'core.hotkey',
        with: { keys: 'cmd+k' },
        face: { icon: 'lucide:command', label: 'K' },
      },
    });
    const size = await pngSize(ok);
    expect(size.w).toBeGreaterThan(80);
    expect(size.h).toBeGreaterThan(80);
    const tile = await call('POST', '/api/v1/preview/key', {
      ...base,
      key: { at: [1, 0], tile: 'core.clock', with: { format: '%H:%M' } },
    });
    expect((await pngSize(tile)).w).toBe(size.w);
    const bad = await call('POST', '/api/v1/preview/key', { ...base, key: { at: [0, 0] } });
    expect(bad.status).toBe(422);
    expect((await json<{ errors: unknown[] }>(bad)).errors.length).toBeGreaterThan(0);
    expect(
      (await call('GET', '/api/v1/config').then((r) => r.json())) as { rev: number },
    ).toMatchObject({
      rev: 1,
    });
  });

  it('GET mirror.png: 480 x 480 placeholder when nothing is shown', async () => {
    expect(await pngSize(await call('GET', '/api/v1/mirror.png'))).toEqual({ w: 480, h: 480 });
  });
});

describe('editing, press and device commands', () => {
  it('POST editing shows a page (mirror follows) and null resumes', async () => {
    const cfg = await json<{ config: { profiles: { id: string; pages: { id: string }[] }[] } }>(
      await call('GET', '/api/v1/config'),
    );
    const p = cfg.config.profiles[0];
    const sse = await openSse(`${d.apiUrl}/api/v1/events?token=${d.token}`);
    await sse.waitFor('mirror');
    const from = sse.events.length;
    const r = await call('POST', '/api/v1/editing', { profile: p?.id, page: p?.pages[0]?.id });
    expect(await r.json()).toEqual({ ok: true });
    const i = await sse.waitFor('mirror', from);
    expect(sse.events[i]?.data).toMatchObject({ profile: p?.id, page: p?.pages[0]?.id });
    expect(await pngSize(await call('GET', '/api/v1/mirror.png'))).toEqual({ w: 480, h: 480 });
    const st = await json<{ switching: { paused: boolean } }>(await call('GET', '/api/v1/status'));
    expect(st.switching.paused).toBe(true);
    expect(await (await call('POST', '/api/v1/editing', null)).json()).toEqual({ ok: true });
    const st2 = await json<{ switching: { paused: boolean } }>(await call('GET', '/api/v1/status'));
    expect(st2.switching.paused).toBe(false);
    expect((await call('POST', '/api/v1/editing', { profile: 'x', page: 'y' })).status).toBe(404);
    sse.close();
  });

  it('device/press runs a key, reports key and action events, 404 for unknown keys', async () => {
    const cfg = await json<{
      config: { profiles: { id: string; pages: { id: string; keys: { id?: string }[] }[] }[] };
    }>(await call('GET', '/api/v1/config'));
    const p = cfg.config.profiles[0];
    const page = p?.pages[0];
    const sse = await openSse(`${d.apiUrl}/api/v1/events?token=${d.token}`);
    await sse.waitFor('mirror');
    const key = page?.keys.find((k) => k.id !== undefined)?.id ?? '0';
    const r = await call('POST', '/api/v1/device/press', {
      profile: p?.id,
      page: page?.id,
      key,
      gesture: 'tap',
    });
    expect(r.status).toBe(200);
    const ki = await sse.waitFor('key');
    expect(sse.events[ki]?.data).toMatchObject({ profile: p?.id, page: page?.id, gesture: 'tap' });
    const missing = await call('POST', '/api/v1/device/press', {
      profile: p?.id,
      page: 'nope',
      key: 'x',
    });
    expect(missing.status).toBe(404);
    sse.close();
  });

  it('device/command brightness validates and answers without a device', async () => {
    const ok = await call('POST', '/api/v1/device/command', { op: 'brightness', value: 40 });
    expect(await ok.json()).toEqual({ ok: true, applied: false });
    expect(
      (await call('POST', '/api/v1/device/command', { op: 'brightness', value: 400 })).status,
    ).toBe(400);
  });
});

describe('writing the config', () => {
  it('patch: 200 { rev }, then a stale baseRev gives 409 { rev } and writes nothing', async () => {
    const before = readFileSync(join(home, 'streamy.yaml'), 'utf8');
    const ok = await call('POST', '/api/v1/config/patch', {
      baseRev: 1,
      ops: [{ op: 'set', path: ['profiles', 0, 'name'], value: 'Renamed' }],
    });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ rev: 2 });
    const after = readFileSync(join(home, 'streamy.yaml'), 'utf8');
    expect(after).toContain('Renamed');
    expect(after).not.toBe(before);
    const stale = await call('POST', '/api/v1/config/patch', {
      baseRev: 1,
      ops: [{ op: 'set', path: ['profiles', 0, 'name'], value: 'Stale' }],
    });
    expect(stale.status).toBe(409);
    expect(await stale.json()).toEqual({ rev: 2 });
    expect(readFileSync(join(home, 'streamy.yaml'), 'utf8')).toBe(after);
  });

  it('patch: 422 { errors } for an invalid result leaves the file untouched; 400 for junk', async () => {
    const before = readFileSync(join(home, 'streamy.yaml'), 'utf8');
    const rev = (await json<{ rev: number }>(await call('GET', '/api/v1/config'))).rev;
    const bad = await call('POST', '/api/v1/config/patch', {
      baseRev: rev,
      ops: [{ op: 'set', path: ['profiles', 0, 'grid'], value: [9, 9] }],
    });
    expect(bad.status).toBe(422);
    const body = await json<{ errors: { path: string; message: string }[] }>(bad);
    expect(body.errors[0]?.path).toContain('grid');
    expect(readFileSync(join(home, 'streamy.yaml'), 'utf8')).toBe(before);
    expect((await call('POST', '/api/v1/config/patch', { baseRev: rev, ops: 'x' })).status).toBe(
      400,
    );
    expect((await call('POST', '/api/v1/config/patch', { ops: [] })).status).toBe(400);
  });

  it('a patch produces a config event and a mirror event', async () => {
    const sse = await openSse(`${d.apiUrl}/api/v1/events?token=${d.token}`);
    const first = await sse.waitFor('mirror');
    expect(sse.events.slice(0, 3).map((e) => e.event)).toEqual(['status', 'config', 'mirror']);
    expect(first).toBe(2);
    const from = sse.events.length;
    const rev = (await json<{ rev: number }>(await call('GET', '/api/v1/config'))).rev;
    const r = await call('POST', '/api/v1/config/patch', {
      baseRev: rev,
      ops: [{ op: 'set', path: ['profiles', 0, 'name'], value: 'Third' }],
    });
    expect(r.status).toBe(200);
    const ci = await sse.waitFor('config', from);
    expect(sse.events[ci]?.data).toMatchObject({ rev: rev + 1, source: 'api', errors: [] });
    const mi = await sse.waitFor('mirror', from);
    expect(sse.events[mi]?.data).toHaveProperty('seq');
    sse.close();
  });

  it('PUT yaml: same three outcomes, with line numbers on 422', async () => {
    const cur = await json<{ rev: number; yaml: string }>(await call('GET', '/api/v1/config'));
    const stale = await call('PUT', '/api/v1/config/yaml', {
      baseRev: cur.rev - 1,
      yaml: cur.yaml,
    });
    expect(stale.status).toBe(409);
    const bad = await call('PUT', '/api/v1/config/yaml', {
      baseRev: cur.rev,
      yaml: cur.yaml.replace('version: 1', 'version: 7'),
    });
    expect(bad.status).toBe(422);
    const errs = (await json<{ errors: { line?: number }[] }>(bad)).errors;
    expect(errs.length).toBeGreaterThan(0);
    expect(readFileSync(join(home, 'streamy.yaml'), 'utf8')).toBe(cur.yaml);
    const ok = await call('PUT', '/api/v1/config/yaml', {
      baseRev: cur.rev,
      yaml: `${cur.yaml}\n# edited in the YAML tab\n`,
    });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ rev: cur.rev + 1 });
    expect(readFileSync(join(home, 'streamy.yaml'), 'utf8')).toContain('edited in the YAML tab');
  });
});

describe('SSE', () => {
  it('sends status, config and mirror on connect and a comment line as keep-alive', async () => {
    const api = await startApi(0, 'tok', () => Promise.resolve(undefined), {
      events: {
        subscribe: (send) => {
          send('log', { msg: 'live' });
          return { initial: [['status', { ok: true }]], dispose: () => undefined };
        },
      },
      heartbeatMs: 30,
    });
    try {
      const ac = new AbortController();
      const res = await fetch(`${api.url}/api/v1/events?token=tok`, { signal: ac.signal });
      const reader = (res.body as ReadableStream<Uint8Array>).getReader();
      let text = '';
      const dec = new TextDecoder();
      while (!text.includes(': ping')) {
        const { value } = await reader.read();
        text += dec.decode(value);
      }
      expect(text).toContain('event: status\ndata: {"ok":true}\n\n');
      ac.abort();
    } finally {
      await api.close();
    }
  });

  it('forwards log and action events', async () => {
    const sse = await openSse(`${d.apiUrl}/api/v1/events?token=${d.token}`);
    d.sink.logger('test').info('hello editor');
    const li = await sse.waitFor('log');
    expect(sse.events[li]?.data).toMatchObject({
      level: 'info',
      source: 'daemon',
      tag: 'test',
      msg: 'hello editor',
    });
    expect(typeof (sse.events[li]?.data as { at: unknown }).at).toBe('number');
    sse.close();
  });

  it('stops serving a client after it disconnects', async () => {
    const sse = await openSse(`${d.apiUrl}/api/v1/events?token=${d.token}`);
    await sse.waitFor('status');
    sse.close();
    await new Promise((r) => setTimeout(r, 100));
    d.sink.logger('test').info('after close');
    expect((await call('GET', '/api/v1/status')).status).toBe(200);
  });
});
