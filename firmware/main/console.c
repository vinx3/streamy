/* Bring-up console (pre-session, spec 1.5): a line starting with '!' and ending in '\n' is a
 * command; replies start with '@'. sy_link owns UART0 and hands complete '!' lines to this task
 * (console_post_line), so a slow command such as !touch never stalls the link. Replies go out as
 * raw text through the link's TX lock. */
#include <inttypes.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "app.h"
#include "driver/uart.h"
#include "esp_heap_caps.h"
#include "esp_log.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "sdkconfig.h"
#include "sy_board.h"
#include "sy_display.h"
#include "sy_link_port.h"

#define CON_STACK 6144
#define LINE_MAX_LEN 96
#define UART UART_NUM_0

const uint32_t CONSOLE_STACK_BYTES = CON_STACK;
static TaskHandle_t s_task;
static QueueHandle_t s_lineq;

UBaseType_t console_stack_free(void) { return s_task ? uxTaskGetStackHighWaterMark(s_task) : 0; }

void console_printf(const char *fmt, ...)
{
  char buf[256];
  va_list ap;
  va_start(ap, fmt);
  const int n = vsnprintf(buf, sizeof buf, fmt, ap);
  va_end(ap);
  if (n <= 0) return;
  sy_link_port_write_text(buf, (size_t)(n < (int)sizeof buf ? n : (int)sizeof buf - 1));
}

void console_stat_line(char *out, size_t cap)
{
  sy_display_stats_t st;
  sy_display_stats(&st);
  sy_link_stats_t ls;
  sy_link_port_stats(&ls);
  snprintf(out, cap,
           "fps=%lu.%lu frame_max=%lu swap_to=%lu int_min=%u psram_min=%u rx_ovf=%lu crc_err=%lu",
           (unsigned long)(st.fps_x10 / 10), (unsigned long)(st.fps_x10 % 10),
           (unsigned long)st.frame_max_ms, (unsigned long)st.swap_timeouts,
           (unsigned)heap_caps_get_minimum_free_size(MALLOC_CAP_INTERNAL),
           (unsigned)heap_caps_get_minimum_free_size(MALLOC_CAP_SPIRAM),
           (unsigned long)sy_link_port_rx_overruns(), (unsigned long)ls.crc_errors);
}

static void cmd_stat(void)
{
  char line[200];
  console_stat_line(line, sizeof line);
  sy_display_stats_t st;
  sy_display_stats(&st); /* second call only to read the totals; fps window restarted */
  console_printf("@stat %s\n", line);
  const sy_boot_info_t *bi = sy_board_boot_info();
  console_printf("@stat2 up_s=%lu frames=%lu render_last_us=%lu mode=%c rot=%u int_free=%u "
                 "int_largest=%u psram_free=%u psram_largest=%u\n",
                 (unsigned long)(esp_timer_get_time() / 1000000), (unsigned long)st.frames,
                 (unsigned long)st.render_last_us, st.mode, st.rotation,
                 (unsigned)heap_caps_get_free_size(MALLOC_CAP_INTERNAL),
                 (unsigned)heap_caps_get_largest_free_block(MALLOC_CAP_INTERNAL),
                 (unsigned)heap_caps_get_free_size(MALLOC_CAP_SPIRAM),
                 (unsigned)heap_caps_get_largest_free_block(MALLOC_CAP_SPIRAM));
  console_printf("@stat3 bl_level=%u bl_duty=%lu/%lu touch_dn=%lu touch_up=%lu touch_err=%lu "
                 "i2c_err=%lu boot=%lu crash=%lu stack_free ui=%u/%lu con=%u/%lu link=%u/%lu\n",
                 sy_board_backlight_level(), (unsigned long)sy_board_backlight_duty(),
                 (unsigned long)SY_BL_DUTY_MAX, (unsigned long)g_touch.downs,
                 (unsigned long)g_touch.ups, (unsigned long)g_touch.errors,
                 (unsigned long)sy_board_touch_errors(), (unsigned long)bi->boot_count,
                 (unsigned long)bi->crash_count, (unsigned)ui_stack_free(),
                 (unsigned long)UI_STACK_BYTES, (unsigned)console_stack_free(),
                 (unsigned long)CONSOLE_STACK_BYTES, (unsigned)sy_link_port_stack_free(),
                 (unsigned long)SY_LINK_STACK_BYTES);
  sy_link_stats_t ls;
  sy_link_port_stats(&ls);
  console_printf("@stat4 link baud=%lu up=%d rx_frames=%lu crc=%lu noise=%lu retx=%lu rto=%lu "
                 "rx_drop=%lu sessions=%lu touch_nr=%lu\n",
                 (unsigned long)sy_link_port_baud(), sy_link_port_up(),
                 (unsigned long)ls.rx_frames, (unsigned long)ls.crc_errors,
                 (unsigned long)ls.noise_bytes, (unsigned long)ls.retransmits,
                 (unsigned long)ls.rto_count, (unsigned long)ls.rx_dropped,
                 (unsigned long)ls.sessions, (unsigned long)g_touch.not_ready);
}

static void cmd_touch(void)
{
  console_printf("@touch capture 10s, tap the screen\n");
  const uint32_t t0 = (uint32_t)(esp_timer_get_time() / 1000);
  xQueueReset(g_touch_evq);
  const uint32_t d0 = g_touch.downs, u0 = g_touch.ups;
  g_touch_capture_until = t0 + 10000;
  for (;;) {
    touch_ev_t ev;
    const uint32_t now = (uint32_t)(esp_timer_get_time() / 1000);
    if (now > t0 + 10100) break;
    if (xQueueReceive(g_touch_evq, &ev, pdMS_TO_TICKS(50)) == pdTRUE) {
      const char *k = ev.kind == TOUCH_EV_DOWN ? "down" : ev.kind == TOUCH_EV_UP ? "up" : "move";
      console_printf("@touch %s x=%d y=%d t=%lu\n", k, ev.x, ev.y, (unsigned long)(ev.t_ms - t0));
    }
  }
  g_touch_capture_until = 0;
  console_printf("@touch done downs=%lu ups=%lu\n", (unsigned long)(g_touch.downs - d0),
                 (unsigned long)(g_touch.ups - u0));
}

static void restart_now(void)
{
  uart_wait_tx_done(UART, pdMS_TO_TICKS(200));
  sy_board_restart();
}

static void handle_line(char *line)
{
  char *cmd = strtok(line, " \t");
  char *a1 = strtok(NULL, " \t");
  if (!cmd) return;
  if (!strcmp(cmd, "!stat")) {
    cmd_stat();
  } else if (!strcmp(cmd, "!reboot")) {
    console_printf("@reboot via deep-sleep hop\n");
    restart_now();
  } else if (!strcmp(cmd, "!panic")) {
#if CONFIG_SY_DEV_BUILD
    console_printf("@panic aborting now\n");
    uart_wait_tx_done(UART, pdMS_TO_TICKS(200));
    abort();
#else
    console_printf("@err panic disabled in this build\n");
#endif
  } else if (!strcmp(cmd, "!bench")) {
    ui_post((ui_op_t){.kind = UI_OP_BENCH, .arg = 0});
  } else if (!strcmp(cmd, "!pattern")) {
    const int n = a1 ? atoi(a1) : -1;
    if (n < 0 || n > 4) console_printf("@err usage: !pattern <0-4>\n");
    else ui_post((ui_op_t){.kind = UI_OP_PATTERN, .arg = n});
  } else if (!strcmp(cmd, "!anim")) {
    ui_post((ui_op_t){.kind = UI_OP_ANIM, .arg = a1 ? atoi(a1) : 1});
  } else if (!strcmp(cmd, "!bl")) {
    const int v = a1 ? atoi(a1) : -1;
    if (v < 0 || v > 255) {
      console_printf("@err usage: !bl <0-255>\n");
    } else {
      sy_board_backlight_set((uint8_t)v, 100);
      console_printf("@bl level=%d (settles to duty %lu max %lu)\n", v,
                     (unsigned long)sy_board_backlight_duty(), (unsigned long)SY_BL_DUTY_MAX);
    }
  } else if (!strcmp(cmd, "!rot")) {
    const int v = a1 ? atoi(a1) : -1;
    if (v != 0 && v != 180) {
      console_printf("@err rotation %s unsupported (0 or 180)\n", a1 ? a1 : "?");
    } else {
      settings_set_rot((uint16_t)v);
      console_printf("@rot %d saved, rebooting\n", v);
      restart_now();
    }
  } else if (!strcmp(cmd, "!touch")) {
    cmd_touch();
  } else if (!strcmp(cmd, "!crc")) {
    char *a2 = strtok(NULL, " \t"), *a3 = strtok(NULL, " \t"), *a4 = strtok(NULL, " \t");
    const int x = a1 ? atoi(a1) : 0, y = a2 ? atoi(a2) : 0;
    const int w = a3 ? atoi(a3) : 480, h = a4 ? atoi(a4) : 480;
    console_printf("@crc %d %d %d %d = 0x%08" PRIx32 "\n", x, y, w, h,
                   sy_display_fb_crc(x, y, w, h));
  } else if (!strcmp(cmd, "!flashgate")) {
#if CONFIG_SY_DEV_BUILD
    flash_gate_run();
#else
    console_printf("@err flashgate disabled in this build\n");
#endif
  } else if (!strcmp(cmd, "!ping")) {
    console_printf("@pong up_ms=%lu\n", (unsigned long)(esp_timer_get_time() / 1000));
  } else if (!strcmp(cmd, "!help")) {
    console_printf("@help !stat !reboot !panic !bench !pattern <0-4> !bl <0-255> "
                   "!rot <0|180> !touch !crc [x y w h] !anim <0|1> !flashgate !ping\n");
  } else {
    console_printf("@err unknown command %s\n", cmd);
  }
}

static void console_task(void *arg)
{
  (void)arg;
  char line[LINE_MAX_LEN];
  for (;;) {
    if (xQueueReceive(s_lineq, line, portMAX_DELAY) == pdTRUE) handle_line(line);
  }
}

void console_post_line(const char *line)
{
  if (!s_lineq || line[0] != '!') return;
  char buf[LINE_MAX_LEN];
  strncpy(buf, line, sizeof buf - 1);
  buf[sizeof buf - 1] = '\0';
  xQueueSend(s_lineq, buf, 0);
}

esp_err_t console_start(void)
{
  s_lineq = xQueueCreate(4, LINE_MAX_LEN);
  if (!s_lineq) return ESP_ERR_NO_MEM;
  if (xTaskCreatePinnedToCore(console_task, "console", CON_STACK, NULL, 3, &s_task, 1) != pdPASS) {
    return ESP_ERR_NO_MEM;
  }
  return ESP_OK;
}
