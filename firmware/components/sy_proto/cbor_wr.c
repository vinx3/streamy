/* CBOR writer for the spec 1.6 subset (shortest-form heads, definite lengths). */
#include <string.h>

#include "sy_proto.h"

void sy_cbw_init(sy_cbor_wr_t *w, uint8_t *buf, size_t cap)
{
  w->buf = buf;
  w->cap = cap;
  w->len = 0;
  w->ovf = false;
}

static void put(sy_cbor_wr_t *w, const void *p, size_t n)
{
  if (w->ovf || w->len + n > w->cap) {
    w->ovf = true;
    return;
  }
  memcpy(w->buf + w->len, p, n);
  w->len += n;
}

static void head(sy_cbor_wr_t *w, uint8_t major, uint64_t v)
{
  uint8_t b[9];
  size_t n;
  const uint8_t m = (uint8_t)(major << 5);
  if (v < 24) {
    b[0] = (uint8_t)(m | v);
    n = 1;
  } else if (v <= 0xFF) {
    b[0] = m | 24;
    b[1] = (uint8_t)v;
    n = 2;
  } else if (v <= 0xFFFF) {
    b[0] = m | 25;
    b[1] = (uint8_t)(v >> 8);
    b[2] = (uint8_t)v;
    n = 3;
  } else if (v <= 0xFFFFFFFFu) {
    b[0] = m | 26;
    for (int i = 0; i < 4; i++) b[1 + i] = (uint8_t)(v >> (24 - 8 * i));
    n = 5;
  } else {
    b[0] = m | 27;
    for (int i = 0; i < 8; i++) b[1 + i] = (uint8_t)(v >> (56 - 8 * i));
    n = 9;
  }
  put(w, b, n);
}

void sy_cbw_uint(sy_cbor_wr_t *w, uint64_t v) { head(w, SY_CB_UINT, v); }

void sy_cbw_int(sy_cbor_wr_t *w, int64_t v)
{
  if (v >= 0) head(w, SY_CB_UINT, (uint64_t)v);
  else head(w, SY_CB_NINT, (uint64_t)(-1 - v));
}

void sy_cbw_bstr(sy_cbor_wr_t *w, const void *p, size_t n)
{
  head(w, SY_CB_BSTR, n);
  put(w, p, n);
}

void sy_cbw_tstrn(sy_cbor_wr_t *w, const char *s, size_t n)
{
  head(w, SY_CB_TSTR, n);
  put(w, s, n);
}

void sy_cbw_tstr(sy_cbor_wr_t *w, const char *s) { sy_cbw_tstrn(w, s, strlen(s)); }
void sy_cbw_array(sy_cbor_wr_t *w, size_t n) { head(w, SY_CB_ARRAY, n); }
void sy_cbw_map(sy_cbor_wr_t *w, size_t n) { head(w, SY_CB_MAP, n); }

void sy_cbw_bool(sy_cbor_wr_t *w, bool v)
{
  const uint8_t b = v ? 0xF5 : 0xF4;
  put(w, &b, 1);
}

void sy_cbw_null(sy_cbor_wr_t *w)
{
  const uint8_t b = 0xF6;
  put(w, &b, 1);
}

size_t sy_cbw_map_open(sy_cbor_wr_t *w)
{
  const size_t at = w->len;
  const uint8_t b = 0xA0;
  put(w, &b, 1);
  return at;
}

void sy_cbw_map_close(sy_cbor_wr_t *w, size_t at, size_t count)
{
  if (!w->ovf && at < w->len && count < 24) w->buf[at] = (uint8_t)(0xA0 | count);
  else if (count >= 24) w->ovf = true;
}

size_t sy_cbw_array_open(sy_cbor_wr_t *w)
{
  const size_t at = w->len;
  const uint8_t b = 0x80;
  put(w, &b, 1);
  return at;
}

void sy_cbw_array_close(sy_cbor_wr_t *w, size_t at, size_t count)
{
  if (!w->ovf && at < w->len && count < 24) w->buf[at] = (uint8_t)(0x80 | count);
  else if (count >= 24) w->ovf = true;
}

void sy_cbw_kuint(sy_cbor_wr_t *w, uint32_t key, uint64_t v)
{
  sy_cbw_uint(w, key);
  sy_cbw_uint(w, v);
}

void sy_cbw_kint(sy_cbor_wr_t *w, uint32_t key, int64_t v)
{
  sy_cbw_uint(w, key);
  sy_cbw_int(w, v);
}

void sy_cbw_kbool(sy_cbor_wr_t *w, uint32_t key, bool v)
{
  sy_cbw_uint(w, key);
  sy_cbw_bool(w, v);
}

void sy_cbw_ktstr(sy_cbor_wr_t *w, uint32_t key, const char *s)
{
  sy_cbw_uint(w, key);
  sy_cbw_tstr(w, s);
}

/* ---- envelope ---- */

void sy_msg_begin(sy_cbor_wr_t *w, uint32_t type, uint32_t id)
{
  sy_cbw_array(w, 3);
  sy_cbw_uint(w, type);
  sy_cbw_uint(w, id);
}

size_t sy_msg_ok_empty(uint8_t *out, size_t cap, uint32_t id)
{
  sy_cbor_wr_t w;
  sy_cbw_init(&w, out, cap);
  sy_msg_begin(&w, SY_T_OK, id);
  sy_cbw_map(&w, 0);
  return w.ovf ? 0 : w.len;
}

size_t sy_msg_err(uint8_t *out, size_t cap, uint32_t id, uint32_t code, uint32_t ref)
{
  sy_cbor_wr_t w;
  sy_cbw_init(&w, out, cap);
  sy_msg_begin(&w, SY_T_ERR, id);
  sy_cbw_map(&w, ref ? 2 : 1);
  sy_cbw_kuint(&w, SY_K_CODE, code);
  if (ref) sy_cbw_kuint(&w, SY_K_REF, ref);
  return w.ovf ? 0 : w.len;
}
