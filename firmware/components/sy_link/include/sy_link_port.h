/* ESP port of sy_link: the `link` task (core 1) owns UART0, feeds sy_link and writes its output.
 * Every access to the sy_link_t goes through one recursive mutex; the event handler and the loop
 * hook run inside the link task with that mutex held. */
#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#include "esp_err.h"
#include "freertos/FreeRTOS.h"
#include "sy_link.h"

#ifdef __cplusplus
extern "C" {
#endif

typedef void (*sy_link_port_event_cb)(const sy_link_event_t *ev, uint32_t now_ms, void *ctx);
typedef void (*sy_link_port_loop_cb)(sy_link_t *l, uint32_t now_ms, void *ctx);

typedef struct {
  sy_link_cfg_t link;
  sy_link_port_event_cb on_event; /* MESSAGE, BULK, UP, DOWN, TEXT_CMD (SET_BAUD is handled) */
  sy_link_port_loop_cb on_loop;   /* once per loop, before TX is written (credit, expiry) */
  void *ctx;
} sy_link_port_cfg_t;

esp_err_t sy_link_port_start(const sy_link_port_cfg_t *cfg);
void sy_link_port_lock(void);
void sy_link_port_unlock(void);
/* Queue a control message (locks). false = no session or the send queue is full. */
bool sy_link_port_send(const uint8_t *msg, size_t n);
/* Raw text on the UART (pre-session console replies and logs), atomic with respect to frames. */
void sy_link_port_write_text(const char *s, size_t n);
/* Lock-free snapshot for the mode machine and stats. */
bool sy_link_port_up(void);
uint32_t sy_link_port_last_rx_ms(void);
uint32_t sy_link_port_baud(void);
uint32_t sy_link_port_rx_overruns(void);
void sy_link_port_stats(sy_link_stats_t *out);
UBaseType_t sy_link_port_stack_free(void);
extern const uint32_t SY_LINK_STACK_BYTES;

/* Route ESP_LOG through the link: LOG frames in a session, raw text otherwise (spec 1.5). */
void sy_link_log_hook_install(void);

#ifdef __cplusplus
}
#endif
