/* The C device link (sy_link) on stdin/stdout in real time, for interop tests against the TS host
 * reducer (firmware/tools/hostlink/interop.ts). Every control message is echoed back. A message
 * starting with "?bulk" is answered with "bulk <bytes> <crc32 hex>" over all bulk data so far.
 * Events go to stderr. */
#include <fcntl.h>
#include <poll.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <unistd.h>

#include "sy_link.h"

static uint32_t now_ms(void)
{
  struct timespec ts;
  clock_gettime(CLOCK_MONOTONIC, &ts);
  return (uint32_t)(ts.tv_sec * 1000u + ts.tv_nsec / 1000000u);
}

static uint8_t s_reasm[SY_LINK_MAX_MESSAGE];
static sy_link_t s_link;
static uint8_t s_pending[64][4096];
static size_t s_pending_len[64];
static int s_ph, s_pn;

static void write_all(const uint8_t *p, size_t n)
{
  while (n > 0) {
    const ssize_t w = write(1, p, n);
    if (w <= 0) exit(0);
    p += w;
    n -= (size_t)w;
  }
}

int main(int argc, char **argv)
{
  const uint32_t max_baud = argc > 1 ? (uint32_t)atoi(argv[1]) : 500000;
  sy_link_cfg_t cfg = {.boot_id = 0x1A2B3C4D, .fw_ver = 1, .reset_reason = 1, .window = 2,
                       .max_baud = max_baud};
  sy_link_init(&s_link, &cfg, s_reasm, sizeof s_reasm);
  uint64_t bulk_bytes = 0;
  uint32_t bulk_crc = 0;
  uint8_t buf[4096];
  uint32_t last_dump = 0;
  for (;;) {
    if (getenv("LINKSIM_DEBUG") && now_ms() - last_dump >= 1000) {
      last_dump = now_ms();
      fprintf(stderr,
              "linksim: phase=%d inflight=%u txNext=%u rxExp=%u sendq=%zu peerRwnd=%u rtoRun=%u "
              "pending=%d retx=%u rto=%u dropped=%u crc=%u prob=%d/%d pb=%u baud=%u now=%u sent=%u\n",
              s_link.phase, s_link.n_inflight, s_link.tx_next, s_link.rx_expected,
              s_link.sendq_len, s_link.peer_rwnd, s_link.rto_run, s_pn,
              s_link.stats.retransmits, s_link.stats.rto_count, s_link.stats.rx_dropped,
              s_link.stats.crc_errors, s_link.prob, s_link.prob_applied, s_link.pending_baud,
              s_link.baud, s_link.now, s_link.n_inflight ? s_link.inflight[0].sent_at : 0);
    }
    struct pollfd pfd = {.fd = 0, .events = POLLIN};
    poll(&pfd, 1, 1);
    if (pfd.revents & (POLLIN | POLLHUP)) {
      const ssize_t r = read(0, buf, sizeof buf);
      if (r <= 0) return 0;
      sy_link_rx(&s_link, buf, (size_t)r, now_ms());
    }
    sy_link_tick(&s_link, now_ms());
    sy_link_event_t ev;
    while (sy_link_poll(&s_link, &ev)) {
      switch (ev.kind) {
        case SY_LINK_EV_MESSAGE:
          if (s_pn < 64 && ev.len <= 4096) {
            const int at = (s_ph + s_pn) % 64;
            if (ev.len >= 5 && memcmp(ev.data, "?bulk", 5) == 0) {
              s_pending_len[at] = (size_t)snprintf((char *)s_pending[at], 4096, "bulk %llu %08x",
                                                   (unsigned long long)bulk_bytes, bulk_crc);
            } else {
              memcpy(s_pending[at], ev.data, ev.len);
              s_pending_len[at] = ev.len;
            }
            s_pn++;
          } else {
            fprintf(stderr, "linksim: echo queue full, message dropped\n");
          }
          break;
        case SY_LINK_EV_BULK:
          bulk_bytes += ev.len;
          bulk_crc = sy_crc32(bulk_crc, ev.data, ev.len);
          break;
        case SY_LINK_EV_UP:
          fprintf(stderr, "linksim: up nonce=%08x\n", ev.arg);
          s_pn = 0;
          break;
        case SY_LINK_EV_DOWN:
          fprintf(stderr, "linksim: down reason=%u\n", ev.arg);
          break;
        case SY_LINK_EV_SET_BAUD: {
          uint8_t o[4096];
          size_t n;
          while ((n = sy_link_tx_take(&s_link, o, sizeof o)) > 0) write_all(o, n);
          sy_link_baud_applied(&s_link, ev.arg, now_ms());
          fprintf(stderr, "linksim: baud %u\n", ev.arg);
          break;
        }
        case SY_LINK_EV_TEXT_CMD:
          fprintf(stderr, "linksim: text %s\n", ev.text);
          break;
      }
    }
    while (s_pn > 0 && sy_link_send(&s_link, 0, s_pending[s_ph], s_pending_len[s_ph])) {
      s_ph = (s_ph + 1) % 64;
      s_pn--;
    }
    size_t n;
    while ((n = sy_link_tx_take(&s_link, buf, sizeof buf)) > 0) write_all(buf, n);
  }
}
