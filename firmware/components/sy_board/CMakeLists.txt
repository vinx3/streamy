idf_component_register(
  SRCS "st7701_init.c" "panel.c" "gt911.c" "backlight.c" "reset_guard.c"
  INCLUDE_DIRS "include"
  PRIV_INCLUDE_DIRS "."
  REQUIRES esp_lcd
  PRIV_REQUIRES esp_driver_ledc esp_driver_i2c esp_driver_gpio esp_timer esp_system
                esp_hw_support esp_rom heap esp_psram
                espressif__esp_lcd_st7701 espressif__esp_lcd_panel_io_additions
                espressif__esp_lcd_touch espressif__esp_lcd_touch_gt911
)
