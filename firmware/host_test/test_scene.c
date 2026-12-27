/* sy_scene: page.put + need list, patch, show (deferred reply), touch -> ev.key, mode machine. */
#include <stdlib.h>

#include "sy_scene.h"
#include "t.h"

static uint8_t s_have[8] = {0xAA, 1, 2, 3, 4, 5, 6, 7};
static bool has(void *ctx, const uint8_t id[8])
{
  (void)ctx;
  return memcmp(id, s_have, 8) == 0;
}
static void *al(void *ctx, size_t n)
{
  (void)ctx;
  return malloc(n);
}
static void fr(void *ctx, void *p)
{
  (void)ctx;
  free(p);
}

static int effects(sy_scene_t *s, sy_effect_t *out, int max)
{
  int n = 0;
  while (n < max && sy_scene_next_effect(s, &out[n])) n++;
  return n;
}

static int count(const sy_effect_t *e, int n, sy_effect_kind_t k)
{
  int c = 0;
  for (int i = 0; i < n; i++) c += e[i].kind == k;
  return c;
}

static const sy_effect_t *find_emit(const sy_effect_t *e, int n, uint32_t type)
{
  for (int i = 0; i < n; i++) {
    if (e[i].kind != SY_EFF_EMIT) continue;
    uint32_t t, id;
    if (sy_msg_peek(e[i].data, e[i].len, &t, &id) && t == type) return &e[i];
  }
  return NULL;
}

/* Page 1: 2 keys. Key 0 at (0,28,160,151), plate pl[0] = missing id, layers: rect + txt.
 * Key 1 at (160,28,160,151) with an img layer using an id the device has. */
static size_t build_page(uint8_t *buf, size_t cap, uint32_t rev)
{
  sy_cbor_wr_t w;
  sy_cbw_init(&w, buf, cap);
  sy_cbw_map(&w, 4);
  sy_cbw_kuint(&w, SY_K_P, 1);
  sy_cbw_kuint(&w, SY_K_REV, rev);
  sy_cbw_ktstr(&w, SY_K_TITLE, "Test");
  sy_cbw_uint(&w, SY_K_N);
  sy_cbw_array(&w, 2);
  /* key 0 */
  sy_cbw_map(&w, 4);
  sy_cbw_kuint(&w, SY_K_K, 0);
  sy_cbw_uint(&w, SY_K_R);
  sy_cbw_array(&w, 4);
  sy_cbw_uint(&w, 0);
  sy_cbw_uint(&w, 28);
  sy_cbw_uint(&w, 160);
  sy_cbw_uint(&w, 151);
  sy_cbw_uint(&w, SY_K_PL);
  sy_cbw_array(&w, 4);
  const uint8_t missing[8] = {0xBB, 9, 9, 9, 9, 9, 9, 9};
  sy_cbw_bstr(&w, missing, 8);
  sy_cbw_null(&w);
  sy_cbw_null(&w);
  sy_cbw_null(&w);
  sy_cbw_uint(&w, SY_K_N);
  sy_cbw_array(&w, 2);
  sy_cbw_map(&w, 4);
  sy_cbw_kuint(&w, SY_K_I, 0);
  sy_cbw_kuint(&w, SY_K_Y, SY_LAYER_RECT);
  sy_cbw_uint(&w, SY_K_R);
  sy_cbw_array(&w, 4);
  sy_cbw_uint(&w, 20);
  sy_cbw_uint(&w, 20);
  sy_cbw_uint(&w, 40);
  sy_cbw_uint(&w, 30);
  sy_cbw_kuint(&w, SY_K_C, 0x3366CC);
  sy_cbw_map(&w, 5);
  sy_cbw_kuint(&w, SY_K_I, 1);
  sy_cbw_kuint(&w, SY_K_Y, SY_LAYER_TXT);
  sy_cbw_uint(&w, SY_K_R);
  sy_cbw_array(&w, 4);
  sy_cbw_uint(&w, 10);
  sy_cbw_uint(&w, 100);
  sy_cbw_uint(&w, 140);
  sy_cbw_uint(&w, 30);
  sy_cbw_ktstr(&w, SY_K_S, "37%");
  sy_cbw_kuint(&w, 999, 1); /* unknown key: skipped */
  /* key 1 */
  sy_cbw_map(&w, 3);
  sy_cbw_kuint(&w, SY_K_K, 1);
  sy_cbw_uint(&w, SY_K_R);
  sy_cbw_array(&w, 4);
  sy_cbw_uint(&w, 160);
  sy_cbw_uint(&w, 28);
  sy_cbw_uint(&w, 160);
  sy_cbw_uint(&w, 151);
  sy_cbw_uint(&w, SY_K_N);
  sy_cbw_array(&w, 1);
  sy_cbw_map(&w, 4);
  sy_cbw_kuint(&w, SY_K_I, 0);
  sy_cbw_kuint(&w, SY_K_Y, SY_LAYER_IMG);
  sy_cbw_uint(&w, SY_K_R);
  sy_cbw_array(&w, 4);
  sy_cbw_uint(&w, 0);
  sy_cbw_uint(&w, 0);
  sy_cbw_uint(&w, 8);
  sy_cbw_uint(&w, 8);
  sy_cbw_uint(&w, SY_K_A);
  sy_cbw_bstr(&w, s_have, 8);
  return w.ovf ? 0 : w.len;
}

int main(void)
{
  static sy_scene_t s;
  sy_scene_cfg_t cfg = {.asset_has = has, .alloc = al, .free = fr};
  sy_settings_t set = {.bri = 255, .dim_bri = 96, .gone_ms = 20000, .dim_after_s = 120};
  sy_scene_init(&s, &cfg, &set, 0);
  sy_effect_t e[64];
  int n = effects(&s, e, 64);
  CHECK_EQ(count(e, n, SY_EFF_SHOW_NATIVE), 1);

  sy_scene_session_start(&s);
  sy_scene_link(&s, true, 0);
  sy_scene_hello_done(&s, SY_HOST_LIVE);
  effects(&s, e, 64);

  uint8_t body[1024], rep[512];
  size_t bn = build_page(body, sizeof body, 77);
  CHECK(bn > 0);
  sy_cbor_wr_t w;
  sy_cbw_init(&w, rep, sizeof rep);
  CHECK_EQ(sy_scene_apply(&s, SY_T_PAGE_PUT, 5, body, bn, 10, &w), 0);
  /* reply: {156: [h'BB09...']} -> A1 18 9C 81 48 BB ... */
  CHECK_EQ(w.len, 13);
  CHECK(rep[0] == 0xA1 && rep[1] == 0x18 && rep[2] == 0x9C && rep[3] == 0x81 && rep[5] == 0xBB);
  const sy_page_t *pg = sy_scene_page(&s, 1);
  CHECK(pg != NULL);
  CHECK_EQ(pg->nkeys, 2);
  CHECK_EQ(pg->keys[0].nl, 2);
  CHECK_EQ(pg->keys[0].L[0].c, 0x3366CC);
  CHECK(strcmp(pg->keys[0].L[1].s, "37%") == 0);
  CHECK_EQ(pg->keys[1].L[0].y, SY_LAYER_IMG);

  /* show: deferred reply, SHOW_PAGE effect and ev.page */
  const uint8_t show[] = {0xA1, 0x01, 0x01};
  sy_cbw_init(&w, rep, sizeof rep);
  CHECK_EQ(sy_scene_apply(&s, SY_T_PAGE_SHOW, 6, show, sizeof show, 20, &w), SY_SCENE_DEFER);
  n = effects(&s, e, 64);
  CHECK_EQ(count(e, n, SY_EFF_SHOW_PAGE), 1);
  CHECK(find_emit(e, n, SY_T_EV_PAGE) != NULL);
  for (int i = 0; i < n; i++)
    if (e[i].kind == SY_EFF_SHOW_PAGE) CHECK_EQ(e[i].req_id, 6);
  /* the shown page lacks key 0's plate: ev.need {n: [h'BB09...']} right away, so the host can
   * send it without waiting for a page.put */
  const sy_effect_t *nd = find_emit(e, n, SY_T_EV_NEED);
  CHECK(nd != NULL);
  if (nd) {
    uint8_t want[32];
    const size_t wn = t_hex("83 18 85 00 A1 0D 81 48 BB 09 09 09 09 09 09 09", want);
    CHECK_EQ(nd->len, wn);
    CHECK(memcmp(nd->data, want, wn) == 0);
  }
  CHECK_EQ(sy_scene_page(&s, 1)->shown_seq, s.show_clock);
  const uint32_t gen0 = s.refs_gen;

  /* patch: key 0 layer 1 text */
  uint8_t pb[64];
  sy_cbw_init(&w, pb, sizeof pb);
  sy_cbw_map(&w, 2);
  sy_cbw_kuint(&w, SY_K_P, 1);
  sy_cbw_uint(&w, SY_K_N);
  sy_cbw_array(&w, 1);
  sy_cbw_array(&w, 3);
  sy_cbw_uint(&w, 0);
  sy_cbw_uint(&w, 1);
  sy_cbw_map(&w, 1);
  sy_cbw_ktstr(&w, SY_K_S, "42%");
  sy_cbor_wr_t rw;
  sy_cbw_init(&rw, rep, sizeof rep);
  CHECK_EQ(sy_scene_apply(&s, SY_T_PAGE_PATCH, 0, pb, w.len, 30, &rw), 0);
  n = effects(&s, e, 64);
  CHECK_EQ(count(e, n, SY_EFF_UPDATE_LAYER), 1);
  CHECK(strcmp(sy_scene_page(&s, 1)->keys[0].L[1].s, "42%") == 0);
  CHECK(s.refs_gen != gen0); /* a patch may change referenced assets: the cache is re-ranked */

  /* spark: add layer 5 on key 1 with d = 40 samples and cap 36 (cap after d on the wire), then
   * push 3; the model keeps the newest 64, the drawing the newest `cap` */
  uint8_t sb[160], samples[40];
  for (int i = 0; i < 40; i++) samples[i] = (uint8_t)(i * 5);
  sy_cbw_init(&w, sb, sizeof sb);
  sy_cbw_map(&w, 2);
  sy_cbw_kuint(&w, SY_K_P, 1);
  sy_cbw_uint(&w, SY_K_N);
  sy_cbw_array(&w, 1);
  sy_cbw_array(&w, 3);
  sy_cbw_uint(&w, 1);
  sy_cbw_uint(&w, 5);
  sy_cbw_map(&w, 6);
  sy_cbw_kuint(&w, SY_K_Y, SY_LAYER_SPARK);
  sy_cbw_uint(&w, SY_K_R);
  sy_cbw_array(&w, 4);
  sy_cbw_uint(&w, 8);
  sy_cbw_uint(&w, 100);
  sy_cbw_uint(&w, 140);
  sy_cbw_uint(&w, 28);
  sy_cbw_uint(&w, SY_K_D);
  sy_cbw_bstr(&w, samples, 40);
  sy_cbw_kuint(&w, SY_K_CAP, 36);
  sy_cbw_kuint(&w, SY_K_C, 0x30D158);
  sy_cbw_kuint(&w, SY_K_FO, 80);
  sy_cbw_init(&rw, rep, sizeof rep);
  CHECK_EQ(sy_scene_apply(&s, SY_T_PAGE_PATCH, 0, sb, w.len, 31, &rw), 0);
  n = effects(&s, e, 64);
  CHECK_EQ(count(e, n, SY_EFF_REBUILD_KEY), 1);
  const sy_layer_t *sp = &sy_scene_page(&s, 1)->keys[1].L[1];
  CHECK_EQ(sp->y, SY_LAYER_SPARK);
  CHECK(sp->known);
  CHECK_EQ(sp->dn, 40);
  CHECK_EQ(sp->cap, 36);
  CHECK_EQ(sp->fo, 80);
  CHECK_EQ(sp->d[39], 195);
  /* push [7, 8, 9]: appended, nothing resent */
  const uint8_t more[3] = {7, 8, 9};
  sy_cbw_init(&w, sb, sizeof sb);
  sy_cbw_map(&w, 2);
  sy_cbw_kuint(&w, SY_K_P, 1);
  sy_cbw_uint(&w, SY_K_N);
  sy_cbw_array(&w, 1);
  sy_cbw_array(&w, 3);
  sy_cbw_uint(&w, 1);
  sy_cbw_uint(&w, 5);
  sy_cbw_map(&w, 1);
  sy_cbw_uint(&w, SY_K_PUSH);
  sy_cbw_bstr(&w, more, 3);
  CHECK_EQ(sy_scene_apply(&s, SY_T_PAGE_PATCH, 0, sb, w.len, 32, &rw), 0);
  n = effects(&s, e, 64);
  CHECK_EQ(count(e, n, SY_EFF_UPDATE_LAYER), 1);
  CHECK_EQ(sp->dn, 43);
  CHECK_EQ(sp->d[42], 9);
  CHECK_EQ(sp->d[0], 0);
  /* 30 more pushes of 1: the oldest fall off at 64 */
  for (int i = 0; i < 30; i++) {
    const uint8_t one = (uint8_t)(100 + i);
    sy_cbw_init(&w, sb, sizeof sb);
    sy_cbw_map(&w, 2);
    sy_cbw_kuint(&w, SY_K_P, 1);
    sy_cbw_uint(&w, SY_K_N);
    sy_cbw_array(&w, 1);
    sy_cbw_array(&w, 3);
    sy_cbw_uint(&w, 1);
    sy_cbw_uint(&w, 5);
    sy_cbw_map(&w, 1);
    sy_cbw_uint(&w, SY_K_PUSH);
    sy_cbw_bstr(&w, &one, 1);
    CHECK_EQ(sy_scene_apply(&s, SY_T_PAGE_PATCH, 0, sb, w.len, 33, &rw), 0);
  }
  effects(&s, e, 64);
  CHECK_EQ(sp->dn, 64);
  CHECK_EQ(sp->d[63], 129);
  CHECK_EQ(sp->d[0], 9 * 5); /* 73 samples arrived, the first 9 fell off */
  /* `d` on a txt layer is ignored: the two share storage */
  CHECK(strcmp(sy_scene_page(&s, 1)->keys[0].L[1].s, "42%") == 0);

  /* tap on key 0: press visual first, then ev.key tap */
  sy_touch_sample_t t = {SY_TOUCH_SAMPLE_DOWN, 50, 60};
  sy_scene_link(&s, true, 40);
  sy_scene_touch(&s, &t, 40);
  n = effects(&s, e, 64);
  CHECK_EQ(count(e, n, SY_EFF_KEY_STATE), 1);
  CHECK(sy_scene_key_visual(&s, sy_scene_shown(&s), 0).pressed);
  t.kind = SY_TOUCH_SAMPLE_UP;
  sy_scene_touch(&s, &t, 100);
  n = effects(&s, e, 64);
  const sy_effect_t *k = find_emit(e, n, SY_T_EV_KEY);
  CHECK(k != NULL);
  /* 83 18 80 00 A5 01 01 02 00 0A 03 14 18 3C 13 18 64 */
  if (k) {
    uint8_t want[32];
    size_t wn = t_hex("83 18 80 00 A5 01 01 02 00 0A 03 14 18 3C 13 18 64", want);
    CHECK_EQ(k->len, wn);
    CHECK(memcmp(k->data, want, wn) == 0);
  }
  sy_scene_tick(&s, 120);
  n = effects(&s, e, 64);
  CHECK(!sy_scene_key_visual(&s, sy_scene_shown(&s), 0).pressed);

  /* home gesture: off in these settings, so a strip swipe down emits nothing; on, it emits
   * ev.swipe {e: 4 down, edge: true, from: 1, to: null} and the host navigates */
  {
    sy_touch_sample_t h = {SY_TOUCH_SAMPLE_DOWN, 240, 6};
    sy_scene_touch(&s, &h, 130);
    h.kind = SY_TOUCH_SAMPLE_MOVE;
    h.y = 130;
    sy_scene_touch(&s, &h, 230);
    h.kind = SY_TOUCH_SAMPLE_UP;
    sy_scene_touch(&s, &h, 240);
    n = effects(&s, e, 64);
    CHECK(find_emit(e, n, SY_T_EV_SWIPE) == NULL);
    sy_settings_t on = s.set;
    on.home_gesture = SY_HOME_GESTURE_EDGE_SWIPE_DOWN;
    sy_scene_set_settings(&s, &on);
    effects(&s, e, 64);
    h.kind = SY_TOUCH_SAMPLE_DOWN;
    h.y = 6;
    sy_scene_touch(&s, &h, 300);
    h.kind = SY_TOUCH_SAMPLE_MOVE;
    h.y = 130;
    sy_scene_touch(&s, &h, 400);
    h.kind = SY_TOUCH_SAMPLE_UP;
    sy_scene_touch(&s, &h, 410);
    n = effects(&s, e, 64);
    const sy_effect_t *sw = find_emit(e, n, SY_T_EV_SWIPE);
    CHECK(sw != NULL);
    if (sw) {
      uint8_t want[32];
      const size_t wn = t_hex("83 18 81 00 A4 0A 04 18 93 F5 18 94 01 18 95 F6", want);
      CHECK_EQ(sw->len, wn);
      CHECK(memcmp(sw->data, want, wn) == 0);
    }
    CHECK_EQ(count(e, n, SY_EFF_SHOW_PAGE), 0); /* with a host, the host decides */
  }

  /* up gesture: off by default, so a swipe up from the bottom edge emits nothing; on, it emits
   * ev.swipe {e: 3 up, edge: true, from: 1, to: null} and never navigates on its own */
  {
    sy_touch_sample_t h = {SY_TOUCH_SAMPLE_DOWN, 240, 474};
    sy_scene_touch(&s, &h, 500);
    h.kind = SY_TOUCH_SAMPLE_MOVE;
    h.y = 350;
    sy_scene_touch(&s, &h, 600);
    h.kind = SY_TOUCH_SAMPLE_UP;
    sy_scene_touch(&s, &h, 610);
    n = effects(&s, e, 64);
    CHECK(find_emit(e, n, SY_T_EV_SWIPE) == NULL);
    sy_settings_t on = s.set;
    on.up_gesture = SY_UP_GESTURE_EDGE_SWIPE_UP;
    sy_scene_set_settings(&s, &on);
    effects(&s, e, 64);
    h.kind = SY_TOUCH_SAMPLE_DOWN;
    h.y = 474;
    sy_scene_touch(&s, &h, 700);
    h.kind = SY_TOUCH_SAMPLE_MOVE;
    h.y = 350;
    sy_scene_touch(&s, &h, 800);
    h.kind = SY_TOUCH_SAMPLE_UP;
    sy_scene_touch(&s, &h, 810);
    n = effects(&s, e, 64);
    const sy_effect_t *sw = find_emit(e, n, SY_T_EV_SWIPE);
    CHECK(sw != NULL);
    if (sw) {
      uint8_t want[32];
      const size_t wn = t_hex("83 18 81 00 A4 0A 03 18 93 F5 18 94 01 18 95 F6", want);
      CHECK_EQ(sw->len, wn);
      CHECK(memcmp(sw->data, want, wn) == 0);
    }
    CHECK_EQ(count(e, n, SY_EFF_SHOW_PAGE), 0);
  }

  /* mode machine: live -> stale at 3 s -> gone at 6 s (ghost) -> offline at 20 s */
  sy_scene_tick(&s, 2000);
  CHECK_EQ(s.mode, SY_MODE_LIVE);
  sy_scene_tick(&s, 3100);
  CHECK_EQ(s.mode, SY_MODE_STALE);
  sy_scene_tick(&s, 6100);
  CHECK_EQ(s.mode, SY_MODE_GONE);
  CHECK(sy_scene_key_visual(&s, sy_scene_shown(&s), 0).ghost);
  effects(&s, e, 64);
  /* a ghost key tap: deny locally, no event */
  t.kind = SY_TOUCH_SAMPLE_DOWN;
  sy_scene_touch(&s, &t, 6200);
  t.kind = SY_TOUCH_SAMPLE_UP;
  sy_scene_touch(&s, &t, 6250);
  n = effects(&s, e, 64);
  CHECK(find_emit(e, n, SY_T_EV_KEY) == NULL);
  CHECK_EQ(count(e, n, SY_EFF_TOAST), 1);
  sy_scene_tick(&s, 20100);
  CHECK_EQ(s.mode, SY_MODE_OFFLINE);
  n = effects(&s, e, 64);
  CHECK_EQ(count(e, n, SY_EFF_SHOW_NATIVE), 1);
  CHECK_EQ(count(e, n, SY_EFF_BACKLIGHT), 1);
  /* back: valid frames again -> live, backlight restored */
  sy_scene_link(&s, true, 21000);
  sy_scene_tick(&s, 21000);
  CHECK_EQ(s.mode, SY_MODE_LIVE);
  n = effects(&s, e, 64);
  CHECK_EQ(count(e, n, SY_EFF_BACKLIGHT), 1);
  const sy_effect_t *st = find_emit(e, n, SY_T_EV_STATE);
  CHECK(st != NULL);

  /* same rev again: no-op, still answers need */
  sy_cbw_init(&w, rep, sizeof rep);
  CHECK_EQ(sy_scene_apply(&s, SY_T_PAGE_PUT, 7, body, bn, 21100, &w), 0);
  n = effects(&s, e, 64);
  CHECK_EQ(count(e, n, SY_EFF_SHOW_PAGE), 0);

  /* strftime */
  sy_scene_set_time(&s, 1795867200000ll, -180, 21100); /* 2026-11-28 12:00 UTC */
  char buf[32];
  sy_scene_strftime(&s, "%H:%M %a %d %b %Y %j", buf, sizeof buf);
  CHECK(strcmp(buf, "09:00 Sat 28 Nov 2026 332") == 0);
  if (strcmp(buf, "09:00 Sat 28 Nov 2026 332") != 0) fprintf(stderr, "strftime: %s\n", buf);
  T_DONE();
}
