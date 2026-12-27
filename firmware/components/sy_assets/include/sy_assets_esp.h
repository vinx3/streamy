/* sy_assets on the device: the 3 MiB decoded-cache arena (own TLSF pool), the staging slots and
 * the `asset` task (core 0) that hashes, inflates and inserts. All functions are thread-safe. */
#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#include "esp_err.h"
#include "freertos/FreeRTOS.h"
#include "sy_assets.h"

#ifdef __cplusplus
extern "C" {
#endif

/* 4 MiB: measured on the device with 0.1.1, PSRAM keeps more than 1 MB free at the worst moment
 * (boot bench, full page upload); see docs/architecture.md 3.7. */
#define SY_ASSET_CACHE_BYTES 4194304u

typedef struct {
  /* Send a complete reply message to the host (thread-safe, may fail when no session). */
  bool (*send)(const uint8_t *msg, size_t n);
  /* An asset became visible (called on the asset task). */
  void (*ready)(const uint8_t id[SY_ASSET_ID_LEN]);
  /* Current session generation; replies for an older generation are dropped. */
  uint32_t (*session_gen)(void);
} sy_assets_cfg_t;

typedef struct {
  uint8_t fmt;
  uint16_t w, h;
  const uint8_t *px;
} sy_asset_info_t;

typedef struct {
  uint32_t used;
  uint32_t count;
  uint32_t largest_free;
  uint32_t evictions;
  uint32_t evicted_referenced;
  uint32_t dropped;
  uint32_t loaded;
  uint32_t hash_fail;
  uint32_t inflate_fail;
} sy_assets_stats_t;

esp_err_t sy_assets_start(const sy_assets_cfg_t *cfg);

/* link task (spec 1.7): begin is answered inline; end goes to the asset task. */
int sy_assets_begin(uint8_t x, const uint8_t id[SY_ASSET_ID_LEN], uint32_t len, bool pin,
                    uint32_t now_ms);
void sy_assets_bulk(uint8_t x, const uint8_t *data, size_t n, uint32_t now_ms);
/* 0 = queued (the asset task replies); otherwise an error code to send now. */
int sy_assets_end(uint8_t x, uint32_t req_id, uint32_t gen);
void sy_assets_expire(uint32_t now_ms);
void sy_assets_abort_all(void);
bool sy_assets_staging_full(void);

/* ui task */
bool sy_assets_has(const uint8_t id[SY_ASSET_ID_LEN]);
bool sy_assets_get_pin(const uint8_t id[SY_ASSET_ID_LEN], sy_asset_info_t *out);
void sy_assets_unpin(const uint8_t id[SY_ASSET_ID_LEN]);
void sy_assets_drop(const uint8_t id[SY_ASSET_ID_LEN]);
void sy_assets_get_stats(sy_assets_stats_t *out);
/* Eviction ranks from the scene (ui task): begin takes the cache lock and resets every rank,
 * retag raises one id, end releases the lock. Ranks: see sy_assets.h / cache.c. */
void sy_assets_retag_begin(void);
void sy_assets_retag(const uint8_t id[SY_ASSET_ID_LEN], uint32_t rank);
void sy_assets_retag_end(void);
UBaseType_t sy_assets_stack_free(void);
extern const uint32_t SY_ASSET_STACK_BYTES;

#ifdef __cplusplus
}
#endif
