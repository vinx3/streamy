/* Gesture arbitration, spec 2.3. Gesture mask bits: 0 tap, 1 long, 2 double, 3 down, 4 up. */
#include "sy_gesture.h"

#include <stdlib.h>
#include <string.h>

#define G_TAP 0x01
#define G_LONG 0x02
#define G_DOWN 0x08
#define G_UP 0x10

static void emit(sy_gesture_t *g, sy_gev_kind_t kind, int16_t key, uint32_t held)
{
  if (g->qn >= 8) return;
  sy_gev_t *e = &g->q[(g->qh + g->qn) % 8];
  memset(e, 0, sizeof *e);
  e->kind = kind;
  e->key = key;
  e->held_ms = held;
  g->qn++;
}

void sy_gesture_init(sy_gesture_t *g, uint16_t hold_ms)
{
  memset(g, 0, sizeof *g);
  g->hold_ms = hold_ms;
  g->home = SY_HOME_GESTURE_DEFAULT;
  g->screen_w = 480;
  g->screen_h = 480;
  g->key = -1;
  g->release_key = -1;
}

static void push_swipe(sy_gesture_t *g, uint8_t dir, bool edge)
{
  if (g->qn >= 8) return;
  sy_gev_t *e = &g->q[(g->qh + g->qn) % 8];
  memset(e, 0, sizeof *e);
  e->kind = SY_GEV_SWIPE;
  e->key = g->key;
  e->dir = dir;
  e->edge = edge;
  g->qn++;
}

/* A recognised swipe takes the touch: the key press is cancelled, no tap / long / up follows. */
static void take_touch(sy_gesture_t *g, uint32_t t)
{
  g->swiped = true;
  if (g->key >= 0) {
    if (g->down_emitted) emit(g, SY_GEV_CANCEL, g->key, t - g->t0);
    emit(g, SY_GEV_PRESS_OFF, g->key, 0);
  }
}

static void flush_release(sy_gesture_t *g)
{
  if (g->release_pending) {
    g->release_pending = false;
    emit(g, SY_GEV_PRESS_OFF, g->release_key, 0);
  }
}

void sy_gesture_down(sy_gesture_t *g, int16_t x, int16_t y, uint32_t t, int16_t key, uint8_t gmask,
                     uint8_t fire)
{
  flush_release(g);
  g->down = true;
  g->key = key;
  g->g = gmask;
  g->fire = fire;
  g->x0 = x;
  g->y0 = y;
  g->t0 = t;
  g->out_of_slop = g->long_fired = g->swiped = g->down_emitted = false;
  if (key < 0) return;
  emit(g, SY_GEV_PRESS_ON, key, 0);
  if (gmask & G_DOWN) {
    emit(g, SY_GEV_DOWN, key, 0);
    g->down_emitted = true;
  }
  if (fire && (gmask & G_TAP)) emit(g, SY_GEV_TAP, key, 0);
}

void sy_gesture_move(sy_gesture_t *g, int16_t x, int16_t y, uint32_t t)
{
  if (!g->down || g->swiped) return;
  const int dx = x - g->x0, dy = y - g->y0;
  if (abs(dx) > SY_GESTURE_SLOP_PX || abs(dy) > SY_GESTURE_SLOP_PX) g->out_of_slop = true;
  if (t - g->t0 <= SY_GESTURE_SWIPE_MS && abs(dx) > SY_GESTURE_SWIPE_PX && abs(dx) > 2 * abs(dy)) {
    take_touch(g, t);
    push_swipe(g, dx < 0 ? 1 : 2,
               g->x0 < SY_GESTURE_EDGE_PX || g->y0 < SY_GESTURE_EDGE_PX ||
                   g->x0 >= g->screen_w - SY_GESTURE_EDGE_PX ||
                   g->y0 >= g->screen_h - SY_GESTURE_EDGE_PX);
    return;
  }
  /* home: a swipe down that started in the top band. One that starts lower is not a gesture:
   * the touch just leaves the slop (the key under it releases without a tap), as always. */
  if (g->home == SY_HOME_GESTURE_EDGE_SWIPE_DOWN && g->y0 < SY_GESTURE_HOME_ZONE_PX &&
      t - g->t0 <= SY_GESTURE_HOME_MS && dy >= SY_GESTURE_HOME_PX && dy > 2 * abs(dx)) {
    take_touch(g, t);
    push_swipe(g, 4, true);
    return;
  }
  /* up: the mirror image, from the bottom band. That band has keys, so the press that showed on
   * the way is cancelled by take_touch. */
  if (g->up == SY_UP_GESTURE_EDGE_SWIPE_UP && g->y0 >= g->screen_h - SY_GESTURE_UP_ZONE_PX &&
      t - g->t0 <= SY_GESTURE_UP_MS && -dy >= SY_GESTURE_UP_PX && -dy > 2 * abs(dx)) {
    take_touch(g, t);
    push_swipe(g, 3, true);
  }
}

void sy_gesture_up(sy_gesture_t *g, uint32_t t)
{
  if (!g->down) return;
  g->down = false;
  if (g->key < 0 || g->swiped) return;
  const uint32_t held = t - g->t0;
  if (!g->fire && !g->out_of_slop && !g->long_fired && (g->g & G_TAP)) {
    emit(g, SY_GEV_TAP, g->key, held);
  }
  if (g->g & G_UP) emit(g, SY_GEV_UP, g->key, held);
  const uint32_t at = g->t0 + g->hold_ms;
  if ((int32_t)(t - at) >= 0) {
    emit(g, SY_GEV_PRESS_OFF, g->key, 0);
  } else {
    g->release_pending = true;
    g->release_key = g->key;
    g->release_at = at;
  }
}

void sy_gesture_tick(sy_gesture_t *g, uint32_t t)
{
  if (g->down && g->key >= 0 && !g->swiped && !g->out_of_slop && !g->long_fired &&
      (g->g & G_LONG) && t - g->t0 >= SY_GESTURE_LONG_MS) {
    g->long_fired = true;
    emit(g, SY_GEV_LONG, g->key, t - g->t0);
  }
  if (g->release_pending && (int32_t)(t - g->release_at) >= 0) flush_release(g);
}

bool sy_gesture_next(sy_gesture_t *g, sy_gev_t *ev)
{
  if (g->qn == 0) return false;
  *ev = g->q[g->qh];
  g->qh = (uint8_t)((g->qh + 1) % 8);
  g->qn--;
  return true;
}

void sy_gesture_reset(sy_gesture_t *g)
{
  const uint16_t hold = g->hold_ms;
  const uint8_t home = g->home, up = g->up;
  sy_gesture_init(g, hold);
  g->home = home;
  g->up = up;
}

void sy_gesture_rotate(int16_t *x, int16_t *y, uint16_t rot, int16_t w, int16_t h)
{
  if (rot == 180) {
    *x = (int16_t)(w - 1 - *x);
    *y = (int16_t)(h - 1 - *y);
  }
}
