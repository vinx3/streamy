/* M3 flash-write gate: 1000 NVS writes plus a raw 4 KB erase/program/verify loop in the `store`
 * partition while the panel animates. Passes when swap timeouts stay unchanged and the CRC of a
 * region the animation does not touch is unchanged. Destroys `store` contents (unused for now). */
#include <inttypes.h>
#include <string.h>

#include "app.h"
#include "esp_log.h"
#include "esp_partition.h"
#include "esp_timer.h"
#include "nvs.h"
#include "sy_display.h"

#define NVS_WRITES 1000
#define RAW_LOOPS 100
#define SECTOR 4096

/* Region below the sliding square on the top layer (y 10..50). */
#define CRC_X 0
#define CRC_Y 100
#define CRC_W 480
#define CRC_H 380

void flash_gate_run(void)
{
  console_printf("@flashgate start: pattern 3 + animation, %d nvs writes, %d raw sector loops\n",
                 NVS_WRITES, RAW_LOOPS);
  ui_post((ui_op_t){.kind = UI_OP_PATTERN, .arg = 3});
  ui_post((ui_op_t){.kind = UI_OP_ANIM, .arg = 1});
  vTaskDelay(pdMS_TO_TICKS(1500));

  sy_display_stats_t s0;
  sy_display_stats(&s0);
  const uint32_t crc0 = sy_display_fb_crc(CRC_X, CRC_Y, CRC_W, CRC_H);
  const uint32_t frames0 = s0.frames;

  const int64_t t0 = esp_timer_get_time();
  nvs_handle_t h;
  uint32_t nvs_err = 0;
  if (nvs_open("gate", NVS_READWRITE, &h) == ESP_OK) {
    for (uint32_t i = 0; i < NVS_WRITES; i++) {
      if (nvs_set_u32(h, "k", i * 2654435761u) != ESP_OK || nvs_commit(h) != ESP_OK) nvs_err++;
    }
    nvs_erase_all(h);
    nvs_commit(h);
    nvs_close(h);
  } else {
    nvs_err = NVS_WRITES;
  }
  const int64_t t1 = esp_timer_get_time();

  uint32_t raw_err = 0;
  const esp_partition_t *p =
    esp_partition_find_first(ESP_PARTITION_TYPE_DATA, ESP_PARTITION_SUBTYPE_ANY, "store");
  if (!p) {
    raw_err = RAW_LOOPS;
  } else {
    static uint8_t wbuf[SECTOR], rbuf[SECTOR];
    for (int i = 0; i < RAW_LOOPS; i++) {
      for (int k = 0; k < SECTOR; k++) wbuf[k] = (uint8_t)(k * 7 + i);
      const size_t off = (size_t)(i % 16) * SECTOR;
      if (esp_partition_erase_range(p, off, SECTOR) != ESP_OK ||
          esp_partition_write(p, off, wbuf, SECTOR) != ESP_OK ||
          esp_partition_read(p, off, rbuf, SECTOR) != ESP_OK || memcmp(wbuf, rbuf, SECTOR) != 0) {
        raw_err++;
      }
    }
    esp_partition_erase_range(p, 0, 16 * SECTOR);
  }
  const int64_t t2 = esp_timer_get_time();

  vTaskDelay(pdMS_TO_TICKS(300));
  sy_display_stats_t s1;
  sy_display_stats(&s1);
  const uint32_t crc1 = sy_display_fb_crc(CRC_X, CRC_Y, CRC_W, CRC_H);
  ui_post((ui_op_t){.kind = UI_OP_ANIM, .arg = 0});
  ui_post((ui_op_t){.kind = UI_OP_PATTERN, .arg = 0});

  const bool pass = nvs_err == 0 && raw_err == 0 && s1.swap_timeouts == s0.swap_timeouts &&
                    crc0 == crc1 && s1.frames > frames0 + 20;
  console_printf("@flashgate nvs_ms=%lu nvs_err=%lu raw_ms=%lu raw_err=%lu frames=%lu "
                 "swap_to=%lu->%lu crc=0x%08" PRIx32 "->0x%08" PRIx32 " %s\n",
                 (unsigned long)((t1 - t0) / 1000), (unsigned long)nvs_err,
                 (unsigned long)((t2 - t1) / 1000), (unsigned long)raw_err,
                 (unsigned long)(s1.frames - frames0), (unsigned long)s0.swap_timeouts,
                 (unsigned long)s1.swap_timeouts, crc0, crc1, pass ? "PASS" : "FAIL");
}
