/* sy_assets: blob format (spec 2.4), decoded cache (RAM only in this slice) and transfer staging
 * (spec 1.7). The portable parts are unsynchronised; sy_assets_esp.h wraps them with a mutex. */
#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

#define SY_ASSET_ID_LEN 8
#define SY_ASSET_MAX_STORED 262144u
#define SY_ASSET_MAX_DECODED 524288u
#define SY_ASSET_HDR 16

/* ---- blob.c ---- */
typedef struct {
  uint8_t fmt; /* 1 A8, 2 RGB565, 3 RGB565A8 */
  uint8_t enc; /* 0 raw, 1 deflate */
  uint16_t w, h, flags;
  uint32_t raw_len;
  const uint8_t *payload;
  size_t payload_len;
} sy_blob_t;

/* 0 or SY_ERR_FORMAT / SY_ERR_TOO_BIG (codes from sy_proto_gen.h). */
int sy_blob_parse(const uint8_t *b, size_t n, sy_blob_t *out);
uint32_t sy_blob_bpp_x(uint8_t fmt); /* bytes per pixel: 1, 2 or 3 (0 if unknown) */

/* ---- cache.c ---- */
#define SY_CACHE_SLOTS 512
#define SY_CACHE_BUCKETS 256
/* Eviction ranks (see cache.c): 0 unreferenced, 1.. resident pages by show recency. */
#define SY_RANK_FRESH 0xFFFFFFFEu
#define SY_RANK_SHOWN 0xFFFFFFFFu
#define SY_CACHE_FRESH_MS 8000u

typedef struct {
  uint8_t id[SY_ASSET_ID_LEN];
  uint8_t fmt;
  bool used;
  bool ready;
  uint16_t w, h;
  uint16_t pins;
  int16_t next; /* bucket chain */
  uint32_t bytes;
  uint32_t lru;
  uint32_t rank;
  uint32_t born_ms;
  uint8_t *px;
} sy_cache_entry_t;

typedef struct {
  sy_cache_entry_t e[SY_CACHE_SLOTS];
  int16_t head[SY_CACHE_BUCKETS];
  void *(*alloc)(void *ctx, size_t n);
  void (*free)(void *ctx, void *p);
  void *ctx;
  uint32_t clock;
  uint32_t now_ms;
  uint32_t used_bytes;
  uint32_t count;
  uint32_t evictions;
  uint32_t evicted_referenced; /* evictions of an entry some resident page still used */
  uint32_t dropped;            /* asset.drop that freed an entry */
} sy_cache_t;

void sy_cache_init(sy_cache_t *c, void *(*alloc)(void *, size_t), void (*fr)(void *, void *),
                   void *ctx);
/* The clock used for SY_CACHE_FRESH_MS (set before reserve / commit / eviction). */
void sy_cache_set_now(sy_cache_t *c, uint32_t now_ms);
/* Ready entry or NULL; touches the LRU clock. */
sy_cache_entry_t *sy_cache_find(sy_cache_t *c, const uint8_t id[SY_ASSET_ID_LEN]);
/* Reserve a not-yet-visible entry with `bytes` of pixel memory, evicting by rank then LRU if
 * needed. NULL = no memory even after evicting everything that may go. */
sy_cache_entry_t *sy_cache_reserve(sy_cache_t *c, const uint8_t id[SY_ASSET_ID_LEN], uint8_t fmt,
                                   uint16_t w, uint16_t h, uint32_t bytes);
void sy_cache_commit(sy_cache_t *c, sy_cache_entry_t *e);
void sy_cache_abort(sy_cache_t *c, sy_cache_entry_t *e);
bool sy_cache_pin(sy_cache_t *c, const uint8_t id[SY_ASSET_ID_LEN]);
void sy_cache_unpin(sy_cache_t *c, const uint8_t id[SY_ASSET_ID_LEN]);
/* asset.drop: frees an unpinned entry; a pinned or on-screen one is demoted to rank 0. */
void sy_cache_drop(sy_cache_t *c, const uint8_t id[SY_ASSET_ID_LEN]);
/* Re-rank: begin sets every entry to 0, then each referenced id is raised to `rank` (max). */
void sy_cache_retag_begin(sy_cache_t *c);
void sy_cache_retag(sy_cache_t *c, const uint8_t id[SY_ASSET_ID_LEN], uint32_t rank);
/* The entry the next eviction would take (NULL: none may go). For tests and stats. */
sy_cache_entry_t *sy_cache_victim(sy_cache_t *c);
uint32_t sy_cache_effective_rank(const sy_cache_t *c, const sy_cache_entry_t *e);

/* ---- xfer.c ---- */
#define SY_XFER_SLOTS 3
#define SY_XFER_SMALL 65536u
#define SY_XFER_LARGE 262144u
#define SY_XFER_EXPIRE_MS 5000u

typedef struct {
  uint8_t *buf;
  uint32_t cap;
  bool busy;
} sy_slot_t;

typedef struct {
  bool open;
  bool expired;
  bool overflow;
  bool pin;
  bool end_pending; /* asset.end overtook bulk frames (control has priority): answer on completion */
  uint32_t end_req;
  uint32_t end_gen;
  int8_t slot;
  uint8_t id[SY_ASSET_ID_LEN];
  uint32_t len, got;
  uint32_t last_ms;
} sy_xfer_t;

typedef struct {
  sy_slot_t slot[SY_XFER_SLOTS];
  sy_xfer_t x[256];
  uint32_t bulk_dropped;
} sy_xfers_t;

/* bufs: two of SY_XFER_SMALL then one of SY_XFER_LARGE bytes. */
void sy_xfer_init(sy_xfers_t *xs, uint8_t *small0, uint8_t *small1, uint8_t *large);
/* 0, SY_ERR_BUSY (no free fitting slot), SY_ERR_TOO_BIG, SY_ERR_BAD_ARG. Restarts an open x. */
int sy_xfer_begin(sy_xfers_t *xs, uint8_t x, const uint8_t id[SY_ASSET_ID_LEN], uint32_t len,
                  bool pin, uint32_t now);
/* true when this chunk completed a transfer whose asset.end is already pending */
bool sy_xfer_bulk(sy_xfers_t *xs, uint8_t x, const uint8_t *data, size_t n, uint32_t now);
/* asset.end before the last bulk chunk: remember it (returns false if x is not open). */
bool sy_xfer_defer_end(sy_xfers_t *xs, uint8_t x, uint32_t req_id, uint32_t gen);
bool sy_xfer_incomplete(const sy_xfers_t *xs, uint8_t x);
/* Close transfer x and hand its slot to the caller (still busy until sy_xfer_release).
 * 0, SY_ERR_TIMEOUT (expired), SY_ERR_NOT_FOUND, SY_ERR_FORMAT (length mismatch: slot freed). */
int sy_xfer_end(sy_xfers_t *xs, uint8_t x, int *slot, uint32_t *len, uint8_t id[SY_ASSET_ID_LEN],
                bool *pin);
void sy_xfer_release(sy_xfers_t *xs, int slot);
void sy_xfer_expire(sy_xfers_t *xs, uint32_t now);
void sy_xfer_abort_all(sy_xfers_t *xs); /* new session: every open transfer and slot is freed */
bool sy_xfer_all_busy(const sy_xfers_t *xs);

#ifdef __cplusplus
}
#endif
