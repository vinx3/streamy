/* CBOR subset: spec 1.6 worked messages decode and re-encode byte-identically; depth cap. */
#include "sy_proto.h"
#include "t.h"

int main(void)
{
  uint8_t in[128], out[128];
  /* ev.key page 2, key 4, tap, held 84 ms, upMs 123456 */
  size_t n = t_hex("83 18 80 00 A5 01 02 02 04 0A 03 14 18 54 13 1A 00 01 E2 40", in);
  sy_msg_t m;
  CHECK_EQ(sy_msg_parse(in, n, &m), 0);
  CHECK_EQ(m.type, SY_T_EV_KEY);
  CHECK_EQ(m.id, 0);
  sy_cbor_rd_t r;
  sy_cbor_rd_init(&r, m.body, m.body_len);
  size_t mn;
  CHECK(sy_cbor_map(&r, &mn));
  CHECK_EQ(mn, 5);
  uint64_t k, v;
  uint64_t got[5];
  for (size_t i = 0; i < mn; i++) {
    CHECK(sy_cbor_uint(&r, &k));
    CHECK(sy_cbor_uint(&r, &v));
    got[i] = v;
  }
  CHECK_EQ(got[4], 123456);
  sy_cbor_wr_t w;
  sy_cbw_init(&w, out, sizeof out);
  sy_msg_begin(&w, SY_T_EV_KEY, 0);
  sy_cbw_map(&w, 5);
  sy_cbw_kuint(&w, SY_K_P, 2);
  sy_cbw_kuint(&w, SY_K_K, 4);
  sy_cbw_kuint(&w, SY_K_E, 3);
  sy_cbw_kuint(&w, SY_K_MS, 84);
  sy_cbw_kuint(&w, SY_K_UP_MS, 123456);
  CHECK_EQ(w.len, n);
  CHECK(memcmp(out, in, n) == 0);

  /* sys.hello with a negative tzMin and a 64-bit epoch */
  n = t_hex("83 10 01 A4 18 31 6E 73 74 72 65 61 6D 79 64 2F 30 2E 31 2E 30 18 32 1B 00 00 01 A2 "
            "22 06 CA 00 18 33 38 B3 0A 01", in);
  CHECK_EQ(sy_msg_parse(in, n, &m), 0);
  CHECK_EQ(m.type, SY_T_SYS_HELLO);
  CHECK_EQ(m.id, 1);
  sy_cbor_rd_init(&r, m.body, m.body_len);
  CHECK(sy_cbor_map(&r, &mn));
  CHECK_EQ(mn, 4);
  const char *s;
  size_t sl;
  int64_t iv;
  CHECK(sy_cbor_uint(&r, &k) && k == SY_K_HOST);
  CHECK(sy_cbor_tstr(&r, &s, &sl) && sl == 14 && memcmp(s, "streamyd/0.1.0", 14) == 0);
  CHECK(sy_cbor_uint(&r, &k) && k == SY_K_EPOCH_MS);
  CHECK(sy_cbor_int(&r, &iv) && iv == 1795867200000ll);
  CHECK(sy_cbor_uint(&r, &k) && k == SY_K_TZ_MIN);
  CHECK(sy_cbor_int(&r, &iv) && iv == -180);
  /* encode it back */
  sy_cbw_init(&w, out, sizeof out);
  sy_msg_begin(&w, SY_T_SYS_HELLO, 1);
  sy_cbw_map(&w, 4);
  sy_cbw_ktstr(&w, SY_K_HOST, "streamyd/0.1.0");
  sy_cbw_kint(&w, SY_K_EPOCH_MS, 1795867200000ll);
  sy_cbw_kint(&w, SY_K_TZ_MIN, -180);
  sy_cbw_kuint(&w, SY_K_E, 1);
  CHECK_EQ(w.len, n);
  CHECK(memcmp(out, in, n) == 0);

  /* OK / ERR replies */
  CHECK_EQ(sy_msg_ok_empty(out, sizeof out, 9), 4);
  CHECK(memcmp(out, "\x83\x01\x09\xA0", 4) == 0);
  n = t_hex("83 02 09 A2 18 88 01 18 89 18 7F", in);
  CHECK_EQ(sy_msg_err(out, sizeof out, 9, 1, 0x7F), n);
  CHECK(memcmp(out, in, n) == 0);

  /* page.patch vector parses and skips cleanly */
  n = t_hex("83 18 22 00 A2 01 02 0D 82 83 04 02 A1 06 19 01 72 83 04 03 A1 07 63 33 37 25", in);
  CHECK_EQ(sy_msg_parse(in, n, &m), 0);
  sy_cbor_rd_init(&r, m.body, m.body_len);
  CHECK(sy_cbor_skip(&r));
  CHECK(r.p == r.end);

  /* depth: 8 nested arrays inside the message are fine, 9 are ERR 3 */
  uint8_t deep[32];
  size_t d = 0;
  deep[d++] = 0x83;
  deep[d++] = 0x18;
  deep[d++] = 0x22;
  deep[d++] = 0x00;
  for (int i = 0; i < 7; i++) deep[d++] = 0x81;
  deep[d++] = 0x00;
  CHECK_EQ(sy_msg_parse(deep, d, &m), 0);
  d = 4;
  for (int i = 0; i < 8; i++) deep[d++] = 0x81;
  deep[d++] = 0x00;
  CHECK_EQ(sy_msg_parse(deep, d, &m), SY_ERR_RANGE);
  /* floats, tags and indefinite lengths are rejected */
  CHECK_EQ(sy_cbor_check((const uint8_t *)"\xF9\x00\x00", 3, 8), SY_ERR_BAD_ARG);
  CHECK_EQ(sy_cbor_check((const uint8_t *)"\xC1\x00", 2, 8), SY_ERR_BAD_ARG);
  CHECK_EQ(sy_cbor_check((const uint8_t *)"\x9F\xFF", 2, 8), SY_ERR_BAD_ARG);
  /* truncated */
  CHECK_EQ(sy_cbor_check((const uint8_t *)"\x83\x01", 2, 8), SY_ERR_BAD_ARG);
  T_DONE();
}
