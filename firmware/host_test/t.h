/* Minimal test helpers for host_test (no framework). */
#pragma once
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

static int t_fail;
#define CHECK(c)                                                         \
  do {                                                                   \
    if (!(c)) {                                                          \
      fprintf(stderr, "%s:%d: CHECK failed: %s\n", __FILE__, __LINE__, #c); \
      t_fail++;                                                          \
    }                                                                    \
  } while (0)
#define CHECK_EQ(a, b)                                                                  \
  do {                                                                                  \
    long long _a = (long long)(a), _b = (long long)(b);                                 \
    if (_a != _b) {                                                                     \
      fprintf(stderr, "%s:%d: %s == %lld, expected %lld\n", __FILE__, __LINE__, #a, _a, _b); \
      t_fail++;                                                                         \
    }                                                                                   \
  } while (0)
#define T_DONE()                                    \
  do {                                              \
    if (t_fail) {                                   \
      fprintf(stderr, "%d check(s) failed\n", t_fail); \
      return 1;                                     \
    }                                               \
    printf("ok\n");                                 \
    return 0;                                       \
  } while (0)

static inline size_t t_hex(const char *s, unsigned char *out)
{
  size_t n = 0;
  while (*s) {
    while (*s == ' ' || *s == '\n') s++;
    if (!*s) break;
    unsigned v;
    sscanf(s, "%2x", &v);
    out[n++] = (unsigned char)v;
    s += 2;
  }
  return n;
}
