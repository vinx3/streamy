// Runs fixtures/proto and fixtures/link: the same files the C twin is tested against.
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from '@jest/globals';
import {
  CodecError,
  FrameSplitter,
  cobsDecode,
  cobsEncode,
  crc32,
  decodeMessage,
  encodeFrame,
  encodeMessage,
  fromJson,
  hexToBytes,
  makeFrame,
  messageFromJson,
} from '../src/index.js';
import type { Frame, JsonValue } from '../src/index.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'fixtures');
const load = <T>(rel: string): T => JSON.parse(readFileSync(join(root, rel), 'utf8')) as T;
const hex = (b: Uint8Array): string =>
  Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');

interface ProtoCase {
  name: string;
  valid: boolean;
  hex: string;
  decoded: JsonValue;
  roundtrip: boolean;
}
interface ProtoFile {
  type?: string;
  cases: ProtoCase[];
}

describe('fixtures/proto', () => {
  const files = readdirSync(join(root, 'proto')).filter((f) => f.endsWith('.json'));
  it('has one file per message type plus the unknown/invalid file', () => {
    expect(files.length).toBeGreaterThanOrEqual(30);
  });
  for (const file of files) {
    const data = load<ProtoFile>(`proto/${file}`);
    for (const c of data.cases) {
      it(`${file}: ${c.name}`, () => {
        const bytes = hexToBytes(c.hex);
        if (!c.valid) {
          expect(() => decodeMessage(bytes)).toThrow(CodecError);
          return;
        }
        const msg = decodeMessage(bytes);
        expect(msg).toEqual(messageFromJson(c.decoded));
        if (c.roundtrip) expect(hex(encodeMessage(msg))).toBe(hex(bytes));
        // decode(encode(decoded)) is stable even when the original carried skipped keys
        expect(decodeMessage(encodeMessage(msg))).toEqual(msg);
      });
    }
  }
});

interface FrameJson {
  type: Frame['type'];
  first: boolean;
  last: boolean;
  bulk: boolean;
  rwnd: number;
  seq: number;
  ack: number;
  payload: string;
}
const toFrame = (f: FrameJson): Frame =>
  makeFrame(f.type, { ...f, payload: hexToBytes(f.payload) });

describe('fixtures/link', () => {
  it('cobs and crc vectors', () => {
    const d = load<{
      crc: { hex?: string; ascii?: string; crc32: number }[];
      cobs: { raw: string; enc: string; encode: boolean }[];
    }>('link/cobs-crc.json');
    for (const c of d.crc) {
      const b =
        c.ascii !== undefined
          ? Uint8Array.from(Array.from(c.ascii, (ch) => ch.charCodeAt(0)))
          : hexToBytes(c.hex ?? '');
      expect(crc32(b)).toBe(c.crc32);
    }
    for (const c of d.cobs) {
      const raw = hexToBytes(c.raw);
      const enc = hexToBytes(c.enc);
      if (c.encode) expect(hex(cobsEncode(raw))).toBe(hex(enc));
      expect(hex(cobsDecode(enc) as Uint8Array)).toBe(hex(raw));
    }
  });

  it('worked frames encode to the documented wire bytes', () => {
    const d = load<{ cases: { name: string; frame: FrameJson; wire: string; crc32: number }[] }>(
      'link/frames.json',
    );
    expect(d.cases.length).toBeGreaterThanOrEqual(10);
    for (const c of d.cases)
      expect(hex(encodeFrame(toFrame(c.frame)))).toBe(hex(hexToBytes(c.wire)));
  });

  const streams = load<{
    cases: {
      name: string;
      hex: string;
      chunks?: number[];
      frames: FrameJson[];
      text: string;
      noise: number;
    }[];
  }>('link/streams.json');
  for (const c of streams.cases) {
    it(`stream: ${c.name}`, () => {
      const bytes = hexToBytes(c.hex);
      const sp = new FrameSplitter();
      const items = [];
      let o = 0;
      for (const n of c.chunks ?? []) {
        items.push(...sp.push(bytes.subarray(o, o + n)));
        o += n;
      }
      if (o < bytes.length) items.push(...sp.push(bytes.subarray(o)));
      items.push(...sp.flush());
      const frames = items.flatMap((i) => (i.kind === 'frame' ? [i.frame] : []));
      const text = items.map((i) => (i.kind === 'text' ? i.text : '')).join('');
      const noise = items.filter((i) => i.kind === 'noise').length;
      expect(frames).toEqual(c.frames.map(toFrame));
      expect(text).toBe(c.text);
      expect(noise).toBe(c.noise);
    });
  }

  it('fromJson maps byte strings', () => {
    expect(fromJson({ a: { $b: '0102' } })).toEqual({ a: Uint8Array.of(1, 2) });
  });
});
