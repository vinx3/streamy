/* sy_input: touch gesture arbitration (spec 2.3), pure C. The caller does hit testing and passes
 * the key under the finger (index, gesture mask, fire mode); this module decides press visuals,
 * tap / long / down / up / cancel, horizontal swipes, the home gesture (a swipe down from the
 * top edge) and the up gesture (a swipe up from the bottom edge). Double tap is not implemented. Coordinates are page coordinates, after rotation
 * (sy_gesture_rotate), so "top" is always the top of the displayed image. */
#pragma once

#include <stdbool.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

#define SY_GESTURE_SLOP_PX 12
#define SY_GESTURE_LONG_MS 450
#define SY_GESTURE_SWIPE_PX 40
#define SY_GESTURE_SWIPE_MS 350
#define SY_GESTURE_EDGE_PX 24

/* Home gesture (spec 2.3). Values match the protocol's HomeGesture enum (sys.set homeGesture);
 * a later gesture gets the next value and its own thresholds here. */
#define SY_HOME_GESTURE_OFF 0
#define SY_HOME_GESTURE_EDGE_SWIPE_DOWN 1
#define SY_HOME_GESTURE_DEFAULT SY_HOME_GESTURE_EDGE_SWIPE_DOWN
/* edgeSwipeDown: the finger goes down inside the top band (the 28 px status strip, which has no
 * keys) and travels at least 48 px down, more than twice as far as sideways, within 400 ms. */
#define SY_GESTURE_HOME_ZONE_PX 28
#define SY_GESTURE_HOME_PX 48
#define SY_GESTURE_HOME_MS 400

/* Up gesture (spec 2.3, sys.set swipeUp): off by default. The finger goes down inside the bottom
 * band (which has keys: the key under it is cancelled like on any swipe) and travels at least
 * 48 px up, more than twice as far as sideways, within 400 ms. Where it goes is the host's
 * business: the device only reports it. */
#define SY_UP_GESTURE_OFF 0
#define SY_UP_GESTURE_EDGE_SWIPE_UP 1
#define SY_GESTURE_UP_ZONE_PX 32
#define SY_GESTURE_UP_PX 48
#define SY_GESTURE_UP_MS 400

typedef enum {
  SY_GEV_PRESS_ON,  /* show the pressed state of `key` now */
  SY_GEV_PRESS_OFF, /* restore `key` (already delayed to honour hold_ms) */
  SY_GEV_DOWN,
  SY_GEV_UP,
  SY_GEV_TAP,
  SY_GEV_LONG,
  SY_GEV_CANCEL,
  SY_GEV_SWIPE,
} sy_gev_kind_t;

typedef struct {
  sy_gev_kind_t kind;
  int16_t key;      /* caller's key index, -1 = none */
  uint32_t held_ms; /* TAP / LONG / UP / CANCEL */
  uint8_t dir;      /* SWIPE: 1 left, 2 right, 3 up (the up gesture), 4 down (the home gesture);
                     * up and down are always `edge` */
  bool edge;        /* SWIPE: down point within 24 px of a screen edge (home: the top band,
                     * up: the bottom band) */
} sy_gev_t;

typedef struct {
  uint16_t hold_ms;
  uint8_t home; /* SY_HOME_GESTURE_* */
  uint8_t up;   /* SY_UP_GESTURE_* */
  int16_t screen_w, screen_h;
  bool down;
  int16_t key;
  uint8_t g;
  uint8_t fire;
  int16_t x0, y0;
  uint32_t t0;
  bool out_of_slop, long_fired, swiped, down_emitted;
  bool release_pending;
  int16_t release_key;
  uint32_t release_at;
  sy_gev_t q[8];
  uint8_t qh, qn;
} sy_gesture_t;

void sy_gesture_init(sy_gesture_t *g, uint16_t hold_ms);
void sy_gesture_down(sy_gesture_t *g, int16_t x, int16_t y, uint32_t t, int16_t key, uint8_t gmask,
                     uint8_t fire);
void sy_gesture_move(sy_gesture_t *g, int16_t x, int16_t y, uint32_t t);
void sy_gesture_up(sy_gesture_t *g, uint32_t t);
void sy_gesture_tick(sy_gesture_t *g, uint32_t t);
bool sy_gesture_next(sy_gesture_t *g, sy_gev_t *ev);
/* Forget the current touch without emitting anything (page changed under the finger). */
void sy_gesture_reset(sy_gesture_t *g);
/* Raw panel point to page coordinates for a display rotation of 0 or 180 degrees. */
void sy_gesture_rotate(int16_t *x, int16_t *y, uint16_t rot, int16_t w, int16_t h);

#ifdef __cplusplus
}
#endif
