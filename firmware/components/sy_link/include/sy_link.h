/* sy_link: serial link, device role (spec 1.1-1.5). Pure state machine, no I/O inside: bytes go in
 * through sy_link_rx, bytes for the UART come out of sy_link_tx_take, time only enters through
 * now_ms. Mirrors the device role of packages/protocol/src/link.ts.
 *
 * Not thread-safe: the ESP port (sy_link_port.h) serialises every call under one mutex.
 */
#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

#define SY_LINK_MAX_PAYLOAD 1024
#define SY_LINK_MAX_SEGMENT 1100
#define SY_LINK_MAX_MESSAGE 32768
#define SY_LINK_BOOT_BAUD 115200u
#define SY_LINK_IN_CAP 16384
#define SY_LINK_TX_CAP 12288
#define SY_LINK_SENDQ_CAP 16384
#define SY_LINK_MAX_WINDOW 4
#define SY_LINK_TEXT_MAX 96

/* ---- COBS, CRC, frames (cobs.c, crc32.c, frame.c) ---- */
size_t sy_cobs_encode(const uint8_t *in, size_t n, uint8_t *out); /* out >= n + n/254 + 1 */
/* Returns decoded length, or -1 if malformed. out >= n. */
int sy_cobs_decode(const uint8_t *in, size_t n, uint8_t *out);
uint32_t sy_crc32(uint32_t crc, const uint8_t *buf, size_t n); /* CRC-32/ISO-HDLC; start with 0 */

typedef enum {
  SY_FRAME_DATA = 0,
  SY_FRAME_ACK = 1,
  SY_FRAME_NAK = 2,
  SY_FRAME_PING = 3,
  SY_FRAME_PONG = 4,
  SY_FRAME_HELLO = 5,
  SY_FRAME_HELLO_ACK = 6,
  SY_FRAME_ANNOUNCE = 7,
  SY_FRAME_BAUD_REQ = 8,
  SY_FRAME_BAUD_ACK = 9,
  SY_FRAME_BAUD_COMMIT = 10,
  SY_FRAME_LOG = 11,
  SY_FRAME_RESET = 12,
} sy_frame_type_t;

typedef struct {
  uint8_t type;
  uint8_t fl; /* FIRST 0x01, LAST 0x02, BULK 0x04, rwnd << 4 */
  uint8_t seq;
  uint8_t ack;
  uint16_t len;
  const uint8_t *payload;
} sy_frame_t;

/* Encode a frame with both 0x00 delimiters. Returns bytes written (0 if cap is too small). */
size_t sy_frame_encode(const sy_frame_t *f, uint8_t *out, size_t cap);
/* Wire bytes of a frame carrying `payload` bytes, delimiters included. */
size_t sy_frame_wire_bytes(size_t payload);
uint32_t sy_link_mtu_for_baud(uint32_t baud);

typedef enum {
  SY_SEG_FRAME,
  SY_SEG_TEXT,
  SY_SEG_NOISE,
} sy_seg_kind_t;
/* Classify one segment between delimiters. `scratch` >= n bytes receives the COBS-decoded frame;
 * on SY_SEG_FRAME `f->payload` points into it. `crc_fail` is set when it decoded but failed CRC. */
sy_seg_kind_t sy_frame_classify(const uint8_t *seg, size_t n, uint8_t *scratch, sy_frame_t *f,
                                bool *crc_fail);

/* ---- link state machine (arq.c) ---- */
typedef enum {
  SY_LINK_EV_MESSAGE,  /* complete control message: data/len valid until the next call */
  SY_LINK_EV_BULK,     /* bulk chunk for transfer `xfer`: data/len valid until the next call */
  SY_LINK_EV_UP,       /* a new session (new nonce) started */
  SY_LINK_EV_DOWN,     /* the session ended (reason in `arg`) */
  SY_LINK_EV_SET_BAUD, /* write out pending TX, wait for it, set `arg` baud, flush RX, then call
                          sy_link_baud_applied */
  SY_LINK_EV_TEXT_CMD, /* pre-session console line starting with '!' (text, NUL-terminated) */
} sy_link_ev_kind_t;

typedef enum {
  SY_LINK_DOWN_TIMEOUT = 1,
  SY_LINK_DOWN_RESET = 2,
  SY_LINK_DOWN_RTO = 3,
} sy_link_down_t;

typedef struct {
  sy_link_ev_kind_t kind;
  uint32_t arg;   /* DOWN reason, SET_BAUD baud, UP nonce */
  uint8_t xfer;   /* BULK */
  const uint8_t *data;
  size_t len;
  const char *text;
} sy_link_event_t;

typedef enum { SY_LINK_ANNOUNCE = 0, SY_LINK_UP = 1 } sy_link_phase_t;

typedef struct {
  uint32_t boot_id;
  uint16_t fw_ver;
  uint8_t reset_reason;
  uint8_t flags;
  uint8_t window;    /* D->H frames in flight (spec: 2) */
  uint32_t max_baud; /* highest rung offered in baudMask */
} sy_link_cfg_t;

typedef struct {
  uint32_t rx_frames;
  uint32_t crc_errors;
  uint32_t noise_bytes;
  uint32_t retransmits;
  uint32_t rto_count;
  uint32_t rx_dropped;
  uint32_t tx_frames;
  uint32_t log_dropped;
  uint32_t sessions;
} sy_link_stats_t;

typedef struct {
  uint8_t seq;
  uint8_t fl; /* FIRST/LAST/BULK, no rwnd */
  uint16_t len;
  uint32_t sent_at;
  uint8_t payload[SY_LINK_MAX_PAYLOAD];
} sy_link_inflight_t;

typedef struct sy_link {
  sy_link_cfg_t cfg;
  sy_link_phase_t phase;
  uint32_t now;
  uint32_t baud;
  uint32_t pending_baud; /* 0 = none */
  /* probation after a baud switch */
  bool prob;
  bool prob_applied;
  bool prob_saw_valid;
  uint32_t prob_prev, prob_target, prob_since;
  /* session */
  uint32_t sess_nonce;
  uint16_t peer_max_payload;
  uint8_t rx_expected;
  uint8_t tx_next;
  uint8_t peer_rwnd;
  uint8_t local_rwnd;
  bool rwnd_was_zero;
  uint32_t last_rx_at;
  uint32_t last_nak_at;
  bool nak_sent_ever;
  uint32_t rto_run;
  bool ack_due;
  bool data_sent;
  uint32_t next_announce_at;
  /* inflight D->H DATA */
  sy_link_inflight_t inflight[SY_LINK_MAX_WINDOW];
  uint8_t n_inflight;
  /* control send queue: [u16 len][bytes]... ; head message partially sent at sendq_off */
  uint8_t sendq[SY_LINK_SENDQ_CAP];
  size_t sendq_len;
  size_t sendq_off;
  /* reassembly of H->D control messages */
  uint8_t *reasm;
  size_t reasm_cap;
  size_t reasm_len;
  bool reasm_open;
  /* input */
  uint8_t in[SY_LINK_IN_CAP];
  size_t in_head, in_len;
  uint8_t seg[SY_LINK_MAX_SEGMENT];
  size_t seg_len;
  bool seg_overflow;
  uint8_t scratch[SY_LINK_MAX_SEGMENT];
  char text[SY_LINK_TEXT_MAX];
  /* events produced by frame processing, delivered by poll */
  sy_link_event_t evq[8];
  uint8_t ev_head, ev_n;
  bool deliver_pending; /* a MESSAGE/BULK sits in evq pointing at reasm/scratch */
  /* output */
  uint8_t tx[SY_LINK_TX_CAP];
  size_t tx_len;
  sy_link_stats_t stats;
} sy_link_t;

/* `reasm` must hold SY_LINK_MAX_MESSAGE bytes and stay valid. */
void sy_link_init(sy_link_t *l, const sy_link_cfg_t *cfg, uint8_t *reasm, size_t reasm_cap);
/* Queue received bytes (copied). Bytes beyond the input buffer are counted as noise. */
void sy_link_rx(sy_link_t *l, const uint8_t *bytes, size_t n, uint32_t now_ms);
void sy_link_tick(sy_link_t *l, uint32_t now_ms);
/* channel 0 = control. false = queue full or no session. */
bool sy_link_send(sy_link_t *l, uint8_t channel, const uint8_t *msg, size_t n);
size_t sy_link_send_free(const sy_link_t *l);
size_t sy_link_tx_take(sy_link_t *l, uint8_t *out, size_t cap);
size_t sy_link_tx_pending(const sy_link_t *l);
bool sy_link_poll(sy_link_t *l, sy_link_event_t *ev);
void sy_link_baud_applied(sy_link_t *l, uint32_t baud, uint32_t now_ms);
/* Receive credit advertised in every frame (0..15). Reopening from 0 sends an ACK at once. */
void sy_link_set_rwnd(sy_link_t *l, uint8_t rwnd);
/* Wrap a log line in a LOG frame (in session only). false = dropped. */
bool sy_link_log(sy_link_t *l, uint8_t level, const char *tag, const char *text, size_t text_len);
bool sy_link_is_up(const sy_link_t *l);
uint32_t sy_link_baud(const sy_link_t *l);
uint32_t sy_link_last_rx(const sy_link_t *l);
uint32_t sy_link_baud_mask(uint32_t max_baud);

#ifdef __cplusplus
}
#endif
