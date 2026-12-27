idf_component_register(
  SRCS "blob.c" "cache.c" "xfer.c" "assets_esp.c"
  INCLUDE_DIRS "include"
  REQUIRES sy_proto freertos esp_common
  PRIV_REQUIRES mbedtls esp_rom heap log esp_timer
)
