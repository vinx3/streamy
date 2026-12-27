/** Cover art: allow-listed https fetch with a size cap, kept on disk with an LRU cap. */
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  statSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';

export const ART_MAX_BYTES = 2 * 1024 * 1024;
export const ART_TIMEOUT_MS = 5000;
export const ART_KEEP = 50;
const RETRY_AFTER_MS = 5 * 60_000;

/** Spotify's image hosts (real artwork URLs are `https://i.scdn.co/image/...`). */
export function isAllowedArtUrl(raw: string): boolean {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return false;
  }
  if (u.protocol !== 'https:' || u.username !== '' || u.password !== '') return false;
  if (u.port !== '' && u.port !== '443') return false;
  const h = u.hostname.toLowerCase();
  return h === 'scdn.co' || h.endsWith('.scdn.co') || h.endsWith('.spotifycdn.com');
}

/** JPEG, PNG or WebP by magic bytes. */
export function looksLikeImage(b: Uint8Array): boolean {
  const at = (i: number): number => b[i] ?? 0;
  if (at(0) === 0xff && at(1) === 0xd8 && at(2) === 0xff) return true;
  if (at(0) === 0x89 && at(1) === 0x50 && at(2) === 0x4e && at(3) === 0x47) return true;
  return (
    at(0) === 0x52 &&
    at(1) === 0x49 &&
    at(2) === 0x46 &&
    at(3) === 0x46 &&
    at(8) === 0x57 &&
    at(9) === 0x45 &&
    at(10) === 0x42 &&
    at(11) === 0x50
  );
}

export interface ArtLog {
  debug(msg: string, data?: Record<string, string | number>): void;
}

export interface ArtCacheOptions {
  readonly dir: string;
  readonly fetch?: typeof fetch;
  readonly now?: () => number;
  readonly keep?: number;
  readonly maxBytes?: number;
  readonly timeoutMs?: number;
  readonly log?: ArtLog;
}

export class ArtCache {
  private readonly inflight = new Map<string, Promise<string | undefined>>();
  private readonly failed = new Map<string, number>();
  fetches = 0;

  constructor(private readonly o: ArtCacheOptions) {}

  private fileFor(id: string): string {
    return join(this.o.dir, `${createHash('sha1').update(id).digest('hex')}.img`);
  }

  /** Path of the cached cover of track `id`, downloading it when needed; undefined on failure. */
  ensure(id: string, url: string | undefined): Promise<string | undefined> {
    if (id === '' || url === undefined) return Promise.resolve(undefined);
    const file = this.fileFor(id);
    if (existsSync(file)) {
      try {
        const t = new Date(this.o.now?.() ?? Date.now());
        utimesSync(file, t, t);
      } catch {
        // the cache is best effort
      }
      return Promise.resolve(file);
    }
    const running = this.inflight.get(id);
    if (running) return running;
    const failedAt = this.failed.get(id);
    if (failedAt !== undefined && (this.o.now?.() ?? Date.now()) - failedAt < RETRY_AFTER_MS) {
      return Promise.resolve(undefined);
    }
    const p = this.download(id, url, file)
      .catch((e: unknown) => {
        this.o.log?.debug('cover fetch failed', {
          error: e instanceof Error ? e.message : String(e),
        });
        this.failed.set(id, this.o.now?.() ?? Date.now());
        return undefined;
      })
      .finally(() => void this.inflight.delete(id));
    this.inflight.set(id, p);
    return p;
  }

  private async download(id: string, url: string, file: string): Promise<string> {
    if (!isAllowedArtUrl(url)) throw new Error('cover host not allowed');
    const cap = this.o.maxBytes ?? ART_MAX_BYTES;
    this.fetches += 1;
    const res = await (this.o.fetch ?? fetch)(url, {
      signal: AbortSignal.timeout(this.o.timeoutMs ?? ART_TIMEOUT_MS),
      redirect: 'manual',
    });
    if (!res.ok) throw new Error(`cover fetch: HTTP ${res.status}`);
    const declared = Number(res.headers.get('content-length') ?? 0);
    if (declared > cap) throw new Error('cover too large');
    const chunks: Uint8Array[] = [];
    let total = 0;
    if (res.body) {
      const reader = res.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > cap) {
          await reader.cancel().catch(() => undefined);
          throw new Error('cover too large');
        }
        chunks.push(value);
      }
    } else {
      const buf = new Uint8Array(await res.arrayBuffer());
      if (buf.byteLength > cap) throw new Error('cover too large');
      chunks.push(buf);
    }
    const bytes = Buffer.concat(chunks);
    if (!looksLikeImage(bytes)) throw new Error('cover is not an image');
    mkdirSync(this.o.dir, { recursive: true });
    writeFileSync(file, bytes);
    this.evict(file);
    return file;
  }

  /** Keep the newest `keep` covers, never the one just written. */
  private evict(except: string): void {
    try {
      const files = readdirSync(this.o.dir)
        .filter((f) => f.endsWith('.img'))
        .map((f) => ({ path: join(this.o.dir, f), at: statSync(join(this.o.dir, f)).mtimeMs }))
        .sort((a, b) => b.at - a.at);
      for (const f of files.slice(this.o.keep ?? ART_KEEP)) {
        if (f.path !== except) unlinkSync(f.path);
      }
    } catch {
      // the cache is best effort
    }
  }
}
