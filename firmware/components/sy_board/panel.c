/* ST7701S + RGB panel bring-up. Created from the main task so the bounce ISR is on core 0. */
#include <string.h>

#include "esp_check.h"
#include "esp_lcd_panel_io.h"
#include "esp_lcd_panel_io_additions.h"
#include "esp_lcd_panel_rgb.h"
#include "esp_lcd_st7701.h"
#include "esp_log.h"
#include "esp_timer.h"
#include "pins.h"
#include "st7701_init.h"
#include "sy_board.h"

static const char *TAG = "sy_panel";
static uint32_t s_init_ms;

uint32_t sy_board_panel_init_ms(void) { return s_init_ms; }

esp_err_t sy_board_panel_init(esp_lcd_panel_handle_t *out_panel, void **out_fb0, void **out_fb1)
{
  const int64_t t0 = esp_timer_get_time();

  const spi_line_config_t line = {
    .cs_io_type = IO_TYPE_GPIO,
    .cs_gpio_num = SY_PIN_LCD_CS,
    .scl_io_type = IO_TYPE_GPIO,
    .scl_gpio_num = SY_PIN_LCD_SCL,
    .sda_io_type = IO_TYPE_GPIO,
    .sda_gpio_num = SY_PIN_LCD_SDA,
    .io_expander = NULL,
  };
  const esp_lcd_panel_io_3wire_spi_config_t io_cfg = ST7701_PANEL_IO_3WIRE_SPI_CONFIG(line, 0);
  esp_lcd_panel_io_handle_t io = NULL;
  ESP_RETURN_ON_ERROR(esp_lcd_new_panel_io_3wire_spi(&io_cfg, &io), TAG, "3wire spi io");

  const esp_lcd_rgb_panel_config_t rgb_cfg = {
    .clk_src = LCD_CLK_SRC_PLL160M,
    .timings = {
      .pclk_hz = 10 * 1000 * 1000,
      .h_res = SY_LCD_W,
      .v_res = SY_LCD_H,
      .hsync_pulse_width = 10,
      .hsync_back_porch = 10,
      .hsync_front_porch = 20,
      .vsync_pulse_width = 10,
      .vsync_back_porch = 10,
      .vsync_front_porch = 10,
      .flags.pclk_active_neg = false,
    },
    .data_width = 16,
    .bits_per_pixel = 16,
    .num_fbs = 2,
    .bounce_buffer_size_px = SY_BOUNCE_PX,
    .psram_trans_align = 64,
    .hsync_gpio_num = SY_PIN_HSYNC,
    .vsync_gpio_num = SY_PIN_VSYNC,
    .de_gpio_num = SY_PIN_DE,
    .pclk_gpio_num = SY_PIN_PCLK,
    .disp_gpio_num = -1,
    /* Little-endian RGB565: D0..D4 = B0..B4, D5..D10 = G0..G5, D11..D15 = R0..R4 */
    .data_gpio_nums = {4, 5, 6, 7, 15, 8, 20, 3, 46, 9, 10, 11, 12, 13, 14, 0},
    .flags.fb_in_psram = 1,
  };
  const st7701_vendor_config_t vendor = {
    .rgb_config = &rgb_cfg,
    .init_cmds = sy_st7701_init_cmds,
    .init_cmds_size = (uint16_t)sy_st7701_init_cmds_count,
    .flags = {
      .mirror_by_cmd = 0,
      .auto_del_panel_io = 0, /* SPI pins are dedicated on this board */
    },
  };
  const esp_lcd_panel_dev_config_t dev_cfg = {
    .reset_gpio_num = -1,
    .rgb_ele_order = LCD_RGB_ELEMENT_ORDER_RGB,
    .bits_per_pixel = 18,
    .vendor_config = (void *)&vendor,
  };
  esp_lcd_panel_handle_t panel = NULL;
  ESP_RETURN_ON_ERROR(esp_lcd_new_panel_st7701(io, &dev_cfg, &panel), TAG, "new st7701");
  ESP_RETURN_ON_ERROR(esp_lcd_panel_reset(panel), TAG, "panel reset");
  ESP_RETURN_ON_ERROR(esp_lcd_panel_init(panel), TAG, "panel init");

  void *fb0 = NULL, *fb1 = NULL;
  ESP_RETURN_ON_ERROR(esp_lcd_rgb_panel_get_frame_buffer(panel, 2, &fb0, &fb1), TAG, "get fbs");
  memset(fb0, 0, SY_LCD_W * SY_LCD_H * 2);
  memset(fb1, 0, SY_LCD_W * SY_LCD_H * 2);

  s_init_ms = (uint32_t)((esp_timer_get_time() - t0) / 1000);
  ESP_LOGI(TAG, "ok fb0=%p fb1=%p bounce=%d init_ms=%lu", fb0, fb1, SY_BOUNCE_PX,
           (unsigned long)s_init_ms);
  *out_panel = panel;
  *out_fb0 = fb0;
  *out_fb1 = fb1;
  return ESP_OK;
}
