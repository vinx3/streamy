/* Local sources (spec 2.2): wall clock, link mode, brightness, timers 0..7. */
#include <stdio.h>
#include <string.h>

#include "scene_int.h"

int64_t sc_epoch_now(const sy_scene_t *s)
{
  return s->epoch_base + (int64_t)(uint32_t)(s->now - s->epoch_at);
}

void sy_scene_set_time(sy_scene_t *s, int64_t epoch_ms, int16_t tz_min, uint32_t now_ms)
{
  s->epoch_base = epoch_ms;
  s->epoch_at = now_ms;
  s->tz_min = tz_min;
  s->time_valid = epoch_ms > 0;
  sc_push_simple(s, SY_EFF_STRIP, 0, 0, 0, 0);
  sc_push_simple(s, SY_EFF_SOURCES, 0, 0, 0, 1);
}

/* days since 1970-01-01 -> civil date (H. Hinnant's algorithm) */
static void civil(int64_t z, int *y, int *m, int *d)
{
  z += 719468;
  const int64_t era = (z >= 0 ? z : z - 146096) / 146097;
  const int64_t doe = z - era * 146097;
  const int64_t yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
  const int64_t doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
  const int64_t mp = (5 * doy + 2) / 153;
  *d = (int)(doy - (153 * mp + 2) / 5 + 1);
  *m = (int)(mp < 10 ? mp + 3 : mp - 9);
  *y = (int)(yoe + era * 400 + (*m <= 2));
}

static int yday(int y, int m, int d)
{
  static const int cum[12] = {0, 31, 59, 90, 120, 151, 181, 212, 243, 273, 304, 334};
  const bool leap = (y % 4 == 0 && y % 100 != 0) || y % 400 == 0;
  return cum[m - 1] + d + (leap && m > 2 ? 1 : 0);
}

bool sy_scene_strftime(const sy_scene_t *s, const char *fmt, char *out, size_t cap)
{
  static const char *WD[7] = {"Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"};
  static const char *MO[12] = {"Jan", "Feb", "Mar", "Apr", "May", "Jun",
                               "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"};
  size_t o = 0;
  if (cap == 0) return false;
  if (!s->time_valid) {
    snprintf(out, cap, "--:--");
    return false;
  }
  const int64_t local = sc_epoch_now(s) + (int64_t)s->tz_min * 60000;
  int64_t days = local / 86400000;
  int64_t msday = local % 86400000;
  if (msday < 0) {
    msday += 86400000;
    days--;
  }
  const int hh = (int)(msday / 3600000), mm = (int)(msday / 60000 % 60), ss = (int)(msday / 1000 % 60);
  int y, m, d;
  civil(days, &y, &m, &d);
  const int wd = (int)(((days % 7) + 11) % 7); /* 1970-01-01 was a Thursday */
  for (const char *p = fmt; *p && o + 1 < cap; p++) {
    char tmp[16];
    const char *ins = tmp;
    if (*p != '%' || !p[1]) {
      out[o++] = *p;
      continue;
    }
    p++;
    switch (*p) {
      case 'H': snprintf(tmp, sizeof tmp, "%02d", hh); break;
      case 'M': snprintf(tmp, sizeof tmp, "%02d", mm); break;
      case 'S': snprintf(tmp, sizeof tmp, "%02d", ss); break;
      case 'I': snprintf(tmp, sizeof tmp, "%02d", hh % 12 == 0 ? 12 : hh % 12); break;
      case 'p': ins = hh < 12 ? "AM" : "PM"; break;
      case 'a': ins = WD[wd]; break;
      case 'b': ins = MO[m - 1]; break;
      case 'd': snprintf(tmp, sizeof tmp, "%02d", d); break;
      case 'e': snprintf(tmp, sizeof tmp, "%2d", d); break;
      case 'm': snprintf(tmp, sizeof tmp, "%02d", m); break;
      case 'y': snprintf(tmp, sizeof tmp, "%02d", y % 100); break;
      case 'Y': snprintf(tmp, sizeof tmp, "%04d", y); break;
      case 'j': snprintf(tmp, sizeof tmp, "%03d", yday(y, m, d)); break;
      case '%': ins = "%"; break;
      default: snprintf(tmp, sizeof tmp, "%%%c", *p); break;
    }
    for (; *ins && o + 1 < cap; ins++) out[o++] = *ins;
  }
  out[o] = '\0';
  return true;
}

const char *sy_scene_mode_name(uint8_t mode)
{
  switch (mode) {
    case SY_MODE_RESTORE: return "restore";
    case SY_MODE_LIVE: return "live";
    case SY_MODE_STALE: return "stale";
    case SY_MODE_GONE: return "gone";
    case SY_MODE_OFFLINE: return "offline";
    case SY_MODE_HOST_SLEEP: return "asleep";
    case SY_MODE_HOST_LOCK: return "locked";
    case SY_MODE_SAFE: return "safe";
    default: return "?";
  }
}

/* ---- timers ---- */

uint32_t sy_scene_timer_remaining(const sy_scene_t *s, int x)
{
  const sy_timer_t *t = &s->timers[x];
  if (!t->set) return 0;
  if (!t->run) return t->rem_ms;
  const uint32_t dt = s->now - t->at_ms;
  if (t->dir == SY_TDIR_UP) return t->rem_ms + dt;
  return dt >= t->rem_ms ? 0 : t->rem_ms - dt;
}

static void freeze(sy_scene_t *s, sy_timer_t *t, int x)
{
  t->rem_ms = sy_scene_timer_remaining(s, x);
  t->at_ms = s->now;
}

bool sc_any_timer_running(const sy_scene_t *s)
{
  for (int i = 0; i < SY_SC_MAX_TIMERS; i++)
    if (s->timers[i].set && s->timers[i].run) return true;
  return false;
}

static void timer_done(sy_scene_t *s, int x)
{
  sy_timer_t *t = &s->timers[x];
  t->run = false;
  t->rem_ms = 0;
  t->done_epoch = s->time_valid ? sc_epoch_now(s) : 0;
  sc_push_simple(s, SY_EFF_SOURCES, 0, 0, 0, 1);
  sc_push_simple(s, SY_EFF_SOURCES, 0, 0, 0, 4);
  if (t->done_fx && t->has_done_k && !s->native_shown && s->shown == t->done_p) {
    const sy_page_t *pg = sy_scene_page(s, t->done_p);
    const int ki = pg ? sc_find_key(pg, t->done_k) : -1;
    if (ki >= 0) sc_push_simple(s, SY_EFF_FX, t->done_p, (uint8_t)ki, 0, t->done_fx);
  }
  if (t->done_nav && sy_scene_page(s, t->done_nav)) {
    sc_show(s, t->done_nav, s->theme.tr, SY_TRDIR_DIAGONAL, 0, SY_CAUSE_LOCAL);
  }
  if (sc_can_emit(s)) {
    uint8_t b[32];
    sy_cbor_wr_t w;
    sy_cbw_init(&w, b, sizeof b);
    sy_cbw_map(&w, t->done_epoch ? 3 : 2);
    sy_cbw_kuint(&w, SY_K_X, (uint64_t)x);
    sy_cbw_kuint(&w, SY_K_E, 1);
    if (t->done_epoch) sy_cbw_kuint(&w, SY_K_EPOCH_MS, (uint64_t)t->done_epoch);
    sc_emit(s, SY_T_EV_TIMER, b, w.len);
    t->done_pending = false;
  } else {
    t->done_pending = true;
  }
}

void sc_timers_tick(sy_scene_t *s)
{
  for (int x = 0; x < SY_SC_MAX_TIMERS; x++) {
    sy_timer_t *t = &s->timers[x];
    if (t->set && t->run && t->dir == SY_TDIR_DOWN && sy_scene_timer_remaining(s, x) == 0) {
      timer_done(s, x);
    }
  }
}

void sc_timer_op(sy_scene_t *s, int x, int op)
{
  if (x < 0 || x >= SY_SC_MAX_TIMERS) return;
  sy_timer_t *t = &s->timers[x];
  if (!t->set) return;
  freeze(s, t, x);
  switch (op) {
    case SY_TOP_START: t->run = true; break;
    case SY_TOP_PAUSE: t->run = false; break;
    case SY_TOP_TOGGLE: t->run = !t->run; break;
    case SY_TOP_RESET:
      t->run = false;
      t->rem_ms = t->dir == SY_TDIR_UP ? 0 : t->dur_ms;
      break;
    default: break;
  }
  if (t->run && t->dir == SY_TDIR_DOWN && t->rem_ms == 0) t->rem_ms = t->dur_ms;
  sc_push_simple(s, SY_EFF_SOURCES, 0, 0, 0, 1);
  sc_push_simple(s, SY_EFF_SOURCES, 0, 0, 0, 4);
}

int sc_timer_set(sy_scene_t *s, const uint8_t *body, size_t n)
{
  sy_cbor_rd_t r;
  sy_cbor_rd_init(&r, body, n);
  size_t mn;
  if (!sy_cbor_map(&r, &mn)) return SY_ERR_BAD_ARG;
  sy_timer_t t;
  memset(&t, 0, sizeof t);
  int64_t x = -1;
  for (size_t e = 0; e < mn && !r.err; e++) {
    uint64_t key;
    int64_t v;
    if (!sy_cbor_uint(&r, &key)) return SY_ERR_BAD_ARG;
    switch (key) {
      case SY_K_X: sy_cbor_int_clamped(&r, -1, 255, &x); break;
      case SY_K_DUR_MS:
        if (sy_cbor_int_clamped(&r, 0, 0x7FFFFFFF, &v)) t.dur_ms = (uint32_t)v;
        break;
      case SY_K_REM_MS:
        if (sy_cbor_int_clamped(&r, 0, 0x7FFFFFFF, &v)) t.rem_ms = (uint32_t)v;
        break;
      case SY_K_RUN: {
        bool b;
        if (sy_cbor_bool(&r, &b)) t.run = b;
        else sy_cbor_skip(&r);
        break;
      }
      case SY_K_DIR:
        if (sy_cbor_int_clamped(&r, 0, 1, &v)) t.dir = (uint8_t)v;
        break;
      case SY_K_DONE: {
        size_t dn;
        if (!sy_cbor_map(&r, &dn)) {
          sy_cbor_skip(&r);
          break;
        }
        for (size_t q = 0; q < dn; q++) {
          uint64_t dk;
          if (!sy_cbor_uint(&r, &dk)) {
            sy_cbor_skip(&r);
            sy_cbor_skip(&r);
            continue;
          }
          if (dk == SY_K_E && sy_cbor_int_clamped(&r, 0, 255, &v)) t.done_fx = (uint8_t)v;
          else if (dk == SY_K_P && sy_cbor_int_clamped(&r, 0, 65535, &v)) t.done_p = (uint16_t)v;
          else if (dk == SY_K_K && sy_cbor_int_clamped(&r, 0, 254, &v)) {
            t.done_k = (uint8_t)v;
            t.has_done_k = true;
          } else if (dk == SY_K_HOME && sy_cbor_int_clamped(&r, 0, 65535, &v)) {
            t.done_nav = (uint16_t)v;
          } else if (dk != SY_K_E && dk != SY_K_P && dk != SY_K_K && dk != SY_K_HOME) {
            sy_cbor_skip(&r);
          }
        }
        break;
      }
      default: sy_cbor_skip(&r); break;
    }
  }
  if (r.err) return SY_ERR_BAD_ARG;
  if (x < 0 || x >= SY_SC_MAX_TIMERS) return SY_ERR_RANGE;
  t.set = true;
  t.at_ms = s->now;
  s->timers[x] = t;
  sc_push_simple(s, SY_EFF_SOURCES, 0, 0, 0, 1);
  sc_push_simple(s, SY_EFF_SOURCES, 0, 0, 0, 4);
  return 0;
}

/* ---- layer text and values ---- */

void sy_scene_layer_text(const sy_scene_t *s, const sy_layer_t *L, char *out, size_t cap)
{
  if (L->src_id == 0) {
    snprintf(out, cap, "%s", L->s);
    return;
  }
  if (L->src_id == SY_SRC_TIME) {
    sy_scene_strftime(s, L->src_tfmt[0] ? L->src_tfmt : "%H:%M", out, cap);
  } else if (L->src_id == SY_SRC_LINK) {
    snprintf(out, cap, "%s", sy_scene_mode_name(s->mode));
  } else if (L->src_id == SY_SRC_BRIGHTNESS) {
    if (L->src_fmt == 2) snprintf(out, cap, "%u", s->set.bri);
    else snprintf(out, cap, "%u%%", (unsigned)((s->set.bri * 100u + 127u) / 255u));
  } else if (L->src_id >= SY_SRC_TIMER0 && L->src_id <= SY_SRC_TIMER7) {
    const int x = L->src_id - SY_SRC_TIMER0;
    const sy_timer_t *t = &s->timers[x];
    uint32_t ms = sy_scene_timer_remaining(s, x);
    /* countdowns show whole seconds rounded up, so 0:00 appears only when done */
    const uint32_t sec = t->dir == SY_TDIR_DOWN ? (ms + 999) / 1000 : ms / 1000;
    if (L->src_fmt == 2) {
      snprintf(out, cap, "%lu:%02lu:%02lu", (unsigned long)(sec / 3600),
               (unsigned long)(sec / 60 % 60), (unsigned long)(sec % 60));
    } else if (L->src_fmt == 3) {
      snprintf(out, cap, "%02lu", (unsigned long)((sec + 59) / 60));
    } else {
      snprintf(out, cap, "%lu:%02lu", (unsigned long)(sec / 60), (unsigned long)(sec % 60));
    }
  } else {
    snprintf(out, cap, "%s", L->s);
  }
}

int sy_scene_layer_value(const sy_scene_t *s, const sy_layer_t *L)
{
  if (L->src_id >= SY_SRC_TIMER0 && L->src_id <= SY_SRC_TIMER7) {
    const int x = L->src_id - SY_SRC_TIMER0;
    const sy_timer_t *t = &s->timers[x];
    if (!t->set || t->dur_ms == 0) return 0;
    uint64_t rem = sy_scene_timer_remaining(s, x);
    uint64_t frac;
    if (t->dir == SY_TDIR_UP) frac = rem >= t->dur_ms ? 1000 : rem * 1000 / t->dur_ms;
    else frac = rem >= t->dur_ms ? 1000 : rem * 1000 / t->dur_ms;
    const bool elapsed = L->src_fmt == 2;
    if (t->dir == SY_TDIR_UP) return (int)(elapsed ? frac : 1000 - frac);
    return (int)(elapsed ? 1000 - frac : frac);
  }
  if (L->src_id == SY_SRC_BRIGHTNESS) return (int)(s->set.bri * 1000u / 255u);
  return L->v;
}
