/* CRC-32/ISO-HDLC (reflected 0xEDB88320, init and final XOR 0xFFFFFFFF), the same value as
 * esp_rom_crc32_le(0, buf, n) and zlib.crc32. Table-driven so it also builds for host_test. */
#include "sy_link.h"

static uint32_t s_table[256];
static bool s_ready;

static void make_table(void)
{
  for (uint32_t i = 0; i < 256; i++) {
    uint32_t c = i;
    for (int k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320u ^ (c >> 1)) : (c >> 1);
    s_table[i] = c;
  }
  s_ready = true;
}

uint32_t sy_crc32(uint32_t crc, const uint8_t *buf, size_t n)
{
  if (!s_ready) make_table();
  crc = ~crc;
  for (size_t i = 0; i < n; i++) crc = s_table[(crc ^ buf[i]) & 0xFF] ^ (crc >> 8);
  return ~crc;
}
