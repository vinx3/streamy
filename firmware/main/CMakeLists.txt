idf_component_register(
  SRCS "app_main.c" "settings.c" "ui_task.c" "demo_screen.c" "console.c" "flash_gate.c"
       "link_router.c" "dispatch.c"
  INCLUDE_DIRS "."
  REQUIRES sy_board sy_display sy_fonts lvgl__lvgl sy_link sy_proto sy_scene sy_ui sy_input sy_assets
  PRIV_REQUIRES nvs_flash esp_driver_uart esp_driver_gpio esp_timer esp_system esp_hw_support
                esp_psram heap spi_flash esp_partition esp_rom esp_driver_usb_serial_jtag
                vfs soc
)
