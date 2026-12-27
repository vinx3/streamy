/* sy_scene entry points: message dispatch, touch and gestures, ticks, effects, events. */
#include <stdio.h>
#include <string.h>

#include "scene_int.h"

/* ---------------------------------------------------------------- effects and events */

void sc_push(sy_scene_t *s, const sy_effect_t *e)
{
  if (s->en >= SY_SC_EFFECTS) {
    s->eff_dropped++;
    return;
  }
  s->eff[(s->eh + s->en) % SY_SC_EFFECTS] = *e;
  s->en++;
}

void sc_push_simple(sy_scene_t *s, sy_effect_kind_t kind, uint16_t p, uint8_t k, uint8_t i,
                    uint8_t a)
{
  sy_effect_t e;
  memset(&e, 0, sizeof e);
  e.kind = kind;
  e.p = p;
  e.k = k;
  e.i = i;
  e.a = a;
  sc_push(s, &e);
}

bool sy_scene_next_effect(sy_scene_t *s, sy_effect_t *e)
{
  if (s->en == 0) return false;
  *e = s->eff[s->eh];
  s->eh = (uint8_t)((s->eh + 1) % SY_SC_EFFECTS);
  s->en--;
  return true;
}

bool sc_can_emit(const sy_scene_t *s) { return s->session && s->hello_done; }

void sc_emit(sy_scene_t *s, uint32_t type, const uint8_t *body, size_t n)
{
  if (!sc_can_emit(s)) return;
  sy_effect_t e;
  memset(&e, 0, sizeof e);
  e.kind = SY_EFF_EMIT;
  sy_cbor_wr_t w;
  sy_cbw_init(&w, e.data, sizeof e.data);
  sy_msg_begin(&w, type, 0);
  if (w.len + n > sizeof e.data) return;
  memcpy(e.data + w.len, body, n);
  e.len = (uint8_t)(w.len + n);
  sc_push(s, &e);
}

void sc_emit_page(sy_scene_t *s, uint16_t p, uint8_t cause)
{
  const sy_page_t *pg = sy_scene_page(s, p);
  uint8_t b[24];
  sy_cbor_wr_t w;
  sy_cbw_init(&w, b, sizeof b);
  sy_cbw_map(&w, 3);
  sy_cbw_kuint(&w, SY_K_P, p);
  sy_cbw_kuint(&w, SY_K_REV, pg ? pg->rev : 0);
  sy_cbw_kuint(&w, SY_K_E, cause);
  sc_emit(s, SY_T_EV_PAGE, b, w.len);
}

void sc_emit_state(sy_scene_t *s)
{
  uint8_t b[16];
  sy_cbor_wr_t w;
  sy_cbw_init(&w, b, sizeof b);
  sy_cbw_map(&w, 3);
  sy_cbw_kuint(&w, SY_K_E, s->mode);
  sy_cbw_kuint(&w, SY_K_V, s->bl_state);
  sy_cbw_kuint(&w, SY_K_BRI, s->set.bri);
  sc_emit(s, SY_T_EV_STATE, b, w.len);
}

void sc_emit_warn(sy_scene_t *s, uint8_t e, uint16_t p, int k, int i)
{
  uint8_t b[24];
  sy_cbor_wr_t w;
  sy_cbw_init(&w, b, sizeof b);
  sy_cbw_map(&w, 2 + (k >= 0) + (i >= 0));
  sy_cbw_kuint(&w, SY_K_E, e);
  sy_cbw_kuint(&w, SY_K_P, p);
  if (k >= 0) sy_cbw_kuint(&w, SY_K_K, (uint64_t)k);
  if (i >= 0) sy_cbw_kuint(&w, SY_K_I, (uint64_t)i);
  sc_emit(s, SY_T_EV_WARN, b, w.len);
}

void sc_emit_need_page(sy_scene_t *s, uint16_t p)
{
  uint8_t b[8];
  sy_cbor_wr_t w;
  sy_cbw_init(&w, b, sizeof b);
  sy_cbw_map(&w, 1);
  sy_cbw_kuint(&w, SY_K_P, p);
  sc_emit(s, SY_T_EV_NEED, b, w.len);
}

int sc_emit_need_assets(sy_scene_t *s, const sy_page_t *pg)
{
  static uint8_t ids[64][8];
  if (!sc_can_emit(s) || !s->cfg.asset_has) return 0;
  const int n = sc_missing_assets(s, pg, ids, 64);
  for (int at = 0; at < n; at += SC_NEED_PER_EVENT) {
    const int m = n - at < SC_NEED_PER_EVENT ? n - at : SC_NEED_PER_EVENT;
    uint8_t b[8 + SC_NEED_PER_EVENT * 9];
    sy_cbor_wr_t w;
    sy_cbw_init(&w, b, sizeof b);
    sy_cbw_map(&w, 1);
    sy_cbw_uint(&w, SY_K_N);
    sy_cbw_array(&w, (size_t)m);
    for (int i = 0; i < m; i++) sy_cbw_bstr(&w, ids[at + i], 8);
    sc_emit(s, SY_T_EV_NEED, b, w.len);
  }
  return n;
}

static void emit_key(sy_scene_t *s, const sy_key_t *K, uint8_t e, uint32_t held)
{
  uint8_t b[32];
  sy_cbor_wr_t w;
  sy_cbw_init(&w, b, sizeof b);
  sy_cbw_map(&w, 5);
  sy_cbw_kuint(&w, SY_K_P, s->shown);
  sy_cbw_kuint(&w, SY_K_K, K->k);
  sy_cbw_kuint(&w, SY_K_E, e);
  sy_cbw_kuint(&w, SY_K_MS, held);
  sy_cbw_kuint(&w, SY_K_UP_MS, s->now);
  sc_emit(s, SY_T_EV_KEY, b, w.len);
}

/* ---------------------------------------------------------------- init and settings */

static void theme_defaults(sy_theme_t *t)
{
  memset(t, 0, sizeof *t);
  t->bg = 0x050608;
  t->strip_bg = 0x050608;
  t->strip_fg = 0xEEF0F3;
  t->strip_dim = 0xA0A5AC;
  t->mute = 0x5E646B;
  t->ok = 0x5EDB81;
  t->warn = 0xF4BF3F;
  t->err = 0xFC5855;
  t->accent = 0x83C1FF;
  t->press_dy = 2;
  t->ghost_opa = 102;
  t->flash_ms = 212;
  t->hold_ms = 80;
  t->px_budget = 72480;
  t->tr = SY_TR_CASCADE;
}

void sy_scene_init(sy_scene_t *s, const sy_scene_cfg_t *cfg, const sy_settings_t *set,
                   uint32_t now_ms)
{
  memset(s, 0, sizeof *s);
  s->cfg = *cfg;
  theme_defaults(&s->theme);
  s->set = *set;
  if (s->set.gone_ms < 10000) s->set.gone_ms = 20000;
  s->now = now_ms;
  s->boot_ms = now_ms;
  s->last_touch = now_ms;
  s->mode = SY_MODE_RESTORE;
  s->bl_state = SY_BL_ON;
  s->pressed = -1;
  s->native_shown = true;
  sy_gesture_init(&s->gest, s->theme.hold_ms);
  s->gest.home = s->set.home_gesture;
  s->gest.up = s->set.up_gesture;
  sc_push_simple(s, SY_EFF_SHOW_NATIVE, 0, 0, 0, 0);
}

void sy_scene_set_settings(sy_scene_t *s, const sy_settings_t *set)
{
  const uint8_t old_bri = s->set.bri;
  s->set = *set;
  s->gest.home = s->set.home_gesture;
  s->gest.up = s->set.up_gesture;
  if (s->set.gone_ms < 10000) s->set.gone_ms = 10000;
  if (s->bl_state == SY_BL_ON && s->set.bri != old_bri) {
    sc_backlight(s, s->set.bri, s->set.fade_ms, SY_BL_ON);
    sc_emit_state(s);
  }
  sc_push_simple(s, SY_EFF_SOURCES, 0, 0, 0, 1);
}

void sy_scene_link(sy_scene_t *s, bool session, uint32_t last_rx_ms)
{
  s->session = session;
  if (session) {
    s->ever_session = true;
    s->last_rx = last_rx_ms;
  }
}

void sy_scene_session_start(sy_scene_t *s)
{
  s->hello_done = false;
  s->host_state = SY_HOST_LIVE;
  s->ever_session = true;
  s->session = true;
  s->last_rx = s->now;
}

void sy_scene_hello_done(sy_scene_t *s, uint8_t host_state)
{
  s->hello_done = true;
  s->host_state = host_state ? host_state : SY_HOST_LIVE;
  sc_push_simple(s, SY_EFF_STRIP, 0, 0, 0, 0);
  sc_emit_state(s);
  for (int x = 0; x < SY_SC_MAX_TIMERS; x++) s->timers[x].done_pending = false;
}

/* ---------------------------------------------------------------- queries */

sy_key_visual_t sy_scene_key_visual(const sy_scene_t *s, const sy_page_t *pg, int ki)
{
  sy_key_visual_t v = {0};
  const sy_key_t *K = &pg->keys[ki];
  const bool shown = !s->native_shown && pg->p == s->shown;
  v.pressed = shown && s->pressed == ki;
  v.active = (K->st & SY_KST_ACTIVE) != 0;
  v.busy = (K->st & SY_KST_BUSY) != 0;
  v.hidden = (K->st & SY_KST_HIDDEN) != 0;
  const bool away = sc_mode_ghosts(s->mode);
  if (away && K->off == SY_OFF_HIDE) v.hidden = true;
  v.ghost = (away && K->off == SY_OFF_GHOST) || (K->st & SY_KST_DISABLED);
  return v;
}

void sy_scene_write_info(const sy_scene_t *s, sy_cbor_wr_t *w)
{
  int np = 0;
  for (int i = 0; i < SY_SC_MAX_PAGES; i++) np += s->pages[i] != NULL;
  sy_cbw_map(w, 5);
  sy_cbw_kuint(w, SY_K_THEME_REV, s->theme.rev);
  sy_cbw_kuint(w, SY_K_SHOWN, s->native_shown ? 0 : s->shown);
  sy_cbw_uint(w, SY_K_PAGE_REVS);
  sy_cbw_array(w, (size_t)np);
  for (int i = 0; i < SY_SC_MAX_PAGES; i++) {
    if (!s->pages[i]) continue;
    sy_cbw_array(w, 2);
    sy_cbw_uint(w, s->pages[i]->p);
    sy_cbw_uint(w, s->pages[i]->rev);
  }
  sy_cbw_kbool(w, SY_K_TIME_VALID, s->time_valid);
  int nt = 0;
  for (int x = 0; x < SY_SC_MAX_TIMERS; x++) nt += s->timers[x].set;
  sy_cbw_uint(w, SY_K_TIMER_STATE);
  sy_cbw_array(w, (size_t)nt);
  for (int x = 0; x < SY_SC_MAX_TIMERS; x++) {
    const sy_timer_t *t = &s->timers[x];
    if (!t->set) continue;
    sy_cbw_array(w, 5);
    sy_cbw_uint(w, (uint64_t)x);
    sy_cbw_bool(w, t->run);
    sy_cbw_uint(w, sy_scene_timer_remaining(s, x));
    sy_cbw_uint(w, t->dur_ms);
    if (t->done_epoch) sy_cbw_uint(w, (uint64_t)t->done_epoch);
    else sy_cbw_null(w);
  }
}

void sy_scene_asset_ready(sy_scene_t *s, const uint8_t id[8])
{
  const sy_page_t *pg = sy_scene_shown(s);
  if (!pg) return;
  for (int k = 0; k < pg->nkeys; k++) {
    const sy_key_t *K = &pg->keys[k];
    bool uses = K->has_ring && memcmp(K->ring, id, 8) == 0;
    for (int j = 0; j < 4 && !uses; j++)
      uses = (K->pl_mask & (1u << j)) && memcmp(K->pl[j], id, 8) == 0;
    for (int l = 0; l < K->nl && !uses; l++)
      uses = K->L[l].y == SY_LAYER_IMG && K->L[l].has_a && memcmp(K->L[l].a, id, 8) == 0;
    if (uses) sc_push_simple(s, SY_EFF_REBUILD_KEY, pg->p, (uint8_t)k, 0, 0);
  }
}

/* ---------------------------------------------------------------- messages */

static int theme_set(sy_scene_t *s, const uint8_t *body, size_t n)
{
  sy_cbor_rd_t r;
  sy_cbor_rd_init(&r, body, n);
  size_t mn;
  if (!sy_cbor_map(&r, &mn)) return SY_ERR_BAD_ARG;
  sy_theme_t t = s->theme;
  for (size_t e = 0; e < mn && !r.err; e++) {
    uint64_t key;
    int64_t v;
    if (!sy_cbor_uint(&r, &key)) return SY_ERR_BAD_ARG;
    uint32_t *col = NULL;
    switch (key) {
      case SY_K_BG: col = &t.bg; break;
      case SY_K_STRIP_BG: col = &t.strip_bg; break;
      case SY_K_STRIP_FG: col = &t.strip_fg; break;
      case SY_K_STRIP_DIM: col = &t.strip_dim; break;
      case SY_K_MUTE: col = &t.mute; break;
      case SY_K_OK: col = &t.ok; break;
      case SY_K_WARN: col = &t.warn; break;
      case SY_K_ERR: col = &t.err; break;
      case SY_K_ACCENT: col = &t.accent; break;
      default: break;
    }
    if (col) {
      if (sy_cbor_int_clamped(&r, 0, 0xFFFFFF, &v)) *col = (uint32_t)v;
      continue;
    }
    switch (key) {
      case SY_K_REV:
        if (sy_cbor_int_clamped(&r, 0, 0xFFFFFFFFll, &v)) t.rev = (uint32_t)v;
        break;
      case SY_K_PRESS_DY:
        if (sy_cbor_int_clamped(&r, 0, 16, &v)) t.press_dy = (uint8_t)v;
        break;
      case SY_K_GHOST_OPA:
        if (sy_cbor_int_clamped(&r, 0, 255, &v)) t.ghost_opa = (uint8_t)v;
        break;
      case SY_K_FLASH_MS:
        if (sy_cbor_int_clamped(&r, 0, 5000, &v)) t.flash_ms = (uint16_t)v;
        break;
      case SY_K_HOLD_MS:
        if (sy_cbor_int_clamped(&r, 0, 1000, &v)) t.hold_ms = (uint16_t)v;
        break;
      case SY_K_PX_BUDGET:
        if (sy_cbor_int_clamped(&r, 4800, 230400, &v)) t.px_budget = (uint32_t)v;
        break;
      case SY_K_TR:
        if (sy_cbor_int_clamped(&r, 0, 255, &v)) t.tr = (uint8_t)v;
        break;
      default: sy_cbor_skip(&r); break;
    }
  }
  if (r.err) return SY_ERR_BAD_ARG;
  s->theme = t;
  s->gest.hold_ms = t.hold_ms;
  if (!s->native_shown) {
    sy_effect_t e = {.kind = SY_EFF_SHOW_PAGE, .p = s->shown, .a = SY_TR_NONE};
    sc_push(s, &e);
  } else {
    sc_push_simple(s, SY_EFF_SHOW_NATIVE, 0, 0, 0, 0);
  }
  sc_push_simple(s, SY_EFF_STRIP, 0, 0, 0, 0);
  return 0;
}

static int page_show(sy_scene_t *s, uint32_t id, const uint8_t *body, size_t n, sy_cbor_wr_t *rep)
{
  sy_cbor_rd_t r;
  sy_cbor_rd_init(&r, body, n);
  size_t mn;
  if (!sy_cbor_map(&r, &mn)) return SY_ERR_BAD_ARG;
  int64_t p = -1, tr = s->theme.tr, dir = 0, v;
  for (size_t e = 0; e < mn && !r.err; e++) {
    uint64_t key;
    if (!sy_cbor_uint(&r, &key)) return SY_ERR_BAD_ARG;
    if (key == SY_K_P) sy_cbor_int_clamped(&r, 0, 65535, &p);
    else if (key == SY_K_TR && sy_cbor_int_clamped(&r, 0, 255, &v)) tr = v;
    else if (key == SY_K_DIR && sy_cbor_int_clamped(&r, 0, 255, &v)) dir = v;
    else if (key != SY_K_TR && key != SY_K_DIR) sy_cbor_skip(&r);
  }
  if (p < 0) return SY_ERR_BAD_ARG;
  if (!sy_scene_page(s, (uint16_t)p)) {
    sc_emit_need_page(s, (uint16_t)p);
    return SY_ERR_NOT_FOUND;
  }
  if (!s->native_shown && s->shown == p) {
    sy_cbw_map(rep, 2);
    sy_cbw_kuint(rep, SY_K_V, 0);
    sy_cbw_kuint(rep, SY_K_MS, 0);
    return 0;
  }
  if (tr != SY_TR_CASCADE) tr = SY_TR_NONE;
  sc_show(s, (uint16_t)p, (uint8_t)tr, (uint8_t)(dir > 2 ? 0 : dir), id, SY_CAUSE_HOST);
  return SY_SCENE_DEFER;
}

static int scene_set(sy_scene_t *s, const uint8_t *body, size_t n)
{
  sy_cbor_rd_t r;
  sy_cbor_rd_init(&r, body, n);
  size_t mn;
  if (!sy_cbor_map(&r, &mn)) return SY_ERR_BAD_ARG;
  for (size_t e = 0; e < mn && !r.err; e++) {
    uint64_t key;
    int64_t v;
    if (!sy_cbor_uint(&r, &key)) return SY_ERR_BAD_ARG;
    switch (key) {
      case SY_K_REV:
        if (sy_cbor_int_clamped(&r, 0, 0xFFFFFFFFll, &v)) s->scene_rev = (uint32_t)v;
        break;
      case SY_K_HOME:
        if (sy_cbor_int_clamped(&r, 0, 65535, &v)) s->home = (uint16_t)v;
        break;
      case SY_K_OFFLINE:
        if (sy_cbor_int_clamped(&r, 0, 65535, &v)) s->offline = (uint16_t)v;
        break;
      case SY_K_LOCK:
        if (sy_cbor_int_clamped(&r, 0, 65535, &v)) s->lock = (uint16_t)v;
        break;
      case SY_K_ORDER: {
        size_t an;
        if (!sy_cbor_array(&r, &an)) {
          sy_cbor_skip(&r);
          break;
        }
        s->norder = 0;
        for (size_t j = 0; j < an; j++) {
          if (s->norder < SY_SC_ORDER_MAX && sy_cbor_int_clamped(&r, 1, 65535, &v)) {
            s->order[s->norder++] = (uint16_t)v;
          } else if (s->norder >= SY_SC_ORDER_MAX) {
            sy_cbor_skip(&r);
          }
        }
        break;
      }
      default: sy_cbor_skip(&r); break;
    }
  }
  sc_push_simple(s, SY_EFF_STRIP, 0, 0, 0, 0);
  return r.err ? SY_ERR_BAD_ARG : 0;
}

static int fx_msg(sy_scene_t *s, const uint8_t *body, size_t n)
{
  sy_cbor_rd_t r;
  sy_cbor_rd_init(&r, body, n);
  size_t mn;
  if (!sy_cbor_map(&r, &mn)) return SY_ERR_BAD_ARG;
  int64_t p = -1, k = -1, e = 0, ms = 0;
  for (size_t q = 0; q < mn && !r.err; q++) {
    uint64_t key;
    if (!sy_cbor_uint(&r, &key)) return SY_ERR_BAD_ARG;
    if (key == SY_K_P) sy_cbor_int_clamped(&r, 0, 65535, &p);
    else if (key == SY_K_K) sy_cbor_int_clamped(&r, 0, 255, &k);
    else if (key == SY_K_E) sy_cbor_int_clamped(&r, 0, 255, &e);
    else if (key == SY_K_MS) sy_cbor_int_clamped(&r, 0, 60000, &ms);
    else sy_cbor_skip(&r);
  }
  sy_page_t *pg = p >= 0 ? sc_page_mut(s, (uint16_t)p) : NULL;
  const int ki = pg && k >= 0 ? sc_find_key(pg, (uint8_t)k) : -1;
  if (ki < 0) return 0;
  sy_key_t *K = &pg->keys[ki];
  const bool shown = !s->native_shown && s->shown == pg->p;
  if (e == SY_FX_BUSY_ON || e == SY_FX_BUSY_OFF) {
    if (e == SY_FX_BUSY_ON) K->st |= SY_KST_BUSY;
    else K->st &= (uint8_t)~SY_KST_BUSY;
    if (shown) sc_push_simple(s, SY_EFF_KEY_STATE, pg->p, (uint8_t)ki, 0, 0);
  } else if (shown && e >= SY_FX_OK && e <= SY_FX_DENY) {
    sy_effect_t f = {.kind = SY_EFF_FX, .p = pg->p, .k = (uint8_t)ki, .a = (uint8_t)e,
                     .ms = (uint16_t)ms};
    sc_push(s, &f);
  }
  return 0;
}

static void toast(sy_scene_t *s, const char *text, size_t n, uint8_t kind, uint16_t ms)
{
  sy_effect_t e;
  memset(&e, 0, sizeof e);
  e.kind = SY_EFF_TOAST;
  e.a = kind;
  e.ms = ms ? ms : 1800;
  if (n > 64) n = 64;
  memcpy(e.data, text, n);
  e.data[n] = 0;
  e.len = (uint8_t)n;
  sc_push(s, &e);
}

static int toast_msg(sy_scene_t *s, const uint8_t *body, size_t n)
{
  sy_cbor_rd_t r;
  sy_cbor_rd_init(&r, body, n);
  size_t mn;
  if (!sy_cbor_map(&r, &mn)) return SY_ERR_BAD_ARG;
  const char *txt = "";
  size_t tl = 0;
  int64_t e = 0, ms = 0;
  for (size_t q = 0; q < mn && !r.err; q++) {
    uint64_t key;
    if (!sy_cbor_uint(&r, &key)) return SY_ERR_BAD_ARG;
    if (key == SY_K_S) {
      if (!sy_cbor_tstr(&r, &txt, &tl)) sy_cbor_skip(&r);
    } else if (key == SY_K_E) {
      sy_cbor_int_clamped(&r, 0, 3, &e);
    } else if (key == SY_K_MS) {
      sy_cbor_int_clamped(&r, 0, 60000, &ms);
    } else {
      sy_cbor_skip(&r);
    }
  }
  toast(s, txt, tl, (uint8_t)e, (uint16_t)ms);
  return 0;
}

static int page_drop(sy_scene_t *s, const uint8_t *body, size_t n)
{
  sy_cbor_rd_t r;
  sy_cbor_rd_init(&r, body, n);
  size_t mn;
  if (!sy_cbor_map(&r, &mn)) return SY_ERR_BAD_ARG;
  for (size_t q = 0; q < mn && !r.err; q++) {
    uint64_t key;
    if (!sy_cbor_uint(&r, &key)) return SY_ERR_BAD_ARG;
    if (key != SY_K_N) {
      sy_cbor_skip(&r);
      continue;
    }
    size_t an;
    if (!sy_cbor_array(&r, &an)) {
      sy_cbor_skip(&r);
      continue;
    }
    for (size_t j = 0; j < an; j++) {
      int64_t p;
      if (!sy_cbor_int_clamped(&r, 0, 65535, &p)) continue;
      if (!s->native_shown && p == s->shown) continue; /* the shown page stays */
      sc_drop_page(s, (uint16_t)p);
    }
  }
  return 0;
}

static int sys_time(sy_scene_t *s, const uint8_t *body, size_t n)
{
  sy_cbor_rd_t r;
  sy_cbor_rd_init(&r, body, n);
  size_t mn;
  if (!sy_cbor_map(&r, &mn)) return SY_ERR_BAD_ARG;
  int64_t epoch = 0, tz = 0;
  for (size_t q = 0; q < mn && !r.err; q++) {
    uint64_t key;
    if (!sy_cbor_uint(&r, &key)) return SY_ERR_BAD_ARG;
    if (key == SY_K_EPOCH_MS) sy_cbor_int_clamped(&r, 0, INT64_MAX, &epoch);
    else if (key == SY_K_TZ_MIN) sy_cbor_int_clamped(&r, -24 * 60, 24 * 60, &tz);
    else sy_cbor_skip(&r);
  }
  if (epoch > 0) sy_scene_set_time(s, epoch, (int16_t)tz, s->now);
  return 0;
}

static int sys_host(sy_scene_t *s, const uint8_t *body, size_t n)
{
  sy_cbor_rd_t r;
  sy_cbor_rd_init(&r, body, n);
  size_t mn;
  if (!sy_cbor_map(&r, &mn)) return SY_ERR_BAD_ARG;
  int64_t e = SY_HOST_LIVE;
  s->caption[0] = '\0';
  for (size_t q = 0; q < mn && !r.err; q++) {
    uint64_t key;
    if (!sy_cbor_uint(&r, &key)) return SY_ERR_BAD_ARG;
    if (key == SY_K_E) {
      sy_cbor_int_clamped(&r, 0, 255, &e);
    } else if (key == SY_K_S) {
      const char *p;
      size_t l;
      if (sy_cbor_tstr(&r, &p, &l)) {
        if (l >= sizeof s->caption) l = sizeof s->caption - 1;
        memcpy(s->caption, p, l);
        s->caption[l] = '\0';
      } else {
        sy_cbor_skip(&r);
      }
    } else {
      sy_cbor_skip(&r);
    }
  }
  s->host_state = (uint8_t)e;
  sc_push_simple(s, SY_EFF_STRIP, 0, 0, 0, 0);
  return 0;
}

int sy_scene_apply(sy_scene_t *s, uint32_t type, uint32_t id, const uint8_t *body, size_t n,
                   uint32_t now_ms, sy_cbor_wr_t *reply)
{
  s->now = now_ms;
  if (type == SY_T_PAGE_PUT || type == SY_T_PAGE_PATCH || type == SY_T_PAGE_DROP) s->refs_gen++;
  switch (type) {
    case SY_T_THEME_SET: return theme_set(s, body, n);
    case SY_T_PAGE_PUT: return sc_page_put(s, body, n, reply);
    case SY_T_PAGE_PATCH: return sc_page_patch(s, body, n);
    case SY_T_PAGE_SHOW: return page_show(s, id, body, n, reply);
    case SY_T_PAGE_DROP: return page_drop(s, body, n);
    case SY_T_SCENE_SET: return scene_set(s, body, n);
    case SY_T_FX: return fx_msg(s, body, n);
    case SY_T_TOAST: return toast_msg(s, body, n);
    case SY_T_TIMER_SET: return sc_timer_set(s, body, n);
    case SY_T_SYS_TIME: return sys_time(s, body, n);
    case SY_T_SYS_HOST: return sys_host(s, body, n);
    default: return SY_ERR_UNKNOWN_TYPE;
  }
}

/* ---------------------------------------------------------------- input */

static int hit(const sy_scene_t *s, const sy_page_t *pg, int16_t x, int16_t y)
{
  for (int k = pg->nkeys - 1; k >= 0; k--) {
    const sy_key_t *K = &pg->keys[k];
    const sy_key_visual_t v = sy_scene_key_visual(s, pg, k);
    if (v.hidden) continue;
    if (x >= K->r[0] && x < K->r[0] + K->r[2] && y >= K->r[1] && y < K->r[1] + K->r[3]) return k;
  }
  return -1;
}

static void navigate(sy_scene_t *s, uint16_t p, uint8_t dir, uint8_t cause)
{
  if (p && sy_scene_page(s, p) && (s->native_shown || p != s->shown)) {
    sc_show(s, p, s->theme.tr, dir, 0, cause);
  }
}

static void run_action(sy_scene_t *s, const sy_key_t *K)
{
  if (K->act_n == 0) return;
  switch (K->act[0]) {
    case SY_ACT_NAV:
      if (K->act_n >= 2) navigate(s, (uint16_t)K->act[1], SY_TRDIR_DIAGONAL, SY_CAUSE_LOCAL);
      break;
    case SY_ACT_BACK: navigate(s, s->prev_shown, SY_TRDIR_FROM_LEFT, SY_CAUSE_LOCAL); break;
    case SY_ACT_HOME: navigate(s, s->home, SY_TRDIR_DIAGONAL, SY_CAUSE_LOCAL); break;
    case SY_ACT_BRIGHTNESS:
      if (K->act_n >= 2) {
        int b = (int)s->set.bri + (int)K->act[1];
        if (b < 16) b = 16;
        if (b > 255) b = 255;
        s->set.bri = (uint8_t)b;
        sc_backlight(s, s->set.bri, 150, SY_BL_ON);
        sc_push_simple(s, SY_EFF_SETTINGS, 0, 0, 0, 0);
        sc_push_simple(s, SY_EFF_SOURCES, 0, 0, 0, 1);
        sc_push_simple(s, SY_EFF_SOURCES, 0, 0, 0, 4);
        sc_emit_state(s);
      }
      break;
    case SY_ACT_TIMER:
      if (K->act_n >= 3) sc_timer_op(s, (int)K->act[1], (int)K->act[2]);
      break;
    case SY_ACT_SLEEP:
      sc_backlight(s, 0, 1000, SY_BL_OFF);
      sc_emit_state(s);
      break;
    default: break;
  }
}

static void on_tap(sy_scene_t *s, const sy_page_t *pg, int ki, uint32_t held)
{
  const sy_key_t *K = &pg->keys[ki];
  const sy_key_visual_t v = sy_scene_key_visual(s, pg, ki);
  if (v.ghost) {
    sy_effect_t f = {.kind = SY_EFF_FX, .p = pg->p, .k = (uint8_t)ki, .a = SY_FX_DENY};
    sc_push(s, &f);
    if (sc_mode_ghosts(s->mode)) toast(s, "Host away", 9, SY_TOAST_WARN, 1800);
    return;
  }
  emit_key(s, K, SY_KEV_TAP, held);
  run_action(s, K);
}

/* The home gesture (spec 2.3): ev.swipe {e: down, edge: true, from, to}. The host decides where
 * home is (the first page of the default profile, which the scene does not know: scene.set
 * `home` is the active profile's first page) and whether the gesture toggles back to the app's
 * profile, so with a session the device only reports it. Without a host it goes to the scene's
 * home page locally, if that is resident and not already shown.
 * The up gesture is ev.swipe {e: up, edge: true, from, to: null}: its target is host configuration
 * (device.gestures.swipeUp) the scene never sees, so without a host it does nothing. */
static void edge_swipe(sy_scene_t *s, uint8_t dir)
{
  uint16_t to = 0;
  if (dir == SY_SWIPE_DOWN && !sc_can_emit(s) && s->home && s->home != s->shown &&
      sy_scene_page(s, s->home)) {
    to = s->home;
  }
  uint8_t b[24];
  sy_cbor_wr_t w;
  sy_cbw_init(&w, b, sizeof b);
  sy_cbw_map(&w, 4);
  sy_cbw_kuint(&w, SY_K_E, dir);
  sy_cbw_kbool(&w, SY_K_EDGE, true);
  sy_cbw_kuint(&w, SY_K_FROM, s->shown);
  sy_cbw_uint(&w, SY_K_TO);
  if (to) sy_cbw_uint(&w, to);
  else sy_cbw_null(&w);
  sc_emit(s, SY_T_EV_SWIPE, b, w.len);
  if (to) sc_show(s, to, s->theme.tr, SY_TRDIR_DIAGONAL, 0, SY_CAUSE_LOCAL);
}

static void swipe(sy_scene_t *s, const sy_gev_t *g)
{
  if (g->dir == SY_SWIPE_DOWN || g->dir == SY_SWIPE_UP) {
    edge_swipe(s, g->dir);
    return;
  }
  int at = -1;
  for (int i = 0; i < s->norder; i++)
    if (s->order[i] == s->shown) at = i;
  uint16_t to = 0;
  if (at >= 0 && s->norder > 1) {
    const int next = g->dir == SY_SWIPE_LEFT ? (at + 1) % s->norder
                                             : (at + s->norder - 1) % s->norder;
    to = s->order[next];
    if (!sy_scene_page(s, to)) {
      sc_emit_need_page(s, to);
      to = 0;
    }
  }
  const uint16_t from = s->shown;
  uint8_t b[24];
  sy_cbor_wr_t w;
  sy_cbw_init(&w, b, sizeof b);
  sy_cbw_map(&w, 4);
  sy_cbw_kuint(&w, SY_K_E, g->dir);
  sy_cbw_kbool(&w, SY_K_EDGE, g->edge);
  sy_cbw_kuint(&w, SY_K_FROM, from);
  sy_cbw_uint(&w, SY_K_TO);
  if (to) sy_cbw_uint(&w, to);
  else sy_cbw_null(&w);
  sc_emit(s, SY_T_EV_SWIPE, b, w.len);
  if (to) {
    sc_show(s, to, s->theme.tr,
            g->dir == SY_SWIPE_LEFT ? SY_TRDIR_FROM_RIGHT : SY_TRDIR_FROM_LEFT, 0,
            SY_CAUSE_SWIPE);
  }
}

static void drain_gestures(sy_scene_t *s)
{
  sy_gev_t g;
  while (sy_gesture_next(&s->gest, &g)) {
    const sy_page_t *pg = sy_scene_shown(s);
    if (g.kind == SY_GEV_SWIPE) {
      if (pg) swipe(s, &g);
      continue;
    }
    if (!pg || g.key < 0 || g.key >= pg->nkeys) continue;
    const sy_key_t *K = &pg->keys[g.key];
    const bool ghost = sy_scene_key_visual(s, pg, g.key).ghost;
    switch (g.kind) {
      case SY_GEV_PRESS_ON:
        s->pressed = g.key;
        sc_push_simple(s, SY_EFF_KEY_STATE, pg->p, (uint8_t)g.key, 0, 0);
        break;
      case SY_GEV_PRESS_OFF:
        if (s->pressed == g.key) s->pressed = -1;
        sc_push_simple(s, SY_EFF_KEY_STATE, pg->p, (uint8_t)g.key, 0, 0);
        break;
      case SY_GEV_TAP: on_tap(s, pg, g.key, g.held_ms); break;
      case SY_GEV_LONG:
        if (!ghost) emit_key(s, K, SY_KEV_LONG, g.held_ms);
        break;
      case SY_GEV_DOWN:
        if (!ghost) emit_key(s, K, SY_KEV_DOWN, 0);
        break;
      case SY_GEV_UP:
        if (!ghost) emit_key(s, K, SY_KEV_UP, g.held_ms);
        break;
      case SY_GEV_CANCEL:
        if (!ghost) emit_key(s, K, SY_KEV_CANCEL, g.held_ms);
        break;
      default: break;
    }
  }
}

void sy_scene_touch(sy_scene_t *s, const sy_touch_sample_t *t, uint32_t now_ms)
{
  s->now = now_ms;
  s->last_touch = now_ms;
  if (t->kind == SY_TOUCH_SAMPLE_DOWN) {
    s->touch_down = true;
    if (s->bl_state != SY_BL_ON) {
      /* wake guard: the waking touch is swallowed entirely */
      s->swallow = true;
      sc_backlight(s, s->set.bri, 200, SY_BL_ON);
      sc_emit_state(s);
      return;
    }
    s->swallow = false;
    const sy_page_t *pg = sy_scene_shown(s);
    const int ki = pg ? hit(s, pg, t->x, t->y) : -1;
    const sy_key_t *K = ki >= 0 ? &pg->keys[ki] : NULL;
    sy_gesture_down(&s->gest, t->x, t->y, now_ms, (int16_t)ki, K ? K->g : 0, K ? K->fire : 0);
  } else if (t->kind == SY_TOUCH_SAMPLE_MOVE) {
    if (!s->swallow) sy_gesture_move(&s->gest, t->x, t->y, now_ms);
  } else {
    s->touch_down = false;
    if (!s->swallow) sy_gesture_up(&s->gest, now_ms);
    s->swallow = false;
  }
  drain_gestures(s);
}

void sy_scene_tick(sy_scene_t *s, uint32_t now_ms)
{
  s->now = now_ms;
  sy_gesture_tick(&s->gest, now_ms);
  drain_gestures(s);
  sc_timers_tick(s);
  sc_mode_tick(s);
  if (now_ms - s->last_1hz >= 1000) {
    s->last_1hz = now_ms;
    sc_push_simple(s, SY_EFF_SOURCES, 0, 0, 0, 1);
    sc_push_simple(s, SY_EFF_STRIP, 0, 0, 0, 0);
  }
  if (now_ms - s->last_4hz >= 250) {
    s->last_4hz = now_ms;
    if (sc_any_timer_running(s)) sc_push_simple(s, SY_EFF_SOURCES, 0, 0, 0, 4);
  }
}
