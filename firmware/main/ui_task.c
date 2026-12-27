/* The `ui` task (spec 3.3): sole owner of LVGL. Loop: touch poll (10 ms) -> gestures and press
 * state -> drain ui_q (at most 8 ops or 4 ms) -> sy_scene_tick -> effects -> lv_timer_handler. */
#include <string.h>

#include "app.h"
#include "esp_heap_caps.h"
#include "esp_log.h"
#include "esp_task_wdt.h"
#include "esp_timer.h"
#include "freertos/event_groups.h"
#include "freertos/task.h"
#include "sy_assets_esp.h"
#include "sy_board.h"
#include "sy_display.h"
#include "sy_link_port.h"
#include "sy_ui.h"

static const char *TAG = "sy_ui";

#define UI_STACK 12288
#define TOUCH_POLL_MS 10
#define NOT_READY_LIFT 5
#define READY_BIT BIT0
#define LAT_N 32

const uint32_t UI_STACK_BYTES = UI_STACK;
touch_counters_t g_touch;
QueueHandle_t g_touch_evq;
volatile uint32_t g_touch_capture_until;

typedef struct {
  esp_lcd_panel_handle_t panel;
  void *fb0, *fb1;
  uint16_t rot;
  bool safe;
} ui_args_t;

static ui_args_t s_args;
static TaskHandle_t s_task;
static QueueHandle_t s_opq;
static EventGroupHandle_t s_ev;
static portMUX_TYPE s_mux = portMUX_INITIALIZER_UNLOCKED;
static volatile uint32_t s_qbytes;
static sy_scene_t *s_scene;
static sy_bench_t s_bench;
static bool s_retag_dirty;
static uint32_t s_retag_gen;

/* touch state (ui task only) */
static bool s_down;
static int16_t s_x, s_y;
static uint8_t s_not_ready;

/* press latency: touch sample -> first presented frame after it */
static uint32_t s_lat[LAT_N];
static uint32_t s_lat_n;
static uint32_t s_lat_t0, s_lat_frames;
static bool s_lat_pending;

UBaseType_t ui_stack_free(void) { return s_task ? uxTaskGetStackHighWaterMark(s_task) : 0; }
const sy_bench_t *ui_bench(void) { return &s_bench; }
uint32_t ui_q_bytes(void) { return s_qbytes; }
UBaseType_t ui_q_free(void) { return s_opq ? uxQueueSpacesAvailable(s_opq) : 0; }

bool ui_post(ui_op_t op) { return s_opq && xQueueSend(s_opq, &op, 0) == pdTRUE; }

bool ui_post_message(const uint8_t *msg, size_t n, uint32_t gen)
{
  if (!s_opq || s_qbytes + n > UI_INBOX_BYTES) return false;
  uint8_t *b = heap_caps_malloc(n, MALLOC_CAP_SPIRAM);
  if (!b) return false;
  memcpy(b, msg, n);
  const ui_op_t op = {.kind = UI_OP_MSG, .gen = gen, .len = (uint32_t)n, .body = b};
  if (xQueueSend(s_opq, &op, 0) != pdTRUE) {
    heap_caps_free(b);
    return false;
  }
  portENTER_CRITICAL(&s_mux);
  s_qbytes += (uint32_t)n;
  portEXIT_CRITICAL(&s_mux);
  return true;
}

void ui_press_latency(uint32_t *p50, uint32_t *max)
{
  uint32_t v[LAT_N];
  const uint32_t n = s_lat_n < LAT_N ? s_lat_n : LAT_N;
  memcpy(v, s_lat, sizeof v);
  for (uint32_t i = 1; i < n; i++) {
    const uint32_t x = v[i];
    uint32_t j = i;
    while (j > 0 && v[j - 1] > x) {
      v[j] = v[j - 1];
      j--;
    }
    v[j] = x;
  }
  *p50 = n ? v[n / 2] : 0;
  *max = n ? v[n - 1] : 0;
}

bool ui_wait_first_frame(uint32_t timeout_ms)
{
  return (xEventGroupWaitBits(s_ev, READY_BIT, pdFALSE, pdTRUE, pdMS_TO_TICKS(timeout_ms)) &
          READY_BIT) != 0;
}

static void capture(touch_ev_kind_t kind, int16_t x, int16_t y, uint32_t now_ms)
{
  if (!g_touch_evq || now_ms >= g_touch_capture_until) return;
  const touch_ev_t ev = {.kind = kind, .x = x, .y = y, .t_ms = now_ms};
  xQueueSend(g_touch_evq, &ev, 0);
}

static void touch_sample(sy_touch_kind_t kind, int16_t x, int16_t y, uint32_t now)
{
  if (!s_scene) return;
  const sy_touch_sample_t t = {kind, x, y};
  sy_scene_touch(s_scene, &t, now);
  /* Only a touch-down that presses a key has a visual to wait for (2.3). A touch that wakes the
   * screen (swallowed) or lands outside every key draws nothing, and timing it measured the wait
   * for the next unrelated frame (up to a second on an idle page). */
  if (kind == SY_TOUCH_SAMPLE_DOWN && s_scene->pressed >= 0) {
    sy_display_stats_t st;
    sy_display_stats(&st);
    s_lat_t0 = now;
    s_lat_frames = st.frames;
    s_lat_pending = true;
  }
}

static void poll_touch(uint32_t now)
{
  int16_t x = 0, y = 0;
  const sy_touch_status_t st = sy_board_touch_read(&x, &y);
  if (st == SY_TOUCH_DOWN) {
    sy_display_map_touch(&x, &y);
    g_touch.samples++;
    s_not_ready = 0;
    if (!s_down) {
      g_touch.downs++;
      capture(TOUCH_EV_DOWN, x, y, now);
      s_down = true;
      s_x = x;
      s_y = y;
      touch_sample(SY_TOUCH_SAMPLE_DOWN, x, y, now);
    } else if (x != s_x || y != s_y) {
      capture(TOUCH_EV_MOVE, x, y, now);
      s_x = x;
      s_y = y;
      touch_sample(SY_TOUCH_SAMPLE_MOVE, x, y, now);
    }
  } else if (st == SY_TOUCH_UP || (st == SY_TOUCH_NOT_READY && ++s_not_ready >= NOT_READY_LIFT)) {
    /* bit 7 with count 0 is a definitive release; 5 not-ready polls (50 ms) also lift */
    if (st == SY_TOUCH_NOT_READY) g_touch.not_ready++;
    if (s_down) {
      g_touch.ups++;
      capture(TOUCH_EV_UP, s_x, s_y, now);
      s_down = false;
      touch_sample(SY_TOUCH_SAMPLE_UP, s_x, s_y, now);
    }
    s_not_ready = 0;
  } else if (st == SY_TOUCH_ERROR) {
    g_touch.errors++;
  }
}

/* ---- animation used by the flash gate and soaks: a square sliding on the top layer ---- */
static lv_obj_t *s_anim_obj;

static void anim_x(void *obj, int32_t v) { lv_obj_set_x((lv_obj_t *)obj, v); }

static void anim_set(bool on)
{
  if (on && !s_anim_obj) {
    s_anim_obj = lv_obj_create(lv_layer_top());
    lv_obj_set_size(s_anim_obj, 40, 40);
    lv_obj_set_pos(s_anim_obj, 0, 10);
    lv_obj_set_style_radius(s_anim_obj, 8, 0);
    lv_obj_set_style_border_width(s_anim_obj, 0, 0);
    lv_obj_set_style_bg_color(s_anim_obj, lv_color_hex(0xFC5855), 0);
    lv_obj_set_style_bg_opa(s_anim_obj, LV_OPA_COVER, 0);
    lv_obj_remove_flag(s_anim_obj, LV_OBJ_FLAG_SCROLLABLE);
    lv_obj_remove_flag(s_anim_obj, LV_OBJ_FLAG_CLICKABLE);
    lv_anim_t a;
    lv_anim_init(&a);
    lv_anim_set_var(&a, s_anim_obj);
    lv_anim_set_exec_cb(&a, anim_x);
    lv_anim_set_values(&a, 0, 440);
    lv_anim_set_duration(&a, 1200);
    lv_anim_set_reverse_duration(&a, 1200);
    lv_anim_set_repeat_count(&a, LV_ANIM_REPEAT_INFINITE);
    lv_anim_start(&a);
  } else if (!on && s_anim_obj) {
    lv_anim_delete(s_anim_obj, anim_x);
    lv_obj_delete(s_anim_obj);
    s_anim_obj = NULL;
  }
}

static void run_op(const ui_op_t *op, uint32_t now)
{
  switch (op->kind) {
    case UI_OP_PATTERN:
      sy_display_pattern((int)op->arg);
      console_printf("@pattern %ld ok\n", (long)op->arg);
      break;
    case UI_OP_ANIM:
      anim_set(op->arg != 0);
      console_printf("@anim %ld\n", (long)op->arg);
      break;
    case UI_OP_BENCH: {
      sy_bench_t b;
      sy_display_bench(&b);
      console_printf("@bench memcpy_kbs=%lu full_frame_ms=%lu px_budget=%lu isr_pct=%lu.%lu\n",
                     (unsigned long)b.memcpy_kbs, (unsigned long)b.full_frame_ms,
                     (unsigned long)b.px_budget, (unsigned long)(b.isr_pct_x10 / 10),
                     (unsigned long)(b.isr_pct_x10 % 10));
      break;
    }
    case UI_OP_MSG:
      portENTER_CRITICAL(&s_mux);
      s_qbytes -= op->len;
      portEXIT_CRITICAL(&s_mux);
      if (s_scene && op->gen == link_session_gen()) dispatch_message(s_scene, op->body, op->len, now);
      heap_caps_free(op->body);
      break;
    case UI_OP_SESSION:
      if (s_scene) sy_scene_session_start(s_scene);
      break;
    case UI_OP_ASSET_READY:
      if (s_scene) sy_scene_asset_ready(s_scene, op->id);
      s_retag_dirty = true; /* a fresh entry: rank it by the pages that use it */
      break;
  }
}

/* ---- eviction ranks for the asset cache (spec 2.4) ----
 * Every asset a resident page model references is ranked by that page's show recency; the page
 * on screen is never evicted; everything else (dead inks, dropped pages) goes first. */
static void retag_page(const sy_page_t *pg, uint32_t rank)
{
  for (int k = 0; k < pg->nkeys; k++) {
    const sy_key_t *K = &pg->keys[k];
    for (int j = 0; j < 4; j++)
      if (K->pl_mask & (1u << j)) sy_assets_retag(K->pl[j], rank);
    if (K->has_ring) sy_assets_retag(K->ring, rank);
    for (int l = 0; l < K->nl; l++)
      if (K->L[l].y == SY_LAYER_IMG && K->L[l].has_a) sy_assets_retag(K->L[l].a, rank);
  }
}

static void retag(void)
{
  const sy_page_t *shown = sy_scene_shown(s_scene);
  sy_assets_retag_begin();
  for (int i = 0; i < SY_SC_MAX_PAGES; i++) {
    const sy_page_t *pg = s_scene->pages[i];
    if (!pg) continue;
    uint32_t r = 1 + pg->shown_seq;
    if (r >= SY_RANK_FRESH) r = SY_RANK_FRESH - 1;
    retag_page(pg, pg == shown ? SY_RANK_SHOWN : r);
  }
  sy_assets_retag_end();
}

/* ---- sy_ui / sy_scene callbacks ---- */
static bool cb_asset_has(void *ctx, const uint8_t id[8])
{
  (void)ctx;
  return sy_assets_has(id);
}
static void *cb_alloc(void *ctx, size_t n)
{
  (void)ctx;
  return heap_caps_malloc(n, MALLOC_CAP_SPIRAM);
}
static void cb_free(void *ctx, void *p)
{
  (void)ctx;
  heap_caps_free(p);
}
static bool cb_send(const uint8_t *m, size_t n) { return link_send(m, n); }
static void cb_backlight(uint8_t level, uint16_t fade) { sy_board_backlight_set(level, fade); }
static bool cb_get_pin(const uint8_t id[8], sy_ui_img_t *out)
{
  sy_asset_info_t i;
  if (!sy_assets_get_pin(id, &i)) return false;
  out->fmt = i.fmt;
  out->w = i.w;
  out->h = i.h;
  out->px = i.px;
  return true;
}
static void cb_settings(const sy_settings_t *s) { settings_store(s); }

static void ui_task(void *arg)
{
  (void)arg;
  esp_task_wdt_add(NULL);
  esp_err_t e = sy_display_start(s_args.panel, s_args.fb0, s_args.fb1, s_args.rot);
  if (e != ESP_OK) {
    ESP_LOGE(TAG, "display start failed: %s", esp_err_to_name(e));
    vTaskDelete(NULL);
    return;
  }
  const uint32_t t0 = (uint32_t)(esp_timer_get_time() / 1000);
  if (s_args.safe) {
    demo_safe_screen(sy_board_boot_info()->crash_count);
  } else {
    s_scene = heap_caps_calloc(1, sizeof *s_scene, MALLOC_CAP_SPIRAM);
    sy_settings_t set;
    settings_load(&set);
    const sy_scene_cfg_t sc = {.asset_has = cb_asset_has, .alloc = cb_alloc, .free = cb_free};
    sy_scene_init(s_scene, &sc, &set, t0);
    dispatch_init(s_scene);
  }

  /* first frame on the boot screen, then the boot benchmark (backlight still off) */
  for (int i = 0; i < 20; i++) {
    lv_timer_handler();
    sy_display_stats_t st;
    sy_display_stats(&st);
    if (st.frames > 0) break;
    vTaskDelay(pdMS_TO_TICKS(10));
    esp_task_wdt_reset();
  }
  sy_display_bench(&s_bench);
  sy_display_stats_reset_max();
  if (s_scene) {
    const sy_ui_cfg_t uc = {
      .send = cb_send,
      .backlight = cb_backlight,
      .asset_get_pin = cb_get_pin,
      .asset_unpin = sy_assets_unpin,
      .settings_changed = cb_settings,
      .px_budget = s_bench.px_budget,
      .waiting_text = "Waiting for host on USB",
    };
    sy_ui_init(sy_display_get(), s_scene, &uc);
    sy_ui_run_effects((uint32_t)(esp_timer_get_time() / 1000));
    for (int i = 0; i < 5; i++) {
      lv_timer_handler();
      vTaskDelay(pdMS_TO_TICKS(10));
    }
  }
  ESP_LOGI("sy_bench", "memcpy_kbs=%lu full_frame_ms=%lu px_budget=%lu isr_pct=%lu.%lu",
           (unsigned long)s_bench.memcpy_kbs, (unsigned long)s_bench.full_frame_ms,
           (unsigned long)s_bench.px_budget, (unsigned long)(s_bench.isr_pct_x10 / 10),
           (unsigned long)(s_bench.isr_pct_x10 % 10));
  xEventGroupSetBits(s_ev, READY_BIT);

  uint32_t last_poll = 0;
  for (;;) {
    esp_task_wdt_reset();
    const uint32_t now = (uint32_t)(esp_timer_get_time() / 1000);
    if (now - last_poll >= TOUCH_POLL_MS) {
      last_poll = now;
      poll_touch(now);
    }
    if (s_scene) {
      /* press state first, then host ops (at most 8 or 4 ms) */
      sy_ui_run_effects(now);
    }
    ui_op_t op;
    int n = 0;
    const int64_t q0 = esp_timer_get_time();
    while (n++ < 8 && esp_timer_get_time() - q0 < 4000 && xQueueReceive(s_opq, &op, 0) == pdTRUE) {
      run_op(&op, (uint32_t)(esp_timer_get_time() / 1000));
    }
    if (s_scene) {
      const uint32_t t = (uint32_t)(esp_timer_get_time() / 1000);
      sy_scene_link(s_scene, sy_link_port_up(), sy_link_port_last_rx_ms());
      sy_scene_tick(s_scene, t);
      sy_ui_run_effects(t);
      if (s_retag_dirty || s_scene->refs_gen != s_retag_gen) {
        s_retag_dirty = false;
        s_retag_gen = s_scene->refs_gen;
        retag();
      }
      static uint8_t last_mode;
      if (s_scene->mode != last_mode) {
        ESP_LOGI("sy_mode", "%s -> %s at %lu ms (last rx %lu ms ago)",
                 last_mode ? sy_scene_mode_name(last_mode) : "boot",
                 sy_scene_mode_name(s_scene->mode), (unsigned long)t,
                 (unsigned long)(t - sy_link_port_last_rx_ms()));
        last_mode = s_scene->mode;
      }
    }
    uint32_t d = lv_timer_handler();
    if (s_lat_pending) {
      sy_display_stats_t st;
      sy_display_stats(&st);
      if (st.frames != s_lat_frames) {
        s_lat_pending = false;
        s_lat[s_lat_n % LAT_N] = (uint32_t)(esp_timer_get_time() / 1000) - s_lat_t0;
        s_lat_n++;
      }
    }
    if (d > 5) d = 5;
    vTaskDelay(pdMS_TO_TICKS(d ? d : 1));
  }
}

esp_err_t ui_start(esp_lcd_panel_handle_t panel, void *fb0, void *fb1, uint16_t rotation,
                   bool safe)
{
  s_args = (ui_args_t){panel, fb0, fb1, rotation, safe};
  s_ev = xEventGroupCreate();
  g_touch_evq = xQueueCreate(64, sizeof(touch_ev_t));
  if (!s_opq) s_opq = xQueueCreate(UI_Q_DEPTH, sizeof(ui_op_t));
  if (!s_opq || !g_touch_evq || !s_ev) return ESP_ERR_NO_MEM;
  if (xTaskCreatePinnedToCore(ui_task, "ui", UI_STACK, NULL, 5, &s_task, 1) != pdPASS) {
    return ESP_ERR_NO_MEM;
  }
  return ESP_OK;
}

/* The inbox must exist before the link starts routing into it. */
void ui_queue_create(void)
{
  if (!s_opq) s_opq = xQueueCreate(UI_Q_DEPTH, sizeof(ui_op_t));
}
