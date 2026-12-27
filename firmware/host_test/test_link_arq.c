/* Device ARQ: scripted host frames in, device frames out. Loss, duplication, reordering, RTO,
 * NAK, HELLO retransmit vs new nonce, probation. */
#include "sy_link.h"
#include "t.h"

static uint8_t reasm[SY_LINK_MAX_MESSAGE];
static sy_link_t L;

/* host -> device */
static void host_frame(uint8_t type, uint8_t fl, uint8_t seq, uint8_t ack, const uint8_t *p,
                       uint16_t len, uint32_t now)
{
  uint8_t w[1100];
  sy_frame_t f = {.type = type, .fl = fl, .seq = seq, .ack = ack, .len = len, .payload = p};
  const size_t n = sy_frame_encode(&f, w, sizeof w);
  sy_link_rx(&L, w, n, now);
}

/* device -> host: decode everything in the TX buffer */
typedef struct {
  int n;
  sy_frame_t f[16];
  uint8_t store[16][1100];
} out_t;

static void take(out_t *o)
{
  static uint8_t buf[SY_LINK_TX_CAP];
  const size_t n = sy_link_tx_take(&L, buf, sizeof buf);
  o->n = 0;
  size_t s = 0;
  for (size_t i = 0; i < n; i++) {
    if (buf[i] != 0) continue;
    if (i > s && o->n < 16) {
      bool cf;
      if (sy_frame_classify(buf + s, i - s, o->store[o->n], &o->f[o->n], &cf) == SY_SEG_FRAME) o->n++;
    }
    s = i + 1;
  }
}

static int count_type(const out_t *o, uint8_t t)
{
  int c = 0;
  for (int i = 0; i < o->n; i++) c += o->f[i].type == t;
  return c;
}

static int drain(sy_link_event_t *evs, int max)
{
  int n = 0;
  sy_link_event_t ev;
  while (n < max && sy_link_poll(&L, &ev)) evs[n++] = ev;
  return n;
}

static void hello(uint32_t nonce, uint32_t now)
{
  uint8_t p[9] = {1, 1, (uint8_t)nonce, (uint8_t)(nonce >> 8), (uint8_t)(nonce >> 16),
                  (uint8_t)(nonce >> 24), 0x00, 0x04, 1};
  host_frame(SY_FRAME_HELLO, 0, 0, 0, p, 9, now);
}

int main(void)
{
  sy_link_cfg_t cfg = {.boot_id = 0xB007, .fw_ver = 1, .window = 2, .max_baud = 500000};
  sy_link_init(&L, &cfg, reasm, sizeof reasm);
  out_t o;
  sy_link_event_t ev[8];

  sy_link_tick(&L, 1000);
  take(&o);
  CHECK_EQ(count_type(&o, SY_FRAME_ANNOUNCE), 1);

  hello(0xAAAA, 1010);
  int n = drain(ev, 8);
  CHECK_EQ(n, 1);
  CHECK_EQ(ev[0].kind, SY_LINK_EV_UP);
  take(&o);
  CHECK_EQ(count_type(&o, SY_FRAME_HELLO_ACK), 1);

  /* device sends three 1-frame messages; window 2 */
  const uint8_t msg[3] = {1, 2, 3};
  CHECK(sy_link_send(&L, 0, msg, 3));
  CHECK(sy_link_send(&L, 0, msg, 3));
  CHECK(sy_link_send(&L, 0, msg, 3));
  /* peer rwnd starts at 1 until the host advertises more */
  take(&o);
  CHECK_EQ(count_type(&o, SY_FRAME_DATA), 1);
  host_frame(SY_FRAME_ACK, 4 << 4, 0, 0, NULL, 0, 1020); /* ack=0: no progress, rwnd 4 */
  drain(ev, 8);
  take(&o);
  CHECK_EQ(count_type(&o, SY_FRAME_DATA), 1); /* second frame now that rwnd allows 2 */

  /* nothing acked: RTO at 115200 window 2 = max(60, 4 * 23.4) = 93 ms */
  sy_link_tick(&L, 1100);
  take(&o);
  CHECK_EQ(count_type(&o, SY_FRAME_DATA), 0);
  sy_link_tick(&L, 1125);
  take(&o);
  CHECK_EQ(count_type(&o, SY_FRAME_DATA), 2);
  CHECK_EQ(L.stats.rto_count, 1);

  /* ack 2: both acked, third goes out */
  host_frame(SY_FRAME_ACK, 4 << 4, 0, 2, NULL, 0, 1130);
  drain(ev, 8);
  take(&o);
  CHECK_EQ(count_type(&o, SY_FRAME_DATA), 1);
  CHECK_EQ(o.f[0].seq, 2);

  /* NAK with ack=2: retransmit seq 2 */
  host_frame(SY_FRAME_NAK, 4 << 4, 0, 2, NULL, 0, 1140);
  drain(ev, 8);
  take(&o);
  CHECK_EQ(count_type(&o, SY_FRAME_DATA), 1);
  host_frame(SY_FRAME_ACK, 4 << 4, 0, 3, NULL, 0, 1150);
  drain(ev, 8);

  /* host -> device data: in order, duplicate, out of order */
  const uint8_t m1[] = {0x83, 0x14, 0x01, 0xA0};
  host_frame(SY_FRAME_DATA, 0x43, 0, 3, m1, 4, 1200);
  n = drain(ev, 8);
  CHECK_EQ(n, 1);
  CHECK_EQ(ev[0].kind, SY_LINK_EV_MESSAGE);
  CHECK_EQ(ev[0].len, 4);
  take(&o);
  CHECK_EQ(count_type(&o, SY_FRAME_ACK), 1);
  CHECK_EQ(o.f[0].ack, 1);
  host_frame(SY_FRAME_DATA, 0x43, 0, 3, m1, 4, 1210); /* duplicate */
  CHECK_EQ(drain(ev, 8), 0);
  take(&o);
  CHECK_EQ(count_type(&o, SY_FRAME_ACK), 1);
  host_frame(SY_FRAME_DATA, 0x43, 2, 3, m1, 4, 1220); /* seq 1 lost */
  CHECK_EQ(drain(ev, 8), 0);
  take(&o);
  CHECK_EQ(count_type(&o, SY_FRAME_NAK), 1);
  CHECK_EQ(o.f[0].ack, 1);
  /* fragmented message over 3 frames */
  const uint8_t a[2] = {0x83, 0x14}, b[1] = {0x02}, c[1] = {0xA0};
  host_frame(SY_FRAME_DATA, 0x41, 1, 3, a, 2, 1230);
  host_frame(SY_FRAME_DATA, 0x40, 2, 3, b, 1, 1231);
  host_frame(SY_FRAME_DATA, 0x42, 3, 3, c, 1, 1232);
  n = drain(ev, 8);
  CHECK_EQ(n, 1);
  CHECK_EQ(ev[0].len, 4);
  /* bulk */
  const uint8_t bulk[4] = {7, 0xDE, 0xAD, 0xBE};
  host_frame(SY_FRAME_DATA, 0x47, 4, 3, bulk, 4, 1240);
  n = drain(ev, 8);
  CHECK_EQ(n, 1);
  CHECK_EQ(ev[0].kind, SY_LINK_EV_BULK);
  CHECK_EQ(ev[0].xfer, 7);
  CHECK_EQ(ev[0].len, 3);

  /* HELLO with the same nonce: resend HELLO_ACK, keep sequence state */
  hello(0xAAAA, 1300);
  CHECK_EQ(drain(ev, 8), 0);
  take(&o);
  CHECK_EQ(count_type(&o, SY_FRAME_HELLO_ACK), 1);
  CHECK_EQ(L.rx_expected, 5);
  /* new nonce: DOWN + UP, sequence spaces reset, queued messages dropped */
  CHECK(sy_link_send(&L, 0, msg, 3));
  hello(0xBBBB, 1310);
  n = drain(ev, 8);
  CHECK_EQ(n, 2);
  CHECK_EQ(ev[0].kind, SY_LINK_EV_DOWN);
  CHECK_EQ(ev[1].kind, SY_LINK_EV_UP);
  CHECK_EQ(L.rx_expected, 0);
  CHECK_EQ(L.n_inflight, 0);

  /* baud: request 500000 -> BAUD_ACK at the old rate, then SET_BAUD */
  uint8_t br[4] = {0x20, 0xA1, 0x07, 0x00};
  host_frame(SY_FRAME_BAUD_REQ, 0x40, 0, 0, br, 4, 1400);
  n = drain(ev, 8);
  CHECK_EQ(n, 1);
  CHECK_EQ(ev[0].kind, SY_LINK_EV_SET_BAUD);
  CHECK_EQ(ev[0].arg, 500000);
  take(&o);
  CHECK_EQ(count_type(&o, SY_FRAME_BAUD_ACK), 1);
  sy_link_baud_applied(&L, 500000, 1405);
  /* no valid frame within 400 ms -> revert */
  sy_link_tick(&L, 1810);
  n = drain(ev, 8);
  CHECK_EQ(n, 1);
  CHECK_EQ(ev[0].kind, SY_LINK_EV_SET_BAUD);
  CHECK_EQ(ev[0].arg, 115200);
  sy_link_baud_applied(&L, 115200, 1811);
  /* again, this time with a ping and a commit */
  host_frame(SY_FRAME_BAUD_REQ, 0x40, 0, 0, br, 4, 1900);
  drain(ev, 8);
  take(&o);
  sy_link_baud_applied(&L, 500000, 1905);
  host_frame(SY_FRAME_PING, 0x40, 0, 0, (const uint8_t *)"abcd", 4, 1950);
  drain(ev, 8);
  take(&o);
  CHECK_EQ(count_type(&o, SY_FRAME_PONG), 1);
  CHECK_EQ(o.f[0].len, 4);
  host_frame(SY_FRAME_BAUD_COMMIT, 0x40, 0, 0, br, 4, 2000);
  drain(ev, 8);
  take(&o);
  CHECK_EQ(count_type(&o, SY_FRAME_BAUD_COMMIT), 1);
  CHECK(!L.prob);
  /* silence watchdog above 115200: 5 s -> DOWN and back to 115200 */
  sy_link_tick(&L, 7001);
  n = drain(ev, 8);
  CHECK_EQ(n, 2);
  CHECK_EQ(ev[0].kind, SY_LINK_EV_DOWN);
  CHECK_EQ(ev[1].kind, SY_LINK_EV_SET_BAUD);
  CHECK_EQ(ev[1].arg, 115200);

  /* console line before a session */
  sy_link_rx(&L, (const uint8_t *)"!stat\n", 6, 7100);
  n = drain(ev, 8);
  CHECK_EQ(n, 1);
  CHECK_EQ(ev[0].kind, SY_LINK_EV_TEXT_CMD);
  CHECK(strcmp(ev[0].text, "!stat") == 0);
  T_DONE();
}
