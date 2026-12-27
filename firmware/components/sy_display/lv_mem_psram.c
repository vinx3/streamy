/* LVGL custom allocator (CONFIG_LV_USE_CUSTOM_MALLOC): explicit PSRAM, falls back to internal.
 * heap_caps_* is thread-safe. LVGL calls these through lv_malloc / lv_realloc / lv_free. */
#include <string.h>

#include "esp_heap_caps.h"
#include "lvgl.h"

void lv_mem_init(void) {}
void lv_mem_deinit(void) {}

lv_mem_pool_t lv_mem_add_pool(void *mem, size_t bytes)
{
  (void)mem;
  (void)bytes;
  return NULL;
}

void lv_mem_remove_pool(lv_mem_pool_t pool) { (void)pool; }

void *lv_malloc_core(size_t size)
{
  void *p = heap_caps_malloc(size, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
  if (!p) p = heap_caps_malloc(size, MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT);
  return p;
}

void *lv_realloc_core(void *p, size_t new_size)
{
  void *q = heap_caps_realloc(p, new_size, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
  if (!q) q = heap_caps_realloc(p, new_size, MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT);
  return q;
}

void lv_free_core(void *p) { heap_caps_free(p); }

void lv_mem_monitor_core(lv_mem_monitor_t *mon)
{
  memset(mon, 0, sizeof *mon);
  mon->total_size = heap_caps_get_total_size(MALLOC_CAP_SPIRAM);
  mon->free_size = heap_caps_get_free_size(MALLOC_CAP_SPIRAM);
  mon->free_biggest_size = heap_caps_get_largest_free_block(MALLOC_CAP_SPIRAM);
}

lv_result_t lv_mem_test_core(void) { return LV_RESULT_OK; }
