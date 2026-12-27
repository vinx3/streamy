/* L2, device role (spec 1.2-1.4): ANNOUNCE / UP states, go-back-N ARQ with cumulative ACK, NAK,
 * credit, HELLO handling, baud probation. Same behaviour as the device role of
 * packages/protocol/src/link.ts, with one deliberate difference: DATA is not pumped while a baud
 * probation is open (the spec pauses DATA during negotiation on both sides). */
#include <string.h>

#include "sy_link.h"

#define ANNOUNCE_PERIOD_MS 1000u
#define DEVICE_SILENCE_MS 5000u
#define PROB_FIRST_FRAME_MS 400u
#define PROB_COMMIT_MS 3000u
#define NAK_GAP_MS 20u
#define MAX_RTO 8u

#define FL_FIRST 0x01
#define FL_LAST 0x02
#define FL_BULK 0x04

static const uint32_t LADDER[5] = {2000000, 1000000, 500000, 230400, 115200};
static const uint8_t LADDER_BIT[5] = {4, 3, 2, 1, 0};

static inline uint32_t rd32(const uint8_t *p)
{
  return (uint32_t)p[0] | ((uint32_t)p[1] << 8) | ((uint32_t)p[2] << 16) | ((uint32_t)p[3] << 24);
}
static inline void wr32(uint8_t *p, uint32_t v)
{
  p[0] = (uint8_t)v;
  p[1] = (uint8_t)(v >> 8);
  p[2] = (uint8_t)(v >> 16);
  p[3] = (uint8_t)(v >> 24);
}

uint32_t sy_link_baud_mask(uint32_t max_baud)
{
  uint32_t m = 1;
  for (int i = 0; i < 5; i++)
    if (LADDER[i] <= max_baud) m |= 1u << LADDER_BIT[i];
  return m;
}

static bool baud_supported(const sy_link_t *l, uint32_t b)
{
  const uint32_t mask = sy_link_baud_mask(l->cfg.max_baud);
  for (int i = 0; i < 5; i++)
    if (LADDER[i] == b) return (mask & (1u << LADDER_BIT[i])) != 0;
  return false;
}

static void push_ev(sy_link_t *l, const sy_link_event_t *ev)
{
  if (l->ev_n >= 8) return; /* cannot happen: processing stops at the first event */
  l->evq[(l->ev_head + l->ev_n) % 8] = *ev;
  l->ev_n++;
}

static void push_simple(sy_link_t *l, sy_link_ev_kind_t kind, uint32_t arg)
{
  const sy_link_event_t ev = {.kind = kind, .arg = arg};
  push_ev(l, &ev);
}

static void tx_frame(sy_link_t *l, uint8_t type, uint8_t fl, uint8_t seq, const uint8_t *p,
                     uint16_t len)
{
  const bool unsessioned = type == SY_FRAME_ANNOUNCE || type == SY_FRAME_HELLO;
  sy_frame_t f = {
    .type = type,
    .fl = (uint8_t)(fl | (unsessioned ? 0 : (l->local_rwnd & 0x0F) << 4)),
    .seq = seq,
    .ack = unsessioned ? 0 : l->rx_expected,
    .len = len,
    .payload = p,
  };
  const size_t n = sy_frame_encode(&f, l->tx + l->tx_len, SY_LINK_TX_CAP - l->tx_len);
  if (n == 0) return; /* TX buffer full: the ARQ recovers DATA, the rest is best effort */
  l->tx_len += n;
  l->stats.tx_frames++;
}

static void tx_u32(sy_link_t *l, uint8_t type, uint32_t v)
{
  uint8_t b[4];
  wr32(b, v);
  tx_frame(l, type, 0, 0, b, 4);
}

static void request_baud(sy_link_t *l, uint32_t baud)
{
  l->pending_baud = baud;
  push_simple(l, SY_LINK_EV_SET_BAUD, baud);
}

static void reset_session(sy_link_t *l)
{
  l->rx_expected = 0;
  l->tx_next = 0;
  l->peer_rwnd = 1;
  l->n_inflight = 0;
  l->sendq_len = 0;
  l->sendq_off = 0;
  l->reasm_open = false;
  l->reasm_len = 0;
  l->rto_run = 0;
  l->ack_due = false;
  l->data_sent = false;
  l->nak_sent_ever = false;
}

static void enter_announce(sy_link_t *l)
{
  l->phase = SY_LINK_ANNOUNCE;
  l->prob = false;
  l->sess_nonce = 0;
  l->next_announce_at = l->now;
}

static void drop_session(sy_link_t *l, sy_link_down_t reason)
{
  push_simple(l, SY_LINK_EV_DOWN, reason);
  reset_session(l);
  enter_announce(l);
  const uint32_t cur = l->pending_baud ? l->pending_baud : l->baud;
  if (cur != SY_LINK_BOOT_BAUD) request_baud(l, SY_LINK_BOOT_BAUD);
}

void sy_link_init(sy_link_t *l, const sy_link_cfg_t *cfg, uint8_t *reasm, size_t reasm_cap)
{
  memset(l, 0, sizeof *l);
  l->cfg = *cfg;
  if (l->cfg.window == 0) l->cfg.window = 1;
  if (l->cfg.window > SY_LINK_MAX_WINDOW) l->cfg.window = SY_LINK_MAX_WINDOW;
  l->reasm = reasm;
  l->reasm_cap = reasm_cap;
  l->baud = SY_LINK_BOOT_BAUD;
  l->local_rwnd = 8;
  l->peer_max_payload = SY_LINK_MAX_PAYLOAD;
  reset_session(l);
  enter_announce(l);
}

/* ---------------------------------------------------------------- transmit */

static uint32_t mtu(const sy_link_t *l)
{
  uint32_t m = sy_link_mtu_for_baud(l->baud);
  if (l->peer_max_payload < m) m = l->peer_max_payload;
  return m < 16 ? 16 : m;
}

static uint32_t rto_ms(const sy_link_t *l)
{
  const uint32_t wire = (uint32_t)sy_frame_wire_bytes(sy_link_mtu_for_baud(l->baud));
  const uint32_t tf_x1000 = (uint32_t)((uint64_t)wire * 10u * 1000u * 1000u / l->baud); /* us */
  const uint32_t r = (uint32_t)(((uint64_t)(l->cfg.window + 2) * tf_x1000) / 1000u);
  return r < 60 ? 60 : r;
}

static void send_inflight(sy_link_t *l, const sy_link_inflight_t *f)
{
  tx_frame(l, SY_FRAME_DATA, f->fl, f->seq, f->payload, f->len);
  l->data_sent = true;
}

static void pump(sy_link_t *l)
{
  if (l->phase != SY_LINK_UP || l->prob || l->pending_baud) return;
  uint32_t window = l->cfg.window;
  if (l->peer_rwnd < window) window = l->peer_rwnd;
  while (l->n_inflight < window && l->sendq_len >= 2) {
    const size_t mlen = (size_t)l->sendq[0] | ((size_t)l->sendq[1] << 8);
    const size_t rem = mlen - l->sendq_off;
    const size_t m = mtu(l);
    const size_t frag = rem < m ? rem : m;
    sy_link_inflight_t *f = &l->inflight[l->n_inflight++];
    f->seq = l->tx_next;
    l->tx_next = (uint8_t)(l->tx_next + 1);
    f->fl = (uint8_t)((l->sendq_off == 0 ? FL_FIRST : 0) | (frag == rem ? FL_LAST : 0));
    f->len = (uint16_t)frag;
    f->sent_at = l->now;
    memcpy(f->payload, l->sendq + 2 + l->sendq_off, frag);
    send_inflight(l, f);
    l->sendq_off += frag;
    if (frag == rem) {
      const size_t used = 2 + mlen;
      memmove(l->sendq, l->sendq + used, l->sendq_len - used);
      l->sendq_len -= used;
      l->sendq_off = 0;
    }
  }
}

static void retransmit_all(sy_link_t *l)
{
  for (uint8_t i = 0; i < l->n_inflight; i++) {
    l->inflight[i].sent_at = l->now;
    send_inflight(l, &l->inflight[i]);
    l->stats.retransmits++;
  }
}

static void process_ack(sy_link_t *l, uint8_t ack)
{
  const uint8_t base = (uint8_t)(l->tx_next - l->n_inflight);
  const uint8_t count = (uint8_t)(ack - base);
  if (count == 0 || count > l->n_inflight) return;
  memmove(&l->inflight[0], &l->inflight[count],
          (size_t)(l->n_inflight - count) * sizeof l->inflight[0]);
  l->n_inflight = (uint8_t)(l->n_inflight - count);
  l->rto_run = 0;
}

bool sy_link_send(sy_link_t *l, uint8_t channel, const uint8_t *msg, size_t n)
{
  (void)channel; /* the device only sends control messages */
  if (l->phase != SY_LINK_UP || n == 0 || n > SY_LINK_MAX_MESSAGE) return false;
  if (l->sendq_len + 2 + n > SY_LINK_SENDQ_CAP) return false;
  l->sendq[l->sendq_len] = (uint8_t)(n & 0xFF);
  l->sendq[l->sendq_len + 1] = (uint8_t)(n >> 8);
  memcpy(l->sendq + l->sendq_len + 2, msg, n);
  l->sendq_len += 2 + n;
  return true;
}

size_t sy_link_send_free(const sy_link_t *l)
{
  const size_t f = SY_LINK_SENDQ_CAP - l->sendq_len;
  return f > 2 ? f - 2 : 0;
}

bool sy_link_log(sy_link_t *l, uint8_t level, const char *tag, const char *text, size_t text_len)
{
  if (l->phase != SY_LINK_UP) return false;
  if (l->tx_len > SY_LINK_TX_CAP / 2) {
    l->stats.log_dropped++;
    return false;
  }
  uint8_t p[2 + 32 + 200];
  size_t tl = strlen(tag);
  if (tl > 32) tl = 32;
  if (text_len > 200) text_len = 200;
  p[0] = level;
  p[1] = (uint8_t)tl;
  memcpy(p + 2, tag, tl);
  memcpy(p + 2 + tl, text, text_len);
  tx_frame(l, SY_FRAME_LOG, 0, 0, p, (uint16_t)(2 + tl + text_len));
  return true;
}

void sy_link_set_rwnd(sy_link_t *l, uint8_t rwnd)
{
  if (rwnd > 15) rwnd = 15;
  if (l->local_rwnd == 0 && rwnd > 0 && l->phase == SY_LINK_UP) {
    l->ack_due = true;
    l->data_sent = false;
  }
  l->local_rwnd = rwnd;
}

static void finalize(sy_link_t *l)
{
  pump(l);
  if (l->ack_due && !l->data_sent && l->phase == SY_LINK_UP) tx_frame(l, SY_FRAME_ACK, 0, 0, NULL, 0);
  l->ack_due = false;
  l->data_sent = false;
}

size_t sy_link_tx_take(sy_link_t *l, uint8_t *out, size_t cap)
{
  finalize(l);
  const size_t n = l->tx_len < cap ? l->tx_len : cap;
  memcpy(out, l->tx, n);
  memmove(l->tx, l->tx + n, l->tx_len - n);
  l->tx_len -= n;
  return n;
}

size_t sy_link_tx_pending(const sy_link_t *l) { return l->tx_len; }

/* ---------------------------------------------------------------- receive */

static void rx_data(sy_link_t *l, const sy_frame_t *f)
{
  if (f->fl & FL_BULK) {
    if (f->len == 0) {
      l->stats.rx_dropped++;
      return;
    }
    const sy_link_event_t ev = {
      .kind = SY_LINK_EV_BULK, .xfer = f->payload[0], .data = f->payload + 1, .len = f->len - 1u};
    push_ev(l, &ev);
    return;
  }
  if (f->fl & FL_FIRST) {
    if (l->reasm_open) l->stats.rx_dropped++;
    l->reasm_open = true;
    l->reasm_len = 0;
  } else if (!l->reasm_open) {
    l->stats.rx_dropped++;
    return;
  }
  if (l->reasm_len + f->len > l->reasm_cap) {
    l->reasm_open = false;
    l->stats.rx_dropped++;
    return;
  }
  memcpy(l->reasm + l->reasm_len, f->payload, f->len);
  l->reasm_len += f->len;
  if (f->fl & FL_LAST) {
    l->reasm_open = false;
    const sy_link_event_t ev = {.kind = SY_LINK_EV_MESSAGE, .data = l->reasm, .len = l->reasm_len};
    push_ev(l, &ev);
  }
}

static void on_sequenced(sy_link_t *l, const sy_frame_t *f)
{
  process_ack(l, f->ack);
  l->peer_rwnd = f->fl >> 4;
  if (f->type == SY_FRAME_NAK) {
    retransmit_all(l);
    return;
  }
  if (f->type != SY_FRAME_DATA) return;
  if (f->seq == l->rx_expected) {
    l->rx_expected = (uint8_t)(l->rx_expected + 1);
    l->ack_due = true;
    l->data_sent = false;
    rx_data(l, f);
  } else if ((uint8_t)(l->rx_expected - f->seq) <= 128) {
    l->stats.rx_dropped++;
    l->ack_due = true; /* duplicate: re-send the ACK */
    l->data_sent = false;
  } else {
    l->stats.rx_dropped++;
    if (!l->nak_sent_ever || l->now - l->last_nak_at >= NAK_GAP_MS) {
      l->nak_sent_ever = true;
      l->last_nak_at = l->now;
      tx_frame(l, SY_FRAME_NAK, 0, 0, NULL, 0);
    }
  }
}

static void start_probation(sy_link_t *l, uint32_t target)
{
  l->prob = true;
  l->prob_applied = false;
  l->prob_saw_valid = false;
  l->prob_prev = l->baud;
  l->prob_target = target;
  l->prob_since = l->now;
  request_baud(l, target);
}

static void revert_probation(sy_link_t *l)
{
  if (!l->prob) return;
  l->prob = false;
  request_baud(l, l->prob_prev);
}

static void on_frame(sy_link_t *l, const sy_frame_t *f)
{
  l->stats.rx_frames++;
  l->last_rx_at = l->now;
  if (l->prob && l->prob_applied) l->prob_saw_valid = true;
  if (f->type == SY_FRAME_PING) tx_frame(l, SY_FRAME_PONG, 0, 0, f->payload, f->len);
  switch (f->type) {
    case SY_FRAME_HELLO: {
      if (f->len < 9) return;
      const uint8_t pmin = f->payload[0], pmax = f->payload[1];
      if (pmin > 1 || pmax < 1) return;
      const uint32_t nonce = rd32(f->payload + 2);
      const uint16_t maxp = (uint16_t)(f->payload[6] | (f->payload[7] << 8));
      const bool fresh = l->phase != SY_LINK_UP || l->sess_nonce != nonce;
      if (fresh) {
        if (l->phase == SY_LINK_UP) push_simple(l, SY_LINK_EV_DOWN, SY_LINK_DOWN_RESET);
        reset_session(l);
        l->prob = false;
        l->phase = SY_LINK_UP;
        l->sess_nonce = nonce;
        l->peer_max_payload = maxp ? maxp : SY_LINK_MAX_PAYLOAD;
        if (l->peer_max_payload > SY_LINK_MAX_PAYLOAD) l->peer_max_payload = SY_LINK_MAX_PAYLOAD;
        l->stats.sessions++;
        push_simple(l, SY_LINK_EV_UP, nonce);
      }
      uint8_t p[16];
      p[0] = 1;
      wr32(p + 1, l->cfg.boot_id);
      wr32(p + 5, nonce);
      p[9] = (uint8_t)(SY_LINK_MAX_PAYLOAD & 0xFF);
      p[10] = (uint8_t)(SY_LINK_MAX_PAYLOAD >> 8);
      p[11] = l->cfg.window;
      wr32(p + 12, sy_link_baud_mask(l->cfg.max_baud));
      tx_frame(l, SY_FRAME_HELLO_ACK, 0, 0, p, 16);
      return;
    }
    case SY_FRAME_BAUD_REQ: {
      if (l->phase != SY_LINK_UP || f->len < 4) return;
      const uint32_t b = rd32(f->payload);
      if (l->prob && l->prob_applied && b != l->prob_target) revert_probation(l);
      const uint32_t cur = l->pending_baud ? l->pending_baud : l->baud;
      if (!baud_supported(l, b)) {
        tx_u32(l, SY_FRAME_BAUD_ACK, 0);
      } else if (b == cur) {
        if (!l->prob) tx_u32(l, SY_FRAME_BAUD_ACK, b);
      } else {
        tx_u32(l, SY_FRAME_BAUD_ACK, b);
        start_probation(l, b);
      }
      return;
    }
    case SY_FRAME_BAUD_COMMIT: {
      if (l->phase != SY_LINK_UP || f->len < 4) return;
      const uint32_t b = rd32(f->payload);
      if ((l->prob && l->prob_target == b) || (!l->prob && l->baud == b)) {
        tx_u32(l, SY_FRAME_BAUD_COMMIT, b);
        l->prob = false;
      }
      return;
    }
    case SY_FRAME_DATA:
    case SY_FRAME_ACK:
    case SY_FRAME_NAK:
    case SY_FRAME_PING:
    case SY_FRAME_PONG:
      if (l->phase == SY_LINK_UP) on_sequenced(l, f);
      return;
    case SY_FRAME_RESET:
      if (l->phase == SY_LINK_UP) {
        l->prob = false;
        drop_session(l, SY_LINK_DOWN_RESET);
      }
      return;
    default:
      return;
  }
}

static bool all_printable(const uint8_t *s, size_t n)
{
  for (size_t i = 0; i < n; i++) {
    const uint8_t b = s[i];
    if (!((b >= 0x20 && b <= 0x7E) || b == '\r' || b == '\n' || b == '\t')) return false;
  }
  return true;
}

static void emit_text_cmd(sy_link_t *l, const uint8_t *s, size_t n)
{
  while (n > 0 && (s[n - 1] == '\n' || s[n - 1] == '\r')) n--;
  if (n >= SY_LINK_TEXT_MAX) n = SY_LINK_TEXT_MAX - 1;
  memcpy(l->text, s, n);
  l->text[n] = '\0';
  const sy_link_event_t ev = {.kind = SY_LINK_EV_TEXT_CMD, .text = l->text};
  push_ev(l, &ev);
}

static void end_segment(sy_link_t *l)
{
  const size_t n = l->seg_len;
  l->seg_len = 0;
  if (l->seg_overflow) {
    l->seg_overflow = false;
    l->stats.noise_bytes += (uint32_t)n;
    return;
  }
  if (n == 0) return;
  sy_frame_t f;
  bool crc_fail = false;
  switch (sy_frame_classify(l->seg, n, l->scratch, &f, &crc_fail)) {
    case SY_SEG_FRAME:
      on_frame(l, &f);
      break;
    case SY_SEG_TEXT:
      if (l->phase == SY_LINK_ANNOUNCE && l->seg[0] == '!') emit_text_cmd(l, l->seg, n);
      break;
    case SY_SEG_NOISE:
      l->stats.noise_bytes += (uint32_t)n;
      if (crc_fail) l->stats.crc_errors++;
      break;
  }
}

/* Consume buffered input until one event is queued or the input is empty. */
static void process_input(sy_link_t *l)
{
  while (l->in_len > 0 && l->ev_n == 0) {
    const uint8_t b = l->in[l->in_head];
    l->in_head = (l->in_head + 1) % SY_LINK_IN_CAP;
    l->in_len--;
    if (b == 0) {
      end_segment(l);
      continue;
    }
    if (l->seg_len < SY_LINK_MAX_SEGMENT) {
      l->seg[l->seg_len++] = b;
    } else {
      l->seg_overflow = true;
      l->stats.noise_bytes++;
    }
    /* Early console line: a frame segment always has a 0x1X byte at index 1, so an all-printable
     * buffer that starts with '!' and holds a newline is text. */
    if (b == '\n' && !l->seg_overflow && l->seg[0] == '!' && l->phase == SY_LINK_ANNOUNCE &&
        all_printable(l->seg, l->seg_len)) {
      emit_text_cmd(l, l->seg, l->seg_len);
      l->seg_len = 0;
    }
  }
}

void sy_link_rx(sy_link_t *l, const uint8_t *bytes, size_t n, uint32_t now_ms)
{
  l->now = now_ms; /* callers pass a monotonic clock; unsigned math below is wrap-safe */
  for (size_t i = 0; i < n; i++) {
    if (l->in_len >= SY_LINK_IN_CAP) {
      l->stats.noise_bytes += (uint32_t)(n - i);
      return;
    }
    l->in[(l->in_head + l->in_len) % SY_LINK_IN_CAP] = bytes[i];
    l->in_len++;
  }
}

bool sy_link_poll(sy_link_t *l, sy_link_event_t *ev)
{
  if (l->ev_n == 0) process_input(l);
  if (l->ev_n == 0) return false;
  *ev = l->evq[l->ev_head];
  l->ev_head = (uint8_t)((l->ev_head + 1) % 8);
  l->ev_n--;
  return true;
}

void sy_link_baud_applied(sy_link_t *l, uint32_t baud, uint32_t now_ms)
{
  l->now = now_ms; /* callers pass a monotonic clock; unsigned math below is wrap-safe */
  l->baud = baud;
  l->pending_baud = 0;
  l->seg_len = 0;
  l->seg_overflow = false;
  l->in_len = 0;
  if (l->prob && baud == l->prob_target) {
    l->prob_applied = true;
    l->prob_since = l->now;
  }
}

void sy_link_tick(sy_link_t *l, uint32_t now_ms)
{
  l->now = now_ms; /* callers pass a monotonic clock; unsigned math below is wrap-safe */
  const uint32_t now = l->now;
  if (l->phase == SY_LINK_ANNOUNCE) {
    if (!l->pending_baud && (int32_t)(now - l->next_announce_at) >= 0) {
      uint8_t p[10];
      p[0] = 1;
      p[1] = 1;
      wr32(p + 2, l->cfg.boot_id);
      p[6] = (uint8_t)(l->cfg.fw_ver & 0xFF);
      p[7] = (uint8_t)(l->cfg.fw_ver >> 8);
      p[8] = l->cfg.reset_reason;
      p[9] = l->cfg.flags;
      tx_frame(l, SY_FRAME_ANNOUNCE, 0, 0, p, 10);
      l->next_announce_at = now + ANNOUNCE_PERIOD_MS;
    }
    return;
  }
  if (l->baud > SY_LINK_BOOT_BAUD && !l->prob && !l->pending_baud &&
      now - l->last_rx_at >= DEVICE_SILENCE_MS) {
    drop_session(l, SY_LINK_DOWN_TIMEOUT);
    return;
  }
  if (l->prob && l->prob_applied) {
    if ((!l->prob_saw_valid && now - l->prob_since >= PROB_FIRST_FRAME_MS) ||
        now - l->prob_since >= PROB_COMMIT_MS) {
      revert_probation(l);
    }
  }
  if (l->n_inflight > 0 && now - l->inflight[0].sent_at >= rto_ms(l)) {
    l->stats.rto_count++;
    if (++l->rto_run >= MAX_RTO) {
      drop_session(l, SY_LINK_DOWN_RTO);
      return;
    }
    retransmit_all(l);
  }
}

bool sy_link_is_up(const sy_link_t *l) { return l->phase == SY_LINK_UP; }
uint32_t sy_link_baud(const sy_link_t *l) { return l->baud; }
uint32_t sy_link_last_rx(const sy_link_t *l) { return l->last_rx_at; }
