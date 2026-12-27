// DeviceSession: request/reply matching over the link, `sys.hello` bring-up, events and asset
// uploads (spec 1.6-1.8). Everything here runs on the main thread; the ARQ lives in the link.
import { decodeMessage, encodeMessage } from '@streamy/protocol';
import type {
  Body,
  BodyMap,
  BodyValue,
  DeviceCaps,
  FontCaps,
  KnownMessageName,
  LinkStats,
  Message,
} from '@streamy/protocol';
import type { Logger } from '@streamy/types';
import { createHash } from 'node:crypto';
import type { DeviceLink, DownReason, LinkHandlers, LinkUp } from './link/types.js';

export class DeviceError extends Error {
  constructor(
    readonly code: number,
    readonly ref: number | undefined,
    readonly t: string,
  ) {
    super(`device ERR ${code} for ${t}${ref !== undefined ? ` (ref 0x${ref.toString(16)})` : ''}`);
  }
}

export class LinkDownError extends Error {
  constructor(what: string) {
    super(`link down during ${what}`);
  }
}

export interface DeviceScene {
  readonly themeRev: number;
  readonly shown: number;
  readonly pageRevs: ReadonlyMap<number, number>;
  readonly timeValid: boolean;
  /** [x, run, remMs, durMs, doneEpochMs | null] */
  readonly timerState: readonly (readonly [number, boolean, number, number, number | null])[];
}

export interface DeviceInfo {
  readonly fw: string;
  readonly hw: string;
  readonly bootId: number;
  readonly bootCount: number;
  readonly resetReason: number;
  readonly safe: boolean;
  readonly rot: number;
  readonly caps: DeviceCaps;
  readonly lim: Readonly<Record<string, number>>;
  readonly bench: Readonly<Record<string, number>>;
  readonly scene: DeviceScene;
}

const num = (v: BodyValue | undefined, d = 0): number => (typeof v === 'number' ? v : d);
const nums = (v: BodyValue | undefined): number[] =>
  Array.isArray(v) ? v.filter((x): x is number => typeof x === 'number') : [];
const isBody = (v: BodyValue | undefined): v is Body =>
  typeof v === 'object' && v !== null && !Array.isArray(v) && !(v instanceof Uint8Array);

function numRecord(v: BodyValue | undefined): Record<string, number> {
  const out: Record<string, number> = {};
  if (isBody(v)) for (const [k, x] of Object.entries(v)) if (typeof x === 'number') out[k] = x;
  return out;
}

export function parseCaps(v: BodyValue | undefined): DeviceCaps {
  const b = isBody(v) ? v : {};
  const wid: Record<number, readonly number[]> = {};
  const w = b['wid'];
  if (isBody(w)) for (const [k, x] of Object.entries(w)) wid[Number(k)] = nums(x);
  const fonts: FontCaps[] = [];
  const f = b['fonts'];
  if (Array.isArray(f)) {
    for (const e of f) {
      if (!Array.isArray(e)) continue;
      const ranges = Array.isArray(e[2])
        ? (e[2] as readonly BodyValue[])
            .filter((r): r is readonly BodyValue[] => Array.isArray(r))
            .map((r) => [num(r[0]), num(r[1])] as const)
        : [];
      fonts.push([num(e[0]), num(e[1]), ranges]);
    }
  }
  return {
    wid,
    fonts,
    fmt: nums(b['fmt']),
    enc: nums(b['enc']),
    trs: nums(b['trs']),
    fxs: nums(b['fxs']),
    evs: nums(b['evs']),
    srcs: nums(b['srcs']),
    feat: nums(b['feat']),
  };
}

export function parseDeviceInfo(b: Body): DeviceInfo {
  const sc = isBody(b['scene']) ? b['scene'] : {};
  const revs = new Map<number, number>();
  const pr = sc['pageRevs'];
  if (Array.isArray(pr)) {
    for (const e of pr) if (Array.isArray(e)) revs.set(num(e[0]), num(e[1]));
  }
  const ts = sc['timerState'];
  const timerState: [number, boolean, number, number, number | null][] = [];
  if (Array.isArray(ts)) {
    for (const e of ts) {
      if (!Array.isArray(e)) continue;
      const done = e[4];
      timerState.push([
        num(e[0]),
        e[1] === true,
        num(e[2]),
        num(e[3]),
        typeof done === 'number' ? done : null,
      ]);
    }
  }
  return {
    fw: typeof b['fw'] === 'string' ? b['fw'] : '?',
    hw: typeof b['hw'] === 'string' ? b['hw'] : '?',
    bootId: num(b['bootId']),
    bootCount: num(b['bootCount']),
    resetReason: num(b['resetReason']),
    safe: b['safe'] === true,
    rot: num(b['rot']),
    caps: parseCaps(b['caps']),
    lim: numRecord(b['lim']),
    bench: numRecord(b['bench']),
    scene: {
      themeRev: num(sc['themeRev']),
      shown: num(sc['shown']),
      pageRevs: revs,
      timeValid: sc['timeValid'] === true,
      timerState,
    },
  };
}

/** The blob part of a rendered asset that an upload needs. */
export interface UploadBlob {
  readonly id: Uint8Array;
  readonly bytes: Uint8Array;
}

export interface SessionEvents {
  ready(info: DeviceInfo, sameBoot: boolean): void;
  lost(reason: DownReason | 'hello'): void;
  event(m: Message): void;
  text(line: string): void;
  deviceLog(level: number, tag: string, text: string): void;
  badBaud(baud: number): void;
  port(open: boolean, path: string | undefined, error?: string): void;
}

interface Pending {
  readonly t: string;
  readonly resolve: (b: Body) => void;
  readonly reject: (e: Error) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

export interface RequestOptions {
  readonly timeoutMs?: number;
  /** Retry once with a new id on timeout (spec 1.7 host timeouts). */
  readonly retry?: boolean;
}

const BULK_CHUNK = 16384;
const BULK_IN_FLIGHT = 32768;

export const hex = (b: Uint8Array): string => Buffer.from(b).toString('hex');

export class DeviceSession {
  private nextReq = 1;
  private nextSend = 1;
  private readonly pending = new Map<number, Pending>();
  private readonly bulkInFlight = new Map<number, number>();
  private readonly waiters: (() => void)[] = [];
  private link: DeviceLink | undefined;
  private upState: LinkUp | undefined;
  private helloDone = false;
  private nextX = 1;
  info: DeviceInfo | undefined;
  /** Asset ids the device is believed to hold (cleared on a new bootId). */
  readonly deviceAssets = new Set<string>();
  assetBytesSent = 0;
  /** Assets uploaded and dropped (asset.drop) since the daemon started. */
  assetsSent = 0;
  assetsDropped = 0;
  private lastBootId: number | undefined;
  private timeTimer: ReturnType<typeof setInterval> | undefined;

  constructor(
    private readonly log: Logger,
    private readonly ev: SessionEvents,
    private readonly hostName: string,
    lastBootId?: number,
  ) {
    this.lastBootId = lastBootId;
  }

  /** Handlers to give the link (it is created after the session so it can call back into it). */
  handlers(): LinkHandlers {
    return {
      up: (u) => this.onUp(u),
      down: (r) => this.onDown(r),
      message: (d) => this.onMessage(d),
      delivered: (id) => {
        this.bulkInFlight.delete(id);
        this.wake();
      },
      drained: () => this.wake(),
      text: (l) => this.ev.text(l),
      deviceLog: (lv, tag, text) => this.ev.deviceLog(lv, tag, text),
      badBaud: (b) => this.ev.badBaud(b),
      portState: (open, path, error) => this.ev.port(open, path, error),
    };
  }

  attach(link: DeviceLink): void {
    this.link = link;
  }

  get ready(): boolean {
    return this.helloDone && this.upState !== undefined;
  }
  get baud(): number {
    return this.upState?.baud ?? 0;
  }
  get linkUp(): boolean {
    return this.upState !== undefined;
  }
  stats(): LinkStats | undefined {
    return this.link?.stats();
  }

  private wake(): void {
    for (const w of this.waiters.splice(0)) w();
  }
  private waitWake(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const t = setTimeout(resolve, ms);
      this.waiters.push(() => {
        clearTimeout(t);
        resolve();
      });
    });
  }

  private onUp(u: LinkUp): void {
    this.upState = u;
    this.helloDone = false;
    this.log.info('link up', { baud: u.baud, bootId: u.bootId.toString(16), sameBoot: u.sameBoot });
    void this.hello();
  }

  private async hello(): Promise<void> {
    const up = this.upState;
    if (!up) return;
    try {
      const body = await this.request(
        'sys.hello',
        { host: this.hostName, epochMs: Date.now(), tzMin: -new Date().getTimezoneOffset(), e: 1 },
        { timeoutMs: 2000, retry: true },
        true,
      );
      const info = parseDeviceInfo(body);
      const sameBoot = this.lastBootId === info.bootId;
      if (!sameBoot) this.deviceAssets.clear();
      this.lastBootId = info.bootId;
      this.info = info;
      this.helloDone = true;
      this.notify('sys.time', { epochMs: Date.now(), tzMin: -new Date().getTimezoneOffset() });
      if (this.timeTimer) clearInterval(this.timeTimer);
      this.timeTimer = setInterval(() => {
        if (this.ready) {
          this.notify('sys.time', { epochMs: Date.now(), tzMin: -new Date().getTimezoneOffset() });
        }
      }, 600_000);
      this.timeTimer.unref();
      this.log.info('device hello', {
        fw: info.fw,
        hw: info.hw,
        bootId: info.bootId.toString(16),
        bootCount: info.bootCount,
        rot: info.rot,
        sameBoot,
        shown: info.scene.shown,
        pages: info.scene.pageRevs.size,
      });
      this.ev.ready(info, sameBoot);
    } catch (e) {
      this.log.warn('sys.hello failed', { error: e instanceof Error ? e.message : String(e) });
      this.ev.lost('hello');
    }
  }

  get bootId(): number | undefined {
    return this.lastBootId;
  }

  private onDown(reason: DownReason): void {
    const was = this.upState !== undefined;
    this.upState = undefined;
    this.helloDone = false;
    this.bulkInFlight.clear();
    for (const [id, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(new LinkDownError(p.t));
      this.pending.delete(id);
    }
    this.wake();
    if (was) {
      this.log.warn('link down', { reason });
      this.ev.lost(reason);
    }
  }

  private onMessage(data: Uint8Array): void {
    let m: Message;
    try {
      m = decodeMessage(data);
    } catch (e) {
      this.log.warn('undecodable message', { error: String(e), hex: hex(data).slice(0, 80) });
      return;
    }
    if ((m.t === 'ok' || m.t === 'err') && this.pending.has(m.id)) {
      const p = this.pending.get(m.id) as Pending;
      this.pending.delete(m.id);
      clearTimeout(p.timer);
      if (m.t === 'ok') p.resolve(m.body);
      else p.reject(new DeviceError(m.body.code, m.body.ref, p.t));
      return;
    }
    if (m.t === 'ok' || m.t === 'err') return; // late reply to a timed-out request
    this.ev.event(m);
  }

  private async sendRaw(
    channel: 'control' | 'bulk',
    data: Uint8Array,
    what: string,
    xfer?: number,
  ): Promise<number> {
    for (;;) {
      const link = this.link;
      if (!link || !this.upState) throw new LinkDownError(what);
      const id = this.nextSend++;
      if (this.nextSend > 0x3fffffff) this.nextSend = 1;
      // Count bulk bytes in flight before the link sees them: a link may report the delivery
      // from inside send() (the in-memory link acks synchronously), and a credit recorded after
      // that would never be returned.
      if (channel === 'bulk') this.bulkInFlight.set(id, data.length);
      if (await link.send(id, channel, data, xfer)) return id;
      this.bulkInFlight.delete(id);
      await this.waitWake(50);
    }
  }

  private allocReq(): number {
    const id = this.nextReq++;
    if (this.nextReq > 65535) this.nextReq = 1;
    return id;
  }

  /** Fire-and-forget notification (id 0). Dropped silently while the link is down. */
  notify<K extends KnownMessageName>(t: K, body: BodyMap[K]): void {
    if (!this.ready) return;
    const data = encodeMessage({ t, id: 0, body } as Message);
    this.sendRaw('control', data, t).catch(() => undefined);
  }

  async request<K extends KnownMessageName>(
    t: K,
    body: BodyMap[K],
    opts: RequestOptions = {},
    beforeHello = false,
  ): Promise<Body> {
    const attempts = opts.retry ? 2 : 1;
    let last: Error = new Error(`${t} failed`);
    for (let a = 0; a < attempts; a += 1) {
      if (!beforeHello && !this.ready) throw new LinkDownError(t);
      const id = this.allocReq();
      const data = encodeMessage({ t, id, body } as Message);
      const reply = new Promise<Body>((resolve, reject) => {
        const timer = setTimeout(() => {
          if (this.pending.delete(id)) reject(new Error(`${t} id=${id} timed out`));
        }, opts.timeoutMs ?? 2000);
        this.pending.set(id, { t, resolve, reject, timer });
      });
      try {
        await this.sendRaw('control', data, t);
      } catch (e) {
        const p = this.pending.get(id);
        if (p) clearTimeout(p.timer);
        this.pending.delete(id);
        throw e;
      }
      try {
        return await reply;
      } catch (e) {
        last = e instanceof Error ? e : new Error(String(e));
        if (e instanceof DeviceError || e instanceof LinkDownError) throw e;
      }
    }
    throw last;
  }

  private allocX(): number {
    const x = this.nextX;
    this.nextX = this.nextX >= 255 ? 1 : this.nextX + 1;
    return x;
  }

  private async bulk(x: number, bytes: Uint8Array): Promise<void> {
    for (let off = 0; off < bytes.length; off += BULK_CHUNK) {
      while ([...this.bulkInFlight.values()].reduce((s, n) => s + n, 0) >= BULK_IN_FLIGHT) {
        if (!this.upState) throw new LinkDownError('bulk');
        await this.waitWake(100);
      }
      const chunk = bytes.subarray(off, off + BULK_CHUNK);
      await this.sendRaw('bulk', chunk, 'bulk', x);
    }
  }

  private async uploadOne(b: UploadBlob): Promise<{ end: Promise<Body> }> {
    const x = this.allocX();
    for (let tries = 0; ; tries += 1) {
      try {
        await this.request('asset.begin', { x, a: b.id, len: b.bytes.length }, { timeoutMs: 2000 });
        break;
      } catch (e) {
        // ERR 5: no free staging slot yet; retry shortly (spec 1.7)
        if (e instanceof DeviceError && e.code === 5 && tries < 400) {
          await new Promise((r) => setTimeout(r, 25));
          continue;
        }
        throw e;
      }
    }
    await this.bulk(x, b.bytes);
    this.assetBytesSent += b.bytes.length;
    this.assetsSent += 1;
    const end = this.request('asset.end', { x }, { timeoutMs: 10_000 });
    end.catch(() => undefined);
    return { end };
  }

  /**
   * Make sure the device holds every blob: query the unknown ones, upload the missing ones.
   * `verify` queries every blob, believed present or not: the device may have evicted one, and
   * the page about to be shown must not reach the glass with a hole in it.
   */
  async ensureAssets(
    blobs: readonly UploadBlob[],
    opts: { readonly verify?: boolean } = {},
  ): Promise<number> {
    const unique = new Map<string, UploadBlob>();
    for (const b of blobs) {
      if (opts.verify || !this.deviceAssets.has(hex(b.id))) unique.set(hex(b.id), b);
    }
    const todo = [...unique.values()];
    let uploaded = 0;
    for (let i = 0; i < todo.length; i += 64) {
      const group = todo.slice(i, i + 64);
      const q = await this.request(
        'asset.query',
        { n: group.map((b) => b.id) },
        { timeoutMs: 2000 },
      );
      const miss = new Set(nums(q['miss']));
      const waits: { b: UploadBlob; end: Promise<Body> }[] = [];
      for (const [j, b] of group.entries()) {
        if (!miss.has(j)) {
          this.deviceAssets.add(hex(b.id));
          continue;
        }
        this.deviceAssets.delete(hex(b.id));
        let end: Promise<Body> | undefined;
        for (let attempt = 0; attempt < 3 && end === undefined; attempt += 1) {
          try {
            end = (await this.uploadOne(b)).end;
          } catch (e) {
            if (e instanceof LinkDownError || attempt === 2) throw e;
          }
        }
        if (!end) continue;
        // Small blobs stream back to back; one above 64 KiB waits for its end (one large slot).
        if (b.bytes.length > 65536) {
          await end;
          this.deviceAssets.add(hex(b.id));
          uploaded += 1;
        } else waits.push({ b, end });
      }
      for (const w of waits) {
        try {
          await w.end;
          this.deviceAssets.add(hex(w.b.id));
          uploaded += 1;
        } catch (e) {
          if (e instanceof LinkDownError) throw e;
          this.log.warn('asset upload failed', { id: hex(w.b.id), error: String(e) });
        }
      }
    }
    return uploaded;
  }

  forgetAssets(ids: readonly Uint8Array[]): void {
    for (const id of ids) this.deviceAssets.delete(hex(id));
  }

  /** asset.drop (spec 1.6): free these decoded entries now instead of waiting for eviction. */
  dropAssets(hexIds: readonly string[]): void {
    if (!this.ready) return;
    for (let i = 0; i < hexIds.length; i += 64) {
      const group = hexIds.slice(i, i + 64);
      this.notify('asset.drop', { n: group.map((h) => new Uint8Array(Buffer.from(h, 'hex'))) });
      for (const h of group) this.deviceAssets.delete(h);
      this.assetsDropped += group.length;
    }
  }

  dispose(): void {
    if (this.timeTimer) clearInterval(this.timeTimer);
    for (const p of this.pending.values()) clearTimeout(p.timer);
    this.pending.clear();
  }
}

/** SHA-256 prefix id (used by tests to build blobs). */
export const assetId = (bytes: Uint8Array): Uint8Array =>
  new Uint8Array(createHash('sha256').update(bytes).digest().subarray(0, 8));
