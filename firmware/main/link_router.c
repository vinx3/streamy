/* Routing on the `link` task (spec 3.3): scene messages to ui_q (admitted by bytes), asset.begin
 * answered inline, asset.end to the asset task, bulk chunks into staging, '!' lines to the
 * console. Runs inside sy_link_port's event callback with the link mutex held. */
#include <string.h>

#include "app.h"
#include "esp_log.h"
#include "esp_timer.h"
#include "freertos/task.h"
#include "sy_assets_esp.h"
#include "sy_board.h"
#include "sy_link_port.h"
#include "sy_proto.h"

static const char *TAG = "sy_link";

static volatile uint32_t s_gen;
static volatile uint32_t s_hello_gen; /* generation whose sys.hello was answered (0 = none) */
static uint32_t s_boot_id;

uint32_t link_session_gen(void) { return s_gen; }
bool link_hello_done(void) { return s_hello_gen != 0 && s_hello_gen == s_gen; }
void link_set_hello_done(uint32_t gen) { s_hello_gen = gen; }
uint32_t link_boot_id(void) { return s_boot_id; }

bool link_send(const uint8_t *msg, size_t n)
{
  for (int i = 0; i < 100; i++) {
    if (!sy_link_port_up()) return false;
    if (sy_link_port_send(msg, n)) return true;
    vTaskDelay(pdMS_TO_TICKS(2));
  }
  ESP_LOGW(TAG, "send queue full, %u B dropped", (unsigned)n);
  return false;
}

static void reply_err(sy_link_t *l, uint32_t id, uint32_t code, uint32_t ref)
{
  if (!id) return;
  uint8_t m[24];
  const size_t n = sy_msg_err(m, sizeof m, id, code, ref);
  sy_link_send(l, 0, m, n);
}

static void asset_begin(sy_link_t *l, const sy_msg_t *m, uint32_t now)
{
  sy_cbor_rd_t r;
  sy_cbor_rd_init(&r, m->body, m->body_len);
  size_t mn;
  int64_t x = 0, len = -1;
  const uint8_t *id = NULL;
  size_t idn = 0;
  bool pin = false, pack = false;
  if (!sy_cbor_map(&r, &mn)) {
    reply_err(l, m->id, SY_ERR_BAD_ARG, SY_T_ASSET_BEGIN);
    return;
  }
  for (size_t e = 0; e < mn && !r.err; e++) {
    uint64_t k;
    if (!sy_cbor_uint(&r, &k)) break;
    if (k == SY_K_X) sy_cbor_int_clamped(&r, 0, 255, &x);
    else if (k == SY_K_LEN) sy_cbor_int_clamped(&r, 0, 0x7FFFFFFF, &len);
    else if (k == SY_K_A) {
      if (!sy_cbor_bstr(&r, &id, &idn)) sy_cbor_skip(&r);
    } else if (k == SY_K_PIN) {
      if (!sy_cbor_bool(&r, &pin)) sy_cbor_skip(&r);
    } else if (k == SY_K_N) {
      pack = true;
      sy_cbor_skip(&r);
    } else {
      sy_cbor_skip(&r);
    }
  }
  if (pack) {
    reply_err(l, m->id, SY_ERR_UNSUPPORTED, SY_T_ASSET_BEGIN); /* feat 8 is not offered */
    return;
  }
  if (r.err || x < 1 || len < 0 || !id || idn != 8) {
    reply_err(l, m->id, SY_ERR_BAD_ARG, SY_T_ASSET_BEGIN);
    return;
  }
  const int e = sy_assets_begin((uint8_t)x, id, (uint32_t)len, pin, now);
  if (e) {
    reply_err(l, m->id, (uint32_t)e, SY_T_ASSET_BEGIN);
    return;
  }
  if (!m->id) return;
  uint8_t out[24];
  sy_cbor_wr_t w;
  sy_cbw_init(&w, out, sizeof out);
  sy_msg_begin(&w, SY_T_OK, m->id);
  sy_cbw_map(&w, 2);
  sy_cbw_kuint(&w, SY_K_X, (uint64_t)x);
  sy_cbw_kuint(&w, SY_K_V, 0);
  sy_link_send(l, 0, out, w.len);
}

static void asset_end(sy_link_t *l, const sy_msg_t *m)
{
  sy_cbor_rd_t r;
  sy_cbor_rd_init(&r, m->body, m->body_len);
  size_t mn;
  int64_t x = 0;
  if (sy_cbor_map(&r, &mn)) {
    for (size_t e = 0; e < mn && !r.err; e++) {
      uint64_t k;
      if (!sy_cbor_uint(&r, &k)) break;
      if (k == SY_K_X) sy_cbor_int_clamped(&r, 0, 255, &x);
      else sy_cbor_skip(&r);
    }
  }
  if (x < 1) {
    reply_err(l, m->id, SY_ERR_BAD_ARG, SY_T_ASSET_END);
    return;
  }
  const int e = sy_assets_end((uint8_t)x, m->id, s_gen);
  if (e) reply_err(l, m->id, (uint32_t)e, SY_T_ASSET_END);
}

static void on_message(sy_link_t *l, const uint8_t *data, size_t n, uint32_t now)
{
  sy_msg_t m;
  const int pe = sy_msg_parse(data, n, &m);
  if (pe) {
    uint32_t t, id;
    if (sy_msg_peek(data, n, &t, &id)) reply_err(l, id, (uint32_t)pe, t);
    return;
  }
  if (m.type == SY_T_OK || m.type == SY_T_ERR) return; /* the device sends no requests */
  if (!link_hello_done() && m.type != SY_T_SYS_HELLO) {
    reply_err(l, m.id, SY_ERR_STATE, m.type); /* rule 6: sys.hello first */
    return;
  }
  if (m.type == SY_T_ASSET_BEGIN) {
    asset_begin(l, &m, now);
  } else if (m.type == SY_T_ASSET_END) {
    asset_end(l, &m);
  } else if (!ui_post_message(data, n, s_gen)) {
    reply_err(l, m.id, SY_ERR_BUSY, m.type);
  }
}

static void on_event(const sy_link_event_t *ev, uint32_t now, void *ctx)
{
  (void)ctx;
  sy_link_t *l = NULL;
  extern sy_link_t *sy_link_port_link_locked(void);
  l = sy_link_port_link_locked();
  switch (ev->kind) {
    case SY_LINK_EV_MESSAGE: on_message(l, ev->data, ev->len, now); break;
    case SY_LINK_EV_BULK: sy_assets_bulk(ev->xfer, ev->data, ev->len, now); break;
    case SY_LINK_EV_UP:
      s_gen++;
      sy_assets_abort_all(); /* a new nonce aborts every open transfer (spec 1.7) */
      ui_post((ui_op_t){.kind = UI_OP_SESSION, .gen = s_gen});
      ESP_LOGI(TAG, "session up nonce=%08lx gen=%lu", (unsigned long)ev->arg,
               (unsigned long)s_gen);
      break;
    case SY_LINK_EV_DOWN:
      ESP_LOGI(TAG, "session down reason=%lu", (unsigned long)ev->arg);
      break;
    case SY_LINK_EV_TEXT_CMD: console_post_line(ev->text); break;
    default: break;
  }
}

static void on_loop(sy_link_t *l, uint32_t now, void *ctx)
{
  (void)ctx;
  /* credit: rwnd = min(15, free ui_q slots / 2); 0 while staging is full or the inbox is deep */
  const UBaseType_t free = ui_q_free();
  uint32_t rwnd = free / 2;
  if (rwnd > 15) rwnd = 15;
  if (free < 2 || ui_q_bytes() > UI_INBOX_PAUSE || sy_assets_staging_full()) rwnd = 0;
  sy_link_set_rwnd(l, (uint8_t)rwnd);
  static uint32_t last_exp;
  if (now - last_exp >= 250) {
    last_exp = now;
    sy_assets_expire(now);
  }
}

esp_err_t link_start(uint32_t boot_id)
{
  s_boot_id = boot_id;
  const sy_boot_info_t *bi = sy_board_boot_info();
  const sy_link_port_cfg_t cfg = {
    .link = {.boot_id = boot_id,
             .fw_ver = SY_FW_VER_NUM,
             .reset_reason = (uint8_t)bi->orig_reason,
             .flags = bi->safe ? 1 : 0,
             .window = 2,
             .max_baud = 1000000},
    .on_event = on_event,
    .on_loop = on_loop,
  };
  const esp_err_t e = sy_link_port_start(&cfg);
  if (e == ESP_OK) sy_link_log_hook_install();
  return e;
}
