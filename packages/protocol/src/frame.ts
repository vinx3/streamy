// Layer 1: frames (architecture.md 1.1).
//   wire := 00 COBS( hdr[6] | payload[len] | crc[4] ) 00
import { cobsDecode, cobsEncode } from './cobs.js';
import { crc32 } from './crc32.js';

export const PROTO_VERSION = 1;
export const HEADER_BYTES = 6;
export const CRC_BYTES = 4;
export const MAX_PAYLOAD = 1024;

export type FrameType =
  | 'data'
  | 'ack'
  | 'nak'
  | 'ping'
  | 'pong'
  | 'hello'
  | 'helloAck'
  | 'announce'
  | 'baudReq'
  | 'baudAck'
  | 'baudCommit'
  | 'log'
  | 'reset';

export interface Frame {
  readonly type: FrameType;
  readonly first: boolean;
  readonly last: boolean;
  readonly bulk: boolean;
  readonly rwnd: number;
  readonly seq: number;
  readonly ack: number;
  readonly payload: Uint8Array;
}

export const FRAME_TYPE_NAMES: readonly FrameType[] = [
  'data',
  'ack',
  'nak',
  'ping',
  'pong',
  'hello',
  'helloAck',
  'announce',
  'baudReq',
  'baudAck',
  'baudCommit',
  'log',
  'reset',
];

const TYPE_CODE: Readonly<Record<FrameType, number>> = {
  data: 0,
  ack: 1,
  nak: 2,
  ping: 3,
  pong: 4,
  hello: 5,
  helloAck: 6,
  announce: 7,
  baudReq: 8,
  baudAck: 9,
  baudCommit: 10,
  log: 11,
  reset: 12,
};

export function frameTypeCode(type: FrameType): number {
  return TYPE_CODE[type];
}

/** Build a frame with defaults for the fields a caller rarely cares about. */
export function makeFrame(type: FrameType, fields: Partial<Omit<Frame, 'type'>> = {}): Frame {
  return {
    type,
    first: fields.first ?? false,
    last: fields.last ?? false,
    bulk: fields.bulk ?? false,
    rwnd: fields.rwnd ?? 0,
    seq: fields.seq ?? 0,
    ack: fields.ack ?? 0,
    payload: fields.payload ?? new Uint8Array(0),
  };
}

/** The 6-byte header followed by the payload, without CRC and COBS. */
export function frameBody(frame: Frame): Uint8Array {
  const len = frame.payload.length;
  if (len > MAX_PAYLOAD) throw new RangeError(`frame payload ${len} exceeds ${MAX_PAYLOAD}`);
  const out = new Uint8Array(HEADER_BYTES + len + CRC_BYTES);
  out[0] = (PROTO_VERSION << 4) | TYPE_CODE[frame.type];
  out[1] =
    (frame.first ? 1 : 0) | (frame.last ? 2 : 0) | (frame.bulk ? 4 : 0) | ((frame.rwnd & 0xf) << 4);
  out[2] = frame.seq & 0xff;
  out[3] = frame.ack & 0xff;
  out[4] = len & 0xff;
  out[5] = len >>> 8;
  out.set(frame.payload, HEADER_BYTES);
  const crc = crc32(out.subarray(0, HEADER_BYTES + len));
  const v = new DataView(out.buffer, out.byteOffset, out.byteLength);
  v.setUint32(HEADER_BYTES + len, crc, true);
  return out;
}

/** Encode a frame for the wire, including both 0x00 delimiters. */
export function encodeFrame(frame: Frame): Uint8Array {
  const enc = cobsEncode(frameBody(frame));
  const out = new Uint8Array(enc.length + 2);
  out.set(enc, 1);
  return out;
}

/** Bytes on the wire for a DATA-sized frame with `payloadBytes` of payload. */
export function wireBytes(payloadBytes: number): number {
  const n = HEADER_BYTES + payloadBytes + CRC_BYTES;
  return n + Math.floor(n / 254) + 1 + 2;
}

export type FrameParse =
  | { readonly ok: true; readonly frame: Frame }
  | { readonly ok: false; readonly reason: 'short' | 'version' | 'length' | 'crc' | 'type' };

/** Validate a COBS-decoded segment (receiver rule 2) and turn it into a Frame. */
export function parseFrameBytes(d: Uint8Array): FrameParse {
  if (d.length < HEADER_BYTES + CRC_BYTES) return { ok: false, reason: 'short' };
  const vt = d[0] as number;
  if (vt >> 4 !== PROTO_VERSION) return { ok: false, reason: 'version' };
  const len = (d[4] as number) | ((d[5] as number) << 8);
  if (len !== d.length - HEADER_BYTES - CRC_BYTES || len > MAX_PAYLOAD) {
    return { ok: false, reason: 'length' };
  }
  const v = new DataView(d.buffer, d.byteOffset, d.byteLength);
  if (v.getUint32(d.length - CRC_BYTES, true) !== crc32(d.subarray(0, d.length - CRC_BYTES))) {
    return { ok: false, reason: 'crc' };
  }
  const type = FRAME_TYPE_NAMES[vt & 0xf];
  if (type === undefined) return { ok: false, reason: 'type' };
  const fl = d[1] as number;
  return {
    ok: true,
    frame: {
      type,
      first: (fl & 1) !== 0,
      last: (fl & 2) !== 0,
      bulk: (fl & 4) !== 0,
      rwnd: fl >>> 4,
      seq: d[2] as number,
      ack: d[3] as number,
      payload: d.slice(HEADER_BYTES, HEADER_BYTES + len),
    },
  };
}

export type SplitItem =
  | { readonly kind: 'frame'; readonly frame: Frame }
  | { readonly kind: 'text'; readonly text: string }
  | { readonly kind: 'noise'; readonly bytes: number; readonly crc?: true };

const MAX_SEGMENT = 1100; // a real frame is at most 1039 COBS bytes between delimiters

function isPrintable(b: number): boolean {
  return (b >= 0x20 && b <= 0x7e) || b === 0x0d || b === 0x0a || b === 0x09;
}

function ascii(bytes: Uint8Array): string {
  let s = '';
  for (let i = 0; i < bytes.length; i += 1) s += String.fromCharCode(bytes[i] as number);
  return s;
}

function classify(seg: Uint8Array): SplitItem {
  const dec = cobsDecode(seg);
  if (dec !== null) {
    const p = parseFrameBytes(dec);
    if (p.ok) return { kind: 'frame', frame: p.frame };
  }
  let printable = 0;
  for (let i = 0; i < seg.length; i += 1) if (isPrintable(seg[i] as number)) printable += 1;
  if (printable * 5 >= seg.length * 4) return { kind: 'text', text: ascii(seg) };
  const crcFailure =
    dec !== null &&
    (() => {
      const p = parseFrameBytes(dec);
      return !p.ok && p.reason === 'crc';
    })();
  return crcFailure
    ? { kind: 'noise', bytes: seg.length, crc: true }
    : { kind: 'noise', bytes: seg.length };
}

/**
 * Pure splitter step. `pending` is the unterminated tail from the previous call. Returns the new
 * tail and the items found. Boot text is surfaced as `text` as soon as a complete line arrives
 * (a frame never starts with an all-printable run, so this cannot cut a frame); the remainder of
 * a text segment is surfaced at the next delimiter, at `flushSplit`, or at the segment size cap.
 */
export function splitStep(
  pending: Uint8Array,
  chunk: Uint8Array,
): { readonly pending: Uint8Array; readonly items: SplitItem[] } {
  const items: SplitItem[] = [];
  let start = 0;
  let buf = pending;
  for (let i = 0; i < chunk.length; i += 1) {
    if (chunk[i] !== 0) continue;
    const seg = concat(buf, chunk.subarray(start, i));
    if (seg.length > 0) items.push(classify(seg));
    buf = EMPTY;
    start = i + 1;
  }
  buf = concat(buf, chunk.subarray(start));
  while (buf.length > MAX_SEGMENT) {
    items.push(classify(buf.subarray(0, MAX_SEGMENT)));
    buf = buf.slice(MAX_SEGMENT);
  }
  // Early text: an all-printable tail that holds a complete line.
  if (buf.length > 0) {
    let last = -1;
    let all = true;
    for (let i = 0; i < buf.length; i += 1) {
      const b = buf[i] as number;
      if (!isPrintable(b)) {
        all = false;
        break;
      }
      if (b === 0x0a) last = i;
    }
    if (all && last >= 0) {
      items.push({ kind: 'text', text: ascii(buf.subarray(0, last + 1)) });
      buf = buf.slice(last + 1);
    }
  }
  return { pending: buf, items };
}

/** Surface whatever is buffered (the host calls this after a quiet period). */
export function flushSplit(pending: Uint8Array): SplitItem[] {
  return pending.length > 0 ? [classify(pending)] : [];
}

const EMPTY = new Uint8Array(0);

function concat(a: Uint8Array, b: Uint8Array): Uint8Array {
  if (a.length === 0) return b.slice();
  if (b.length === 0) return a;
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}

/** Stateful wrapper over `splitStep` for callers that are not reducers. */
export class FrameSplitter {
  private pending: Uint8Array = EMPTY;
  /** Segments that decoded as a frame but failed the CRC. */
  crcErrors = 0;
  /** Segments that were neither a frame nor text. */
  noiseSegments = 0;

  push(chunk: Uint8Array): SplitItem[] {
    const r = splitStep(this.pending, chunk);
    this.pending = r.pending;
    this.count(r.items);
    return r.items;
  }

  /** Surface a buffered unterminated tail (for example after 20 ms of silence). */
  flush(): SplitItem[] {
    const items = flushSplit(this.pending);
    this.pending = EMPTY;
    this.count(items);
    return items;
  }

  private count(items: readonly SplitItem[]): void {
    for (const it of items) {
      if (it.kind !== 'noise') continue;
      this.noiseSegments += 1;
      if (it.crc === true) this.crcErrors += 1;
    }
  }
}

export function mtuForBaud(baud: number): 256 | 512 | 1024 {
  if (baud >= 460800) return 1024;
  if (baud >= 230400) return 512;
  return 256;
}
