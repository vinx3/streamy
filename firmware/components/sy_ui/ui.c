/* sy_ui: page trees, keys, layers, cascade, fx, toast, strip, native screen. */
#include <stdio.h>
#include <string.h>

#include "sy_fonts.h"
#include "sy_ui.h"

#define W 480
#define H 480
#define STRIP_H 28
#define FRAME_MS 27

typedef struct {
  uint8_t d[SY_SC_SPARK_MAX]; /* the samples drawn (newest `cap` of the model's) */
  uint8_t n, fo, opa;
  uint32_t c;
} ui_spark_t;

typedef struct {
  lv_obj_t *obj;
  lv_image_dsc_t dsc;
  uint8_t id[8];
  bool pinned;
  uint8_t y;
  int16_t base_x, base_w; /* pipe scanner */
  bool scanning;
  ui_spark_t sp;
} ui_layer_t;

typedef struct {
  lv_obj_t *cell, *plate, *content, *ring;
  bool plate_img;
  lv_image_dsc_t pdsc[4];
  uint8_t pid[4][8];
  uint8_t ppinned; /* bit n: pl[n] pinned */
  bool revealed;
  ui_layer_t L[SY_SC_MAX_LAYERS];
  uint8_t nl;
  lv_timer_t *fx_timer;
  uint8_t fx_kind, fx_step;
} ui_key_t;

typedef struct {
  lv_obj_t *root;
  uint16_t p;
  bool native;
  uint8_t nkeys;
  ui_key_t *keys;
} ui_tree_t;

static sy_scene_t *s_sc;
static sy_ui_cfg_t s_cfg;
static lv_obj_t *s_scr;
static ui_tree_t s_cur, s_old;
static sy_ui_stats_t s_st;

/* native screen */
static lv_obj_t *s_nat_clock, *s_nat_date, *s_nat_caption, *s_nat_box;
static uint32_t s_drift_at;
static int s_drift;

/* strip */
static lv_obj_t *s_strip, *s_strip_dot, *s_strip_title, *s_strip_clock, *s_strip_link;
static lv_obj_t *s_strip_dots[SY_SC_ORDER_MAX];
static char s_strip_clock_txt[16];

/* toast */
static lv_obj_t *s_toast;
static lv_timer_t *s_toast_timer;

/* cascade */
typedef struct {
  bool running;
  uint32_t req_id;
  uint32_t t0;
  uint32_t frames;
  uint8_t order[SY_SC_MAX_KEYS];
  uint8_t group[SY_SC_MAX_KEYS];
  uint8_t n, at;
  lv_timer_t *timer;
} cascade_t;
static cascade_t s_cas;

static inline lv_color_t col(uint32_t rgb) { return lv_color_hex(rgb & 0xFFFFFF); }

static const lv_font_t *font_of(uint8_t f)
{
  switch (f) {
    case SY_FONT_UI16: return &sy_font_ui16;
    case SY_FONT_UI18: return &sy_font_ui18;
    case SY_FONT_NUM32: return &sy_font_num32;
    case SY_FONT_NUM56: return &sy_font_num56;
    case SY_FONT_NUM112: return &sy_font_num112;
    default: return &sy_font_ui16;
  }
}

static lv_obj_t *plain(lv_obj_t *parent)
{
  lv_obj_t *o = lv_obj_create(parent);
  lv_obj_remove_style_all(o);
  lv_obj_set_scrollbar_mode(o, LV_SCROLLBAR_MODE_OFF);
  lv_obj_remove_flag(o, LV_OBJ_FLAG_SCROLLABLE);
  lv_obj_remove_flag(o, LV_OBJ_FLAG_CLICKABLE);
  return o;
}

static void send_reply_show(uint32_t req_id, uint32_t frames, uint32_t ms)
{
  if (!req_id || !s_cfg.send) return;
  uint8_t m[24];
  sy_cbor_wr_t w;
  sy_cbw_init(&w, m, sizeof m);
  sy_msg_begin(&w, SY_T_OK, req_id);
  sy_cbw_map(&w, 2);
  sy_cbw_kuint(&w, SY_K_V, frames);
  sy_cbw_kuint(&w, SY_K_MS, ms);
  s_cfg.send(m, w.len);
}

/* ---------------------------------------------------------------- images */

static bool make_dsc(const uint8_t id[8], lv_image_dsc_t *d)
{
  sy_ui_img_t im;
  if (!s_cfg.asset_get_pin || !s_cfg.asset_get_pin(id, &im)) return false;
  memset(d, 0, sizeof *d);
  d->header.magic = LV_IMAGE_HEADER_MAGIC;
  d->header.w = im.w;
  d->header.h = im.h;
  switch (im.fmt) {
    case SY_FMT_A8:
      d->header.cf = LV_COLOR_FORMAT_A8;
      d->header.stride = im.w;
      d->data_size = (uint32_t)im.w * im.h;
      break;
    case SY_FMT_RGB565:
      d->header.cf = LV_COLOR_FORMAT_RGB565;
      d->header.stride = (uint32_t)im.w * 2;
      d->data_size = (uint32_t)im.w * im.h * 2;
      break;
    default:
      d->header.cf = LV_COLOR_FORMAT_RGB565A8;
      d->header.stride = (uint32_t)im.w * 2;
      d->data_size = (uint32_t)im.w * im.h * 3;
      break;
  }
  d->data = im.px;
  return true;
}

/* ---------------------------------------------------------------- layers */

static uint8_t layer_opa(const sy_layer_t *L, const sy_key_t *K, sy_key_visual_t v)
{
  uint32_t o = L->opa;
  if (K->pipe != SY_SC_PIPE_NONE && L->i == K->pipe) o = o * (v.active || v.busy ? 255u : 77u) / 255u;
  if (v.ghost) o = o * s_sc->theme.ghost_opa / 255u;
  return (uint8_t)o;
}

static void apply_layer_opa(ui_layer_t *U, const sy_layer_t *L, const sy_key_t *K,
                            sy_key_visual_t v)
{
  if (!U->obj) return;
  const uint8_t o = layer_opa(L, K, v);
  switch (L->y) {
    case SY_LAYER_IMG: lv_obj_set_style_image_opa(U->obj, o, 0); break;
    case SY_LAYER_TXT: lv_obj_set_style_text_opa(U->obj, o, 0); break;
    case SY_LAYER_RECT:
      lv_obj_set_style_bg_opa(U->obj, o, 0);
      lv_obj_set_style_border_opa(U->obj, o, 0);
      break;
    case SY_LAYER_ARC:
      lv_obj_set_style_arc_opa(U->obj, o, LV_PART_MAIN);
      lv_obj_set_style_arc_opa(U->obj, o, LV_PART_INDICATOR);
      break;
    case SY_LAYER_BAR:
      lv_obj_set_style_bg_opa(U->obj, o, LV_PART_MAIN);
      lv_obj_set_style_bg_opa(U->obj, o, LV_PART_INDICATOR);
      break;
    case SY_LAYER_SPARK:
      if (U->sp.opa != o) {
        U->sp.opa = o;
        lv_obj_invalidate(U->obj);
      }
      break;
    default: break;
  }
}

/* spark (spec 2.2): a 2 px polyline over the newest `cap` samples, stretched across the layer
 * rect like the host simulator (x = 1 + i * (w - 2) / (n - 1), y = h - 2 - v / 255 * (h - 4)),
 * with an optional area fill down to the bottom edge at `fo` opacity. */
static lv_point_precise_t s_spark_pts[SY_SC_SPARK_MAX];

static void spark_draw_cb(lv_event_t *e)
{
  const ui_layer_t *U = lv_event_get_user_data(e);
  const ui_spark_t *sp = &U->sp;
  if (sp->n < 2 || sp->opa == 0) return;
  lv_layer_t *layer = lv_event_get_layer(e);
  lv_area_t a;
  lv_obj_get_coords(lv_event_get_target_obj(e), &a);
  const int32_t w = lv_area_get_width(&a), h = lv_area_get_height(&a);
  if (w < 4 || h < 4) return;
  for (int i = 0; i < sp->n; i++) {
    s_spark_pts[i].x = a.x1 + 1 + (int32_t)i * (w - 2) / (sp->n - 1);
    s_spark_pts[i].y = a.y1 + h - 2 - (int32_t)sp->d[i] * (h - 4) / 255;
  }
  if (sp->fo) {
    /* one 1 px column per x: no seams between pieces at partial opacity */
    lv_draw_rect_dsc_t rd;
    lv_draw_rect_dsc_init(&rd);
    rd.bg_color = col(sp->c);
    rd.bg_opa = (lv_opa_t)((uint32_t)sp->fo * sp->opa / 255u);
    rd.border_width = 0;
    rd.radius = 0;
    int seg = 0;
    for (int32_t x = s_spark_pts[0].x; x <= s_spark_pts[sp->n - 1].x; x++) {
      while (seg < sp->n - 2 && x > s_spark_pts[seg + 1].x) seg++;
      const lv_point_precise_t p0 = s_spark_pts[seg], p1 = s_spark_pts[seg + 1];
      const int32_t dx = p1.x - p0.x;
      const int32_t y = dx > 0 ? p0.y + (p1.y - p0.y) * (x - p0.x) / dx : p0.y;
      const lv_area_t col_a = {x, y, x, a.y2};
      lv_draw_rect(layer, &rd, &col_a);
    }
  }
  lv_draw_line_dsc_t ld;
  lv_draw_line_dsc_init(&ld);
  ld.color = col(sp->c);
  ld.opa = sp->opa;
  ld.width = 2;
  ld.round_start = 1;
  ld.round_end = 1;
  ld.points = s_spark_pts;
  ld.point_cnt = sp->n;
  lv_draw_line(layer, &ld); /* copies the points */
}

static void spark_take(ui_layer_t *U, const sy_layer_t *L)
{
  const uint8_t cap = L->cap ? L->cap : 32;
  const uint8_t n = L->dn < cap ? L->dn : cap;
  ui_spark_t *sp = &U->sp;
  const bool same = sp->n == n && sp->c == L->c && sp->fo == L->fo &&
                    memcmp(sp->d, L->d + (L->dn - n), n) == 0;
  if (same) return;
  memcpy(sp->d, L->d + (L->dn - n), n);
  sp->n = n;
  sp->c = L->c;
  sp->fo = L->fo;
  lv_obj_invalidate(U->obj);
}

static void txt_layout(lv_obj_t *o, const sy_layer_t *L)
{
  const lv_font_t *f = font_of(L->f);
  const int32_t lh = lv_font_get_line_height(f);
  int lines = L->wr == 2 ? (L->ml ? L->ml : 1) : 1;
  int32_t h = lh * lines;
  if (h > L->r[3] && L->r[3] > 0) h = L->r[3];
  lv_obj_set_style_text_font(o, f, 0);
  lv_obj_set_style_text_color(o, col(L->c), 0);
  lv_obj_set_style_text_align(o, L->al == 0 ? LV_TEXT_ALIGN_LEFT
                                  : L->al == 2 ? LV_TEXT_ALIGN_RIGHT : LV_TEXT_ALIGN_CENTER, 0);
  lv_label_set_long_mode(o, L->wr == 0 ? LV_LABEL_LONG_MODE_CLIP : LV_LABEL_LONG_MODE_DOTS);
  lv_obj_set_size(o, L->r[2], h);
  lv_obj_set_pos(o, L->r[0], L->r[1] + (L->r[3] - h) / 2);
}

static void arc_anim_cb(void *obj, int32_t v) { lv_arc_set_value((lv_obj_t *)obj, v); }

static void apply_layer(ui_key_t *UK, int li, const sy_key_t *K, sy_key_visual_t v, bool fresh)
{
  ui_layer_t *U = &UK->L[li];
  const sy_layer_t *L = &K->L[li];
  lv_obj_t *o = U->obj;
  if (!o) return;
  const bool hidden = (L->st & SY_LST_HIDDEN) != 0;
  if (hidden) lv_obj_add_flag(o, LV_OBJ_FLAG_HIDDEN);
  else lv_obj_remove_flag(o, LV_OBJ_FLAG_HIDDEN);
  switch (L->y) {
    case SY_LAYER_IMG: {
      if (U->pinned && (!L->has_a || memcmp(U->id, L->a, 8) != 0)) {
        s_cfg.asset_unpin(U->id);
        U->pinned = false;
      }
      if (!U->pinned && L->has_a && make_dsc(L->a, &U->dsc)) {
        memcpy(U->id, L->a, 8);
        U->pinned = true;
        lv_image_set_src(o, &U->dsc);
      }
      if (!U->pinned) {
        s_st.missing_assets++;
        lv_obj_add_flag(o, LV_OBJ_FLAG_HIDDEN); /* the ink is skipped until it lands */
        break;
      }
      lv_obj_set_pos(o, L->r[0], L->r[1]);
      if (U->dsc.header.cf == LV_COLOR_FORMAT_A8) {
        lv_obj_set_style_image_recolor(o, col(L->has_c ? L->c : 0xEEF0F3), 0);
        lv_obj_set_style_image_recolor_opa(o, LV_OPA_COVER, 0);
      }
      break;
    }
    case SY_LAYER_TXT: {
      char buf[SY_SC_TXT_MAX + 32];
      sy_scene_layer_text(s_sc, L, buf, sizeof buf);
      txt_layout(o, L);
      lv_label_set_text(o, buf);
      break;
    }
    case SY_LAYER_RECT:
      lv_obj_set_pos(o, L->r[0], L->r[1]);
      if (!U->scanning) lv_obj_set_size(o, L->r[2], L->r[3]);
      lv_obj_set_style_bg_color(o, col(L->c), 0);
      lv_obj_set_style_radius(o, L->rad, 0);
      lv_obj_set_style_border_width(o, L->bw, 0);
      lv_obj_set_style_border_color(o, col(L->bc), 0);
      U->base_x = L->r[0];
      U->base_w = L->r[2];
      break;
    case SY_LAYER_ARC: {
      lv_obj_set_pos(o, L->r[0], L->r[1]);
      lv_obj_set_size(o, L->r[2], L->r[3]);
      lv_arc_set_bg_angles(o, L->a0, L->a1);
      lv_obj_set_style_arc_color(o, col(L->tc), LV_PART_MAIN);
      lv_obj_set_style_arc_color(o, col(L->c), LV_PART_INDICATOR);
      lv_obj_set_style_arc_width(o, L->wd, LV_PART_MAIN);
      lv_obj_set_style_arc_width(o, L->wd, LV_PART_INDICATOR);
      const int val = sy_scene_layer_value(s_sc, L);
      if (!fresh && L->an > 0) {
        lv_anim_t a;
        lv_anim_init(&a);
        lv_anim_set_var(&a, o);
        lv_anim_set_exec_cb(&a, arc_anim_cb);
        lv_anim_set_values(&a, lv_arc_get_value(o), val);
        lv_anim_set_duration(&a, L->an);
        lv_anim_set_path_cb(&a, lv_anim_path_ease_out);
        lv_anim_start(&a);
      } else {
        lv_arc_set_value(o, val);
      }
      break;
    }
    case SY_LAYER_BAR:
      lv_obj_set_pos(o, L->r[0], L->r[1]);
      lv_obj_set_size(o, L->r[2], L->r[3]);
      lv_bar_set_orientation(o, L->dir ? LV_BAR_ORIENTATION_VERTICAL : LV_BAR_ORIENTATION_HORIZONTAL);
      lv_obj_set_style_bg_color(o, col(L->tc), LV_PART_MAIN);
      lv_obj_set_style_bg_color(o, col(L->c), LV_PART_INDICATOR);
      lv_obj_set_style_radius(o, L->rad, LV_PART_MAIN);
      lv_obj_set_style_radius(o, L->rad, LV_PART_INDICATOR);
      lv_obj_set_style_anim_duration(o, L->an, 0);
      lv_bar_set_value(o, sy_scene_layer_value(s_sc, L), !fresh && L->an ? LV_ANIM_ON : LV_ANIM_OFF);
      break;
    case SY_LAYER_SPARK:
      lv_obj_set_pos(o, L->r[0], L->r[1]);
      lv_obj_set_size(o, L->r[2], L->r[3]);
      spark_take(U, L);
      break;
    default: break;
  }
  apply_layer_opa(U, L, K, v);
}

static void create_layer(ui_key_t *UK, int li, const sy_key_t *K, sy_key_visual_t v)
{
  ui_layer_t *U = &UK->L[li];
  const sy_layer_t *L = &K->L[li];
  memset(U, 0, sizeof *U);
  U->y = L->y;
  lv_obj_t *o = NULL;
  switch (L->y) {
    case SY_LAYER_IMG: o = lv_image_create(UK->content); break;
    case SY_LAYER_TXT: o = lv_label_create(UK->content); break;
    case SY_LAYER_RECT: o = plain(UK->content); break;
    case SY_LAYER_ARC:
      o = lv_arc_create(UK->content);
      lv_obj_remove_style(o, NULL, LV_PART_KNOB);
      lv_obj_remove_flag(o, LV_OBJ_FLAG_CLICKABLE);
      lv_obj_set_style_pad_all(o, 0, 0);
      lv_obj_set_style_bg_opa(o, LV_OPA_TRANSP, 0);
      lv_obj_set_style_arc_rounded(o, true, LV_PART_MAIN);
      lv_obj_set_style_arc_rounded(o, true, LV_PART_INDICATOR);
      lv_arc_set_rotation(o, 0);
      lv_arc_set_range(o, 0, 1000);
      lv_arc_set_angles(o, L->a0, L->a1);
      break;
    case SY_LAYER_BAR:
      o = lv_bar_create(UK->content);
      lv_bar_set_range(o, 0, 1000);
      lv_obj_remove_flag(o, LV_OBJ_FLAG_CLICKABLE);
      break;
    case SY_LAYER_SPARK:
      o = plain(UK->content);
      U->sp.opa = 255;
      lv_obj_add_event_cb(o, spark_draw_cb, LV_EVENT_DRAW_MAIN, U);
      break;
    default: break; /* unknown types stay in the model and draw nothing */
  }
  if (!o) return;
  if (L->y == SY_LAYER_IMG || L->y == SY_LAYER_TXT) {
    lv_obj_remove_flag(o, LV_OBJ_FLAG_CLICKABLE);
  }
  if (L->y == SY_LAYER_RECT) lv_obj_set_style_bg_opa(o, LV_OPA_COVER, 0);
  U->obj = o;
  apply_layer(UK, li, K, v, true);
}

/* ---------------------------------------------------------------- keys */

static void scanner_cb(void *obj, int32_t x) { lv_obj_set_x((lv_obj_t *)obj, x); }

static void apply_busy(ui_key_t *UK, const sy_key_t *K, bool busy)
{
  if (K->pipe == SY_SC_PIPE_NONE) return;
  for (int li = 0; li < UK->nl; li++) {
    ui_layer_t *U = &UK->L[li];
    if (K->L[li].i != K->pipe || !U->obj || K->L[li].y != SY_LAYER_RECT) continue;
    if (busy && !U->scanning && U->base_w > 24) {
      U->scanning = true;
      lv_obj_set_width(U->obj, 20);
      lv_anim_t a;
      lv_anim_init(&a);
      lv_anim_set_var(&a, U->obj);
      lv_anim_set_exec_cb(&a, scanner_cb);
      lv_anim_set_values(&a, U->base_x, U->base_x + U->base_w - 20);
      const uint32_t dur = (uint32_t)(U->base_w - 20) * FRAME_MS / 12u;
      lv_anim_set_duration(&a, dur ? dur : 100);
      lv_anim_set_reverse_duration(&a, dur ? dur : 100);
      lv_anim_set_repeat_count(&a, LV_ANIM_REPEAT_INFINITE);
      lv_anim_start(&a);
    } else if (!busy && U->scanning) {
      U->scanning = false;
      lv_anim_delete(U->obj, scanner_cb);
      lv_obj_set_x(U->obj, U->base_x);
      lv_obj_set_width(U->obj, U->base_w);
    }
  }
}

static void apply_state(ui_tree_t *t, int ki, const sy_page_t *pg)
{
  ui_key_t *UK = &t->keys[ki];
  const sy_key_t *K = &pg->keys[ki];
  const sy_key_visual_t v = sy_scene_key_visual(s_sc, pg, ki);
  if (!UK->cell) return;
  if (!UK->revealed || v.hidden) lv_obj_add_flag(UK->cell, LV_OBJ_FLAG_HIDDEN);
  else lv_obj_remove_flag(UK->cell, LV_OBJ_FLAG_HIDDEN);
  /* plate: first match of pressed / ghost / active / normal (spec 2.2) */
  int want = 0;
  uint8_t recolor_opa = 0;
  uint32_t recolor = 0;
  if (v.pressed) {
    if (K->pl_mask & 2) want = 1;
    else {
      recolor = 0x000000;
      recolor_opa = 46; /* 18% toward black */
    }
  } else if (v.ghost) {
    if (K->pl_mask & 8) want = 3;
    else {
      recolor = s_sc->theme.bg;
      recolor_opa = 153; /* 60% toward bg */
    }
  } else if (v.active && (K->pl_mask & 4)) {
    want = 2;
  }
  if (UK->plate_img) {
    if (!(UK->ppinned & (1u << want)) && (K->pl_mask & (1u << want)) &&
        make_dsc(K->pl[want], &UK->pdsc[want])) {
      memcpy(UK->pid[want], K->pl[want], 8);
      UK->ppinned |= (uint8_t)(1u << want);
    }
    if (!(UK->ppinned & (1u << want))) {
      want = 0;
      if (!recolor_opa && v.pressed) recolor_opa = 46;
    }
    lv_image_set_src(UK->plate, &UK->pdsc[want]);
    lv_obj_set_style_image_recolor(UK->plate, col(recolor), 0);
    lv_obj_set_style_image_recolor_opa(UK->plate, recolor_opa, 0);
  } else {
    lv_color_t c = col(K->fill);
    if (recolor_opa) c = lv_color_mix(col(recolor), c, recolor_opa);
    lv_obj_set_style_bg_color(UK->plate, c, 0);
  }
  lv_obj_set_style_translate_y(UK->content, v.pressed ? s_sc->theme.press_dy : 0, 0);
  for (int li = 0; li < UK->nl; li++) apply_layer_opa(&UK->L[li], &K->L[li], K, v);
  apply_busy(UK, K, v.busy);
}

static void unpin_key(ui_key_t *UK)
{
  for (int j = 0; j < 4; j++)
    if (UK->ppinned & (1u << j)) s_cfg.asset_unpin(UK->pid[j]);
  UK->ppinned = 0;
  for (int li = 0; li < UK->nl; li++) {
    if (UK->L[li].pinned) s_cfg.asset_unpin(UK->L[li].id);
    UK->L[li].pinned = false;
  }
}

static void destroy_key(ui_key_t *UK)
{
  if (UK->fx_timer) {
    lv_timer_delete(UK->fx_timer);
    UK->fx_timer = NULL;
  }
  for (int li = 0; li < UK->nl; li++) {
    if (UK->L[li].scanning) lv_anim_delete(UK->L[li].obj, scanner_cb);
    if (UK->L[li].obj) lv_anim_delete(UK->L[li].obj, NULL);
  }
  unpin_key(UK);
  if (UK->cell) lv_obj_delete(UK->cell);
  UK->cell = NULL;
  UK->nl = 0;
}

static void build_key(ui_tree_t *t, int ki, const sy_page_t *pg, bool revealed)
{
  ui_key_t *UK = &t->keys[ki];
  const sy_key_t *K = &pg->keys[ki];
  memset(UK, 0, sizeof *UK);
  UK->revealed = revealed;
  lv_obj_t *cell = plain(t->root);
  lv_obj_set_pos(cell, K->r[0], K->r[1]);
  lv_obj_set_size(cell, K->r[2], K->r[3]);
  lv_obj_set_style_bg_color(cell, col(s_sc->theme.bg), 0);
  lv_obj_set_style_bg_opa(cell, LV_OPA_COVER, 0);
  UK->cell = cell;
  /* plate: host asset (cell sized, opaque) or the flat native fallback */
  if ((K->pl_mask & 1) && make_dsc(K->pl[0], &UK->pdsc[0])) {
    memcpy(UK->pid[0], K->pl[0], 8);
    UK->ppinned = 1;
    UK->plate_img = true;
    UK->plate = lv_image_create(cell);
    lv_obj_remove_flag(UK->plate, LV_OBJ_FLAG_CLICKABLE);
    lv_obj_set_pos(UK->plate, 0, 0);
    lv_image_set_src(UK->plate, &UK->pdsc[0]);
  } else {
    if (K->pl_mask & 1) s_st.missing_assets++;
    UK->plate = plain(cell);
    lv_obj_set_pos(UK->plate, K->ins, K->ins);
    lv_obj_set_size(UK->plate, K->r[2] - 2 * K->ins, K->r[3] - 2 * K->ins);
    lv_obj_set_style_radius(UK->plate, K->rad, 0);
    lv_obj_set_style_bg_opa(UK->plate, LV_OPA_COVER, 0);
    lv_obj_set_style_bg_color(UK->plate, col(K->fill), 0);
  }
  UK->content = plain(cell);
  lv_obj_set_pos(UK->content, 0, 0);
  lv_obj_set_size(UK->content, K->r[2], K->r[3]);
  const sy_key_visual_t v = sy_scene_key_visual(s_sc, pg, ki);
  UK->nl = K->nl;
  for (int li = 0; li < K->nl; li++) create_layer(UK, li, K, v);
  apply_state(t, ki, pg);
}

/* ---------------------------------------------------------------- trees */

static void destroy_tree(ui_tree_t *t)
{
  if (t->keys) {
    for (int k = 0; k < t->nkeys; k++) destroy_key(&t->keys[k]);
    lv_free(t->keys);
  }
  if (t->root) lv_obj_delete(t->root);
  if (t->native) {
    s_nat_clock = s_nat_date = s_nat_caption = s_nat_box = NULL;
  }
  memset(t, 0, sizeof *t);
}

static lv_obj_t *new_root(void)
{
  lv_obj_t *r = plain(s_scr);
  lv_obj_set_pos(r, 0, 0);
  lv_obj_set_size(r, W, H);
  if (s_strip) lv_obj_move_foreground(s_strip);
  return r;
}

static void build_tree(ui_tree_t *t, const sy_page_t *pg, bool revealed)
{
  memset(t, 0, sizeof *t);
  t->root = new_root();
  t->p = pg->p;
  t->nkeys = pg->nkeys;
  t->keys = lv_malloc_zeroed(sizeof(ui_key_t) * (pg->nkeys ? pg->nkeys : 1));
  for (int k = 0; k < pg->nkeys; k++) build_key(t, k, pg, revealed);
}

static void set_text_if(lv_obj_t *l, const char *t)
{
  if (l && strcmp(lv_label_get_text(l), t) != 0) lv_label_set_text(l, t);
}

static void update_native(uint32_t now)
{
  if (!s_nat_clock) return;
  char buf[48];
  sy_scene_strftime(s_sc, "%H:%M", buf, sizeof buf);
  set_text_if(s_nat_clock, buf);
  if (s_sc->time_valid) sy_scene_strftime(s_sc, "%a %e %b", buf, sizeof buf);
  else buf[0] = '\0';
  set_text_if(s_nat_date, buf);
  const char *cap = s_sc->ever_session ? "Disconnected"
                                       : (s_cfg.waiting_text ? s_cfg.waiting_text : "");
  if (s_sc->mode == SY_MODE_LIVE || s_sc->mode == SY_MODE_STALE) cap = "Connected";
  if (s_sc->mode == SY_MODE_HOST_SLEEP) cap = s_sc->caption[0] ? s_sc->caption : "Host asleep";
  set_text_if(s_nat_caption, cap);
  /* idle clock drift: 1 px every 5 s inside a 24 x 24 box */
  if (now - s_drift_at >= 5000) {
    s_drift_at = now;
    s_drift = (s_drift + 1) % 96;
    const int d = s_drift % 48, x = d < 24 ? d : 47 - d, y = (s_drift / 4) % 24;
    lv_obj_set_pos(s_nat_box, x - 12, y - 12);
  }
}

static void build_native(ui_tree_t *t)
{
  memset(t, 0, sizeof *t);
  t->native = true;
  t->root = new_root();
  lv_obj_set_style_bg_color(t->root, col(s_sc->theme.bg), 0);
  lv_obj_set_style_bg_opa(t->root, LV_OPA_COVER, 0);
  s_nat_box = plain(t->root);
  lv_obj_set_size(s_nat_box, W, H);
  s_nat_clock = lv_label_create(s_nat_box);
  lv_obj_set_style_text_font(s_nat_clock, &sy_font_num112, 0);
  lv_obj_set_style_text_color(s_nat_clock, col(0xEEF0F3), 0);
  lv_obj_align(s_nat_clock, LV_ALIGN_CENTER, 0, -40);
  s_nat_date = lv_label_create(s_nat_box);
  lv_obj_set_style_text_font(s_nat_date, &sy_font_ui18, 0);
  lv_obj_set_style_text_color(s_nat_date, col(s_sc->theme.strip_dim), 0);
  lv_obj_align(s_nat_date, LV_ALIGN_CENTER, 0, 40);
  s_nat_caption = lv_label_create(s_nat_box);
  lv_obj_set_style_text_font(s_nat_caption, &sy_font_ui16, 0);
  lv_obj_set_style_text_color(s_nat_caption, col(s_sc->theme.strip_dim), 0);
  lv_obj_align(s_nat_caption, LV_ALIGN_CENTER, 0, 80);
  s_drift_at = 0;
  update_native(0);
}

/* ---------------------------------------------------------------- strip */

static void strip_create(void)
{
  s_strip = plain(s_scr);
  lv_obj_set_pos(s_strip, 0, 0);
  lv_obj_set_size(s_strip, W, STRIP_H);
  lv_obj_set_style_bg_opa(s_strip, LV_OPA_COVER, 0);
  lv_obj_t *hair = plain(s_strip);
  lv_obj_set_pos(hair, 0, STRIP_H - 1);
  lv_obj_set_size(hair, W, 1);
  lv_obj_set_style_bg_color(hair, lv_color_white(), 0);
  lv_obj_set_style_bg_opa(hair, 13, 0);
  s_strip_dot = plain(s_strip);
  lv_obj_set_pos(s_strip_dot, 12, 10);
  lv_obj_set_size(s_strip_dot, 8, 8);
  lv_obj_set_style_radius(s_strip_dot, 4, 0);
  lv_obj_set_style_bg_opa(s_strip_dot, LV_OPA_COVER, 0);
  s_strip_title = lv_label_create(s_strip);
  lv_obj_set_style_text_font(s_strip_title, &sy_font_ui16, 0);
  lv_label_set_long_mode(s_strip_title, LV_LABEL_LONG_MODE_DOTS);
  lv_obj_set_width(s_strip_title, 150);
  lv_obj_align(s_strip_title, LV_ALIGN_LEFT_MID, 28, 0);
  for (int i = 0; i < SY_SC_ORDER_MAX; i++) {
    s_strip_dots[i] = plain(s_strip);
    lv_obj_set_style_radius(s_strip_dots[i], 3, 0);
    lv_obj_set_style_bg_opa(s_strip_dots[i], LV_OPA_COVER, 0);
    lv_obj_add_flag(s_strip_dots[i], LV_OBJ_FLAG_HIDDEN);
  }
  s_strip_clock = lv_label_create(s_strip);
  lv_obj_set_style_text_font(s_strip_clock, &sy_font_ui16, 0);
  lv_obj_set_style_text_align(s_strip_clock, LV_TEXT_ALIGN_RIGHT, 0);
  lv_obj_set_width(s_strip_clock, 80);
  lv_obj_set_pos(s_strip_clock, 452 - 80, 5);
  lv_label_set_text(s_strip_clock, "");
  s_strip_link = plain(s_strip);
  lv_obj_set_pos(s_strip_link, 462, 11);
  lv_obj_set_size(s_strip_link, 6, 6);
  lv_obj_set_style_radius(s_strip_link, 3, 0);
}

static void strip_update(void)
{
  const sy_theme_t *th = &s_sc->theme;
  const sy_page_t *pg = sy_scene_shown(s_sc);
  const bool show = s_cur.native || !pg || pg->strip;
  if (show) lv_obj_remove_flag(s_strip, LV_OBJ_FLAG_HIDDEN);
  else lv_obj_add_flag(s_strip, LV_OBJ_FLAG_HIDDEN);
  lv_obj_move_foreground(s_strip);
  lv_obj_set_style_bg_color(s_strip, col(th->strip_bg), 0);
  lv_obj_set_style_bg_color(s_strip_dot, col(pg && pg->has_tone ? pg->tone : th->accent), 0);
  const uint8_t m = s_sc->mode;
  const char *title = pg ? (pg->title[0] ? pg->title : "") : "streamy";
  if (m == SY_MODE_GONE || m == SY_MODE_OFFLINE) title = "Disconnected";
  if (m == SY_MODE_HOST_SLEEP) title = s_sc->caption[0] ? s_sc->caption : "Host asleep";
  if (m == SY_MODE_HOST_LOCK) title = s_sc->caption[0] ? s_sc->caption : "Locked";
  if (m == SY_MODE_RESTORE && !pg) title = "streamy";
  lv_label_set_text(s_strip_title, title);
  lv_obj_set_style_text_color(s_strip_title, col(th->strip_dim), 0);
  /* page dots */
  int at = -1;
  for (int i = 0; i < s_sc->norder; i++)
    if (pg && s_sc->order[i] == pg->p) at = i;
  const int n = s_sc->norder > 1 ? s_sc->norder : 0;
  int total = 0;
  for (int i = 0; i < n; i++) total += (i == at ? 14 : 5) + (i ? 7 : 0);
  int x = (W - total) / 2;
  for (int i = 0; i < SY_SC_ORDER_MAX; i++) {
    lv_obj_t *d = s_strip_dots[i];
    if (i >= n) {
      lv_obj_add_flag(d, LV_OBJ_FLAG_HIDDEN);
      continue;
    }
    const int w = i == at ? 14 : 5;
    lv_obj_remove_flag(d, LV_OBJ_FLAG_HIDDEN);
    lv_obj_set_pos(d, x, 12);
    lv_obj_set_size(d, w, 5);
    lv_obj_set_style_bg_color(d, col(i == at ? th->strip_fg : th->mute), 0);
    x += w + 7;
  }
  /* clock */
  char buf[16] = "";
  if (s_sc->time_valid) sy_scene_strftime(s_sc, "%H:%M", buf, sizeof buf);
  if (strcmp(buf, s_strip_clock_txt) != 0) {
    snprintf(s_strip_clock_txt, sizeof s_strip_clock_txt, "%s", buf);
    lv_label_set_text(s_strip_clock, buf);
  }
  lv_obj_set_style_text_color(s_strip_clock, col(th->strip_fg), 0);
  /* link dot: ok live, warn stale or busy, hollow dim ring when away */
  const bool live = m == SY_MODE_LIVE && s_sc->host_state != SY_HOST_BUSY;
  const bool amber = m == SY_MODE_STALE || (m == SY_MODE_LIVE && s_sc->host_state == SY_HOST_BUSY);
  if (live || amber) {
    lv_obj_set_style_bg_opa(s_strip_link, LV_OPA_COVER, 0);
    lv_obj_set_style_bg_color(s_strip_link, col(live ? th->ok : th->warn), 0);
    lv_obj_set_style_border_width(s_strip_link, 0, 0);
  } else {
    lv_obj_set_style_bg_opa(s_strip_link, LV_OPA_TRANSP, 0);
    lv_obj_set_style_border_width(s_strip_link, 1, 0);
    lv_obj_set_style_border_color(s_strip_link, col(th->strip_dim), 0);
    lv_obj_set_style_border_opa(s_strip_link, LV_OPA_COVER, 0);
  }
}

/* ---------------------------------------------------------------- cascade */

static uint32_t now_ms(void) { return lv_tick_get(); }

static void finish_cascade(void)
{
  if (!s_cas.running) return;
  const sy_page_t *pg = sy_scene_page(s_sc, s_cur.p);
  for (int i = 0; i < s_cur.nkeys; i++) {
    s_cur.keys[i].revealed = true;
    if (pg) apply_state(&s_cur, i, pg);
  }
  if (s_cas.timer) lv_timer_delete(s_cas.timer);
  s_cas.timer = NULL;
  destroy_tree(&s_old);
  s_cas.running = false;
  s_st.last_frames = s_cas.frames;
  s_st.last_ms = now_ms() - s_cas.t0;
  send_reply_show(s_cas.req_id, s_cas.frames, s_st.last_ms);
}

static void cascade_tick(lv_timer_t *tm)
{
  (void)tm;
  const sy_page_t *pg = sy_scene_page(s_sc, s_cur.p);
  if (!pg || s_cas.at >= s_cas.n) {
    finish_cascade();
    return;
  }
  uint32_t budget = s_sc->theme.px_budget;
  if (s_cfg.px_budget && s_cfg.px_budget < budget) budget = s_cfg.px_budget;
  uint32_t px = 0;
  const uint8_t g = s_cas.group[s_cas.order[s_cas.at]];
  while (s_cas.at < s_cas.n) {
    const int ki = s_cas.order[s_cas.at];
    if (s_cas.group[ki] != g) break;
    const uint32_t a = (uint32_t)pg->keys[ki].r[2] * (uint32_t)pg->keys[ki].r[3];
    if (px > 0 && px + a > budget) break;
    px += a;
    s_cur.keys[ki].revealed = true;
    apply_state(&s_cur, ki, pg);
    s_cas.at++;
  }
  s_cas.frames++;
  if (s_cas.at >= s_cas.n) finish_cascade();
}

static int rank_of(const int16_t *vals, int n, int16_t v)
{
  int r = 0;
  for (int i = 0; i < n; i++) {
    bool seen = false;
    for (int j = 0; j < i; j++) seen |= vals[j] == vals[i];
    if (!seen && vals[i] < v) r++;
  }
  return r;
}

static void start_cascade(const sy_page_t *pg, const sy_page_t *old_pg, uint8_t dir,
                          uint32_t req_id)
{
  int16_t xs[SY_SC_MAX_KEYS], ys[SY_SC_MAX_KEYS];
  for (int i = 0; i < pg->nkeys; i++) {
    xs[i] = pg->keys[i].r[0];
    ys[i] = pg->keys[i].r[1];
  }
  int maxc = 0;
  for (int i = 0; i < pg->nkeys; i++) {
    const int c = rank_of(xs, pg->nkeys, xs[i]);
    if (c > maxc) maxc = c;
  }
  for (int i = 0; i < pg->nkeys; i++) {
    const sy_key_t *K = &pg->keys[i];
    const int c = rank_of(xs, pg->nkeys, xs[i]), r = rank_of(ys, pg->nkeys, ys[i]);
    int gr = dir == SY_TRDIR_FROM_LEFT ? c : dir == SY_TRDIR_FROM_RIGHT ? maxc - c : c + r;
    /* keys with the same face at the same rect as before are revealed last */
    if (old_pg && K->h) {
      for (int j = 0; j < old_pg->nkeys; j++) {
        const sy_key_t *O = &old_pg->keys[j];
        if (O->h == K->h && memcmp(O->r, K->r, sizeof K->r) == 0) gr = 200;
      }
    }
    s_cas.group[i] = (uint8_t)gr;
    s_cas.order[i] = (uint8_t)i;
  }
  /* stable sort by group */
  for (int i = 1; i < pg->nkeys; i++) {
    const uint8_t v = s_cas.order[i];
    int j = i - 1;
    while (j >= 0 && s_cas.group[s_cas.order[j]] > s_cas.group[v]) {
      s_cas.order[j + 1] = s_cas.order[j];
      j--;
    }
    s_cas.order[j + 1] = v;
  }
  s_cas.n = pg->nkeys;
  s_cas.at = 0;
  s_cas.frames = 0;
  s_cas.req_id = req_id;
  s_cas.t0 = now_ms();
  s_cas.running = true;
  s_cas.timer = lv_timer_create(cascade_tick, FRAME_MS, NULL);
  cascade_tick(s_cas.timer); /* the first group appears in the very next frame */
}

static void show_page(uint16_t p, uint8_t tr, uint8_t dir, uint32_t req_id)
{
  finish_cascade();
  const sy_page_t *pg = sy_scene_page(s_sc, p);
  if (!pg) {
    send_reply_show(req_id, 0, 0);
    return;
  }
  s_st.shows++;
  const sy_page_t *old_pg = (!s_cur.native && s_cur.root) ? sy_scene_page(s_sc, s_cur.p) : NULL;
  const bool cascade = tr == SY_TR_CASCADE && s_cur.root && pg->nkeys > 0;
  s_old = s_cur;
  build_tree(&s_cur, pg, !cascade);
  if (cascade) {
    start_cascade(pg, old_pg && old_pg->p != pg->p ? old_pg : NULL, dir, req_id);
  } else {
    destroy_tree(&s_old);
    s_st.last_frames = 1;
    s_st.last_ms = 0;
    send_reply_show(req_id, 1, 0);
  }
  strip_update();
}

/* ---------------------------------------------------------------- fx and toast */

static void ring_create(ui_key_t *UK, const sy_key_t *K, uint32_t color)
{
  if (!UK->ring) {
    UK->ring = plain(UK->cell);
    lv_obj_set_pos(UK->ring, K->ins, K->ins);
    lv_obj_set_size(UK->ring, K->r[2] - 2 * K->ins, K->r[3] - 2 * K->ins);
    lv_obj_set_style_radius(UK->ring, K->rad, 0);
    lv_obj_set_style_border_width(UK->ring, 2, 0);
  }
  lv_obj_set_style_border_color(UK->ring, col(color), 0);
  lv_obj_set_style_border_opa(UK->ring, LV_OPA_COVER, 0);
  lv_obj_remove_flag(UK->ring, LV_OBJ_FLAG_HIDDEN);
}

static void fx_end(ui_key_t *UK)
{
  if (UK->fx_timer) lv_timer_delete(UK->fx_timer);
  UK->fx_timer = NULL;
  if (UK->ring) lv_obj_delete(UK->ring);
  UK->ring = NULL;
  if (UK->content) lv_obj_set_style_translate_x(UK->content, 0, 0);
}

static void fx_tick(lv_timer_t *tm)
{
  ui_key_t *UK = lv_timer_get_user_data(tm);
  const uint8_t s = UK->fx_step++;
  switch (UK->fx_kind) {
    case SY_FX_OK:
    case SY_FX_WARN:
      if (s >= 8) {
        fx_end(UK);
        return;
      }
      lv_obj_set_style_border_opa(UK->ring, (lv_opa_t)(255 - (s + 1) * 255 / 8), 0);
      return;
    case SY_FX_ERR:
    case SY_FX_DENY: {
      static const char PAT[] = "11100111";
      if (s >= 8) {
        fx_end(UK);
        return;
      }
      if (PAT[s] == '1') lv_obj_remove_flag(UK->ring, LV_OBJ_FLAG_HIDDEN);
      else lv_obj_add_flag(UK->ring, LV_OBJ_FLAG_HIDDEN);
      lv_obj_set_style_translate_x(UK->content, s < 3 ? -3 : s < 5 ? 0 : 3, 0);
      return;
    }
    default: { /* pulse: 3 pulses, then gone */
      static const char PAT[] = "1110011100111";
      if (s >= sizeof PAT - 1) {
        fx_end(UK);
        return;
      }
      if (PAT[s] == '1') lv_obj_remove_flag(UK->ring, LV_OBJ_FLAG_HIDDEN);
      else lv_obj_add_flag(UK->ring, LV_OBJ_FLAG_HIDDEN);
      return;
    }
  }
}

static void start_fx(uint16_t p, uint8_t ki, uint8_t kind)
{
  if (s_cur.native || s_cur.p != p || ki >= s_cur.nkeys) return;
  const sy_page_t *pg = sy_scene_page(s_sc, p);
  if (!pg) return;
  ui_key_t *UK = &s_cur.keys[ki];
  const sy_key_t *K = &pg->keys[ki];
  if (!UK->cell) return;
  fx_end(UK);
  const sy_theme_t *th = &s_sc->theme;
  uint32_t c = th->ok;
  if (kind == SY_FX_WARN) c = th->warn;
  else if (kind == SY_FX_ERR || kind == SY_FX_DENY) c = th->err;
  else if (kind == SY_FX_PULSE) {
    c = pg->has_tone ? pg->tone : th->accent;
    for (int li = 0; li < K->nl; li++)
      if (K->L[li].i == K->pipe) c = K->L[li].c;
  }
  ring_create(UK, K, c);
  UK->fx_kind = kind;
  UK->fx_step = 0;
  UK->fx_timer = lv_timer_create(fx_tick, FRAME_MS, UK);
  s_st.fx++;
  if (kind == SY_FX_ERR || kind == SY_FX_DENY) lv_obj_set_style_translate_x(UK->content, -3, 0);
}

static void toast_end(lv_timer_t *tm)
{
  (void)tm;
  if (s_toast) lv_obj_delete(s_toast);
  s_toast = NULL;
  if (s_toast_timer) lv_timer_delete(s_toast_timer);
  s_toast_timer = NULL;
}

static void show_toast(const char *text, uint8_t kind, uint16_t ms)
{
  toast_end(NULL);
  const sy_theme_t *th = &s_sc->theme;
  s_toast = plain(lv_layer_top());
  lv_obj_set_style_bg_color(s_toast, col(0x1C1F25), 0);
  lv_obj_set_style_bg_opa(s_toast, LV_OPA_COVER, 0);
  lv_obj_set_style_radius(s_toast, 18, 0);
  lv_obj_set_style_border_width(s_toast, 1, 0);
  const uint32_t bc = kind == SY_TOAST_OK ? th->ok : kind == SY_TOAST_WARN ? th->warn
                    : kind == SY_TOAST_ERR ? th->err : th->strip_dim;
  lv_obj_set_style_border_color(s_toast, col(bc), 0);
  lv_obj_set_style_pad_hor(s_toast, 16, 0);
  lv_obj_set_style_pad_ver(s_toast, 8, 0);
  lv_obj_set_size(s_toast, LV_SIZE_CONTENT, LV_SIZE_CONTENT);
  lv_obj_t *l = lv_label_create(s_toast);
  lv_obj_set_style_text_font(l, &sy_font_ui16, 0);
  lv_obj_set_style_text_color(l, col(0xEEF0F3), 0);
  lv_label_set_text(l, text);
  lv_obj_align(s_toast, LV_ALIGN_BOTTOM_MID, 0, -16);
  s_toast_timer = lv_timer_create(toast_end, ms, NULL);
  lv_timer_set_repeat_count(s_toast_timer, 1);
}

/* ---------------------------------------------------------------- sources */

static void refresh_sources(uint8_t which)
{
  if (s_cur.native) {
    if (which == 1) update_native(now_ms());
    return;
  }
  const sy_page_t *pg = sy_scene_page(s_sc, s_cur.p);
  if (!pg) return;
  for (int k = 0; k < s_cur.nkeys && k < pg->nkeys; k++) {
    const sy_key_t *K = &pg->keys[k];
    ui_key_t *UK = &s_cur.keys[k];
    for (int li = 0; li < UK->nl && li < K->nl; li++) {
      const sy_layer_t *L = &K->L[li];
      if (!L->src_id || !UK->L[li].obj) continue;
      if (which == 1 && L->y == SY_LAYER_TXT) {
        char buf[SY_SC_TXT_MAX + 32];
        sy_scene_layer_text(s_sc, L, buf, sizeof buf);
        if (strcmp(lv_label_get_text(UK->L[li].obj), buf) != 0) lv_label_set_text(UK->L[li].obj, buf);
      } else if (which == 4 && L->y == SY_LAYER_ARC) {
        lv_arc_set_value(UK->L[li].obj, sy_scene_layer_value(s_sc, L));
      } else if (which == 4 && L->y == SY_LAYER_BAR) {
        lv_bar_set_value(UK->L[li].obj, sy_scene_layer_value(s_sc, L), LV_ANIM_OFF);
      }
    }
  }
}

/* ---------------------------------------------------------------- effects */

static void rebuild_key(uint16_t p, uint8_t ki)
{
  if (s_cur.native || s_cur.p != p || ki >= s_cur.nkeys) return;
  const sy_page_t *pg = sy_scene_page(s_sc, p);
  if (!pg || ki >= pg->nkeys) return;
  ui_key_t *UK = &s_cur.keys[ki];
  const bool rev = UK->revealed;
  /* keep z-order: remember the index of the old cell under the root */
  const int32_t idx = UK->cell ? lv_obj_get_index(UK->cell) : -1;
  destroy_key(UK);
  build_key(&s_cur, ki, pg, rev);
  if (idx >= 0) lv_obj_move_to_index(UK->cell, idx);
  s_st.rebuilds++;
}

static void update_layer(uint16_t p, uint8_t ki, uint8_t li)
{
  if (s_cur.native || s_cur.p != p || ki >= s_cur.nkeys) return;
  const sy_page_t *pg = sy_scene_page(s_sc, p);
  if (!pg || ki >= pg->nkeys) return;
  ui_key_t *UK = &s_cur.keys[ki];
  const sy_key_t *K = &pg->keys[ki];
  if (li >= UK->nl || li >= K->nl || UK->L[li].y != K->L[li].y) {
    rebuild_key(p, ki);
    return;
  }
  apply_layer(UK, li, K, sy_scene_key_visual(s_sc, pg, ki), false);
}

void sy_ui_run_effects(uint32_t now)
{
  sy_effect_t e;
  int budget = 64;
  while (budget-- > 0 && sy_scene_next_effect(s_sc, &e)) {
    switch (e.kind) {
      case SY_EFF_SHOW_PAGE: show_page(e.p, e.a, e.b, e.req_id); break;
      case SY_EFF_SHOW_NATIVE:
        finish_cascade();
        destroy_tree(&s_cur);
        build_native(&s_cur);
        strip_update();
        break;
      case SY_EFF_REBUILD_KEY: rebuild_key(e.p, e.k); break;
      case SY_EFF_UPDATE_LAYER: update_layer(e.p, e.k, e.i); break;
      case SY_EFF_KEY_STATE: {
        const sy_page_t *pg = sy_scene_page(s_sc, e.p);
        if (pg && !s_cur.native && s_cur.p == e.p && e.k < s_cur.nkeys && e.k < pg->nkeys) {
          apply_state(&s_cur, e.k, pg);
        }
        break;
      }
      case SY_EFF_ALL_KEYS: {
        const sy_page_t *pg = sy_scene_page(s_sc, s_cur.p);
        if (pg && !s_cur.native)
          for (int k = 0; k < s_cur.nkeys && k < pg->nkeys; k++) apply_state(&s_cur, k, pg);
        break;
      }
      case SY_EFF_FX: start_fx(e.p, e.k, e.a); break;
      case SY_EFF_TOAST: show_toast((const char *)e.data, e.a, e.ms); break;
      case SY_EFF_STRIP: strip_update(); break;
      case SY_EFF_BACKLIGHT:
        if (s_cfg.backlight) s_cfg.backlight((uint8_t)e.level, e.ms);
        break;
      case SY_EFF_EMIT:
        if (s_cfg.send) s_cfg.send(e.data, e.len);
        break;
      case SY_EFF_SOURCES: refresh_sources(e.a); break;
      case SY_EFF_SETTINGS:
        if (s_cfg.settings_changed) s_cfg.settings_changed(&s_sc->set);
        break;
    }
  }
  if (s_cur.native) update_native(now);
}

void sy_ui_init(lv_display_t *disp, sy_scene_t *scene, const sy_ui_cfg_t *cfg)
{
  (void)disp;
  s_sc = scene;
  s_cfg = *cfg;
  s_scr = lv_obj_create(NULL);
  lv_obj_remove_style_all(s_scr);
  lv_obj_set_style_bg_color(s_scr, col(scene->theme.bg), 0);
  lv_obj_set_style_bg_opa(s_scr, LV_OPA_COVER, 0);
  lv_obj_remove_flag(s_scr, LV_OBJ_FLAG_SCROLLABLE);
  strip_create();
  lv_screen_load(s_scr);
}

bool sy_ui_transition_running(void) { return s_cas.running; }

void sy_ui_get_stats(sy_ui_stats_t *out) { *out = s_st; }

bool sy_ui_key_rect(uint8_t k, int16_t r[4])
{
  const sy_page_t *pg = sy_scene_shown(s_sc);
  if (!pg) return false;
  for (int i = 0; i < pg->nkeys; i++) {
    if (pg->keys[i].k == k) {
      memcpy(r, pg->keys[i].r, sizeof pg->keys[i].r);
      return true;
    }
  }
  return false;
}
