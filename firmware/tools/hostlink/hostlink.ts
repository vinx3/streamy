// Throwaway on-device test harness for the M5-M7 vertical slice (not part of the pnpm workspace).
// Uses the real link reducer and codecs from packages/protocol over the CH340 port.
//
//   tsx hostlink.ts run     [--port P] [--max-baud B] [--secs S] [--soak BYTES] [--bulk-soak]
//   tsx hostlink.ts monitor [--port P] [--baud B] [--secs S] [--switch-ms MS]
//
// `run` completes HELLO, negotiates the baud, sends sys.hello and prints the caps, uploads the
// host assets, puts and shows a 3x3 page, checks exact rects with sys.cmd fbCrc, patches live
// values once a second and prints device events until --secs elapse (0 = until killed).
// `monitor` only listens (both modem lines cleared in one call) and prints device text and LOG
// frames, switching to 115200 after --switch-ms, for the host-gone test.
import { createHash, randomBytes } from 'node:crypto';

import {
  FrameSplitter,
  LinkEndpoint,
  crc32,
  decodeLog,
  decodeMessage,
  encodeFrame,
  encodeMessage,
  makeFrame,
} from '../../../packages/protocol/src/index.js';
import type {
  Body,
  BodyMap,
  KnownMessageName,
  Layer,
  Key,
  Message,
} from '../../../packages/protocol/src/index.js';
import { hex, iconBlob, makeBlob, photoBlob, plateBlob, solid565, subRect565 } from './assets.js';
import type { Blob } from './assets.js';
import { Pacer, nowMs, sleep, until } from './clock.js';
import { openSerial } from './serial.js';

function arg(name: string, dflt: string): string {
  const i = process.argv.indexOf(`--${name}`);
  const v = i >= 0 ? process.argv[i + 1] : undefined;
  return v ?? dflt;
}
const flag = (name: string): boolean => process.argv.includes(`--${name}`);
const log = (s: string): void => {
  const t = (nowMs() / 1000).toFixed(3).padStart(9);
  console.log(`${t} ${s}`);
};

const PORT = arg('port', '/dev/cu.usbserial-110');

// ---------------------------------------------------------------------------------------------
// session

interface Pending {
  readonly resolve: (m: Message) => void;
  readonly t: string;
}

class Session {
  private nextId = 1;
  private readonly pending = new Map<number, Pending>();
  up = false;
  upBaud = 0;
  bootId = 0;
  readonly events: Message[] = [];
  onEvent: (m: Message) => void = () => undefined;
  onPong: (payload: Uint8Array) => void = () => undefined;

  private constructor(
    readonly ep: LinkEndpoint,
    readonly pacer: Pacer,
    readonly close: () => Promise<void>,
    readonly write: (d: Uint8Array) => void,
  ) {}

  static async open(maxBaud: number): Promise<Session> {
    const ser = await openSerial(PORT);
    let s: Session | null = null;
    const ep = new LinkEndpoint(
      {
        role: 'host',
        window: Number(arg('window', '1')),
        maxBaud,
        badBauds: [],
        nonce: randomBytes(4).readUInt32LE(0),
      },
      ser.duplex,
      {
        onUp: (o) => {
          if (!s) return;
          s.up = true;
          s.upBaud = o.baud;
          s.bootId = o.bootId;
          log(`link up baud=${o.baud} bootId=${o.bootId.toString(16).padStart(8, '0')}`);
        },
        onDown: (o) => {
          if (s) s.up = false;
          log(`link down (${o.reason})`);
        },
        onMessage: (d) => s?.onMessage(d),
        onText: (t) => log(`text  ${t}`),
        onDeviceLog: (o) => log(`dlog  ${o.tag}: ${o.text}`),
        onBadBaud: (b) => log(`baud ${b} marked bad for this run`),
      },
    );
    const pacer = new Pacer(ep);
    s = new Session(
      ep,
      pacer,
      () => ser.duplex.close(),
      (d) => ser.duplex.write(d),
    );
    const sess = s;
    const split = new FrameSplitter();
    ser.tap((d) => {
      pacer.kick();
      for (const it of split.push(d)) {
        if (it.kind === 'frame' && it.frame.type === 'pong') sess.onPong(it.frame.payload);
      }
    });
    ep.open(nowMs());
    pacer.kick();
    return s;
  }

  private onMessage(d: Uint8Array): void {
    let m: Message;
    try {
      m = decodeMessage(d);
    } catch (e) {
      log(`undecodable message ${hex(d)}: ${String(e)}`);
      return;
    }
    if ((m.t === 'ok' || m.t === 'err') && this.pending.has(m.id)) {
      const p = this.pending.get(m.id) as Pending;
      this.pending.delete(m.id);
      p.resolve(m);
      return;
    }
    this.events.push(m);
    this.onEvent(m);
  }

  send<K extends KnownMessageName>(t: K, body: BodyMap[K], id = 0): number {
    const msg = { t, id, body } as Message;
    this.ep.send(id || this.nextId++, 'control', encodeMessage(msg));
    this.pacer.kick();
    return id;
  }

  async req<K extends KnownMessageName>(
    t: K,
    body: BodyMap[K],
    timeoutMs = 5000,
  ): Promise<Message> {
    const id = this.nextId++;
    if (this.nextId > 60000) this.nextId = 1;
    const p = new Promise<Message>((resolve, reject) => {
      this.pending.set(id, { resolve, t });
      setTimeout(() => {
        if (this.pending.delete(id)) reject(new Error(`${t} id=${id} timed out`));
      }, timeoutMs);
    });
    await until(() => this.ep.state.internal.ctlOpen < 12, 10000, 'control queue');
    this.send(t, body, id);
    return p;
  }

  sendBulk(x: number, data: Uint8Array): void {
    this.ep.send(this.nextId++, 'bulk', data, x);
    this.pacer.kick();
  }

  /** A raw PING frame carrying the reducer's current ack, so the device's ARQ stays correct. */
  ping(payload: Uint8Array): void {
    const st = this.ep.state.internal;
    this.write(encodeFrame(makeFrame('ping', { payload, ack: st.rxExpected, rwnd: 4 })));
  }

  async shutdown(polite: boolean): Promise<void> {
    if (polite) {
      this.ep.close();
      await sleep(50);
    }
    this.pacer.stop();
    await this.close();
  }
}

function ok(m: Message): Body {
  if (m.t === 'err') throw new Error(`device ERR code=${m.body.code} ref=${m.body.ref ?? '-'}`);
  if (m.t !== 'ok') throw new Error(`unexpected ${m.t}`);
  return m.body;
}

// ---------------------------------------------------------------------------------------------
// the test page

const STRIP = 28;
const COLW = [160, 160, 160];
const ROWH = [151, 151, 150];
const cell = (c: number, r: number): [number, number, number, number] => [
  COLW.slice(0, c).reduce((a, b) => a + b, 0),
  STRIP + ROWH.slice(0, r).reduce((a, b) => a + b, 0),
  COLW[c] as number,
  ROWH[r] as number,
];

interface TestAssets {
  readonly plate: Blob;
  readonly photo: Blob;
  readonly icon: Blob;
}

function makeAssets(): TestAssets {
  return { plate: plateBlob(160, 151, 5, 28), photo: photoBlob(48, 48), icon: iconBlob(56) };
}

const INK = 0xeef0f3;
const DIM = 0xa0a5ac;
const AZURE = 0x83c1ff;
const RECT_C = 0x3366cc;

function label(i: number, s: string, y = 112): Layer {
  return { i, y: 3, r: [10, y, 140, 24], s, f: 1, c: INK, al: 1, wr: 1 };
}
function pipe(i: number, c: number): Layer {
  return { i, y: 4, r: [50, 135, 60, 3], c, rad: 1 };
}

function page(a: TestAssets, rev: number): BodyMap['page.put'] {
  const keys: Key[] = [
    {
      k: 0,
      r: cell(0, 0),
      pl: [a.plate.id, null, null, null],
      n: [label(0, 'Plate'), pipe(1, AZURE)],
      pipe: 1,
    },
    {
      k: 1,
      r: cell(1, 0),
      n: [{ i: 0, y: 2, r: [56, 30, 48, 48], a: a.photo.id }, label(1, 'RGB565')],
    },
    {
      k: 2,
      r: cell(2, 0),
      n: [{ i: 0, y: 2, r: [52, 26, 56, 56], a: a.icon.id, c: AZURE }, label(1, 'A8 ink')],
      g: 3,
    },
    {
      k: 3,
      r: cell(0, 1),
      n: [
        { i: 0, y: 3, r: [12, 10, 130, 20], s: 'CPU', f: 0, c: DIM, al: 0 },
        { i: 1, y: 3, r: [12, 40, 136, 40], s: '0%', f: 2, c: INK, al: 0 },
        { i: 2, y: 6, r: [12, 100, 136, 8], v: 0, c: 0x5edb81, tc: 0x2a2e36, rad: 4, an: 300 },
      ],
    },
    {
      k: 4,
      r: cell(1, 1),
      n: [
        { i: 0, y: 5, r: [32, 14, 96, 96], v: 0, c: 0xf4bf3f, tc: 0x2a2e36, wd: 8, an: 300 },
        { i: 1, y: 3, r: [32, 48, 96, 30], s: '0', f: 1, c: INK },
        label(2, 'Meter', 116),
      ],
    },
    { k: 5, r: cell(2, 1), n: [{ i: 0, y: 4, r: [20, 20, 40, 30], c: RECT_C }, label(1, 'Rect')] },
    {
      k: 6,
      r: cell(0, 2),
      n: [
        { i: 0, y: 3, r: [10, 40, 140, 40], s: '', f: 2, c: INK, src: [1, '%H:%M'] },
        label(1, 'Clock', 100),
      ],
      off: 1,
    },
    {
      k: 7,
      r: cell(1, 2),
      n: [
        { i: 0, y: 5, r: [40, 14, 80, 80], v: 0, c: 0xf3ae58, tc: 0x2a2e36, wd: 6, src: [16, 1] },
        { i: 1, y: 3, r: [40, 40, 80, 28], s: '', f: 1, c: INK, src: [16, 1] },
        label(2, 'Timer', 100),
      ],
      off: 1,
    },
    { k: 8, r: cell(2, 2), n: [label(0, 'Tap me', 60), pipe(1, 0x5edb81)], pipe: 1, g: 3 },
  ];
  return { p: 1, rev, title: 'Hostlink', tone: AZURE, n: keys };
}

interface Check {
  readonly name: string;
  readonly r: [number, number, number, number];
  readonly want: number;
}

function checks(a: TestAssets): Check[] {
  const c0 = cell(0, 0);
  const c1 = cell(1, 0);
  const c5 = cell(2, 1);
  const c2 = cell(2, 0);
  // plate: a body patch with no layer over it (left of the label, above the pipe)
  const plateR: [number, number, number, number] = [c0[0] + 12, c0[1] + 14, 40, 60];
  // A8 icon: the centre of the ring, fully opaque, tinted -> the tint colour exactly
  const ringR: [number, number, number, number] = [c2[0] + 52 + 4, c2[1] + 26 + 26, 6, 4];
  return [
    {
      name: 'k0 plate (RGB565 deflate)',
      r: plateR,
      want: crc32(subRect565(a.plate, 12, 14, 40, 60)),
    },
    {
      name: 'k1 photo (RGB565 img layer)',
      r: [c1[0] + 56, c1[1] + 30, 48, 48],
      want: crc32(subRect565(a.photo, 0, 0, 48, 48)),
    },
    { name: 'k2 icon ring (A8 tinted)', r: ringR, want: crc32(solid565(AZURE, 6, 4)) },
    {
      name: 'k5 rect layer',
      r: [c5[0] + 20, c5[1] + 20, 40, 30],
      want: crc32(solid565(RECT_C, 40, 30)),
    },
  ];
}

async function uploadOne(s: Session, b: Blob, x: number): Promise<{ end: Promise<Message> }> {
  // asset.begin answers at once; ERR 5 means no free fitting staging slot: retry (spec 1.7)
  for (let tries = 0; ; tries += 1) {
    const r = await s.req('asset.begin', { x, a: b.id, len: b.bytes.length });
    if (r.t === 'ok') break;
    if (r.t === 'err' && r.body.code === 5 && tries < 200) {
      await sleep(25);
      continue;
    }
    ok(r);
  }
  for (let off = 0; off < b.bytes.length; off += 16384) {
    await until(() => s.ep.state.internal.bulkBytes < 32768, 30000, 'bulk queue');
    s.sendBulk(x, b.bytes.subarray(off, off + 16384));
  }
  return { end: s.req('asset.end', { x }, 20000) };
}

async function uploadAll(s: Session, blobs: readonly Blob[]): Promise<void> {
  if (blobs.length === 0) return;
  const q = ok(await s.req('asset.query', { n: blobs.map((b) => b.id) }));
  const miss = (q.miss ?? []) as number[];
  log(`asset.query: ${blobs.length} ids, missing ${JSON.stringify(miss)}`);
  const t0 = nowMs();
  let x = 1;
  const waits: Promise<Message>[] = [];
  for (const i of miss) {
    const b = blobs[i] as Blob;
    const { end } = await uploadOne(s, b, x++);
    // small blobs stream back to back; a large one waits for its end (one 256 KiB slot)
    if (b.bytes.length > 65536) ok(await end);
    else waits.push(end);
  }
  for (const r of await Promise.all(waits)) ok(r);
  const bytes = miss.reduce((n, i) => n + (blobs[i] as Blob).bytes.length, 0);
  const ms = nowMs() - t0;
  log(
    `uploaded ${miss.length} assets, ${bytes} B in ${ms} ms (${(bytes / Math.max(ms, 1)).toFixed(1)} KB/s)`,
  );
}

async function fbCrc(s: Session, r: [number, number, number, number]): Promise<number> {
  const b = ok(await s.req('sys.cmd', { op: 5, r }));
  return Number(b.crc);
}

// ---------------------------------------------------------------------------------------------
// soaks

async function echoSoak(s: Session, total: number): Promise<void> {
  const mtu = s.upBaud >= 460800 ? 1024 : s.upBaud >= 230400 ? 512 : 256;
  const size = Math.min(1000, mtu);
  const n = Math.ceil(total / size);
  const payloads: Uint8Array[] = [];
  const sent = createHash('sha256');
  for (let i = 0; i < n; i += 1) {
    const p = new Uint8Array(randomBytes(size));
    new DataView(p.buffer).setUint32(0, i, true);
    payloads.push(p);
    sent.update(p);
  }
  const got: (Uint8Array | null)[] = new Array<Uint8Array | null>(n).fill(null);
  const sentAt = new Map<number, number>();
  let retries = 0;
  let bad = 0;
  s.onPong = (pl) => {
    if (pl.length !== size) return;
    const i = new DataView(pl.buffer, pl.byteOffset, pl.byteLength).getUint32(0, true);
    if (i >= n || got[i] !== null) return;
    const want = payloads[i] as Uint8Array;
    if (!pl.every((v, j) => v === want[j])) {
      bad += 1;
      return;
    }
    got[i] = pl.slice();
    sentAt.delete(i);
  };
  const t0 = nowMs();
  let next = 0;
  let done = 0;
  while (done < n) {
    const t = nowMs();
    for (const [i, at] of sentAt) {
      if (t - at > 250) {
        retries += 1;
        sentAt.set(i, t);
        s.ping(payloads[i] as Uint8Array);
      }
    }
    while (sentAt.size < 2 && next < n) {
      sentAt.set(next, t);
      s.ping(payloads[next] as Uint8Array);
      next += 1;
    }
    await sleep(1);
    done = got.reduce((c, g) => c + (g ? 1 : 0), 0);
    if (nowMs() - t0 > 300000) throw new Error('echo soak timed out');
  }
  const ms = nowMs() - t0;
  const recv = createHash('sha256');
  for (const g of got) recv.update(g as Uint8Array);
  const a = sent.digest('hex');
  const b = recv.digest('hex');
  log(
    `echo soak: ${n} pings x ${size} B = ${n * size} B each way at ${s.upBaud} baud in ` +
      `${ms} ms (${((2 * n * size) / ms).toFixed(1)} KB/s both ways), lost pongs re-sent ` +
      `${retries}, corrupt ${bad}`,
  );
  log(`echo soak sha256 sent ${a}`);
  log(`echo soak sha256 recv ${b} ${a === b ? 'MATCH' : 'MISMATCH'}`);
  s.onPong = () => undefined;
}

async function bulkSoak(s: Session): Promise<void> {
  // 4 incompressible RGB565 blobs of 262,102 B: 1 MiB host -> device, each SHA-256 verified on
  // the device before it becomes visible (spec 1.7), through the 256 KiB staging slot.
  const blobs: Blob[] = [];
  for (let i = 0; i < 4; i += 1) {
    const w = 361;
    const h = 363;
    const px = new Uint8Array(randomBytes(w * h * 2));
    blobs.push(makeBlob(2, w, h, px));
  }
  const t0 = nowMs();
  await uploadAll(s, blobs);
  const bytes = blobs.reduce((n, b) => n + b.bytes.length, 0);
  log(`bulk soak: ${bytes} B in ${nowMs() - t0} ms, all asset.end OK (device SHA-256 matched)`);
}

// ---------------------------------------------------------------------------------------------
// commands

function describeEvent(m: Message): string {
  if (m.t === 'ev.key') {
    const e = ['', 'down', 'up', 'tap', 'long', 'double', 'cancel'][m.body.e] ?? String(m.body.e);
    return `ev.key ${e} p=${m.body.p} k=${m.body.k} ms=${m.body.ms}`;
  }
  if (m.t === 'ev.state') {
    const names = ['', 'restore', 'live', 'stale', 'gone', 'offline', 'hostSleep', 'hostLock'];
    return `ev.state mode=${names[m.body.e] ?? m.body.e} backlight=${m.body.v} bri=${m.body.bri}`;
  }
  return `${m.t} ${JSON.stringify(
    m.t === 'unknown' ? { type: m.type } : m.body,
    (_k, v: unknown) => (v instanceof Uint8Array ? hex(v) : v),
  )}`;
}

async function run(): Promise<void> {
  const maxBaud = Number(arg('max-baud', '500000'));
  const secs = Number(arg('secs', '20'));
  const s = await Session.open(maxBaud);
  process.on('SIGINT', () => {
    void s.shutdown(true).then(() => process.exit(0));
  });
  await until(() => s.up, 20000, 'link up');
  const hello = ok(
    await s.req('sys.hello', {
      host: 'hostlink/0.1',
      epochMs: Date.now(),
      tzMin: -new Date().getTimezoneOffset(),
      e: 1,
    }),
  );
  const show = (v: unknown): string =>
    JSON.stringify(v, (_k, x: unknown) => (x instanceof Uint8Array ? hex(x) : x));
  log(
    `DeviceInfo fw=${String(hello.fw)} hw=${String(hello.hw)} proto=${show(hello.proto)} ` +
      `bootId=${Number(hello.bootId).toString(16)} bootCount=${String(hello.bootCount)} ` +
      `rot=${String(hello.rot)} safe=${String(hello.safe)}`,
  );
  log(`caps  ${show(hello.caps)}`);
  log(`lim   ${show(hello.lim)}`);
  log(`bench ${show(hello.bench)}`);
  log(`scene ${show(hello.scene)}`);
  s.onEvent = (m) => {
    log(describeEvent(m));
    if (m.t === 'ev.key' && m.body.e === 3 && m.body.k === 8) s.send('fx', { p: 1, k: 8, e: 1 });
    if (m.t === 'ev.key' && m.body.e === 3 && m.body.k === 2) s.send('fx', { p: 1, k: 2, e: 2 });
    if (m.t === 'ev.key' && m.body.e === 4) s.send('fx', { p: m.body.p, k: m.body.k, e: 6 });
  };
  ok(
    await s.req('theme.set', {
      rev: 1,
      bg: 0x050608,
      stripBg: 0x050608,
      stripFg: INK,
      stripDim: DIM,
      mute: 0x5e646b,
      ok: 0x5edb81,
      warn: 0xf4bf3f,
      err: 0xfc5855,
      accent: AZURE,
      pressDy: 2,
      ghostOpa: 102,
      flashMs: 212,
      holdMs: 80,
      pxBudget: 72480,
      tr: 1,
    }),
  );
  ok(
    await s.req('sys.set', {
      bri: 255,
      fadeMs: 200,
      dimAfterS: 600,
      dimBri: 96,
      sleepAfterS: 0,
      goneMs: 20000,
    }),
  );
  const a = makeAssets();
  log(
    `assets: plate ${a.plate.bytes.length} B (${hex(a.plate.id)}), photo ${a.photo.bytes.length}` +
      ` B (${hex(a.photo.id)}), icon ${a.icon.bytes.length} B (${hex(a.icon.id)})`,
  );
  const before = await Promise.all(checks(a).map((c) => fbCrc(s, c.r)));
  await uploadAll(s, [a.plate, a.photo, a.icon]);
  const pg = page(a, 0x1000 + (Date.now() % 0xffff));
  const put = ok(await s.req('page.put', pg));
  log(`page.put rev=${pg.rev.toString(16)}: need=${show(put.need)}`);
  ok(await s.req('scene.set', { rev: 1, order: [1], home: 1 }));
  ok(await s.req('timer.set', { x: 0, durMs: 300000, remMs: 300000, run: true, dir: 0 }));
  const shown = ok(await s.req('page.show', { p: 1, tr: 1, dir: 0 }));
  log(`page.show reply: frames=${String(shown.v)} ms=${String(shown.ms)}`);
  await sleep(600);
  let pass = 0;
  const cs = checks(a);
  for (let i = 0; i < cs.length; i += 1) {
    const c = cs[i] as Check;
    const got = await fbCrc(s, c.r);
    const m = got === c.want;
    pass += m ? 1 : 0;
    log(
      `fbCrc ${c.name} r=${show(c.r)} got=${got.toString(16)} want=${c.want.toString(16)} ` +
        `before=${(before[i] as number).toString(16)} ${m ? 'MATCH' : 'MISMATCH'}`,
    );
  }
  log(`exact rects: ${pass}/${cs.length} match`);

  const soak = Number(arg('soak', '0'));
  if (soak > 0) await echoSoak(s, soak);
  if (flag('bulk-soak')) await bulkSoak(s);

  const t0 = nowMs();
  let tick = 0;
  while (secs === 0 || nowMs() - t0 < secs * 1000) {
    tick += 1;
    const v = (tick * 37) % 100;
    s.send('page.patch', {
      p: 1,
      n: [
        [3, 1, { s: `${v}%` }],
        [3, 2, { v: v * 10 }],
        [4, 0, { v: (tick * 73) % 1000 }],
        [4, 1, { s: String((tick * 73) % 1000) }],
      ],
    });
    if (tick % 5 === 0) {
      const st = ok(await s.req('sys.stats', {}));
      log(
        `stats upS=${String(st.upS)} baud=${String(st.baud)} rxFrames=${String(st.rxFrames)} ` +
          `rxCrcErr=${String(st.rxCrcErr)} rxOverrun=${String(st.rxOverrun)} retx=${String(st.retx)} ` +
          `swapTimeouts=${String(st.swapTimeouts)} heapIntMin=${String(st.heapIntMin)} ` +
          `psramMin=${String(st.psramMin)} cacheUsed=${String(st.cacheUsed)} ` +
          `stackFree=${show(st.stackFree)} pressLatMs=${show(st.pressLatMs)}`,
      );
      const hs = s.ep.state.stats;
      log(
        `host link: rxFrames=${hs.rxFrames} crcErrors=${hs.crcErrors} retx=${hs.retransmits} ` +
          `rto=${hs.rtoCount} rxDropped=${hs.rxDropped}`,
      );
    }
    await sleep(1000);
  }
  await s.shutdown(!flag('no-bye'));
  process.exit(pass === cs.length ? 0 : 2);
}

async function monitor(): Promise<void> {
  const baud = Number(arg('baud', '115200'));
  const secs = Number(arg('secs', '25'));
  const switchMs = Number(arg('switch-ms', '0'));
  const ser = await openSerial(PORT);
  await ser.duplex.setModem({ rts: false, dtr: false });
  await ser.duplex.setBaud(baud);
  log(`monitor at ${baud} baud (lines cleared in one call)`);
  const split = new FrameSplitter();
  let textBuf = '';
  ser.duplex.onData((d) => {
    for (const it of split.push(d)) {
      if (it.kind === 'text') {
        textBuf += it.text;
        let i = textBuf.indexOf('\n');
        while (i >= 0) {
          const line = textBuf.slice(0, i).replace(/\r$/, '');
          if (line.trim()) log(`text  ${line}`);
          textBuf = textBuf.slice(i + 1);
          i = textBuf.indexOf('\n');
        }
      } else if (it.kind === 'frame' && it.frame.type === 'log') {
        const l = decodeLog(it.frame.payload);
        if (l) log(`dlog  ${l.tag}: ${l.text}`);
      } else if (it.kind === 'frame' && it.frame.type === 'announce') {
        log('frame ANNOUNCE');
      }
    }
  });
  const t0 = nowMs();
  if (switchMs > 0) {
    await sleep(switchMs);
    await ser.duplex.setBaud(115200);
    log('monitor switched to 115200');
  }
  while (nowMs() - t0 < secs * 1000) await sleep(100);
  await ser.duplex.close();
}

const cmd = process.argv[2] ?? 'run';
const main = cmd === 'monitor' ? monitor : run;
main().catch((e: unknown) => {
  console.error(e);
  process.exit(1);
});
