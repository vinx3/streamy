/* Device side of sy_assets: arena, staging, and the `asset` task (spec 1.7, 2.4, 3.3). */
#include <string.h>

#include "esp_heap_caps.h"
#include "esp_log.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/queue.h"
#include "freertos/semphr.h"
#include "freertos/task.h"
#include "mbedtls/sha256.h"
#include "miniz.h"
#include "multi_heap.h"
#include "sy_assets_esp.h"
#include "sy_proto.h"

static const char *TAG = "sy_asset";

#define ASSET_STACK 8192
const uint32_t SY_ASSET_STACK_BYTES = ASSET_STACK;

typedef struct {
  int slot;
  uint32_t len;
  uint8_t id[SY_ASSET_ID_LEN];
  uint32_t req_id;
  uint32_t gen;
} end_job_t;

static sy_assets_cfg_t s_cfg;
static SemaphoreHandle_t s_mtx;
static QueueHandle_t s_q;
static TaskHandle_t s_task;
static sy_cache_t *s_cache;
static sy_xfers_t *s_xf;
static multi_heap_handle_t s_arena;
static tinfl_decompressor *s_inflate;
static sy_assets_stats_t s_st;

static void lock(void)
{
  xSemaphoreTake(s_mtx, portMAX_DELAY);
  sy_cache_set_now(s_cache, (uint32_t)(esp_timer_get_time() / 1000));
}
static void unlock(void) { xSemaphoreGive(s_mtx); }

static void *arena_alloc(void *ctx, size_t n)
{
  (void)ctx;
  return multi_heap_malloc(s_arena, n);
}
static void arena_free(void *ctx, void *p)
{
  (void)ctx;
  multi_heap_free(s_arena, p);
}

static void reply(uint32_t req_id, uint32_t gen, int code)
{
  if (!s_cfg.send || (s_cfg.session_gen && s_cfg.session_gen() != gen) || req_id == 0) return;
  uint8_t m[24];
  const size_t n = code ? sy_msg_err(m, sizeof m, req_id, (uint32_t)code, SY_T_ASSET_END)
                        : sy_msg_ok_empty(m, sizeof m, req_id);
  for (int i = 0; i < 50 && !s_cfg.send(m, n); i++) vTaskDelay(pdMS_TO_TICKS(2));
}

static int load(const end_job_t *j, const uint8_t *blob)
{
  uint8_t sha[32];
  if (mbedtls_sha256(blob, j->len, sha, 0) != 0) return SY_ERR_HASH;
  if (memcmp(sha, j->id, SY_ASSET_ID_LEN) != 0) {
    s_st.hash_fail++;
    return SY_ERR_HASH;
  }
  sy_blob_t b;
  const int pe = sy_blob_parse(blob, j->len, &b);
  if (pe) return pe;
  lock();
  sy_cache_entry_t *e = sy_cache_reserve(s_cache, j->id, b.fmt, b.w, b.h, b.raw_len);
  unlock();
  if (!e) return SY_ERR_NO_MEM;
  int err = 0;
  if (b.enc == SY_ENC_RAW) {
    memcpy(e->px, b.payload, b.raw_len);
  } else {
    tinfl_init(s_inflate);
    size_t in_n = b.payload_len, out_n = b.raw_len;
    const tinfl_status st = tinfl_decompress(s_inflate, b.payload, &in_n, e->px, e->px, &out_n,
                                             TINFL_FLAG_USING_NON_WRAPPING_OUTPUT_BUF);
    if (st != TINFL_STATUS_DONE || out_n != b.raw_len) {
      ESP_LOGW(TAG, "inflate failed st=%d out=%u want=%lu", (int)st, (unsigned)out_n,
               (unsigned long)b.raw_len);
      s_st.inflate_fail++;
      err = SY_ERR_FORMAT;
    }
  }
  lock();
  if (err) sy_cache_abort(s_cache, e);
  else sy_cache_commit(s_cache, e);
  unlock();
  if (!err) s_st.loaded++;
  return err;
}

static void asset_task(void *arg)
{
  (void)arg;
  end_job_t j;
  for (;;) {
    if (xQueueReceive(s_q, &j, portMAX_DELAY) != pdTRUE) continue;
    const int64_t t0 = esp_timer_get_time();
    const int err = load(&j, s_xf->slot[j.slot].buf);
    lock();
    sy_xfer_release(s_xf, j.slot);
    unlock();
    ESP_LOGI(TAG, "asset %02x%02x%02x%02x len=%lu %s in %lu us", j.id[0], j.id[1], j.id[2], j.id[3],
             (unsigned long)j.len, err ? "FAILED" : "ok",
             (unsigned long)(esp_timer_get_time() - t0));
    reply(j.req_id, j.gen, err);
    if (!err && s_cfg.ready) s_cfg.ready(j.id);
  }
}

esp_err_t sy_assets_start(const sy_assets_cfg_t *cfg)
{
  s_cfg = *cfg;
  SemaphoreHandle_t mtx = xSemaphoreCreateMutex();
  s_q = xQueueCreate(4, sizeof(end_job_t));
  s_cache = heap_caps_calloc(1, sizeof *s_cache, MALLOC_CAP_SPIRAM);
  s_xf = heap_caps_calloc(1, sizeof *s_xf, MALLOC_CAP_SPIRAM);
  s_inflate = heap_caps_malloc(sizeof(tinfl_decompressor), MALLOC_CAP_SPIRAM);
  void *arena = heap_caps_malloc(SY_ASSET_CACHE_BYTES, MALLOC_CAP_SPIRAM);
  uint8_t *s0 = heap_caps_malloc(SY_XFER_SMALL, MALLOC_CAP_SPIRAM);
  uint8_t *s1 = heap_caps_malloc(SY_XFER_SMALL, MALLOC_CAP_SPIRAM);
  uint8_t *lg = heap_caps_malloc(SY_XFER_LARGE, MALLOC_CAP_SPIRAM);
  if (!mtx || !s_q || !s_cache || !s_xf || !s_inflate || !arena || !s0 || !s1 || !lg) {
    ESP_LOGE(TAG, "allocation failed");
    return ESP_ERR_NO_MEM;
  }
  s_arena = multi_heap_register(arena, SY_ASSET_CACHE_BYTES);
  if (!s_arena) return ESP_ERR_NO_MEM;
  sy_cache_init(s_cache, arena_alloc, arena_free, NULL);
  sy_xfer_init(s_xf, s0, s1, lg);
  s_mtx = mtx; /* published last: callers treat a NULL mutex as "not started" */
  if (xTaskCreatePinnedToCore(asset_task, "asset", ASSET_STACK, NULL, 4, &s_task, 0) != pdPASS) {
    return ESP_ERR_NO_MEM;
  }
  ESP_LOGI(TAG, "cache arena %u B, staging 2x%u + %u B", (unsigned)SY_ASSET_CACHE_BYTES,
           (unsigned)SY_XFER_SMALL, (unsigned)SY_XFER_LARGE);
  return ESP_OK;
}

int sy_assets_begin(uint8_t x, const uint8_t id[SY_ASSET_ID_LEN], uint32_t len, bool pin,
                    uint32_t now_ms)
{
  if (!s_mtx) return SY_ERR_BUSY;
  lock();
  const int r = sy_xfer_begin(s_xf, x, id, len, pin, now_ms);
  unlock();
  return r;
}

static int queue_end(uint8_t x, uint32_t req_id, uint32_t gen)
{
  end_job_t j = {.req_id = req_id, .gen = gen};
  bool pin;
  const int r = sy_xfer_end(s_xf, x, &j.slot, &j.len, j.id, &pin);
  if (r) return r;
  if (xQueueSend(s_q, &j, 0) != pdTRUE) {
    sy_xfer_release(s_xf, j.slot);
    return SY_ERR_BUSY;
  }
  return 0;
}

void sy_assets_bulk(uint8_t x, const uint8_t *data, size_t n, uint32_t now_ms)
{
  if (!s_mtx) return;
  lock();
  if (sy_xfer_bulk(s_xf, x, data, n, now_ms)) {
    /* the deferred asset.end can run now */
    const uint32_t req = s_xf->x[x].end_req, gen = s_xf->x[x].end_gen;
    const int r = queue_end(x, req, gen);
    unlock();
    if (r) reply(req, gen, r);
    return;
  }
  unlock();
}

int sy_assets_end(uint8_t x, uint32_t req_id, uint32_t gen)
{
  if (!s_mtx) return SY_ERR_NOT_FOUND;
  lock();
  int r;
  if (sy_xfer_incomplete(s_xf, x)) {
    /* control frames overtake queued bulk frames (spec 1.3 sender priority): wait for them */
    sy_xfer_defer_end(s_xf, x, req_id, gen);
    r = 0;
  } else {
    r = queue_end(x, req_id, gen);
  }
  unlock();
  return r;
}

void sy_assets_expire(uint32_t now_ms)
{
  if (!s_mtx) return;
  uint32_t req[4], gen[4];
  int n = 0;
  lock();
  for (int x = 1; x < 256 && n < 4; x++) {
    const sy_xfer_t *t = &s_xf->x[x];
    if (t->open && t->end_pending && now_ms - t->last_ms >= SY_XFER_EXPIRE_MS) {
      req[n] = t->end_req;
      gen[n++] = t->end_gen;
    }
  }
  sy_xfer_expire(s_xf, now_ms);
  unlock();
  for (int i = 0; i < n; i++) reply(req[i], gen[i], SY_ERR_TIMEOUT);
}

void sy_assets_abort_all(void)
{
  if (!s_mtx) return;
  lock();
  sy_xfer_abort_all(s_xf);
  unlock();
}

bool sy_assets_staging_full(void)
{
  if (!s_mtx) return false;
  lock();
  const bool r = sy_xfer_all_busy(s_xf);
  unlock();
  return r;
}

bool sy_assets_has(const uint8_t id[SY_ASSET_ID_LEN])
{
  if (!s_mtx) return false;
  lock();
  const bool r = sy_cache_find(s_cache, id) != NULL;
  unlock();
  return r;
}

bool sy_assets_get_pin(const uint8_t id[SY_ASSET_ID_LEN], sy_asset_info_t *out)
{
  if (!s_mtx) return false;
  lock();
  sy_cache_entry_t *e = sy_cache_find(s_cache, id);
  if (e) {
    e->pins++;
    out->fmt = e->fmt;
    out->w = e->w;
    out->h = e->h;
    out->px = e->px;
  }
  unlock();
  return e != NULL;
}

void sy_assets_unpin(const uint8_t id[SY_ASSET_ID_LEN])
{
  if (!s_mtx) return;
  lock();
  sy_cache_unpin(s_cache, id);
  unlock();
}

void sy_assets_drop(const uint8_t id[SY_ASSET_ID_LEN])
{
  if (!s_mtx) return;
  lock();
  sy_cache_drop(s_cache, id);
  unlock();
}

void sy_assets_get_stats(sy_assets_stats_t *out)
{
  if (!s_mtx || !s_arena) {
    memset(out, 0, sizeof *out);
    return;
  }
  lock();
  *out = s_st;
  out->used = s_cache->used_bytes;
  out->count = s_cache->count;
  out->evictions = s_cache->evictions;
  out->evicted_referenced = s_cache->evicted_referenced;
  out->dropped = s_cache->dropped;
  multi_heap_info_t info;
  multi_heap_get_info(s_arena, &info);
  out->largest_free = (uint32_t)info.largest_free_block;
  unlock();
}

void sy_assets_retag_begin(void)
{
  if (!s_mtx) return;
  lock();
  sy_cache_retag_begin(s_cache);
}

void sy_assets_retag(const uint8_t id[SY_ASSET_ID_LEN], uint32_t rank)
{
  if (s_mtx) sy_cache_retag(s_cache, id, rank);
}

void sy_assets_retag_end(void)
{
  if (s_mtx) unlock();
}

UBaseType_t sy_assets_stack_free(void) { return s_task ? uxTaskGetStackHighWaterMark(s_task) : 0; }
