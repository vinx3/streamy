/* sy_proto: CBOR subset of spec 1.6 (definite lengths; uint, nint, bstr, tstr, array, map,
 * false/true/null) and the [t, id, body] message envelope. Portable C, no IDF. */
#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#include "sy_proto_gen.h"

#ifdef __cplusplus
extern "C" {
#endif

#define SY_CBOR_MAX_DEPTH 8

enum {
  SY_CB_UINT = 0,
  SY_CB_NINT = 1,
  SY_CB_BSTR = 2,
  SY_CB_TSTR = 3,
  SY_CB_ARRAY = 4,
  SY_CB_MAP = 5,
  SY_CB_SIMPLE = 7,
};

typedef struct {
  const uint8_t *p;
  const uint8_t *end;
  bool err;
} sy_cbor_rd_t;

void sy_cbor_rd_init(sy_cbor_rd_t *r, const uint8_t *buf, size_t n);
/* Validate a whole item: well-formed, allowed subset, nesting <= max_depth. Returns 0 if valid,
 * SY_ERR_RANGE if too deep, SY_ERR_BAD_ARG if malformed. */
int sy_cbor_check(const uint8_t *buf, size_t n, int max_depth);
/* Peek at the next item: major type and argument (no consume). false at end or error. */
bool sy_cbor_peek(const sy_cbor_rd_t *r, uint8_t *major, uint64_t *arg);
bool sy_cbor_uint(sy_cbor_rd_t *r, uint64_t *v);
bool sy_cbor_int(sy_cbor_rd_t *r, int64_t *v); /* uint or nint */
bool sy_cbor_bstr(sy_cbor_rd_t *r, const uint8_t **p, size_t *n);
bool sy_cbor_tstr(sy_cbor_rd_t *r, const char **p, size_t *n);
bool sy_cbor_array(sy_cbor_rd_t *r, size_t *n);
bool sy_cbor_map(sy_cbor_rd_t *r, size_t *n);
bool sy_cbor_bool(sy_cbor_rd_t *r, bool *v);
bool sy_cbor_is_null(const sy_cbor_rd_t *r);
bool sy_cbor_skip(sy_cbor_rd_t *r);
/* Convenience: read an int and clamp it to [lo, hi]; skips (and returns false) on another type. */
bool sy_cbor_int_clamped(sy_cbor_rd_t *r, int64_t lo, int64_t hi, int64_t *v);

typedef struct {
  uint8_t *buf;
  size_t cap;
  size_t len;
  bool ovf;
} sy_cbor_wr_t;

void sy_cbw_init(sy_cbor_wr_t *w, uint8_t *buf, size_t cap);
void sy_cbw_uint(sy_cbor_wr_t *w, uint64_t v);
void sy_cbw_int(sy_cbor_wr_t *w, int64_t v);
void sy_cbw_bstr(sy_cbor_wr_t *w, const void *p, size_t n);
void sy_cbw_tstr(sy_cbor_wr_t *w, const char *s);
void sy_cbw_tstrn(sy_cbor_wr_t *w, const char *s, size_t n);
void sy_cbw_array(sy_cbor_wr_t *w, size_t n);
void sy_cbw_map(sy_cbor_wr_t *w, size_t n);
void sy_cbw_bool(sy_cbor_wr_t *w, bool v);
void sy_cbw_null(sy_cbor_wr_t *w);
/* Map with a count patched later (count < 24). */
size_t sy_cbw_map_open(sy_cbor_wr_t *w);
void sy_cbw_map_close(sy_cbor_wr_t *w, size_t at, size_t count);
size_t sy_cbw_array_open(sy_cbor_wr_t *w);
void sy_cbw_array_close(sy_cbor_wr_t *w, size_t at, size_t count);
/* key + value helpers */
void sy_cbw_kuint(sy_cbor_wr_t *w, uint32_t key, uint64_t v);
void sy_cbw_kint(sy_cbor_wr_t *w, uint32_t key, int64_t v);
void sy_cbw_kbool(sy_cbor_wr_t *w, uint32_t key, bool v);
void sy_cbw_ktstr(sy_cbor_wr_t *w, uint32_t key, const char *s);

/* ---- message envelope ---- */
typedef struct {
  uint32_t type;
  uint32_t id;
  const uint8_t *body; /* the body item (normally a map) */
  size_t body_len;
} sy_msg_t;

/* Parse [t, id, body]. Returns 0, or an error code (SY_ERR_BAD_ARG / SY_ERR_RANGE). */
int sy_msg_parse(const uint8_t *buf, size_t n, sy_msg_t *m);
/* Peek only t and id (no validation of the body). */
bool sy_msg_peek(const uint8_t *buf, size_t n, uint32_t *type, uint32_t *id);
void sy_msg_begin(sy_cbor_wr_t *w, uint32_t type, uint32_t id);
size_t sy_msg_ok_empty(uint8_t *out, size_t cap, uint32_t id);
size_t sy_msg_err(uint8_t *out, size_t cap, uint32_t id, uint32_t code, uint32_t ref);

#ifdef __cplusplus
}
#endif
