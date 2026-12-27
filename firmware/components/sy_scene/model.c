/* Page / key / layer model and page.put (spec 1.6 record layouts, 2.1). */
#include <string.h>

#include "scene_int.h"

static bool rd_u32(sy_cbor_rd_t *r, uint32_t *v)
{
  int64_t x;
  if (!sy_cbor_int_clamped(r, 0, 0xFFFFFFFFll, &x)) return false;
  *v = (uint32_t)x;
  return true;
}

static bool rd_u8(sy_cbor_rd_t *r, uint8_t *v, int64_t hi)
{
  int64_t x;
  if (!sy_cbor_int_clamped(r, 0, hi, &x)) return false;
  *v = (uint8_t)x;
  return true;
}

static bool rd_i16(sy_cbor_rd_t *r, int16_t *v, int64_t lo, int64_t hi)
{
  int64_t x;
  if (!sy_cbor_int_clamped(r, lo, hi, &x)) return false;
  *v = (int16_t)x;
  return true;
}

static bool rd_rect(sy_cbor_rd_t *r, int16_t out[4])
{
  size_t n;
  if (!sy_cbor_array(r, &n)) {
    sy_cbor_skip(r);
    return false;
  }
  int16_t v[4] = {0, 0, 0, 0};
  for (size_t i = 0; i < n; i++) {
    if (i < 4) rd_i16(r, &v[i], -2048, 2047);
    else sy_cbor_skip(r);
  }
  if (n < 4) return false;
  if (v[2] < 0) v[2] = 0;
  if (v[3] < 0) v[3] = 0;
  memcpy(out, v, sizeof v);
  return true;
}

static bool rd_id(sy_cbor_rd_t *r, uint8_t out[8])
{
  const uint8_t *p;
  size_t n;
  if (!sy_cbor_bstr(r, &p, &n)) {
    sy_cbor_skip(r);
    return false;
  }
  if (n != 8) return false;
  memcpy(out, p, 8);
  return true;
}

static void rd_text(sy_cbor_rd_t *r, char *out, size_t cap)
{
  const char *p;
  size_t n;
  if (!sy_cbor_tstr(r, &p, &n)) {
    sy_cbor_skip(r);
    return;
  }
  if (n >= cap) {
    n = cap - 1;
    while (n > 0 && ((uint8_t)p[n] & 0xC0) == 0x80) n--; /* do not cut a UTF-8 sequence */
  }
  memcpy(out, p, n);
  out[n] = '\0';
}

void sc_layer_defaults(sy_layer_t *L)
{
  memset(L, 0, sizeof *L);
  L->opa = 255;
  L->al = 1;
  L->ml = 1;
  L->a0 = 135;
  L->a1 = 45;
  L->wd = 8;
  L->c = 0xEEF0F3;
  L->tc = 0x2A2E36;
  L->cap = 32;
}

/* spark samples (spec 1.6 `d` and `push`): the newest 64 are kept whatever the map order of
 * `d` and `cap`; the drawing shows the newest `cap` of them. */
static void spark_set(sy_layer_t *L, const uint8_t *p, size_t n, bool append)
{
  const size_t cap = SY_SC_SPARK_MAX;
  if (!append) L->dn = 0;
  if (n >= cap) {
    memcpy(L->d, p + n - cap, cap);
    L->dn = (uint8_t)cap;
    return;
  }
  size_t keep = L->dn;
  if (keep + n > cap) {
    const size_t drop = keep + n - cap;
    memmove(L->d, L->d + drop, keep - drop);
    keep -= drop;
  }
  memcpy(L->d + keep, p, n);
  L->dn = (uint8_t)(keep + n);
}

static void rd_spark(sy_cbor_rd_t *r, sy_layer_t *L, bool append)
{
  const uint8_t *p;
  size_t n;
  if ((L->y != 0 && L->y != SY_LAYER_SPARK) || !sy_cbor_bstr(r, &p, &n)) {
    sy_cbor_skip(r); /* samples only ever belong to a spark (they share storage with `s`) */
    return;
  }
  spark_set(L, p, n, append);
}

void sc_key_defaults(sy_key_t *K)
{
  memset(K, 0, sizeof *K);
  K->ins = 5;
  K->fill = 0x1C1F25;
  K->rad = 28;
  K->g = 1;
  K->pipe = SY_SC_PIPE_NONE;
}

static bool known_type(uint8_t y)
{
  return y == SY_LAYER_IMG || y == SY_LAYER_TXT || y == SY_LAYER_RECT || y == SY_LAYER_ARC ||
         y == SY_LAYER_BAR || y == SY_LAYER_SPARK;
}

void sc_decode_layer(sy_layer_t *L, sy_cbor_rd_t *r, size_t n, bool *saw_y, bool *saw_r)
{
  *saw_y = *saw_r = false;
  for (size_t e = 0; e < n && !r->err; e++) {
    uint64_t key;
    if (!sy_cbor_uint(r, &key)) {
      sy_cbor_skip(r);
      sy_cbor_skip(r);
      continue;
    }
    switch (key) {
      case SY_K_I: rd_u8(r, &L->i, 254); break;
      case SY_K_Y:
        if (rd_u8(r, &L->y, 255)) {
          *saw_y = true;
          L->known = known_type(L->y);
        }
        break;
      case SY_K_R: *saw_r = rd_rect(r, L->r) || *saw_r; break;
      case SY_K_ST: rd_u8(r, &L->st, 255); break;
      case SY_K_A: L->has_a = rd_id(r, L->a); break;
      case SY_K_C:
        if (rd_u32(r, &L->c)) L->has_c = true;
        L->c &= 0xFFFFFF;
        break;
      case SY_K_OPA: rd_u8(r, &L->opa, 255); break;
      case SY_K_S:
        if (L->y == SY_LAYER_SPARK) sy_cbor_skip(r); /* `s` shares storage with the samples */
        else rd_text(r, L->s, sizeof L->s);
        break;
      case SY_K_F: rd_u8(r, &L->f, 255); break;
      case SY_K_AL: rd_u8(r, &L->al, 2); break;
      case SY_K_WR: rd_u8(r, &L->wr, 2); break;
      case SY_K_ML: rd_u8(r, &L->ml, 8); break;
      case SY_K_RAD: rd_u8(r, &L->rad, 255); break;
      case SY_K_BW: rd_u8(r, &L->bw, 32); break;
      case SY_K_BC: rd_u32(r, &L->bc); break;
      case SY_K_V: rd_i16(r, &L->v, 0, 1000); break;
      case SY_K_TC: rd_u32(r, &L->tc); break;
      case SY_K_WD: rd_u8(r, &L->wd, 64); break;
      case SY_K_A0: rd_i16(r, &L->a0, -720, 720); break;
      case SY_K_A1: rd_i16(r, &L->a1, -720, 720); break;
      case SY_K_AN: {
        int64_t v;
        if (sy_cbor_int_clamped(r, 0, 10000, &v)) L->an = (uint16_t)v;
        break;
      }
      case SY_K_DIR: rd_u8(r, &L->dir, 1); break;
      case SY_K_D: rd_spark(r, L, false); break;
      case SY_K_PUSH: rd_spark(r, L, true); break;
      case SY_K_CAP: {
        uint8_t cap;
        if (rd_u8(r, &cap, SY_SC_SPARK_MAX) && cap >= 2) L->cap = cap;
        break;
      }
      case SY_K_FO: rd_u8(r, &L->fo, 255); break;
      case SY_K_SRC: {
        size_t an;
        if (sy_cbor_is_null(r)) {
          sy_cbor_skip(r);
          L->src_id = 0;
          break;
        }
        if (!sy_cbor_array(r, &an)) {
          sy_cbor_skip(r);
          break;
        }
        L->src_id = 0;
        L->src_fmt = 0;
        L->src_tfmt[0] = '\0';
        for (size_t j = 0; j < an; j++) {
          if (j == 0) {
            rd_u8(r, &L->src_id, 255);
          } else if (j == 1) {
            uint8_t major = 0;
            uint64_t arg = 0;
            if (sy_cbor_peek(r, &major, &arg) && major == SY_CB_TSTR) {
              rd_text(r, L->src_tfmt, sizeof L->src_tfmt);
            } else if (major == SY_CB_ARRAY) {
              /* brightness [3, unit] written as a nested pair: take the last number */
              size_t m;
              sy_cbor_array(r, &m);
              for (size_t q = 0; q < m; q++) rd_u8(r, &L->src_fmt, 255);
            } else {
              rd_u8(r, &L->src_fmt, 255);
            }
          } else {
            sy_cbor_skip(r);
          }
        }
        break;
      }
      default: sy_cbor_skip(r); break;
    }
  }
}

int sc_decode_key(sy_key_t *K, sy_cbor_rd_t *r, size_t n, bool with_layers)
{
  int changed = 0;
  for (size_t e = 0; e < n && !r->err; e++) {
    uint64_t key;
    if (!sy_cbor_uint(r, &key)) {
      sy_cbor_skip(r);
      sy_cbor_skip(r);
      continue;
    }
    switch (key) {
      case SY_K_K: rd_u8(r, &K->k, 254); break;
      case SY_K_R: rd_rect(r, K->r); changed |= 2; break;
      case SY_K_INS: rd_u8(r, &K->ins, 100); changed |= 2; break;
      case SY_K_RAD: rd_u8(r, &K->rad, 255); changed |= 2; break;
      case SY_K_FILL: rd_u32(r, &K->fill); changed |= 2; break;
      case SY_K_ST: rd_u8(r, &K->st, 255); changed |= 1; break;
      case SY_K_G: rd_u8(r, &K->g, 255); break;
      case SY_K_FIRE: rd_u8(r, &K->fire, 1); break;
      case SY_K_OFF: rd_u8(r, &K->off, 2); changed |= 1; break;
      case SY_K_H: rd_u32(r, &K->h); break;
      case SY_K_PIPE:
        if (sy_cbor_is_null(r)) {
          sy_cbor_skip(r);
          K->pipe = SY_SC_PIPE_NONE;
        } else {
          rd_u8(r, &K->pipe, 255);
        }
        changed |= 2;
        break;
      case SY_K_RING: K->has_ring = rd_id(r, K->ring); break;
      case SY_K_PL: {
        size_t an;
        changed |= 2;
        if (!sy_cbor_array(r, &an)) {
          sy_cbor_skip(r);
          break;
        }
        K->pl_mask = 0;
        for (size_t j = 0; j < an; j++) {
          if (j < 4 && !sy_cbor_is_null(r)) {
            if (rd_id(r, K->pl[j])) K->pl_mask |= (uint8_t)(1u << j);
          } else {
            sy_cbor_skip(r);
          }
        }
        break;
      }
      case SY_K_ACT: {
        size_t an;
        K->act_n = 0;
        if (!sy_cbor_array(r, &an)) {
          sy_cbor_skip(r);
          break;
        }
        for (size_t j = 0; j < an; j++) {
          int64_t v;
          if (j < 3 && sy_cbor_int_clamped(r, -100000, 100000, &v)) K->act[K->act_n++] = (int32_t)v;
          else if (j >= 3) sy_cbor_skip(r);
        }
        break;
      }
      case SY_K_N: {
        if (!with_layers) {
          sy_cbor_skip(r);
          break;
        }
        size_t an;
        if (!sy_cbor_array(r, &an)) {
          sy_cbor_skip(r);
          break;
        }
        K->nl = 0;
        for (size_t j = 0; j < an; j++) {
          size_t mn;
          if (K->nl >= SY_SC_MAX_LAYERS || !sy_cbor_map(r, &mn)) {
            sy_cbor_skip(r);
            continue;
          }
          sy_layer_t *L = &K->L[K->nl];
          sc_layer_defaults(L);
          bool sy, sr;
          sc_decode_layer(L, r, mn, &sy, &sr);
          if (sy && sr) K->nl++;
        }
        changed |= 2;
        break;
      }
      default: sy_cbor_skip(r); break;
    }
  }
  return changed;
}

int sc_find_key(const sy_page_t *pg, uint8_t k)
{
  for (int i = 0; i < pg->nkeys; i++)
    if (pg->keys[i].k == k) return i;
  return -1;
}

int sc_find_layer(const sy_key_t *K, uint8_t i)
{
  for (int j = 0; j < K->nl; j++)
    if (K->L[j].i == i) return j;
  return -1;
}

int sy_scene_page_index(const sy_scene_t *s, uint16_t p)
{
  for (int i = 0; i < SY_SC_MAX_PAGES; i++)
    if (s->pages[i] && s->pages[i]->p == p) return i;
  return -1;
}

sy_page_t *sc_page_mut(sy_scene_t *s, uint16_t p)
{
  const int i = sy_scene_page_index(s, p);
  return i < 0 ? NULL : s->pages[i];
}

const sy_page_t *sy_scene_page(const sy_scene_t *s, uint16_t p)
{
  const int i = sy_scene_page_index(s, p);
  return i < 0 ? NULL : s->pages[i];
}

const sy_page_t *sy_scene_shown(const sy_scene_t *s)
{
  return s->native_shown ? NULL : sy_scene_page(s, s->shown);
}

void sc_drop_page(sy_scene_t *s, uint16_t p)
{
  const int i = sy_scene_page_index(s, p);
  if (i < 0) return;
  s->cfg.free(s->cfg.ctx, s->pages[i]);
  s->pages[i] = NULL;
}

typedef struct {
  uint8_t id[64][8];
  int n;
} idset_t;

static void need_add(idset_t *set, const uint8_t id[8])
{
  for (int i = 0; i < set->n; i++)
    if (memcmp(set->id[i], id, 8) == 0) return;
  if (set->n < 64) memcpy(set->id[set->n++], id, 8);
}

static void collect_need(sy_scene_t *s, const sy_page_t *pg, idset_t *set)
{
  for (int k = 0; k < pg->nkeys; k++) {
    const sy_key_t *K = &pg->keys[k];
    for (int j = 0; j < 4; j++)
      if ((K->pl_mask & (1u << j)) && !s->cfg.asset_has(s->cfg.ctx, K->pl[j])) need_add(set, K->pl[j]);
    if (K->has_ring && !s->cfg.asset_has(s->cfg.ctx, K->ring)) need_add(set, K->ring);
    for (int l = 0; l < K->nl; l++) {
      const sy_layer_t *L = &K->L[l];
      if (L->y == SY_LAYER_IMG && L->has_a && !s->cfg.asset_has(s->cfg.ctx, L->a)) need_add(set, L->a);
    }
  }
}

int sc_missing_assets(sy_scene_t *s, const sy_page_t *pg, uint8_t (*out)[8], int max)
{
  static idset_t set;
  set.n = 0;
  collect_need(s, pg, &set);
  const int n = set.n < max ? set.n : max;
  memcpy(out, set.id, (size_t)n * 8);
  return n;
}

static int count_keys(const uint8_t *body, size_t n)
{
  sy_cbor_rd_t r;
  sy_cbor_rd_init(&r, body, n);
  size_t mn;
  if (!sy_cbor_map(&r, &mn)) return -1;
  for (size_t e = 0; e < mn; e++) {
    uint64_t key;
    if (!sy_cbor_uint(&r, &key)) return -1;
    if (key == SY_K_N) {
      size_t an;
      if (!sy_cbor_array(&r, &an)) return -1;
      return (int)an;
    }
    sy_cbor_skip(&r);
  }
  return 0;
}

static int alloc_slot(sy_scene_t *s, uint16_t protect)
{
  for (int i = 0; i < SY_SC_MAX_PAGES; i++)
    if (!s->pages[i]) return i;
  /* evict the least recently used model that is not shown, home, offline or lock */
  int victim = -1;
  for (int i = 0; i < SY_SC_MAX_PAGES; i++) {
    const sy_page_t *pg = s->pages[i];
    if (pg->p == s->shown || pg->p == s->home || pg->p == s->offline || pg->p == s->lock ||
        pg->p == protect)
      continue;
    if (victim < 0 || pg->lru < s->pages[victim]->lru) victim = i;
  }
  if (victim < 0) return -1;
  s->cfg.free(s->cfg.ctx, s->pages[victim]);
  s->pages[victim] = NULL;
  return victim;
}

int sc_page_put(sy_scene_t *s, const uint8_t *body, size_t n, sy_cbor_wr_t *reply)
{
  if (n > SY_MAX_PAGE_BYTES) return SY_ERR_TOO_BIG;
  int nk = count_keys(body, n);
  if (nk < 0) return SY_ERR_BAD_ARG;
  bool over_limit = false;
  if (nk > SY_SC_MAX_KEYS) {
    nk = SY_SC_MAX_KEYS;
    over_limit = true;
  }
  const size_t sz = sizeof(sy_page_t) + (size_t)nk * sizeof(sy_key_t);
  sy_page_t *pg = s->cfg.alloc(s->cfg.ctx, sz);
  if (!pg) return SY_ERR_NO_MEM;
  memset(pg, 0, sizeof *pg);
  pg->strip = true;
  bool have_p = false, have_rev = false;
  sy_cbor_rd_t r;
  sy_cbor_rd_init(&r, body, n);
  size_t mn;
  sy_cbor_map(&r, &mn);
  for (size_t e = 0; e < mn && !r.err; e++) {
    uint64_t key;
    if (!sy_cbor_uint(&r, &key)) {
      sy_cbor_skip(&r);
      sy_cbor_skip(&r);
      continue;
    }
    int64_t v;
    switch (key) {
      case SY_K_P:
        if (sy_cbor_int_clamped(&r, 1, 65535, &v)) {
          pg->p = (uint16_t)v;
          have_p = true;
        }
        break;
      case SY_K_REV:
        if (sy_cbor_int_clamped(&r, 0, 0xFFFFFFFFll, &v)) {
          pg->rev = (uint32_t)v;
          have_rev = true;
        }
        break;
      case SY_K_ROLE:
        if (sy_cbor_int_clamped(&r, 0, 255, &v)) pg->role = (uint8_t)v;
        break;
      case SY_K_TITLE: rd_text(&r, pg->title, sizeof pg->title); break;
      case SY_K_STRIP: {
        bool b;
        if (sy_cbor_bool(&r, &b)) pg->strip = b;
        else sy_cbor_skip(&r);
        break;
      }
      case SY_K_TONE:
        if (rd_u32(&r, &pg->tone)) pg->has_tone = true;
        break;
      case SY_K_N: {
        size_t an;
        if (!sy_cbor_array(&r, &an)) {
          sy_cbor_skip(&r);
          break;
        }
        for (size_t j = 0; j < an; j++) {
          size_t kn;
          if ((int)pg->nkeys >= nk || !sy_cbor_map(&r, &kn)) {
            sy_cbor_skip(&r);
            continue;
          }
          sy_key_t *K = &pg->keys[pg->nkeys];
          sc_key_defaults(K);
          sc_decode_key(K, &r, kn, true);
          pg->nkeys++;
        }
        break;
      }
      default: sy_cbor_skip(&r); break;
    }
  }
  if (r.err || !have_p || !have_rev) {
    s->cfg.free(s->cfg.ctx, pg);
    return SY_ERR_BAD_ARG;
  }
  pg->lru = ++s->lru_clock;
  const int old = sy_scene_page_index(s, pg->p);
  bool replaced = false;
  if (old >= 0 && s->pages[old]->rev == pg->rev) {
    /* same rev: a no-op, but still report the assets it lacks */
    s->cfg.free(s->cfg.ctx, pg);
    pg = s->pages[old];
    pg->lru = ++s->lru_clock;
  } else if (old >= 0) {
    s->cfg.free(s->cfg.ctx, s->pages[old]);
    s->pages[old] = pg;
    replaced = true;
  } else {
    const int slot = alloc_slot(s, pg->p);
    if (slot < 0) {
      s->cfg.free(s->cfg.ctx, pg);
      return SY_ERR_NO_MEM;
    }
    s->pages[slot] = pg;
  }
  if (replaced && !s->native_shown && s->shown == pg->p) {
    sy_effect_t eff = {.kind = SY_EFF_SHOW_PAGE, .p = pg->p, .a = SY_TR_NONE};
    sc_push(s, &eff);
  }
  if (over_limit) sc_emit_warn(s, SY_WARN_LIMIT, pg->p, -1, -1);
  if (!pg->warned) {
    for (int k = 0; k < pg->nkeys && !pg->warned; k++)
      for (int l = 0; l < pg->keys[k].nl; l++)
        if (!pg->keys[k].L[l].known) {
          sc_emit_warn(s, SY_WARN_NODE, pg->p, pg->keys[k].k, pg->keys[k].L[l].i);
          pg->warned = true;
          break;
        }
  }
  static idset_t need;
  need.n = 0;
  collect_need(s, pg, &need);
  sy_cbw_map(reply, 1);
  sy_cbw_uint(reply, SY_K_NEED);
  sy_cbw_array(reply, (size_t)need.n);
  for (int i = 0; i < need.n; i++) sy_cbw_bstr(reply, need.id[i], 8);
  return 0;
}
