// Every worked vector of architecture.md section 1 (frames, COBS, CRC, messages, assets).
import { describe, expect, it } from '@jest/globals';
import {
  FrameSplitter,
  cobsDecode,
  cobsEncode,
  crc32,
  decodeAnnounce,
  decodeHello,
  decodeHelloAck,
  decodeMessage,
  encodeAnnounce,
  encodeFrame,
  encodeHello,
  encodeHelloAck,
  encodeMessage,
  encodeU32,
  makeFrame,
} from '../src/index.js';
import type { Message } from '../src/index.js';
import { fromHex, toHex } from './hex.js';

const ascii = (s: string): Uint8Array => Uint8Array.from(Array.from(s, (c) => c.charCodeAt(0)));

describe('CRC-32', () => {
  it('matches the check value', () => {
    expect(crc32(ascii('123456789'))).toBe(0xcbf43926);
  });
  it('is incremental with a seed', () => {
    const a = ascii('1234');
    const b = ascii('56789');
    expect(crc32(b, crc32(a))).toBe(0xcbf43926);
  });
});

describe('COBS', () => {
  const cases: [string, string][] = [
    ['11 22 00 33', '03 11 22 02 33'],
    ['00', '01 01'],
    ['', '01'],
  ];
  for (const [raw, enc] of cases) {
    it(`encodes ${raw || 'empty'}`, () => {
      expect(toHex(cobsEncode(fromHex(raw)))).toBe(enc);
      expect(toHex(cobsDecode(fromHex(enc)) as Uint8Array)).toBe(raw);
    });
  }
  it('254 x 01 encodes to 256 bytes and decodes from both forms', () => {
    const raw = new Uint8Array(254).fill(1);
    const enc = cobsEncode(raw);
    expect(enc.length).toBe(256);
    expect(enc[0]).toBe(0xff);
    expect(enc[255]).toBe(1);
    expect(cobsDecode(enc)).toEqual(raw);
    expect(cobsDecode(enc.subarray(0, 255))).toEqual(raw);
  });
  it('round-trips random buffers and sizes the output as n + n/254 + 1 at most', () => {
    let s = 12345;
    const rnd = (): number => {
      s = (Math.imul(s, 1103515245) + 12345) >>> 0;
      return s >>> 16;
    };
    for (let n = 0; n < 1100; n += 7) {
      const b = Uint8Array.from({ length: n }, () => (rnd() % 5 === 0 ? 0 : rnd() & 0xff));
      const e = cobsEncode(b);
      expect(e.includes(0)).toBe(false);
      expect(e.length).toBeLessThanOrEqual(n + Math.floor(n / 254) + 1);
      expect(cobsDecode(e)).toEqual(b);
    }
  });
  it('rejects zero bytes and overruns', () => {
    expect(cobsDecode(Uint8Array.of(3, 1, 0))).toBeNull();
    expect(cobsDecode(Uint8Array.of(5, 1, 2))).toBeNull();
  });
});

interface FrameVector {
  name: string;
  frame: Parameters<typeof makeFrame>;
  wire: string;
}

const frameVectors: FrameVector[] = [
  {
    name: 'ANNOUNCE',
    frame: ['announce', { payload: fromHex('01 01 4D 3C 2B 1A 01 00 01 00') }],
    wire: '00 02 17 01 01 02 0A 08 01 01 4D 3C 2B 1A 01 02 01 05 4A 2E 2C DE 00',
  },
  {
    name: 'HELLO',
    frame: ['hello', { payload: fromHex('01 01 0D F0 FE CA 00 04 01') }],
    wire: '00 02 15 01 01 02 09 07 01 01 0D F0 FE CA 07 04 01 6E 65 70 89 00',
  },
  {
    name: 'HELLO_ACK',
    frame: [
      'helloAck',
      { rwnd: 8, payload: fromHex('01 4D 3C 2B 1A 0D F0 FE CA 00 04 02 1F 00 00 00') },
    ],
    wire: '00 03 16 80 01 02 10 0A 01 4D 3C 2B 1A 0D F0 FE CA 04 04 02 1F 01 01 05 FE 08 B8 43 00',
  },
  {
    name: 'ACK',
    frame: ['ack', { ack: 5, rwnd: 8 }],
    wire: '00 03 11 80 02 05 01 05 E4 02 65 CE 00',
  },
  {
    name: 'NAK',
    frame: ['nak', { ack: 5, rwnd: 8 }],
    wire: '00 03 12 80 02 05 01 05 4A 70 F1 48 00',
  },
  {
    name: 'PING',
    frame: ['ping', { ack: 5, rwnd: 4, payload: ascii('abcd') }],
    wire: '00 03 13 40 03 05 04 09 61 62 63 64 26 2E EE F4 00',
  },
  {
    name: 'BAUD_REQ',
    frame: ['baudReq', { ack: 1, rwnd: 4, payload: encodeU32(500000) }],
    wire: '00 03 18 40 03 01 04 04 20 A1 07 05 61 ED 4E 03 00',
  },
  {
    name: 'ev.key DATA',
    frame: [
      'data',
      {
        first: true,
        last: true,
        rwnd: 8,
        seq: 7,
        ack: 3,
        payload: fromHex('83 18 80 00 A5 01 02 02 04 0A 03 14 18 54 13 1A 00 01 E2 40'),
      },
    ],
    wire:
      '00 06 10 83 07 03 14 04 83 18 80 0D A5 01 02 02 04 0A 03 14 18 54 13 1A 08 01 E2 40 ' +
      'B8 F0 62 61 00',
  },
  {
    name: 'page.patch DATA',
    frame: [
      'data',
      {
        first: true,
        last: true,
        rwnd: 4,
        seq: 3,
        ack: 8,
        payload: fromHex(
          '83 18 22 00 A2 01 02 0D 82 83 04 02 A1 06 19 01 72 83 04 03 A1 07 63 33 37 25',
        ),
      },
    ],
    wire:
      '00 06 10 43 03 08 1A 04 83 18 22 1B A2 01 02 0D 82 83 04 02 A1 06 19 01 72 83 04 03 ' +
      'A1 07 63 33 37 25 BF 90 3C 2E 00',
  },
  {
    name: 'asset bulk DATA',
    frame: [
      'data',
      {
        first: true,
        last: true,
        bulk: true,
        rwnd: 4,
        seq: 4,
        ack: 8,
        payload: fromHex('01 53 59 41 31 01 00 02 00 02 00 00 00 04 00 00 00 00 55 AA FF'),
      },
    ],
    wire:
      '00 06 10 47 04 08 15 07 01 53 59 41 31 01 02 02 02 02 01 01 02 04 01 01 01 08 55 AA FF ' +
      '9C E5 DF 51 00',
  },
];

describe('frame vectors', () => {
  for (const v of frameVectors) {
    it(`${v.name}: encode, then split and decode`, () => {
      const frame = makeFrame(...v.frame);
      const wire = encodeFrame(frame);
      expect(toHex(wire)).toBe(toHex(fromHex(v.wire)));
      const items = new FrameSplitter().push(fromHex(v.wire));
      expect(items).toHaveLength(1);
      const item = items[0];
      expect(item?.kind).toBe('frame');
      if (item?.kind === 'frame') expect(item.frame).toEqual(frame);
    });
  }

  it('fixed payload codecs round-trip the worked frames', () => {
    const ann = decodeAnnounce(fromHex('01 01 4D 3C 2B 1A 01 00 01 00'));
    expect(ann).toEqual({
      protoMin: 1,
      protoMax: 1,
      bootId: 0x1a2b3c4d,
      fwVer: 1,
      resetReason: 1,
      flags: 0,
    });
    expect(toHex(encodeAnnounce(ann as NonNullable<typeof ann>))).toBe(
      '01 01 4D 3C 2B 1A 01 00 01 00',
    );
    const hello = decodeHello(fromHex('01 01 0D F0 FE CA 00 04 01'));
    expect(hello).toEqual({
      protoMin: 1,
      protoMax: 1,
      nonce: 0xcafef00d,
      maxPayload: 1024,
      window: 1,
    });
    expect(toHex(encodeHello(hello as NonNullable<typeof hello>))).toBe(
      '01 01 0D F0 FE CA 00 04 01',
    );
    const ack = decodeHelloAck(fromHex('01 4D 3C 2B 1A 0D F0 FE CA 00 04 02 1F 00 00 00'));
    expect(ack).toEqual({
      proto: 1,
      bootId: 0x1a2b3c4d,
      nonceEcho: 0xcafef00d,
      maxPayload: 1024,
      window: 2,
      baudMask: 0x1f,
    });
    expect(toHex(encodeHelloAck(ack as NonNullable<typeof ack>))).toBe(
      '01 4D 3C 2B 1A 0D F0 FE CA 00 04 02 1F 00 00 00',
    );
  });

  it('readers ignore trailing bytes', () => {
    expect(decodeHello(fromHex('01 01 0D F0 FE CA 00 04 01 FF FF'))?.window).toBe(1);
  });
});

describe('message vectors', () => {
  const vectors: { name: string; hex: string; msg: Message }[] = [
    {
      name: 'ev.key',
      hex: '83 18 80 00 A5 01 02 02 04 0A 03 14 18 54 13 1A 00 01 E2 40',
      msg: { t: 'ev.key', id: 0, body: { p: 2, k: 4, e: 3, ms: 84, upMs: 123456 } },
    },
    {
      name: 'page.patch',
      hex: '83 18 22 00 A2 01 02 0D 82 83 04 02 A1 06 19 01 72 83 04 03 A1 07 63 33 37 25',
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
      name: 'fx',
      hex: '83 18 26 00 A4 01 02 02 04 0A 01 14 18 DC',
      msg: { t: 'fx', id: 0, body: { p: 2, k: 4, e: 1, ms: 220 } },
    },
    {
      name: 'sys.hello',
      hex:
        '83 10 01 A4 18 31 6E 73 74 72 65 61 6D 79 64 2F 30 2E 31 2E 30 18 32 1B 00 00 01 A2 ' +
        '22 06 CA 00 18 33 38 B3 0A 01',
      msg: {
        t: 'sys.hello',
        id: 1,
        body: { host: 'streamyd/0.1.0', epochMs: 1795867200000, tzMin: -180, e: 1 },
      },
    },
    { name: 'ok', hex: '83 01 09 A0', msg: { t: 'ok', id: 9, body: {} } },
    {
      name: 'err',
      hex: '83 02 09 A2 18 88 01 18 89 18 7F',
      msg: { t: 'err', id: 9, body: { code: 1, ref: 0x7f } },
    },
    {
      name: 'asset.begin',
      hex: '83 18 31 0C A3 09 48 28 88 65 81 4E 58 0C C7 12 01 18 85 14',
      msg: {
        t: 'asset.begin',
        id: 12,
        body: { a: fromHex('28 88 65 81 4E 58 0C C7'), x: 1, len: 20 },
      },
    },
    {
      name: 'asset.end',
      hex: '83 18 32 0D A1 12 01',
      msg: { t: 'asset.end', id: 13, body: { x: 1 } },
    },
  ];
  for (const v of vectors) {
    it(`${v.name} encodes to the documented bytes and decodes back`, () => {
      expect(toHex(encodeMessage(v.msg))).toBe(toHex(fromHex(v.hex)));
      expect(decodeMessage(fromHex(v.hex))).toEqual(v.msg);
    });
  }

  it('unknown type with an id is kept as unknown', () => {
    const raw = fromHex('83 18 7F 09 A0');
    const m = decodeMessage(raw);
    expect(m).toEqual({ t: 'unknown', type: 0x7f, id: 9, raw });
    expect(encodeMessage(m)).toEqual(raw);
  });

  it('skips unknown body keys', () => {
    // fx with an extra unknown key 200 (18 C8) between known ones
    const m = decodeMessage(fromHex('83 18 26 00 A5 01 02 18 C8 05 02 04 0A 01 14 18 DC'));
    expect(m).toEqual({ t: 'fx', id: 0, body: { p: 2, k: 4, e: 1, ms: 220 } });
  });
});
