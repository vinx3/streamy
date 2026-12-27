/* Reset guard: deep-sleep hop for non-power resets, crash counter and safe mode.
 *
 * A bare esp_restart() with the RGB panel running hangs about 1 time in 3 on this board
 * (.re/findings/bringup.md section 6), and a software reset is documented to leave PSRAM + panel
 * in a bad state. A 100 ms timer deep sleep is a full digital reset and measured 16/16 clean.
 */
#include <string.h>

#include "esp_log.h"
#include "esp_sleep.h"
#include "esp_timer.h"
#include "sdkconfig.h"
#include "sy_board.h"

static const char *TAG = "sy_guard";

#define RTC_MAGIC 0x53593031u
#define SAFE_CRASHES 3
#define HEALTHY_S 10

typedef struct {
  uint32_t magic;
  uint32_t boot_count;
  uint32_t crash_count;
  uint32_t hop_pending;
  uint32_t orig_reason;
  uint32_t last_uptime_s;
} rtc_state_t;

RTC_NOINIT_ATTR static rtc_state_t s_rtc;
static sy_boot_info_t s_info;
static bool s_done;

const char *sy_board_reason_str(esp_reset_reason_t r)
{
  switch (r) {
    case ESP_RST_POWERON: return "POWERON";
    case ESP_RST_EXT: return "EXT";
    case ESP_RST_SW: return "SW";
    case ESP_RST_PANIC: return "PANIC";
    case ESP_RST_INT_WDT: return "INT_WDT";
    case ESP_RST_TASK_WDT: return "TASK_WDT";
    case ESP_RST_WDT: return "WDT";
    case ESP_RST_DEEPSLEEP: return "DEEPSLEEP";
    case ESP_RST_BROWNOUT: return "BROWNOUT";
    case ESP_RST_SDIO: return "SDIO";
    case ESP_RST_USB: return "USB";
    case ESP_RST_JTAG: return "JTAG";
    default: return "UNKNOWN";
  }
}

static bool is_crash(esp_reset_reason_t r)
{
  return r == ESP_RST_PANIC || r == ESP_RST_INT_WDT || r == ESP_RST_TASK_WDT || r == ESP_RST_WDT;
}

static bool needs_hop(esp_reset_reason_t r)
{
  switch (r) {
    case ESP_RST_POWERON:
    case ESP_RST_EXT:
    case ESP_RST_DEEPSLEEP:
    case ESP_RST_BROWNOUT:
      return false;
    default:
      return true; /* SW, PANIC, INT_WDT, TASK_WDT, WDT, USB, JTAG, ... */
  }
}

static void hop_to_deep_sleep(void)
{
  esp_sleep_enable_timer_wakeup(100 * 1000);
  esp_deep_sleep_start();
}

static void uptime_cb(void *arg)
{
  (void)arg;
  const uint32_t s = (uint32_t)(esp_timer_get_time() / 1000000);
  s_rtc.last_uptime_s = s;
  if (s >= HEALTHY_S && s_rtc.crash_count != 0) s_rtc.crash_count = 0;
}

esp_err_t sy_board_reset_guard(void)
{
  const esp_reset_reason_t reason = esp_reset_reason();
  if (s_rtc.magic != RTC_MAGIC || reason == ESP_RST_POWERON) {
    memset(&s_rtc, 0, sizeof s_rtc);
    s_rtc.magic = RTC_MAGIC;
  }


  s_info.reason = reason;
  s_info.orig_reason = reason;
  s_info.hop = false;

  if (reason == ESP_RST_DEEPSLEEP && s_rtc.hop_pending) {
    s_info.hop = true;
    s_info.orig_reason = (esp_reset_reason_t)s_rtc.orig_reason;
    s_rtc.hop_pending = 0;
  } else {
    s_rtc.hop_pending = 0;
    if (is_crash(reason)) {
      if (s_rtc.last_uptime_s < HEALTHY_S) s_rtc.crash_count++;
      else s_rtc.crash_count = 0;
    }
#if CONFIG_SY_RESET_HOP
    if (needs_hop(reason)) {
      s_rtc.orig_reason = (uint32_t)reason;
      s_rtc.hop_pending = 1;
      hop_to_deep_sleep(); /* does not return */
    }
#endif
  }
  s_rtc.last_uptime_s = 0;
  s_rtc.boot_count++; /* counted once per real boot, not for the first half of a hop */

  s_info.boot_count = s_rtc.boot_count;
  s_info.crash_count = s_rtc.crash_count;
  s_info.safe = s_rtc.crash_count >= SAFE_CRASHES;
  s_done = true;

  const esp_timer_create_args_t args = {.callback = uptime_cb, .name = "sy_uptime"};
  esp_timer_handle_t t = NULL;
  if (esp_timer_create(&args, &t) == ESP_OK) esp_timer_start_periodic(t, 1000000);
  return ESP_OK;
}

const sy_boot_info_t *sy_board_boot_info(void) { return &s_info; }

bool sy_board_safe_mode(void) { return s_done && s_info.safe; }

void sy_board_restart(void)
{
  sy_board_backlight_set(0, 0);
#if CONFIG_SY_RESET_HOP
  s_rtc.orig_reason = (uint32_t)ESP_RST_SW;
  s_rtc.hop_pending = 1;
  ESP_LOGI(TAG, "restart via deep-sleep hop");
  hop_to_deep_sleep();
#else
  ESP_LOGW(TAG, "restart via bare esp_restart (SY_RESET_HOP=n)");
  esp_restart();
#endif
  for (;;) {
  }
}
