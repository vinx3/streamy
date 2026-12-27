/* ESP_LOG on the shared UART (spec 1.5): plain text without a session, LOG frames inside one. */
#include <stdarg.h>
#include <stdio.h>
#include <string.h>

#include "esp_log.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "sy_link_port.h"

sy_link_t *sy_link_port_link_locked(void);
bool sy_link_port_ready(void);

static uint8_t level_of(char c)
{
  switch (c) {
    case 'E': return ESP_LOG_ERROR;
    case 'W': return ESP_LOG_WARN;
    case 'I': return ESP_LOG_INFO;
    case 'D': return ESP_LOG_DEBUG;
    case 'V': return ESP_LOG_VERBOSE;
    default: return ESP_LOG_INFO;
  }
}

static int log_vprintf(const char *fmt, va_list ap)
{
  char buf[240];
  int n = vsnprintf(buf, sizeof buf, fmt, ap);
  if (n <= 0) return n;
  if (n >= (int)sizeof buf) n = (int)sizeof buf - 1;
  if (!sy_link_port_ready() || xTaskGetSchedulerState() != taskSCHEDULER_RUNNING) {
    fwrite(buf, 1, (size_t)n, stdout);
    return n;
  }
  sy_link_port_lock();
  sy_link_t *l = sy_link_port_link_locked();
  if (!sy_link_is_up(l)) {
    sy_link_port_write_text(buf, (size_t)n);
    sy_link_port_unlock();
    return n;
  }
  /* "I (1234) tag: text\n" -> level, tag, text */
  size_t len = (size_t)n;
  while (len > 0 && (buf[len - 1] == '\n' || buf[len - 1] == '\r')) len--;
  buf[len] = '\0';
  const char *tag = "";
  size_t tag_len = 0;
  const char *text = buf;
  const char *close = strstr(buf, ") ");
  if (close) {
    const char *colon = strstr(close + 2, ": ");
    if (colon) {
      tag = close + 2;
      tag_len = (size_t)(colon - tag);
      text = colon + 2;
    }
  }
  char tagbuf[33];
  if (tag_len > 32) tag_len = 32;
  memcpy(tagbuf, tag, tag_len);
  tagbuf[tag_len] = '\0';
  sy_link_log(l, level_of(buf[0]), tagbuf, text, strlen(text));
  sy_link_port_unlock();
  return n;
}

void sy_link_log_hook_install(void) { esp_log_set_vprintf(log_vprintf); }
