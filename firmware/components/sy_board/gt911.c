/* GT911 capacitive touch: polled over I2C (no INT, no RST wired). */
#include <string.h>

#include "driver/gpio.h"
#include "driver/i2c_master.h"
#include "esp_check.h"
#include "esp_lcd_panel_io.h"
#include "esp_lcd_touch.h"
#include "esp_lcd_touch_gt911.h"
#include "esp_log.h"
#include "pins.h"
#include "sdkconfig.h"
#include "sy_board.h"

static const char *TAG = "sy_touch";

static i2c_master_bus_handle_t s_bus;
static esp_lcd_touch_handle_t s_touch;
static esp_lcd_panel_io_handle_t s_io;
static uint8_t s_addr;
static uint32_t s_hz;
static char s_id[5] = "?";
static uint32_t s_consec_err;
static uint32_t s_total_err;

uint8_t sy_board_touch_addr(void) { return s_addr; }
uint32_t sy_board_touch_hz(void) { return s_hz; }
const char *sy_board_touch_id(void) { return s_id; }
uint32_t sy_board_touch_errors(void) { return s_total_err; }

static esp_err_t read_product_id(uint8_t addr)
{
  const i2c_device_config_t dc = {
    .dev_addr_length = I2C_ADDR_BIT_LEN_7,
    .device_address = addr,
    .scl_speed_hz = 100000,
  };
  i2c_master_dev_handle_t dev = NULL;
  ESP_RETURN_ON_ERROR(i2c_master_bus_add_device(s_bus, &dc, &dev), TAG, "add dev");
  const uint8_t reg[2] = {0x81, 0x40};
  uint8_t id[4] = {0};
  const esp_err_t e = i2c_master_transmit_receive(dev, reg, 2, id, 4, 50);
  i2c_master_bus_rm_device(dev);
  if (e != ESP_OK) return e;
  for (int i = 0; i < 4; i++) s_id[i] = (id[i] >= 0x20 && id[i] < 0x7F) ? (char)id[i] : '\0';
  s_id[4] = '\0';
  return ESP_OK;
}

static esp_err_t create_touch(uint8_t addr, uint32_t hz)
{
  esp_lcd_panel_io_i2c_config_t io_cfg = ESP_LCD_TOUCH_IO_I2C_GT911_CONFIG();
  io_cfg.dev_addr = addr;
  io_cfg.scl_speed_hz = hz;
  esp_lcd_panel_io_handle_t io = NULL;
  ESP_RETURN_ON_ERROR(esp_lcd_new_panel_io_i2c(s_bus, &io_cfg, &io), TAG, "touch io");

  esp_lcd_touch_io_gt911_config_t gt_cfg = {.dev_addr = addr};
  const esp_lcd_touch_config_t cfg = {
    .x_max = SY_LCD_W,
    .y_max = SY_LCD_H,
    .rst_gpio_num = GPIO_NUM_NC,
    .int_gpio_num = GPIO_NUM_NC,
    .flags = {.swap_xy = 0, .mirror_x = 0, .mirror_y = 0},
    .driver_data = &gt_cfg,
  };
  ESP_RETURN_ON_ERROR(esp_lcd_touch_new_i2c_gt911(io, &cfg, &s_touch), TAG, "gt911");
  s_io = io;
  s_hz = hz;
  return ESP_OK;
}

esp_err_t sy_board_touch_init(void)
{
  /* GPIO19 is the USB D- pad by default; hand it back to the GPIO matrix. */
  gpio_reset_pin(SY_PIN_TOUCH_SDA);

  const i2c_master_bus_config_t bus_cfg = {
    .i2c_port = I2C_NUM_0,
    .sda_io_num = SY_PIN_TOUCH_SDA,
    .scl_io_num = SY_PIN_TOUCH_SCL,
    .clk_source = I2C_CLK_SRC_DEFAULT,
    .glitch_ignore_cnt = 7,
    .flags.enable_internal_pullup = true,
  };
  ESP_RETURN_ON_ERROR(i2c_new_master_bus(&bus_cfg, &s_bus), TAG, "i2c bus");

  const bool ack5d = i2c_master_probe(s_bus, 0x5D, 50) == ESP_OK;
  const bool ack14 = i2c_master_probe(s_bus, 0x14, 50) == ESP_OK;
  if (!ack5d && !ack14) {
    ESP_LOGE(TAG, "gt911 not found on SDA=%d SCL=%d", SY_PIN_TOUCH_SDA, SY_PIN_TOUCH_SCL);
    return ESP_ERR_NOT_FOUND;
  }
  s_addr = ack5d ? 0x5D : 0x14;
  if (read_product_id(s_addr) != ESP_OK) ESP_LOGW(TAG, "product id read failed");

  uint32_t hz = CONFIG_SY_TOUCH_I2C_HZ;
  esp_err_t e = create_touch(s_addr, hz);
  if (e == ESP_OK && esp_lcd_touch_read_data(s_touch) != ESP_OK && hz > 100000) {
    ESP_LOGW(TAG, "first read failed at %lu Hz, falling back to 100 kHz", (unsigned long)hz);
    esp_lcd_touch_del(s_touch);
    s_touch = NULL;
    hz = 100000;
    e = create_touch(s_addr, hz);
  }
  ESP_RETURN_ON_ERROR(e, TAG, "create touch");
  ESP_LOGI(TAG, "gt911 addr=0x%02X i2c_hz=%lu id=%s", s_addr, (unsigned long)s_hz, s_id);
  return ESP_OK;
}

sy_touch_status_t sy_board_touch_read(int16_t *x, int16_t *y)
{
  if (!s_touch) return SY_TOUCH_NOT_READY;
  /* Spec 2.3: status 0x814E bit 7 clear means "not ready"; the driver would report that as no
   * touch, so read the status first and keep the caller's last state instead. */
  uint8_t status = 0;
  if (s_io && esp_lcd_panel_io_rx_param(s_io, 0x814E, &status, 1) == ESP_OK &&
      (status & 0x80) == 0) {
    s_consec_err = 0;
    return SY_TOUCH_NOT_READY;
  }
  if (esp_lcd_touch_read_data(s_touch) != ESP_OK) {
    s_total_err++;
    if (++s_consec_err >= 3 && s_hz > 100000) {
      ESP_LOGW(TAG, "3 consecutive read errors, falling back to 100 kHz");
      esp_lcd_touch_del(s_touch);
      s_touch = NULL;
      if (create_touch(s_addr, 100000) != ESP_OK) return SY_TOUCH_ERROR;
      s_consec_err = 0;
    }
    return SY_TOUCH_ERROR;
  }
  s_consec_err = 0;
  esp_lcd_touch_point_data_t pt[1];
  uint8_t n = 0;
  esp_lcd_touch_get_data(s_touch, pt, &n, 1);
  if (n == 0) return SY_TOUCH_UP;
  int px = pt[0].x, py = pt[0].y;
  if (px > SY_LCD_W - 1) px = SY_LCD_W - 1;
  if (py > SY_LCD_H - 1) py = SY_LCD_H - 1;
  *x = (int16_t)px;
  *y = (int16_t)py;
  return SY_TOUCH_DOWN;
}
