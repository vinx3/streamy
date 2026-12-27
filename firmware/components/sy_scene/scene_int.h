/* Internal helpers shared by the sy_scene sources. */
#pragma once

#include "sy_scene.h"

void sc_push(sy_scene_t *s, const sy_effect_t *e);
void sc_push_simple(sy_scene_t *s, sy_effect_kind_t kind, uint16_t p, uint8_t k, uint8_t i,
                    uint8_t a);
bool sc_can_emit(const sy_scene_t *s);
/* Emit a host event: [type, 0, body] where body was written into w (complete map). */
void sc_emit(sy_scene_t *s, uint32_t type, const uint8_t *body, size_t n);
void sc_emit_page(sy_scene_t *s, uint16_t p, uint8_t cause);
void sc_emit_state(sy_scene_t *s);
void sc_emit_warn(sy_scene_t *s, uint8_t e, uint16_t p, int k, int i);
void sc_emit_need_page(sy_scene_t *s, uint16_t p);
/* ev.need {n} for every asset `pg` references that the cache lacks (several events of at most
 * SC_NEED_PER_EVENT ids). Returns how many ids were reported. */
#define SC_NEED_PER_EVENT 7
int sc_emit_need_assets(sy_scene_t *s, const sy_page_t *pg);
/* model.c: the assets `pg` references and the cache lacks (at most `max`, deduplicated). */
int sc_missing_assets(sy_scene_t *s, const sy_page_t *pg, uint8_t (*out)[8], int max);

/* model.c */
void sc_layer_defaults(sy_layer_t *L);
void sc_key_defaults(sy_key_t *K);
/* Decode `n` map entries into a layer. `saw_y` / `saw_r` report whether y and r were present. */
void sc_decode_layer(sy_layer_t *L, sy_cbor_rd_t *r, size_t n, bool *saw_y, bool *saw_r);
/* Decode `n` map entries into a key. Layers (`n` key) only when `with_layers`. Returns a bit set
 * of what changed: 1 = state only, 2 = anything else. */
int sc_decode_key(sy_key_t *K, sy_cbor_rd_t *r, size_t n, bool with_layers);
int sc_page_put(sy_scene_t *s, const uint8_t *body, size_t n, sy_cbor_wr_t *reply);
int sc_find_key(const sy_page_t *pg, uint8_t k);
int sc_find_layer(const sy_key_t *K, uint8_t i);
sy_page_t *sc_page_mut(sy_scene_t *s, uint16_t p);
void sc_drop_page(sy_scene_t *s, uint16_t p);

/* patch.c */
int sc_page_patch(sy_scene_t *s, const uint8_t *body, size_t n);

/* sources.c */
void sc_timers_tick(sy_scene_t *s);
int sc_timer_set(sy_scene_t *s, const uint8_t *body, size_t n);
void sc_timer_op(sy_scene_t *s, int x, int op);
bool sc_any_timer_running(const sy_scene_t *s);
int64_t sc_epoch_now(const sy_scene_t *s);

/* mode.c */
void sc_mode_tick(sy_scene_t *s);
bool sc_mode_ghosts(uint8_t mode);
void sc_backlight(sy_scene_t *s, uint8_t level, uint16_t fade, uint8_t state);
void sc_show(sy_scene_t *s, uint16_t p, uint8_t tr, uint8_t dir, uint32_t req_id, uint8_t cause);
