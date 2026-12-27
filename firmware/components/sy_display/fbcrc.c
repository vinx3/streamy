/* CRC-32 of a logical rectangle of the front framebuffer (un-rotated, RGB565 little-endian,
 * row-major). Lets the host assert pixels without looking at the glass. Racy while animating. */
#include "esp_rom_crc.h"
#include "sy_display.h"

#define W 480
#define H 480

uint32_t sy_display_fb_crc(int x, int y, int w, int h)
{
  if (x < 0) x = 0;
  if (y < 0) y = 0;
  if (x + w > W) w = W - x;
  if (y + h > H) h = H - y;
  if (w <= 0 || h <= 0) return 0;
  const uint16_t *fb = (const uint16_t *)sy_display_front_fb();
  const uint16_t rot = sy_display_rotation();
  uint32_t crc = 0;
  uint16_t row[W];
  for (int j = 0; j < h; j++) {
    if (rot == 180) {
      const uint16_t *src = fb + (size_t)(H - 1 - (y + j)) * W;
      for (int i = 0; i < w; i++) row[i] = src[W - 1 - (x + i)];
      crc = esp_rom_crc32_le(crc, (const uint8_t *)row, (uint32_t)w * 2);
    } else {
      crc = esp_rom_crc32_le(crc, (const uint8_t *)(fb + (size_t)(y + j) * W + x), (uint32_t)w * 2);
    }
  }
  return crc;
}
