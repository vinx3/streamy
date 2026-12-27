// Writes fixtures/proto/*.json and fixtures/link/*.json. Expected values are written out by hand
// here (or taken from the worked vectors of architecture.md 1.1 / 1.6), never computed by the
// splitter or decoder under test, so the C twin can be checked against the same files.
// Run: pnpm --filter @streamy/protocol gen:fixtures
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  V1_CAPS,
  bytesToHex,
  cobsEncode,
  crc32,
  encodeFrame,
  encodeMessage,
  frameBody,
  hexToBytes,
  makeFrame,
  messageToJson,
  toJson,
} from '../src/index.js';
import type { Body, JsonValue, Message } from '../src/index.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'fixtures');
const hexSp = (b: Uint8Array): string => bytesToHex(b).replace(/(..)/g, '$1 ').trim().toUpperCase();
const h = (s: string): Uint8Array => hexToBytes(s);
const ascii = (s: string): Uint8Array => Uint8Array.from(Array.from(s, (c) => c.charCodeAt(0)));

function write(rel: string, data: unknown): void {
  const p = join(root, rel);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, JSON.stringify(data, null, 2) + '\n');
}

// ------------------------------------------------------------------------------------------
// fixtures/proto

interface ValidCase {
  name: string;
  msg: Message;
  /** false when decode then encode is not byte-identical (unknown keys are skipped). */
  roundtrip?: false;
}
const id8 = (n: number): Uint8Array =>
  Uint8Array.from({ length: 8 }, (_, i) => (n + i * 17) & 0xff);

const page3x3: Message = {
  t: 'page.put',
  id: 21,
  body: {
    p: 1,
    rev: 3,
    title: 'Desk',
    strip: true,
    n: [
      {
        k: 0,
        r: [0, 28, 160, 151],
        pl: [id8(1), id8(2), id8(3), null],
        h: 0xdeadbeef,
        n: [
          { i: 0, y: 2, r: [36, 20, 88, 88], a: id8(9), c: 0xffffff },
          { i: 1, y: 3, r: [0, 112, 160, 24], s: 'Mail', f: 1, c: 0xe6e8ee, al: 1 },
        ],
      },
      {
        k: 4,
        r: [160, 179, 160, 151],
        fill: 0x1c1f25,
        rad: 28,
        st: 1,
        g: 3,
        act: [1, 2],
        off: 1,
        n: [
          { i: 0, y: 5, r: [30, 10, 100, 100], v: 370, c: 0x4cc38a, tc: 0x2a2f38, wd: 10, an: 200 },
          { i: 1, y: 3, r: [0, 50, 160, 40], s: '37%', f: 2, c: 0xffffff, src: [3, [3, 1]] },
          { i: 2, y: 7, r: [10, 110, 140, 30], d: Uint8Array.from([1, 40, 90, 200]), c: 0x4cc38a },
        ],
      },
    ],
  },
};

const valid: Record<string, ValidCase[]> = {
  ok: [
    { name: 'empty body (spec)', msg: { t: 'ok', id: 9, body: {} } },
    {
      name: 'page.put reply with need',
      msg: { t: 'ok', id: 21, body: { need: [id8(1), id8(9)] } },
    },
    {
      name: 'sys.hello reply (DeviceInfo with v1 caps, wid map keyed by layer type)',
      msg: {
        t: 'ok',
        id: 1,
        body: {
          fw: '0.1.0',
          hw: 'gt4848s040',
          proto: [1, 0],
          bootId: 0x1a2b3c4d,
          resetReason: 1,
          bootCount: 4,
          safe: false,
          w: 480,
          hpx: 480,
          rot: 0,
          caps: V1_CAPS as unknown as Body,
          lim: {
            msg: 32768,
            pageBytes: 12288,
            pages: 24,
            built: 3,
            keys: 25,
            layers: 8,
            txt: 96,
            timers: 8,
            assetStored: 262144,
            assetDecoded: 524288,
            cacheBytes: 3145728,
          },
          bench: { fullFrameMs: 27, memcpyKBs: 120000, pxBudget: 90000 },
          store: { total: 1048576, free: 1000000, count: 3 },
          scene: { themeRev: 2, shown: 1, pageRevs: [[1, 3]], timeValid: true, timerState: [] },
        },
      },
    },
    {
      name: 'sys.stats reply',
      msg: {
        t: 'ok',
        id: 14,
        body: {
          upS: 3600,
          heapInt: 120000,
          rxFrames: 9000,
          rxCrcErr: 2,
          retx: 3,
          pressLatMs: [31, 60],
          baud: 500000,
          stackFree: [
            [1, 2048],
            [2, 1024],
          ],
        },
      },
    },
  ],
  err: [
    { name: 'unknown type (spec)', msg: { t: 'err', id: 9, body: { code: 1, ref: 0x7f } } },
    {
      name: 'busy with text',
      msg: { t: 'err', id: 12, body: { code: 5, ref: 0x31, s: 'no slot' } },
    },
  ],
  'sys.hello': [
    {
      name: 'spec example',
      msg: {
        t: 'sys.hello',
        id: 1,
        body: { host: 'streamyd/0.1.0', epochMs: 1795867200000, tzMin: -180, e: 1 },
      },
    },
  ],
  'sys.time': [
    { name: 'time', msg: { t: 'sys.time', id: 0, body: { epochMs: 1795867200000, tzMin: 60 } } },
  ],
  'sys.host': [
    { name: 'sleep with caption', msg: { t: 'sys.host', id: 0, body: { e: 3, s: 'Mac asleep' } } },
    { name: 'live', msg: { t: 'sys.host', id: 0, body: { e: 1 } } },
  ],
  'sys.set': [
    {
      name: 'all fields',
      msg: {
        t: 'sys.set',
        id: 3,
        body: {
          bri: 204,
          fadeMs: 300,
          dimAfterS: 60,
          dimBri: 38,
          sleepAfterS: 600,
          goneMs: 6000,
          rot: 0,
          homeGesture: 1,
          swipeUp: 1,
        },
      },
    },
    { name: 'only brightness', msg: { t: 'sys.set', id: 4, body: { bri: 255 } } },
  ],
  'sys.stats': [{ name: 'request', msg: { t: 'sys.stats', id: 14, body: {} } }],
  'sys.cmd': [
    { name: 'reboot', msg: { t: 'sys.cmd', id: 5, body: { op: 1 } } },
    {
      name: 'fbCrc of a rect',
      msg: { t: 'sys.cmd', id: 6, body: { op: 5, r: [0, 28, 160, 151] } },
    },
    { name: 'test pattern', msg: { t: 'sys.cmd', id: 7, body: { op: 3, v: 1 } } },
  ],
  'theme.set': [
    {
      name: 'dark theme',
      msg: {
        t: 'theme.set',
        id: 8,
        body: {
          rev: 1,
          bg: 0x0b0d10,
          stripBg: 0x12151a,
          stripFg: 0xe6e8ee,
          stripDim: 0x6b7280,
          mute: 0x3a404b,
          ok: 0x4cc38a,
          warn: 0xf2b84b,
          err: 0xef5a5a,
          accent: 0x7c9cff,
          pressDy: 2,
          ghostOpa: 90,
          flashMs: 220,
          holdMs: 60,
          pxBudget: 90000,
          tr: 1,
        },
      },
    },
  ],
  'page.put': [{ name: 'two keys with layers (img txt arc spark)', msg: page3x3 }],
  'page.patch': [
    {
      name: 'value and text (spec)',
      msg: {
        t: 'page.patch',
        id: 0,
        body: {
          p: 2,
          n: [
            [4, 2, { v: 370 }],
            [4, 3, { s: '37%' }],
          ],
        },
      },
    },
    {
      name: 'add layer, remove layer, key state, spark push',
      msg: {
        t: 'page.patch',
        id: 31,
        body: {
          p: 1,
          n: [
            [4, 5, { y: 4, r: [0, 0, 20, 20], c: 0xff0000 }],
            [4, 6, null],
            [4, 255, { st: 4 }],
            [4, 2, { push: Uint8Array.from([5, 6, 7]) }],
          ],
        },
      },
    },
  ],
  'page.show': [
    { name: 'plain', msg: { t: 'page.show', id: 11, body: { p: 2 } } },
    { name: 'cascade from left', msg: { t: 'page.show', id: 12, body: { p: 2, tr: 1, dir: 1 } } },
  ],
  'page.drop': [{ name: 'three pages', msg: { t: 'page.drop', id: 0, body: { n: [3, 4, 300] } } }],
  'scene.set': [
    {
      name: 'order home offline lock persist',
      msg: {
        t: 'scene.set',
        id: 13,
        body: { rev: 4, order: [1, 2, 3], home: 1, offline: 20, lock: 21, persist: true },
      },
    },
  ],
  fx: [
    { name: 'ok ring (spec)', msg: { t: 'fx', id: 0, body: { p: 2, k: 4, e: 1, ms: 220 } } },
    { name: 'without duration', msg: { t: 'fx', id: 0, body: { p: 2, k: 4, e: 7 } } },
  ],
  toast: [
    { name: 'default duration', msg: { t: 'toast', id: 0, body: { s: 'Config error', e: 3 } } },
    { name: 'with duration', msg: { t: 'toast', id: 0, body: { s: 'Saved', e: 1, ms: 1200 } } },
  ],
  ask: [
    {
      name: 'confirm',
      msg: { t: 'ask', id: 15, body: { s: 'Quit?', yes: 'Quit', no: 'Cancel', ms: 5000 } },
    },
  ],
  'timer.set': [
    {
      name: 'pomodoro with done action',
      msg: {
        t: 'timer.set',
        id: 16,
        body: {
          x: 0,
          durMs: 1500000,
          remMs: 1500000,
          run: true,
          dir: 0,
          done: { e: 1, p: 2, home: 1 },
        },
      },
    },
    {
      name: 'stopwatch',
      msg: { t: 'timer.set', id: 17, body: { x: 1, durMs: 0, remMs: 0, run: false, dir: 1 } },
    },
  ],
  'asset.query': [
    { name: 'two ids', msg: { t: 'asset.query', id: 18, body: { n: [id8(1), id8(2)] } } },
  ],
  'asset.begin': [
    {
      name: 'single blob (spec)',
      msg: {
        t: 'asset.begin',
        id: 12,
        body: { a: h('28 88 65 81 4E 58 0C C7'), x: 1, len: 20 },
      },
    },
    {
      name: 'pinned blob',
      msg: { t: 'asset.begin', id: 19, body: { x: 2, a: id8(5), len: 3200, pin: true } },
    },
    {
      name: 'pack of two',
      msg: { t: 'asset.begin', id: 20, body: { x: 3, n: [id8(6), id8(7)], len: 1800 } },
    },
  ],
  'asset.end': [{ name: 'spec', msg: { t: 'asset.end', id: 13, body: { x: 1 } } }],
  'asset.drop': [{ name: 'one id', msg: { t: 'asset.drop', id: 0, body: { n: [id8(4)] } } }],
  'ev.key': [
    {
      name: 'tap (spec)',
      msg: { t: 'ev.key', id: 0, body: { p: 2, k: 4, e: 3, ms: 84, upMs: 123456 } },
    },
    {
      name: 'down with position',
      msg: { t: 'ev.key', id: 0, body: { p: 1, k: 0, e: 1, ms: 0, upMs: 99, xy: [80, 100] } },
    },
  ],
  'ev.swipe': [
    {
      name: 'left edge swipe',
      msg: { t: 'ev.swipe', id: 0, body: { e: 1, edge: true, from: 1, to: 2 } },
    },
    {
      name: 'bottom edge swipe up',
      msg: { t: 'ev.swipe', id: 0, body: { e: 3, edge: true, from: 1, to: null } },
    },
    {
      name: 'no target page',
      msg: { t: 'ev.swipe', id: 0, body: { e: 2, edge: false, from: 1, to: null } },
    },
  ],
  'ev.page': [{ name: 'swipe', msg: { t: 'ev.page', id: 0, body: { p: 2, rev: 3, e: 2 } } }],
  'ev.timer': [
    { name: 'done', msg: { t: 'ev.timer', id: 0, body: { x: 0, e: 1, epochMs: 1795867200000 } } },
    { name: 'done without time', msg: { t: 'ev.timer', id: 0, body: { x: 1, e: 1 } } },
  ],
  'ev.state': [{ name: 'stale dim', msg: { t: 'ev.state', id: 0, body: { e: 3, v: 1, bri: 38 } } }],
  'ev.need': [
    { name: 'assets', msg: { t: 'ev.need', id: 0, body: { n: [id8(8)] } } },
    { name: 'page model', msg: { t: 'ev.need', id: 0, body: { p: 5 } } },
  ],
  'ev.warn': [
    {
      name: 'unknown prop',
      msg: { t: 'ev.warn', id: 0, body: { e: 2, p: 1, k: 3, i: 2, s: 'prop 99' } },
    },
  ],
};

const emitProto = (name: string, cases: ValidCase[]): void => {
  const out = cases.map((c) => ({
    name: c.name,
    valid: true,
    hex: hexSp(encodeMessage(c.msg)),
    decoded: messageToJson(c.msg),
    roundtrip: c.roundtrip ?? true,
  }));
  write(`proto/${name}.json`, {
    format:
      'cases[]: { name, valid, hex (CBOR message), decoded ($b = byte string as hex), roundtrip }. ' +
      'valid: decode(hex) equals decoded; roundtrip: encode(decoded) equals hex.',
    type: name,
    cases: out,
  });
};
for (const [name, cases] of Object.entries(valid)) emitProto(name, cases);

// Cases that are not one message type's own: unknown types, skipped keys and malformed input.
write('proto/_unknown-and-invalid.json', {
  format:
    'cases[]: valid=true: decode(hex) equals decoded and never throws. valid=false: decode(hex) ' +
    'must report an error (TS: throws CodecError; C: negative return); roundtrip is true only for ' +
    'unknown types, which are kept as raw bytes.',
  cases: [
    {
      name: 'unknown type with id (reply ERR 1 expected)',
      valid: true,
      hex: '83 18 7F 09 A0',
      decoded: { t: 'unknown', type: 127, id: 9, raw: { $b: '83187f09a0' } },
      roundtrip: true,
    },
    {
      name: 'unknown type without id (ignored)',
      valid: true,
      hex: '83 18 7F 00 A1 01 02',
      decoded: { t: 'unknown', type: 127, id: 0, raw: { $b: '83187f00a10102' } },
      roundtrip: true,
    },
    {
      name: 'reserved ev.drag decodes as unknown',
      valid: true,
      hex: '83 18 87 00 A0',
      decoded: { t: 'unknown', type: 135, id: 0, raw: { $b: '83188700a0' } },
      roundtrip: true,
    },
    {
      name: 'unknown body key 200 is skipped',
      valid: true,
      hex: '83 18 26 00 A5 01 02 18 C8 05 02 04 0A 01 14 18 DC',
      decoded: { t: 'fx', id: 0, body: { p: 2, k: 4, e: 1, ms: 220 } },
      roundtrip: false,
    },
    {
      name: 'unknown key inside a nested map is skipped',
      valid: true,
      hex: '83 18 29 10 A5 12 00 18 8E 00 18 8F 00 18 90 F5 18 91 A2 18 C8 01 0A 01',
      decoded: {
        t: 'timer.set',
        id: 16,
        body: { x: 0, durMs: 0, remMs: 0, run: true, done: { e: 1 } },
      },
      roundtrip: false,
    },
    {
      name: 'truncated',
      valid: false,
      hex: '83 18 26 00 A4 01 02 02',
      decoded: null,
      roundtrip: false,
    },
    { name: 'trailing byte', valid: false, hex: '83 01 09 A0 00', decoded: null, roundtrip: false },
    { name: 'not an array', valid: false, hex: 'A0', decoded: null, roundtrip: false },
    { name: 'array of two', valid: false, hex: '82 01 09', decoded: null, roundtrip: false },
    {
      name: 'body is not a map',
      valid: false,
      hex: '83 01 09 80',
      decoded: null,
      roundtrip: false,
    },
    {
      name: 'float in body',
      valid: false,
      hex: '83 18 26 00 A1 06 F9 3C 00',
      decoded: null,
      roundtrip: false,
    },
    {
      name: 'tag in body',
      valid: false,
      hex: '83 01 09 A1 01 C0 00',
      decoded: null,
      roundtrip: false,
    },
    {
      name: 'indefinite array',
      valid: false,
      hex: '83 01 09 A1 01 9F 01 FF',
      decoded: null,
      roundtrip: false,
    },
    {
      name: 'map key is a text string',
      valid: false,
      hex: '83 01 09 A1 61 70 01',
      decoded: null,
      roundtrip: false,
    },
    {
      name: 'id above 65535',
      valid: false,
      hex: '83 01 1A 00 01 00 00 A0',
      decoded: null,
      roundtrip: false,
    },
    {
      name: 'negative message type',
      valid: false,
      hex: '83 20 09 A0',
      decoded: null,
      roundtrip: false,
    },
  ],
});

// ------------------------------------------------------------------------------------------
// fixtures/link

write('link/cobs-crc.json', {
  format:
    'crc[]: { hex | ascii, crc32 }. cobs[]: { raw (hex), enc (hex), encode: true when the encoder ' +
    'must produce enc exactly; the decoder must always accept enc }. ' +
    'cobsFullBlock: 254 x 01 encodes to 256 bytes and the 255 byte form decodes too.',
  crc: [
    { ascii: '123456789', crc32: 0xcbf43926 },
    { hex: '', crc32: 0 },
    { hex: '00', crc32: 0xd202ef8d },
    { hex: '00 00 00 00', crc32: 0x2144df1c },
  ],
  cobs: [
    { raw: '11 22 00 33', enc: '03 11 22 02 33', encode: true },
    { raw: '00', enc: '01 01', encode: true },
    { raw: '', enc: '01', encode: true },
    { raw: '11 22 33 44', enc: '05 11 22 33 44', encode: true },
    { raw: '11 22 00 00 00', enc: '03 11 22 01 01 01', encode: true },
  ],
  cobsFullBlock: { rawByte: 1, count: 254, encLength: 256, shortFormLength: 255 },
});

interface FrameJson {
  type: string;
  first: boolean;
  last: boolean;
  bulk: boolean;
  rwnd: number;
  seq: number;
  ack: number;
  payload: string;
}
const frameJson = (f: ReturnType<typeof makeFrame>): FrameJson => ({
  type: f.type,
  first: f.first,
  last: f.last,
  bulk: f.bulk,
  rwnd: f.rwnd,
  seq: f.seq,
  ack: f.ack,
  payload: bytesToHex(f.payload),
});

const F = {
  announce: makeFrame('announce', { payload: h('01 01 4D 3C 2B 1A 01 00 01 00') }),
  hello: makeFrame('hello', { payload: h('01 01 0D F0 FE CA 00 04 01') }),
  helloAck: makeFrame('helloAck', {
    rwnd: 8,
    payload: h('01 4D 3C 2B 1A 0D F0 FE CA 00 04 02 1F 00 00 00'),
  }),
  ack: makeFrame('ack', { ack: 5, rwnd: 8 }),
  nak: makeFrame('nak', { ack: 5, rwnd: 8 }),
  ping: makeFrame('ping', { ack: 5, rwnd: 4, payload: ascii('abcd') }),
  baudReq: makeFrame('baudReq', { ack: 1, rwnd: 4, payload: h('20 A1 07 00') }),
  evKey: makeFrame('data', {
    first: true,
    last: true,
    rwnd: 8,
    seq: 7,
    ack: 3,
    payload: h('83 18 80 00 A5 01 02 02 04 0A 03 14 18 54 13 1A 00 01 E2 40'),
  }),
  patch: makeFrame('data', {
    first: true,
    last: true,
    rwnd: 4,
    seq: 3,
    ack: 8,
    payload: h('83 18 22 00 A2 01 02 0D 82 83 04 02 A1 06 19 01 72 83 04 03 A1 07 63 33 37 25'),
  }),
  bulk: makeFrame('data', {
    first: true,
    last: true,
    bulk: true,
    rwnd: 4,
    seq: 4,
    ack: 8,
    payload: h('01 53 59 41 31 01 00 02 00 02 00 00 00 04 00 00 00 00 55 AA FF'),
  }),
};

const wire = (f: ReturnType<typeof makeFrame>): Uint8Array => encodeFrame(f);
const cat = (...parts: Uint8Array[]): Uint8Array => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
};
const flip = (b: Uint8Array, i: number): Uint8Array => {
  const c = b.slice();
  c[i] = (c[i] as number) ^ 0x40;
  return c;
};
const bootText =
  'ESP-ROM:esp32s3-20210327\r\nBuild:Mar 27 2021\r\nrst:0x1 (POWERON),boot:0x8 (SPI_FAST_FLASH_BOOT)\r\n';

// A frame with an unsupported version (2) and a valid CRC: must be dropped and counted as noise.
const badVersion = (() => {
  const body = frameBody(F.ack).slice();
  body[0] = 0x21;
  const crc = crc32(body.subarray(0, 6));
  new DataView(body.buffer).setUint32(6, crc, true);
  const enc = cobsEncode(body);
  return cat(Uint8Array.of(0), enc, Uint8Array.of(0));
})();

interface StreamCase {
  name: string;
  bytes: Uint8Array;
  chunks?: number[];
  frames: ReturnType<typeof makeFrame>[];
  text: string;
  noise: number;
}
const streams: StreamCase[] = [
  {
    name: 'worked frames back to back',
    bytes: cat(...[F.announce, F.hello, F.helloAck, F.ack, F.nak, F.ping, F.baudReq].map(wire)),
    frames: [F.announce, F.hello, F.helloAck, F.ack, F.nak, F.ping, F.baudReq],
    text: '',
    noise: 0,
  },
  {
    name: 'data frames',
    bytes: cat(wire(F.evKey), wire(F.patch), wire(F.bulk)),
    frames: [F.evKey, F.patch, F.bulk],
    text: '',
    noise: 0,
  },
  {
    name: 'same stream in one byte chunks',
    bytes: cat(wire(F.evKey), wire(F.patch)),
    chunks: Array.from({ length: wire(F.evKey).length + wire(F.patch).length }, () => 1),
    frames: [F.evKey, F.patch],
    text: '',
    noise: 0,
  },
  {
    name: 'ROM boot text before an ANNOUNCE (text never forges a frame)',
    bytes: cat(ascii(bootText), wire(F.announce)),
    frames: [F.announce],
    text: bootText,
    noise: 0,
  },
  {
    name: 'text between two frames',
    bytes: cat(wire(F.ack), ascii('I (123) sy_link: hello\r\n'), wire(F.nak)),
    frames: [F.ack, F.nak],
    text: 'I (123) sy_link: hello\r\n',
    noise: 0,
  },
  {
    name: 'binary garbage before a frame is noise, the frame survives',
    bytes: cat(
      Uint8Array.of(0x9c, 0xfe, 0x81, 0x17, 0x03, 0xfa, 0xe0, 0x91, 0xaa, 0xbb),
      wire(F.ack),
    ),
    frames: [F.ack],
    text: '',
    noise: 1,
  },
  {
    name: 'flipped byte fails the CRC: one noise segment, next frame fine',
    bytes: cat(flip(wire(F.patch), 12), wire(F.ack)),
    frames: [F.ack],
    text: '',
    noise: 1,
  },
  {
    name: 'duplicated delimiters make empty segments that are ignored',
    bytes: cat(
      Uint8Array.of(0, 0, 0),
      wire(F.ack),
      Uint8Array.of(0, 0),
      wire(F.nak),
      Uint8Array.of(0),
    ),
    frames: [F.ack, F.nak],
    text: '',
    noise: 0,
  },
  {
    name: 'truncated frame is flushed by the next leading delimiter',
    bytes: cat(wire(F.patch).subarray(0, 20), wire(F.ack)),
    frames: [F.ack],
    text: '',
    noise: 1,
  },
  {
    name: 'two frames merged by lost delimiters fail as one segment',
    bytes: cat(
      wire(F.ack).subarray(0, wire(F.ack).length - 1),
      wire(F.nak).subarray(1),
      wire(F.ping),
    ),
    frames: [F.ping],
    text: '',
    noise: 1,
  },
  {
    name: 'unsupported version with a valid CRC is dropped',
    bytes: cat(badVersion, wire(F.ack)),
    frames: [F.ack],
    text: '',
    noise: 1,
  },
  {
    name: 'frame split at an arbitrary point',
    bytes: cat(wire(F.helloAck), wire(F.evKey)),
    chunks: [5, 17, 3, 200],
    frames: [F.helloAck, F.evKey],
    text: '',
    noise: 0,
  },
];

write('link/streams.json', {
  format:
    'cases[]: { name, hex (the byte stream), chunks (optional chunk sizes; the rest is one chunk), ' +
    'frames[] expected in order, text (concatenation of every text item), noise (count of noise ' +
    'segments: not a frame and under 80% printable) }. Text may be split into several items; ' +
    'compare the concatenation.',
  cases: streams.map((c) => ({
    name: c.name,
    hex: hexSp(c.bytes),
    ...(c.chunks === undefined ? {} : { chunks: c.chunks }),
    frames: c.frames.map(frameJson),
    text: c.text,
    noise: c.noise,
  })),
});

// Worked frames of 1.1 with their wire bytes, for encoder checks in C.
write('link/frames.json', {
  format:
    'cases[]: { name, frame, wire (hex, both delimiters), crc32 }. encode(frame) equals wire.',
  cases: Object.entries(F).map(([name, f]) => ({
    name,
    frame: frameJson(f),
    wire: hexSp(wire(f)),
    crc32: (() => {
      const b = frameBody(f);
      return new DataView(b.buffer).getUint32(b.length - 4, true);
    })(),
  })),
});

const unused: JsonValue = toJson({});
void unused;
console.log('gen-fixtures: wrote fixtures/proto and fixtures/link');
