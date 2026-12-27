// Asset requests and the ids the compiler uses before anything is rendered.
import { fnv1a32 } from '@streamy/protocol';
import type { InkRequest, PlateRequest } from '../../render/src/model.js';

export type AssetRequest = PlateRequest | InkRequest;

/** A request and the 8-byte id the page refers to it by (placeholder until `resolve` knows it). */
export interface AssetRef {
  readonly id: Uint8Array;
  readonly req: AssetRequest;
}

const enc = new TextEncoder();

/** Stable text identity of a request: JSON with functions and binary art summarised. */
export function requestKey(req: AssetRequest): string {
  return JSON.stringify(req, (k, v: unknown) => {
    if (k === 'draw') return '<fn>';
    if (v instanceof Uint8Array) return `bytes:${v.length}:${fnv1a32(v).toString(16)}`;
    return v;
  });
}

/**
 * Deterministic stand-in id derived from the request (two FNV-1a passes). The first byte is
 * forced to 0xFF so a placeholder is recognisable; a real SHA-256 prefix never needs to differ.
 */
export function placeholderId(req: AssetRequest): Uint8Array {
  const key = enc.encode(`req:${requestKey(req)}`);
  const a = fnv1a32(key);
  const b = fnv1a32(enc.encode(`#${requestKey(req)}#`));
  const out = new Uint8Array(8);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, a, false);
  dv.setUint32(4, b, false);
  out[0] = 0xff;
  return out;
}

export const hexOf = (id: Uint8Array): string =>
  Array.from(id, (b) => b.toString(16).padStart(2, '0')).join('');
