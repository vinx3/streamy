// Fixed payloads of the unsequenced frame types (architecture.md 1.1). Readers ignore trailing
// bytes; writers only ever append fields.

export interface HelloPayload {
  readonly protoMin: number;
  readonly protoMax: number;
  readonly nonce: number;
  readonly maxPayload: number;
  readonly window: number;
}
export interface HelloAckPayload {
  readonly proto: number;
  readonly bootId: number;
  readonly nonceEcho: number;
  readonly maxPayload: number;
  readonly window: number;
  readonly baudMask: number;
}
export interface AnnouncePayload {
  readonly protoMin: number;
  readonly protoMax: number;
  readonly bootId: number;
  readonly fwVer: number;
  readonly resetReason: number;
  readonly flags: number;
}
export interface LogPayload {
  readonly level: number;
  readonly tag: string;
  readonly text: string;
}

function view(b: Uint8Array): DataView {
  return new DataView(b.buffer, b.byteOffset, b.byteLength);
}

export function encodeHello(p: HelloPayload): Uint8Array {
  const b = new Uint8Array(9);
  const v = view(b);
  b[0] = p.protoMin;
  b[1] = p.protoMax;
  v.setUint32(2, p.nonce >>> 0, true);
  v.setUint16(6, p.maxPayload, true);
  b[8] = p.window;
  return b;
}
export function decodeHello(b: Uint8Array): HelloPayload | null {
  if (b.length < 9) return null;
  const v = view(b);
  return {
    protoMin: b[0] as number,
    protoMax: b[1] as number,
    nonce: v.getUint32(2, true),
    maxPayload: v.getUint16(6, true),
    window: b[8] as number,
  };
}

export function encodeHelloAck(p: HelloAckPayload): Uint8Array {
  const b = new Uint8Array(16);
  const v = view(b);
  b[0] = p.proto;
  v.setUint32(1, p.bootId >>> 0, true);
  v.setUint32(5, p.nonceEcho >>> 0, true);
  v.setUint16(9, p.maxPayload, true);
  b[11] = p.window;
  v.setUint32(12, p.baudMask >>> 0, true);
  return b;
}
export function decodeHelloAck(b: Uint8Array): HelloAckPayload | null {
  if (b.length < 16) return null;
  const v = view(b);
  return {
    proto: b[0] as number,
    bootId: v.getUint32(1, true),
    nonceEcho: v.getUint32(5, true),
    maxPayload: v.getUint16(9, true),
    window: b[11] as number,
    baudMask: v.getUint32(12, true),
  };
}

export function encodeAnnounce(p: AnnouncePayload): Uint8Array {
  const b = new Uint8Array(10);
  const v = view(b);
  b[0] = p.protoMin;
  b[1] = p.protoMax;
  v.setUint32(2, p.bootId >>> 0, true);
  v.setUint16(6, p.fwVer, true);
  b[8] = p.resetReason;
  b[9] = p.flags;
  return b;
}
export function decodeAnnounce(b: Uint8Array): AnnouncePayload | null {
  if (b.length < 10) return null;
  const v = view(b);
  return {
    protoMin: b[0] as number,
    protoMax: b[1] as number,
    bootId: v.getUint32(2, true),
    fwVer: v.getUint16(6, true),
    resetReason: b[8] as number,
    flags: b[9] as number,
  };
}

export function encodeU32(n: number): Uint8Array {
  const b = new Uint8Array(4);
  view(b).setUint32(0, n >>> 0, true);
  return b;
}
export function decodeU32(b: Uint8Array): number | null {
  return b.length < 4 ? null : view(b).getUint32(0, true);
}

export function encodeLog(p: LogPayload): Uint8Array {
  const tag = Array.from(p.tag.slice(0, 255), (c) => c.charCodeAt(0) & 0xff);
  const text = Array.from(p.text.slice(0, 200), (c) => c.charCodeAt(0) & 0xff);
  return Uint8Array.from([p.level, tag.length, ...tag, ...text]);
}
export function decodeLog(b: Uint8Array): LogPayload | null {
  if (b.length < 2) return null;
  const tagLen = b[1] as number;
  if (b.length < 2 + tagLen) return null;
  let tag = '';
  for (let i = 0; i < tagLen; i += 1) tag += String.fromCharCode(b[2 + i] as number);
  let text = '';
  for (let i = 2 + tagLen; i < b.length; i += 1) text += String.fromCharCode(b[i] as number);
  return { level: b[0] as number, tag, text };
}

export function encodeReset(reason: number): Uint8Array {
  return Uint8Array.of(reason);
}
export function decodeReset(b: Uint8Array): number | null {
  return b.length < 1 ? null : (b[0] as number);
}

/** `baudMask`: bit0 115200, bit1 230400, bit2 500000, bit3 1000000, bit4 2000000. */
export const BAUD_MASK_BITS: readonly (readonly [baud: number, bit: number])[] = [
  [2000000, 4],
  [1000000, 3],
  [500000, 2],
  [230400, 1],
  [115200, 0],
];
export function baudMaskFor(maxBaud: number): number {
  let mask = 0;
  for (const [baud, bit] of BAUD_MASK_BITS) if (baud <= maxBaud) mask |= 1 << bit;
  return mask | 1;
}
