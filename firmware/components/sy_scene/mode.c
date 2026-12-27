/* Device mode machine (spec 2.5): live / stale / gone / offline from the time of the last valid
 * frame, host states, idle dimming, backlight. */
#include <string.h>

#include "scene_int.h"

#define STALE_MS 3000u
#define GONE_MS 6000u

bool sc_mode_ghosts(uint8_t mode)
{
  return mode == SY_MODE_GONE || mode == SY_MODE_OFFLINE || mode == SY_MODE_HOST_SLEEP ||
         mode == SY_MODE_HOST_LOCK;
}

void sc_backlight(sy_scene_t *s, uint8_t level, uint16_t fade, uint8_t state)
{
  sy_effect_t e = {.kind = SY_EFF_BACKLIGHT, .level = level, .ms = fade};
  s->bl_state = state;
  sc_push(s, &e);
}

void sc_show(sy_scene_t *s, uint16_t p, uint8_t tr, uint8_t dir, uint32_t req_id, uint8_t cause)
{
  sy_page_t *pg = sc_page_mut(s, p);
  if (!pg) return;
  if (s->shown != p || s->native_shown) s->prev_shown = s->native_shown ? 0 : s->shown;
  s->shown = p;
  s->native_shown = false;
  pg->lru = ++s->lru_clock;
  pg->shown_seq = ++s->show_clock;
  s->refs_gen++;
  s->pressed = -1;
  sy_gesture_reset(&s->gest);
  sy_effect_t e = {.kind = SY_EFF_SHOW_PAGE, .p = p, .a = tr, .b = dir, .req_id = req_id};
  sc_push(s, &e);
  sc_push_simple(s, SY_EFF_STRIP, 0, 0, 0, 0);
  sc_emit_page(s, p, cause);
  sc_emit_need_assets(s, pg); /* keys fall back until these land (asset_ready rebuilds them) */
}

static uint8_t compute_mode(const sy_scene_t *s)
{
  const uint32_t since = s->ever_session ? s->last_rx : s->boot_ms;
  const uint32_t el = s->now - since;
  if (s->ever_session && el < STALE_MS) {
    if (s->host_state == SY_HOST_SLEEP) return SY_MODE_HOST_SLEEP;
    if (s->host_state == SY_HOST_LOCK) return SY_MODE_HOST_LOCK;
    if (s->host_state == SY_HOST_BYE) return SY_MODE_GONE;
  }
  if (!s->ever_session) {
    if (el < GONE_MS) return SY_MODE_RESTORE;
    return el >= s->set.gone_ms ? SY_MODE_OFFLINE : SY_MODE_GONE;
  }
  if (el >= s->set.gone_ms) return SY_MODE_OFFLINE;
  if (s->host_state == SY_HOST_BYE || el >= GONE_MS) return SY_MODE_GONE;
  if (el >= STALE_MS) return SY_MODE_STALE;
  return SY_MODE_LIVE;
}

static uint8_t idle_level(const sy_scene_t *s)
{
  return s->set.dim_bri < 16 ? 16 : s->set.dim_bri;
}

void sc_mode_tick(sy_scene_t *s)
{
  const uint8_t m = compute_mode(s);
  if (m != s->mode) {
    const uint8_t old = s->mode;
    s->mode = m;
    const bool away = m == SY_MODE_OFFLINE || m == SY_MODE_HOST_SLEEP;
    const bool was_away = old == SY_MODE_OFFLINE || old == SY_MODE_HOST_SLEEP;
    if (away && !was_away) {
      const sy_page_t *off = s->offline ? sy_scene_page(s, s->offline) : NULL;
      if (off && (s->native_shown || s->shown != off->p)) {
        sc_show(s, off->p, SY_TR_CASCADE, SY_TRDIR_DIAGONAL, 0, SY_CAUSE_GONE);
      } else if (!off && !s->native_shown) {
        s->prev_shown = s->shown;
        s->native_shown = true;
        s->pressed = -1;
        sy_gesture_reset(&s->gest);
        sc_push_simple(s, SY_EFF_SHOW_NATIVE, 0, 0, 0, 0);
      }
      if (s->bl_state == SY_BL_ON) sc_backlight(s, idle_level(s), 600, SY_BL_DIM);
    } else if (!away && was_away && s->bl_state != SY_BL_ON) {
      sc_backlight(s, s->set.bri, 200, SY_BL_ON);
    }
    if (sc_mode_ghosts(m) != sc_mode_ghosts(old)) sc_push_simple(s, SY_EFF_ALL_KEYS, 0, 0, 0, 0);
    sc_push_simple(s, SY_EFF_STRIP, 0, 0, 0, 0);
    sc_push_simple(s, SY_EFF_SOURCES, 0, 0, 0, 1);
    sc_emit_state(s);
  }
  /* idle dimming (suppressed while a timer runs) */
  if (s->bl_state == SY_BL_ON && !s->touch_down && !sc_any_timer_running(s)) {
    const uint32_t idle = s->now - s->last_touch;
    if (s->set.dim_after_s && idle >= s->set.dim_after_s * 1000u) {
      sc_backlight(s, idle_level(s), 600, SY_BL_DIM);
      sc_emit_state(s);
    }
  }
  if (s->bl_state == SY_BL_DIM && s->set.sleep_after_s && !s->touch_down &&
      !sc_any_timer_running(s) && s->now - s->last_touch >= s->set.sleep_after_s * 1000u) {
    sc_backlight(s, 0, 1000, SY_BL_OFF);
    sc_emit_state(s);
  }
}
