/* COBS (Cheshire-Baker), spec 1.1: the encoder always emits the trailing 01 after a full 254-byte
 * block; the decoder accepts both forms. */
#include "sy_link.h"

size_t sy_cobs_encode(const uint8_t *in, size_t n, uint8_t *out)
{
  size_t code_at = 0, o = 1;
  uint8_t code = 1;
  for (size_t i = 0; i < n; i++) {
    if (in[i] == 0) {
      out[code_at] = code;
      code_at = o++;
      code = 1;
    } else {
      out[o++] = in[i];
      if (++code == 0xFF) {
        out[code_at] = code;
        code_at = o++;
        code = 1;
      }
    }
  }
  out[code_at] = code;
  return o;
}

int sy_cobs_decode(const uint8_t *in, size_t n, uint8_t *out)
{
  size_t i = 0, o = 0;
  while (i < n) {
    const uint8_t code = in[i++];
    if (code == 0) return -1;
    for (uint8_t k = 1; k < code; k++) {
      if (i >= n) return -1;
      const uint8_t b = in[i++];
      if (b == 0) return -1;
      out[o++] = b;
    }
    if (code != 0xFF && i < n) out[o++] = 0;
  }
  return (int)o;
}
