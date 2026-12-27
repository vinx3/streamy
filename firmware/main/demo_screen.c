/* Native demo screen shown at boot until the link layer exists: status strip + 3x3 rounded tiles
 * following the spec 6.1 geometry (28 px strip, 5 px inset, radius 28) and 6.3 palette. */
#include <stdio.h>

#include "app.h"
#include "lvgl.h"
#include "sy_fonts.h"

#define STRIP_H 28
#define COLS 3
#define ROWS 3
#define INS 5
#define RADIUS 28

static lv_obj_t *s_uptime_val;
static lv_obj_t *s_strip_right;

static lv_obj_t *plain(lv_obj_t *parent, int x, int y, int w, int h)
{
  lv_obj_t *o = lv_obj_create(parent);
  lv_obj_set_pos(o, x, y);
  lv_obj_set_size(o, w, h);
  lv_obj_set_style_radius(o, 0, 0);
  lv_obj_set_style_border_width(o, 0, 0);
  lv_obj_set_style_pad_all(o, 0, 0);
  lv_obj_set_style_bg_opa(o, LV_OPA_TRANSP, 0);
  lv_obj_set_scrollbar_mode(o, LV_SCROLLBAR_MODE_OFF);
  lv_obj_set_scrollable(o, false);
  lv_obj_set_clickable(o, false);
  return o;
}

static lv_obj_t *text(lv_obj_t *parent, const char *s, const lv_font_t *f, uint32_t rgb)
{
  lv_obj_t *l = lv_label_create(parent);
  lv_label_set_text(l, s);
  lv_obj_set_style_text_font(l, f, 0);
  lv_obj_set_style_text_color(l, lv_color_hex(rgb), 0);
  return l;
}

static void style_tile(lv_obj_t *t)
{
  lv_obj_set_style_radius(t, RADIUS, 0);
  lv_obj_set_style_border_width(t, 0, 0);
  lv_obj_set_style_pad_all(t, 0, 0);
  lv_obj_set_style_bg_opa(t, LV_OPA_COVER, 0);
  lv_obj_set_style_bg_color(t, lv_color_hex(0x22262D), 0);
  lv_obj_set_style_bg_grad_color(t, lv_color_hex(0x15181D), 0);
  lv_obj_set_style_bg_grad_dir(t, LV_GRAD_DIR_VER, 0);
  /* pressed */
  lv_obj_set_style_bg_color(t, lv_color_hex(0x101216), LV_STATE_PRESSED);
  lv_obj_set_style_bg_grad_color(t, lv_color_hex(0x15181D), LV_STATE_PRESSED);
  /* checked (toggled by a tap): azure tint plus outline */
  lv_obj_set_style_bg_color(t, lv_color_hex(0x14283C), LV_STATE_CHECKED);
  lv_obj_set_style_bg_grad_color(t, lv_color_hex(0x061727), LV_STATE_CHECKED);
  lv_obj_set_style_border_width(t, 1, LV_STATE_CHECKED);
  lv_obj_set_style_border_color(t, lv_color_hex(0x83C1FF), LV_STATE_CHECKED);
  lv_obj_set_style_border_opa(t, LV_OPA_60, LV_STATE_CHECKED);
  lv_obj_set_scrollbar_mode(t, LV_SCROLLBAR_MODE_OFF);
  lv_obj_set_scrollable(t, false);
  lv_obj_set_checkable(t, true);
}

void demo_create(void)
{
  lv_obj_t *scr = lv_obj_create(NULL);
  lv_obj_set_style_bg_color(scr, lv_color_hex(0x050608), 0);
  lv_obj_set_style_bg_opa(scr, LV_OPA_COVER, 0);
  lv_obj_set_scrollbar_mode(scr, LV_SCROLLBAR_MODE_OFF);

  /* status strip */
  lv_obj_t *strip = plain(scr, 0, 0, 480, STRIP_H);
  lv_obj_t *dot = plain(strip, 12, 10, 8, 8);
  lv_obj_set_style_radius(dot, 4, 0);
  lv_obj_set_style_bg_opa(dot, LV_OPA_COVER, 0);
  lv_obj_set_style_bg_color(dot, lv_color_hex(0xF3AE58), 0);
  lv_obj_t *title = text(strip, "streamy", &sy_font_ui16, 0xA0A5AC);
  lv_obj_align(title, LV_ALIGN_LEFT_MID, 28, 0);
  s_strip_right = text(strip, "no host", &sy_font_ui16, 0xA0A5AC);
  lv_obj_align(s_strip_right, LV_ALIGN_RIGHT_MID, -12, 0);
  lv_obj_t *hair = plain(strip, 0, STRIP_H - 1, 480, 1);
  lv_obj_set_style_bg_opa(hair, (lv_opa_t)13, 0);
  lv_obj_set_style_bg_color(hair, lv_color_white(), 0);

  /* tiles: cells tile the 480 x 452 grid area exactly */
  const int gh = 480 - STRIP_H;
  int y = STRIP_H;
  for (int r = 0; r < ROWS; r++) {
    const int rh = gh / ROWS + (r < gh % ROWS ? 1 : 0);
    int x = 0;
    for (int c = 0; c < COLS; c++) {
      const int cw = 480 / COLS + (c < 480 % COLS ? 1 : 0);
      lv_obj_t *t = lv_obj_create(scr);
      lv_obj_set_pos(t, x + INS, y + INS);
      lv_obj_set_size(t, cw - 2 * INS, rh - 2 * INS);
      style_tile(t);
      const int n = r * COLS + c + 1;
      char buf[16];
      if (n == 5) {
        lv_obj_t *cap = text(t, "uptime", &sy_font_ui16, 0xA0A5AC);
        lv_obj_align(cap, LV_ALIGN_TOP_LEFT, 12, 10);
        s_uptime_val = text(t, "00:00", &sy_font_num32, 0xEEF0F3);
        lv_obj_align(s_uptime_val, LV_ALIGN_LEFT_MID, 12, 8);
      } else {
        snprintf(buf, sizeof buf, "Tile %d", n);
        lv_obj_t *l = text(t, buf, &sy_font_ui18, 0xEEF0F3);
        lv_obj_align(l, LV_ALIGN_CENTER, 0, 0);
      }
      x += cw;
    }
    y += rh;
  }
  lv_screen_load(scr);
}

void demo_safe_screen(uint32_t crash_count)
{
  lv_obj_t *scr = lv_obj_create(NULL);
  lv_obj_set_style_bg_color(scr, lv_color_hex(0x050608), 0);
  lv_obj_set_style_bg_opa(scr, LV_OPA_COVER, 0);
  lv_obj_t *t = text(scr, "SAFE MODE", &sy_font_ui18, 0xFC5855);
  lv_obj_align(t, LV_ALIGN_CENTER, 0, -14);
  char buf[48];
  snprintf(buf, sizeof buf, "repeated crashes at boot (%lu)", (unsigned long)crash_count);
  lv_obj_t *s = text(scr, buf, &sy_font_ui16, 0xA0A5AC);
  lv_obj_align(s, LV_ALIGN_CENTER, 0, 14);
  lv_screen_load(scr);
}

void demo_tick_1s(uint32_t uptime_s)
{
  if (!s_uptime_val) return;
  char buf[16];
  snprintf(buf, sizeof buf, "%02lu:%02lu", (unsigned long)((uptime_s / 60) % 100),
           (unsigned long)(uptime_s % 60));
  lv_label_set_text(s_uptime_val, buf);
}
