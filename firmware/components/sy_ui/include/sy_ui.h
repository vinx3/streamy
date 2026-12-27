/* sy_ui: turns sy_scene effects into LVGL objects (spec 2.2, 3.6, 6). The only scene code that
 * calls LVGL; it must run on the single LVGL-owner task. */
#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#include "lvgl.h"
#include "sy_scene.h"

#ifdef __cplusplus
extern "C" {
#endif

typedef struct {
  uint8_t fmt; /* 1 A8, 2 RGB565, 3 RGB565A8 */
  uint16_t w, h;
  const uint8_t *px;
} sy_ui_img_t;

typedef struct {
  bool (*send)(const uint8_t *msg, size_t n);
  void (*backlight)(uint8_t level, uint16_t fade_ms);
  bool (*asset_get_pin)(const uint8_t id[8], sy_ui_img_t *out); /* pins on success */
  void (*asset_unpin)(const uint8_t id[8]);
  void (*settings_changed)(const sy_settings_t *set);
  uint32_t px_budget; /* boot bench result (spec 3.5 c) */
  const char *waiting_text;
} sy_ui_cfg_t;

typedef struct {
  uint32_t shows;
  uint32_t last_frames;
  uint32_t last_ms;
  uint32_t rebuilds;
  uint32_t fx;
  uint32_t missing_assets;
} sy_ui_stats_t;

void sy_ui_init(lv_display_t *disp, sy_scene_t *scene, const sy_ui_cfg_t *cfg);
void sy_ui_run_effects(uint32_t now_ms);
bool sy_ui_transition_running(void);
void sy_ui_get_stats(sy_ui_stats_t *out);
/* Logical rect of key `k` of the shown page's cell, for diagnostics; false if not shown. */
bool sy_ui_key_rect(uint8_t k, int16_t r[4]);

#ifdef __cplusplus
}
#endif
