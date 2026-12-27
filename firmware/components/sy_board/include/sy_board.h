/* sy_board: reset guard, backlight, ST7701S RGB panel, GT911 touch. ESP only. */
#pragma once

#include <stdbool.h>
#include <stdint.h>

#include "esp_err.h"
#include "esp_lcd_panel_ops.h"
#include "esp_system.h"

#ifdef __cplusplus
extern "C" {
#endif

/* Snapshot of what the reset guard decided on this boot (RTC_NOINIT backed). */
typedef struct {
  esp_reset_reason_t reason;       /* reason reported by the chip on this boot */
  esp_reset_reason_t orig_reason;  /* reason before the deep-sleep hop (== reason if no hop) */
  bool hop;                        /* this boot is the second half of a hop */
  uint32_t boot_count;
  uint32_t crash_count;
  bool safe;
} sy_boot_info_t;

const char *sy_board_reason_str(esp_reset_reason_t r);

/* May not return: turns a non-power reset into a 100 ms timer deep sleep. */
esp_err_t sy_board_reset_guard(void);
bool sy_board_safe_mode(void);
const sy_boot_info_t *sy_board_boot_info(void);
/* Restart through the deep-sleep hop (never a bare esp_restart with the panel running). */
void sy_board_restart(void) __attribute__((noreturn));

/* Backlight: LEDC GPIO38, 150 Hz, 14 bit. Full scale is (1<<14)-1 (2^14 overflows to LOW). */
#define SY_BL_DUTY_MAX ((1u << 14) - 1u)
esp_err_t sy_board_backlight_init(void);
void sy_board_backlight_set(uint8_t level, uint16_t fade_ms); /* 0..255, gamma 2.2 */
uint32_t sy_board_backlight_duty(void);                       /* duty currently programmed */
uint8_t sy_board_backlight_level(void);                       /* target level last requested */
void sy_board_backlight_set_min_duty(uint32_t blmin);

esp_err_t sy_board_panel_init(esp_lcd_panel_handle_t *panel, void **fb0, void **fb1);
uint32_t sy_board_panel_init_ms(void);

typedef enum {
  SY_TOUCH_DOWN,
  SY_TOUCH_UP,
  SY_TOUCH_NOT_READY,
  SY_TOUCH_ERROR
} sy_touch_status_t;

esp_err_t sy_board_touch_init(void); /* probes 0x5D then 0x14; 400 kHz then 100 kHz */
sy_touch_status_t sy_board_touch_read(int16_t *x, int16_t *y); /* raw panel coordinates */
uint8_t sy_board_touch_addr(void);
uint32_t sy_board_touch_hz(void);
const char *sy_board_touch_id(void);
uint32_t sy_board_touch_errors(void);

#ifdef __cplusplus
}
#endif
