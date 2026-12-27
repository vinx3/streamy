/* Test patterns (LVGL owner task only).
 *   1: vertical bars red, green, blue, white (left to right) + 1 px white border on all edges
 *   2: four horizontal gradients (black to red, green, blue, white), 120 px tall each
 *   3: 30 px checkerboard (white on black)
 *   4: orientation marker: orange 16x16 square at (0,0), corner labels, centre cross
 *   0: back to the previously active screen
 */
#include "esp_log.h"
#include "sy_display.h"

#define W 480
#define H 480

static lv_obj_t *s_screen; /* pattern screen, NULL when none */
static lv_obj_t *s_prev;
static int s_cur;

static lv_obj_t *rect(lv_obj_t *p, int x, int y, int w, int h, uint32_t rgb)
{
  lv_obj_t *o = lv_obj_create(p);
  lv_obj_set_pos(o, x, y);
  lv_obj_set_size(o, w, h);
  lv_obj_set_style_radius(o, 0, 0);
  lv_obj_set_style_border_width(o, 0, 0);
  lv_obj_set_style_pad_all(o, 0, 0);
  lv_obj_set_style_bg_opa(o, LV_OPA_COVER, 0);
  lv_obj_set_style_bg_color(o, lv_color_hex(rgb), 0);
  lv_obj_set_scrollbar_mode(o, LV_SCROLLBAR_MODE_OFF);
  lv_obj_set_scrollable(o, false);
  lv_obj_set_clickable(o, false);
  return o;
}

static lv_obj_t *label(lv_obj_t *p, const char *t, int x, int y, uint32_t rgb)
{
  lv_obj_t *l = lv_label_create(p);
  lv_label_set_text(l, t);
  lv_obj_set_style_text_font(l, &lv_font_montserrat_14, 0);
  lv_obj_set_style_text_color(l, lv_color_hex(rgb), 0);
  lv_obj_set_pos(l, x, y);
  return l;
}

static void checker_draw(lv_event_t *e)
{
  lv_layer_t *layer = lv_event_get_layer(e);
  lv_draw_rect_dsc_t d;
  lv_draw_rect_dsc_init(&d);
  d.bg_color = lv_color_white();
  d.bg_opa = LV_OPA_COVER;
  for (int j = 0; j < H / 30; j++) {
    for (int i = 0; i < W / 30; i++) {
      if ((i + j) & 1) continue;
      const lv_area_t a = {i * 30, j * 30, i * 30 + 29, j * 30 + 29};
      lv_draw_rect(layer, &d, &a);
    }
  }
}

static void build(lv_obj_t *s, int n)
{
  lv_obj_set_style_bg_color(s, lv_color_black(), 0);
  lv_obj_set_style_bg_opa(s, LV_OPA_COVER, 0);
  lv_obj_set_scrollbar_mode(s, LV_SCROLLBAR_MODE_OFF);
  switch (n) {
    case 1: {
      static const uint32_t c[4] = {0xFF0000, 0x00FF00, 0x0000FF, 0xFFFFFF};
      for (int i = 0; i < 4; i++) rect(s, i * 120, 0, 120, H, c[i]);
      lv_obj_t *b = lv_obj_create(s);
      lv_obj_set_pos(b, 0, 0);
      lv_obj_set_size(b, W, H);
      lv_obj_set_style_radius(b, 0, 0);
      lv_obj_set_style_bg_opa(b, LV_OPA_TRANSP, 0);
      lv_obj_set_style_border_width(b, 1, 0);
      lv_obj_set_style_border_color(b, lv_color_white(), 0);
      lv_obj_set_style_border_opa(b, LV_OPA_COVER, 0);
      lv_obj_set_style_pad_all(b, 0, 0);
      lv_obj_set_scrollable(b, false);
      lv_obj_set_clickable(b, false);
      break;
    }
    case 2: {
      static const uint32_t c[4] = {0xFF0000, 0x00FF00, 0x0000FF, 0xFFFFFF};
      for (int i = 0; i < 4; i++) {
        lv_obj_t *o = rect(s, 0, i * 120, W, 120, 0x000000);
        lv_obj_set_style_bg_grad_color(o, lv_color_hex(c[i]), 0);
        lv_obj_set_style_bg_grad_dir(o, LV_GRAD_DIR_HOR, 0);
      }
      break;
    }
    case 3: {
      lv_obj_t *o = rect(s, 0, 0, W, H, 0x000000);
      lv_obj_add_event_cb(o, checker_draw, LV_EVENT_DRAW_MAIN, NULL);
      break;
    }
    case 4: {
      rect(s, 0, 0, 16, 16, 0xFF8000);
      rect(s, 0, 0, 4, 4, 0xFFFFFF);
      label(s, "0,0 top-left", 20, 2, 0xFFFFFF);
      label(s, "479,0", W - 50, 2, 0xFFFFFF);
      label(s, "0,479", 2, H - 18, 0xFFFFFF);
      label(s, "479,479", W - 62, H - 18, 0xFFFFFF);
      rect(s, W / 2 - 1, 0, 2, H, 0x404040);
      rect(s, 0, H / 2 - 1, W, 2, 0x404040);
      label(s, "orientation: orange square = pixel (0,0)", 90, H / 2 + 8, 0xFFFF00);
      break;
    }
    default:
      break;
  }
}

int sy_display_pattern_current(void) { return s_cur; }

void sy_display_pattern(int n)
{
  if (n < 0 || n > 4) return;
  if (n == 0) {
    if (s_screen && s_prev) {
      lv_obj_t *old = s_screen;
      lv_screen_load(s_prev);
      lv_obj_delete(old);
    }
    s_screen = NULL;
    s_cur = 0;
    return;
  }
  lv_obj_t *old = s_screen;
  if (!old) s_prev = lv_screen_active();
  lv_obj_t *s = lv_obj_create(NULL);
  build(s, n);
  lv_screen_load(s);
  if (old) lv_obj_delete(old);
  s_screen = s;
  s_cur = n;
}
