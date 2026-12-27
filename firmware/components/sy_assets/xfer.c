/* Transfer staging, spec 1.7: two 64 KiB slots and one 256 KiB slot; a blob takes the smallest
 * free slot that fits; transfers idle for 5 s expire. */
#include <string.h>

#include "sy_assets.h"
#include "sy_proto_gen.h"

void sy_xfer_init(sy_xfers_t *xs, uint8_t *small0, uint8_t *small1, uint8_t *large)
{
  memset(xs, 0, sizeof *xs);
  xs->slot[0] = (sy_slot_t){small0, SY_XFER_SMALL, false};
  xs->slot[1] = (sy_slot_t){small1, SY_XFER_SMALL, false};
  xs->slot[2] = (sy_slot_t){large, SY_XFER_LARGE, false};
}

static void close_x(sy_xfers_t *xs, sy_xfer_t *t, bool free_slot)
{
  if (free_slot && t->slot >= 0) xs->slot[t->slot].busy = false;
  t->open = false;
  t->slot = -1;
}

int sy_xfer_begin(sy_xfers_t *xs, uint8_t x, const uint8_t id[SY_ASSET_ID_LEN], uint32_t len,
                  bool pin, uint32_t now)
{
  if (x == 0) return SY_ERR_BAD_ARG;
  if (len > SY_ASSET_MAX_STORED) return SY_ERR_TOO_BIG;
  if (len < SY_ASSET_HDR) return SY_ERR_FORMAT;
  sy_xfer_t *t = &xs->x[x];
  if (t->open) close_x(xs, t, true); /* begin on an open x restarts it */
  int best = -1;
  for (int i = 0; i < SY_XFER_SLOTS; i++) {
    const sy_slot_t *s = &xs->slot[i];
    if (s->busy || !s->buf || s->cap < len) continue;
    if (best < 0 || s->cap < xs->slot[best].cap) best = i;
  }
  if (best < 0) return SY_ERR_BUSY;
  xs->slot[best].busy = true;
  memset(t, 0, sizeof *t);
  t->open = true;
  t->slot = (int8_t)best;
  t->len = len;
  t->pin = pin;
  t->last_ms = now;
  memcpy(t->id, id, SY_ASSET_ID_LEN);
  return 0;
}

bool sy_xfer_bulk(sy_xfers_t *xs, uint8_t x, const uint8_t *data, size_t n, uint32_t now)
{
  sy_xfer_t *t = &xs->x[x];
  if (!t->open) {
    xs->bulk_dropped++;
    return false;
  }
  t->last_ms = now;
  if (t->got + n > t->len) {
    t->overflow = true;
    return t->end_pending;
  }
  memcpy(xs->slot[t->slot].buf + t->got, data, n);
  t->got += (uint32_t)n;
  return t->end_pending && t->got == t->len;
}

bool sy_xfer_incomplete(const sy_xfers_t *xs, uint8_t x)
{
  const sy_xfer_t *t = &xs->x[x];
  return t->open && !t->overflow && t->got < t->len;
}

bool sy_xfer_defer_end(sy_xfers_t *xs, uint8_t x, uint32_t req_id, uint32_t gen)
{
  sy_xfer_t *t = &xs->x[x];
  if (!t->open) return false;
  t->end_pending = true;
  t->end_req = req_id;
  t->end_gen = gen;
  return true;
}

int sy_xfer_end(sy_xfers_t *xs, uint8_t x, int *slot, uint32_t *len, uint8_t id[SY_ASSET_ID_LEN],
                bool *pin)
{
  sy_xfer_t *t = &xs->x[x];
  if (!t->open) {
    if (t->expired) {
      t->expired = false;
      return SY_ERR_TIMEOUT;
    }
    return SY_ERR_NOT_FOUND;
  }
  if (t->overflow || t->got != t->len) {
    close_x(xs, t, true);
    return SY_ERR_FORMAT;
  }
  *slot = t->slot;
  *len = t->len;
  *pin = t->pin;
  memcpy(id, t->id, SY_ASSET_ID_LEN);
  close_x(xs, t, false);
  return 0;
}

void sy_xfer_release(sy_xfers_t *xs, int slot)
{
  if (slot >= 0 && slot < SY_XFER_SLOTS) xs->slot[slot].busy = false;
}

void sy_xfer_expire(sy_xfers_t *xs, uint32_t now)
{
  for (int i = 1; i < 256; i++) {
    sy_xfer_t *t = &xs->x[i];
    if (t->open && now - t->last_ms >= SY_XFER_EXPIRE_MS) {
      close_x(xs, t, true);
      t->expired = true;
    }
  }
}

void sy_xfer_abort_all(sy_xfers_t *xs)
{
  for (int i = 1; i < 256; i++) {
    if (xs->x[i].open) close_x(xs, &xs->x[i], true);
    xs->x[i].expired = false;
  }
}

bool sy_xfer_all_busy(const sy_xfers_t *xs)
{
  /* "full" = every slot is being hashed or inflated; a slot still receiving needs credit */
  for (int i = 0; i < SY_XFER_SLOTS; i++)
    if (!xs->slot[i].busy) return false;
  for (int x = 1; x < 256; x++)
    if (xs->x[x].open) return false;
  return true;
}
