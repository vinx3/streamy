// Consistent Overhead Byte Stuffing (Cheshire and Baker). Overhead is floor(n / 254) + 1 bytes.

/**
 * Encode `src`. The encoder always emits the trailing `01` after a full 254-byte block, so
 * 254 x `01` encodes to `FF` + 254 x `01` + `01` (256 bytes).
 */
export function cobsEncode(src: Uint8Array): Uint8Array {
  const out = new Uint8Array(src.length + Math.floor(src.length / 254) + 1);
  let codeIdx = 0;
  let o = 1;
  let code = 1;
  for (let i = 0; i < src.length; i += 1) {
    const b = src[i] as number;
    if (b === 0) {
      out[codeIdx] = code;
      codeIdx = o;
      o += 1;
      code = 1;
    } else {
      out[o] = b;
      o += 1;
      code += 1;
      if (code === 0xff) {
        out[codeIdx] = code;
        codeIdx = o;
        o += 1;
        code = 1;
      }
    }
  }
  out[codeIdx] = code;
  return out.subarray(0, o);
}

/**
 * Decode `src`, which must not contain `00`. Accepts both forms of a full final block (with
 * and without the trailing `01`). Returns null on a zero byte or a block that overruns the input.
 */
export function cobsDecode(src: Uint8Array): Uint8Array | null {
  const out = new Uint8Array(src.length);
  let o = 0;
  let i = 0;
  while (i < src.length) {
    const code = src[i] as number;
    if (code === 0 || i + code > src.length) return null;
    for (let k = 1; k < code; k += 1) {
      const b = src[i + k] as number;
      if (b === 0) return null;
      out[o] = b;
      o += 1;
    }
    i += code;
    if (code !== 0xff && i < src.length) {
      out[o] = 0;
      o += 1;
    }
  }
  return out.slice(0, o);
}
