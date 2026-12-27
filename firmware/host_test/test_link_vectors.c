/* Section 1.1 / 1.6 worked vectors: CRC, COBS, frames, splitter. */
#include "sy_link.h"
#include "t.h"

static void frame_vec(uint8_t type, uint8_t fl, uint8_t seq, uint8_t ack, const char *payload_hex,
                      const char *wire_hex)
{
  uint8_t p[64], want[128], got[128];
  const size_t pn = payload_hex ? t_hex(payload_hex, p) : 0;
  const size_t wn = t_hex(wire_hex, want);
  sy_frame_t f = {.type = type, .fl = fl, .seq = seq, .ack = ack, .len = (uint16_t)pn, .payload = p};
  const size_t n = sy_frame_encode(&f, got, sizeof got);
  CHECK_EQ(n, wn);
  CHECK(memcmp(got, want, wn) == 0);
  /* and back through the classifier */
  uint8_t scratch[128];
  sy_frame_t d;
  bool crc_fail;
  CHECK_EQ(sy_frame_classify(want + 1, wn - 2, scratch, &d, &crc_fail), SY_SEG_FRAME);
  CHECK_EQ(d.type, type);
  CHECK_EQ(d.fl, fl);
  CHECK_EQ(d.len, pn);
  want[5] ^= 0x40; /* corrupt one payload byte: CRC must fail */
  CHECK(sy_frame_classify(want + 1, wn - 2, scratch, &d, &crc_fail) != SY_SEG_FRAME);
}

int main(void)
{
  CHECK_EQ(sy_crc32(0, (const uint8_t *)"123456789", 9), 0xCBF43926u);

  uint8_t in[300], out[300], dec[300];
  size_t n = t_hex("11 22 00 33", in);
  size_t m = sy_cobs_encode(in, n, out);
  CHECK_EQ(m, 5);
  CHECK(memcmp(out, "\x03\x11\x22\x02\x33", 5) == 0);
  CHECK_EQ(sy_cobs_decode(out, m, dec), 4);
  CHECK(memcmp(dec, in, 4) == 0);
  in[0] = 0;
  m = sy_cobs_encode(in, 1, out);
  CHECK_EQ(m, 2);
  CHECK(out[0] == 1 && out[1] == 1);
  CHECK_EQ(sy_cobs_encode(in, 0, out), 1);
  memset(in, 1, 254);
  m = sy_cobs_encode(in, 254, out);
  CHECK_EQ(m, 256);
  CHECK(out[0] == 0xFF && out[255] == 0x01);
  CHECK_EQ(sy_cobs_decode(out, 256, dec), 254);
  CHECK_EQ(sy_cobs_decode(out, 255, dec), 254);

  frame_vec(7, 0, 0, 0, "01 01 4D 3C 2B 1A 01 00 01 00",
            "00 02 17 01 01 02 0A 08 01 01 4D 3C 2B 1A 01 02 01 05 4A 2E 2C DE 00");
  frame_vec(5, 0, 0, 0, "01 01 0D F0 FE CA 00 04 01",
            "00 02 15 01 01 02 09 07 01 01 0D F0 FE CA 07 04 01 6E 65 70 89 00");
  frame_vec(6, 0x80, 0, 0, "01 4D 3C 2B 1A 0D F0 FE CA 00 04 02 1F 00 00 00",
            "00 03 16 80 01 02 10 0A 01 4D 3C 2B 1A 0D F0 FE CA 04 04 02 1F 01 01 05 FE 08 B8 43 00");
  frame_vec(1, 0x80, 0, 5, NULL, "00 03 11 80 02 05 01 05 E4 02 65 CE 00");
  frame_vec(2, 0x80, 0, 5, NULL, "00 03 12 80 02 05 01 05 4A 70 F1 48 00");
  frame_vec(3, 0x40, 0, 5, "61 62 63 64", "00 03 13 40 03 05 04 09 61 62 63 64 26 2E EE F4 00");
  frame_vec(8, 0x40, 0, 1, "20 A1 07 00", "00 03 18 40 03 01 04 04 20 A1 07 05 61 ED 4E 03 00");
  frame_vec(0, 0x83, 7, 3,
            "83 18 80 00 A5 01 02 02 04 0A 03 14 18 54 13 1A 00 01 E2 40",
            "00 06 10 83 07 03 14 04 83 18 80 0D A5 01 02 02 04 0A 03 14 18 54 13 1A 08 01 E2 40 "
            "B8 F0 62 61 00");
  frame_vec(0, 0x47, 4, 8, "01 53 59 41 31 01 00 02 00 02 00 00 00 04 00 00 00 00 55 AA FF",
            "00 06 10 47 04 08 15 07 01 53 59 41 31 01 02 02 02 02 01 01 02 04 01 01 01 08 55 AA FF "
            "9C E5 DF 51 00");

  /* text classification */
  uint8_t scratch[64];
  sy_frame_t f;
  bool cf;
  const char *rom = "ESP-ROM:esp32s3-20210327\r\n";
  CHECK_EQ(sy_frame_classify((const uint8_t *)rom, strlen(rom), scratch, &f, &cf), SY_SEG_TEXT);
  CHECK_EQ(sy_frame_wire_bytes(1024), 1041);
  CHECK_EQ(sy_frame_wire_bytes(256), 270);
  T_DONE();
}
