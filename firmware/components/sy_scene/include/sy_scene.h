/* sy_scene: the scene model as a pure reducer (spec 2, 3.2). Messages, touch samples and ticks
 * go in; effects come out. No LVGL, no IDF. */
#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#include "sy_gesture.h"
#include "sy_proto.h"

#ifdef __cplusplus
extern "C" {
#endif

#define SY_SC_MAX_PAGES 24
#define SY_SC_MAX_KEYS 25
#define SY_SC_MAX_LAYERS 8
#define SY_SC_TXT_MAX 96
#define SY_SC_MAX_TIMERS 8
#define SY_SC_ORDER_MAX 16
#define SY_SC_FMT_MAX 24
#define SY_SC_EFFECTS 64
#define SY_SC_PIPE_NONE 0xFF
#define SY_SC_SPARK_MAX 64 /* samples a spark layer keeps (spec 1.6: cap at most 64) */

/* returned by sy_scene_apply when the reply is sent later (page.show: after the transition) */
#define SY_SCENE_DEFER (-1)

typedef struct {
  uint32_t rev;
  uint32_t bg, strip_bg, strip_fg, strip_dim, mute, ok, warn, err, accent;
  uint8_t press_dy, ghost_opa;
  uint16_t flash_ms, hold_ms;
  uint32_t px_budget;
  uint8_t tr;
} sy_theme_t;

typedef struct {
  uint8_t i, y, st;
  bool known;     /* layer type drawn by this firmware */
  int16_t r[4];   /* relative to the key cell */
  uint32_t c, tc, bc;
  bool has_c;
  uint8_t opa, f, al, wr, ml, wd, bw, rad, dir;
  int16_t v;      /* 0..1000 */
  int16_t a0, a1;
  uint16_t an;
  uint8_t a[8];
  bool has_a;
  uint8_t src_id; /* 0 = none */
  uint8_t src_fmt;
  char src_tfmt[SY_SC_FMT_MAX];
  uint8_t dn, cap, fo; /* spark: samples held, capacity (default 32), fill opacity */
  union {
    char s[SY_SC_TXT_MAX + 1];      /* txt */
    uint8_t d[SY_SC_SPARK_MAX];     /* spark samples 0..255, oldest first */
  };
} sy_layer_t;

typedef struct {
  uint8_t k;
  int16_t r[4]; /* the cell, absolute logical px */
  uint8_t ins, rad, st, g, fire, off, pipe;
  uint32_t fill, h;
  uint8_t pl[4][8];
  uint8_t pl_mask; /* bit n: pl[n] present */
  uint8_t ring[8];
  bool has_ring;
  int32_t act[3];
  uint8_t act_n;
  uint8_t nl;
  sy_layer_t L[SY_SC_MAX_LAYERS];
} sy_key_t;

typedef struct {
  uint16_t p;
  uint32_t rev;
  uint8_t role;
  bool strip;
  bool has_tone;
  uint32_t tone;
  char title[33];
  uint32_t lru;
  uint32_t shown_seq; /* show_clock value when last shown (0 = never) */
  bool warned;
  uint8_t nkeys;
  sy_key_t keys[];
} sy_page_t;

typedef struct {
  bool set, run;
  uint8_t dir;
  uint32_t dur_ms, rem_ms, at_ms;
  uint8_t done_fx;
  uint16_t done_p, done_nav;
  uint8_t done_k;
  bool has_done_k;
  bool done_pending; /* finished while no session: report in timerState */
  int64_t done_epoch;
} sy_timer_t;

typedef enum {
  SY_EFF_SHOW_PAGE,    /* p, a = transition, b = dir, req_id (0 = none) */
  SY_EFF_SHOW_NATIVE,  /* a = 0 offline/idle screen */
  SY_EFF_REBUILD_KEY,  /* p, k (key index) */
  SY_EFF_UPDATE_LAYER, /* p, k (key index), i (layer index) */
  SY_EFF_KEY_STATE,    /* p, k (key index): plate / pressed / ghost / pipe */
  SY_EFF_ALL_KEYS,     /* every key of the shown page changes state (mode, theme) */
  SY_EFF_FX,           /* p, k (key index), a = fx kind */
  SY_EFF_TOAST,        /* a = kind, ms, data = text */
  SY_EFF_STRIP,        /* strip contents changed */
  SY_EFF_BACKLIGHT,    /* level, ms = fade */
  SY_EFF_EMIT,         /* data = complete message for the host */
  SY_EFF_SOURCES,      /* a = 1: 1 Hz text sources, 4: 4 Hz arcs and bars */
  SY_EFF_SETTINGS,     /* persist brightness and idle settings */
} sy_effect_kind_t;

typedef struct {
  sy_effect_kind_t kind;
  uint16_t p;
  uint8_t k, i, a, b;
  uint16_t ms;
  uint16_t level;
  uint32_t req_id;
  uint8_t len;
  uint8_t data[80];
} sy_effect_t;

typedef struct {
  /* true if the decoded asset cache holds `id` */
  bool (*asset_has)(void *ctx, const uint8_t id[8]);
  void *(*alloc)(void *ctx, size_t n);
  void (*free)(void *ctx, void *p);
  void *ctx;
} sy_scene_cfg_t;

typedef struct {
  uint8_t bri, dim_bri;
  uint16_t fade_ms;
  uint32_t dim_after_s, sleep_after_s, gone_ms;
  uint8_t home_gesture; /* SY_HOME_GESTURE_* (sys.set homeGesture) */
  uint8_t up_gesture;   /* SY_UP_GESTURE_* (sys.set swipeUp) */
} sy_settings_t;

typedef struct sy_scene {
  sy_scene_cfg_t cfg;
  sy_theme_t theme;
  sy_page_t *pages[SY_SC_MAX_PAGES];
  uint32_t lru_clock;
  uint32_t show_clock;
  /* bumped whenever the set of assets the resident pages reference may have changed
   * (page.put / patch / drop, a show): the owner re-ranks the asset cache */
  uint32_t refs_gen;
  uint16_t shown, prev_shown;
  bool native_shown;
  uint32_t scene_rev;
  uint16_t order[SY_SC_ORDER_MAX];
  uint8_t norder;
  uint16_t home, offline, lock;
  /* time */
  bool time_valid;
  int64_t epoch_base;
  uint32_t epoch_at;
  int16_t tz_min;
  sy_timer_t timers[SY_SC_MAX_TIMERS];
  /* link and mode */
  bool session, hello_done, ever_session;
  uint32_t last_rx;
  uint32_t boot_ms;
  uint8_t mode, host_state;
  char caption[33];
  /* settings and backlight */
  sy_settings_t set;
  uint8_t bl_state; /* SY_BL_ON / DIM / OFF */
  uint32_t last_touch;
  bool swallow;
  /* input */
  sy_gesture_t gest;
  int16_t pressed; /* key index on the shown page, -1 none */
  bool touch_down;
  /* effects */
  sy_effect_t eff[SY_SC_EFFECTS];
  uint8_t eh, en;
  uint32_t eff_dropped;
  uint32_t last_1hz, last_4hz;
  uint32_t now;
} sy_scene_t;

void sy_scene_init(sy_scene_t *s, const sy_scene_cfg_t *cfg, const sy_settings_t *set,
                   uint32_t now_ms);
/* Scene messages (theme, page.*, scene.set, fx, toast, timer.set, sys.time, sys.host,
 * asset.query is not here). Writes the reply body into `reply` (an empty buffer means {}).
 * Returns 0, SY_SCENE_DEFER or an error code. */
int sy_scene_apply(sy_scene_t *s, uint32_t type, uint32_t id, const uint8_t *body, size_t n,
                   uint32_t now_ms, sy_cbor_wr_t *reply);
void sy_scene_set_time(sy_scene_t *s, int64_t epoch_ms, int16_t tz_min, uint32_t now_ms);
void sy_scene_set_settings(sy_scene_t *s, const sy_settings_t *set);
/* Link status: a session is up and `last_rx_ms` is the time of the last valid frame. */
void sy_scene_link(sy_scene_t *s, bool session, uint32_t last_rx_ms);
void sy_scene_session_start(sy_scene_t *s); /* new nonce: events wait for sys.hello */
void sy_scene_hello_done(sy_scene_t *s, uint8_t host_state);

typedef enum { SY_TOUCH_SAMPLE_DOWN, SY_TOUCH_SAMPLE_MOVE, SY_TOUCH_SAMPLE_UP } sy_touch_kind_t;
typedef struct {
  sy_touch_kind_t kind;
  int16_t x, y;
} sy_touch_sample_t;
void sy_scene_touch(sy_scene_t *s, const sy_touch_sample_t *t, uint32_t now_ms);
void sy_scene_tick(sy_scene_t *s, uint32_t now_ms);
bool sy_scene_next_effect(sy_scene_t *s, sy_effect_t *e);
void sy_scene_asset_ready(sy_scene_t *s, const uint8_t id[8]);

/* queries used by sy_ui and the DeviceInfo reply */
const sy_page_t *sy_scene_page(const sy_scene_t *s, uint16_t p);
const sy_page_t *sy_scene_shown(const sy_scene_t *s);
typedef struct {
  bool pressed, ghost, active, busy, hidden;
} sy_key_visual_t;
sy_key_visual_t sy_scene_key_visual(const sy_scene_t *s, const sy_page_t *pg, int key_index);
/* Text a txt layer shows now (its `s`, or the bound source). */
void sy_scene_layer_text(const sy_scene_t *s, const sy_layer_t *L, char *out, size_t cap);
/* Value 0..1000 an arc / bar shows now (its `v`, or the bound source). */
int sy_scene_layer_value(const sy_scene_t *s, const sy_layer_t *L);
bool sy_scene_strftime(const sy_scene_t *s, const char *fmt, char *out, size_t cap);
const char *sy_scene_mode_name(uint8_t mode);
void sy_scene_write_info(const sy_scene_t *s, sy_cbor_wr_t *w); /* the DeviceInfo `scene` map */
int sy_scene_page_index(const sy_scene_t *s, uint16_t p);
uint32_t sy_scene_timer_remaining(const sy_scene_t *s, int x);

#ifdef __cplusplus
}
#endif
