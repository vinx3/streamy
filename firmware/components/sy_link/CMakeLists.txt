idf_component_register(
  SRCS "cobs.c" "crc32.c" "frame.c" "arq.c" "port_uart.c" "log_hook.c"
  INCLUDE_DIRS "include"
  REQUIRES freertos esp_common
  PRIV_REQUIRES esp_driver_uart esp_timer heap log vfs
)
