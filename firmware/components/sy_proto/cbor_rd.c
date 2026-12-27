/* CBOR reader for the spec 1.6 subset. Nesting is bounded by sy_cbor_check (depth 8, ERR 3). */
#include <string.h>

#include "sy_proto.h"

void sy_cbor_rd_init(sy_cbor_rd_t *r, const uint8_t *buf, size_t n)
{
  r->p = buf;
  r->end = buf + n;
  r->err = false;
}

/* Decode the head at p. Returns head length or 0 on error. */
static size_t head(const uint8_t *p, const uint8_t *end, uint8_t *major, uint64_t *arg)
{
  if (p >= end) return 0;
  const uint8_t ib = *p;
  *major = ib >> 5;
  const uint8_t ai = ib & 0x1F;
  if (ai < 24) {
    *arg = ai;
    return 1;
  }
  size_t n;
  switch (ai) {
    case 24: n = 1; break;
    case 25: n = 2; break;
    case 26: n = 4; break;
    case 27: n = 8; break;
    default: return 0; /* indefinite lengths and reserved values are not allowed */
  }
  if ((size_t)(end - p) < 1 + n) return 0;
  uint64_t v = 0;
  for (size_t i = 0; i < n; i++) v = (v << 8) | p[1 + i];
  *arg = v;
  return 1 + n;
}

bool sy_cbor_peek(const sy_cbor_rd_t *r, uint8_t *major, uint64_t *arg)
{
  if (r->err) return false;
  return head(r->p, r->end, major, arg) != 0;
}

static bool take(sy_cbor_rd_t *r, uint8_t want, uint64_t *arg)
{
  uint8_t major;
  const size_t h = head(r->p, r->end, &major, arg);
  if (r->err || h == 0 || major != want) return false;
  r->p += h;
  return true;
}

bool sy_cbor_uint(sy_cbor_rd_t *r, uint64_t *v) { return take(r, SY_CB_UINT, v); }

bool sy_cbor_int(sy_cbor_rd_t *r, int64_t *v)
{
  uint8_t major;
  uint64_t a;
  const size_t h = head(r->p, r->end, &major, &a);
  if (r->err || h == 0) return false;
  if (major == SY_CB_UINT) {
    *v = a > (uint64_t)INT64_MAX ? INT64_MAX : (int64_t)a;
  } else if (major == SY_CB_NINT) {
    *v = a > (uint64_t)INT64_MAX ? INT64_MIN : -1 - (int64_t)a;
  } else {
    return false;
  }
  r->p += h;
  return true;
}

static bool str(sy_cbor_rd_t *r, uint8_t want, const uint8_t **p, size_t *n)
{
  uint8_t major;
  uint64_t a;
  const size_t h = head(r->p, r->end, &major, &a);
  if (r->err || h == 0 || major != want) return false;
  if (a > (uint64_t)(r->end - r->p - (ptrdiff_t)h)) {
    r->err = true;
    return false;
  }
  *p = r->p + h;
  *n = (size_t)a;
  r->p += h + (size_t)a;
  return true;
}

bool sy_cbor_bstr(sy_cbor_rd_t *r, const uint8_t **p, size_t *n) { return str(r, SY_CB_BSTR, p, n); }

bool sy_cbor_tstr(sy_cbor_rd_t *r, const char **p, size_t *n)
{
  return str(r, SY_CB_TSTR, (const uint8_t **)p, n);
}

bool sy_cbor_array(sy_cbor_rd_t *r, size_t *n)
{
  uint64_t a;
  if (!take(r, SY_CB_ARRAY, &a)) return false;
  *n = (size_t)a;
  return true;
}

bool sy_cbor_map(sy_cbor_rd_t *r, size_t *n)
{
  uint64_t a;
  if (!take(r, SY_CB_MAP, &a)) return false;
  *n = (size_t)a;
  return true;
}

bool sy_cbor_bool(sy_cbor_rd_t *r, bool *v)
{
  if (r->err || r->p >= r->end) return false;
  if (*r->p == 0xF4 || *r->p == 0xF5) {
    *v = *r->p == 0xF5;
    r->p++;
    return true;
  }
  return false;
}

bool sy_cbor_is_null(const sy_cbor_rd_t *r) { return !r->err && r->p < r->end && *r->p == 0xF6; }

/* Iterative skip of one item; containers push their remaining child counts. */
bool sy_cbor_skip(sy_cbor_rd_t *r)
{
  uint64_t left[SY_CBOR_MAX_DEPTH + 2];
  int depth = 0;
  left[0] = 1;
  while (depth >= 0) {
    if (left[depth] == 0) {
      depth--;
      continue;
    }
    left[depth]--;
    uint8_t major;
    uint64_t a;
    const size_t h = head(r->p, r->end, &major, &a);
    if (r->err || h == 0) {
      r->err = true;
      return false;
    }
    r->p += h;
    switch (major) {
      case SY_CB_UINT:
      case SY_CB_NINT:
        break;
      case SY_CB_BSTR:
      case SY_CB_TSTR:
        if (a > (uint64_t)(r->end - r->p)) {
          r->err = true;
          return false;
        }
        r->p += a;
        break;
      case SY_CB_ARRAY:
      case SY_CB_MAP:
        if (depth + 1 > SY_CBOR_MAX_DEPTH) {
          r->err = true;
          return false;
        }
        left[++depth] = major == SY_CB_MAP ? a * 2 : a;
        break;
      case SY_CB_SIMPLE:
        if (a != 20 && a != 21 && a != 22) {
          r->err = true;
          return false;
        }
        break;
      default:
        r->err = true;
        return false;
    }
  }
  return true;
}

int sy_cbor_check(const uint8_t *buf, size_t n, int max_depth)
{
  uint64_t left[SY_CBOR_MAX_DEPTH + 2];
  if (max_depth > SY_CBOR_MAX_DEPTH) max_depth = SY_CBOR_MAX_DEPTH;
  const uint8_t *p = buf, *end = buf + n;
  int depth = 0;
  left[0] = 1;
  while (depth >= 0) {
    if (left[depth] == 0) {
      depth--;
      continue;
    }
    left[depth]--;
    uint8_t major;
    uint64_t a;
    const size_t h = head(p, end, &major, &a);
    if (h == 0) return SY_ERR_BAD_ARG;
    p += h;
    switch (major) {
      case SY_CB_UINT:
      case SY_CB_NINT:
        break;
      case SY_CB_BSTR:
      case SY_CB_TSTR:
        if (a > (uint64_t)(end - p)) return SY_ERR_BAD_ARG;
        p += a;
        break;
      case SY_CB_ARRAY:
      case SY_CB_MAP:
        if (depth + 1 > max_depth) return SY_ERR_RANGE;
        if (a > (uint64_t)(end - p)) return SY_ERR_BAD_ARG; /* each child is at least 1 byte */
        left[++depth] = major == SY_CB_MAP ? a * 2 : a;
        break;
      case SY_CB_SIMPLE:
        if (a != 20 && a != 21 && a != 22) return SY_ERR_BAD_ARG;
        break;
      default:
        return SY_ERR_BAD_ARG; /* tags */
    }
  }
  return p == end ? 0 : SY_ERR_BAD_ARG;
}

bool sy_cbor_int_clamped(sy_cbor_rd_t *r, int64_t lo, int64_t hi, int64_t *v)
{
  int64_t x;
  if (!sy_cbor_int(r, &x)) {
    sy_cbor_skip(r);
    return false;
  }
  *v = x < lo ? lo : x > hi ? hi : x;
  return true;
}

/* ---- envelope ---- */

bool sy_msg_peek(const uint8_t *buf, size_t n, uint32_t *type, uint32_t *id)
{
  sy_cbor_rd_t r;
  sy_cbor_rd_init(&r, buf, n);
  size_t cnt;
  uint64_t t, i;
  if (!sy_cbor_array(&r, &cnt) || cnt != 3 || !sy_cbor_uint(&r, &t) || !sy_cbor_uint(&r, &i)) {
    return false;
  }
  if (i > 0xFFFF || t > 0xFFFF) return false;
  *type = (uint32_t)t;
  *id = (uint32_t)i;
  return true;
}

int sy_msg_parse(const uint8_t *buf, size_t n, sy_msg_t *m)
{
  /* message array 1, body map 2, n 3, key map 4, n 5, layer map 6, r 7: depth 8 is legal */
  const int c = sy_cbor_check(buf, n, SY_CBOR_MAX_DEPTH);
  if (c != 0) return c;
  if (!sy_msg_peek(buf, n, &m->type, &m->id)) return SY_ERR_BAD_ARG;
  sy_cbor_rd_t r;
  sy_cbor_rd_init(&r, buf, n);
  size_t cnt;
  uint64_t x;
  sy_cbor_array(&r, &cnt);
  sy_cbor_uint(&r, &x);
  sy_cbor_uint(&r, &x);
  m->body = r.p;
  m->body_len = (size_t)(r.end - r.p);
  return 0;
}
