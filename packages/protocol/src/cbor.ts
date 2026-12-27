// Minimal CBOR (RFC 8949) subset used by layer 3: definite lengths only; unsigned and negative
// integers, byte strings, text strings, arrays, maps with unsigned-integer keys, false, true, null.
// No floats, tags or indefinite lengths.

export type CborMap = ReadonlyMap<number, CborValue>;
export type CborValue =
  null | boolean | number | string | Uint8Array | readonly CborValue[] | CborMap;

export class CodecError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CodecError';
  }
}

const TWO32 = 4294967296;
const MAX_DEPTH = 32;

class Writer {
  private buf = new Uint8Array(256);
  private len = 0;

  private ensure(n: number): void {
    if (this.len + n <= this.buf.length) return;
    let cap = this.buf.length * 2;
    while (cap < this.len + n) cap *= 2;
    const next = new Uint8Array(cap);
    next.set(this.buf.subarray(0, this.len));
    this.buf = next;
  }

  byte(b: number): void {
    this.ensure(1);
    this.buf[this.len] = b;
    this.len += 1;
  }

  bytes(b: Uint8Array): void {
    this.ensure(b.length);
    this.buf.set(b, this.len);
    this.len += b.length;
  }

  head(major: number, n: number): void {
    const m = major << 5;
    if (n < 24) this.byte(m | n);
    else if (n < 0x100) {
      this.byte(m | 24);
      this.byte(n);
    } else if (n < 0x10000) {
      this.byte(m | 25);
      this.byte(n >>> 8);
      this.byte(n & 0xff);
    } else if (n < TWO32) {
      this.byte(m | 26);
      this.byte(n >>> 24);
      this.byte((n >>> 16) & 0xff);
      this.byte((n >>> 8) & 0xff);
      this.byte(n & 0xff);
    } else {
      const hi = Math.floor(n / TWO32);
      const lo = n >>> 0;
      this.byte(m | 27);
      for (const w of [hi, lo]) {
        this.byte(w >>> 24);
        this.byte((w >>> 16) & 0xff);
        this.byte((w >>> 8) & 0xff);
        this.byte(w & 0xff);
      }
    }
  }

  result(): Uint8Array {
    return this.buf.slice(0, this.len);
  }
}

const utf8 = new TextEncoder();

function write(w: Writer, v: CborValue, depth: number): void {
  if (depth > MAX_DEPTH) throw new CodecError('nesting too deep');
  if (v === null) w.byte(0xf6);
  else if (v === true) w.byte(0xf5);
  else if (v === false) w.byte(0xf4);
  else if (typeof v === 'number') {
    if (!Number.isSafeInteger(v)) throw new CodecError(`not an integer: ${v}`);
    if (v >= 0) w.head(0, v);
    else w.head(1, -1 - v);
  } else if (typeof v === 'string') {
    const b = utf8.encode(v);
    w.head(3, b.length);
    w.bytes(b);
  } else if (v instanceof Uint8Array) {
    w.head(2, v.length);
    w.bytes(v);
  } else if (v instanceof Map) {
    w.head(5, v.size);
    for (const [k, val] of v) {
      if (!Number.isInteger(k) || k < 0) throw new CodecError(`bad map key ${k}`);
      w.head(0, k);
      write(w, val, depth + 1);
    }
  } else if (Array.isArray(v)) {
    w.head(4, v.length);
    for (const item of v) write(w, item as CborValue, depth + 1);
  } else {
    throw new CodecError('unsupported value');
  }
}

export function encodeCbor(v: CborValue): Uint8Array {
  const w = new Writer();
  write(w, v, 0);
  return w.result();
}

const utf8d = new TextDecoder('utf-8', { fatal: true });

class Reader {
  pos = 0;
  constructor(readonly b: Uint8Array) {}

  need(n: number): void {
    if (this.pos + n > this.b.length) throw new CodecError('truncated');
  }

  u8(): number {
    this.need(1);
    const v = this.b[this.pos] as number;
    this.pos += 1;
    return v;
  }

  uint(ai: number): number {
    if (ai < 24) return ai;
    if (ai === 24) return this.u8();
    if (ai === 25) return this.u8() * 256 + this.u8();
    if (ai === 26) return ((this.u8() * 256 + this.u8()) * 256 + this.u8()) * 256 + this.u8();
    if (ai === 27) {
      const hi = ((this.u8() * 256 + this.u8()) * 256 + this.u8()) * 256 + this.u8();
      const lo = ((this.u8() * 256 + this.u8()) * 256 + this.u8()) * 256 + this.u8();
      const n = hi * TWO32 + lo;
      if (!Number.isSafeInteger(n)) throw new CodecError('integer exceeds 2^53');
      return n;
    }
    throw new CodecError('indefinite length or reserved additional info');
  }
}

function read(r: Reader, depth: number): CborValue {
  if (depth > MAX_DEPTH) throw new CodecError('nesting too deep');
  const ib = r.u8();
  const major = ib >> 5;
  const ai = ib & 0x1f;
  switch (major) {
    case 0:
      return r.uint(ai);
    case 1:
      return -1 - r.uint(ai);
    case 2: {
      const n = r.uint(ai);
      r.need(n);
      const out = r.b.slice(r.pos, r.pos + n);
      r.pos += n;
      return out;
    }
    case 3: {
      const n = r.uint(ai);
      r.need(n);
      let s: string;
      try {
        s = utf8d.decode(r.b.subarray(r.pos, r.pos + n));
      } catch {
        throw new CodecError('invalid UTF-8');
      }
      r.pos += n;
      return s;
    }
    case 4: {
      const n = r.uint(ai);
      r.need(n); // every element takes at least one byte
      const out: CborValue[] = [];
      for (let i = 0; i < n; i += 1) out.push(read(r, depth + 1));
      return out;
    }
    case 5: {
      const n = r.uint(ai);
      r.need(n * 2);
      const m = new Map<number, CborValue>();
      for (let i = 0; i < n; i += 1) {
        const kb = r.u8();
        if (kb >> 5 !== 0) throw new CodecError('map key is not an unsigned integer');
        const k = r.uint(kb & 0x1f);
        m.set(k, read(r, depth + 1));
      }
      return m;
    }
    case 6:
      throw new CodecError('tags are not allowed');
    default:
      if (ai === 20) return false;
      if (ai === 21) return true;
      if (ai === 22) return null;
      throw new CodecError('floats and other simple values are not allowed');
  }
}

/** Decode exactly one item; trailing bytes are an error. */
export function decodeCbor(bytes: Uint8Array): CborValue {
  const r = new Reader(bytes);
  const v = read(r, 0);
  if (r.pos !== bytes.length) throw new CodecError('trailing bytes after the item');
  return v;
}
