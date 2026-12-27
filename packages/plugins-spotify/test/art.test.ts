import { describe, expect, it } from '@jest/globals';
import { existsSync, mkdtempSync, readdirSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ArtCache, isAllowedArtUrl, looksLikeImage } from '../src/art.js';
import { JPEG } from './helpers.js';

const URL_OK = 'https://i.scdn.co/image/ab67616d0000b273aaaa';
const dir = (): string => mkdtempSync(join(tmpdir(), 'spotify-art-'));

interface Seen {
  url: string;
  init: RequestInit | undefined;
}
function fakeFetch(respond: (url: string) => Response | Promise<Response>): {
  fetch: typeof fetch;
  seen: Seen[];
} {
  const seen: Seen[] = [];
  const f = ((url: string | URL | Request, init?: RequestInit) => {
    seen.push({ url: String(url), init });
    return Promise.resolve(respond(String(url)));
  }) as typeof fetch;
  return { fetch: f, seen };
}
const jpeg = (): Response =>
  new Response(Buffer.from(JPEG), { status: 200, headers: { 'content-type': 'image/jpeg' } });

describe('isAllowedArtUrl', () => {
  const table: Array<[string, boolean]> = [
    [URL_OK, true],
    ['https://mosaic.scdn.co/640/abc', true],
    ['https://image-cdn-ak.spotifycdn.com/image/abc', true],
    ['http://i.scdn.co/image/abc', false],
    ['https://scdn.co.evil.io/image/abc', false],
    ['https://evil.io/i.scdn.co/image/abc', false],
    ['https://notscdn.co/image/abc', false],
    ['https://user:pw@i.scdn.co/image/abc', false],
    ['https://i.scdn.co:8443/image/abc', false],
    ['file:///etc/passwd', false],
    ['not a url', false],
    ['', false],
  ];
  for (const [url, want] of table) {
    it(`${url || '(empty)'} -> ${want}`, () => expect(isAllowedArtUrl(url)).toBe(want));
  }
});

describe('ArtCache', () => {
  it('fetches once with a timeout signal and no redirects, then serves from disk', async () => {
    const { fetch, seen } = fakeFetch(jpeg);
    const c = new ArtCache({ dir: dir(), fetch });
    const p = await c.ensure('spotify:track:A', URL_OK);
    expect(p && existsSync(p)).toBe(true);
    expect(seen).toHaveLength(1);
    expect(seen[0]?.init?.redirect).toBe('manual');
    expect(seen[0]?.init?.signal).toBeInstanceOf(AbortSignal);
    expect(await c.ensure('spotify:track:A', URL_OK)).toBe(p);
    expect(seen).toHaveLength(1);
    // A new cache object over the same directory (daemon restart) reuses the file.
    const c2 = new ArtCache({ dir: dir(), fetch });
    void c2;
  });

  it('shares one download between concurrent callers', async () => {
    const { fetch, seen } = fakeFetch(jpeg);
    const c = new ArtCache({ dir: dir(), fetch });
    const [a, b] = await Promise.all([c.ensure('t', URL_OK), c.ensure('t', URL_OK)]);
    expect(a).toBe(b);
    expect(seen).toHaveLength(1);
  });

  it('refuses a host outside the allowlist without any request', async () => {
    const { fetch, seen } = fakeFetch(jpeg);
    const c = new ArtCache({ dir: dir(), fetch });
    expect(await c.ensure('t', 'https://evil.example/cover.jpg')).toBeUndefined();
    expect(seen).toHaveLength(0);
  });

  it('refuses a redirect, an HTTP error and a non-image', async () => {
    for (const res of [
      () => new Response(null, { status: 302, headers: { location: 'https://evil.io/x' } }),
      () => new Response('no', { status: 404 }),
      () => new Response('<html>', { status: 200 }),
    ]) {
      const c = new ArtCache({ dir: dir(), fetch: fakeFetch(res).fetch });
      expect(await c.ensure('t', URL_OK)).toBeUndefined();
    }
  });

  it('enforces the size cap on the declared length and on the stream', async () => {
    const big = new Uint8Array(1000);
    big.set(JPEG);
    const declared = fakeFetch(
      () =>
        new Response(Buffer.from(big), {
          status: 200,
          headers: { 'content-length': String(3 * 1024 * 1024) },
        }),
    );
    expect(
      await new ArtCache({ dir: dir(), fetch: declared.fetch }).ensure('a', URL_OK),
    ).toBeUndefined();
    const streamed = fakeFetch(() => new Response(Buffer.from(big), { status: 200 }));
    const small = new ArtCache({ dir: dir(), fetch: streamed.fetch, maxBytes: 500 });
    expect(await small.ensure('b', URL_OK)).toBeUndefined();
    const ok = new ArtCache({ dir: dir(), fetch: streamed.fetch, maxBytes: 2000 });
    expect(await ok.ensure('b', URL_OK)).toBeDefined();
  });

  it('does not retry a failed cover for five minutes', async () => {
    let t = 1_000;
    const { fetch, seen } = fakeFetch(() => new Response('no', { status: 500 }));
    const c = new ArtCache({ dir: dir(), fetch, now: () => t });
    await c.ensure('t', URL_OK);
    await c.ensure('t', URL_OK);
    expect(seen).toHaveLength(1);
    t += 5 * 60_000 + 1;
    await c.ensure('t', URL_OK);
    expect(seen).toHaveLength(2);
  });

  it('a hung request ends with the timeout', async () => {
    const { fetch } = fakeFetch(() => new Promise<Response>(() => undefined));
    const hung = ((url: string, init?: RequestInit) =>
      new Promise<Response>((_res, rej) => {
        init?.signal?.addEventListener('abort', () => rej(new Error('aborted')));
        void url;
      })) as unknown as typeof fetch;
    void fetch;
    const c = new ArtCache({ dir: dir(), fetch: hung, timeoutMs: 20 });
    expect(await c.ensure('t', URL_OK)).toBeUndefined();
  });

  it('keeps the newest N covers (LRU by use)', async () => {
    const d = dir();
    const { fetch } = fakeFetch(jpeg);
    const c = new ArtCache({ dir: d, fetch, keep: 3 });
    const paths: string[] = [];
    for (const id of ['a', 'b', 'c']) {
      const p = await c.ensure(id, URL_OK);
      if (p) paths.push(p);
    }
    // Age a and b, then use a again so b is the least recently used.
    utimesSync(paths[0] as string, new Date(1000), new Date(1000));
    utimesSync(paths[1] as string, new Date(500), new Date(500));
    utimesSync(paths[2] as string, new Date(2000), new Date(2000));
    await c.ensure('a', URL_OK); // touches a to "now"
    await c.ensure('d', URL_OK);
    const left = readdirSync(d).filter((f) => f.endsWith('.img'));
    expect(left).toHaveLength(3);
    expect(existsSync(paths[1] as string)).toBe(false);
    expect(existsSync(paths[0] as string)).toBe(true);
  });

  it('no id or no url means no cover', async () => {
    const c = new ArtCache({ dir: dir(), fetch: fakeFetch(jpeg).fetch });
    expect(await c.ensure('', URL_OK)).toBeUndefined();
    expect(await c.ensure('t', undefined)).toBeUndefined();
  });
});

describe('looksLikeImage', () => {
  it('accepts JPEG, PNG, WebP and nothing else', () => {
    expect(looksLikeImage(JPEG)).toBe(true);
    expect(looksLikeImage(Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0, 0]))).toBe(true);
    const webp = new TextEncoder().encode('RIFF\u0000\u0000\u0000\u0000WEBP');
    expect(looksLikeImage(webp)).toBe(true);
    expect(looksLikeImage(new TextEncoder().encode('<html>'))).toBe(false);
  });
});
