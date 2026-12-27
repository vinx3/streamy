/* LVGL <-> RGB panel presentation.
 *
 * DIRECT (rotation 0, default): LVGL renders into the two panel framebuffers; the last flush of a
 * frame swaps the panel to the freshly rendered buffer and waits for on_frame_buf_complete (the
 * driver adopts the new buffer only then, so the old one is safe to render into afterwards).
 *
 * P2 (rotation 180, or CONFIG_SY_PRESENT_MODE_P2): LVGL renders 480x48 strips into one internal
 * RAM buffer (PARTIAL); each strip is copied (rotated if needed) into the BACK framebuffer. The
 * last flush swaps, then the rects of that frame are copied front -> back so both stay in sync.
 * The rotation code path is isolated in copy_strip().
 */
#include <string.h>

#include "esp_heap_caps.h"
#include "esp_log.h"
#include "esp_lcd_panel_rgb.h"
#include "esp_timer.h"
#include "frame_sync.h"
#include "sdkconfig.h"
#include "sy_display.h"
#include "sy_gesture.h"

#define W 480
#define H 480
#define STRIP_LINES 48
#define SWAP_TIMEOUT_MS 100
#define MAX_RECTS 16

typedef enum { MODE_DIRECT, MODE_P2 } mode_t_;

typedef struct {
  int x1, y1, x2, y2; /* physical, inclusive */
} prect_t;


static esp_lcd_panel_handle_t s_panel;
static lv_display_t *s_disp;
static uint16_t *s_fb[2];
static volatile int s_front; /* index of the framebuffer being scanned out */
static mode_t_ s_mode;
static uint16_t s_rot;
static uint16_t *s_strip; /* P2 internal draw buffer */

static prect_t s_rects[MAX_RECTS];
static int s_nrects;

static volatile uint32_t s_frames;
static volatile uint32_t s_swap_to;
static volatile uint32_t s_frame_max_ms;
static volatile uint32_t s_render_last_us;
static volatile uint32_t s_first_frame_ms;
static int64_t s_frame_t0_us; /* first flush of the current frame */
static uint32_t s_win_frames;
static int64_t s_win_t0_us;


static uint32_t tick_cb(void) { return (uint32_t)(esp_timer_get_time() / 1000); }

const void *sy_display_front_fb(void) { return s_fb[s_front]; }
lv_display_t *sy_display_get(void) { return s_disp; }
uint16_t sy_display_rotation(void) { return s_rot; }
void sy_display_set_rotation(uint16_t deg) { (void)deg; /* applied at next boot via NVS */ }

/* the same pure mapping the gesture host tests use: page coordinates, top = top of the image */
void sy_display_map_touch(int16_t *x, int16_t *y) { sy_gesture_rotate(x, y, s_rot, W, H); }

static void frame_begin(void)
{
  if (s_frame_t0_us == 0) s_frame_t0_us = esp_timer_get_time();
}

/* Swap to `buf` (a panel framebuffer); returns the time spent waiting, in us. */
static int64_t present(void *buf)
{
  const int64_t t0 = esp_timer_get_time();
  sy_frame_sync_drain();
  esp_lcd_panel_draw_bitmap(s_panel, 0, 0, W, H, buf);
  if (!sy_frame_sync_wait(SWAP_TIMEOUT_MS)) s_swap_to++;
  return esp_timer_get_time() - t0;
}

static void frame_end(int64_t wait_us)
{
  const int64_t now = esp_timer_get_time();
  const int64_t total = now - s_frame_t0_us;
  const uint32_t ms = (uint32_t)(total / 1000);
  if (ms > s_frame_max_ms) s_frame_max_ms = ms;
  s_render_last_us = (uint32_t)(total > wait_us ? total - wait_us : 0);
  s_frame_t0_us = 0;
  s_frames++;
  s_win_frames++;
  if (s_first_frame_ms == 0) s_first_frame_ms = esp_log_timestamp();
}

static void flush_direct(lv_display_t *disp, const lv_area_t *area, uint8_t *px_map)
{
  (void)area;
  frame_begin();
  if (lv_display_flush_is_last(disp)) {
    const int idx = (px_map == (uint8_t *)s_fb[0]) ? 0 : 1;
    const int64_t wait = present(px_map);
    s_front = idx;
    frame_end(wait);
  }
  lv_display_flush_ready(disp);
}

/* ---- P2 path: the only place that knows about rotation ---- */

static void rect_add(const prect_t *r)
{
  if (s_nrects < MAX_RECTS) {
    s_rects[s_nrects++] = *r;
    return;
  }
  /* overflow: collapse everything into one bounding box */
  prect_t b = s_rects[0];
  for (int i = 1; i < s_nrects; i++) {
    if (s_rects[i].x1 < b.x1) b.x1 = s_rects[i].x1;
    if (s_rects[i].y1 < b.y1) b.y1 = s_rects[i].y1;
    if (s_rects[i].x2 > b.x2) b.x2 = s_rects[i].x2;
    if (s_rects[i].y2 > b.y2) b.y2 = s_rects[i].y2;
  }
  if (r->x1 < b.x1) b.x1 = r->x1;
  if (r->y1 < b.y1) b.y1 = r->y1;
  if (r->x2 > b.x2) b.x2 = r->x2;
  if (r->y2 > b.y2) b.y2 = r->y2;
  s_rects[0] = b;
  s_nrects = 1;
}

/* Copy one LVGL strip (logical coordinates) into the back framebuffer; returns the physical rect. */
static prect_t copy_strip(uint16_t *back, const lv_area_t *a, const uint16_t *src)
{
  const int w = a->x2 - a->x1 + 1;
  const int h = a->y2 - a->y1 + 1;
  prect_t pr;
  if (s_rot == 180) {
    pr = (prect_t){W - 1 - a->x2, H - 1 - a->y2, W - 1 - a->x1, H - 1 - a->y1};
    for (int y = 0; y < h; y++) {
      const uint16_t *s = src + (size_t)y * w;
      uint16_t *d = back + (size_t)(H - 1 - (a->y1 + y)) * W + pr.x1;
      for (int x = 0; x < w; x++) d[w - 1 - x] = s[x];
    }
  } else {
    pr = (prect_t){a->x1, a->y1, a->x2, a->y2};
    for (int y = 0; y < h; y++) {
      memcpy(back + (size_t)(a->y1 + y) * W + a->x1, src + (size_t)y * w, (size_t)w * 2);
    }
  }
  return pr;
}

static void flush_p2(lv_display_t *disp, const lv_area_t *area, uint8_t *px_map)
{
  frame_begin();
  const int back = s_front ^ 1;
  const prect_t pr = copy_strip(s_fb[back], area, (const uint16_t *)px_map);
  rect_add(&pr);
  if (lv_display_flush_is_last(disp)) {
    const int64_t wait = present(s_fb[back]);
    s_front = back;
    /* now safe: the old front is no longer scanned. Re-sync it with the new front. */
    const int nb = s_front ^ 1;
    for (int i = 0; i < s_nrects; i++) {
      const prect_t *r = &s_rects[i];
      const size_t bytes = (size_t)(r->x2 - r->x1 + 1) * 2;
      for (int y = r->y1; y <= r->y2; y++) {
        memcpy(s_fb[nb] + (size_t)y * W + r->x1, s_fb[s_front] + (size_t)y * W + r->x1, bytes);
      }
    }
    s_nrects = 0;
    frame_end(wait);
  }
  lv_display_flush_ready(disp);
}

esp_err_t sy_display_start(esp_lcd_panel_handle_t panel, void *fb0, void *fb1, uint16_t rotation)
{
  s_panel = panel;
  s_fb[0] = fb0;
  s_fb[1] = fb1;
  s_front = 0;
  s_rot = (rotation == 180) ? 180 : 0;
#if CONFIG_SY_PRESENT_MODE_DIRECT
  s_mode = (s_rot == 0) ? MODE_DIRECT : MODE_P2;
#else
  s_mode = MODE_P2;
#endif
  const esp_err_t e = sy_frame_sync_init(panel);
  if (e != ESP_OK) return e;

  lv_init();
  lv_tick_set_cb(tick_cb);
  s_disp = lv_display_create(W, H);
  if (!s_disp) return ESP_ERR_NO_MEM;
  lv_display_set_color_format(s_disp, LV_COLOR_FORMAT_RGB565);

  if (s_mode == MODE_DIRECT) {
    lv_display_set_buffers(s_disp, fb0, fb1, W * H * 2, LV_DISPLAY_RENDER_MODE_DIRECT);
    lv_display_set_flush_cb(s_disp, flush_direct);
  } else {
    s_strip = heap_caps_aligned_alloc(64, W * STRIP_LINES * 2, MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT);
    if (!s_strip) return ESP_ERR_NO_MEM;
    lv_display_set_buffers(s_disp, s_strip, NULL, W * STRIP_LINES * 2,
                           LV_DISPLAY_RENDER_MODE_PARTIAL);
    lv_display_set_flush_cb(s_disp, flush_p2);
  }
  s_win_t0_us = esp_timer_get_time();
  return ESP_OK;
}


void sy_display_stats(sy_display_stats_t *out)
{
  const int64_t now = esp_timer_get_time();
  const int64_t dt = now - s_win_t0_us;
  const uint32_t wf = s_win_frames;
  out->frames = s_frames;
  out->fps_x10 = dt > 0 ? (uint32_t)((int64_t)wf * 10000000 / dt) : 0;
  s_win_frames = 0;
  s_win_t0_us = now;
  out->frame_max_ms = s_frame_max_ms;
  out->render_last_us = s_render_last_us;
  out->swap_timeouts = s_swap_to;
  out->press_latency_ms = 0;
  out->first_frame_ms = s_first_frame_ms;
  out->rotation = s_rot;
  out->mode = (s_mode == MODE_DIRECT) ? 'D' : '2';
}

void sy_display_stats_reset_max(void) { s_frame_max_ms = 0; }
