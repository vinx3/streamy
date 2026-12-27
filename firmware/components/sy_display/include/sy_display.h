/* sy_display: LVGL integration (presentation to the RGB panel), diagnostics. ESP only.
 *
 * Threading: every function that touches LVGL (sy_display_start, sy_display_pattern,
 * sy_display_bench) must run on the single LVGL-owner task. sy_display_stats, sy_display_fb_crc
 * and sy_display_set_rotation may be called from any task.
 */
#pragma once

#include <stdbool.h>
#include <stdint.h>

#include "esp_err.h"
#include "esp_lcd_panel_ops.h"
#include "lvgl.h"

#ifdef __cplusplus
extern "C" {
#endif

typedef struct {
  uint32_t frames;         /* presented frames since boot */
  uint32_t fps_x10;        /* frames per second x10 over the window since the previous call */
  uint32_t frame_max_ms;   /* worst render + swap time of one frame (since boot or reset) */
  uint32_t render_last_us; /* LVGL render time of the last frame, swap wait excluded */
  uint32_t swap_timeouts;  /* on_frame_buf_complete did not arrive in time (never fatal) */
  uint32_t press_latency_ms; /* not measured yet (0) */
  uint32_t first_frame_ms; /* uptime when the first frame was presented (0 = not yet) */
  uint16_t rotation;
  char mode;               /* 'D' direct, '2' = P2 partial + copy */
} sy_display_stats_t;

typedef struct {
  uint32_t memcpy_kbs;     /* PSRAM to PSRAM memcpy of 460,800 B, KB/s */
  uint32_t full_frame_ms;  /* full-screen redraw of the active screen, median of 5 */
  uint32_t px_budget;      /* pixels revealed per frame for <= 20 ms of render */
  uint32_t isr_pct_x10;    /* share of core 0 taken by interrupts, percent x10 */
} sy_bench_t;

/* rotation: 0 or 180. Must be called from the LVGL owner task. Creates the display and, with
 * rotation 0 and CONFIG_SY_PRESENT_MODE_DIRECT, renders straight into the two panel buffers. */
esp_err_t sy_display_start(esp_lcd_panel_handle_t panel, void *fb0, void *fb1, uint16_t rotation);
lv_display_t *sy_display_get(void);
uint16_t sy_display_rotation(void);
/* Rotation changes the presentation mode, so it only takes effect at the next boot (NVS "rot"). */
void sy_display_set_rotation(uint16_t deg);

/* Map raw panel touch coordinates to logical (rotated) coordinates. */
void sy_display_map_touch(int16_t *x, int16_t *y);

uint32_t sy_display_fb_crc(int x, int y, int w, int h); /* logical coordinates, front buffer */
void sy_display_stats(sy_display_stats_t *out);
void sy_display_stats_reset_max(void);
void sy_display_bench(sy_bench_t *out);

/* 0 restores the previously active screen; 1..4 show a test pattern (see testpattern.c). */
void sy_display_pattern(int n);
int sy_display_pattern_current(void);

/* Internal: shared by flush.c, fbcrc.c and bench.c. */
const void *sy_display_front_fb(void);

#ifdef __cplusplus
}
#endif
