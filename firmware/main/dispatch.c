/* Host message dispatch on the ui task: sys.* (needs board facts) here, scene messages to sy_scene.
 * Every request gets OK or ERR (spec 1.6 forward-compatibility rules). */
#include <string.h>

#include "app.h"
#include "esp_heap_caps.h"
#include "esp_lcd_panel_rgb.h"
#include "esp_log.h"
#include "esp_timer.h"
#include "freertos/task.h"
#include "sy_assets_esp.h"
#include "sy_board.h"
#include "sy_display.h"
#include "sy_link_port.h"
#include "sy_proto.h"

static const char *TAG = "sy_disp";

static uint8_t *s_out; /* reply buffer, PSRAM */
#define OUT_CAP 4096

static esp_lcd_panel_handle_t s_panel_for_resync;

void dispatch_init(sy_scene_t *scene)
{
  (void)scene;
  s_out = heap_caps_malloc(OUT_CAP, MALLOC_CAP_SPIRAM);
}

static void send_err(uint32_t id, uint32_t code, uint32_t ref)
{
  if (!id) return;
  uint8_t m[24];
  link_send(m, sy_msg_err(m, sizeof m, id, code, ref));
}

static void send_ok_body(uint32_t id, const uint8_t *body, size_t n)
{
  if (!id) return;
  sy_cbor_wr_t w;
  sy_cbw_init(&w, s_out, OUT_CAP);
  sy_msg_begin(&w, SY_T_OK, id);
  if (n == 0) sy_cbw_map(&w, 0);
  else if (w.len + n <= OUT_CAP) {
    memcpy(s_out + w.len, body, n);
    w.len += n;
  } else {
    w.ovf = true;
  }
  if (w.ovf) {
    send_err(id, SY_ERR_TOO_BIG, 0);
    return;
  }
  link_send(s_out, w.len);
}

static void arr_ranges(sy_cbor_wr_t *w, const uint16_t (*r)[2], size_t n)
{
  sy_cbw_array(w, n);
  for (size_t i = 0; i < n; i++) {
    sy_cbw_array(w, 2);
    sy_cbw_uint(w, r[i][0]);
    sy_cbw_uint(w, r[i][1]);
  }
}

static void arr_u(sy_cbor_wr_t *w, const uint8_t *v, size_t n)
{
  sy_cbw_array(w, n);
  for (size_t i = 0; i < n; i++) sy_cbw_uint(w, v[i]);
}

static void write_caps(sy_cbor_wr_t *w)
{
  static const uint8_t wid_key[] = {5, 154, 22, 43, 29, 44, 42, 11, 17, 39, 40, 41, 23, 13};
  static const uint8_t wid_img[] = {9, 8, 155};
  static const uint8_t wid_txt[] = {7, 14, 8, 15, 32, 33, 16};
  static const uint8_t wid_rect[] = {8, 155, 29, 30, 31};
  static const uint8_t wid_arc[] = {6, 8, 24, 25, 26, 27, 28, 16};
  static const uint8_t wid_bar[] = {6, 8, 24, 29, 34, 16};
  static const uint8_t wid_spark[] = {35, 36, 37, 8, 38};
  static const uint16_t text_r[][2] = {{32, 126}, {160, 255}, {8211, 8212}, {8226, 8226}, {8230, 8230}};
  static const uint16_t num_r[][2] = {{32, 32}, {37, 37}, {43, 58}, {176, 176}};
  static const uint16_t big_r[][2] = {{48, 58}};
  sy_cbw_map(w, 9);
  sy_cbw_uint(w, SY_K_WID);
  sy_cbw_map(w, 7);
  sy_cbw_uint(w, 1);
  arr_u(w, wid_key, sizeof wid_key);
  sy_cbw_uint(w, 2);
  arr_u(w, wid_img, sizeof wid_img);
  sy_cbw_uint(w, 3);
  arr_u(w, wid_txt, sizeof wid_txt);
  sy_cbw_uint(w, 4);
  arr_u(w, wid_rect, sizeof wid_rect);
  sy_cbw_uint(w, 5);
  arr_u(w, wid_arc, sizeof wid_arc);
  sy_cbw_uint(w, 6);
  arr_u(w, wid_bar, sizeof wid_bar);
  sy_cbw_uint(w, 7);
  arr_u(w, wid_spark, sizeof wid_spark);
  sy_cbw_uint(w, SY_K_FONTS);
  sy_cbw_array(w, 5);
  const uint8_t px[5] = {16, 18, 32, 56, 112};
  for (int f = 0; f < 5; f++) {
    sy_cbw_array(w, 3);
    sy_cbw_uint(w, (uint64_t)f);
    sy_cbw_uint(w, px[f]);
    if (f < 2) arr_ranges(w, text_r, 5);
    else if (f < 4) arr_ranges(w, num_r, 4);
    else arr_ranges(w, big_r, 1);
  }
  static const uint8_t fmt[] = {1, 2, 3}, enc[] = {0, 1}, trs[] = {0, 1};
  static const uint8_t fxs[] = {1, 2, 3, 4, 5, 6, 7}, evs[] = {1, 2, 3, 4, 6};
  static const uint8_t srcs[] = {1, 2, 3, 16, 17, 18, 19, 20, 21, 22, 23}, feat[] = {2, 3};
  sy_cbw_uint(w, SY_K_FMT);
  arr_u(w, fmt, sizeof fmt);
  sy_cbw_uint(w, SY_K_ENC);
  arr_u(w, enc, sizeof enc);
  sy_cbw_uint(w, SY_K_TRS);
  arr_u(w, trs, sizeof trs);
  sy_cbw_uint(w, SY_K_FXS);
  arr_u(w, fxs, sizeof fxs);
  sy_cbw_uint(w, SY_K_EVS);
  arr_u(w, evs, sizeof evs);
  sy_cbw_uint(w, SY_K_SRCS);
  arr_u(w, srcs, sizeof srcs);
  sy_cbw_uint(w, SY_K_FEAT);
  arr_u(w, feat, sizeof feat);
}

static void sys_hello(sy_scene_t *sc, uint32_t id, const sy_msg_t *m, uint32_t now, uint32_t gen)
{
  sy_cbor_rd_t r;
  sy_cbor_rd_init(&r, m->body, m->body_len);
  size_t mn;
  int64_t epoch = 0, tz = 0, hs = SY_HOST_LIVE;
  if (sy_cbor_map(&r, &mn)) {
    for (size_t e = 0; e < mn && !r.err; e++) {
      uint64_t k;
      if (!sy_cbor_uint(&r, &k)) break;
      if (k == SY_K_EPOCH_MS) sy_cbor_int_clamped(&r, 0, INT64_MAX, &epoch);
      else if (k == SY_K_TZ_MIN) sy_cbor_int_clamped(&r, -1440, 1440, &tz);
      else if (k == SY_K_E) sy_cbor_int_clamped(&r, 0, 255, &hs);
      else sy_cbor_skip(&r);
    }
  }
  if (epoch > 0) sy_scene_set_time(sc, epoch, (int16_t)tz, now);
  const sy_boot_info_t *bi = sy_board_boot_info();
  sy_display_stats_t ds;
  sy_display_stats(&ds);
  sy_cbor_wr_t w;
  sy_cbw_init(&w, s_out, OUT_CAP);
  sy_msg_begin(&w, SY_T_OK, id);
  sy_cbw_map(&w, 15);
  sy_cbw_ktstr(&w, SY_K_FW, SY_FW_VERSION);
  sy_cbw_ktstr(&w, SY_K_HW, "gt4848s040");
  sy_cbw_uint(&w, SY_K_PROTO);
  sy_cbw_array(&w, 2);
  sy_cbw_uint(&w, 1);
  sy_cbw_uint(&w, 0);
  sy_cbw_kuint(&w, SY_K_BOOT_ID, link_boot_id());
  sy_cbw_kuint(&w, SY_K_RESET_REASON, (uint64_t)bi->orig_reason);
  sy_cbw_kuint(&w, SY_K_BOOT_COUNT, bi->boot_count);
  sy_cbw_kbool(&w, SY_K_SAFE, bi->safe);
  sy_cbw_kuint(&w, SY_K_W, 480);
  sy_cbw_kuint(&w, SY_K_HPX, 480);
  sy_cbw_kuint(&w, SY_K_ROT, ds.rotation);
  sy_cbw_uint(&w, SY_K_CAPS);
  write_caps(&w);
  sy_cbw_uint(&w, SY_K_LIM);
  sy_cbw_map(&w, 11);
  sy_cbw_kuint(&w, SY_K_MSG, SY_MAX_MESSAGE);
  sy_cbw_kuint(&w, SY_K_PAGE_BYTES, SY_MAX_PAGE_BYTES);
  sy_cbw_kuint(&w, SY_K_PAGES, SY_SC_MAX_PAGES);
  sy_cbw_kuint(&w, SY_K_BUILT, 1);
  sy_cbw_kuint(&w, SY_K_KEYS, SY_SC_MAX_KEYS);
  sy_cbw_kuint(&w, SY_K_LAYERS, SY_SC_MAX_LAYERS);
  sy_cbw_kuint(&w, SY_K_TXT, SY_SC_TXT_MAX);
  sy_cbw_kuint(&w, SY_K_TIMERS, SY_SC_MAX_TIMERS);
  sy_cbw_kuint(&w, SY_K_ASSET_STORED, SY_ASSET_MAX_STORED);
  sy_cbw_kuint(&w, SY_K_ASSET_DECODED, SY_ASSET_MAX_DECODED);
  sy_cbw_kuint(&w, SY_K_CACHE_BYTES, SY_ASSET_CACHE_BYTES);
  const sy_bench_t *b = ui_bench();
  sy_cbw_uint(&w, SY_K_BENCH);
  sy_cbw_map(&w, 3);
  sy_cbw_kuint(&w, SY_K_FULL_FRAME_MS, b->full_frame_ms);
  sy_cbw_kuint(&w, SY_K_MEMCPY_KBS, b->memcpy_kbs);
  sy_cbw_kuint(&w, SY_K_PX_BUDGET, b->px_budget);
  sy_cbw_uint(&w, SY_K_STORE);
  sy_cbw_map(&w, 3);
  sy_cbw_kuint(&w, SY_K_TOTAL, 0);
  sy_cbw_kuint(&w, SY_K_FREE, 0);
  sy_cbw_kuint(&w, SY_K_COUNT, 0);
  sy_cbw_uint(&w, SY_K_SCENE);
  sy_scene_write_info(sc, &w);
  if (w.ovf) {
    send_err(id, SY_ERR_TOO_BIG, SY_T_SYS_HELLO);
    return;
  }
  link_send(s_out, w.len);
  link_set_hello_done(gen);
  sy_scene_hello_done(sc, (uint8_t)hs);
  ESP_LOGI(TAG, "sys.hello answered (%u B DeviceInfo)", (unsigned)w.len);
}

static void sys_set(sy_scene_t *sc, uint32_t id, const sy_msg_t *m)
{
  sy_settings_t st = sc->set;
  sy_cbor_rd_t r;
  sy_cbor_rd_init(&r, m->body, m->body_len);
  size_t mn;
  int rot = -1;
  if (!sy_cbor_map(&r, &mn)) {
    send_err(id, SY_ERR_BAD_ARG, SY_T_SYS_SET);
    return;
  }
  for (size_t e = 0; e < mn && !r.err; e++) {
    uint64_t k;
    int64_t v;
    if (!sy_cbor_uint(&r, &k)) break;
    switch (k) {
      case SY_K_BRI:
        if (sy_cbor_int_clamped(&r, 0, 255, &v)) st.bri = (uint8_t)v;
        break;
      case SY_K_FADE_MS:
        if (sy_cbor_int_clamped(&r, 0, 5000, &v)) st.fade_ms = (uint16_t)v;
        break;
      case SY_K_DIM_AFTER_S:
        if (sy_cbor_int_clamped(&r, 0, 86400, &v)) st.dim_after_s = (uint32_t)v;
        break;
      case SY_K_DIM_BRI:
        if (sy_cbor_int_clamped(&r, 0, 255, &v)) st.dim_bri = (uint8_t)v;
        break;
      case SY_K_SLEEP_AFTER_S:
        if (sy_cbor_int_clamped(&r, 0, 86400, &v)) st.sleep_after_s = (uint32_t)v;
        break;
      case SY_K_GONE_MS:
        if (sy_cbor_int_clamped(&r, 10000, 3600000, &v)) st.gone_ms = (uint32_t)v;
        break;
      case SY_K_ROT:
        if (sy_cbor_int_clamped(&r, 0, 270, &v)) rot = (int)v;
        break;
      case SY_K_HOME_GESTURE:
        /* a gesture this firmware does not know keeps the current one */
        if (sy_cbor_int_clamped(&r, 0, 255, &v) && v <= SY_HOME_GESTURE_EDGE_SWIPE_DOWN) {
          st.home_gesture = (uint8_t)v;
        }
        break;
      case SY_K_SWIPE_UP:
        if (sy_cbor_int_clamped(&r, 0, 255, &v) && v <= SY_UP_GESTURE_EDGE_SWIPE_UP) {
          st.up_gesture = (uint8_t)v;
        }
        break;
      default: sy_cbor_skip(&r); break;
    }
  }
  if (rot >= 0 && rot != 0 && rot != 180) {
    send_err(id, SY_ERR_UNSUPPORTED, SY_T_SYS_SET);
    return;
  }
  sy_scene_set_settings(sc, &st);
  settings_store(&sc->set);
  if (rot >= 0 && rot != settings_get_rot()) settings_set_rot((uint16_t)rot); /* next boot */
  send_ok_body(id, NULL, 0);
}

static void sys_stats(uint32_t id)
{
  sy_display_stats_t ds;
  sy_display_stats(&ds);
  sy_link_stats_t ls;
  sy_link_port_stats(&ls);
  sy_assets_stats_t as;
  sy_assets_get_stats(&as);
  uint32_t p50 = 0, pmax = 0;
  ui_press_latency(&p50, &pmax);
  sy_cbor_wr_t w;
  sy_cbw_init(&w, s_out, OUT_CAP);
  sy_msg_begin(&w, SY_T_OK, id);
  sy_cbw_map(&w, 19);
  sy_cbw_kuint(&w, SY_K_UP_S, (uint64_t)(esp_timer_get_time() / 1000000));
  sy_cbw_kuint(&w, SY_K_HEAP_INT, heap_caps_get_free_size(MALLOC_CAP_INTERNAL));
  sy_cbw_kuint(&w, SY_K_HEAP_INT_MIN, heap_caps_get_minimum_free_size(MALLOC_CAP_INTERNAL));
  sy_cbw_kuint(&w, SY_K_PSRAM, heap_caps_get_free_size(MALLOC_CAP_SPIRAM));
  sy_cbw_kuint(&w, SY_K_PSRAM_MIN, heap_caps_get_minimum_free_size(MALLOC_CAP_SPIRAM));
  sy_cbw_kuint(&w, SY_K_FPS_X10, ds.fps_x10);
  sy_cbw_kuint(&w, SY_K_FRAME_MS_MAX, ds.frame_max_ms);
  sy_cbw_kuint(&w, SY_K_RX_FRAMES, ls.rx_frames);
  sy_cbw_kuint(&w, SY_K_RX_CRC_ERR, ls.crc_errors);
  sy_cbw_kuint(&w, SY_K_RX_OVERRUN, sy_link_port_rx_overruns());
  sy_cbw_kuint(&w, SY_K_RETX, ls.retransmits);
  sy_cbw_kuint(&w, SY_K_SWAP_TIMEOUTS, ds.swap_timeouts);
  sy_cbw_kuint(&w, SY_K_CACHE_USED, as.used);
  sy_cbw_uint(&w, SY_K_LARGEST);
  sy_cbw_array(&w, 2);
  sy_cbw_uint(&w, heap_caps_get_largest_free_block(MALLOC_CAP_SPIRAM));
  sy_cbw_uint(&w, as.largest_free);
  /* bytes never touched per task (high-water mark). Only tasks that exist: there is no store
   * task yet, and the main task ends when app_main returns. */
  sy_cbw_uint(&w, SY_K_STACK_FREE);
  sy_cbw_array(&w, 3);
  const uint32_t sf[3][2] = {{SY_TASK_UI, (uint32_t)ui_stack_free()},
                             {SY_TASK_LINK, (uint32_t)sy_link_port_stack_free()},
                             {SY_TASK_ASSET, (uint32_t)sy_assets_stack_free()}};
  for (int i = 0; i < 3; i++) {
    sy_cbw_array(&w, 2);
    sy_cbw_uint(&w, sf[i][0]);
    sy_cbw_uint(&w, sf[i][1]);
  }
  sy_cbw_uint(&w, SY_K_PRESS_LAT_MS);
  sy_cbw_array(&w, 2);
  sy_cbw_uint(&w, p50);
  sy_cbw_uint(&w, pmax);
  sy_cbw_kuint(&w, SY_K_BAUD, sy_link_port_baud());
  sy_cbw_kuint(&w, SY_K_ISR_PCT_X10, ui_bench()->isr_pct_x10);
  sy_cbw_uint(&w, SY_K_STORE);
  sy_cbw_map(&w, 3);
  sy_cbw_kuint(&w, SY_K_TOTAL, 0);
  sy_cbw_kuint(&w, SY_K_FREE, 0);
  sy_cbw_kuint(&w, SY_K_COUNT, as.count);
  if (!w.ovf) link_send(s_out, w.len);
}

static void sys_cmd(uint32_t id, const sy_msg_t *m)
{
  sy_cbor_rd_t r;
  sy_cbor_rd_init(&r, m->body, m->body_len);
  size_t mn;
  int64_t op = 0, v = 0;
  int64_t rect[4] = {0, 0, 480, 480};
  bool have_r = false;
  if (sy_cbor_map(&r, &mn)) {
    for (size_t e = 0; e < mn && !r.err; e++) {
      uint64_t k;
      if (!sy_cbor_uint(&r, &k)) break;
      if (k == SY_K_OP) sy_cbor_int_clamped(&r, 0, 255, &op);
      else if (k == SY_K_V) sy_cbor_int_clamped(&r, INT32_MIN, INT32_MAX, &v);
      else if (k == SY_K_R) {
        size_t an;
        if (sy_cbor_array(&r, &an)) {
          for (size_t j = 0; j < an; j++) {
            if (j < 4) sy_cbor_int_clamped(&r, 0, 480, &rect[j]);
            else sy_cbor_skip(&r);
          }
          have_r = an >= 4;
        } else {
          sy_cbor_skip(&r);
        }
      } else {
        sy_cbor_skip(&r);
      }
    }
  }
  uint8_t body[48];
  sy_cbor_wr_t w;
  sy_cbw_init(&w, body, sizeof body);
  switch (op) {
    case SY_CMD_REBOOT:
      send_ok_body(id, NULL, 0);
      vTaskDelay(pdMS_TO_TICKS(150));
      sy_board_restart();
      break;
    case SY_CMD_RESYNC:
      if (s_panel_for_resync) esp_lcd_rgb_panel_restart(s_panel_for_resync);
      send_ok_body(id, NULL, 0);
      break;
    case SY_CMD_TEST_PATTERN:
      ui_post((ui_op_t){.kind = UI_OP_PATTERN, .arg = (int32_t)(v < 0 || v > 4 ? 0 : v)});
      send_ok_body(id, NULL, 0);
      break;
    case SY_CMD_FB_CRC: {
      if (!have_r || rect[0] + rect[2] > 480 || rect[1] + rect[3] > 480) {
        send_err(id, SY_ERR_RANGE, SY_T_SYS_CMD);
        break;
      }
      const uint32_t crc =
        sy_display_fb_crc((int)rect[0], (int)rect[1], (int)rect[2], (int)rect[3]);
      sy_cbw_map(&w, 2);
      sy_cbw_uint(&w, SY_K_R);
      sy_cbw_array(&w, 4);
      for (int i = 0; i < 4; i++) sy_cbw_uint(&w, (uint64_t)rect[i]);
      sy_cbw_kuint(&w, SY_K_CRC, crc);
      send_ok_body(id, body, w.len);
      break;
    }
    case SY_CMD_BENCH: {
      sy_cbw_map(&w, 1);
      sy_cbw_uint(&w, SY_K_BENCH);
      sy_cbw_map(&w, 1);
      sy_cbw_kuint(&w, SY_K_PX_BUDGET, ui_bench()->px_budget);
      send_ok_body(id, body, w.len);
      break;
    }
    case SY_CMD_GC:
    case SY_CMD_LOG_LEVEL:
    case SY_CMD_IDENTIFY: send_ok_body(id, NULL, 0); break;
#if CONFIG_SY_DEV_BUILD
    case SY_CMD_CRASH:
      send_ok_body(id, NULL, 0);
      vTaskDelay(pdMS_TO_TICKS(150));
      abort();
      break;
#endif
    default: send_err(id, SY_ERR_UNSUPPORTED, SY_T_SYS_CMD); break;
  }
}

static void asset_query(uint32_t id, const sy_msg_t *m)
{
  sy_cbor_rd_t r;
  sy_cbor_rd_init(&r, m->body, m->body_len);
  size_t mn;
  uint8_t miss[64];
  size_t nmiss = 0;
  if (sy_cbor_map(&r, &mn)) {
    for (size_t e = 0; e < mn && !r.err; e++) {
      uint64_t k;
      if (!sy_cbor_uint(&r, &k)) break;
      if (k != SY_K_N) {
        sy_cbor_skip(&r);
        continue;
      }
      size_t an;
      if (!sy_cbor_array(&r, &an)) {
        sy_cbor_skip(&r);
        continue;
      }
      for (size_t j = 0; j < an; j++) {
        const uint8_t *p;
        size_t n;
        if (!sy_cbor_bstr(&r, &p, &n)) {
          sy_cbor_skip(&r);
          continue;
        }
        if (j < 64 && (n != 8 || !sy_assets_has(p))) miss[nmiss++] = (uint8_t)j;
      }
    }
  }
  uint8_t body[200];
  sy_cbor_wr_t w;
  sy_cbw_init(&w, body, sizeof body);
  sy_cbw_map(&w, 1);
  sy_cbw_uint(&w, SY_K_MISS);
  arr_u(&w, miss, nmiss);
  send_ok_body(id, body, w.len);
}

static void asset_drop(const sy_msg_t *m)
{
  sy_cbor_rd_t r;
  sy_cbor_rd_init(&r, m->body, m->body_len);
  size_t mn;
  if (!sy_cbor_map(&r, &mn)) return;
  for (size_t e = 0; e < mn && !r.err; e++) {
    uint64_t k;
    if (!sy_cbor_uint(&r, &k)) break;
    if (k != SY_K_N) {
      sy_cbor_skip(&r);
      continue;
    }
    size_t an;
    if (!sy_cbor_array(&r, &an)) continue;
    for (size_t j = 0; j < an; j++) {
      const uint8_t *p;
      size_t n;
      if (sy_cbor_bstr(&r, &p, &n) && n == 8) sy_assets_drop(p);
    }
  }
}

void dispatch_message(sy_scene_t *sc, const uint8_t *msg, size_t n, uint32_t now)
{
  sy_msg_t m;
  if (sy_msg_parse(msg, n, &m) != 0) return; /* validated on the link task */
  const uint32_t gen = link_session_gen();
  switch (m.type) {
    case SY_T_SYS_HELLO: sys_hello(sc, m.id, &m, now, gen); return;
    case SY_T_SYS_SET: sys_set(sc, m.id, &m); return;
    case SY_T_SYS_STATS: sys_stats(m.id); return;
    case SY_T_SYS_CMD: sys_cmd(m.id, &m); return;
    case SY_T_ASSET_QUERY: asset_query(m.id, &m); return;
    case SY_T_ASSET_DROP: asset_drop(&m); return;
    case SY_T_ASK: send_err(m.id, SY_ERR_UNSUPPORTED, m.type); return;
    default: break;
  }
  sy_cbor_wr_t w;
  sy_cbw_init(&w, s_out + 16, OUT_CAP - 16);
  const int r = sy_scene_apply(sc, m.type, m.id, m.body, m.body_len, now, &w);
  if (r == SY_SCENE_DEFER) return;
  if (r == SY_ERR_UNKNOWN_TYPE) {
    send_err(m.id, SY_ERR_UNKNOWN_TYPE, m.type);
    return;
  }
  if (r) {
    send_err(m.id, (uint32_t)r, m.type);
    return;
  }
  if (!m.id) return;
  if (w.ovf) {
    send_err(m.id, SY_ERR_TOO_BIG, m.type);
    return;
  }
  /* body sits at s_out + 16: write the 3-element header right before it */
  uint8_t hdr[8];
  sy_cbor_wr_t h;
  sy_cbw_init(&h, hdr, sizeof hdr);
  sy_msg_begin(&h, SY_T_OK, m.id);
  if (w.len == 0) {
    sy_cbw_map(&h, 0);
    link_send(hdr, h.len);
    return;
  }
  memcpy(s_out + 16 - h.len, hdr, h.len);
  link_send(s_out + 16 - h.len, h.len + w.len);
}

void dispatch_set_panel(esp_lcd_panel_handle_t panel) { s_panel_for_resync = panel; }
