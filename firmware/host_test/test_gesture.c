/* Gesture arbitration (spec 2.3). */
#include "sy_gesture.h"
#include "t.h"

static int collect(sy_gesture_t *g, sy_gev_t *out, int max)
{
  int n = 0;
  while (n < max && sy_gesture_next(g, &out[n])) n++;
  return n;
}

static int count_kind(const sy_gev_t *e, int n, sy_gev_kind_t k)
{
  int c = 0;
  for (int i = 0; i < n; i++) c += e[i].kind == k;
  return c;
}

/* One scripted drag: down at (x, y0) on `key` at t, moves in 8 steps to (x + dx, y0 + dy) over
 * `ms`, then up. Returns every event in `out`. */
static int drag(sy_gesture_t *g, int16_t x, int16_t y0, int dx, int dy, uint32_t t, uint32_t ms,
                int16_t key, sy_gev_t *out)
{
  sy_gesture_down(g, x, y0, t, key, 0x01, 0);
  for (int i = 1; i <= 8; i++) {
    sy_gesture_move(g, (int16_t)(x + dx * i / 8), (int16_t)(y0 + dy * i / 8), t + ms * (uint32_t)i / 8);
  }
  sy_gesture_up(g, t + ms + 5);
  sy_gesture_tick(g, t + ms + 500);
  return collect(g, out, 16);
}

static const sy_gev_t *swipe_of(const sy_gev_t *e, int n)
{
  for (int i = 0; i < n; i++)
    if (e[i].kind == SY_GEV_SWIPE) return &e[i];
  return NULL;
}

/* The home gesture (swipe down from the top edge). */
static void test_home(void)
{
  sy_gesture_t g;
  sy_gev_t ev[16];
  sy_gesture_init(&g, 80);
  CHECK_EQ(g.home, SY_HOME_GESTURE_EDGE_SWIPE_DOWN); /* on by default */

  /* valid: from y = 10 (the strip, no key under it), 120 px down in 200 ms */
  int n = drag(&g, 240, 10, 6, 120, 10000, 200, -1, ev);
  const sy_gev_t *sw = swipe_of(ev, n);
  CHECK(sw != NULL);
  if (sw) {
    CHECK_EQ(sw->dir, 4);
    CHECK(sw->edge);
  }
  CHECK_EQ(count_kind(ev, n, SY_GEV_TAP), 0);

  /* the zone edge: y = 27 counts, y = 28 does not */
  n = drag(&g, 240, 27, 0, 100, 11000, 200, -1, ev);
  CHECK(swipe_of(ev, n) != NULL);
  n = drag(&g, 240, 28, 0, 100, 12000, 200, -1, ev);
  CHECK(swipe_of(ev, n) == NULL);

  /* the same swipe starting at y = 60 on a key is not home: exactly as before, the press shows,
   * the finger leaves the slop, release gives no tap and no event besides the visuals */
  n = drag(&g, 240, 60, 6, 120, 13000, 200, 2, ev);
  CHECK(swipe_of(ev, n) == NULL);
  CHECK_EQ(count_kind(ev, n, SY_GEV_TAP), 0);
  CHECK_EQ(count_kind(ev, n, SY_GEV_CANCEL), 0);
  CHECK_EQ(count_kind(ev, n, SY_GEV_PRESS_ON), 1);
  CHECK_EQ(count_kind(ev, n, SY_GEV_PRESS_OFF), 1);

  /* too short (40 px), too slow (48 px only after 400 ms), too diagonal (60 down, 40 across) */
  n = drag(&g, 240, 10, 0, 40, 14000, 150, -1, ev);
  CHECK(swipe_of(ev, n) == NULL);
  n = drag(&g, 240, 10, 0, 56, 15000, 600, -1, ev); /* 48 px only after 514 ms */
  CHECK(swipe_of(ev, n) == NULL);
  n = drag(&g, 240, 10, 40, 60, 16000, 200, -1, ev);
  CHECK(swipe_of(ev, n) == NULL);

  /* a horizontal swipe that starts in the strip still pages (left, edge) */
  n = drag(&g, 300, 10, -100, 4, 17000, 200, -1, ev);
  sw = swipe_of(ev, n);
  CHECK(sw != NULL);
  if (sw) {
    CHECK_EQ(sw->dir, 1);
    CHECK(sw->edge);
  }

  /* strip hidden: a key reaches y = 0. A tap in the zone still taps it; a swipe down from the
   * same spot is home and cancels the press (no tap, pressed visual released, cancel for a key
   * that had a down event) */
  sy_gesture_down(&g, 100, 8, 18000, 0, 0x01, 0);
  sy_gesture_up(&g, 18040);
  sy_gesture_tick(&g, 18200);
  n = collect(&g, ev, 16);
  CHECK_EQ(count_kind(ev, n, SY_GEV_TAP), 1);
  sy_gesture_down(&g, 100, 8, 19000, 0, 0x09, 0); /* tap + down events */
  for (int i = 1; i <= 8; i++) sy_gesture_move(&g, 100, (int16_t)(8 + 15 * i), 19000 + 25u * (uint32_t)i);
  sy_gesture_up(&g, 19250);
  sy_gesture_tick(&g, 19500);
  n = collect(&g, ev, 16);
  CHECK(swipe_of(ev, n) != NULL);
  CHECK_EQ(count_kind(ev, n, SY_GEV_TAP), 0);
  CHECK_EQ(count_kind(ev, n, SY_GEV_CANCEL), 1);
  CHECK_EQ(count_kind(ev, n, SY_GEV_PRESS_OFF), 1);

  /* rotation 180: the physical bottom row of the panel is the top of the image */
  int16_t x = 240, y = 475;
  sy_gesture_rotate(&x, &y, 180, 480, 480);
  CHECK_EQ(y, 4);
  CHECK_EQ(x, 239);
  int16_t ex = 239, ey = 355; /* the finger moved 120 px up the panel = down the image */
  sy_gesture_rotate(&ex, &ey, 180, 480, 480);
  n = drag(&g, x, y, ex - x, ey - y, 20000, 200, -1, ev);
  sw = swipe_of(ev, n);
  CHECK(sw != NULL && sw->dir == 4);
  x = 240, y = 4; /* at 0 degrees nothing changes */
  sy_gesture_rotate(&x, &y, 0, 480, 480);
  CHECK_EQ(y, 4);

  /* off: the strip swipe down is an ordinary touch again; reset keeps the setting */
  g.home = SY_HOME_GESTURE_OFF;
  sy_gesture_reset(&g);
  CHECK_EQ(g.home, SY_HOME_GESTURE_OFF);
  n = drag(&g, 240, 10, 0, 120, 21000, 200, -1, ev);
  CHECK(swipe_of(ev, n) == NULL);
  n = drag(&g, 100, 8, 0, 120, 22000, 200, 0, ev);
  CHECK(swipe_of(ev, n) == NULL);
  CHECK_EQ(count_kind(ev, n, SY_GEV_CANCEL), 0);
}

/* The up gesture (swipe up from the bottom edge, sys.set swipeUp). */
static void test_up(void)
{
  sy_gesture_t g;
  sy_gev_t ev[16];
  sy_gesture_init(&g, 80);
  CHECK_EQ(g.up, SY_UP_GESTURE_OFF); /* off by default */

  /* off: a swipe up from the bottom row is an ordinary touch leaving the slop */
  int n = drag(&g, 240, 470, 6, -120, 30000, 200, 7, ev);
  CHECK(swipe_of(ev, n) == NULL);
  CHECK_EQ(count_kind(ev, n, SY_GEV_TAP), 0);

  /* on: the same drag is the gesture and takes the touch from the key under it */
  g.up = SY_UP_GESTURE_EDGE_SWIPE_UP;
  n = drag(&g, 240, 470, 6, -120, 31000, 200, 7, ev);
  const sy_gev_t *sw = swipe_of(ev, n);
  CHECK(sw != NULL);
  if (sw) {
    CHECK_EQ(sw->dir, 3);
    CHECK(sw->edge);
  }
  CHECK_EQ(count_kind(ev, n, SY_GEV_TAP), 0);
  CHECK_EQ(count_kind(ev, n, SY_GEV_PRESS_ON), 1);
  CHECK_EQ(count_kind(ev, n, SY_GEV_PRESS_OFF), 1);

  /* the zone edge: y = 448 counts, y = 447 does not */
  n = drag(&g, 240, 448, 0, -100, 32000, 200, 7, ev);
  CHECK(swipe_of(ev, n) != NULL);
  n = drag(&g, 240, 447, 0, -100, 33000, 200, 7, ev);
  CHECK(swipe_of(ev, n) == NULL);

  /* too short, too slow, too diagonal: not the gesture */
  n = drag(&g, 240, 470, 0, -40, 34000, 200, 7, ev);
  CHECK(swipe_of(ev, n) == NULL);
  n = drag(&g, 240, 470, 0, -120, 35000, 2000, 7, ev);
  CHECK(swipe_of(ev, n) == NULL);
  n = drag(&g, 240, 470, 30, -50, 36000, 200, 7, ev);
  CHECK(swipe_of(ev, n) == NULL);

  /* a tap on the bottom row still taps; a horizontal swipe there still pages */
  sy_gesture_down(&g, 240, 470, 37000, 7, 0x01, 0);
  sy_gesture_up(&g, 37040);
  sy_gesture_tick(&g, 37200);
  n = collect(&g, ev, 16);
  CHECK_EQ(count_kind(ev, n, SY_GEV_TAP), 1);
  n = drag(&g, 240, 470, -120, -6, 38000, 200, 7, ev);
  sw = swipe_of(ev, n);
  CHECK(sw != NULL);
  if (sw) CHECK_EQ(sw->dir, 1);

  /* reset keeps the setting; home is untouched by it */
  sy_gesture_reset(&g);
  CHECK_EQ(g.up, SY_UP_GESTURE_EDGE_SWIPE_UP);
  n = drag(&g, 240, 10, 0, 120, 39000, 200, -1, ev);
  sw = swipe_of(ev, n);
  CHECK(sw != NULL);
  if (sw) CHECK_EQ(sw->dir, 4);
}

int main(void)
{
  sy_gesture_t g;
  sy_gev_t ev[16];
  sy_gesture_init(&g, 80);

  /* quick tap: press visual at once, tap on release, release visual after hold_ms */
  sy_gesture_down(&g, 100, 100, 1000, 3, 0x01, 0);
  int n = collect(&g, ev, 16);
  CHECK_EQ(n, 1);
  CHECK_EQ(ev[0].kind, SY_GEV_PRESS_ON);
  sy_gesture_up(&g, 1030);
  n = collect(&g, ev, 16);
  CHECK_EQ(n, 1);
  CHECK_EQ(ev[0].kind, SY_GEV_TAP);
  CHECK_EQ(ev[0].held_ms, 30);
  sy_gesture_tick(&g, 1070);
  CHECK_EQ(collect(&g, ev, 16), 0);
  sy_gesture_tick(&g, 1080);
  n = collect(&g, ev, 16);
  CHECK_EQ(n, 1);
  CHECK_EQ(ev[0].kind, SY_GEV_PRESS_OFF);

  /* long press only with bit1; release emits no tap */
  sy_gesture_down(&g, 100, 100, 2000, 1, 0x03, 0);
  collect(&g, ev, 16);
  sy_gesture_tick(&g, 2449);
  CHECK_EQ(collect(&g, ev, 16), 0);
  sy_gesture_tick(&g, 2450);
  n = collect(&g, ev, 16);
  CHECK_EQ(n, 1);
  CHECK_EQ(ev[0].kind, SY_GEV_LONG);
  sy_gesture_up(&g, 2600);
  n = collect(&g, ev, 16);
  CHECK_EQ(n, 1);
  CHECK_EQ(ev[0].kind, SY_GEV_PRESS_OFF);

  /* without bit1 a long hold still taps on release */
  sy_gesture_down(&g, 100, 100, 3000, 1, 0x01, 0);
  collect(&g, ev, 16);
  sy_gesture_tick(&g, 3600);
  CHECK_EQ(collect(&g, ev, 16), 0);
  sy_gesture_up(&g, 3700);
  n = collect(&g, ev, 16);
  CHECK_EQ(ev[0].kind, SY_GEV_TAP);

  /* slide out of the 12 px slop: no tap */
  sy_gesture_down(&g, 100, 100, 4000, 1, 0x01, 0);
  collect(&g, ev, 16);
  sy_gesture_move(&g, 100, 120, 4100);
  sy_gesture_up(&g, 4200);
  n = collect(&g, ev, 16);
  CHECK_EQ(n, 1);
  CHECK_EQ(ev[0].kind, SY_GEV_PRESS_OFF);

  /* swipe left with down/up bits: cancel, press off, swipe; edge flag */
  sy_gesture_down(&g, 470, 200, 5000, 2, 0x19, 0);
  n = collect(&g, ev, 16);
  CHECK_EQ(n, 2);
  CHECK_EQ(ev[1].kind, SY_GEV_DOWN);
  sy_gesture_move(&g, 420, 205, 5100);
  n = collect(&g, ev, 16);
  CHECK_EQ(n, 3);
  CHECK_EQ(ev[0].kind, SY_GEV_CANCEL);
  CHECK_EQ(ev[1].kind, SY_GEV_PRESS_OFF);
  CHECK_EQ(ev[2].kind, SY_GEV_SWIPE);
  CHECK_EQ(ev[2].dir, 1);
  CHECK(ev[2].edge);
  sy_gesture_up(&g, 5200);
  CHECK_EQ(collect(&g, ev, 16), 0);

  /* too slow to be a swipe */
  sy_gesture_down(&g, 200, 200, 6000, -1, 0, 0);
  sy_gesture_move(&g, 100, 200, 6400);
  CHECK_EQ(collect(&g, ev, 16), 0);
  sy_gesture_up(&g, 6500);

  /* fire on down */
  sy_gesture_down(&g, 200, 200, 7000, 0, 0x01, 1);
  n = collect(&g, ev, 16);
  CHECK_EQ(n, 2);
  CHECK_EQ(ev[1].kind, SY_GEV_TAP);
  sy_gesture_up(&g, 7100);
  n = collect(&g, ev, 16);
  CHECK_EQ(n, 1);
  CHECK_EQ(ev[0].kind, SY_GEV_PRESS_OFF);
  test_home();
  test_up();
  T_DONE();
}
