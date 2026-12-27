#include "app.h"
#include "esp_log.h"
#include "nvs.h"
#include "nvs_flash.h"
#include "sdkconfig.h"

static const char *TAG = "sy_cfg";
static nvs_handle_t s_h;
static bool s_ok;

void settings_init(void)
{
  esp_err_t e = nvs_flash_init();
  if (e == ESP_ERR_NVS_NO_FREE_PAGES || e == ESP_ERR_NVS_NEW_VERSION_FOUND) {
    nvs_flash_erase();
    e = nvs_flash_init();
  }
  if (e == ESP_OK) e = nvs_open("streamy", NVS_READWRITE, &s_h);
  s_ok = e == ESP_OK;
  if (!s_ok) ESP_LOGE(TAG, "nvs init failed: %s", esp_err_to_name(e));
}

uint16_t settings_get_rot(void)
{
  uint16_t v = CONFIG_SY_ROTATION_DEFAULT;
  if (s_ok) nvs_get_u16(s_h, "rot", &v);
  return v == 180 ? 180 : 0;
}

void settings_set_rot(uint16_t deg)
{
  if (!s_ok) return;
  nvs_set_u16(s_h, "rot", deg);
  nvs_commit(s_h);
}

uint8_t settings_get_bri(void)
{
  uint8_t v = 255;
  if (s_ok) nvs_get_u8(s_h, "bri", &v);
  return v < 16 ? 255 : v; /* never boot into a (nearly) dark screen because of a stored value */
}

void settings_set_bri(uint8_t level)
{
  if (!s_ok) return;
  nvs_set_u8(s_h, "bri", level);
  nvs_commit(s_h);
}

/* Brightness and idle settings (sys.set; spec 2.5). Values below 16 never reach the backlight
 * as a dim level (sy_scene clamps), and the stored brightness is floored the same way at boot. */
void settings_load(sy_settings_t *out)
{
  out->bri = settings_get_bri();
  out->dim_bri = 96;
  out->fade_ms = 200;
  out->dim_after_s = 120;
  out->sleep_after_s = 0; /* off unless the host asks: never leave a dark screen by default */
  out->gone_ms = 20000;
  out->home_gesture = SY_HOME_GESTURE_DEFAULT;
  out->up_gesture = SY_UP_GESTURE_OFF;
  if (!s_ok) return;
  uint8_t u8;
  uint16_t u16;
  uint32_t u32;
  if (nvs_get_u8(s_h, "dimBri", &u8) == ESP_OK) out->dim_bri = u8;
  if (nvs_get_u16(s_h, "fadeMs", &u16) == ESP_OK) out->fade_ms = u16;
  if (nvs_get_u32(s_h, "dimAfterS", &u32) == ESP_OK) out->dim_after_s = u32;
  if (nvs_get_u32(s_h, "sleepAfterS", &u32) == ESP_OK) out->sleep_after_s = u32;
  if (nvs_get_u32(s_h, "goneMs", &u32) == ESP_OK && u32 >= 10000) out->gone_ms = u32;
  if (nvs_get_u8(s_h, "homeG", &u8) == ESP_OK && u8 <= SY_HOME_GESTURE_EDGE_SWIPE_DOWN) {
    out->home_gesture = u8;
  }
  if (nvs_get_u8(s_h, "upG", &u8) == ESP_OK && u8 <= SY_UP_GESTURE_EDGE_SWIPE_UP) {
    out->up_gesture = u8;
  }
}

void settings_store(const sy_settings_t *s)
{
  if (!s_ok) return;
  nvs_set_u8(s_h, "bri", s->bri);
  nvs_set_u8(s_h, "dimBri", s->dim_bri);
  nvs_set_u8(s_h, "homeG", s->home_gesture);
  nvs_set_u8(s_h, "upG", s->up_gesture);
  nvs_set_u16(s_h, "fadeMs", s->fade_ms);
  nvs_set_u32(s_h, "dimAfterS", s->dim_after_s);
  nvs_set_u32(s_h, "sleepAfterS", s->sleep_after_s);
  nvs_set_u32(s_h, "goneMs", s->gone_ms);
  nvs_commit(s_h);
}
