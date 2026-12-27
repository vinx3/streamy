/* page.patch (spec 1.6 Op): [k, i, {props}] set, [k, i, {y, r, ...}] add, [k, i, null] remove,
 * i = 255 addresses the key. Unknown keys / layers are skipped and reported once. */
#include <string.h>

#include "scene_int.h"

static void op_one(sy_scene_t *s, sy_page_t *pg, sy_cbor_rd_t *r, bool shown)
{
  size_t an;
  if (!sy_cbor_array(r, &an)) {
    sy_cbor_skip(r);
    return;
  }
  int64_t k = -1, i = -1;
  if (an < 3 || !sy_cbor_int_clamped(r, 0, 255, &k) || !sy_cbor_int_clamped(r, 0, 255, &i)) {
    for (size_t j = 2; j < an; j++) sy_cbor_skip(r);
    return;
  }
  const int ki = sc_find_key(pg, (uint8_t)k);
  if (ki < 0) {
    sc_emit_warn(s, SY_WARN_NODE, pg->p, (int)k, (int)i);
    for (size_t j = 2; j < an; j++) sy_cbor_skip(r);
    return;
  }
  sy_key_t *K = &pg->keys[ki];
  if (sy_cbor_is_null(r)) {
    sy_cbor_skip(r);
    const int li = i == 255 ? -1 : sc_find_layer(K, (uint8_t)i);
    if (li >= 0) {
      memmove(&K->L[li], &K->L[li + 1], (size_t)(K->nl - li - 1) * sizeof K->L[0]);
      K->nl--;
      if (shown) sc_push_simple(s, SY_EFF_REBUILD_KEY, pg->p, (uint8_t)ki, 0, 0);
    }
  } else {
    size_t mn;
    if (!sy_cbor_map(r, &mn)) {
      sy_cbor_skip(r);
    } else if (i == 255) {
      const int ch = sc_decode_key(K, r, mn, false);
      if (shown && ch) {
        sc_push_simple(s, ch & 2 ? SY_EFF_REBUILD_KEY : SY_EFF_KEY_STATE, pg->p, (uint8_t)ki, 0, 0);
      }
    } else {
      int li = sc_find_layer(K, (uint8_t)i);
      if (li >= 0) {
        bool sy, sr;
        const uint8_t old_y = K->L[li].y;
        sc_decode_layer(&K->L[li], r, mn, &sy, &sr);
        K->L[li].i = (uint8_t)i;
        if (shown) {
          const bool rebuild = K->L[li].y != old_y;
          sc_push_simple(s, rebuild ? SY_EFF_REBUILD_KEY : SY_EFF_UPDATE_LAYER, pg->p, (uint8_t)ki,
                         (uint8_t)li, 0);
        }
      } else if (K->nl < SY_SC_MAX_LAYERS) {
        sy_layer_t *L = &K->L[K->nl];
        sc_layer_defaults(L);
        bool sy, sr;
        sc_decode_layer(L, r, mn, &sy, &sr);
        L->i = (uint8_t)i;
        if (sy && sr) {
          K->nl++;
          if (shown) sc_push_simple(s, SY_EFF_REBUILD_KEY, pg->p, (uint8_t)ki, 0, 0);
        } else {
          sc_emit_warn(s, SY_WARN_PROP, pg->p, K->k, (int)i);
        }
      } else {
        for (size_t q = 0; q < 2 * mn; q++) sy_cbor_skip(r); /* map already opened */
        sc_emit_warn(s, SY_WARN_LIMIT, pg->p, K->k, (int)i);
      }
    }
  }
  for (size_t j = 3; j < an; j++) sy_cbor_skip(r);
}

int sc_page_patch(sy_scene_t *s, const uint8_t *body, size_t n)
{
  sy_cbor_rd_t r;
  sy_cbor_rd_init(&r, body, n);
  size_t mn;
  if (!sy_cbor_map(&r, &mn)) return SY_ERR_BAD_ARG;
  /* the page id may come after the op list in a foreign encoder: find it first */
  int64_t p = -1;
  {
    sy_cbor_rd_t q = r;
    for (size_t e = 0; e < mn; e++) {
      uint64_t key;
      if (!sy_cbor_uint(&q, &key)) return SY_ERR_BAD_ARG;
      if (key == SY_K_P) sy_cbor_int_clamped(&q, 0, 65535, &p);
      else sy_cbor_skip(&q);
    }
  }
  sy_page_t *pg = p >= 0 ? sc_page_mut(s, (uint16_t)p) : NULL;
  if (!pg) {
    if (p >= 0) sc_emit_need_page(s, (uint16_t)p);
    return SY_ERR_NOT_FOUND;
  }
  const bool shown = !s->native_shown && s->shown == pg->p;
  for (size_t e = 0; e < mn && !r.err; e++) {
    uint64_t key;
    if (!sy_cbor_uint(&r, &key)) return SY_ERR_BAD_ARG;
    if (key != SY_K_N) {
      sy_cbor_skip(&r);
      continue;
    }
    size_t an;
    if (!sy_cbor_array(&r, &an)) {
      sy_cbor_skip(&r);
      continue;
    }
    for (size_t j = 0; j < an && !r.err; j++) op_one(s, pg, &r, shown);
  }
  return r.err ? SY_ERR_BAD_ARG : 0;
}
