/* Decoded asset cache: 512 entries, pixels from a caller-supplied allocator (the PSRAM arena on
 * the device). Entries referenced by a built page are pinned. When an allocation fails the cache
 * evicts by scene rank first and LRU second (spec 2.4):
 *   rank 0              referenced by no resident page model (dead inks, dropped pages): first
 *   rank 1 .. FRESH-1   referenced by resident pages; the rank is 1 + the page's show sequence,
 *                       so the least recently shown page goes first
 *   SY_RANK_FRESH       committed within SY_CACHE_FRESH_MS (an upload for a page about to come)
 *   SY_RANK_SHOWN       referenced by the page on screen: never evicted
 * Ranks are written by the owner of the scene (sy_cache_retag_*). Lookups go through a 256-bucket
 * index on the first id byte (ids are SHA-256 prefixes, so the buckets stay even). */
#include <string.h>

#include "sy_assets.h"

#define NIL (-1)

void sy_cache_init(sy_cache_t *c, void *(*alloc)(void *, size_t), void (*fr)(void *, void *),
                   void *ctx)
{
  memset(c, 0, sizeof *c);
  c->alloc = alloc;
  c->free = fr;
  c->ctx = ctx;
  for (int i = 0; i < SY_CACHE_BUCKETS; i++) c->head[i] = NIL;
}

static sy_cache_entry_t *slot_of(sy_cache_t *c, const uint8_t *id, bool any)
{
  for (int16_t i = c->head[id[0]]; i != NIL; i = c->e[i].next) {
    sy_cache_entry_t *e = &c->e[i];
    if ((any || e->ready) && memcmp(e->id, id, SY_ASSET_ID_LEN) == 0) return e;
  }
  return NULL;
}

sy_cache_entry_t *sy_cache_find(sy_cache_t *c, const uint8_t id[SY_ASSET_ID_LEN])
{
  sy_cache_entry_t *e = slot_of(c, id, false);
  if (e) e->lru = ++c->clock;
  return e;
}

static void release(sy_cache_t *c, sy_cache_entry_t *e)
{
  const int16_t me = (int16_t)(e - c->e);
  int16_t *link = &c->head[e->id[0]];
  while (*link != NIL && *link != me) link = &c->e[*link].next;
  if (*link == me) *link = e->next;
  if (e->px) c->free(c->ctx, e->px);
  c->used_bytes -= e->bytes;
  c->count--;
  memset(e, 0, sizeof *e);
  e->next = NIL;
}

uint32_t sy_cache_effective_rank(const sy_cache_t *c, const sy_cache_entry_t *e)
{
  if (e->rank == SY_RANK_SHOWN) return SY_RANK_SHOWN;
  if (c->now_ms - e->born_ms < SY_CACHE_FRESH_MS && e->rank < SY_RANK_FRESH) return SY_RANK_FRESH;
  return e->rank;
}

sy_cache_entry_t *sy_cache_victim(sy_cache_t *c)
{
  sy_cache_entry_t *victim = NULL;
  uint32_t vr = 0;
  for (int i = 0; i < SY_CACHE_SLOTS; i++) {
    sy_cache_entry_t *e = &c->e[i];
    if (!e->used || !e->ready || e->pins) continue;
    const uint32_t r = sy_cache_effective_rank(c, e);
    if (r == SY_RANK_SHOWN) continue;
    if (!victim || r < vr || (r == vr && e->lru < victim->lru)) {
      victim = e;
      vr = r;
    }
  }
  return victim;
}

static bool evict_one(sy_cache_t *c)
{
  sy_cache_entry_t *victim = sy_cache_victim(c);
  if (!victim) return false;
  if (victim->rank > 0) c->evicted_referenced++;
  release(c, victim);
  c->evictions++;
  return true;
}

void sy_cache_set_now(sy_cache_t *c, uint32_t now_ms) { c->now_ms = now_ms; }

sy_cache_entry_t *sy_cache_reserve(sy_cache_t *c, const uint8_t id[SY_ASSET_ID_LEN], uint8_t fmt,
                                   uint16_t w, uint16_t h, uint32_t bytes)
{
  sy_cache_entry_t *old = slot_of(c, id, true);
  uint32_t keep_rank = 0;
  if (old && old->pins == 0) {
    keep_rank = old->rank;
    release(c, old);
  } else if (old) {
    return NULL; /* the same id is pinned and identical by construction */
  }
  sy_cache_entry_t *e = NULL;
  for (;;) {
    for (int i = 0; i < SY_CACHE_SLOTS && !e; i++)
      if (!c->e[i].used) e = &c->e[i];
    if (e) break;
    if (!evict_one(c)) return NULL;
  }
  uint8_t *px = NULL;
  while ((px = c->alloc(c->ctx, bytes)) == NULL) {
    if (!evict_one(c)) return NULL;
  }
  memset(e, 0, sizeof *e);
  memcpy(e->id, id, SY_ASSET_ID_LEN);
  e->used = true;
  e->fmt = fmt;
  e->w = w;
  e->h = h;
  e->bytes = bytes;
  e->px = px;
  e->rank = keep_rank;
  e->born_ms = c->now_ms;
  e->next = c->head[id[0]];
  c->head[id[0]] = (int16_t)(e - c->e);
  c->used_bytes += bytes;
  c->count++;
  return e;
}

void sy_cache_commit(sy_cache_t *c, sy_cache_entry_t *e)
{
  e->ready = true;
  e->lru = ++c->clock;
  e->born_ms = c->now_ms;
}

void sy_cache_abort(sy_cache_t *c, sy_cache_entry_t *e) { release(c, e); }

bool sy_cache_pin(sy_cache_t *c, const uint8_t id[SY_ASSET_ID_LEN])
{
  sy_cache_entry_t *e = sy_cache_find(c, id);
  if (!e) return false;
  e->pins++;
  return true;
}

void sy_cache_unpin(sy_cache_t *c, const uint8_t id[SY_ASSET_ID_LEN])
{
  sy_cache_entry_t *e = slot_of(c, id, false);
  if (e && e->pins) e->pins--;
}

void sy_cache_drop(sy_cache_t *c, const uint8_t id[SY_ASSET_ID_LEN])
{
  sy_cache_entry_t *e = slot_of(c, id, false);
  if (!e) return;
  if (e->pins == 0 && e->rank != SY_RANK_SHOWN) {
    release(c, e);
    c->dropped++;
  } else {
    e->rank = 0; /* still drawn: it goes first once the tree lets go of it */
  }
}

void sy_cache_retag_begin(sy_cache_t *c)
{
  for (int i = 0; i < SY_CACHE_SLOTS; i++) c->e[i].rank = 0;
}

void sy_cache_retag(sy_cache_t *c, const uint8_t id[SY_ASSET_ID_LEN], uint32_t rank)
{
  sy_cache_entry_t *e = slot_of(c, id, true);
  if (e && rank > e->rank) e->rank = rank;
}
