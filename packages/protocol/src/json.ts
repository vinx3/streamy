// JSON mapping used by fixtures and tooling: byte strings become `{ "$b": "<hex>" }`, everything
// else maps one to one. `undefined` members are dropped.
import type { Message } from './types.js';

export type JsonValue =
  null | boolean | number | string | readonly JsonValue[] | { readonly [k: string]: JsonValue };

const HEX = '0123456789abcdef';

export function bytesToHex(b: Uint8Array): string {
  let s = '';
  for (const x of b) s += HEX.charAt(x >> 4) + HEX.charAt(x & 15);
  return s;
}

export function hexToBytes(s: string): Uint8Array {
  const clean = s.replace(/[^0-9a-fA-F]/g, '');
  if (clean.length % 2 !== 0) throw new Error('odd hex length');
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i += 1) out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  return out;
}

export function toJson(v: unknown): JsonValue {
  if (v === null || typeof v === 'boolean' || typeof v === 'number' || typeof v === 'string') {
    return v;
  }
  if (v instanceof Uint8Array) return { $b: bytesToHex(v) };
  if (Array.isArray(v)) return v.map((x) => toJson(x));
  const out: Record<string, JsonValue> = {};
  for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
    if (x !== undefined) out[k] = toJson(x);
  }
  return out;
}

export function fromJson(v: JsonValue): unknown {
  if (v === null || typeof v === 'boolean' || typeof v === 'number' || typeof v === 'string') {
    return v;
  }
  if (Array.isArray(v)) return v.map((x) => fromJson(x as JsonValue));
  const o = v as { readonly [k: string]: JsonValue };
  const keys = Object.keys(o);
  if (keys.length === 1 && keys[0] === '$b' && typeof o['$b'] === 'string') {
    return hexToBytes(o['$b']);
  }
  const out: Record<string, unknown> = {};
  for (const k of keys) out[k] = fromJson(o[k] as JsonValue);
  return out;
}

export function messageToJson(m: Message): JsonValue {
  return toJson(m);
}

export function messageFromJson(v: JsonValue): Message {
  return fromJson(v) as Message;
}
