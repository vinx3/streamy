/* Blob parsing (truncated / corrupted), cache LRU and pinning, staging slots. */
#include <stdlib.h>

#include "sy_assets.h"
#include "sy_proto_gen.h"
#include "t.h"

static size_t s_live;
static void *a(void *ctx, size_t n)
{
  size_t *budget = ctx;
  if (s_live + n > *budget) return NULL;
  s_live += n;
  size_t *p = malloc(n + sizeof(size_t));
  *p = n;
  return p + 1;
}
static void f(void *ctx, void *p)
{
  (void)ctx;
  size_t *q = (size_t *)p - 1;
  s_live -= *q;
  free(q);
}

static bool put(sy_cache_t *c, const uint8_t id[8], uint32_t bytes)
{
  sy_cache_entry_t *e = sy_cache_reserve(c, id, 1, 10, 10, bytes);
  if (!e) return false;
  sy_cache_commit(c, e);
  return true;
}

static sy_cache_entry_t *entry(sy_cache_t *c, uint8_t first)
{
  for (int i = 0; i < SY_CACHE_SLOTS; i++)
    if (c->e[i].used && c->e[i].id[0] == first) return &c->e[i];
  return NULL;
}

int main(void)
{
  uint8_t b[64];
  size_t n = t_hex("53 59 41 31 01 00 02 00 02 00 00 00 04 00 00 00 00 55 AA FF", b);
  sy_blob_t bl;
  CHECK_EQ(sy_blob_parse(b, n, &bl), 0);
  CHECK_EQ(bl.fmt, SY_FMT_A8);
  CHECK_EQ(bl.w, 2);
  CHECK_EQ(bl.payload_len, 4);
  CHECK_EQ(sy_blob_parse(b, n - 1, &bl), SY_ERR_FORMAT); /* truncated payload */
  CHECK_EQ(sy_blob_parse(b, 10, &bl), SY_ERR_FORMAT);    /* truncated header */
  b[0] = 'X';
  CHECK_EQ(sy_blob_parse(b, n, &bl), SY_ERR_FORMAT);
  b[0] = 'S';
  b[12] = 5; /* rawLen disagrees with w*h */
  CHECK_EQ(sy_blob_parse(b, n, &bl), SY_ERR_FORMAT);
  b[12] = 4;
  b[4] = 9; /* unknown format */
  CHECK_EQ(sy_blob_parse(b, n, &bl), SY_ERR_FORMAT);

  static sy_cache_t c;
  size_t budget = 3000;
  sy_cache_init(&c, a, f, &budget);
  uint8_t id1[8] = {1}, id2[8] = {2}, id3[8] = {3};
  sy_cache_entry_t *e = sy_cache_reserve(&c, id1, 1, 10, 100, 1000);
  CHECK(e != NULL);
  CHECK(sy_cache_find(&c, id1) == NULL); /* not visible before commit */
  sy_cache_commit(&c, e);
  CHECK(sy_cache_find(&c, id1) != NULL);
  e = sy_cache_reserve(&c, id2, 1, 10, 100, 1000);
  sy_cache_commit(&c, e);
  CHECK(sy_cache_pin(&c, id1));
  sy_cache_find(&c, id2); /* id2 newer, but id1 is pinned */
  e = sy_cache_reserve(&c, id3, 1, 10, 150, 1500); /* needs an eviction */
  CHECK(e != NULL);
  sy_cache_commit(&c, e);
  CHECK(sy_cache_find(&c, id1) != NULL);
  CHECK(sy_cache_find(&c, id2) == NULL);
  CHECK_EQ(c.evictions, 1);
  /* nothing unpinned can be evicted for a huge entry */
  sy_cache_pin(&c, id3);
  uint8_t id4[8] = {4};
  CHECK(sy_cache_reserve(&c, id4, 1, 10, 100, 1000) == NULL);
  sy_cache_unpin(&c, id3);
  CHECK(sy_cache_reserve(&c, id4, 1, 10, 100, 1000) != NULL);

  /* ---- eviction order by scene rank (spec 2.4) ---- */
  {
    static sy_cache_t r;
    size_t rb = 10000;
    s_live = 0;
    sy_cache_init(&r, a, f, &rb);
    sy_cache_set_now(&r, 100000); /* nothing is fresh unless committed now */
    uint8_t ids[8][8] = {{0x10}, {0x11}, {0x12}, {0x13}, {0x14}, {0x15}, {0x16}, {0x17}};
    /* fill: 0..4 at 2000 B each, committed long ago */
    sy_cache_set_now(&r, 0);
    for (int i = 0; i < 5; i++) CHECK(put(&r, ids[i], 2000));
    sy_cache_set_now(&r, 100000);
    /* page A (shown) uses 0; page B (rank 3) uses 1; page C (rank 2, shown longest ago) uses 2
     * and 1; 3 and 4 belong to no resident page (dead inks) */
    sy_cache_retag_begin(&r);
    sy_cache_retag(&r, ids[0], SY_RANK_SHOWN);
    sy_cache_retag(&r, ids[1], 3);
    sy_cache_retag(&r, ids[2], 2);
    sy_cache_retag(&r, ids[1], 2); /* the highest rank wins */
    CHECK_EQ(entry(&r, 0x11)->rank, 3);
    sy_cache_find(&r, ids[4]);
    sy_cache_find(&r, ids[3]);
    sy_cache_find(&r, ids[2]);
    sy_cache_find(&r, ids[1]);
    sy_cache_find(&r, ids[0]);
    /* LRU alone would take 4 (oldest touch); 4 is also unreferenced, so it goes first */
    CHECK(sy_cache_victim(&r) == entry(&r, 0x14));
    sy_cache_find(&r, ids[4]); /* now 3 is the older dead ink, and still before any page */
    CHECK(sy_cache_victim(&r) == entry(&r, 0x13));
    CHECK(put(&r, ids[5], 2000)); /* evicts 3 */
    CHECK(entry(&r, 0x13) == NULL);
    CHECK(put(&r, ids[6], 2000)); /* evicts 4 */
    CHECK(entry(&r, 0x14) == NULL);
    CHECK_EQ(r.evicted_referenced, 0);
    /* 5 and 6 are fresh (rank 0, just committed): kept over every page but the shown one */
    CHECK_EQ(sy_cache_effective_rank(&r, entry(&r, 0x15)), SY_RANK_FRESH);
    /* the least recently shown page C goes next, then B, never A */
    CHECK(sy_cache_victim(&r) == entry(&r, 0x12));
    CHECK(put(&r, ids[7], 2000));
    CHECK(entry(&r, 0x12) == NULL);
    CHECK_EQ(r.evicted_referenced, 1);
    CHECK(sy_cache_victim(&r) == entry(&r, 0x11));
    /* once the fresh window has passed, unreferenced entries go before page B again */
    sy_cache_set_now(&r, 200000);
    CHECK(sy_cache_victim(&r)->rank == 0);
    /* evict everything that may go: only the shown asset stays, and it is never a victim */
    uint8_t big[8] = {0x20};
    CHECK(sy_cache_reserve(&r, big, 1, 100, 100, 9000) == NULL);
    CHECK(entry(&r, 0x10) != NULL);
    CHECK_EQ(r.count, 1);
    CHECK(sy_cache_victim(&r) == NULL);
    /* asset.drop: an on-screen entry is only demoted (it may go once nothing shows it) */
    sy_cache_drop(&r, ids[0]);
    CHECK(entry(&r, 0x10) != NULL);
    CHECK(sy_cache_victim(&r) == entry(&r, 0x10));
    /* a pinned entry is demoted too; an unpinned one is freed */
    CHECK(put(&r, ids[1], 2000));
    CHECK(sy_cache_pin(&r, ids[1]));
    sy_cache_drop(&r, ids[1]);
    CHECK(entry(&r, 0x11) != NULL);
    sy_cache_unpin(&r, ids[1]);
    sy_cache_drop(&r, ids[1]);
    CHECK(entry(&r, 0x11) == NULL);
    CHECK_EQ(r.dropped, 1);
    /* the bucket index survives many inserts and removals in one bucket */
    for (int round = 0; round < 3; round++) {
      for (int i = 0; i < 4; i++) {
        uint8_t id[8] = {0x30, (uint8_t)i, (uint8_t)round};
        CHECK(put(&r, id, 100));
      }
      for (int i = 0; i < 4; i += 2) {
        uint8_t id[8] = {0x30, (uint8_t)i, (uint8_t)round};
        sy_cache_drop(&r, id);
      }
      for (int i = 0; i < 4; i++) {
        uint8_t id[8] = {0x30, (uint8_t)i, (uint8_t)round};
        CHECK((sy_cache_find(&r, id) != NULL) == (i % 2 == 1));
      }
    }
  }

  static sy_xfers_t xs;
  static uint8_t s0[SY_XFER_SMALL], s1[SY_XFER_SMALL], lg[SY_XFER_LARGE];
  sy_xfer_init(&xs, s0, s1, lg);
  CHECK_EQ(sy_xfer_begin(&xs, 1, id1, 20, false, 0), 0);
  CHECK_EQ(xs.x[1].slot, 0);
  CHECK_EQ(sy_xfer_begin(&xs, 2, id2, 100000, false, 0), 0); /* needs the large slot */
  CHECK_EQ(xs.x[2].slot, 2);
  CHECK_EQ(sy_xfer_begin(&xs, 3, id3, 30, false, 0), 0);
  CHECK_EQ(xs.x[3].slot, 1);
  CHECK(!sy_xfer_all_busy(&xs)); /* all reserved, but still receiving: credit stays open */
  CHECK_EQ(sy_xfer_begin(&xs, 4, id4, 30, false, 0), SY_ERR_BUSY);
  CHECK_EQ(sy_xfer_begin(&xs, 5, id4, 300000, false, 0), SY_ERR_TOO_BIG);
  sy_xfer_bulk(&xs, 1, b, 10, 10);
  sy_xfer_bulk(&xs, 1, b + 10, 10, 20);
  int slot;
  uint32_t len;
  uint8_t id[8];
  bool pin;
  CHECK_EQ(sy_xfer_end(&xs, 1, &slot, &len, id, &pin), 0);
  CHECK_EQ(slot, 0);
  CHECK_EQ(len, 20);
  CHECK(xs.slot[0].busy); /* still busy until the asset task releases it */
  sy_xfer_release(&xs, slot);
  CHECK_EQ(sy_xfer_end(&xs, 3, &slot, &len, id, &pin), SY_ERR_FORMAT); /* short */
  sy_xfer_expire(&xs, 6000);
  CHECK_EQ(sy_xfer_end(&xs, 2, &slot, &len, id, &pin), SY_ERR_TIMEOUT);
  CHECK_EQ(sy_xfer_end(&xs, 2, &slot, &len, id, &pin), SY_ERR_NOT_FOUND);
  CHECK(!sy_xfer_all_busy(&xs));
  T_DONE();
}
