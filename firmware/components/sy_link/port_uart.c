/* The `link` task (spec 3.3): pinned to core 1 and installing the UART driver itself, so the UART
 * ISR runs on core 1, away from the RGB bounce-buffer ISR on core 0 (bringup.md 8.4). */
#include <string.h>

#include "driver/uart.h"
#include "driver/uart_vfs.h"
#include "esp_heap_caps.h"
#include "esp_log.h"
#include "esp_task_wdt.h"
#include "esp_timer.h"
#include "freertos/semphr.h"
#include "freertos/task.h"
#include "sy_link_port.h"

#define UART UART_NUM_0
#define LINK_STACK 6144
#define IOBUF 2048

const uint32_t SY_LINK_STACK_BYTES = LINK_STACK;

static sy_link_t *s_link;
static sy_link_port_cfg_t s_cfg;
static SemaphoreHandle_t s_mtx;
static QueueHandle_t s_evq;
static TaskHandle_t s_task;
static volatile bool s_ready;
static volatile uint32_t s_rx_ovf;
static volatile bool s_up;
static volatile uint32_t s_last_rx;
static volatile uint32_t s_baud = SY_LINK_BOOT_BAUD;
static uint8_t s_io[IOBUF];

static inline uint32_t now_ms(void) { return (uint32_t)(esp_timer_get_time() / 1000); }

void sy_link_port_lock(void) { xSemaphoreTakeRecursive(s_mtx, portMAX_DELAY); }
void sy_link_port_unlock(void) { xSemaphoreGiveRecursive(s_mtx); }

bool sy_link_port_up(void) { return s_up; }
uint32_t sy_link_port_last_rx_ms(void) { return s_last_rx; }
uint32_t sy_link_port_baud(void) { return s_baud; }
uint32_t sy_link_port_rx_overruns(void) { return s_rx_ovf; }
UBaseType_t sy_link_port_stack_free(void) { return s_task ? uxTaskGetStackHighWaterMark(s_task) : 0; }

void sy_link_port_stats(sy_link_stats_t *out)
{
  if (!s_link) {
    memset(out, 0, sizeof *out);
    return;
  }
  sy_link_port_lock();
  *out = s_link->stats;
  sy_link_port_unlock();
}

bool sy_link_port_send(const uint8_t *msg, size_t n)
{
  if (!s_link) return false;
  sy_link_port_lock();
  const bool ok = sy_link_send(s_link, 0, msg, n);
  sy_link_port_unlock();
  return ok;
}

void sy_link_port_write_text(const char *s, size_t n)
{
  if (!s_ready) {
    fwrite(s, 1, n, stdout);
    return;
  }
  sy_link_port_lock();
  uart_write_bytes(UART, s, n);
  sy_link_port_unlock();
}

static void write_tx(void)
{
  size_t n;
  while ((n = sy_link_tx_take(s_link, s_io, sizeof s_io)) > 0) uart_write_bytes(UART, s_io, n);
}

static void set_baud(uint32_t baud)
{
  write_tx(); /* BAUD_ACK and anything before it leave at the old rate */
  uart_wait_tx_done(UART, pdMS_TO_TICKS(100));
  uart_set_baudrate(UART, baud);
  uart_flush_input(UART);
  xQueueReset(s_evq);
  sy_link_baud_applied(s_link, baud, now_ms());
  s_baud = baud;
}

static void drain_events(void)
{
  sy_link_event_t ev;
  while (sy_link_poll(s_link, &ev)) {
    if (ev.kind == SY_LINK_EV_SET_BAUD) {
      set_baud(ev.arg);
      continue;
    }
    if (ev.kind == SY_LINK_EV_UP) s_up = true;
    if (ev.kind == SY_LINK_EV_DOWN) s_up = false;
    if (s_cfg.on_event) s_cfg.on_event(&ev, now_ms(), s_cfg.ctx);
  }
}

static void link_task(void *arg)
{
  (void)arg;
  uart_driver_install(UART, 16384, 8192, 32, &s_evq, ESP_INTR_FLAG_IRAM);
  uart_set_rx_full_threshold(UART, 48);
  uart_set_rx_timeout(UART, 2);
  uart_vfs_dev_use_driver(UART); /* stray printf goes through the driver's TX ring */
  s_ready = true;
  esp_task_wdt_add(NULL);
  for (;;) {
    esp_task_wdt_reset();
    uart_event_t ue;
    if (xQueueReceive(s_evq, &ue, pdMS_TO_TICKS(2)) == pdTRUE) {
      if (ue.type == UART_FIFO_OVF || ue.type == UART_BUFFER_FULL) {
        s_rx_ovf++;
        uart_flush_input(UART);
        xQueueReset(s_evq);
      }
    }
    sy_link_port_lock();
    const uint32_t t = now_ms();
    int r;
    while ((r = uart_read_bytes(UART, s_io, sizeof s_io, 0)) > 0) {
      sy_link_rx(s_link, s_io, (size_t)r, t);
      drain_events();
    }
    drain_events();
    sy_link_tick(s_link, now_ms());
    drain_events();
    if (s_cfg.on_loop) s_cfg.on_loop(s_link, now_ms(), s_cfg.ctx);
    s_last_rx = sy_link_last_rx(s_link);
    write_tx();
    sy_link_port_unlock();
  }
}

esp_err_t sy_link_port_start(const sy_link_port_cfg_t *cfg)
{
  s_cfg = *cfg;
  s_mtx = xSemaphoreCreateRecursiveMutex();
  s_link = heap_caps_malloc(sizeof *s_link, MALLOC_CAP_SPIRAM);
  uint8_t *reasm = heap_caps_malloc(SY_LINK_MAX_MESSAGE, MALLOC_CAP_SPIRAM);
  if (!s_mtx || !s_link || !reasm) return ESP_ERR_NO_MEM;
  sy_link_init(s_link, &cfg->link, reasm, SY_LINK_MAX_MESSAGE);
  if (xTaskCreatePinnedToCore(link_task, "link", LINK_STACK, NULL, 8, &s_task, 1) != pdPASS) {
    return ESP_ERR_NO_MEM;
  }
  for (int i = 0; i < 100 && !s_ready; i++) vTaskDelay(pdMS_TO_TICKS(5));
  return s_ready ? ESP_OK : ESP_FAIL;
}

/* Used by the log hook. */
sy_link_t *sy_link_port_link_locked(void) { return s_link; }
bool sy_link_port_ready(void) { return s_ready; }
