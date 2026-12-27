/* Shared declarations of the main component: boot, ui task, link routing, dispatch, console. */
#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#include "esp_lcd_panel_ops.h"
#include "freertos/FreeRTOS.h"
#include "freertos/queue.h"
#include "sy_display.h"
#include "sy_scene.h"

#define SY_FW_VERSION "0.1.3"
#define SY_FW_VER_NUM 0x0001 /* major << 8 | minor */

/* ---- settings (NVS namespace "streamy") ---- */
void settings_init(void);
uint16_t settings_get_rot(void);
void settings_set_rot(uint16_t deg);
uint8_t settings_get_bri(void);
void settings_set_bri(uint8_t level);
void settings_load(sy_settings_t *out);
void settings_store(const sy_settings_t *s);

/* ---- ui inbox (spec 3.3 ui_q): host messages and local ops for the ui task ---- */
typedef enum {
  UI_OP_PATTERN,
  UI_OP_BENCH,
  UI_OP_ANIM,
  UI_OP_MSG,         /* body = complete message, owned by the ui task once queued */
  UI_OP_SESSION,     /* arg = session generation */
  UI_OP_ASSET_READY, /* id[] */
} ui_op_kind_t;

typedef struct {
  ui_op_kind_t kind;
  int32_t arg;
  uint32_t gen;
  uint32_t len;
  uint8_t *body;
  uint8_t id[8];
} ui_op_t;

#define UI_Q_DEPTH 32
#define UI_INBOX_BYTES 65536u
#define UI_INBOX_PAUSE 32768u

bool ui_post(ui_op_t op);
/* Host message admission by bytes (spec 3.3): false = refuse with ERR 5. Copies the message. */
bool ui_post_message(const uint8_t *msg, size_t n, uint32_t gen);
UBaseType_t ui_q_free(void);
uint32_t ui_q_bytes(void);

typedef enum { TOUCH_EV_DOWN, TOUCH_EV_MOVE, TOUCH_EV_UP } touch_ev_kind_t;
typedef struct {
  touch_ev_kind_t kind;
  int16_t x, y; /* logical (rotated) coordinates */
  uint32_t t_ms;
} touch_ev_t;

typedef struct {
  volatile uint32_t downs;
  volatile uint32_t ups;
  volatile uint32_t samples;
  volatile uint32_t errors;
  volatile uint32_t not_ready;
} touch_counters_t;

esp_err_t ui_start(esp_lcd_panel_handle_t panel, void *fb0, void *fb1, uint16_t rotation,
                   bool safe);
bool ui_wait_first_frame(uint32_t timeout_ms);
UBaseType_t ui_stack_free(void);
extern const uint32_t UI_STACK_BYTES;
extern touch_counters_t g_touch;
extern QueueHandle_t g_touch_evq;
extern volatile uint32_t g_touch_capture_until;
const sy_bench_t *ui_bench(void);
void ui_press_latency(uint32_t *p50, uint32_t *max);

/* ---- link routing (link task) ---- */
esp_err_t link_start(uint32_t boot_id);
uint32_t link_session_gen(void);
bool link_hello_done(void);
void link_set_hello_done(uint32_t gen);
bool link_send(const uint8_t *msg, size_t n); /* retries briefly when the send queue is full */
uint32_t link_boot_id(void);

/* ---- dispatch (ui task) ---- */
void dispatch_init(sy_scene_t *scene);
void dispatch_set_panel(esp_lcd_panel_handle_t panel);
void dispatch_message(sy_scene_t *scene, const uint8_t *msg, size_t n, uint32_t now_ms);

/* ---- demo / native screens ---- */
void demo_safe_screen(uint32_t crash_count);

/* ---- console ('!' lines before a session) ---- */
esp_err_t console_start(void);
void console_post_line(const char *line);
UBaseType_t console_stack_free(void);
extern const uint32_t CONSOLE_STACK_BYTES;
void console_printf(const char *fmt, ...) __attribute__((format(printf, 1, 2)));
void console_stat_line(char *out, size_t cap);

/* ---- flash-write gate (M3) ---- */
void flash_gate_run(void);
