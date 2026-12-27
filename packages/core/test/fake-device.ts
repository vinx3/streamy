// An in-memory device for daemon tests: the protocol's device-role reducer plus a tiny message
// handler that answers like the v1 firmware (DeviceInfo, asset staging, page store, events).
import { createHash } from 'node:crypto';
import { LinkEndpoint, V1_CAPS, decodeMessage, encodeMessage } from '@streamy/protocol';
import type { Body, BodyMap, ByteDuplex, KnownMessageName, Message } from '@streamy/protocol';

const hex = (b: Uint8Array): string => Buffer.from(b).toString('hex');

export interface FakeDeviceOptions {
  /**
   * Model a decoded cache of this many bytes (`lim.cacheBytes`): blobs take their decoded size
   * (w * h * bpp), and when one does not fit the least recently used go first, except the assets
   * of the shown page (the firmware's built tree pins them). Absent: unlimited, nothing evicted.
   */
  readonly cacheBytes?: number;
  /** Advertise the native `spark` layer (firmware 0.1.1). */
  readonly spark?: boolean;
  /** Highest baud the device negotiates (default 115200). */
  readonly maxBaud?: number;
}

/** A page.show that reached the screen while the page referenced assets the cache lacked. */
export interface Hole {
  readonly p: number;
  readonly missing: readonly string[];
}

/** Asset ids (hex) a page body references. */
export function referencedIds(page: Body | undefined): Set<string> {
  const out = new Set<string>();
  const keys = (page?.['n'] ?? []) as readonly Body[];
  for (const k of keys) {
    for (const id of (k['pl'] ?? []) as readonly (Uint8Array | null)[]) if (id) out.add(hex(id));
    if (k['ring'] instanceof Uint8Array) out.add(hex(k['ring']));
    for (const l of (k['n'] ?? []) as readonly Body[]) {
      if (l['a'] instanceof Uint8Array) out.add(hex(l['a']));
    }
  }
  return out;
}

const decodedSize = (blob: Uint8Array): number => {
  const bpp = [0, 1, 2, 3][blob[4] ?? 0] ?? 0;
  const w = (blob[6] ?? 0) | ((blob[7] ?? 0) << 8);
  const h = (blob[8] ?? 0) | ((blob[9] ?? 0) << 8);
  return w * h * bpp;
};

export class FakeDevice {
  readonly ep: LinkEndpoint;
  readonly received: Message[] = [];
  /** Decoded cache contents; Map order is LRU order (oldest first). */
  readonly assets = new Map<string, Uint8Array>();
  readonly pages = new Map<number, Body>();
  shown = 0;
  readonly holes: Hole[] = [];
  uploads = 0;
  evictions = 0;
  private readonly staging = new Map<number, { id: Uint8Array; bytes: number[] }>();
  private timer: ReturnType<typeof setInterval>;
  private t0 = Date.now();

  constructor(
    duplex: ByteDuplex,
    readonly bootId = 0x35493e2f,
    readonly opts: FakeDeviceOptions = {},
  ) {
    this.ep = new LinkEndpoint(
      {
        role: 'device',
        window: 1,
        maxBaud: this.opts.maxBaud ?? 115200,
        badBauds: [],
        nonce: 1,
        bootId,
      },
      duplex,
      {
        onMessage: (d) => this.onMessage(decodeMessage(d)),
        onBulk: (x, d) => this.staging.get(x)?.bytes.push(...d),
      },
    );
    this.ep.open(0);
    this.timer = setInterval(() => this.ep.advanceTo(Date.now() - this.t0), 5);
  }

  stop(): void {
    clearInterval(this.timer);
  }

  count(t: string): number {
    return this.received.filter((m) => m.t === t).length;
  }

  last<K extends KnownMessageName>(t: K): BodyMap[K] | undefined {
    const m = [...this.received].reverse().find((x) => x.t === t);
    return m && 'body' in m ? (m.body as BodyMap[K]) : undefined;
  }

  /** Decoded bytes the cache holds. */
  cacheUsed(): number {
    let n = 0;
    for (const b of this.assets.values()) n += decodedSize(b);
    return n;
  }

  private touch(id: string): void {
    const b = this.assets.get(id);
    if (!b) return;
    this.assets.delete(id);
    this.assets.set(id, b);
  }

  private insert(id: string, bytes: Uint8Array): void {
    this.assets.delete(id);
    const limit = this.opts.cacheBytes;
    if (limit !== undefined) {
      const pinned = referencedIds(this.pages.get(this.shown));
      let used = this.cacheUsed();
      for (const old of [...this.assets.keys()]) {
        if (used + decodedSize(bytes) <= limit) break;
        if (pinned.has(old)) continue;
        used -= decodedSize(this.assets.get(old) as Uint8Array);
        this.assets.delete(old);
        this.evictions += 1;
      }
    }
    this.assets.set(id, bytes);
  }

  emit<K extends KnownMessageName>(t: K, body: BodyMap[K]): void {
    this.ep.send(
      Math.floor(Math.random() * 1e9),
      'control',
      encodeMessage({ t, id: 0, body } as Message),
    );
  }

  private reply(id: number, body: Body): void {
    if (id === 0) return;
    this.ep.send(id + 1_000_000, 'control', encodeMessage({ t: 'ok', id, body }));
  }

  private onMessage(m: Message): void {
    this.received.push(m);
    switch (m.t) {
      case 'sys.hello':
        this.reply(m.id, {
          fw: '0.1.0',
          hw: 'gt4848s040',
          proto: [1, 0],
          bootId: this.bootId,
          resetReason: 1,
          bootCount: 1,
          safe: false,
          w: 480,
          hpx: 480,
          rot: 0,
          caps: {
            wid: Object.fromEntries(
              Object.entries(V1_CAPS.wid).filter(([k]) => this.opts.spark === true || k !== '7'),
            ),
            fonts: V1_CAPS.fonts as unknown as Body[],
            fmt: [1, 2, 3],
            enc: [0, 1],
            trs: [0, 1],
            fxs: [1, 2, 3, 4, 5, 6, 7],
            evs: [1, 2, 3, 4, 6],
            srcs: [...V1_CAPS.srcs],
            feat: [2, 3],
          } as unknown as Body,
          lim: {
            pages: 24,
            built: 1,
            keys: 25,
            layers: 8,
            ...(this.opts.cacheBytes !== undefined ? { cacheBytes: this.opts.cacheBytes } : {}),
          },
          bench: { pxBudget: 230400 },
          scene: {
            themeRev: 0,
            shown: this.shown,
            pageRevs: [...this.pages].map(([p, b]) => [p, b['rev'] as number]),
            timeValid: true,
            timerState: [],
          },
        });
        return;
      case 'asset.query':
        for (const id of m.body.n) this.touch(hex(id));
        this.reply(m.id, {
          miss: m.body.n.flatMap((id, i) => (this.assets.has(hex(id)) ? [] : [i])),
        });
        return;
      case 'asset.drop':
        for (const id of m.body.n) this.assets.delete(hex(id));
        return;
      case 'asset.begin':
        this.staging.set(m.body.x, { id: m.body.a ?? new Uint8Array(8), bytes: [] });
        this.reply(m.id, { x: m.body.x, v: 0 });
        return;
      case 'asset.end': {
        const s = this.staging.get(m.body.x);
        const bytes = Uint8Array.from(s?.bytes ?? []);
        const id = createHash('sha256').update(bytes).digest().subarray(0, 8);
        if (s && hex(id) === hex(s.id)) {
          this.insert(hex(s.id), bytes);
          this.uploads += 1;
          this.reply(m.id, {});
        } else {
          this.ep.send(
            m.id + 2_000_000,
            'control',
            encodeMessage({ t: 'err', id: m.id, body: { code: 6 } }),
          );
        }
        this.staging.delete(m.body.x);
        return;
      }
      case 'page.put': {
        this.pages.set(m.body.p, m.body as unknown as Body);
        const need = [...referencedIds(m.body as unknown as Body)].filter(
          (id) => !this.assets.has(id),
        );
        // the firmware rebuilds the shown page at once: a hole if anything is missing
        if (m.body.p === this.shown && need.length > 0)
          this.holes.push({ p: m.body.p, missing: need });
        this.reply(m.id, { need: need.map((h) => new Uint8Array(Buffer.from(h, 'hex'))) });
        return;
      }
      case 'page.show': {
        const missing = [...referencedIds(this.pages.get(m.body.p))].filter(
          (id) => !this.assets.has(id),
        );
        if (missing.length > 0) this.holes.push({ p: m.body.p, missing });
        for (const id of referencedIds(this.pages.get(m.body.p))) this.touch(id);
        this.shown = m.body.p;
        this.reply(m.id, { v: 5, ms: 120 });
        this.emit('ev.page', { p: m.body.p, rev: 0, e: 1 });
        return;
      }
      case 'sys.cmd':
        this.reply(m.id, { r: m.body.r ?? [0, 0, 0, 0], crc: 0 });
        return;
      default:
        this.reply(m.id, {});
    }
  }
}
