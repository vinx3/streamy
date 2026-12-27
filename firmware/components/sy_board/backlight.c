/* Backlight: LEDC on GPIO38, 150 Hz, 14 bit.
 *
 * WARNING (cost hours): on ESP32-S3 at the timer's maximum resolution a duty of 2^14 overflows
 * the counter and the output goes LOW. Full scale MUST be (1 << 14) - 1.
 */
#include <math.h>

#include "driver/ledc.h"
#include "esp_check.h"
#include "esp_log.h"
#include "esp_timer.h"
#include "pins.h"
#include "sy_board.h"

static const char *TAG = "sy_bl";

#define BL_TIMER LEDC_TIMER_0
#define BL_CH LEDC_CHANNEL_0
#define BL_FREQ_HZ 150
#define FADE_STEP_MS 10

static uint32_t s_blmin = 164; /* B10: lowest visible duty */
static volatile uint32_t s_duty;
static uint8_t s_target;
static float s_cur_level; /* 0..255, what the fade has reached */
static float s_step;
static esp_timer_handle_t s_fade_timer;

static uint32_t level_to_duty(float level)
{
  if (level <= 0.0f) return 0;
  if (level > 255.0f) level = 255.0f;
  const float n = powf(level / 255.0f, 2.2f);
  uint32_t d = s_blmin + (uint32_t)((float)(SY_BL_DUTY_MAX - s_blmin) * n + 0.5f);
  if (d > SY_BL_DUTY_MAX) d = SY_BL_DUTY_MAX;
  return d;
}

static void apply_duty(uint32_t d)
{
  if (d > SY_BL_DUTY_MAX) d = SY_BL_DUTY_MAX;
  s_duty = d;
  ledc_set_duty(LEDC_LOW_SPEED_MODE, BL_CH, d);
  ledc_update_duty(LEDC_LOW_SPEED_MODE, BL_CH);
}

static void fade_cb(void *arg)
{
  (void)arg;
  s_cur_level += s_step;
  if ((s_step > 0 && s_cur_level >= s_target) || (s_step < 0 && s_cur_level <= s_target)) {
    s_cur_level = s_target;
    esp_timer_stop(s_fade_timer);
  }
  apply_duty(level_to_duty(s_cur_level));
}

esp_err_t sy_board_backlight_init(void)
{
  const ledc_timer_config_t timer = {
    .speed_mode = LEDC_LOW_SPEED_MODE,
    .duty_resolution = LEDC_TIMER_14_BIT,
    .timer_num = BL_TIMER,
    .freq_hz = BL_FREQ_HZ,
    .clk_cfg = LEDC_AUTO_CLK,
  };
  ESP_RETURN_ON_ERROR(ledc_timer_config(&timer), TAG, "ledc timer");
  const ledc_channel_config_t ch = {
    .gpio_num = SY_PIN_BL,
    .speed_mode = LEDC_LOW_SPEED_MODE,
    .channel = BL_CH,
    .timer_sel = BL_TIMER,
    .duty = 0,
    .hpoint = 0,
  };
  ESP_RETURN_ON_ERROR(ledc_channel_config(&ch), TAG, "ledc channel");
  const esp_timer_create_args_t ta = {.callback = fade_cb, .name = "sy_bl_fade"};
  ESP_RETURN_ON_ERROR(esp_timer_create(&ta, &s_fade_timer), TAG, "fade timer");
  ESP_LOGI(TAG, "ledc gpio=%d freq=%luHz res=14bit full_scale=%lu", SY_PIN_BL,
           (unsigned long)ledc_get_freq(LEDC_LOW_SPEED_MODE, BL_TIMER),
           (unsigned long)SY_BL_DUTY_MAX);
  return ESP_OK;
}

void sy_board_backlight_set(uint8_t level, uint16_t fade_ms)
{
  s_target = level;
  if (s_fade_timer) esp_timer_stop(s_fade_timer);
  if (fade_ms < FADE_STEP_MS || !s_fade_timer) {
    s_cur_level = level;
    apply_duty(level_to_duty(level));
    return;
  }
  const float steps = (float)fade_ms / (float)FADE_STEP_MS;
  s_step = ((float)level - s_cur_level) / steps;
  if (s_step == 0.0f) {
    apply_duty(level_to_duty(s_cur_level));
    return;
  }
  esp_timer_start_periodic(s_fade_timer, FADE_STEP_MS * 1000);
}

uint32_t sy_board_backlight_duty(void) { return s_duty; }
uint8_t sy_board_backlight_level(void) { return s_target; }

void sy_board_backlight_set_min_duty(uint32_t blmin)
{
  if (blmin < SY_BL_DUTY_MAX) s_blmin = blmin;
}
