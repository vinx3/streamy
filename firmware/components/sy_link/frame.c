/* L1 frames (spec 1.1): 00 COBS(hdr[6] | payload | crc32 LE) 00, and the receiver rules. */
#include <string.h>

#include "sy_link.h"

#define HDR 6
#define CRC 4

size_t sy_frame_wire_bytes(size_t payload)
{
  const size_t n = HDR + payload + CRC;
  return n + n / 254 + 1 + 2;
}

uint32_t sy_link_mtu_for_baud(uint32_t baud)
{
  if (baud >= 460800) return 1024;
  if (baud >= 230400) return 512;
  return 256;
}

size_t sy_frame_encode(const sy_frame_t *f, uint8_t *out, size_t cap)
{
  uint8_t body[HDR + SY_LINK_MAX_PAYLOAD + CRC];
  if (f->len > SY_LINK_MAX_PAYLOAD) return 0;
  const size_t n = HDR + f->len + CRC;
  if (cap < n + n / 254 + 1 + 2) return 0;
  body[0] = (uint8_t)((1u << 4) | (f->type & 0x0F));
  body[1] = f->fl;
  body[2] = f->seq;
  body[3] = f->ack;
  body[4] = (uint8_t)(f->len & 0xFF);
  body[5] = (uint8_t)(f->len >> 8);
  if (f->len) memcpy(body + HDR, f->payload, f->len);
  const uint32_t crc = sy_crc32(0, body, HDR + f->len);
  body[HDR + f->len + 0] = (uint8_t)crc;
  body[HDR + f->len + 1] = (uint8_t)(crc >> 8);
  body[HDR + f->len + 2] = (uint8_t)(crc >> 16);
  body[HDR + f->len + 3] = (uint8_t)(crc >> 24);
  out[0] = 0;
  const size_t enc = sy_cobs_encode(body, n, out + 1);
  out[1 + enc] = 0;
  return enc + 2;
}

static bool printable(uint8_t b) { return (b >= 0x20 && b <= 0x7E) || b == '\r' || b == '\n' || b == '\t'; }

sy_seg_kind_t sy_frame_classify(const uint8_t *seg, size_t n, uint8_t *scratch, sy_frame_t *f,
                                bool *crc_fail)
{
  *crc_fail = false;
  const int d = sy_cobs_decode(seg, n, scratch);
  if (d >= HDR + CRC) {
    const uint8_t *b = scratch;
    const uint16_t len = (uint16_t)(b[4] | (b[5] << 8));
    if ((b[0] >> 4) == 1 && len == (size_t)d - HDR - CRC && len <= SY_LINK_MAX_PAYLOAD) {
      const uint32_t want = (uint32_t)b[d - 4] | ((uint32_t)b[d - 3] << 8) |
                            ((uint32_t)b[d - 2] << 16) | ((uint32_t)b[d - 1] << 24);
      if (sy_crc32(0, b, (size_t)d - CRC) == want) {
        f->type = b[0] & 0x0F;
        f->fl = b[1];
        f->seq = b[2];
        f->ack = b[3];
        f->len = len;
        f->payload = b + HDR;
        return SY_SEG_FRAME;
      }
      *crc_fail = true;
    }
  }
  size_t pr = 0;
  for (size_t i = 0; i < n; i++) pr += printable(seg[i]);
  if (pr * 5 >= n * 4) {
    *crc_fail = false;
    return SY_SEG_TEXT;
  }
  return SY_SEG_NOISE;
}
