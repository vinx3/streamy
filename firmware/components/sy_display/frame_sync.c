/* Swap signal: on_frame_buf_complete (never on_vsync, see spec 0.1). */
#include "esp_lcd_panel_rgb.h"
#include "freertos/FreeRTOS.h"
#include "freertos/semphr.h"
#include "frame_sync.h"

static SemaphoreHandle_t s_sem;

static bool IRAM_ATTR on_frame_done(esp_lcd_panel_handle_t panel,
                                    const esp_lcd_rgb_panel_event_data_t *edata, void *user)
{
  (void)panel;
  (void)edata;
  (void)user;
  BaseType_t woken = pdFALSE;
  xSemaphoreGiveFromISR(s_sem, &woken);
  return woken == pdTRUE;
}

esp_err_t sy_frame_sync_init(esp_lcd_panel_handle_t panel)
{
  s_sem = xSemaphoreCreateBinary();
  if (!s_sem) return ESP_ERR_NO_MEM;
  const esp_lcd_rgb_panel_event_callbacks_t cbs = {.on_frame_buf_complete = on_frame_done};
  return esp_lcd_rgb_panel_register_event_callbacks(panel, &cbs, NULL);
}

void sy_frame_sync_drain(void) { xSemaphoreTake(s_sem, 0); }

bool sy_frame_sync_wait(uint32_t timeout_ms)
{
  return xSemaphoreTake(s_sem, pdMS_TO_TICKS(timeout_ms)) == pdTRUE;
}
