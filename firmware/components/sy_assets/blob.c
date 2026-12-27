/* Asset blob header, spec 2.4: "SYA1" fmt enc w h flags rawLen payload (little-endian). */
#include <string.h>

#include "sy_assets.h"
#include "sy_proto_gen.h"

uint32_t sy_blob_bpp_x(uint8_t fmt)
{
  switch (fmt) {
    case SY_FMT_A8: return 1;
    case SY_FMT_RGB565: return 2;
    case SY_FMT_RGB565_A8: return 3;
    default: return 0;
  }
}

int sy_blob_parse(const uint8_t *b, size_t n, sy_blob_t *o)
{
  if (n > SY_ASSET_MAX_STORED) return SY_ERR_TOO_BIG;
  if (n < SY_ASSET_HDR || memcmp(b, "SYA1", 4) != 0) return SY_ERR_FORMAT;
  o->fmt = b[4];
  o->enc = b[5];
  o->w = (uint16_t)(b[6] | (b[7] << 8));
  o->h = (uint16_t)(b[8] | (b[9] << 8));
  o->flags = (uint16_t)(b[10] | (b[11] << 8));
  o->raw_len = (uint32_t)b[12] | ((uint32_t)b[13] << 8) | ((uint32_t)b[14] << 16) |
               ((uint32_t)b[15] << 24);
  o->payload = b + SY_ASSET_HDR;
  o->payload_len = n - SY_ASSET_HDR;
  const uint32_t bpp = sy_blob_bpp_x(o->fmt);
  if (bpp == 0 || o->enc > SY_ENC_DEFLATE || o->w == 0 || o->h == 0) return SY_ERR_FORMAT;
  if ((uint64_t)o->w * o->h * bpp != o->raw_len) return SY_ERR_FORMAT;
  if (o->raw_len > SY_ASSET_MAX_DECODED) return SY_ERR_TOO_BIG;
  if (o->enc == SY_ENC_RAW && o->payload_len != o->raw_len) return SY_ERR_FORMAT;
  return 0;
}
