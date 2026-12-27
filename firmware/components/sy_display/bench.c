/* Boot benchmark: PSRAM memcpy rate, full-frame redraw time, pxBudget, interrupt share of core 0. */
#include <stdlib.h>
#include <string.h>

#include "esp_attr.h"
#include "esp_heap_caps.h"
#include "esp_log.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/semphr.h"
#include "freertos/task.h"
#include "sy_display.h"

static const char *TAG = "sy_bench";

#define FB_BYTES (480 * 480 * 2)

/* A third of a frame per buffer, copied 24 times: the same bytes as 8 full frames and still far
 * above the 64 KB PSRAM cache, but the boot-time dip in free PSRAM is 300 KB instead of 900 KB
 * (it used to be the lowest point of psramMin for the whole uptime). */
#define BENCH_BYTES (FB_BYTES / 3)
#define BENCH_COPIES 24

static uint32_t bench_memcpy(void)
{
  uint8_t *a = heap_caps_malloc(BENCH_BYTES, MALLOC_CAP_SPIRAM);
  uint8_t *b = heap_caps_malloc(BENCH_BYTES, MALLOC_CAP_SPIRAM);
  uint32_t kbs = 0;
  if (a && b) {
    memset(a, 0x5A, BENCH_BYTES);
    const int64_t t0 = esp_timer_get_time();
    for (int i = 0; i < BENCH_COPIES; i++) memcpy(b, a, BENCH_BYTES);
    const int64_t us = esp_timer_get_time() - t0;
    kbs = us > 0 ? (uint32_t)((int64_t)BENCH_COPIES * BENCH_BYTES / 1024 * 1000000 / us) : 0;
  }
  heap_caps_free(a);
  heap_caps_free(b);
  return kbs;
}

static int cmp_u32(const void *x, const void *y)
{
  const uint32_t a = *(const uint32_t *)x, b = *(const uint32_t *)y;
  return (a > b) - (a < b);
}

/* One refresh of the whole active screen, in us (render + swap wait). */
static uint32_t full_redraw_us(lv_display_t *d)
{
  lv_obj_invalidate(lv_screen_active());
  const int64_t t0 = esp_timer_get_time();
  lv_refr_now(d);
  return (uint32_t)(esp_timer_get_time() - t0);
}

/* ---- interrupt share of core 0 ---- */
#define SPIN_ITERS 1000000u
static portMUX_TYPE s_mux = portMUX_INITIALIZER_UNLOCKED;
static uint32_t s_isr_pct_x10;
static SemaphoreHandle_t s_done;

static uint32_t IRAM_ATTR spin(void)
{
  volatile uint32_t x = 1;
  for (uint32_t i = 0; i < SPIN_ITERS; i++) x = x * 1664525u + 1013904223u;
  return x;
}

static void isr_task(void *arg)
{
  (void)arg;
  /* baseline: interrupts masked, so only the loop itself is timed */
  portENTER_CRITICAL(&s_mux);
  const int64_t t0 = esp_timer_get_time();
  spin();
  const int64_t base = esp_timer_get_time() - t0;
  portEXIT_CRITICAL(&s_mux);
  /* loaded: same loop with interrupts on, so panel bounce / UART / timer ISRs steal cycles */
  int64_t sum = 0;
  const int n = 20;
  for (int i = 0; i < n; i++) {
    const int64_t a = esp_timer_get_time();
    spin();
    sum += esp_timer_get_time() - a;
  }
  const int64_t loaded = sum / n;
  s_isr_pct_x10 = loaded > base ? (uint32_t)((loaded - base) * 1000 / loaded) : 0;
  xSemaphoreGive(s_done);
  vTaskDelete(NULL);
}

static uint32_t bench_isr(void)
{
  s_done = xSemaphoreCreateBinary();
  if (!s_done) return 0;
  xTaskCreatePinnedToCore(isr_task, "sy_isr", 3072, NULL, configMAX_PRIORITIES - 2, NULL, 0);
  xSemaphoreTake(s_done, pdMS_TO_TICKS(5000));
  vSemaphoreDelete(s_done);
  return s_isr_pct_x10;
}

void sy_display_bench(sy_bench_t *out)
{
  memset(out, 0, sizeof *out);
  out->memcpy_kbs = bench_memcpy();

  lv_display_t *d = sy_display_get();
  uint32_t t[5];
  uint32_t render_us = 0;
  full_redraw_us(d); /* warm up */
  for (int i = 0; i < 5; i++) {
    t[i] = full_redraw_us(d);
    sy_display_stats_t st;
    sy_display_stats(&st);
    render_us += st.render_last_us;
  }
  qsort(t, 5, sizeof t[0], cmp_u32);
  out->full_frame_ms = (t[2] + 500) / 1000;

  /* three of nine tiles: a third of the full render time */
  uint32_t render3_ms = (render_us / 5 / 3 + 500) / 1000;
  if (render3_ms < 1) render3_ms = 1;
  uint32_t px = 72480u * 20u / render3_ms;
  if (px < 24160u) px = 24160u;
  if (px > 230400u) px = 230400u;
  out->px_budget = px;

  out->isr_pct_x10 = bench_isr();
  ESP_LOGI(TAG, "memcpy_kbs=%lu full_frame_ms=%lu px_budget=%lu isr_pct=%lu.%lu",
           (unsigned long)out->memcpy_kbs, (unsigned long)out->full_frame_ms,
           (unsigned long)out->px_budget, (unsigned long)(out->isr_pct_x10 / 10),
           (unsigned long)(out->isr_pct_x10 % 10));
}
