/* Boot sequence (spec 3.4), vertical slice: reset guard, backlight, NVS, console, panel, touch,
 * ui task (LVGL + demo screen), first frame, backlight fade-in. */
#include <string.h>

#include "app.h"
#include "esp_heap_caps.h"
#include "esp_log.h"
#include "esp_psram.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "sdkconfig.h"
#include "soc/soc.h"
#include "soc/usb_serial_jtag_reg.h"
#include "sy_board.h"
#include "esp_random.h"
#include "sy_assets_esp.h"
#include "sy_display.h"

static const char *TAG = "sy_boot";

void ui_queue_create(void);

static void asset_ready(const uint8_t id[SY_ASSET_ID_LEN])
{
  ui_op_t op = {.kind = UI_OP_ASSET_READY};
  memcpy(op.id, id, sizeof op.id);
  ui_post(op);
}

void app_main(void)
{
  sy_board_reset_guard(); /* may not return: deep-sleep hop */

  /* GPIO19 (touch SDA) and GPIO20 (LCD G1) are the USB-Serial-JTAG pads: release them. */
  CLEAR_PERI_REG_MASK(USB_SERIAL_JTAG_CONF0_REG, USB_SERIAL_JTAG_USB_PAD_ENABLE);

  const sy_boot_info_t *bi = sy_board_boot_info();
  ESP_LOGI(TAG, "reset=%s orig=%s hop=%d boot#%lu crash=%lu safe=%d",
           sy_board_reason_str(bi->reason), sy_board_reason_str(bi->orig_reason), bi->hop,
           (unsigned long)bi->boot_count, (unsigned long)bi->crash_count, bi->safe);
  ESP_LOGI(TAG, "psram=%u int_free=%u psram_free=%u",
           (unsigned)(esp_psram_is_initialized() ? esp_psram_get_size() : 0),
           (unsigned)heap_caps_get_free_size(MALLOC_CAP_INTERNAL),
           (unsigned)heap_caps_get_free_size(MALLOC_CAP_SPIRAM));

  sy_board_backlight_init(); /* duty 0: dark until the first frame is presented */
  settings_init();
  ui_queue_create();
  console_start();
  const uint32_t boot_id = esp_random() ^ (uint32_t)esp_timer_get_time();
  if (link_start(boot_id) != ESP_OK) ESP_LOGE(TAG, "link start failed");
  ESP_LOGI(TAG, "link up on UART0 (ISR core 1), bootId=%08lx", (unsigned long)boot_id);

  esp_lcd_panel_handle_t panel = NULL;
  void *fb0 = NULL, *fb1 = NULL;
  if (sy_board_panel_init(&panel, &fb0, &fb1) != ESP_OK) {
    ESP_LOGE(TAG, "panel init failed; staying up for the console");
    return;
  }
  if (sy_board_touch_init() != ESP_OK) ESP_LOGE(TAG, "touch init failed (continuing)");
  dispatch_set_panel(panel);
  const sy_assets_cfg_t acfg = {.send = link_send, .ready = asset_ready, .session_gen = link_session_gen};
  if (!bi->safe && sy_assets_start(&acfg) != ESP_OK) ESP_LOGE(TAG, "assets start failed");

  const uint16_t rot = settings_get_rot();
  if (ui_start(panel, fb0, fb1, rot, bi->safe) != ESP_OK) {
    ESP_LOGE(TAG, "ui start failed");
    return;
  }
  if (!ui_wait_first_frame(5000)) ESP_LOGE(TAG, "first frame not presented within 5 s");

  sy_display_stats_t st;
  sy_display_stats(&st);
  ESP_LOGI("sy_disp", "mode=%c rot=%u first_frame_ms=%lu", st.mode, st.rotation,
           (unsigned long)st.first_frame_ms);

  sy_board_backlight_set(settings_get_bri(), 200);
  vTaskDelay(pdMS_TO_TICKS(400));
  ESP_LOGI("sy_bl", "level=%u duty=%lu/%lu", sy_board_backlight_level(),
           (unsigned long)sy_board_backlight_duty(), (unsigned long)SY_BL_DUTY_MAX);
  char line[200];
  console_stat_line(line, sizeof line);
  ESP_LOGI("sy_stat", "%s", line);
  ESP_LOGI(TAG, "boot complete, int_free=%u psram_free=%u",
           (unsigned)heap_caps_get_free_size(MALLOC_CAP_INTERNAL),
           (unsigned)heap_caps_get_free_size(MALLOC_CAP_SPIRAM));
}
