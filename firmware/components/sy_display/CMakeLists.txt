idf_component_register(
  SRCS "flush.c" "frame_sync.c" "lv_mem_psram.c" "fbcrc.c" "testpattern.c" "bench.c"
  INCLUDE_DIRS "include"
  PRIV_INCLUDE_DIRS "."
  REQUIRES esp_lcd lvgl__lvgl sy_board
  PRIV_REQUIRES esp_timer esp_rom heap esp_psram esp_hw_support sy_input
)

# lv_mem_psram.c provides LVGL's custom allocator; nothing else references it, so force the link.
target_link_libraries(${COMPONENT_LIB} INTERFACE "-Wl,-u,lv_malloc_core")
