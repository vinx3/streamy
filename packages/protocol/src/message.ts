// Layer 3: messages (architecture.md 1.6). CBOR arrays [t, id, body] with integer body keys.
import { CodecError, decodeCbor, encodeCbor } from './cbor.js';
import type { CborMap, CborValue } from './cbor.js';
import { KEY_IDS, KEY_NAMES } from './gen/keys.js';
import type { KeyName } from './gen/keys.js';
import { MSG_CODES, RESERVED_MESSAGES } from './gen/messages.js';
import type { MessageName } from './gen/messages.js';
import { RAW_KEY_MAPS } from './schema.js';
import type { BodyValue, KnownMessageName, Message, UnknownMessage } from './types.js';

export { CodecError } from './cbor.js';

const NAME_BY_CODE: ReadonlyMap<number, KnownMessageName> = (() => {
  const m = new Map<number, KnownMessageName>();
  for (const [name, code] of Object.entries(MSG_CODES) as [MessageName, number][]) {
    if (!RESERVED_MESSAGES.includes(name)) m.set(code, name as KnownMessageName);
  }
  return m;
})();

const RAW_KEYS: ReadonlySet<number> = new Set<number>(
  RAW_KEY_MAPS.map((n) => KEY_IDS[n as KeyName]),
);

function keyId(name: string): number {
  const id = (KEY_IDS as Readonly<Record<string, number | undefined>>)[name];
  if (id === undefined) throw new CodecError(`unknown body key "${name}"`);
  return id;
}

function toCbor(v: BodyValue | undefined, rawMap: boolean): CborValue {
  if (v === undefined || v === null) return null;
  if (typeof v === 'boolean' || typeof v === 'number' || typeof v === 'string') return v;
  if (v instanceof Uint8Array) return v;
  if (Array.isArray(v)) return v.map((x) => toCbor(x as BodyValue | undefined, false));
  const m = new Map<number, CborValue>();
  for (const [name, val] of Object.entries(v as Record<string, BodyValue | undefined>)) {
    if (val === undefined) continue; // optional keys that are absent are not encoded
    const id = rawMap ? Number(name) : keyId(name);
    if (!Number.isInteger(id)) throw new CodecError(`bad map key "${name}"`);
    m.set(id, toCbor(val, !rawMap && RAW_KEYS.has(id)));
  }
  return m;
}

function fromCbor(v: CborValue, rawMap: boolean): BodyValue {
  if (v === null || typeof v === 'boolean' || typeof v === 'number' || typeof v === 'string') {
    return v;
  }
  if (v instanceof Uint8Array) return v;
  if (Array.isArray(v)) return (v as readonly CborValue[]).map((x) => fromCbor(x, false));
  const out: Record<string, BodyValue> = {};
  for (const [id, val] of v as CborMap) {
    if (rawMap) {
      out[String(id)] = fromCbor(val, false);
      continue;
    }
    const name = KEY_NAMES[id];
    if (name === undefined) continue; // unknown keys are skipped (rule 2)
    out[name] = fromCbor(val, RAW_KEYS.has(id));
  }
  return out;
}

/** Encode a message to CBOR. Body keys are written in the object's own order. */
export function encodeMessage(msg: Message): Uint8Array {
  if (msg.t === 'unknown') return msg.raw;
  const code = MSG_CODES[msg.t];
  if (!Number.isInteger(msg.id) || msg.id < 0 || msg.id > 0xffff) {
    throw new CodecError(`message id out of range: ${msg.id}`);
  }
  const body = toCbor(msg.body as BodyValue, false);
  return encodeCbor([code, msg.id, body]);
}

/**
 * Decode one message. Unknown types become `{ t: 'unknown' }`, unknown body keys are skipped.
 * Throws `CodecError` only when the bytes are not a well-formed `[t, id, body]` item.
 */
export function decodeMessage(bytes: Uint8Array): Message {
  const top = decodeCbor(bytes);
  if (!Array.isArray(top) || top.length !== 3) throw new CodecError('message is not a 3-array');
  const [t, id, body] = top as [CborValue, CborValue, CborValue];
  if (typeof t !== 'number' || t < 0) throw new CodecError('message type is not an unsigned int');
  if (typeof id !== 'number' || id < 0 || id > 0xffff) throw new CodecError('bad message id');
  const name = NAME_BY_CODE.get(t);
  if (name === undefined) {
    const u: UnknownMessage = { t: 'unknown', type: t, id, raw: bytes.slice() };
    return u;
  }
  if (!(body instanceof Map)) throw new CodecError('message body is not a map');
  return { t: name, id, body: fromCbor(body, false) } as Message;
}

/** Request id helper: replies echo the id; 0 means "no reply wanted". */
export function isRequest(msg: Message): boolean {
  return msg.id !== 0;
}
