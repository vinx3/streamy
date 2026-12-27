# streamy architecture and build spec (v1)

Status: authoritative. Implementation agents build from this file without talking to each other.
Where this file and a proposal or report disagree, this file wins. Evidence lives in
`.re/findings/*.md` (read `critic.md` first, then `hardware.md`). `.re/` holds the author's local
reverse-engineering notes and bring-up probe; it is not part of the published repository, so the
`.re/...` paths cited below are references, not files you will find here.

Conventions used below:

- `[E]` = estimate, not measured. Every `[E]` names the milestone that measures it.
- `[B]` = value to be confirmed by the bring-up probe (`.re/bringup/`), see section 3.12.
- All multi-byte integers on the wire are little-endian unless stated. Hex bytes are upper case.
- "Host" = the Mac daemon. "Device" = the ESP32-S3 board. H->D and D->H give direction.

## 0. Shape of the system and decisions

```mermaid
flowchart TB
  subgraph mac["Mac daemon (TypeScript)"]
    direction LR
    yaml[("streamy.yaml<br/>@streamy/config")]
    plugins["plugins<br/>core, calendar, spotify, claude, packs"]
    scene["@streamy/scene<br/>tiles/actions to DevicePage"]
    render["@streamy/render<br/>Skia: plates + inks as assets"]
    diff["@streamy/protocol<br/>page diff to CBOR messages"]
    link["serial child process<br/>COBS + CRC32 + ARQ"]
    api["HTTP API + SSE<br/>127.0.0.1:47800"]
    yaml --> scene
    plugins --> scene
    scene --> render --> diff --> link
    scene --> diff
  end

  editor["editor (React, apps/editor)"]
  editor <--> api
  api <--> yaml

  subgraph dev["ESP32-S3 firmware (C, LVGL 9)"]
    direction LR
    sylink["sy_link<br/>framing + ARQ"]
    syproto["sy_proto<br/>CBOR codec"]
    syscene["sy_scene<br/>scene model, live widgets"]
    syassets["sy_assets<br/>asset cache"]
    ui["sy_ui + sy_display<br/>LVGL, RGB panel"]
    input["sy_input<br/>GT911 touch, gestures"]
    sylink --> syproto --> syscene --> ui
    syproto --> syassets --> ui
    input --> syscene
  end

  link <-->|"UART0 over CH340 USB serial"| sylink
```

Thesis: **the device knows widgets, the host knows meaning.** The firmware is a blit compositor
plus six native layer types and a few domain-free local behaviours. It never learns what an app,
a pomodoro or a profile is. New actions, tiles, icons, fonts, layouts and themes are host-only.

A key on the glass is four layers:

| Layer | Made by | Wire cost | Notes |
|---|---|---|---|
| Plate (key body, per state) | Host, Skia, as an opaque RGB565 asset shared by every key of the same size, style, tone and state | 1-3 KB once per variant `[E, M7]`, then 0 | Device falls back to a flat native rounded rect when the asset is absent |
| Ink (icon, label, art) | Host, Skia, trimmed A8 (tinted on device) or RGB565A8 | 0.7-1.5 KB per line-icon key, 2-6 KB per app icon (nine real macOS icons at 88 px measured 2.2-5.2 KB) `[E, M7]`, once | Content-addressed, cached in RAM and flash |
| Live (value text, arc, bar, sparkline, clock, countdown) | Device, native LVGL | 20-40 B per patch | Clock and timers tick with the host gone |
| FX (press, result ring, busy scanner, cascade) | Device | 0-15 B | Never waits for the host |

### 0.1 Where the proposals disagreed

Base is proposal 3 (risk-first, highest score). Grafts and fixes are folded in below.

| Topic | Decision | Why (one line) |
|---|---|---|
| Key rendering | Layered: shared host-rendered plates + inks + native live layers | State, tone and theme changes cost no re-upload, and the device stays blit-only (no second plate rasteriser to keep in sync in C and TS) |
| Full opaque tiles (P3 default) | Kept as plate style `bleed` for hero and photo faces only | 6-18 KB per state variant is too slow at 115200 |
| On-device PNG/JPEG (P1) | No. Raw or raw-deflate A8 / RGB565 / RGB565A8, inflated by ROM `tinfl` | Keeps decoding out of the LVGL heap and off the ui task |
| Message encoding | CBOR, integer keys, generated from one TS schema | Evolvable (unknown keys skipped) without hand-written twin codecs |
| Frame header | 6 bytes, 8-bit seq, credit nibble | Window is at most 8, far below 128 |
| ARQ window | 1 until the soak passes, then 4 (D->H: 2) | Converge first, speed up after measurement |
| MTU | 256 at 115200, 512 at 230400, 1024 at 460800 and above | A control frame never waits more than about 23 ms behind bulk |
| Baud probe | 16 KB echoed in each direction | A 1.6 KB probe cannot catch the corruption seen on flash reads |
| Baud ladder and default | Ladder 2000000, 1000000, 500000, 230400, 115200. Default `maxBaud` 500000 until the M5 soak passes | `.re/bringup/logs/baud-probe.log` (short echo): 460800, 500000, 750000, 1000000, 1500000 and 2000000 pass 5/5; 576000 returns garbage, 921600 returns nothing, 3000000 is partial. Only rates whose S3 and CH340 divisors are both near exact pass, so rungs are never chosen by eye. 460800 passed too but is not a rung: 500000 is the same MTU class and faster |
| Swap signal | `on_frame_buf_complete`, never `on_vsync` | In bounce mode the driver adopts the new buffer only when the bounce position wraps |
| LVGL render mode | PARTIAL, 480x48 internal draw buffer, rotation in the flush copy | DIRECT cannot rotate and this board is mounted at 180 degrees |
| Rotation default | 180, settable 0/90/180/270 | espdesktop treats 180 as normal; hardware mirroring streaks on some units |
| Page transition | Per-tile CASCADE under a pixel budget; no slides or snapshots in v1 | A full-frame move costs about 0.9 MB of PSRAM copies per frame |
| Caps | Data (layer types with props, fonts with coverage, formats, limits) | Lets the host lower per property, not per widget |
| Mirror | TS `SimDevice` in the daemon, fed by a message-level tee; browser only blits | Host work never waits for C; a byte tee cannot cross a stateful ARQ link |
| Asset persistence | LittleFS store, in v1 (M8), after the RAM cache works (M7) | A deck that re-uploads every morning is not a product |
| Asset id | First 8 bytes of SHA-256 over the stored blob (header + encoded payload) | Verifiable before inflate and straight from flash |
| Decoded cache | 3 MiB PSRAM, one arena carved at boot | A 3x3 plate decodes to 48,320 B, so 3 MiB holds about 60 plates only if no page pins them. Entries referenced by a built page are pinned, so the host budgets plates per built page (2.4) and the plan is about 30 plates plus about 600 line inks, with about 19% PSRAM left free |
| Host-gone | STALE 3 s, GONE 6 s, offline page 20 s after the last valid frame | A single 3.5-6 s cliff makes the deck "die" on one stalled event loop |
| Long press / double tap | 450 ms / 280 ms (opt-in) | Plain taps never wait for the double-tap window |
| Touch poll | 10 ms at 400 kHz, fallback 100 kHz | Latency budget; 400 kHz is unproven here |
| Status strip | 28 px, 16 px text | Legibility floor at arm's length |
| Label size | 18 px semibold on 3 columns or fewer, 16 px on 4 | 14-16 px was too small for a 4 inch panel |
| Config | One `streamy.yaml`, comment-preserving, zod-validated | Developer user, git-friendly; history covers mistakes |
| Config persistence | No Save button; daemon is the only writer; `baseRev` on every patch | One persistence model; never clobbers a hand edit |
| Plugin params | zod schemas, JSON Schema derived for forms | One validation system |
| macOS actions | `ShellBridge` (no build) first; non-TCC Swift helper for icons and events | Ad-hoc signing cannot keep an Accessibility grant |
| Daemon lifetime | Foreground from the terminal; no LaunchAgent in v1 | Keeps TCC attribution stable |
| Toolchain | ESP-IDF v5.5.6 at `~/esp/esp-idf` (already installed), LVGL 9.6.0, pnpm 12.23.0 | Verified on this Mac |

### 0.2 Environment facts (verified on this Mac)

| Fact | Value |
|---|---|
| ESP-IDF | v5.5.6 at `~/esp/esp-idf`, tools in `~/.espressif`. Use `. ~/esp/esp-idf/export.sh`. No download |
| LVGL | `lvgl/lvgl` resolves to 9.6.0 (the probe build's `dependencies.lock`) |
| ROM symbols | `tinfl_decompress` (`esp32s3.rom.ld:83`), `crc32_le`; header `esp_rom/include/miniz.h` |
| Node | v22.23.3 (`zlib.crc32` available) |
| pnpm | The old corepack 0.25.2 shim in `/usr/local/bin` crashes with pnpm 11 and newer (it looks for `bin/pnpm.cjs`). Corepack 0.36.0 from Node 22 works: `corepack enable pnpm` puts its shim first on `PATH`. `"packageManager": "pnpm@12.23.0"` in the root `package.json` makes `pnpm -v` print 12.23.0. Build-script approvals live in `allowBuilds` in `pnpm-workspace.yaml` |
| Native tools | `swiftc`, `cmake`, `ninja`, `uvx` present. No `emcc`. 0 code-signing identities |
| Serial port | `/dev/cu.usbserial-110` (CH340, VID 0x1A86) |

---

## 1. Wire protocol

Three layers. Layers 1 and 2 exist only on serial; layer 3 is identical on every transport
(the later WebSocket transport carries one layer-3 message per binary frame).

```
L3 messages   CBOR arrays [type, id, body]            section 1.6
L2 ARQ        go-back-N, 8-bit seq, credit, baud       sections 1.3-1.5
L1 frames     0x00 | COBS(header | payload | crc32) | 0x00   section 1.1
L0 UART       8N1, no flow control, 115200 at boot
```

### 1.1 Framing (L1)

```
wire  := 00  COBS( hdr[6] | payload[len] | crc[4] )  00
```

Header, 6 bytes:

| Offset | Size | Field | Meaning |
|---|---|---|---|
| 0 | 1 | `vt` | `(version << 4) \| type`. Version is 1 |
| 1 | 1 | `fl` | bit0 FIRST, bit1 LAST, bit2 BULK, bit3 reserved (0), bits 7..4 `rwnd` |
| 2 | 1 | `seq` | DATA: sequence number mod 256. Other types: 0 |
| 3 | 1 | `ack` | Next DATA `seq` expected from the peer (cumulative). 0 before a session |
| 4 | 2 | `len` | Payload length, 0..1024 |

- `crc` = CRC-32/ISO-HDLC over `hdr | payload`, appended little-endian. Reflected polynomial
  0xEDB88320 (normal form 0x04C11DB7), init 0xFFFFFFFF, final XOR 0xFFFFFFFF.
  Device: `esp_rom_crc32_le(0, buf, n)`. Host: `zlib.crc32(buf)`.
  **Test vector: ASCII `123456789` gives 0xCBF43926.**
- COBS is the standard Cheshire-Baker encoding. Overhead is `floor(n / 254) + 1` bytes. The
  encoder always emits the trailing `01` after a full 254-byte block; decoders must accept both
  forms (with and without it). Size encode buffers as `n + n / 254 + 1`.
  Vectors: `11 22 00 33` -> `03 11 22 02 33`; `00` -> `01 01`; empty -> `01`;
  254 x `01` -> `FF` + 254 x `01` + `01` (256 bytes; a decoder also accepts the 255-byte form).
- `rwnd` (0..15) = number of further DATA frames the sender of this frame can accept now.
  0 means pause. A side whose `rwnd` reopens from 0 sends an ACK frame at once.
- Largest frame: 6 + 1024 + 4 = 1034 bytes, + 5 COBS + 2 delimiters = **1041 bytes on the wire**.
- Both delimiters are mandatory. The leading `00` flushes whatever garbage came before.

Receiver rules (both sides):

1. Split the byte stream on `00`. Ignore empty segments.
2. COBS-decode. A segment is a frame only if it decodes, is at least 10 bytes, has version 1,
   `len` equals the decoded size minus 10, and the CRC matches.
3. Anything else is not a frame. If at least 80% of its bytes are printable ASCII (0x20-0x7E, CR,
   LF, TAB) it is surfaced as raw text (boot ROM, bootloader, panic output); otherwise it increments
   a `noise` counter. Neither is ever fatal. Boot text contains no `00`, so it cannot forge a frame.
4. Unknown frame type or version: drop and count.

Host-only text triggers:

| Text seen in the raw stream | Host reaction |
|---|---|
| `ESP-ROM:` | The board reset. Drop the session, set the port to 115200, go to HUNT |
| `waiting for download` | Board is in ROM download mode. `set({rts:true, dtr:false})` for 100 ms, then `set({rts:false, dtr:false})` |

Frame types:

| Type | Name | Dir | Payload | Sequenced |
|---|---|---|---|---|
| 0 | DATA | both | Message fragment (BULK=0) or bulk chunk (BULK=1) | yes |
| 1 | ACK | both | none | no |
| 2 | NAK | both | none (`ack` holds the expected seq) | no |
| 3 | PING | both | 0..MTU opaque bytes | no |
| 4 | PONG | both | The PING payload, unchanged | no |
| 5 | HELLO | H->D | `u8 protoMin, u8 protoMax, u32 nonce, u16 maxPayload, u8 window` (9 B) | no |
| 6 | HELLO_ACK | D->H | `u8 proto, u32 bootId, u32 nonceEcho, u16 maxPayload, u8 window, u32 baudMask` (16 B) | no |
| 7 | ANNOUNCE | D->H | `u8 protoMin, u8 protoMax, u32 bootId, u16 fwVer, u8 resetReason, u8 flags` (10 B) | no |
| 8 | BAUD_REQ | H->D | `u32 baud` | no |
| 9 | BAUD_ACK | D->H | `u32 baud` (0 = refused) | no |
| 10 | BAUD_COMMIT | both | `u32 baud` (device echoes it) | no |
| 11 | LOG | D->H | `u8 level, u8 tagLen, tag[tagLen], text` (text at most 200 B) | no |
| 12 | RESET | both | `u8 reason` (1 quit, 2 flash, 3 protocol error) | no |

- Fixed payloads are length-prefixed by the frame, so a receiver reads the fields it knows and
  **ignores trailing bytes**. New fields are only ever appended.
- `fwVer` = `major << 8 | minor`. `flags` bit0 = safe mode. `resetReason` = `esp_reset_reason_t`
  as seen before the deep-sleep hop (1 POWERON, 3 SW, 4 PANIC, 5 INT_WDT, 6 TASK_WDT, 7 WDT,
  8 DEEPSLEEP, 9 BROWNOUT, 11 USB).
- `baudMask`: bit0 115200, bit1 230400, bit2 500000, bit3 1000000, bit4 2000000.
- `window` in HELLO = frames the host will keep in flight; in HELLO_ACK = frames the device will.
- `maxPayload` = largest DATA payload the sender accepts (device: 1024).

Worked frames (generated by script; `wire` includes both delimiters):

```
ANNOUNCE  protoMin=1 protoMax=1 bootId=0x1A2B3C4D fwVer=0.1 resetReason=1 flags=0
  hdr     17 00 00 00 0A 00
  payload 01 01 4D 3C 2B 1A 01 00 01 00
  crc32   0xDE2C2E4A
  wire    00 02 17 01 01 02 0A 08 01 01 4D 3C 2B 1A 01 02 01 05 4A 2E 2C DE 00

HELLO  protoMin=1 protoMax=1 nonce=0xCAFEF00D maxPayload=1024 window=1
  hdr     15 00 00 00 09 00
  payload 01 01 0D F0 FE CA 00 04 01
  crc32   0x8970656E
  wire    00 02 15 01 01 02 09 07 01 01 0D F0 FE CA 07 04 01 6E 65 70 89 00

HELLO_ACK  proto=1 bootId=0x1A2B3C4D nonceEcho=0xCAFEF00D maxPayload=1024 window=2 baudMask=0x1F rwnd=8
  hdr     16 80 00 00 10 00
  payload 01 4D 3C 2B 1A 0D F0 FE CA 00 04 02 1F 00 00 00
  crc32   0x43B808FE
  wire    00 03 16 80 01 02 10 0A 01 4D 3C 2B 1A 0D F0 FE CA 04 04 02 1F 01 01 05 FE 08 B8 43 00

ACK  ack=5 rwnd=8
  hdr     11 80 00 05 00 00          crc32 0xCE6502E4
  wire    00 03 11 80 02 05 01 05 E4 02 65 CE 00

NAK  expected=5 rwnd=8
  hdr     12 80 00 05 00 00          crc32 0x48F1704A
  wire    00 03 12 80 02 05 01 05 4A 70 F1 48 00

PING  payload "abcd" ack=5 rwnd=4
  hdr     13 40 00 05 04 00          crc32 0xF4EE2E26
  wire    00 03 13 40 03 05 04 09 61 62 63 64 26 2E EE F4 00

BAUD_REQ  500000 ack=1 rwnd=4
  hdr     18 40 00 01 04 00          payload 20 A1 07 00          crc32 0x034EED61
  wire    00 03 18 40 03 01 04 04 20 A1 07 05 61 ED 4E 03 00
```

### 1.2 Port open and reset tolerance

- Host opens with `{ baudRate: 115200, dataBits: 8, parity: 'none', stopBits: 1, rtscts: false,
  hupcl: false, lock: true }`, never touches the modem lines before the open completes, and then
  clears **both lines in one call**, `set({ dtr: false, rts: false })`, which the binding must
  issue as a single `TIOCMSET` / `TIOCMBIC` (both bits at once). Separate `set({ dtr })` and
  `set({ rts })` calls are forbidden anywhere in the host. A Jest test spies on the binding's
  `set` (and, in the integration build, on the ioctl) and fails if the lines are ever written
  one at a time or before open.
  DTR and RTS then **stay deasserted for the life of the port**: DTR alone pulls GPIO0 low through
  the auto-reset transistor, and GPIO0 is LCD R4.
- Evidence (`.re/bringup/logs/open-variants.log`, `open-test.log`): a default open (both lines
  asserted) never reset the board; clearing both lines in one atomic `TIOCMBIC` never reset it;
  clearing DTR and then RTS reset it 3 of 3 times; setting both false before open reset it 5 of 5
  times. Clearing RTS then DTR did not reset it, but the rule above does not rely on that order.
- The board may still reset on open on other units or after a library change `[B1]`. The design
  assumes it can: the device always boots at 115200 and announces itself; the host hunts.
- The daemon holds the port for its whole lifetime. Config and plugin hot reload never reopen it.
  Only `streamy flash` releases it (RESET reason 2, close, flash, reopen, HUNT).
- Session identity = `(bootId, nonce)`. `bootId` is a random u32 drawn at each boot.
  Same `bootId` as last session: device state (pages, assets, timers) is intact; the host re-puts
  only what differs. Changed `bootId`: the host forgets what it believed the device held and
  reconciles from the `sys.hello` reply.
- The host draws one `nonce` per HUNT cycle and keeps it for every HELLO of that cycle. A new
  HUNT cycle (after a drop) draws a new nonce.

Host link states:

| State | Behaviour | Leaves when |
|---|---|---|
| CLOSED | Poll for the port every 1 s (path from config, else VID 0x1A86) | Port opened |
| HUNT | Drain 150 ms of text. If `state/link.json` has `lastBaud` above 115200: set it, send HELLO twice 250 ms apart. Then 115200: HELLO every 250 ms for up to 8 s, all with the cycle's one nonce. An ANNOUNCE triggers an immediate HELLO | HELLO_ACK with matching `nonceEcho` -> NEGOTIATE. Timeout -> retry after 2 s |
| NEGOTIATE | Section 1.4 | Committed or settled -> UP |
| UP | ARQ running. PING after 1 s of TX idle | 3 s with no valid frame, 8 RTOs, `ESP-ROM:` text, or RESET -> HUNT |

Device link states: `ANNOUNCE` (send ANNOUNCE every 1000 ms at 115200) -> `UP` on a HELLO with
`protoMin <= 1 <= protoMax` (reply HELLO_ACK) -> back to `ANNOUNCE` on RESET or on the silence
watchdog. A HELLO carrying a **new nonce** restarts the session: both sequence spaces go to 0,
reassembly buffers, unacknowledged events and any open asset transfer are discarded (no stale
taps are replayed), scene state is kept. A HELLO carrying **the nonce of the current session** is
a retransmit: the device resends the HELLO_ACK and changes nothing else (sequence state,
reassembly, transfers all stay). The host resets its own sequence spaces only on the first
HELLO_ACK it accepts for each nonce; later duplicates are ignored.
A HELLO whose version range excludes 1 is ignored (the host reads the ANNOUNCE range and offers to
flash).

### 1.3 Reliability and flow control (L2)

| Parameter | Value |
|---|---|
| Scheme | Go-back-N, cumulative ACK, one sequence space per direction shared by both channels |
| Window H->D | 1 until `link.json` records a passed soak (M5), then 4 |
| Window D->H | 2 |
| Effective window | `min(configured window, peer rwnd)` |
| ACK policy | Receiver sends ACK for every accepted DATA frame unless it sends a DATA frame within 2 ms (piggyback) |
| Out-of-order DATA | Drop, send NAK with `ack = expected`, at most one NAK per 20 ms |
| Duplicate DATA | Drop, re-send ACK |
| CRC failure | Drop silently (the header cannot be trusted); the sender's RTO or the next NAK recovers |
| On NAK or RTO | Sender retransmits every unacknowledged frame starting at the peer's `ack` |
| RTO | `max(60 ms, (window + 2) * T_frame)`, `T_frame = wireBytes(MTU) * 10 / baud` |
| Link down | 8 consecutive RTOs without ack progress |
| Liveness | Any valid frame counts. Host sends PING after 1 s of TX idle |
| Device silence watchdog | 5,000 ms with no valid frame while baud is above 115200: set 115200, go to ANNOUNCE |
| Quality guard (host) | Retransmits above 5% over the last 200 DATA frames: negotiate one rung down, mark the rung bad for this port |

Sender priority at each frame boundary: ACK/NAK, then control DATA (BULK=0), then bulk DATA.
Control and bulk frames interleave freely, so a patch or an `fx` waits behind at most one frame.

MTU and timing (payload bytes per DATA frame are capped by the current baud):

| Baud | MTU | Wire bytes per full frame | `T_frame` | Goodput | RTO (window 1 / 4) |
|---|---|---|---|---|---|
| 115200 | 256 | 270 | 23.4 ms | 10.9 KB/s | 70 / 140 ms |
| 230400 | 512 | 527 | 22.9 ms | 22.4 KB/s | 68 / 137 ms |
| 500000 | 1024 | 1041 | 20.8 ms | 49.2 KB/s | 62 / 125 ms |
| 1000000 | 1024 | 1041 | 10.4 ms | 98.4 KB/s | 60 / 62 ms |
| 2000000 | 1024 | 1041 | 5.2 ms | 196.7 KB/s | 60 / 60 ms |

The goodput column is the wire ceiling (`1024 / T_frame`). At window 1 each frame waits for its
ACK turnaround, which costs about 13%, so **plan with 0.87 x the column** until window 4 is
unlocked (10.9 -> 9.5, 22.4 -> 19.5, 49.2 -> 42.8, 98.4 -> 85.6, 196.7 -> 171 KB/s) `[E, M5]`.
With frame-loss rate `p`, goodput scales by about `(1 - p) / (1 + 3p)` at window 4.

Rules: MTU is 256 at 115200, 512 at 230400 and **1024 at every baud of 460800 or above**. Every
rung must be a rate whose S3 UART divisor (80 MHz based) and CH340 divisor are both close to exact;
a rung is added only after `baud-probe` and the 16 KB echo (1.4) pass at it. The 60 ms RTO floor
applies at 1 Mbaud and above. 2 Mbaud is kept in the ladder only if the M5 soak shows
`rxOverrun=0` with LVGL animating; otherwise the ladder drops to `{1000000, 500000, 230400,
115200}`.

Fragmentation:

- Control channel (BULK=0): a message's bytes are split over consecutive control DATA frames.
  The first carries FIRST, the last carries LAST, a single-frame message carries both.
  Maximum message size is 32,768 bytes (`lim.msg`); a `page.put` is further capped at
  `lim.pageBytes` (12,288, ERR 8 above). Fragments of two control messages never
  interleave. A fragment without FIRST while no message is open is dropped and counted.
- Bulk channel (BULK=1): every frame carries FIRST and LAST. Payload = `u8 xfer | data`.
  The device appends `data` to transfer `xfer` in arrival order (the ARQ guarantees order and
  exactly-once delivery across both channels). Unknown `xfer`: drop and count.

Device credit: `rwnd = min(15, free ui_q slots / 2)`, forced to 0 while every staging slot is
full (being hashed or inflated) and while the bytes queued in `ui_q` exceed 32,768 (3.3). A control
message that would push the queued bytes above 65,536 is refused with ERR 5 (busy) and the host
retries it after the next ACK that reopens `rwnd`.

### 1.4 Baud negotiation

Ladder: 2000000, 1000000, 500000, 230400, 115200 (see the rules under the MTU table: every rung
must be an exact-divisor rate that passed the probe). The session always starts at 115200.
Target = highest rung that is (a) at or below `device.maxBaud` in config (default 500000 until the
M5 soak passes), (b) set in `baudMask`, (c) not marked bad in `state/link.json`. If target is
115200, skip negotiation.

```
H -> D  BAUD_REQ{target}                 (at the current baud; DATA sending is paused on both sides)
D -> H  BAUD_ACK{target}                 then: uart_wait_tx_done(100 ms), set baud, flush RX,
                                         enter PROBATION: revert to the previous baud if
                                           - no valid frame within 400 ms, or
                                           - no BAUD_COMMIT within 3000 ms, or
                                           - a BAUD_REQ for another rate arrives
H       wait 20 ms, set baud, drain 10 ms
H -> D  N PINGs of P bytes each          (N, P) = (16, 1000) at MTU 1024, (32, 500) at MTU 512;
                                         the HOST generates each payload as an xorshift32 stream
                                         seeded with nonce + index; at most 2 PINGs outstanding
D -> H  N PONGs                          the device echoes each PING payload verbatim
H       pass = every PONG is byte-identical to the PING the host sent for that index,
               all within N * 2 * T_frame + 300 ms
pass:   H -> D BAUD_COMMIT{target}; D -> H BAUD_COMMIT{target}; host stores lastBaud; DATA resumes
fail:   H -> D BAUD_REQ{previous} three times 20 ms apart (best effort), set previous baud,
        confirm with PING/PONG (3 tries, 200 ms each; if silent, wait out the 3000 ms and retry once),
        mark the rung bad, try the next rung down
```

The probe moves at least 16,000 bytes in each direction, including device-to-host, the direction
that corrupted during flash reads. `streamy doctor --soak` runs 5 minutes of 1 KB echo per rung
with LVGL animating and prints goodput, CRC errors, retransmits and RX overruns; its result picks
`device.maxBaud` and unlocks window 4 (M5).

### 1.5 Logging on the shared UART

- No session: `ESP_LOG` is plain text at 115200, so `idf.py monitor` works.
- In a session: an `esp_log_set_vprintf` hook wraps each line into a LOG frame under the TX mutex.
  LOG frames are dropped when the TX ring is more than half full.
- Panic output is raw text; it fails CRC, is surfaced as text, and the following `ESP-ROM:` banner
  sends the host to HUNT.
- Bring-up console, pre-session only: a text line starting with `!` and ending in `\n` is a
  command: `!stat`, `!reboot`, `!panic`, `!bench`, `!pattern <0-4>`, `!bl <0-255>`, `!rot <0|90|180|270>`,
  `!touch` (print samples for 10 s). Replies start with `@`.

### 1.6 Message layer (L3)

Encoding: CBOR (RFC 8949), definite lengths only. Allowed items: unsigned and negative integers,
byte strings, UTF-8 text strings, arrays, maps with unsigned-integer keys, `false`, `true`, `null`.
No floats, tags or indefinite lengths.

```
message := [ t, id, body ]
  t     uint   message type (table below)
  id    uint   0..65535. 0 = no reply wanted. Non-zero = request; the reply echoes it
  body  map    integer keys from the global key table (may be empty: A0)
reply   := [ 1, id, body ]                      OK
         | [ 2, id, { 136: code, 137: t? , 7: text? } ]   ERR
```

Forward-compatibility rules (normative, both sides):

1. Unknown `t` with `id != 0`: reply `ERR{code: 1}` and carry on. Unknown `t` with `id == 0`: ignore.
2. Unknown map keys are skipped. Missing optional keys take the documented default.
3. Unknown enum values, layer types and props: the node is kept in the model, draws nothing, and is
   reported once per page in `ev.warn`. Out-of-range numbers clamp.
4. Message types, keys and enum values are **append-only**. A number is never reused.
5. Neither side ever treats an unknown message, key or value as fatal.
6. `sys.hello` must be the first request of a session. Until it is answered the device replies
   `ERR{code: 12}` to everything else and emits no events.

Source of truth: `packages/protocol/src/schema.ts` holds message types, keys, enums and caps.
`pnpm --filter @streamy/protocol gen` writes `packages/protocol/src/gen/*.ts` and
`firmware/components/sy_proto/include/sy_proto_gen.h` (`#define SY_K_P 1`, `SY_T_PAGE_PUT 0x21`, ...).
Both generated outputs are committed; CI fails if regeneration changes them.

**Decoded shape (TS) and names.** A decoded message keeps the wire's three parts and never
flattens the body, so a body key can never collide with the discriminant:

```ts
type PagePatch = { readonly t: 'page.patch'; readonly id: number;
                   readonly body: { readonly p: number; readonly n: readonly Op[] } };
type UnknownMessage = { readonly t: 'unknown'; readonly type: number; readonly id: number;
                        readonly raw: Uint8Array };
```

`t` is the message-type name from the catalogue below (the number on the wire), `id` the request
id, `body` the map with its integer keys replaced by the **short names of the key table**. TS
(`body.p`) and C (`SY_K_P`) use the same short names, so the spec, the fixtures and both codebases
share one vocabulary; the long names in the glosses below are documentation only and appear in no
identifier. Glosses for the cryptic ones: `p` page, `k` key, `i` layer, `y` layer type, `r` rect,
`v` value, `s` text, `c` colour, `a` asset, `e` kind or enum, `st` state bits, `n` nested list,
`f` font, `al` align, `g` gesture mask, `x` handle (transfer or timer), `d` data, `tc` track
colour, `wd` stroke width, `a0` / `a1` start / end angle, `an` animation ms, `bw` / `bc` border
width / colour, `wr` wrap, `ml` max lines, `fo` fill opacity, `tr` transition, `pl` plates,
`h` face hash, `rad` corner radius, `ins` inset, `opa` opacity, `src` source, `act` local action,
`off` offline mode, `upMs` device uptime in ms. The meaning of `dir` and `e` depends on the
carrying message or layer (`bar.dir`: 0 horizontal 1 vertical; `timer.set.dir`: 0 down 1 up;
`page.show.dir`: transition direction).

#### Global key table

```
 1 p         page id (u16)                  2 k         key id (0..254)
 3 i         layer id (0..254; 255 = key)   4 y         layer type (enum)
 5 r         rect [x, y, w, h]              6 v         value (int)
 7 s         text (tstr)                    8 c         colour, uint 0xRRGGBB
 9 a         asset id, bstr(8)             10 e         kind / cause / state (enum)
11 st        state bits                    12 rev       revision (u32)
13 n         nested list                   14 f         font id (enum)
15 al        align (0 left 1 centre 2 right)
16 src       source binding [srcId, fmt]   17 g         gesture mask
                                           (fmt: tstr for time, enum for timer / link, unit for brightness; see 2.2)
18 x         small handle (xfer, timer id) 19 upMs      device uptime ms (u32)
20 ms        duration ms                   21 tr        transition (enum)
22 pl        plates [normal, pressed, active, ghost], each bstr(8) or null
23 h         face hash (u32)
24 tc        track colour                  25 wd        stroke width px
26 a0        start angle deg               27 a1        end angle deg
28 an        animation ms                  29 rad       corner radius px
30 bw        border width px               31 bc        border colour
32 wr        wrap (0 clip 1 dots 2 wrap)   33 ml        max lines
34 dir       direction                     35 d         data, bstr
36 push      samples to append, bstr       37 cap       capacity
38 fo        fill opacity 0..255           39 fire      0 on up, 1 on down
40 act       local action (array)          41 off       offline mode (0 dim 1 keep 2 hide)
42 pipe      layer id of the light pipe    43 fill      flat fallback colour
44 ring      ring asset id, bstr(8)        45 role      page role
46 title     tstr, at most 32 B            47 strip     bool
48 tone      colour                        49 host      tstr
50 epochMs   uint (Unix ms)                51 tzMin     int, minutes east of UTC
52 fw        tstr                          53 hw        tstr
54 proto     [major, minor]                55 bootId    u32
56 resetReason                             57 bootCount
58 safe      bool                          59 w         px
60 hpx       px                            61 rot       0 / 90 / 180 / 270
62 caps      map                           63 lim       map
64 bench     map                           65 store     map
66 scene     map                           67 wid       map layerType -> [prop keys]
68 fonts     [[fontId, px, [[lo, hi], ...]], ...]
69 fmt       [asset formats]               70 enc       [encodings]
71 trs       [transitions]                 72 fxs       [fx kinds]
73 evs       [event kinds]                 74 srcs      [source ids]
75 feat      [features]                    76 msg       max message bytes
77 pages     max page models               78 keys      max keys per page
79 layers    max layers per key            80 txt       max text bytes
81 timers    timer count                   82 assetStored   max stored blob bytes
83 assetDecoded  max decoded bytes         84 cacheBytes    decoded cache size
85 built     max built pages               86 fullFrameMs
87 memcpyKBs PSRAM memcpy rate, KB/s       88 pxBudget  px per frame
89 total     bytes                         90 free      bytes
91 count                                   92 themeRev
93 shown     page id                       94 pageRevs  [[pageId, rev], ...]
95 timeValid bool                          96 timerState [[x, run, remMs, durMs, doneEpochMs|null], ...]
97 bri       0..255                        98 fadeMs
99 dimAfterS                              100 dimBri    0..255
101 sleepAfterS                           102 goneMs
103 persist  bool                         104 bg        colour
105 stripBg                               106 stripFg
107 stripDim                              108 ok        colour
109 warn                                  110 err
111 accent                                112 pressDy   px
113 ghostOpa 0..255                       114 flashMs
115 holdMs   minimum pressed time         116 op        sys.cmd op (enum)
117 upS                                   118 heapInt
119 heapIntMin                            120 psram
121 psramMin                              122 fpsX10
123 frameMsMax                            124 rxFrames
125 rxCrcErr                              126 rxOverrun
127 retx                                  128 swapTimeouts
129 cacheUsed                             130 pressLatMs [p50, max]
131 baud                                  132 isrPctX10 bounce ISR share of core 0
133 len      bytes                        134 miss      [indexes into the request's `n`]
135 pin      bool                         136 code      error code (enum)
137 ref      message type the error refers to
138 order    [page ids] swipe ring        139 home      page id
140 offline  page id                      141 lock      page id
142 durMs                                 143 remMs
144 run      bool                         145 done      map {10: fx kind?, 1: page?, 2: key?, 139: nav page?}
146 xy       [x, y]                       147 edge      bool
148 from     page id                      149 to        page id or null
150 crc      u32                          151 yes       tstr
152 no       tstr                         153 reason    tstr
154 ins      body inset px                155 opa       0..255
156 need     [asset ids, bstr(8)] page.put reply: assets the page references and the device lacks
157 mute     colour (page dots, empty marks)
158 pageBytes  max page.put body bytes     159 largest   [psram, cacheArena] largest free block, bytes
161 homeGesture  HomeGesture (sys.set)   162 swipeUp   0 off, 1 report the up gesture (sys.set)
160 stackFree  [[taskId, minFreeBytes], ...]  (task ids: 1 ui, 2 link, 3 asset, 4 store, 5 main;
               only tasks that exist are listed: 0.1.1 reports 1-3, there is no store task
               yet and the main task ends when app_main returns)
```

#### Enums

```
LayerType (y)     1 key (caps only)  2 img  3 txt  4 rect  5 arc  6 bar  7 spark
AssetFmt          1 A8  2 RGB565  3 RGB565A8
AssetEnc          0 raw  1 deflate (RFC 1951 raw stream, no zlib header)
Font (f)          0 ui16  1 ui18  2 num32  3 num56  4 num112
Key state (st)    bit0 active  bit1 disabled  bit2 busy  bit3 reserved (was needsHost; never set)  bit4 hidden
Key offline (off) 0 ghost (dim in place when the host is away)  1 keep (unchanged)  2 hide
Layer state (st)  bit4 hidden
Gesture (g)       bit0 tap  bit1 long  bit2 double  bit3 down  bit4 up        (bit5 drag reserved)
KeyEvent (e)      1 down  2 up  3 tap  4 long  5 double  6 cancel
Swipe dir         1 left  2 right  3 up  4 down
PageCause (e)     1 host  2 swipe  3 local  4 gone  5 wake  6 boot  7 hostState
Transition (tr)   0 none  1 cascade           dir: 0 diagonal  1 from left  2 from right
Fx (e)            1 ok  2 err  3 warn  4 busyOn  5 busyOff  6 pulse  7 deny
Toast (e)         0 info  1 ok  2 warn  3 err
HostState (e)     1 live  2 busy  3 sleep  4 lock  5 bye
DeviceMode (e)    1 restore  2 live  3 stale  4 gone  5 offline  6 hostSleep  7 hostLock  8 safe
Backlight (v)     0 on  1 dim  2 off
PageRole          0 normal  1 offline  2 lock  3 overlay
Source id         1 time  2 link  3 brightness  16..23 timer 0..7
src = [srcId, fmt] on txt:
                  time        fmt = tstr, a strftime string from the 2.2 set (`%H:%M`)
                  link        fmt = 1 mode name, lower case ("live" "stale" "gone" "offline" "asleep"
                              "locked" "safe")
                  brightness  fmt = [3, unit], unit 1 = percent ("80%"), 2 = raw 0..255
                  timer       fmt = 1 "m:ss"  2 "h:mm:ss"  3 "mm"
src on arc / bar: timer only, fmt 1 remaining fraction, 2 elapsed fraction; brightness maps
                  0..255 to 0..1000 (fmt [3, 2]). `link` is not valid on arc / bar.
Timer dir (dir)   0 down (countdown)  1 up (stopwatch)
Local action      [1, pageId] nav   [2] back   [3] home   [4, delta] brightness
                  [5, timerId, op] op: 1 start 2 pause 3 toggle 4 reset   [6] sleep screen
Error code        1 unknownType  2 badArg  3 range  4 noMem  5 busy  6 hash  7 format  8 tooBig
                  9 notFound  10 timeout  11 unsupported  12 state
SysCmd op         1 reboot  2 resync  3 testPattern  4 bench  5 fbCrc  6 factoryReset  7 gc
                  8 logLevel  9 crash (dev builds)  10 identify
Feature (feat)    1 persist  2 fbcrc  3 bench  4 ask  5 grab  6 ota  7 drag  8 pack
HomeGesture       0 off  1 edgeSwipeDown (swipe down from the top edge; 0.1.2). A value the
                  device does not know is ignored and the current one kept
```

#### Message catalogue

`req` = `id != 0`, replied with OK or ERR. `ntf` = `id == 0`. Keys in braces are from the key
table; `?` marks optional.

| t | Name | Dir | Kind | Body | Reply body |
|---|---|---|---|---|---|
| 0x01 | ok | both | reply | per request | |
| 0x02 | err | both | reply | `{code, ref?, s?}` | |
| 0x10 | sys.hello | H->D | req | `{host, epochMs, tzMin, e: HostState}` | DeviceInfo (below) |
| 0x11 | sys.time | H->D | ntf | `{epochMs, tzMin}` (sent at hello and every 10 min) | |
| 0x12 | sys.host | H->D | ntf | `{e: HostState, s?: caption}` | |
| 0x13 | sys.set | H->D | req | `{bri?, fadeMs?, dimAfterS?, dimBri?, sleepAfterS?, goneMs?, rot?, homeGesture?, swipeUp?}`. `swipeUp` (0.1.3; default 0) turns on the up gesture of 2.3; older firmware skips the key. Brightness values are 0..255 (config percent p becomes `round(p * 2.55)`). Every value is always stored in NVS; there is no `persist` here | `{}` |
| 0x14 | sys.stats | H->D | req | `{}` | Stats (below) |
| 0x15 | sys.cmd | H->D | req | `{op, v?, r?}` | `{}`; fbCrc: `{r, crc}`; bench: `{bench}` |
| 0x20 | theme.set | H->D | req | `{rev, bg, stripBg, stripFg, stripDim, mute, ok, warn, err, accent, pressDy, ghostOpa, flashMs, holdMs, pxBudget, tr}`. `tr` is the default page transition used by swipes and by `page.show` without `tr` (0 none, 1 cascade; default 1) | `{}` |
| 0x21 | page.put | H->D | req | Page (below), at most `lim.pageBytes` (ERR 8) | `{need: [asset ids]}` |
| 0x22 | page.patch | H->D | ntf or req | `{p, n: [Op, ...]}` | `{}` |
| 0x23 | page.show | H->D | req | `{p, tr?, dir?}` | `{v: frames, ms}` |
| 0x24 | page.drop | H->D | ntf | `{n: [pageId, ...]}` | |
| 0x25 | scene.set | H->D | req | `{rev, order, home, offline?, lock?, persist?}`. `persist` (key 103) exists only here: it asks the `store` task to write the scene (2.5) | `{}` |
| 0x26 | fx | H->D | ntf | `{p, k, e: Fx, ms?}` | |
| 0x27 | toast | H->D | ntf | `{s, e: Toast, ms?}` (default 1800 ms) | |
| 0x28 | ask | H->D | req | `{s, yes?, no?, ms?}`. Only when `feat` has 4; v1 firmware does not | `{v: 0 or 1}` |
| 0x29 | timer.set | H->D | req | `{x, durMs, remMs, run, dir?: 0, done?}` (`dir` per the Timer dir enum) | `{}` |
| 0x30 | asset.query | H->D | req | `{n: [bstr8, ...]}` (at most 64) | `{miss: [indexes into n]}` |
| 0x31 | asset.begin | H->D | req | `{x, a, len, pin?}` (single blob), or `{x, n: [bstr8, ...], len}` (pack, needs `feat` 8). `x` is chosen by the host, 1..255 | `{x, v: resume offset}` |
| 0x32 | asset.end | H->D | req | `{x}` | `{}`; for a pack `{miss: [indexes into n of blobs that failed]}`; or ERR 6 / 4 / 7 / 8 |
| 0x33 | asset.drop | H->D | ntf | `{n: [bstr8, ...]}` | |
| 0x80 | ev.key | D->H | ntf | `{p, k, e: KeyEvent, ms: heldMs, upMs, xy?}` | |
| 0x81 | ev.swipe | D->H | ntf | `{e: dir, edge, from, to}`. `e` 4 (down) with `edge` true is the home gesture (2.3): with a session the device does not navigate (`to` null) and the host shows home or returns to the app's profile; without a host the device goes to the scene's `home` locally (`to` set). `e` 3 (up) with `edge` true is the up gesture (2.3, 0.1.3): `to` is always null, the host shows the page `device.gestures.swipeUp` names | |
| 0x82 | ev.page | D->H | ntf | `{p, rev, e: PageCause}` | |
| 0x83 | ev.timer | D->H | ntf | `{x, e: 1 (done), epochMs?}` | |
| 0x84 | ev.state | D->H | ntf | `{e: DeviceMode, v: Backlight, bri}` | |
| 0x85 | ev.need | D->H | ntf | `{n?: [bstr8, ...], p?}` (asset missing or evicted; page model missing) | |
| 0x86 | ev.warn | D->H | ntf | `{e: 1 node 2 prop 3 font 4 mem 5 limit, p?, k?, i?, s?}` | |
| 0x87 | ev.drag | D->H | | reserved (`feat` 7) | |

Record layouts:

```
Page   = { p, rev, role?: 0, title?, strip?: true, tone?, n: [Key, ...] }
Key    = { k, r, ins?: 5, pl?: [a|null x4], fill?: 0x1C1F25, rad?: 28, ring?: a, pipe?: layerId,
           st?: 0, g?: 1, fire?: 0, act?, off?: 0, h?: 0, n?: [Layer, ...] }
Layer  = { i, y, r, st?: 0, ...props }          r is relative to the key rect's top-left
  img    { a, c?: tint (A8 only), opa?: 255 }
  txt    { s, f, c, al?: 1, wr?: 0, ml?: 1, src? }
  rect   { c, opa?: 255, rad?: 0, bw?: 0, bc? }
  arc    { v: 0..1000, c, tc, wd, a0?: 135, a1?: 45, an?: 0, src? }
  bar    { v: 0..1000, c, tc, rad?: 0, dir?: 0 (0 horizontal, 1 vertical), src? }
  spark  { d: bstr of samples 0..255, cap?: 32 (max 64), c, fo?: 0 }
Op     = [k, i, {props}]        set props on layer i of key k (i = 255: the key itself)
       | [k, i, {y, ...}]       add layer i if it does not exist (must carry y and r)
       | [k, i, null]           remove layer i
       spark append: [k, i, {push: bstr}]
```

DeviceInfo (reply to `sys.hello`):

```
{ fw: "0.1.0", hw: "gt4848s040", proto: [1, 0], bootId, resetReason, bootCount, safe,
  w: 480, hpx: 480, rot,
  caps: { wid: { 1: [5,154,22,43,29,44,42,11,17,39,40,41,23,13], 2: [9,8,155], 3: [7,14,8,15,32,33,16],
                 4: [8,155,29,30,31], 5: [6,8,24,25,26,27,28,16], 6: [6,8,24,29,34,16],
                 7: [35,36,37,8,38] },
          fonts: [[0,16,[[32,126],[160,255],[8211,8212],[8226,8226],[8230,8230]]],
                  [1,18,[[32,126],[160,255],[8211,8212],[8226,8226],[8230,8230]]],
                  [2,32,[[32,32],[37,37],[43,58],[176,176]]], [3,56,[[32,32],[37,37],[43,58],[176,176]]],
                  [4,112,[[48,58]]]],
          fmt: [1,2,3], enc: [0,1], trs: [0,1], fxs: [1,2,3,4,5,6,7], evs: [1,2,3,4,5,6],
          srcs: [1,2,3,16,17,18,19,20,21,22,23], feat: [1,2,3,8] },
  lim:  { msg: 32768, pageBytes: 12288, pages: 24, built: 3, keys: 25, layers: 8, txt: 96,
          timers: 8, assetStored: 262144, assetDecoded: 524288, cacheBytes: 4194304 },
  bench: { fullFrameMs, memcpyKBs, pxBudget },
  store: { total, free, count },
  scene: { themeRev, shown, pageRevs, timeValid, timerState } }
```

Codepoint range `[43,58]` is `+ , - . / 0-9 :`. **Frozen baseline**, valid for every future
firmware: layer types `{key, img, txt, rect}`, formats `{A8, RGB565}`, encoding `{raw}`,
transition `{none}`, fonts 0 and 1. A host that lowers to the baseline works with any firmware.

Stats (reply to `sys.stats`): `{upS, heapInt, heapIntMin, psram, psramMin, fpsX10, frameMsMax,
rxFrames, rxCrcErr, rxOverrun, retx, swapTimeouts, cacheUsed, largest, stackFree, pressLatMs,
baud, isrPctX10, store}`.

Worked messages:

```
ev.key  page 2, key 4, tap, held 84 ms, upMs = 123456         (20 bytes)
  CBOR  83 18 80 00 A5 01 02 02 04 0A 03 14 18 54 13 1A 00 01 E2 40
  as DATA seq=7 ack=3 FIRST|LAST rwnd=8 (D->H):
  hdr   10 83 07 03 14 00        crc32 0x6162F0B8
  wire  00 06 10 83 07 03 14 04 83 18 80 0D A5 01 02 02 04 0A 03 14 18 54 13 1A 08 01 E2 40
        B8 F0 62 61 00                                            (33 bytes, 0.7 ms at 500000)

page.patch  page 2: key 4 layer 2 value = 370; key 4 layer 3 text = "37%"   (26 bytes)
  CBOR  83 18 22 00 A2 01 02 0D 82 83 04 02 A1 06 19 01 72 83 04 03 A1 07 63 33 37 25
  as DATA seq=3 ack=8 FIRST|LAST rwnd=4 (H->D):
  hdr   10 43 03 08 1A 00        crc32 0x2E3C90BF
  wire  00 06 10 43 03 08 1A 04 83 18 22 1B A2 01 02 0D 82 83 04 02 A1 06 19 01 72 83 04 03
        A1 07 63 33 37 25 BF 90 3C 2E 00                          (39 bytes)

fx  page 2, key 4, ok, 220 ms
  CBOR  83 18 26 00 A4 01 02 02 04 0A 01 14 18 DC

sys.hello  id 1, host "streamyd/0.1.0", epochMs 1795867200000, tzMin -180, live
  CBOR  83 10 01 A4 18 31 6E 73 74 72 65 61 6D 79 64 2F 30 2E 31 2E 30 18 32 1B 00 00 01 A2
        22 06 CA 00 18 33 38 B3 0A 01

OK reply to id 9, empty body                 83 01 09 A0
ERR to id 9, unknown type 0x7F               83 02 09 A2 18 88 01 18 89 18 7F
```

### 1.7 Asset transfer

```
H -> D  asset.query { n: [ids] }                      -> { miss: [indexes] }
for each missing blob (or pack of small blobs), the host picks a free x (1..255) and sends,
back to back, WITHOUT waiting for any reply:
  H -> D  asset.begin { x, a: id, len: blobBytes }    -> { x, v: 0 }  (replied at once)
  H -> D  bulk DATA frames, payload = u8 x | blob bytes, in order
  H -> D  asset.end { x }                             -> {}  (after SHA-256 verify + inflate)
```

The host chooses the transfer id, so no round trip sits between `begin`, the bulk frames and
`end`; replies are matched to their requests by `id` whenever they arrive. The ARQ delivers
`begin`, the bulk frames and `end` in order, so the device always sees `begin` first.

- Device side: the `link` task handles `asset.begin` itself, in arrival order, with no queue hop:
  it reserves a staging slot, answers at once, and from then on appends bulk frames to that slot.
  `asset.end` goes from the `link` task to `asset_q`; the `asset` task hashes, inflates, inserts
  into the cache and sends the reply. Neither message goes through `ui_q` or the `ui` task, so a
  35 ms render cannot delay them.
- Staging: two small slots of 65,536 B plus one large slot of 262,144 B (for blobs above
  65,536 B). A blob takes the smallest slot that fits; while one slot is being hashed and inflated
  the next blob streams into the other. `asset.begin` with no free fitting slot: ERR 5 (busy), and
  the host retries after the next `rwnd` reopening. `rwnd` is forced to 0 only while every fitting
  slot is full.
- **Pack.** With `feat` 8 the host batches small blobs (each under 4 KB, at most 16 and 48 KB per
  pack) into one transfer: `asset.begin { x, n: [ids], len }`, bulk payload =
  `(u16 blobLen | blob)*` in the order of `n`, then `asset.end`. The device verifies every blob
  against its own id; the reply to `asset.end` is `{}` or `{ miss: [indexes of failed blobs] }`,
  and the host retries only those. A pack costs one `begin` and one `end` for all of its blobs.
- The device verifies `SHA-256(blob)[0..8] == a` before the asset becomes visible. Mismatch: ERR 6,
  nothing is kept. The host retries twice, then reports the key as failed.
- `v` (resume offset) is always 0 in v1; hosts must honour a non-zero value.
- Lifecycle: a HELLO with a new nonce aborts every open transfer and frees all staging slots
  (so a killed daemon never leaves the device busy). A transfer that sees no bulk frame and no
  `asset.end` for 5 s expires and frees its slot; the next message that names its `x` gets ERR 10
  (timeout). An `asset.begin` for an `x` that is already open restarts that transfer.

Host request timeouts (measured from the moment the request is handed to the link; the ARQ
already guarantees delivery, so a timeout means the device is busy or hung):

| Request | Timeout | On timeout |
|---|---|---|
| default (`sys.*`, `theme.set`, `scene.set`, `page.patch` with id, `page.show`, `timer.set`) | 2 s | Retry once with a new id; a second timeout drops to HUNT |
| `asset.query`, `asset.begin` | 2 s | Restart the transfer once, then fail the assets |
| `asset.end` (SHA + inflate) | 10 s | Restart the transfer once, then fail the assets |
| `page.put` | 5 s | Retry once, then mark the page failed and show its flat fallback |

ERR 10 is raised by the device only for an expired transfer; every other timeout is synthesised
by the host.

Worked example (2x2 A8, raw):

```
blob    53 59 41 31 01 00 02 00 02 00 00 00 04 00 00 00 00 55 AA FF        (20 bytes)
sha256  288865814e580cc7600d5031e0b4e2f4814d659bd662a3897dc457619be5fede
id      28 88 65 81 4E 58 0C C7
asset.begin id 12   83 18 31 0C A3 09 48 28 88 65 81 4E 58 0C C7 12 01 18 85 14   (x = 1, len = 20)
bulk DATA seq=4 ack=8 BULK|FIRST|LAST rwnd=4, xfer 1:
  hdr   10 47 04 08 15 00        crc32 0x51DFE59C
  wire  00 06 10 47 04 08 15 07 01 53 59 41 31 01 02 02 02 02 01 01 02 04 01 01 01 08 55 AA FF
        9C E5 DF 51 00
asset.end id 13     83 18 32 0D A1 12 01
```

### 1.8 Session bring-up and reconcile (host)

```
1. HUNT -> HELLO / HELLO_ACK -> NEGOTIATE -> UP
2. sys.hello -> DeviceInfo. Compare bootId with the last session.
3. theme.set if themeRev differs. sys.set { bri, dimAfterS, dimBri, sleepAfterS, goneMs, rot }
   from `device` config, always (cheap, and the device's NVS may be stale): percentages become
   0..255 as `round(p * 2.55)` (`brightness` -> `bri`, `dimTo` -> `dimBri`), seconds stay seconds
   (`goneAfterSec` * 1000 -> `goneMs`).
4. For the page to show first, then the offline and lock pages, then every other page of the
   active profile, then the first page of each other profile, within the residency rule of 4.6
   (at most `lim.pages - 2` resident):
     skip if pageRevs has the same rev; else asset.query -> uploads -> page.put
   The page to show has its assets verified (asset.query of every id) and uploaded before its
   page.put and page.show; the others upload their assets only while they fit in the device
   cache next to the warm pages (2.4 Host residency), otherwise they get the model alone.
5. page.drop for pages the host no longer wants. scene.set { order, home, offline, lock, persist: true }
   with `order` = the active profile's pages.
6. page.show if `shown` differs from the wanted page. timer.set for timers the host owns when the
   device rebooted; otherwise the device's timerState is the truth.
```

Outbound queue priorities: P0 control (`fx`, `page.patch`, `page.show`, `sys.*`; patches coalesce
latest-wins per `(page, key, layer, prop)` in 33 ms ticks), P1 assets of the visible page,
P2 assets of other pages.

Cost model `[E, M7]`: `time = bytes / goodput + n_assets * o + R`, with goodput the window-1
figure (0.87 x the 1.3 table: 9.5, 42.8 and 85.6 KB/s at 115200, 500000, 1000000), `o` the
residual per-asset cost and `R` one final request round trip. Because the transfer id is chosen by
the host and `begin`, bulk and `end` are sent back to back (1.7), no round trip is paid per asset;
`o` is only the two small control frames plus the occasional stall when both small staging slots are
busy, planned at **10 ms per asset** (a pack pays it once per pack). `R` is planned at **30 ms**
(one `asset.end` or `page.put` reply, which can wait behind a render of 35 ms or more). Both
constants are replaced by measured values at M7.

| Item | Bytes (assets) | 115200 | 500000 | 1000000 |
|---|---|---|---|---|
| Tap event | 33 | 2.9 ms | 0.7 ms | 0.3 ms |
| Live patch (two props) | 39 | 3.4 ms | 0.8 ms | 0.4 ms |
| `page.put`, 9 keys, 3 layers each | about 900 | 95 ms | 21 ms | 11 ms |
| Line-icon key (icon ink 0.7 KB + label ink 0.8 KB) | 1.5 KB (2) | 180 ms | 55 ms | 38 ms |
| App-icon ink, 88 px RGB565A8 deflated (nine real icons measured 2.2-5.2 KB) | 2-6 KB (1) | 0.22-0.64 s | 0.06-0.15 s | 33-80 ms |
| Plate variant, 160x151 dithered RGB565 deflated (a synthetic one measured 0.9 KB) | 1-3 KB (1) | 0.11-0.33 s | 33-80 ms | 22-45 ms |
| Cold 3x3 page, line icons, plates already cached | 14.4 KB (18) | 1.7 s | 0.55 s | 0.38 s |
| Cold 3x3 page, app icons + labels, plates cached | 25-61 KB (18) | 2.8-6.6 s | 0.8-1.6 s | 0.5-0.9 s |
| Warm reconnect (same bootId or flash cache) | under 1.5 KB (0) | 190 ms | 65 ms | 48 ms |

A cold 3x3 page needs about 20 assets (about 18 inks plus plates), so the per-asset term matters;
sending the small ones as packs removes most of it.

Degradation ladder for a slow link, applied by the host in order: (1) step down the baud ladder;
(2) plates fall back to the flat native rect until their assets land (keys are never blank);
(3) at 230400 and below, app icons are sent as a mono A8 silhouette first and upgraded to colour
from the P2 queue.

---

## 2. Scene and widget model

### 2.1 Addressing

| Object | Address | Limits |
|---|---|---|
| Page | `p`, host-assigned u16, 1..65535 | 24 page models resident, 3 with built LVGL trees (LRU) |
| Key | `(p, k)`, `k` 0..254 | 25 per page; a `page.put` is at most 12,288 B (`lim.pageBytes`, ERR 8) |
| Layer | `(p, k, i)`, `i` 0..254; `i = 255` addresses the key | 8 per key; z-order = position in `n` |
| Asset | 8-byte content hash | Stored blob at most 262,144 B; decoded at most 524,288 B |
| Timer | `x` 0..7 | Device-local, survives host loss |
| Swipe ring | `scene.set.order`, at most 16 pages | |

- **Id assignment (host).** `p` is a stable 16-bit hash of the string `<profileId>/<pageId>`
  (FNV-1a 32 folded by XOR of its halves; 0 and 0xFF00..0xFFFF are reserved, the latter for
  daemon-generated pages such as the confirm overlay). A collision, or a reserved result, takes the
  next free id. The resulting table `"<profileId>/<pageId>" -> p` is persisted in
  `state/link.json` and an assigned id is never changed, so persisted pages and `pageRevs`
  survive a daemon restart. `k` is the index of the key in the page's `keys` array, and
  `KeyDef.id` defaults to `k<index>`. The daemon keeps a `(p, k) -> KeyRuntime` map and resolves
  every `ev.key` through it; an event for an unknown `(p, k)` is logged and dropped.
- Coordinates are logical pixels, origin top-left, **before rotation**. The device rotates in the
  flush copy; neither LVGL nor the host ever sees rotated coordinates.
- A key's `r` is its **cell** (the bleed tile, including half of each gutter). The grid is fully
  tiled by cells. The visible body is `r` inset by `ins`. Layer rects are relative to the cell.
- The host computes every rect. The firmware has no grid, no layout and no notion of spans.
- `page.rev` = FNV-1a 32 (offset 0x811C9DC5, prime 0x01000193) over the CBOR of the Page with
  `rev` removed. A `page.put` with the rev the device already holds is a no-op (no redraw).
- `key.h` (face hash) = FNV-1a 32 over the key's `pl`, `pipe`, `st` and every layer's CBOR.
  The cascade uses it to recognise keys that do not change between two pages.
- A model evicted to stay under 24 pages produces `ev.need {p}` when it is next asked for.

### 2.2 Key rendering on the device

LVGL object tree per built key (no layers, no masks, no transforms):

```
cell container (r, no style)
  plate    lv_image, opaque RGB565 asset for the current state    | fallback: rect `fill`, radius `rad`, inset `ins`
  content  container, translate_y = pressDy while pressed
    layer 0..n   img / txt / rect / arc / bar / spark
  ring     lv_image (A8, tinted), created only while an fx runs   | fallback: border, radius `rad`
```

State to plate selection, first match wins:

| Condition | Plate | Content |
|---|---|---|
| Pressed | `pl[1]`, else `pl[0]` recoloured 18% toward black | `translate_y = pressDy` (live layers move with the ink) |
| `off = 0` (ghost) and device mode is gone / offline / hostSleep / hostLock, or `disabled` | `pl[3]`, else `pl[0]` recoloured 60% toward `bg` | each layer drawn at `ghostOpa` through its own `image_opa` / `text_opa` / `arc_opa` (never a parent opacity) |
| `active` | `pl[2]`, else `pl[0]` | pipe layer at opacity 255 |
| otherwise | `pl[0]` | pipe layer at opacity 77 (30%) |

Ghosting is derived from `off` alone (no `needsHost` bit exists): `off = 0` ghosts the key in the
modes above, `off = 1` leaves it unchanged (it keeps working, including local actions), `off = 2`
hides it. The host sets `off = 1` for keys whose action is device-local (`core.nav`,
`core.brightness`, timers) and `off = 0` otherwise, unless the config says otherwise.

`busy`: the pipe layer becomes a 20 px scanner sweeping inside the pipe rect at 12 px per frame.

Layer types:

| Type | Draws | Notes |
|---|---|---|
| img | Asset at its exact size at `r.x, r.y` (no scaling) | A8 is recoloured with `c`; RGB565A8 is blended with its own alpha; RGB565 is an opaque blit |
| txt | Text in a device font, vertically centred in `r` | `wr`: clip, dots, or wrap up to `ml` lines. `src` binds it to the clock or a timer |
| rect | Filled rounded rect, optional border | Pills, dots, dividers, the light pipe |
| arc | Arc from `a0` to `a1`, value 0..1000, round caps | `an` animates value changes; `src` binds to a timer fraction |
| bar | Bar, value 0..1000 | |
| spark | 2 px polyline over the newest `cap` samples (the device keeps 64), stretched across `r` like the simulator: x = 1 + i (w - 2) / (n - 1), y = h - 2 - v / 255 (h - 4); with `fo` > 0 the area under it is filled to the bottom edge at `fo` opacity | `push` appends without resending history. Advertised in caps from 0.1.1 (`wid` 7); without it the host rasterises the sparkline to an ink |

Local sources (the only device-side "logic", all domain-free), each bound with
`src = [srcId, fmt]` (enums in 1.6): `time` (wall clock; `fmt` is a `strftime` string from the set
`%H %M %S %I %p %a %d %b %m %y %Y %e %j` plus literal characters), `link` (DeviceMode; `fmt` 1 =
lower-case mode name), `brightness` (`fmt` `[3, unit]`: `80%` or raw `204`), `timer 0..7`
(countdown or stopwatch, `fmt` 1 `m:ss`, 2 `h:mm:ss`, 3 `mm`; fires `done` once: optional `fx`,
optional local `nav`, and `ev.timer`). Bound `txt` layers update at 1 Hz, bound arcs and bars at
4 Hz. A bound `txt` must use a font that covers every character its source can emit; the host
guarantees this (4.5, Clock) and the device otherwise skips the missing glyphs and reports
`ev.warn {e: 3}`.

RGB565 blending is **normative** so the simulator can be bit-exact for img layers. It is LVGL
9.6.0's `lv_color_16_16_mix(fg, bg, mix)`:

```c
if (mix == 255) return fg;  if (mix == 0) return bg;  if (fg == bg) return fg;
mix = (mix + 4) >> 3;                                   /* 0..32 */
uint32_t b = (bg | ((uint32_t)bg << 16)) & 0x07E0F81F;
uint32_t f = (fg | ((uint32_t)fg << 16)) & 0x07E0F81F;
uint32_t o = ((((f - b) * mix) >> 5) + b) & 0x07E0F81F;
return (uint16_t)((o >> 16) | o);
```

Colour to RGB565: `((r >> 3) << 11) | ((g >> 2) << 5) | (b >> 3)`.

### 2.3 Input and gestures (device, pure C, host-tested)

| Rule | Value |
|---|---|
| Press visual | Always in the first frame after touch-down, independent of the host and of `fire` |
| `fire = 0` (default) | `tap` is emitted on release if the finger stayed within 12 px of the down point, no `long` fired, and no swipe was recognised |
| `fire = 1` | `tap` is emitted at touch-down. The host sets this only for keys marked `trigger: down` in config |
| Gesture mask `g` | The host derives `g` from the key's handlers: bit0 tap if the key has an `on.tap` (or a tile `on.tap`) or has no handler at all (default 1), bit1 long for `on.long`, bit2 double for `on.double`, bits 3 / 4 for `down` / `up` handlers. The device emits `long`, `double`, `down` and `up` **only** when their bit is set |
| Long press | 450 ms within the 12 px slop, only for keys with bit1: emit `long` (once); the release then emits no `tap`. Without bit1 the key simply taps on release however long it was held |
| Double tap | Only for keys with gesture bit 2. Window 280 ms; the first `tap` is held back for that window. Other keys never wait |
| `down` / `up` | Emitted only for keys with gesture bits 3 / 4 (push-to-talk) |
| Swipe | Horizontal travel above 40 px with `\|dx\| > 2\|dy\|` within 350 ms: cancel the key (`cancel` if `down` was emitted), move to the ring neighbour locally with a cascade, emit `ev.swipe` and `ev.page` |
| Edge flag | Swipe whose down point was within 24 px of a screen edge |
| Home gesture | `homeGesture` 1 (default): down point at y < 28 (the status strip, in page coordinates, so the physical top of the image at rotation 180 too), then dy >= 48 px with dy > 2\|dx\| within 400 ms: cancel the key like a swipe, emit `ev.swipe {e: 4, edge: true}`. A tap there still taps a key under it (a page without the strip). A downward drag that starts lower is not a gesture: as before, the key releases with no tap and no event. Constants in `sy_gesture.h`; `homeGesture` 0 turns it off |
| Up gesture | `swipeUp` 1 (default 0, firmware 0.1.3): down point at y >= 448 (the bottom 32 px, which has keys), then 48 px or more up with \|dy\| > 2\|dx\| within 400 ms: cancel the key like a swipe, emit `ev.swipe {e: 3, edge: true, to: null}`. The device never navigates on it: the target is host configuration (`device.gestures.swipeUp: { profile, page? }`, absent or `off` = off), so without a host nothing happens. The host shows that page as a manual visit; the same gesture while it is still on screen returns to the page it came from, or toasts the page's name when there is nothing to return to. A tap or a horizontal swipe in the band is unchanged |
| Minimum pressed time | A press stays visible for at least `holdMs` (80 ms) even if released sooner |
| Local action | `act` runs on the device at the same moment `tap` is emitted; the event is still sent |
| Ghost key tapped | `fx deny` locally, toast "Host away", event **not** sent, nothing queued |
| Wake guard | The touch that wakes a dimmed or sleeping screen is swallowed entirely |

GT911 sampling: every 10 ms read status 0x814E. Bit 7 set with count 0 is a **definitive release**
(emit `up` processing at once, no debounce). Bit 7 set with count >= 1: read point 1 at 0x814F,
clamp to 0..479, apply rotation. Bit 7 clear ("not ready"): keep the last state; only after 5
consecutive not-ready polls (50 ms) is the finger treated as lifted. Write 0 to 0x814E after every
read with bit 7 set.

Touch-to-photon budget `[E, M6]`: poll up to 10 ms + ui loop up to 5 ms + one-key redraw about
5 ms + wait for the bounce wrap up to 26.5 ms + scan-out to the key's rows up to 26.5 ms =
**worst case about 73 ms, typical about 40 ms**. The ui loop applies touch and press state before
it drains host ops, host ops are capped at 4 ms per loop, and inflate never runs on the ui task.
`pressLatMs` in Stats reports the measured touch-sample-to-swap time.

### 2.4 Assets

Blob layout (what is hashed, transferred and stored):

| Offset | Size | Field | Value |
|---|---|---|---|
| 0 | 4 | magic | `53 59 41 31` ("SYA1") |
| 4 | 1 | fmt | 1 A8, 2 RGB565, 3 RGB565A8 |
| 5 | 1 | enc | 0 raw, 1 deflate |
| 6 | 2 | w | px |
| 8 | 2 | h | px |
| 10 | 2 | flags | bit0 dithered (informational); rest 0 |
| 12 | 4 | rawLen | Decoded bytes: `w*h` (A8), `w*h*2` (RGB565), `w*h*3` (RGB565A8) |
| 16 | ... | payload | Raw pixels or a raw deflate stream |

- A8: one coverage byte per pixel, row-major. RGB565: little-endian words, row-major.
  RGB565A8: the full RGB565 plane, then the full A8 plane (LVGL's `LV_COLOR_FORMAT_RGB565A8`),
  straight (non-premultiplied) alpha.
- **Asset id = first 8 bytes of SHA-256 over the whole blob.**
- Host encoder: `zlib.deflateRawSync(pixels, { level: 9, memLevel: 9 })`; keep raw if deflate is not
  smaller. Blobs are cached on disk at `~/.config/streamy/.streamy/cache/assets/<16 hex>`, keyed by
  a render-input hash, so ids are stable across runs and Skia or zlib upgrades cost one re-upload.
- RGB888 to RGB565 conversion on the host uses a 4x4 ordered (Bayer) dither for every opaque
  pixel; the plate gradients span only 2-4 native levels per channel and band without it.
- Device decode: `tinfl_decompress` from ROM with `TINFL_FLAG_USING_NON_WRAPPING_OUTPUT_BUF`,
  output straight into the cache buffer (no 32 KiB window). The `tinfl_decompressor` (about 11 KB)
  is allocated in PSRAM. Fallback if the ROM symbol misbehaves: vendored miniz `tinfl.c` (MIT).
  Decode runs on the `asset` task, never on `ui` or `link`. LVGL never decodes anything.

Device stores:

| Store | Where | Size | Policy |
|---|---|---|---|
| Staging | PSRAM, allocated once at boot: 2 x 65,536 B + 1 x 262,144 B | 393,216 B | A slot is released once its blob is decoded (and written to flash when persistence is on); the next blob streams into the other slot meanwhile (1.7) |
| Decoded cache | PSRAM arena carved once at boot (a dedicated `multi_heap` TLSF pool, not the general heap), `lv_image_dsc_t` + pixels | 4,194,304 B (0.1.1; 3,145,728 B in 0.1.0) | Entries referenced by a built page are **pinned**. Eviction by scene rank, then LRU: (1) entries no resident page model references (replaced inks, dropped pages), (2) entries of resident pages, least recently shown page first, (3) entries committed in the last 8 s (an upload for a page about to come), never (4) an entry the page on screen references. The `ui` task re-ranks after every page.put / patch / drop / show and asset arrival. `asset.drop` frees an unpinned entry at once (a pinned or on-screen one is demoted to rank 0). Index: 512 slots behind a 256-bucket hash on the first id byte |
| Flash store (M8) | LittleFS partition `store`, 9.625 MiB, file `/a/<first byte hex>/<16 hex>` holding the blob as received | about 2,460 blocks of 4 KiB | Write to `/a/tmp.<xfer>`, fsync, rename. Evict least-recently-used when free space is below 10%, never an asset referenced by a persisted page |

Allocating staging and the cache arena once means fragmentation of the general PSRAM heap can
never starve a 262,144 B transfer, and a fragmented cache arena can only cost cache hits.
`largest` in Stats reports the largest free block of both heaps.

Plate budget. A 3x3 plate decodes to 160 x 151 x 2 = 48,320 B, and a page that uses 9 tones with
4 states each would pin 36 plates (1.74 MB); three built pages could pin more than the whole
cache. The host therefore budgets **decoded plate bytes per built page at
`cacheBytes / (built + 1)` = 786,432 B** (about 16 plates). Over budget, it drops plates in this
order: `pl[1]`, then `pl[3]`, then `pl[2]` (the device derives pressed as `pl[0]` 18% darker and
ghost as `pl[0]` 60% toward `bg`, so no key loses a state), and it quantises tones per page (at
most 4 distinct tones per page get plates; the rest share the nearest tone's plate).
If a build still cannot place an asset (no free arena block after evicting every unpinned entry),
the key shows its flat fallback plate or skips the ink, the device reports `ev.warn {e: 4}` once
per page, and nothing crashes and no ERR 4 is returned for an unpinned asset.

Lookup order when a page is built: decoded cache, then flash (the `asset` task loads and inflates;
the key shows its fallback until `ASSET_READY`), then `ev.need` to the host.

Every show (host `page.show`, swipe or local nav) reports what the cache lacks at once as
`ev.need {n: [ids]}` (at most 7 ids per event, several events if needed); keys draw their flat
fallback until each asset lands and `asset_ready` rebuilds them. The host answers by uploading
those assets for the shown page; it does not re-put the page.

Host residency (`packages/core/src/residency.ts`). The host renders every asset, so it knows each
decoded size, and the device reports `lim.cacheBytes`. It keeps a list of "warm" pages, most
recently shown first, whose assets together (shared plates counted once, glass plates in full)
fit in 85% of `cacheBytes` (the rest absorbs arena overhead and fragmentation). Before a page is
shown it becomes the first warm page: pages that no longer fit go cold, least recently shown
first, every asset no warm page references is freed with `asset.drop`, and the page's assets are
checked with `asset.query` (believed present or not) and the missing ones uploaded; only then
does `page.show` go out. A cold page still gets its model (`page.put`), never its assets, so a
tile ticking on a page nobody looks at never churns the cache. A page whose model is dropped
(outside the active profile's resident set) keeps its assets warm while they fit.

### 2.5 Persistence and the offline scene

`scene.set {persist: true}` makes the `store` task write, each as temp + rename:

```
/s/theme.cbor     body of the last theme.set
/s/scene.cbor     body of the last scene.set
/s/p<pid>.cbor    body of page.put for: home, offline, lock, and the page currently shown (at most 4)
/s/set.cbor       brightness, idle timings, goneMs, rotation (mirrors NVS for restore without a host)
```

Boot without a host: mount, read `/s/*`, build `home` (or the last shown page), present it in mode
`restore`. Target: first frame within 1.0 s of power-on and inks within 1.5 s `[E, M8]`
(budget: ROM + bootloader 0.15 s, XIP copy of about 1.2 MB 0.25 s, ST7701S delays 0.26 s, mount
and scene load 0.2 s, inflate of one page 0.3 s; `SPIRAM_MEMTEST` is off).
With an empty store the device shows a compiled-in "Waiting for host on USB" screen.

Device mode machine (drives the strip's link dot, key ghosting and page choice):

| Mode | Entered when | Behaviour |
|---|---|---|
| restore | Boot, persisted scene shown, no session yet | Link dot hollow. After 6 s without a session: gone |
| live | Session up and a valid frame within 3 s | Normal |
| stale | 3 s without a valid frame | Link dot amber. Nothing else changes |
| gone | 6 s without a valid frame (fixed), or `sys.host {bye}` | Keys with `off = 0` ghost in place; keys with `off = 1` and local actions keep working; `off = 2` keys disappear. Caption "Disconnected" |
| offline | `now - lastRx >= goneMs` (default 20,000, always measured from the last valid frame, so 14 s after gone; the host never sends less than 10,000) | Cascade to the offline page, backlight to `dimBri`. The idle clock drifts up to 12 px per minute |
| hostSleep | `sys.host {sleep}` | Offline page at once, caption from `s` (default "Host asleep"); backlight off after `sleepAfterS` unless a timer runs |
| hostLock | `sys.host {lock}` | Lock page, caption "Locked" |
| safe | Three early crashes in a row | Link alive, one text screen, no store mount, no scene |

- Timers that finish while the host is away are kept in `timerState` with `doneEpochMs` and
  reported in the next `sys.hello` reply.
- `sys.host {busy}` (the daemon's main thread is stalled, see 4.3) only turns the link dot amber.
- On a new session the device returns to `live` and stays on its current page until the host's
  `page.show`.
- Idle: no touch for `dimAfterS` (120): backlight to `dimBri` over 600 ms. No touch for
  `sleepAfterS` (1800): off over 1 s. Both are suppressed while a timer runs on a visible key.

---

## 3. Firmware

ESP-IDF v5.5.6, target `esp32s3`, C11 (C++ not needed), LVGL 9.6.0. All code is original.
Nothing is copied from espdesktop's GPL-derived components; pins, timings and register values are
facts from `.re/findings/hardware.md` and are re-expressed in our own code.

### 3.1 Directory tree

```
firmware/
  CMakeLists.txt                 project(streamy)
  sdkconfig.defaults             section 3.8
  partitions.csv                 section 3.9
  dependencies.lock              committed
  main/
    app_main.c                   boot sequence (section 3.4)
    idf_component.yml            lvgl/lvgl "9.6.0", espressif/esp_lcd_st7701 "2.0.3",
                                 espressif/esp_lcd_panel_io_additions "1.0.1" (the versions the probe
                                 build resolved), joltwallet/littlefs (added and pinned at M8)
    Kconfig.projbuild            SY_PRESENT_MODE (P1 | P2), SY_ROTATION_DEFAULT, SY_DEV_BUILD,
                                 SY_RESET_HOP (default y until M3 confirms by eye that it is not
                                 needed), SY_RESET_HOP_IN_BOOTLOADER, SY_TOUCH_I2C_HZ
  components/
    sy_board/     ESP only   pins.h st7701_init.c panel.c gt911.c backlight.c reset_guard.c
    sy_display/   ESP only   flush.c frame_sync.c lv_mem_psram.c fbcrc.c testpattern.c bench.c
    sy_link/      portable   cobs.c crc32.c frame.c arq.c baud.c        + ESP: port_uart.c log_hook.c console.c
    sy_proto/     portable   include/sy_proto_gen.h (generated) cbor_rd.c cbor_wr.c decode.c encode.c
    sy_assets/    mixed      blob.c cache.c (portable)                  + ESP: inflate_rom.c hash.c store_fs.c
    sy_scene/     portable   model.c patch.c sources.c mode.c           (no LVGL, no IDF)
    sy_ui/        portable   build.c key.c layers.c strip.c overlay.c transition.c fx.c   (LVGL only)
    sy_input/     portable   gesture.c                                  (pure C)
    sy_fonts/     generated  ui16.c ui18.c num32.c num56.c num112.c
  bootloader_components/
    sy_boothook/  optional   early deep-sleep hop (only if SY_RESET_HOP_IN_BOOTLOADER, see 3.4)
  host_test/      macOS CMake project: portable components + LVGL 9.6.0 + memory framebuffer; ctest
  tools/          gen_fonts.sh size_gate.py sdkconfig_gate.py flash.sh
```

"Portable" components include no IDF header and build on macOS for `host_test`. CBOR is our own
300-line reader/writer for the subset in 1.6; no TinyCBOR dependency. `cbor_rd.c` caps nesting
depth at 8 (the deepest legal host-to-device item is a layer `r` rect: message array 1, body map 2,
`n` 3, key map 4, `n` 5, layer map 6, `r` 7) and answers ERR 3 beyond it, which bounds the `ui`
task's stack use during a page decode.

### 3.2 Component contracts

```c
/* sy_board.h */
esp_err_t sy_board_reset_guard(void);            /* may not return: deep-sleep hop */
bool      sy_board_safe_mode(void);
esp_err_t sy_board_backlight_init(void);
void      sy_board_backlight_set(uint8_t level, uint16_t fade_ms);   /* 0..255, gamma 2.2 */
esp_err_t sy_board_panel_init(esp_lcd_panel_handle_t *panel, void **fb0, void **fb1);
esp_err_t sy_board_touch_init(void);             /* probes 0x5D then 0x14; 400 kHz then 100 kHz */
typedef enum { SY_TOUCH_DOWN, SY_TOUCH_UP, SY_TOUCH_NOT_READY, SY_TOUCH_ERROR } sy_touch_status_t;
sy_touch_status_t sy_board_touch_read(int16_t *x, int16_t *y);       /* raw panel coordinates */

/* sy_display.h */
esp_err_t sy_display_start(esp_lcd_panel_handle_t panel, void *fb0, void *fb1, uint16_t rotation);
void      sy_display_set_rotation(uint16_t deg);
uint32_t  sy_display_fb_crc(int x, int y, int w, int h);   /* logical coordinates, front buffer */
void      sy_display_bench(sy_bench_t *out);
void      sy_display_stats(sy_display_stats_t *out);       /* fps, frame ms, swap timeouts, press latency */

/* sy_link.h: pure state machine, no I/O inside (same shape as the TS reducer) */
typedef struct sy_link sy_link_t;
void   sy_link_init(sy_link_t *l, const sy_link_cfg_t *cfg);
void   sy_link_rx(sy_link_t *l, const uint8_t *bytes, size_t n, uint32_t now_ms);
void   sy_link_tick(sy_link_t *l, uint32_t now_ms);
bool   sy_link_send(sy_link_t *l, uint8_t channel, const uint8_t *msg, size_t n);  /* false = queue full */
size_t sy_link_tx_take(sy_link_t *l, uint8_t *out, size_t cap);     /* bytes ready for the UART */
bool   sy_link_poll(sy_link_t *l, sy_link_event_t *ev);  /* MESSAGE, BULK, UP, DOWN, SET_BAUD, TEXT_CMD */

/* sy_scene.h: model only */
sy_err_t sy_scene_apply(sy_scene_t *s, uint8_t type, const uint8_t *body, size_t n, sy_reply_t *reply);
void     sy_scene_touch(sy_scene_t *s, const sy_touch_sample_t *t, uint32_t now_ms);
void     sy_scene_tick(sy_scene_t *s, uint32_t now_ms, int64_t epoch_ms);
bool     sy_scene_next_effect(sy_scene_t *s, sy_effect_t *e);   /* REBUILD_KEY, SHOW_PAGE, SET_PLATE, EMIT, ... */

/* sy_ui.h: the only code that calls LVGL */
void sy_ui_init(lv_display_t *disp, sy_scene_t *scene);
void sy_ui_run_effects(void);
```

`sy_scene` is a pure reducer: messages, touch samples and ticks in; effects out. `sy_ui` turns
effects into LVGL calls. The split is what lets `host_test` and the TS simulator share
event-script fixtures (section 7.3).

### 3.3 Tasks

| Task | Core | Prio | Stack | Role |
|---|---|---|---|---|
| `main` | 0 | 1 | 8,192 | Boot sequence. Creates the RGB panel here so the bounce ISR is on **core 0**. Exits after start-up |
| `ui` | 1 | 5 | 12,288 | Sole owner of LVGL (`LV_OS_NONE`, no mutex). Loop: touch poll (10 ms) -> gesture -> press state -> drain `ui_q` (at most 8 ops or 4 ms) -> `sy_scene_tick` -> effects -> `lv_timer_handler()` -> sleep at most 5 ms |
| `link` | 1 | 8 | 6,144 | Calls `uart_driver_install` itself so the UART ISR is on **core 1**, away from the bounce ISR. UART events -> `sy_link_rx` -> route: scene control messages to `ui_q`; `asset.begin` handled inline (slot reservation and reply); `asset.end` to `asset_q`; bulk chunks memcpy'd into staging; ACK/baud handled locally. Never calls LVGL |
| `asset` | 0 | 4 | 8,192 | SHA-256 (hardware) over a staging slot, header check, inflate into the cache, send the `asset.end` reply, post `ASSET_READY` to `ui_q`; loads from flash on request |
| `store` | 0 | 2 | 8,192 | LittleFS and NVS writes, scene persistence, eviction (from M8). The tightest stack: LittleFS, VFS, newlib file calls and `esp_flash` all run here |

- Queues: `ui_q` depth 32 of `{ uint8_t kind; uint8_t flags; uint16_t req_id; uint32_t len;
  uint8_t *body; }` (body in PSRAM, ownership moves to `ui`) **plus a byte counter** (sum of
  `len` of queued entries). Admission is by bytes: the `link` task refuses a message with ERR 5
  (busy) when `queuedBytes + len > 65,536` (the "ui inbox" line of 3.7, so the worst case really is
  65,536 B and not 32 x 32,768 B), and forces `rwnd` to 0 while `queuedBytes > 32,768` or fewer
  than 2 slots are free. `asset_q` depth 4; `store_q` depth 8.
- Stack high-water marks of all five tasks are in Stats (`stackFree`); the 30-minute soak gate
  needs at least 25% of every stack free (3.7).
- Replies and events: `ui` and `asset` call `sy_link_send()` under the link mutex.
- UART: `uart_driver_install(UART_NUM_0, 16384, 8192, 32, &evq, ESP_INTR_FLAG_IRAM)`,
  `uart_set_rx_full_threshold(UART_NUM_0, 48)` (default is 120 of 128; at 2 Mbaud that leaves
  40 us, with 48 it leaves 400 us),
  `uart_set_rx_timeout(UART_NUM_0, 2)`. RX overruns are counted from `UART_FIFO_OVF` /
  `UART_BUFFER_FULL` events into `rxOverrun`.
- Task WDT 10 s on `ui` and `link`.
- The bounce ISR copies 19,200 B from PSRAM every 1.04 ms (17.4 MB/s). Estimated share of core 0:
  40-50% `[E, B11]`. It is measured from the core-0 idle counter and reported as `isrPctX10`.
  **Until it is measured, every core-0 estimate in this file (inflate, hash, flash) is to be
  doubled when planning.**

### 3.4 Boot and reset handling

```
app_main (core 0):
 1. sy_board_reset_guard()
      reason = esp_reset_reason()
      RTC_NOINIT: magic, boot_count, crash_count, hop_pending, orig_reason, last_uptime_s
      if CONFIG_SY_RESET_HOP and reason not in { POWERON, EXT, DEEPSLEEP, BROWNOUT }:
                                                       /* SW, PANIC, INT_WDT, TASK_WDT, WDT, USB, JTAG */
          orig_reason = reason; hop_pending = 1
          if reason in { PANIC, INT_WDT, TASK_WDT, WDT } and last_uptime_s < 10: crash_count++
          esp_sleep_enable_timer_wakeup(100000); esp_deep_sleep_start();
      if crash_count >= 3: safe mode (link + one text screen; no store mount, no scene restore)
      crash_count is cleared after 10 s of healthy uptime
 2. Clear USB_SERIAL_JTAG pad enable (GPIO19 = touch SDA, GPIO20 = LCD G1). Console secondary is NONE.
 3. Backlight: LEDC GPIO38, 150 Hz, 14 bit, duty 0.
 4. NVS init (namespace "streamy": bri, rot, dimAfterS, dimBri, sleepAfterS, goneMs, blMin, i2cHz).
 5. Panel: 3-wire SPI IO -> ST7701S init -> RGB panel (section 3.5). Fetch both framebuffers, memset 0.
 6. Start `ui` (core 1): LVGL init, display, touch, fonts, strip; then `link` (core 1).
 7. Start `asset` and `store` (core 0). From M8: mount LittleFS, restore the persisted scene.
 8. First frame presented -> backlight fades in over 200 ms.
 9. `link` sends ANNOUNCE every 1000 ms until a HELLO arrives.
```

- Wi-Fi and BLE are never initialised in v1. (When Wi-Fi arrives it must start before step 5.)
- Flash and NVS writes are legal while the panel is live **only because** both
  `SPIRAM_FETCH_INSTRUCTIONS` and `SPIRAM_RODATA` are set from the first build that drives the
  panel (the cache then stays enabled during flash operations). Do not ship a build with the panel
  on and either option off. The IDF RGB LCD guide says bounce-buffer mode cannot work while the
  external-memory cache is disabled (OTA, NVS writes), so this claim is **tested, not assumed**:
  the M3 gate runs 1000 NVS writes and a raw 4 KB erase/program loop in the `store` partition
  while the panel animates, with `swap_to=0` and an unchanged `fbCrc`.
- A flash command stalls the other core through an IPC call (`cache_utils.c`) whatever core issues
  it, so there is no "safe core" for writes. Writes are coalesced into idle windows, issued only
  when no finger is down, and never between `asset.begin` and `asset.end`.
- The reset hop costs about 0.5 s and a second ROM banner on every software reset. The probe's
  `reset-sw-no-workaround.log` shows a boot after `reset=SW` with the workaround skipped reaching
  `panel init OK in 410 ms`, but nobody has looked at the glass. `SY_RESET_HOP` therefore stays
  **on** until M3 confirms by eye, with the option off, that the image is correct after
  `esp_restart()` and after a panic; if it is, the default flips to off and the hop remains
  available.
- M3 must show that `esp_restart()` and a forced panic both come back through the hop **with XIP
  on**. If a soft reset fails before `app_main` (PSRAM init), enable
  `SY_RESET_HOP_IN_BOOTLOADER`: `sy_boothook` implements `bootloader_after_init()`, reads
  `esp_rom_get_reset_reason(0)` and performs the same 100 ms timer deep sleep from the bootloader.
- No OTA in v1. When it is added: do the deep-sleep hop instead of `esp_restart()` after an update
  and never mark a `PENDING_VERIFY` image valid before a host session has been established.

### 3.5 Display

Pins and timings (source: `hardware.md` sections 2, 3; `critic.md` section 4):

| Item | Value |
|---|---|
| ST7701S config bus | 3-wire SPI, 9-bit words, mode 0, CS 39, SCL 48, SDA 47, at most 2 MHz (`esp_lcd_new_panel_io_3wire_spi`) |
| Init table | The validated table is **`.re/bringup/main/board.c` `s_init_cmds`**, re-expressed as an `st7701_lcd_init_cmd_t[]` in `sy_board/st7701_init.c`. `.re/findings/hardware.md` section 4 is the register reference only and must not be pasted verbatim: it starts with `01` and ends with `11` and `29`. The table **excludes `01` (SWRESET)**: the `esp_lcd_st7701` 2.0.3 driver sends it from `esp_lcd_panel_reset()` and also sends the BK0 select, MADCTL and COLMOD before the table (the table's `36 00` and `3A 66` override them). Keep `CD 00`, `3A 66`, `36 00`, `C7 00` (no hardware mirroring), `20`. Set `vendor_config.flags.auto_del_panel_io = 0` and `psram_trans_align = 64`, as the probe does |
| Init delays | 120 ms after SWRESET (driver), 120 ms after `20`, 120 ms after `11` (SLPOUT), 20 ms after `29` (DISPON) |
| Resolution | 480 x 480, RGB565, 16 data lines |
| PCLK | 10,000,000 Hz from `LCD_CLK_SRC_PLL160M`, `pclk_active_neg = 0` |
| HSYNC pulse / back / front | 10 / 10 / 20 |
| VSYNC pulse / back / front | 10 / 10 / 10 |
| Refresh | 10e6 / (520 x 510) = 37.7 Hz, 26.5 ms per frame |
| HSYNC / VSYNC / DE / PCLK | GPIO 16 / 17 / 18 / 21; DISP not connected |
| Data D0..D15 | 4, 5, 6, 7, 15, 8, 20, 3, 46, 9, 10, 11, 12, 13, 14, 0 (little-endian RGB565, no byte swap) |
| Framebuffers | `num_fbs = 2`, `fb_in_psram = 1`, 460,800 B each |
| Bounce buffer | `bounce_buffer_size_px = 9600` (20 rows; 2 x 19,200 B of internal DMA RAM) |
| Touch | GT911, I2C SDA 19, SCL 45, no INT, no RST; probe 0x5D then 0x14; `i2c_master` at 400 kHz, fall back to 100 kHz if the probe or 3 consecutive reads fail |
| Backlight | LEDC GPIO38, 150 Hz, 14 bit; `duty = blMin + (16383 - blMin) * (level / 255) ^ 2.2`; `blMin` starts at 164 `[B10]` |

Presentation (`sy_display/flush.c`):

- LVGL `LV_DISPLAY_RENDER_MODE_PARTIAL`, one draw buffer 480 x 48 RGB565 = 46,080 B from
  `MALLOC_CAP_INTERNAL` (all blending happens in fast internal RAM). `LV_DEF_REFR_PERIOD = 26`.
- Mode P2 (default):

```
flush_cb(area, px):
    copy the strip into the BACK framebuffer, applying rotation in the copy
        0: memcpy rows   180: reversed rows and pixels   90 / 270: transposed copy (panel is square)
    append the rotated rect to the frame's rect list (16 entries; overflow collapses to a bounding box)
    if lv_display_flush_is_last(disp):
        xSemaphoreTake(swap_sem, 0)                       /* drain a stale give */
        esp_lcd_panel_draw_bitmap(panel, 0, 0, 480, 480, back)      /* pointer swap inside the driver */
        if !xSemaphoreTake(swap_sem, 100 ms): stats.swap_timeouts++ /* never fatal, never latched */
        swap(front, back)
        copy every rect of the list from front to back   /* now safe: the old front is no longer scanned */
    lv_display_flush_ready(disp)
```

- `swap_sem` is given from **`on_frame_buf_complete`** (fires when the bounce position wraps and
  the driver adopts the new buffer). `on_vsync` is not used for this.
- Mode P1 (bring-up and fallback): `num_fbs = 1`, `flush_cb` copies rows straight into the
  framebuffer. May tear.
- Rotation is a device setting (`sys.set {rot}`, NVS), default 180 `[B9]`. Touch coordinates get
  the inverse transform. LVGL never knows.
- `sys.cmd resync` calls `esp_lcd_rgb_panel_restart()`.
- `sys.cmd fbCrc {r}` returns CRC-32 of the **logical** (un-rotated) RGB565 little-endian pixels of
  `r`, row-major, read from the front buffer. The host can therefore assert pixels without anyone
  looking at the glass.
- Boot benchmark (`sy_display_bench`): (a) PSRAM-to-PSRAM `memcpy` of 460,800 B, 8 runs, reported
  as `memcpyKBs`; (b) full 3x3 grid redraw time, reported as `fullFrameMs`; (c)
  `pxBudget = clamp(72480 * 20 / max(renderMsFor3Tiles, 1), 24160, 230400)` (72,480 px = three
  160 x 151 cells; the aim is at most 20 ms of render per frame), further capped by the theme's
  `pxBudget`.

LVGL configuration: 16-bit colour, software renderer, one draw unit, no OS, no default theme, no
image decoders, no file system, shadow cache 0. Widgets used: base object, image, label, arc, bar,
line. Memory: `LV_USE_CUSTOM_MALLOC` implemented in `lv_mem_psram.c` with
`heap_caps_malloc(n, MALLOC_CAP_SPIRAM)` (thread-safe, explicitly PSRAM, falls back to internal).
Layers are never used: no opacity on parents, no transform scale or rotation, no bitmap masks.

### 3.6 Transitions and effects

| Effect | Implementation |
|---|---|
| Press | Plate swap + `translate_y` on the content container, same frame |
| Release | Restore after at least `holdMs` |
| `fx ok / warn / err / deny` | Ring image tinted `ok / warn / err / err`; `image_opa` 255 -> 0 in 8 steps (212 ms). `err` and `deny`: two pulses (3 frames on, 2 off, 3 on) and a 3 px `translate_x` nudge of the content |
| `fx pulse` | Ring in the key's pipe colour, 3 pulses, then static |
| `fx busyOn / busyOff` | Sets / clears the key's busy bit (pipe scanner) |
| CASCADE | Build the incoming page on top with keys hidden. Each frame reveal the next group (anti-diagonal for `dir 0`, column for `dir 1 / 2`) while the frame's revealed pixels stay within `pxBudget`. Keys whose face hash equals the outgoing key at the same rect are revealed last (they do not change visibly). Then delete or LRU-park the outgoing tree. 3x3: 5 frames (133 ms); 4x4: 7 frames (186 ms) `[E, M6]` |
| NONE | Swap trees in one frame |
| Toast | Native pill at the bottom, `ui16`, at most 64 B, default 1800 ms |

If `fullFrameMs` is above 60 `[B5]`, CASCADE reveals one tile per frame; if a single tile takes
more than 26 ms, the host is told `trs: [0]` and uses hard cuts. Neither result blocks the page
pipeline. No full-screen slide, fade or snapshot exists in v1.

### 3.7 Memory budget

PSRAM (8,388,608 B):

| Consumer | Bytes |
|---|---|
| App code + rodata copied in by XIP (24 pages of 64 KiB; `size_gate.py` fails the build above 1,441,792 B of app image) | 1,572,864 |
| Two framebuffers | 921,600 |
| Decoded asset cache (one arena, allocated at boot; 3,145,728 in 0.1.0) | 4,194,304 |
| LVGL heap (objects, styles, draw temporaries; 3 built pages) | 393,216 |
| Scene models (24 pages max, from one 262,144 B pool; LRU model eviction when full) and persisted CBOR copies | 262,144 |
| Link reassembly 32,768 + ui inbox 65,536 (byte-counted, 3.3) + asset staging 393,216 (2 x 65,536 + 262,144, allocated at boot) + inflate state 12,288 | 503,808 |
| **Total** | **7,847,936** |
| **Free** (planned headroom; later Wi-Fi needs about 1.0 MB and shrinks the cache) | **540,672 (6.4%)** |

Measured on 0.1.1 (4 MiB cache, the user's 5 pages cycled for 6 minutes): PSRAM free 1.98-2.00 MB
in steady state, `psramMin` 1.76 MB for the whole uptime (the planned rows above are generous:
the real app image and LVGL heap are smaller). Before 0.1.1 the lowest point of `psramMin` was the
boot benchmark's two 460,800 B buffers, freed right after; it now copies a third of a frame 24
times (same bytes), so the dip is 307,200 B.

Internal RAM. Measured by the probe (`.re/bringup/logs/boot-poweron.log`, `reset-sw-no-workaround.log`),
with the enlarged caches of 3.8 on: **317,383 B free at `app_main`** and **232,443 B after display
init** (the 232,443 figure included a 32 KB UART RX ring and no 46 KB draw buffer, so it is not a
final number). Our table below is applied on top of the 317,383 figure:

| Consumer | Bytes |
|---|---|
| I/D cache growth, +48 KB (I-cache 16 -> 32 KB, D-cache 32 -> 64 KB), reserved before the heap exists | 49,152 (already excluded from the 317,383) |
| Bounce buffers (DMA) | 38,400 |
| LVGL draw buffer 480 x 48 | 46,080 |
| UART rings 16,384 + 8,192 | 24,576 |
| Task stacks (ui 12,288, link 6,144, asset 8,192, store 8,192) | 34,816 |
| Drivers, queues, I2C, LEDC `[E]` | 12,000 |
| `SPIRAM_MALLOC_RESERVE_INTERNAL` | 32,768 |
| **Total taken from the 317,383 B** | **188,640** |

That leaves about 128,700 B free `[E, M4]`. Gates after a 30-minute soak (all in Stats):
minimum-ever internal free at least 48,000 B; PSRAM minimum free at least 1,048,576 B; largest
free PSRAM block at least 262,144 B; largest free cache-arena block at least 65,536 B while
`cacheUsed` is below 90%; at least 25% of every task stack free (`stackFree`); `swap_to=0`.
Lever if internal RAM is short: draw buffer 480 x 24 (saves 23,040 B).

Fonts in rodata (about 115 KB `[E, M4]`), generated by `tools/gen_fonts.sh` with `lv_font_conv`
(`--no-kerning --no-compress --format lvgl`, plus `--format bin` copies for the simulator):

| Id | Name | Source (npm) | Size | bpp | Glyphs |
|---|---|---|---|---|---|
| 0 | `ui16` | `@fontsource/inter` 600 | 16 | 4 | 0x20-0x7E, 0xA0-0xFF, U+2013, U+2014, U+2022, U+2026 |
| 1 | `ui18` | `@fontsource/inter` 600 | 18 | 4 | same |
| 2 | `num32` | `@fontsource/jetbrains-mono` 500 | 32 | 4 | space `% + , - . / 0-9 :` and U+00B0 |
| 3 | `num56` | `@fontsource/jetbrains-mono` 300 | 56 | 4 | same |
| 4 | `num112` | `@fontsource/jetbrains-mono` 200 | 112 | 2 | `0-9 :` |

`LV_FONT_MONTSERRAT_14` stays enabled as LVGL's default font (safe-mode and console text only).

### 3.8 sdkconfig.defaults

```
CONFIG_IDF_TARGET="esp32s3"

# Flash: 16 MB, DIO, 80 MHz, custom table
CONFIG_ESPTOOLPY_FLASHMODE_DIO=y
CONFIG_ESPTOOLPY_FLASHFREQ_80M=y
CONFIG_ESPTOOLPY_FLASHSIZE_16MB=y
CONFIG_PARTITION_TABLE_CUSTOM=y
CONFIG_PARTITION_TABLE_CUSTOM_FILENAME="partitions.csv"

# CPU and RTOS
CONFIG_ESP_DEFAULT_CPU_FREQ_MHZ_240=y
CONFIG_FREERTOS_HZ=1000
CONFIG_ESP_MAIN_TASK_STACK_SIZE=8192
CONFIG_ESP_MAIN_TASK_AFFINITY_CPU0=y
CONFIG_COMPILER_OPTIMIZATION_PERF=y
CONFIG_FREERTOS_USE_TRACE_FACILITY=y
CONFIG_FREERTOS_GENERATE_RUN_TIME_STATS=y

# PSRAM: octal, 80 MHz, XIP on from the first build that drives the panel
CONFIG_SPIRAM=y
CONFIG_SPIRAM_MODE_OCT=y
CONFIG_SPIRAM_SPEED_80M=y
CONFIG_SPIRAM_BOOT_INIT=y
# CONFIG_SPIRAM_MEMTEST is not set
CONFIG_SPIRAM_USE_MALLOC=y
CONFIG_SPIRAM_MALLOC_ALWAYSINTERNAL=4096
CONFIG_SPIRAM_MALLOC_RESERVE_INTERNAL=32768
CONFIG_SPIRAM_FETCH_INSTRUCTIONS=y
CONFIG_SPIRAM_RODATA=y

# RGB panel stability
# Enlarged caches (the probe's validated config): about 18% faster LVGL rendering for 48 KB of
# internal RAM. Code and rodata run from PSRAM through these caches, so every B5 / pxBudget number
# must be measured with them on.
CONFIG_ESP32S3_INSTRUCTION_CACHE_32KB=y
CONFIG_ESP32S3_DATA_CACHE_64KB=y
CONFIG_ESP32S3_DATA_CACHE_LINE_64B=y
CONFIG_LCD_RGB_ISR_IRAM_SAFE=y
# CONFIG_LCD_RGB_RESTART_IN_VSYNC is not set

# UART0 is both console and link (CH340). USB-Serial-JTAG must stay off GPIO19/20.
CONFIG_ESP_CONSOLE_UART_DEFAULT=y
CONFIG_ESP_CONSOLE_UART_BAUDRATE=115200
CONFIG_ESP_CONSOLE_SECONDARY_NONE=y
CONFIG_UART_ISR_IN_IRAM=y
CONFIG_BOOTLOADER_LOG_LEVEL_WARN=y

# Diagnostics
CONFIG_ESP_TASK_WDT_TIMEOUT_S=10
CONFIG_ESP_SYSTEM_PANIC_PRINT_REBOOT=y
CONFIG_ESP_COREDUMP_ENABLE_TO_FLASH=y
CONFIG_ESP_COREDUMP_DATA_FORMAT_ELF=y

# LVGL 9.6.0
CONFIG_LV_COLOR_DEPTH_16=y
CONFIG_LV_OS_NONE=y
CONFIG_LV_USE_CUSTOM_MALLOC=y
CONFIG_LV_USE_CLIB_STRING=y
CONFIG_LV_USE_CLIB_SPRINTF=y
CONFIG_LV_DEF_REFR_PERIOD=26
CONFIG_LV_DRAW_SW_DRAW_UNIT_CNT=1
CONFIG_LV_DRAW_SW_SHADOW_CACHE_SIZE=0
# CONFIG_LV_USE_THEME_DEFAULT is not set
# CONFIG_LV_USE_THEME_SIMPLE is not set
# CONFIG_LV_USE_THEME_MONO is not set
CONFIG_LV_FONT_MONTSERRAT_14=y
# CONFIG_LV_FONT_MONTSERRAT_20 is not set
CONFIG_LV_USE_ARC=y
CONFIG_LV_USE_BAR=y
CONFIG_LV_USE_IMAGE=y
CONFIG_LV_USE_LABEL=y
CONFIG_LV_USE_LINE=y
# CONFIG_LV_USE_ANIMIMG is not set
# CONFIG_LV_USE_ARCLABEL is not set
# CONFIG_LV_USE_BUTTON is not set
# CONFIG_LV_USE_BUTTONMATRIX is not set
# CONFIG_LV_USE_CALENDAR is not set
# CONFIG_LV_USE_CANVAS is not set
# CONFIG_LV_USE_CHART is not set
# CONFIG_LV_USE_CHECKBOX is not set
# CONFIG_LV_USE_DROPDOWN is not set
# CONFIG_LV_USE_IMAGEBUTTON is not set
# CONFIG_LV_USE_KEYBOARD is not set
# CONFIG_LV_USE_LED is not set
# CONFIG_LV_USE_LIST is not set
# CONFIG_LV_USE_MENU is not set
# CONFIG_LV_USE_MSGBOX is not set
# CONFIG_LV_USE_ROLLER is not set
# CONFIG_LV_USE_SCALE is not set
# CONFIG_LV_USE_SLIDER is not set
# CONFIG_LV_USE_SPAN is not set
# CONFIG_LV_USE_SPINBOX is not set
# CONFIG_LV_USE_SPINNER is not set
# CONFIG_LV_USE_SWITCH is not set
# CONFIG_LV_USE_TABLE is not set
# CONFIG_LV_USE_TABVIEW is not set
# CONFIG_LV_USE_TEXTAREA is not set
# CONFIG_LV_USE_TILEVIEW is not set
# CONFIG_LV_USE_WIN is not set
# CONFIG_LV_USE_FLEX is not set
# CONFIG_LV_USE_GRID is not set
# CONFIG_LV_USE_OBSERVER is not set
# CONFIG_LV_BUILD_EXAMPLES is not set
# CONFIG_LV_BUILD_DEMOS is not set
```

`LCD_RGB_RESTART_IN_VSYNC` is A/B tested at M4 (30-minute animation soak each way); the result is
recorded in `docs/bringup.md` and this file is updated.

LVGL symbol names. The three allocator lines above are the names LVGL 9.6.0 itself defines
(`managed_components/lvgl__lvgl/Kconfig` in the probe build: the user-settable symbols are the
`choice` members `LV_USE_CUSTOM_MALLOC`, `LV_USE_CLIB_STRING`, `LV_USE_CLIB_SPRINTF` and
`LV_OS_NONE`; `LV_USE_STDLIB_MALLOC`, `LV_USE_STDLIB_STRING`, `LV_USE_STDLIB_SPRINTF` and
`LV_USE_OS` are derived `int` symbols and `LV_STDLIB_CUSTOM` is a constant, none of which may be
set in `sdkconfig.defaults`). Because a wrong name is silently ignored, M3 / M4 check the
**resolved** values with `python firmware/tools/sdkconfig_gate.py firmware/sdkconfig`, which
requires exactly these lines (`255` = custom allocator, `1` = C library) and fails otherwise:

```
CONFIG_LV_USE_STDLIB_MALLOC=255
CONFIG_LV_USE_STDLIB_STRING=1
CONFIG_LV_USE_STDLIB_SPRINTF=1
CONFIG_LV_USE_OS=0
CONFIG_LV_OS_NONE=y
```

### 3.9 partitions.csv

```
# Name,    Type, SubType,  Offset,   Size
nvs,       data, nvs,      0x009000, 0x006000
otadata,   data, ota,      0x00F000, 0x002000
phy_init,  data, phy,      0x011000, 0x001000
ota_0,     app,  ota_0,    0x020000, 0x300000
ota_1,     app,  ota_1,    0x320000, 0x300000
store,     data, littlefs, 0x620000, 0x9A0000
coredump,  data, coredump, 0xFC0000, 0x040000
```

Bootloader at 0x0, table at 0x8000. 0x012000-0x01FFFF is unused. `store` is 10,092,544 B
(9.625 MiB) and ends at 0xFC0000; `coredump` is 256 KiB (an ELF dump of five app tasks, the system
tasks and `.data` / `.bss` does not fit in 128 KiB) and ends at 0x1000000. v1 boots `ota_0`; `ota_1` exists so
OTA can be added without repartitioning. First flash: `erase-flash`, then bootloader + table +
app. The 16 MB vendor backup is `.re/device/factory-dump-16mb.bin`.

### 3.10 Build, flash, diagnose

```
. ~/esp/esp-idf/export.sh
idf.py -C firmware set-target esp32s3            # once
idf.py -C firmware build
python firmware/tools/size_gate.py firmware/build/streamy.bin     # fails above 1,441,792 B
idf.py -C firmware -p /dev/cu.usbserial-110 -b 460800 flash       # retry at 115200 if MD5 verify fails
idf.py -C firmware -p /dev/cu.usbserial-110 monitor               # pre-session logs + `!` console
cmake -S firmware/host_test -B firmware/host_test/build -G Ninja && cmake --build firmware/host_test/build
ctest --test-dir firmware/host_test/build --output-on-failure
```

Boot log contract (one line each, parsed by `streamy doctor` and by the milestones):

```
I sy_boot: reset=<REASON> orig=<REASON> hop=<0|1> boot#<n> crash=<n> safe=<0|1>
I sy_boot: psram=<bytes> int_free=<bytes> psram_free=<bytes>
I sy_panel: ok fb0=<ptr> fb1=<ptr> bounce=9600 init_ms=<n>
I sy_touch: gt911 addr=0x<5D|14> i2c_hz=<n> id=<ascii>
I sy_disp: mode=<P1|P2> rot=<deg> first_frame_ms=<n>
I sy_bench: memcpy_kbs=<n> full_frame_ms=<n> px_budget=<n> isr_pct=<n.n>
I sy_stat: fps=<n.n> frame_max=<ms> swap_to=<n> int_min=<bytes> psram_min=<bytes> rx_ovf=<n> crc_err=<n>
```

### 3.11 Quirks and how each is handled

| Quirk (hardware.md section 10) | Handling |
|---|---|
| Soft reset does not re-initialise PSRAM + panel | Deep-sleep hop in `reset_guard` for every non-power reset (`SY_RESET_HOP`, on until M3 confirms by eye that it is unnecessary); bootloader hook as fallback |
| Vertical shift under PSRAM contention | 64-byte cache lines, 10 MHz PCLK, 9600 px bounce buffer, IRAM-safe ISR, XIP, no radio, UART ISR on the other core, `sys.cmd resync`, `store` writes coalesced into idle windows, only when no finger is down and never between `asset.begin` and `asset.end` |
| PCLK ceiling | 10 MHz, not configurable in v1 |
| Hardware mirroring streaks | Never used; rotation in the flush copy |
| Backlight needs low PWM rate | 150 Hz, 14 bit, measured `blMin` |
| GPIO19/20 are touch SDA and LCD G1 | USB-Serial-JTAG disabled; all host traffic on UART0 |
| Internal RAM pressure | No radio; draw buffer and bounce buffers are the only large internal users; LVGL heap in PSRAM |
| GPIO0 is LCD R4 and a strapping pin | Host keeps DTR deasserted; documented DTR toggle test at M3 |
| Port open may reset the board | Both modem lines are cleared in one call, never separately (1.2); the device always boots at 115200 and announces; `bootId` resync; host holds the port |

### 3.12 Bring-up measurements

The probe in `.re/bringup/` reports these. The "Measured / assume" column holds the probe's value
where one exists (marked "measured"); otherwise it is the planning assumption implementers use. The
rule column says what changes if a later measurement differs.

| Id | Measurement | Measured / assume | Rule |
|---|---|---|---|
| B1 | Board resets per port open, by how the lines are driven | Measured (`open-variants.log`, `open-test.log`): default open (both asserted) 0 resets; both lines cleared in one atomic `TIOCMBIC` 0 resets; DTR cleared then RTS 3/3 resets; both false before open 5/5 resets | Host clears both lines in one call (1.2). Re-run `port-reset-probe` on the real binding at M0 |
| B2 | `esp_restart()` and panic recover through the hop with XIP on | Assume yes. Measured: with the workaround skipped, `reset=SW` boots to `panel init OK in 410 ms` and the probe report; no visual check recorded | If no: enable `SY_RESET_HOP_IN_BOOTLOADER`. M3 checks by eye with `SY_RESET_HOP` off |
| B3 | Internal free at `app_main` / after display init | Measured: 317,383 / 232,443 (caches 32K / 64K on; the 232,443 included a 32 KB RX ring and no 46 KB draw buffer) | Below 120,000 after our full init: draw buffer 480 x 24 |
| B4 | GT911 address and working I2C speed | Measured: 0x5D and 0x14 both ACK, device id `911`, 400 kHz works | Store `i2cHz` in NVS |
| B5 | Full-screen redraw: fps, render ms, swap wait ms | Measured (probe benches): slide 18.9 fps, render 41.5 ms, wait 9.9 ms; fade 16.1 fps, render 51.0 ms, wait 9.4 ms; fill 37.8 fps; 60x60 move 37.5 fps, render 2.2 ms. Re-measure on the final config | Sets CASCADE granularity (3.6) |
| B6 | Clean baud ceiling, D->H and H->D | Measured, short echo (`baud-probe.log`): 460800, 500000, 750000, 1000000, 1500000, 2000000 pass 5/5; 576000 garbage; 921600 0/5; 3000000 4/5. The 16 KB two-way echo and soak are still to run (M5) | Sets the ladder and `device.maxBaud` default (500000) and whether window 4 is unlocked |
| B7 | UART RX overruns at each rate with LVGL animating | 0 at the chosen rung (2 Mbaud is the likeliest to overrun) | Non-zero: lower RX threshold to 32, then cap the baud or drop the 2000000 rung |
| B8 | Swap timeouts over a 10-minute animation | 0 | Non-zero: A/B `LCD_RGB_RESTART_IN_VSYNC` first |
| B9 | Rotation needed for the desk mounting | 180 | Sets `SY_ROTATION_DEFAULT` |
| B10 | Lowest visible backlight duty | 164 / 16383 | Sets `blMin` |
| B11 | Bounce ISR share of core 0 | 45% | Above 60%: `asset` inflates in 4 KB slices with yields |
| B12 | PSRAM memcpy rate with scan-out running | 20 MB/s | Feeds `pxBudget` |

---

## 4. Host

Node 22, TypeScript strict (no `any`), ESM, pnpm workspace, pino structured logs, Jest (`@swc/jest`)
for unit tests, Playwright for E2E, Prettier (2 spaces, 100 columns) and ESLint (`typescript-eslint`,
`no-explicit-any: error`).

### 4.1 Workspace tree

```
package.json                 private; "packageManager": "pnpm@12.23.0"; "engines": { "node": ">=22" }
                             scripts: build, typecheck, lint, format, test, e2e, gen, fw:build, fw:test, fw:flash
pnpm-workspace.yaml          packages: [ "packages/*", "apps/*" ]
tsconfig.base.json           strict, noUncheckedIndexedAccess, noImplicitOverride,
                             module NodeNext, target ES2023, verbatimModuleSyntax
                             (exactOptionalPropertyTypes is OFF: zod 4 infers `prop?: T | undefined`,
                             which a hand-written `prop?: T` would reject. `Config` is derived from
                             the schema instead, see 4.2)
eslint.config.ts  .prettierrc  jest.config.ts (one project per package)  playwright.config.ts
                             Jest runs ESM: `node --experimental-vm-modules`, `@swc/jest` transform
                             (`jsc.target es2023`, `module.type es6`), and `moduleNameMapper`
                             `'^(\\.{1,2}/.*)\\.js$': '$1'` so the NodeNext `.js` import specifiers
                             resolve to the `.ts` sources. `jest.config.ts` loads through `ts-node`
fixtures/
  link/*.json                byte streams (hex) with expected frames, text and noise counts
  proto/*.json               one per message type: { name, hex, decoded }, valid and invalid
  blend/mix565.json          4,096 (fg, bg, mix, out) tuples for the normative blend
  scenes/*.json              message scripts + expected FB_CRC per rect + golden PNG
  behaviour/*.json           event scripts: touches, messages, ticks -> expected events and model state
packages/
  types/         @streamy/types          leaf: shared plain types, no runtime code (4.2)
  protocol/      @streamy/protocol       pure TS, no Node APIs, browser-safe
  expr/          @streamy/expr           expression subset, browser-safe
  scene/         @streamy/scene          elements, layouts, lowering by caps, diff -> patches (pure TS)
  render/        @streamy/render         Skia raster (plates, inks, icons), asset blob encoder (Node)
  simulator/     @streamy/simulator      SimDevice (device side of the protocol + compositor)
  sdk/           @streamy/sdk            public plugin API, JSX runtime (re-exports @streamy/types)
  sdk-testing/   @streamy/sdk-testing    createTestHost, FakeMac, FakeExec (depends on scene)
  config/        @streamy/config         YAML load / validate / patch / write / history / starter
  macos/         @streamy/macos          MacBridge: ShellBridge, HelperBridge, helper/streamy-mac.swift
  plugins-core/  @streamy/plugins-core   built-in plugin "core"
  core/          @streamy/core           daemon + CLI (bin: streamy, streamyd)
apps/
  editor/        @streamy/editor         Vite + React, served by the daemon
                 tsconfig.json: extends the base, `module ESNext`, `moduleResolution Bundler`,
                 `jsx react-jsx`, `lib` with DOM, `noEmit` (Vite builds)
examples/        demo.yaml (the full example of 4.4; used by M9)
firmware/                                section 3
docs/            architecture.md (this file), bringup.md (measured numbers, milestone log)
tools/           port-reset-probe.ts, link-bench.ts (TypeScript, run with `tsx`)
```

Dependencies (pin exact versions in M0; all MIT, ISC, Apache-2.0 or OFL): `serialport` 13,
`@napi-rs/canvas` 1, `zod` 4, `yaml` 2, `esbuild`, `ws` 8, `pino` 10, `chokidar`, `commander`,
`lucide-static` (ISC), `@fontsource/inter` and `@fontsource/jetbrains-mono` (OFL-1.1),
`lv_font_conv` (dev), `react` 19, `vite`, `zustand` 5, `immer`, `@dnd-kit/core`,
`typescript` 5.9 (not 7: `typescript-eslint` support), `jest` 30, `@playwright/test`; dev:
`tsx` (tools and `visual-gate.ts`), `ts-node` (`jest.config.ts`), `jiti` (`eslint.config.ts`),
`@swc/core` + `@swc/jest`, `jest-environment-jsdom`, `@testing-library/react`,
`@testing-library/jest-dom`.

Dependency direction. Every package depends on `types`; sdk re-exports it. Edges (no cycles):

```
types         <- (nothing)
protocol      -> types
expr          -> types
render        -> types
config        -> types, expr
macos         -> types
scene         -> types, protocol, expr
simulator     -> types, protocol
sdk           -> types, protocol            (DeviceCaps)
sdk-testing   -> types, protocol, sdk, scene
plugins-core  -> types, sdk                 (dev: sdk-testing)
core          -> all of the above except editor
editor        -> types, protocol, config, expr (imports types; talks to core over HTTP/WS)
```

`MacApi` is a standalone interface in `types`, which `macos` implements (`MacBridge extends
MacApi`); `sdk` and `plugins-core` never import `macos`, and `macos` never imports `sdk`, so the
`MacApi = Pick<MacBridge, ...>` cycle cannot exist.

### 4.2 Public APIs

```ts
// ---------- @streamy/types ----------  (leaf; plain types only; every package imports from here)
export type Json = null | boolean | number | string | readonly Json[] | { readonly [k: string]: Json };
export type JsonObject = { readonly [k: string]: Json };
export type VarValue = string | number | boolean | null;
export interface Disposable { dispose(): void }     // ours, not the ES one: no `Symbol.dispose`
export interface Logger { debug(msg: string, data?: JsonObject): void; info(msg: string, data?: JsonObject): void;
  warn(msg: string, data?: JsonObject): void; error(msg: string, data?: JsonObject): void }
export type Tone = 'neutral' | 'amber' | 'ember' | 'rose' | 'orchid' | 'violet' | 'azure' | 'cyan'
  | 'mint' | 'lime' | 'profile' | `#${string}`;
export type PlateStyle = 'slab' | 'tint' | 'solid' | 'ghost' | 'bleed';
export type InkColor = 'ink' | 'dim' | 'tone' | 'ok' | 'warn' | 'err' | `#${string}`;
export type IconRef = `lucide:${string}` | `app:${string}` | `file:${string}` | `emoji:${string}`;
export type Gesture = 'tap' | 'long' | 'double' | 'down' | 'up';
export interface AppInfo { readonly bundleId: string; readonly name: string; readonly path: string }
export interface FaceDef { icon?: IconRef; label?: string; tone?: Tone; plate?: PlateStyle;
  layout?: 'stack' | 'hero' | 'value' | 'meter' | 'bleed'; image?: string; }
// `ActionStep` is declared in this package exactly as written in 4.4 (config imports it from here).
export type TileElement = { readonly type: string; readonly props: JsonObject;
  readonly children: readonly TileElement[] };       // what JSX and the builders produce
export type ThemeTokens = Readonly<Record<'bg' | 'ink' | 'dim' | 'mute' | 'ok' | 'warn' | 'err', string>>
  & { readonly tones: Readonly<Record<string, string>> };
export type Theme = ThemeTokens & { readonly rev: number /* plus plate gradients, geometry, 6.3 */ };
export type ThemeOverrides = { readonly base: string; readonly tokens?: Partial<ThemeTokens> };
export interface GridGeometry { /* cols, rows, strip, cell(c, r, cs, rs), ins, radius (6.1) */ }
export interface KeyModel { /* resolved key: at, span, face, tile element tree, states, offline mode */ }
export interface PageModel { /* resolved page: id, title, grid, strip, keys: KeyModel[] */ }
export interface PlateRequest { /* size w x h, style, tone, state 0..3, radius, inset */ }
export interface InkRequest { /* kind (line icon, app icon, label, text, canvas), size, colour, content key */ }
export interface MacApi {      // the subset of MacBridge that plugins see; MacBridge extends it
  launch(bundleId: string, opts?: { activate?: boolean }): Promise<void>;
  openUrl(url: string, opts?: { app?: string }): Promise<void>;
  sendKeys(chord: string): Promise<void>;
  typeText(text: string): Promise<void>;
  media(cmd: 'playPause' | 'next' | 'prev'): Promise<void>;
  volume(): Promise<{ level: number; muted: boolean }>;
  setVolume(v: { level?: number; delta?: number; muted?: boolean | 'toggle' }): Promise<void>;
  frontmost(): AppInfo | undefined;
  onFrontmost(cb: (app: AppInfo) => void): Disposable;
  installedApps(): Promise<readonly AppInfo[]>;
}

// ---------- @streamy/protocol ----------
export const PROTO_VERSION = 1;
export type FrameType = 'data' | 'ack' | 'nak' | 'ping' | 'pong' | 'hello' | 'helloAck' | 'announce'
  | 'baudReq' | 'baudAck' | 'baudCommit' | 'log' | 'reset';
export interface Frame {
  readonly type: FrameType; readonly first: boolean; readonly last: boolean; readonly bulk: boolean;
  readonly rwnd: number; readonly seq: number; readonly ack: number; readonly payload: Uint8Array;
}
export function crc32(data: Uint8Array, seed?: number): number;
export function cobsEncode(src: Uint8Array): Uint8Array;
export function cobsDecode(src: Uint8Array): Uint8Array | null;
export function encodeFrame(frame: Frame): Uint8Array;              // includes both 0x00 delimiters
export type SplitItem =
  | { readonly kind: 'frame'; readonly frame: Frame }
  | { readonly kind: 'text'; readonly text: string }
  | { readonly kind: 'noise'; readonly bytes: number };
export class FrameSplitter { push(chunk: Uint8Array): SplitItem[] }

export type Message = SysHello | SysTime | SysHost | SysSet | SysStats | SysCmd | ThemeSet | PagePut
  | PagePatch | PageShow | PageDrop | SceneSet | Fx | Toast | Ask | TimerSet | AssetQuery | AssetBegin
  | AssetEnd | AssetDrop | EvKey | EvSwipe | EvPage | EvTimer | EvState | EvNeed | EvWarn | Ok | Err
  | UnknownMessage;       // generated; each is `{ t: '<name>', id, body: { <short keys> } }` (1.6)
export function encodeMessage(msg: Message): Uint8Array;
export function decodeMessage(bytes: Uint8Array): Message;           // never throws on unknown t / keys
export interface DeviceCaps { /* generated from schema.ts, mirrors DeviceInfo.caps */ }
export const BASELINE_CAPS: DeviceCaps;
export function mtuForBaud(baud: number): 256 | 512 | 1024;
export function fnv1a32(data: Uint8Array): number;

// Link endpoint as a pure reducer: no I/O, no timers, no Date.now() inside.
export type LinkRole = 'host' | 'device';
export interface LinkConfig {
  readonly role: LinkRole; readonly window: number; readonly maxBaud: number;
  readonly lastBaud?: number; readonly badBauds: readonly number[]; readonly nonce: number;
  readonly bootId?: number;                                          // device role
}
export type LinkInput =
  | { readonly kind: 'open'; readonly nowMs: number }
  | { readonly kind: 'bytes'; readonly data: Uint8Array; readonly nowMs: number }
  | { readonly kind: 'tick'; readonly nowMs: number }
  | { readonly kind: 'send'; readonly id: number; readonly channel: 'control' | 'bulk';
      readonly data: Uint8Array; readonly xfer?: number }
  | { readonly kind: 'baudApplied'; readonly baud: number; readonly nowMs: number }
  | { readonly kind: 'modemApplied'; readonly nowMs: number }       // after a `modem` output
  | { readonly kind: 'rxOverflow'; readonly count: number }         // host serial layer dropped bytes
  | { readonly kind: 'close' };
export type LinkOutput =
  | { readonly kind: 'tx'; readonly data: Uint8Array }
  | { readonly kind: 'setBaud'; readonly baud: number }
  | { readonly kind: 'modem'; readonly rts: boolean; readonly dtr: boolean; readonly holdMs: number }
  | { readonly kind: 'up'; readonly bootId: number; readonly baud: number; readonly sameBoot: boolean }
  | { readonly kind: 'down'; readonly reason: 'timeout' | 'reset' | 'rto' | 'closed' | 'version' }
  | { readonly kind: 'message'; readonly data: Uint8Array }
  | { readonly kind: 'bulk'; readonly xfer: number; readonly data: Uint8Array }   // device role only
  | { readonly kind: 'rejected'; readonly id: number; readonly reason: 'queueFull' | 'notUp' }
  | { readonly kind: 'delivered'; readonly id: number; readonly bytes: number }   // last frame ACKed
  | { readonly kind: 'drained'; readonly channel: 'control' | 'bulk' }            // queue below low water
  | { readonly kind: 'text'; readonly line: string }
  | { readonly kind: 'deviceLog'; readonly level: number; readonly tag: string; readonly text: string };
export interface LinkStats { rxFrames: number; crcErrors: number; noiseBytes: number; retransmits: number;
  rtoCount: number; baud: number; goodputBps: number; }
export interface LinkState { readonly phase: 'closed' | 'hunt' | 'negotiate' | 'up' | 'announce';
  readonly stats: LinkStats; /* opaque rest */ }
export function linkInit(config: LinkConfig): LinkState;
export function linkStep(state: LinkState, input: LinkInput): { state: LinkState; out: LinkOutput[] };
export function linkNextWakeMs(state: LinkState): number;            // when the next tick is needed
// Sender-side limits: 64 KB of queued bulk bytes and 16 queued control messages. A `send` over a
// limit is not queued: the reducer answers `{ kind: 'rejected', id, reason: 'queueFull' }`
// (the TS twin of `sy_link_send() == false`). `delivered` fires when the last frame of send `id`
// is acknowledged; `drained` fires when a queue falls below its low-water mark (16 KB of bulk, 4
// control messages), and AssetSync paces uploads on `drained`. Only the device role emits `bulk`.

export interface ByteDuplex {
  write(data: Uint8Array): void;
  onData(cb: (data: Uint8Array) => void): Disposable;
  setBaud(baud: number): Promise<void>;
  setModem(lines: { rts: boolean; dtr: boolean }): Promise<void>;
  close(): Promise<void>;
}
export function memoryDuplexPair(opts?: FaultOptions): [ByteDuplex, ByteDuplex];
export interface FaultOptions { flipRate?: number; dropRate?: number; dupRate?: number;
  baudLimit?: number; seed?: number; }

// ---------- @streamy/expr ----------
export type Value = string | number | boolean | null;
export interface Compiled { readonly deps: readonly string[]; evaluate(scope: Scope): Value }
export type Scope = (ref: string) => Value | undefined;
export function compile(source: string): Compiled;                   // throws ExprError { pos, message }
export function compileTemplate(source: string): Compiled;           // "CPU ${sys:cpu}%"

// ---------- @streamy/scene ----------
export interface DevicePage { /* mirrors Page in 1.6 with typed fields */ }
export interface CompileInput { readonly page: PageModel; readonly theme: Theme; readonly caps: DeviceCaps;
  readonly grid: GridGeometry; }
export interface CompileOutput { readonly page: DevicePage; readonly inks: readonly InkRequest[];
  readonly plates: readonly PlateRequest[]; }
export function gridGeometry(cols: number, rows: number, strip: boolean): GridGeometry;
export function compilePage(input: CompileInput): CompileOutput;     // pure; assets are requested, not rendered
export function diffPage(prev: DevicePage, next: DevicePage): PagePatch['body']['n'] | 'replace';
export interface LoweredKey { /* the key record of 1.6 plus the ink / plate requests it needs */ }
export function lowerToCaps(el: TileElement, caps: DeviceCaps): LoweredKey;
// PageModel, KeyModel, GridGeometry, Theme, InkRequest, PlateRequest come from @streamy/types.

// ---------- @streamy/render ----------
export interface AssetBlob { readonly id: Uint8Array; readonly bytes: Uint8Array; readonly w: number;
  readonly h: number; readonly fmt: 1 | 2 | 3; }
export class Renderer {
  constructor(opts: { cacheDir: string; theme: Theme;
    appIcon: (bundleId: string, px: number) => Promise<Uint8Array> });   // injected; no macos import
  plate(req: PlateRequest): Promise<AssetBlob>;                      // opaque RGB565, cell-sized
  ring(w: number, h: number, inset: number, radius: number): Promise<AssetBlob>;   // A8
  ink(req: InkRequest): Promise<AssetBlob>;                          // A8 or RGB565A8, trimmed
  previewKey(key: KeyModel, size: { w: number; h: number }): Promise<Uint8Array>;  // PNG
  decodeToPng(blob: Uint8Array): Uint8Array;
}
export function encodeBlob(fmt: 1 | 2 | 3, w: number, h: number, pixels: Uint8Array): AssetBlob;
export function rgbaToRgb565Dithered(rgba: Uint8Array, w: number, h: number): Uint8Array;

// ---------- @streamy/simulator ----------  (contract in section 7.1)
export class SimDevice { /* ... */ }

// ---------- @streamy/config ----------
export const ConfigSchema: z.ZodObject</* the schema of 4.4 */>;    // the single source of truth
export type Config = z.infer<typeof ConfigSchema>;                  // derived, never hand-written
export interface LoadedConfig { readonly rev: number; readonly config: Config; readonly yaml: string;
  readonly errors: readonly ConfigIssue[]; }
export interface ConfigIssue { readonly path: string; readonly message: string; readonly line?: number }
export type ConfigOp =
  | { readonly op: 'set'; readonly path: readonly (string | number)[]; readonly value: Json }
  | { readonly op: 'remove'; readonly path: readonly (string | number)[] }
  | { readonly op: 'insert'; readonly path: readonly (string | number)[]; readonly index: number;
      readonly value: Json }
  | { readonly op: 'move'; readonly from: readonly (string | number)[];
      readonly to: readonly (string | number)[] };
export class ConfigStore {
  static open(home: string): Promise<ConfigStore>;
  current(): LoadedConfig;                                           // last good config stays live
  patch(baseRev: number, ops: readonly ConfigOp[]): Promise<{ rev: number } | { conflict: number }>;
  onChange(cb: (c: LoadedConfig, source: 'api' | 'file') => void): Disposable;
  history(): Promise<readonly { id: string; at: string; rev: number }[]>;
  restore(id: string): Promise<{ rev: number }>;
}
export function starterConfig(env: { dockApps: readonly AppInfo[]; hasVsCode: boolean }): string;

// ---------- @streamy/macos ----------
// AppInfo, MacApi, Logger, Disposable come from @streamy/types.
export interface MacBridge extends MacApi {
  readonly kind: 'shell' | 'helper';                                 // chords look like "cmd+shift+p"
  onSession(cb: (e: 'lock' | 'unlock' | 'sleep' | 'wake') => void): Disposable;
  appIcon(bundleId: string, px: number): Promise<Uint8Array>;        // PNG
  dockApps(): Promise<readonly AppInfo[]>;
  permissions(): Promise<{ accessibility: PermState; automation: PermState; grantee: string }>;
}
export type PermState = 'granted' | 'denied' | 'unknown';
export function createMacBridge(opts: { helperPath?: string; log: Logger }): Promise<MacBridge>;

// ---------- @streamy/core ----------
export interface DaemonOptions { readonly home: string; readonly device: 'auto' | 'sim' | string;
  readonly apiPort: number;                       // default 47800; the Origin allow-list uses it
  readonly openEditor: boolean;
  readonly fakeMac: boolean;                      // FakeMac + FakeExec + /api/v1/test/* (5.3); implied by sim
  readonly baud?: number;                         // sim: throttle the in-memory duplex to this rate
  readonly corrupt?: number; }                    // sim: bit flip rate on the in-memory duplex
export interface Daemon { readonly apiUrl: string; readonly token: string; stop(): Promise<void> }
export function startDaemon(opts: DaemonOptions): Promise<Daemon>;
```

### 4.3 Daemon internals

```
main thread                                              link worker (worker_threads)
-----------                                              ---------------------------
ConfigStore -> Deck (profiles, pages, KeyRuntime)        SerialPort (or SimDevice duplex)
PluginHost  -> actions, tiles, vars                      linkStep reducer + its own timers
VarStore    -> expressions, states                       PING keepalive, baud negotiation
SceneCompiler -> DevicePage -> diff                      posts { message | sendResult | delivered | drained | up | down | stats | text }
Renderer    -> plates, inks (disk cache)                 receives { send control | send bulk | beat | release | open }
DeviceSession (hello, reconcile, AssetSync, PatchScheduler) <-> MessagePort
MirrorHub   -> SimDevice (message tee) -> WS rects
ActionRunner, ProfileSwitcher, ApiServer
```

- **The serial port, the ARQ and the keepalive live in the worker.** A blocking plugin callback or
  a slow synchronous step on the main thread cannot stop PINGs, so it cannot flip the deck to
  host-gone. The main thread posts a `beat` to the worker every 500 ms; after 2 s without one the
  worker sends `sys.host {busy}` and, once beats resume, `sys.host {live}`. If `serialport` cannot
  load inside a worker (checked in M5), the same module runs as a child process with the same
  message contract.
- Backpressure: every `send` carries an `id`. The worker answers with `sendResult {id, ok}`
  (`ok: false` is the reducer's `rejected` output, queue full), `delivered {id}` when the last
  frame is ACKed, and `drained {channel}` when a sender queue falls below its low-water mark.
  `AssetSync` keeps at most 64 KB of bulk in flight, refills on `drained`, and `PatchScheduler`
  coalesces while `control` is full (limits in 4.2). The worker also turns the serial layer's
  `modem` completions and dropped-byte counts into the `modemApplied` and `rxOverflow` inputs.
- Ownership by milestone (WP-C): the link worker, `streamy link-test` and `streamy doctor` land
  at M5; `DeviceSession` (hello, reconcile without assets), `PatchScheduler`, `streamy push-test`,
  `status` and `logs --device` at M6; `AssetSync` and the `Renderer` integration at M7.
- Shell and long work always run in child processes (`ctx.exec`). Action timeout defaults to 10 s
  and is independent of every link timer.
- Every plugin callback runs inside `AsyncLocalStorage` carrying the plugin id. `process.on(
  'unhandledRejection' | 'uncaughtException')` attributes the failure to that plugin, logs it,
  flashes `err` on the key when one is in scope, and never exits. Five failures in 10 s suspend the
  plugin for 30 s.
- Mirror: every H->D message and every D->H event of the real session is teed, **at the message
  layer**, into a second `SimDevice` (`MirrorHub`). Its framebuffer rects go to the editor. With
  `--sim` the session's own `SimDevice` is the mirror.
- State kept in `~/.config/streamy/.streamy/` (git-ignored): `token`, `state/link.json`
  (`lastBaud`, `badBauds`, `soakPassed`, `lastBootId`), `state/<plugin>.json`, `cache/assets/`,
  `cache/plugins/`, `history/`, `logs/`.

Plugin loading: built-ins are imported directly. A user plugin entry (`.ts` / `.tsx`) is bundled
by esbuild to `cache/plugins/<name>-<hash>.mjs` (`format: 'esm'`, `jsx: 'automatic'`,
`jsxImportSource: '@streamy/sdk'`) with an `onResolve` hook that marks `@streamy/sdk`,
`@streamy/sdk/jsx-runtime` and `zod` external and rewrites them to the `file://` URL of the
daemon's own copies, so plugin and host share one module instance. A changed file gets a new hash,
the old module's registrations are disposed, the new one is imported: hot reload with no daemon
restart and no port reopen.

### 4.4 Config file

`~/.config/streamy/streamy.yaml` (`STREAMY_HOME` or `--home` overrides the directory). Parsed and
written through the `yaml` Document API so comments and key order survive editor writes. Unknown
`x-*` keys are preserved verbatim. A tile or action id whose plugin is missing renders a visible
"missing plugin" face and its YAML is never dropped.

`Config` is `z.infer<typeof ConfigSchema>` (4.2); the interfaces below are the contract the schema
must infer to, and a type-level test asserts mutual assignability with them.

```ts
export interface Config {
  version: 1;
  device: {
    port: 'auto' | string;
    maxBaud: 115200 | 230400 | 500000 | 1000000 | 2000000;   // default 500000 (the ladder of 1.4)
    rotation: 0 | 90 | 180 | 270;                     // default 180
    brightness: number;                               // 0..100 percent, default 80 (-> `bri` 0..255)
    idle: { dimAfterSec: number; dimTo: number;       // dimTo: percent (-> `dimBri`)
            sleepAfterSec: number;
            goneAfterSec: number };                   // seconds since the LAST VALID FRAME, min 10,
                                                      // default 20 (-> `goneMs`); gone is fixed at 6 s
  };
  theme: string | ThemeOverrides;                     // "obsidian" or { base, tokens }
  plugins: string[];                                  // "core" plus relative paths
  settings?: Record<string, JsonObject>;              // per plugin, validated by its zod schema
  vars?: Record<string, VarValue>;                    // user variables, read as $vars.name
  switching: { mode: 'auto' | 'manual'; debounceMs: number };   // default auto, 150
  profiles: ProfileDef[];                             // first profile is the default
  offline?: PageDef;                                  // shown by the device when the host is away
  lock?: PageDef;
}
export interface ProfileDef {
  id: string; name: string; tone?: Tone;
  when?: Array<{ app: string } | { expr: string }>;   // first profile with a match wins
  grid: [cols: number, rows: number];                 // each 2..5
  pages: PageDef[];
}
export interface PageDef { id: string; title?: string; grid?: [number, number]; strip?: boolean;
  keys: KeyDef[]; }
export interface KeyDef {
  id?: string;
  at: [col: number, row: number];
  span?: [cols: number, rows: number];
  tile?: string;                                      // "core.pomodoro"
  do?: string;                                        // "core.hotkey": static face + action on tap
  with?: JsonObject;
  face?: FaceDef;
  on?: Partial<Record<'tap' | 'long' | 'double', ActionStep | ActionStep[]>>;
  trigger?: 'up' | 'down';                            // default up; down = fire at touch-down
  states?: Array<{ when: string; set: Partial<FaceDef> & { active?: boolean; disabled?: boolean } }>;
  offline?: 'dim' | 'keep' | 'hide';                  // wire `off`: dim = 0 (ghost), keep = 1, hide = 2
  [ext: `x-${string}`]: Json;
}
// FaceDef and ActionStep are declared in @streamy/types (4.2); shown here for reference.
export interface FaceDef { icon?: IconRef; label?: string; tone?: Tone; plate?: PlateStyle;
  layout?: 'stack' | 'hero' | 'value' | 'meter' | 'bleed'; image?: string; }
export type ActionStep =
  | { do: string; with?: JsonObject; confirm?: string; timeoutSec?: number;
      onError?: 'stop' | 'continue' }
  | { delay: number }                                 // ms
  | { nav: 'back' | 'home' | { page?: string; profile?: string } }
  | { if: string; then: ActionStep[]; else?: ActionStep[] };
```

Expression subset (`@streamy/expr`), used in `states[].when`, `when: [{ expr }]`, `if`, and
`${...}` templates inside any string of `with` or `face.label`:

```
expr    := ternary
ternary := or ( '?' expr ':' expr )?
or      := and ( '||' and )*            and := not ( '&&' not )*
not     := '!' not | cmp                cmp := add ( ( '==' | '!=' | '<' | '<=' | '>' | '>=' ) add )?
add     := primary ( ( '+' | '-' ) primary )*
primary := number | 'single-quoted string' | true | false | null | ref | '(' expr ')'
ref     := NAME ':' PATH        plugin variable, e.g. sys:app.id, media:muted
         | '$self.' PATH        the tile's exported state
         | '$vars.' NAME | '$host.' ( 'locked' | 'asleep' ) | '$device.' ( 'mode' | 'brightness' )
```

No function calls, no JS `eval`. Variable reads are tracked so an expression re-runs only when a
dependency changes.

Full example for a developer productivity deck:

```yaml
version: 1
device:
  port: auto                    # or /dev/cu.usbserial-110
  maxBaud: 500000
  rotation: 180
  brightness: 80
  idle: { dimAfterSec: 120, dimTo: 25, sleepAfterSec: 1800, goneAfterSec: 20 }
theme: obsidian
plugins: [core, ./plugins/git-status.tsx]
settings:
  core: { shell: true }         # shell actions are opt-in
switching: { mode: auto, debounceMs: 150 }

profiles:
  - id: desk
    name: Desk
    grid: [3, 3]
    pages:
      - id: home
        title: Desk
        keys:
          - { at: [0, 0], tile: core.app, with: { app: com.microsoft.VSCode } }
          - { at: [1, 0], tile: core.app, with: { app: com.apple.Safari } }
          - { at: [2, 0], span: [1, 2], tile: core.pomodoro, with: { work: 25, rest: 5 } }
          - at: [0, 1]
            do: core.shell
            with: { run: pnpm test, cwd: ~/Projects/app }
            face: { icon: lucide:flask-conical, label: Tests, tone: mint }
            on:
              long: { do: core.shell, with: { run: pnpm run deploy, cwd: ~/Projects/app },
                      confirm: "Deploy?", timeoutSec: 120 }
          - at: [1, 1]
            do: core.volume
            with: { toggleMute: true }
            face: { icon: lucide:volume-2, label: Sound, tone: azure }
            states:
              - { when: "media:muted", set: { icon: lucide:volume-x, label: Muted, tone: rose,
                                              active: true } }
          - { at: [0, 2], tile: core.stats, with: { metric: cpu, history: 30 } }
          - { at: [1, 2], tile: core.media, with: { control: playPause } }
          - at: [2, 2]
            do: core.multi
            with:
              steps:
                - { do: core.launch, with: { app: com.tinyspeck.slackmacgap } }
                - { delay: 400 }
                - { do: core.hotkey, with: { keys: cmd+k } }
            face: { icon: lucide:message-square, label: Jump, tone: orchid }
      - id: tools
        title: Tools
        keys:
          - { at: [0, 0], tile: git.status, with: { repo: ~/Projects/app } }
          - at: [1, 0]
            do: core.url
            with: { url: "http://localhost:3000" }
            face: { icon: lucide:globe, label: Local, tone: cyan }
          - { at: [2, 0], tile: core.clock, with: { format: "%H:%M" } }
          - { at: [0, 2], tile: core.brightness, with: { step: -20 } }
          - { at: [2, 2], tile: core.brightness, with: { step: 20 } }

  - id: code
    name: Code
    tone: azure
    when: [{ app: com.microsoft.VSCode }]
    grid: [4, 4]
    pages:
      - id: main
        keys:
          - { at: [0, 0], do: core.hotkey, with: { keys: cmd+shift+p },
              face: { icon: lucide:command, label: Palette } }
          - { at: [1, 0], do: core.hotkey, with: { keys: cmd+p },
              face: { icon: lucide:file-search, label: Files } }
          - { at: [2, 0], do: core.hotkey, with: { keys: ctrl+grave },
              face: { icon: lucide:terminal, label: Term } }
          - { at: [3, 0], do: core.hotkey, with: { keys: cmd+b },
              face: { icon: lucide:panel-left, label: Side } }
          - { at: [0, 1], do: core.hotkey, with: { keys: f5 },
              face: { icon: lucide:play, label: Debug, tone: mint } }
          - { at: [1, 1], do: core.hotkey, with: { keys: shift+f5 },
              face: { icon: lucide:square, label: Stop, tone: rose } }
          - { at: [2, 1], span: [2, 1], tile: git.status, with: { repo: ~/Projects/app } }
          - { at: [0, 3], tile: core.stats, with: { metric: cpu, history: 30 } }
          - { at: [1, 3], tile: core.stats, with: { metric: mem, history: 30 } }
          - { at: [3, 3], tile: core.pomodoro, with: { work: 25, rest: 5 } }

offline:
  id: offline
  grid: [3, 3]
  keys:
    - { at: [0, 0], span: [3, 1], tile: core.clock, with: { format: "%H:%M", size: xxl }, offline: keep }
    - { at: [0, 1], tile: core.pomodoro, with: { work: 25, rest: 5 }, offline: keep }
    - { at: [0, 2], tile: core.brightness, with: { step: -20 }, offline: keep }
    - { at: [2, 2], tile: core.brightness, with: { step: 20 }, offline: keep }
```

Config write path (single revision counter, daemon is the only writer):

1. `rev` starts at 1 and increments on every accepted change, whether from the API or from disk.
2. API patch `{baseRev, ops}`: if `baseRev != rev`, or the file's hash on disk differs from the
   hash of the daemon's last read or write, reply 409 with the current rev (after loading the disk
   change as in step 4). Otherwise apply the ops to the YAML document, validate, write temp +
   rename, remember the new content hash, snapshot to `history/` (keep 50), bump `rev`.
3. The file watcher ignores an event whose content hash equals the remembered hash (self-write).
4. A hand edit that parses and validates becomes the new config (`rev + 1`, source `file`).
   A hand edit that fails leaves **the last good config live on the device**; the error (path,
   line, message) goes to the editor banner, the log and a device toast. The deck is never blanked.

The full example above is committed as `examples/demo.yaml`. It is what M9 verifies: it holds
launch (`core.app`, and a `core.launch` multi-action step), URL, hotkey, shell (with
`settings.core.shell: true`), media, volume, clock, pomodoro, stats and multi-action keys.
`streamy init --demo` copies it to the home directory (bundle ids in it are the usual Safari,
VS Code and Slack ones; unknown apps just show the "missing app" face).

`streamy init` (without `--demo`) writes a starter config when none exists: a `desk` profile with
the first five Dock apps (falling back to running apps), clock, pomodoro, CPU stats, media and
volume; a `code` profile if VS Code is installed; the offline page above. The starter config
never enables `core.shell` and contains no shell, URL, hotkey or multi-action keys: those
come from the demo or from the editor. `streamy init` also scaffolds `plugins/`,
`tsconfig.json` (`jsx: react-jsx`, `jsxImportSource: @streamy/sdk`, `strict`) and a
`node_modules/@streamy/sdk` symlink to the daemon's SDK so an IDE type-checks plugin files.

### 4.5 Plugin SDK

```ts
// @streamy/sdk
import type { z } from 'zod';
import type { DeviceCaps } from '@streamy/protocol';

// Shared types live in @streamy/types (4.2); sdk re-exports them so plugins import one package.
import type { Json, JsonObject, VarValue, Disposable, Logger, Tone, PlateStyle, InkColor, IconRef,
  Gesture, AppInfo, FaceDef, ActionStep, TileElement, ThemeTokens, MacApi } from '@streamy/types';
export type { Json, JsonObject, VarValue, Disposable, Logger, Tone, PlateStyle, InkColor, IconRef,
  Gesture, AppInfo, FaceDef, ActionStep, TileElement, ThemeTokens, MacApi };

export interface PluginDefinition<S extends z.ZodType = z.ZodType<Record<string, never>>> {
  readonly id: string;                  // namespace: actions and tiles become "<id>.<name>"
  readonly name: string;
  readonly version: string;
  readonly engine?: string;             // semver range of @streamy/sdk
  readonly settings?: S;
  setup(ctx: PluginContext<z.infer<S>>): void | Promise<void>;
}
export function definePlugin<S extends z.ZodType>(def: PluginDefinition<S>): PluginModule;

export interface PluginContext<Settings> {
  readonly id: string;
  readonly log: Logger;
  readonly settings: { get(): Settings; onChange(cb: (s: Settings) => void): Disposable };
  readonly storage: { get(key: string): Json | undefined; set(key: string, value: Json): void };
  readonly vars: VariableApi;
  readonly mac: MacApi;                 // launch, openUrl, sendKeys, typeText, media, volume, frontmost
  /** Child process; never blocks the loop. A string runs through `zsh -lc`; an array is spawned
   *  without a shell. `cwd` expands a leading `~`. */
  exec(cmd: string | readonly string[], opts?: ExecOptions): Promise<ExecResult>;
  invoke(action: string, params: JsonObject, inv: Invocation): Promise<ActionResult>;
  every(ms: number, fn: (signal: AbortSignal) => void | Promise<void>): Disposable;
  action<P extends z.ZodType>(def: ActionDefinition<P>): void;
  tile<P extends z.ZodType, St extends object>(def: TileDefinition<P, St>): void;
  onDispose(fn: () => void | Promise<void>): void;
}
export type PluginModule = { readonly __streamyPlugin: PluginDefinition };
export interface ExecOptions { cwd?: string; env?: Record<string, string>; timeoutMs?: number;
  signal?: AbortSignal }
export interface ExecResult { code: number; stdout: string; stderr: string; timedOut: boolean }
export interface VariableApi {
  /** `define` and `set` take the bare name and prefix the plugin id themselves: in plugin `git`,
   *  `define({ dirty })` and `set('dirty', 3)` address the variable `git:dirty`. */
  define(defs: Record<string, { title: string; type: 'string' | 'number' | 'boolean';
    initial?: VarValue }>): void;
  set(name: string, value: VarValue): void;
  /** `get` and `watch` take the full ref, e.g. `git:dirty`, `sys:cpu` (any plugin's variable). */
  get(ref: `${string}:${string}`): VarValue | undefined;
  watch(ref: `${string}:${string}`, cb: (v: VarValue | undefined) => void): Disposable;
}

export type ActionResult =
  | { readonly ok: true; readonly toast?: string }
  | { readonly ok: false; readonly error: string };
export interface Invocation {
  readonly gesture: Gesture;
  readonly source: 'device' | 'editor' | 'cli';
  readonly key: { readonly profile: string; readonly page: string; readonly id: string };
  readonly signal: AbortSignal;                       // timeout, cancel, plugin unload
  progress(p: { text?: string; fraction?: number }): void;
  toast(text: string, kind?: 'info' | 'ok' | 'warn' | 'err'): void;
  confirm(text: string, opts?: { yes?: string; no?: string; timeoutMs?: number }): Promise<boolean>;
}
export interface ActionDefinition<P extends z.ZodType> {
  readonly id: string; readonly title: string; readonly description?: string; readonly icon?: IconRef;
  readonly params: P;
  readonly timeoutMs?: number;                        // default 10,000
  face?(params: z.infer<P>): FaceDef;                 // default face when dropped from the palette
  run(params: z.infer<P>, inv: Invocation): Promise<ActionResult | void> | ActionResult | void;
}
export interface TileDefinition<P extends z.ZodType, St extends object> {
  readonly id: string; readonly title: string; readonly description?: string; readonly icon?: IconRef;
  readonly params: P;
  readonly offline?: 'dim' | 'keep';                  // keep = usable with the host gone (local only)
  initial(params: z.infer<P>): St;
  setup?(tile: TileInstance<z.infer<P>, St>): void | Promise<void>;
  view(args: { state: St; params: z.infer<P>; env: TileEnv }): TileElement;       // pure
  exports?(state: St): Record<string, VarValue>;      // readable as $self.* in the key's config
  readonly on?: Partial<Record<Gesture, (tile: TileInstance<z.infer<P>, St>, inv: Invocation) =>
    Promise<ActionResult | void> | ActionResult | void>>;
}
export interface TileInstance<P, St> {
  readonly params: P; readonly state: Readonly<St>; readonly visible: boolean;
  setState(patch: Partial<St> | ((prev: Readonly<St>) => Partial<St>)): void;      // batched per 33 ms
  every(ms: number, fn: (signal: AbortSignal) => void | Promise<void>,
    opts?: { immediate?: boolean; whenHidden?: 'pause' | 'slow' | 'run' }): Disposable;   // default pause
  deviceTimer(): DeviceTimer;                         // countdown that keeps running without the host
  flash(kind: 'ok' | 'err' | 'warn' | 'pulse'): void;
  onDispose(fn: () => void): void;
}
export interface DeviceTimer {
  start(durationMs: number): void; pause(): void; resume(): void; reset(): void;
  readonly state: { running: boolean; remainingMs: number; durationMs: number };
  onDone(cb: () => void): Disposable;
}
export interface TileEnv { readonly w: number; readonly h: number; readonly span: readonly [number, number];
  readonly cols: number; readonly theme: ThemeTokens; readonly caps: DeviceCaps }

// Field hints: zod schemas carrying editor metadata. JSON Schema comes from z.toJSONSchema().
export const field: {
  app(): z.ZodString; hotkey(): z.ZodString; icon(): z.ZodString; color(): z.ZodString;
  file(): z.ZodString; text(opts?: { multiline?: boolean; template?: boolean }): z.ZodString;
};
```

Elements (JSX with `jsxImportSource: '@streamy/sdk'`, or the same names as builder functions):

| Element | Class | Props | Lowered to |
|---|---|---|---|
| `Tile` | root | `plate?, tone?, layout?, active?, disabled?, busy?` | key record: plates, state bits, pipe |
| `Icon` | static | `src: IconRef, size?, color?` | A8 ink tinted (line icons, emoji mono) or RGB565A8 ink (app icons, files, colour emoji) |
| `Label` | static | `children: string, lines?: 1 \| 2, color?` | A8 ink, Inter 600, auto-fit |
| `Text` | static | `children, size?, weight?, color?, x?, y?, w?, h?, align?` | A8 ink |
| `Image` | static | `src, fit?: 'cover' \| 'contain'` | RGB565A8 ink, or the whole plate for `bleed` |
| `Badge` | static | `children, color?` | A8 pill ink |
| `Canvas` | static | `cacheKey: string, draw(c, w, h)` | RGB565A8 ink (the escape hatch) |
| `Value` | live | `children: string, size?: 'sm' \| 'md' \| 'lg' \| 'xl' \| 'xxl', color?, align?` | `txt` in ui16 / ui18 / num32 / num56 / num112 (`xxl`, digits and `:` only) when every glyph is covered, else A8 ink |
| `Arc` | live | `value: 0..1, color?, thickness?, animateMs?, timer?` | `arc` |
| `Bar` | live | `value: 0..1, color?, vertical?` | `bar` |
| `Spark` | live | `values: readonly number[], capacity?, fill?, color?` | `spark` (appends are `push` patches) |
| `Clock` | live | `format?: string, size?: 'sm' \| 'md' \| 'lg' \| 'xl' \| 'xxl'` | `txt` bound to source `time` with `src = [1, format]` |
| `Countdown` | live | `timer: DeviceTimer, format?: 'm:ss' \| 'h:mm:ss', size?: 'sm' \| 'md' \| 'lg' \| 'xl' \| 'xxl'` | `txt` bound to a timer, `src = [16 + id, 1 \| 2 \| 3]` |

Sizes map to fonts: `sm` ui16, `md` ui18, `lg` num32, `xl` num56, `xxl` num112. A **Clock is
lowered to a native `txt` only if every character its format can produce is covered by the chosen
font**: the digit fonts (`lg`, `xl`) cover `0-9 : . - / + % , space` and the degree sign, `xxl`
covers only `0-9 :`, while `%a %b %p` (letters) need `sm` or `md`. The check is static (each
`strftime` code has a known output alphabet), so it is done when the config is validated and a
Clock whose format needs a missing glyph is **rejected with a config issue** (path, line, and the
font that would work); a live clock is never silently turned into a rastered ink.

Lowering policy (v1): the author picks elements by meaning, never "host or device". Static
elements are always rastered on the Mac, one ink per element, trimmed to its bounding box, cached
by content hash (so an icon is sent once however many keys use it). Live elements become native
layers when the device's caps cover the type, every prop and every glyph; otherwise the compiler
rasters them and patches a new ink hash (correct on any firmware, just more bytes). A key that
needs more than 8 layers has its static elements merged into one ink.

JSX typing. `@streamy/sdk/jsx-runtime` declares the namespace, so strict TypeScript accepts
`{cond && <Value/>}` in children:

```ts
// @streamy/sdk/jsx-runtime
export type TileChild = TileElement | string | false | null | undefined;
export type TileChildren = TileChild | readonly TileChildren[];
export namespace JSX {
  type Element = TileElement;
  interface ElementChildrenAttribute { children: unknown }
  interface IntrinsicElements {}                       // no lower-case tags
}
export function jsx(type: (p: never) => TileElement, props: object, key?: string): TileElement;
export const jsxs: typeof jsx;
export const Fragment: (p: { children?: TileChildren }) => TileElement;
// The runtime flattens children and drops false / null / undefined, so `TileElement.children`
// stays `readonly TileElement[]`; strings become text children of Label, Text, Value and Badge.

// @streamy/sdk: every component is `(props) => TileElement`.
export interface TileProps { plate?: PlateStyle; tone?: Tone; layout?: NonNullable<FaceDef['layout']>;
  active?: boolean; disabled?: boolean; busy?: boolean; children?: TileChildren }
export interface IconProps { src: IconRef; size?: number; color?: InkColor }
export interface LabelProps { children: string; lines?: 1 | 2; color?: InkColor }
export interface TextProps { children: string; size?: number; weight?: number; color?: InkColor;
  x?: number; y?: number; w?: number; h?: number; align?: 'left' | 'center' | 'right' }
export interface ImageProps { src: string; fit?: 'cover' | 'contain' }
export interface BadgeProps { children: string; color?: InkColor }
export interface CanvasProps { cacheKey: string;     // CanvasContext: @napi-rs/canvas 2D context type
  draw(c: CanvasContext, w: number, h: number): void }
export type ValueSize = 'sm' | 'md' | 'lg' | 'xl' | 'xxl';
export interface ValueProps { children: string; size?: ValueSize; color?: InkColor;
  align?: 'left' | 'center' | 'right' }
export interface ArcProps { value: number; color?: InkColor; thickness?: number; animateMs?: number;
  timer?: DeviceTimer }
export interface BarProps { value: number; color?: InkColor; vertical?: boolean }
export interface SparkProps { values: readonly number[]; capacity?: number; fill?: boolean;
  color?: InkColor }
export interface ClockProps { format?: string; size?: ValueSize }
export interface CountdownProps { timer: DeviceTimer; format?: 'm:ss' | 'h:mm:ss'; size?: ValueSize }
```

A config key with `do:` instead of `tile:` gets the implicit tile `core.face`: static face from
`face:`, the action on tap, `busy` after 250 ms pending, and an `ok` / `err` flash from the
`ActionResult`. `inv.confirm()` on v1 firmware (no `ask` feature) is lowered by the daemon to a
transient two-key overlay page (role 3) shown with a cascade and dismissed on the answer or after
`timeoutMs` (default 15 s, resolves `false`).

Test harness (`@streamy/sdk-testing`, its own package because it needs `scene`, which needs `sdk`):

```ts
export function createTestHost(opts?: { caps?: DeviceCaps; settings?: JsonObject }): TestHost;
export interface TestHost {
  readonly mac: FakeMac; readonly exec: FakeExec;                     // scripted replies, recorded calls
  load(plugin: PluginModule): Promise<void>;
  mountTile(id: string, params: JsonObject, at?: { span?: [number, number] }): Promise<MountedTile>;
  invoke(id: string, params: JsonObject, gesture?: Gesture): Promise<ActionResult>;
  flush(): Promise<void>; advance(ms: number): Promise<void>;
}
export interface MountedTile { readonly state: unknown; press(g: Gesture): Promise<ActionResult | void>;
  devicePage(): DevicePage; }                                         // lowered nodes, snapshot-friendly
```

Complete example plugin (`~/.config/streamy/plugins/git-status.tsx`):

```tsx
/** @jsxImportSource @streamy/sdk */
import { z } from 'zod';
import { Badge, Icon, Label, Tile, Value, definePlugin, field } from '@streamy/sdk';

const params = z.object({
  repo: field.file().describe('Repository folder'),
  intervalSec: z.number().min(2).max(300).default(5).describe('Poll every (s)'),
});

interface GitState {
  branch: string;
  dirty: number;
  ahead: number;
  error: string | null;
}

const parseStatus = (out: string): Omit<GitState, 'error'> => {
  const lines = out.split('\n').filter((l) => l.length > 0);
  const head = lines[0] ?? '';
  const branch = /^## ([^.\s]+)/.exec(head)?.[1] ?? 'detached';
  const ahead = Number(/ahead (\d+)/.exec(head)?.[1] ?? 0);
  return { branch, dirty: Math.max(0, lines.length - 1), ahead };
};

export default definePlugin({
  id: 'git',
  name: 'Git',
  version: '0.1.0',
  engine: '^0.1',

  setup(ctx) {
    // Defines `git:dirty`; `define` and `set` add the plugin id, `get` / `watch` use `git:dirty`.
    ctx.vars.define({ dirty: { title: 'Dirty files in watched repos', type: 'number', initial: 0 } });

    ctx.tile({
      id: 'status',
      title: 'Git status',
      description: 'Branch and dirty count. Tap opens the repo, long-press pulls.',
      icon: 'lucide:git-branch',
      params,
      initial: (): GitState => ({ branch: '...', dirty: 0, ahead: 0, error: null }),
      exports: (s) => ({ branch: s.branch, dirty: s.dirty, ahead: s.ahead }),

      setup(tile) {
        tile.every(
          tile.params.intervalSec * 1000,
          async (signal) => {
            const res = await ctx.exec(['git', 'status', '--porcelain=v1', '--branch'], {
              cwd: tile.params.repo,
              timeoutMs: 4000,
              signal,
            });
            if (res.code !== 0) {
              tile.setState({ error: res.stderr.trim().slice(0, 80) });
              return;
            }
            const next = parseStatus(res.stdout);
            ctx.vars.set('dirty', next.dirty);
            tile.setState({ ...next, error: null });
          },
          { immediate: true, whenHidden: 'slow' },
        );
      },

      view: ({ state, env }) => (
        <Tile plate={state.dirty > 0 ? 'tint' : 'slab'} tone={state.dirty > 0 ? 'amber' : 'mint'}>
          <Icon src="lucide:git-branch" color="tone" />
          <Label>{env.span[0] > 1 ? state.branch : state.branch.slice(0, 12)}</Label>
          {state.dirty > 0 && <Value size="sm">{String(state.dirty)}</Value>}
          {state.ahead > 0 && <Badge color="tone">{`+${state.ahead}`}</Badge>}
          {state.error !== null && <Badge color="err">!</Badge>}
        </Tile>
      ),

      on: {
        tap: async (tile) => {
          const res = await ctx.exec(['open', '-b', 'com.microsoft.VSCode', tile.params.repo]);
          return res.code === 0 ? { ok: true } : { ok: false, error: 'Could not open the repo' };
        },
        long: async (tile, inv) => {
          if (!(await inv.confirm(`Pull ${tile.state.branch}?`, { yes: 'Pull' }))) return;
          const res = await ctx.exec(['git', 'pull', '--ff-only'], {
            cwd: tile.params.repo,
            timeoutMs: 60_000,
            signal: inv.signal,
          });
          return res.code === 0
            ? { ok: true, toast: 'Pulled' }
            : { ok: false, error: res.stderr.trim().split('\n')[0] ?? 'git pull failed' };
        },
      },
    });

    ctx.action({
      id: 'commit-all',
      title: 'Commit all',
      params: z.object({ repo: field.file(), message: field.text({ template: true }) }),
      async run(p, inv) {
        if (!(await inv.confirm('Commit everything?'))) return;
        const res = await ctx.exec(['git', 'commit', '-am', p.message], { cwd: p.repo });
        return res.code === 0 ? { ok: true } : { ok: false, error: 'Nothing to commit' };
      },
    });
  },
});
```

Using it is one line in `plugins:` and one key: `{ at: [0, 0], tile: git.status, with: { repo:
~/Projects/app } }`. No reflash, no daemon restart, no editor code: the inspector form comes from
`params` (a folder picker and a number field with bounds).

### 4.6 Built-in plugin `core`

| Id | Kind | Params | Behaviour |
|---|---|---|---|
| `core.launch` | action | `app` | Launch or focus by bundle id |
| `core.url` | action | `url, app?` | Open a URL |
| `core.hotkey` | action | `keys` (`cmd+shift+p`; a list is a sequence) | Synthesize the chord |
| `core.type` | action | `text` | Type text |
| `core.shell` | action | `run, cwd?, timeoutSec?, showOutput?` | Child process via `zsh -lc`; exit status drives the flash; last output line as a toast. Enabled only when `settings.core.shell: true` |
| `core.media` | action + tile | `control: playPause \| next \| prev` | Media transport |
| `core.volume` | action + tile | `delta? \| level? \| toggleMute?` | System volume; the tile shows a bar and the mute state |
| `core.multi` | action | `steps: ActionStep[]` | Runs steps in order; stops on the first error unless `onError: continue` |
| `core.nav` | action | `page? \| back \| home` | Lowered to a device-local action (works offline) |
| `core.brightness` | action + tile | `step \| level` | Lowered to a device-local action |
| `core.app` | tile | `app` | App icon as the face; `active` while frontmost; tap launches |
| `core.clock` | tile | `format, size?` | `Clock` element; ticks on the device |
| `core.pomodoro` | tile | `work, rest` | `Countdown` + `Arc` on a device timer; phases advance on `ev.timer`; survives host loss |
| `core.stats` | tile | `metric: cpu \| mem \| battery \| net, history?` | `Value` + `Spark` at 1 Hz, about 40 B per update |
| `core.face` | tile | (implicit for `do:` keys) | Static face + action |
| `caffeinate.start` / `caffeinate.stop` | action | `minutes` (1-1440) / none | Runs `caffeinate -dimsu -t N` detached and records its pid in plugin storage; stop kills only that pid. Loaded with `core` |
| `caffeinate.status` | tile | (none) | Coffee icon; while awake `Countdown` + `Arc` synced to `caffeinate:until`; long-press stops |

Variables published by `core`: `sys:app.id`, `sys:app.name`, `sys:cpu`, `sys:mem`, `sys:battery`,
`media:volume`, `media:muted`, `host:locked`; `caffeinate:active`, `caffeinate:until`,
`caffeinate:minutes`, `caffeinate:left` (plugin `caffeinate`).

App-aware switching: on a frontmost change (150 ms debounce) the first profile whose `when`
matches becomes active, else the first profile. The swipe ring (`scene.set.order`, at most 16
pages) is global on the device, so a switch sends **`scene.set { order: <new profile's pages>,
home }` followed by `page.show {tr: cascade}`** (the order is rewritten on every profile change,
so swiping walks only the active profile and the page dots stay correct). Residency rule: the
host keeps resident the active profile's pages plus the first page of every other profile, up
to `lim.pages - 2` (22) page models in all; when more are wanted it drops the least recently
shown pages that are not in the active profile with `page.drop` (the daemon picks the victims; the
device's own LRU eviction in 2.1 is only a safety net). The first pages of other profiles are
therefore already on the device when a switch happens. A manual page change (swipe or `core.nav`)
pins the current profile until the frontmost app changes. Switching is paused while the editor has
a page open for editing (visible toggle). Lock, sleep and wake map to `sys.host`.

### 4.7 macOS integration

One `MacBridge` interface. `ShellBridge` needs no build and is the v1 default. `HelperBridge` adds
the Swift helper `streamy-mac` (single file, built with `swiftc -O` into `cache/`, rebuilt freely):
it contains **only functions that need no TCC grant**, so rebuilding it never loses a permission.

| Capability | `ShellBridge` (v1 default) | `HelperBridge` upgrade |
|---|---|---|
| Launch / focus | `open -b <bundleId>` | same |
| Open URL | `open <url>` (`-b` for a chosen browser) | same |
| Hotkey | `osascript`: System Events `key code <n> using {command down, ...}` for named keys, `keystroke "<char>"` for characters (layout-aware, correct on ABNT2) | same in v1 (key synthesis stays out of the rebuildable helper) |
| Type text | `osascript` System Events `keystroke` | same |
| Media | AppleScript `playpause` / `next track` / `previous track` to Spotify or Music, whichever is running | same |
| Volume / mute | `osascript -e 'set volume output volume N'`, `output muted`, `get volume settings` | same |
| Frontmost app | `lsappinfo front` + `lsappinfo info -only bundleid`, polled every 400 ms | `NSWorkspace.didActivateApplicationNotification` pushed as JSON lines |
| App icon | JXA one-liner through the ObjC bridge: `NSWorkspace.sharedWorkspace.iconForFile(path)` -> 256 px PNG (works for `Assets.car`-only apps; `sips` on `.icns` is the last resort) | `NSWorkspace.icon(forFile:)` |
| Installed / Dock apps | `mdfind` for app bundles; `defaults read com.apple.dock persistent-apps` | same |
| Lock / sleep / wake | `ioreg -n Root -d1` (`CGSSessionScreenIsLocked`) polled every 2 s; `pmset -g log` is not used | Distributed notifications `com.apple.screenIsLocked` / `Unlocked`, `NSWorkspace` will-sleep / did-wake |
| Stats | `os.cpus()` deltas, `vm_stat`, `pmset -g batt`, `netstat -ib` deltas | same |
| Shell | `child_process.spawn('/bin/zsh', ['-lc', cmd])` with timeout and `AbortSignal` | same |

TCC:

- Sending keys needs Accessibility and Automation (System Events). In development the grant
  belongs to the **terminal app** that started `streamy up`; under a future LaunchAgent it would
  belong to the `node` binary. Ad-hoc signed helpers lose an Accessibility grant on every rebuild
  (the designated requirement is the cdhash) and this Mac has no signing identity, so v1 keeps key
  synthesis on `osascript`.
- `streamy doctor` reports Accessibility and Automation status and names the binary that needs the
  grant. Probe: `osascript` sending `key code 60` (a bare modifier); error 1002 = Accessibility
  denied, -1743 = Automation denied.
- A denied action returns `{ ok: false }`, flashes `err`, shows a device toast "Allow keys in
  System Settings" and raises an editor banner with a deep link.
- No LaunchAgent in v1. The daemon runs in the foreground from the terminal.

### 4.8 CLI

| Command | Does |
|---|---|
| `streamy init [--demo]` | Seed `~/.config/streamy` (starter config, tsconfig, SDK symlink, `.gitignore`); `--demo` writes `examples/demo.yaml` as the config instead |
| `streamy up [--sim] [--fake-mac] [--baud <n>] [--corrupt <rate>] [--api-port <n>] [--home <dir>] [--port <path>] [--no-open]` | Run the daemon in the foreground; opens the editor. `--sim` uses the in-memory `SimDevice` and **implies `--fake-mac`**: `FakeMac` and `FakeExec` from `@streamy/sdk-testing` replace the real macOS bridge and `ctx.exec`, and the `/api/v1/test/*` endpoints (5.3) are enabled. `--baud` throttles and `--corrupt` bit-flips the simulated duplex (`--corrupt` is a flip rate such as `1e-3`). `--api-port` sets `DaemonOptions.apiPort` (default 47800) |
| `streamy status` | Link, device, config rev, active profile (talks to the running daemon) |
| `streamy doctor [--soak]` | Toolchain, port, security info, TCC, link statistics; `--soak` runs the per-rung soak and writes `link.json` |
| `streamy ports` | List serial ports with VID/PID |
| `streamy link-test [--baud n] [--seconds n]` | Stand-alone link bring-up (no daemon): hunt, negotiate, echo, print goodput and errors |
| `streamy push-test [--page fixtures/scenes/x.json]` | Push a scene script and assert FB_CRC per rect |
| `streamy logs [-f] [--device]` | Daemon and device logs |
| `streamy press <page> <key> [--gesture long]` | Inject an input event through the real action path |
| `streamy fbcrc <x> <y> <w> <h>` / `streamy bench` | Device diagnostics |
| `streamy validate [file]` | Validate a config; exit code 1 with path and line on error |
| `streamy plugin new <id>` | Scaffold a plugin file and its Jest test |
| `streamy flash [--erase]` | Ask the daemon to release the port, run `idf.py flash`, re-link |

---

## 5. Editor

Vite + React 19 + TypeScript strict, served by the daemon at `http://127.0.0.1:47800`. Nothing is
stored on or served by the ESP32. State: Zustand + immer. Drag and drop: dnd-kit (pointer based,
keyboard accessible). Tests: Jest + React Testing Library, Playwright against `streamy up --sim`.

### 5.1 Routes and panes

| Route | Content |
|---|---|
| `/` | Deck editor (three panes + drawer), the default |
| `/theme` | Token editor with live re-plate on the mirror |
| `/device` | Brightness, idle timings, rotation, link statistics (baud, goodput, retransmits, fps, heap minimums, store free), `verify`, `bench`, `resync` |
| `/plugins` | Loaded plugins, status, errors, settings forms |
| `/history` | The last 50 config snapshots with restore |

Deck editor layout (no modal ever covers the device canvas):

| Pane | Content |
|---|---|
| Top bar | Link pill (port, baud, retransmit %, fps), profile switcher, "Follow frontmost app" toggle (shows "paused while editing"), brightness slider, undo / redo |
| Left | Profile and page tree (drag to reorder, duplicate, app-rule chips); palette with tabs Actions and Tiles from `/api/v1/catalog`, searchable, draggable onto keys |
| Centre | Device mirror in a drawn bezel at integer scale (1x or 2x, nearest neighbour, so dither and antialiasing are honest). Overlay layer above the canvas for selection, drop targets and span handles. Grid picker (cols and rows 2..5). `Mirror \| Edit` switch. Badge: `verified n/m`, `simulated`, or `offline` |
| Right | Inspector for the selection. Key: tile or action, params form generated from JSON Schema, face (icon browser over Lucide + installed apps + file drop, label, tone swatches, plate style, layout), gestures (tap / long / double as action-step lists), states (`when` -> `set` rows with a live true/false indicator), offline behaviour, cost readout (asset bytes, cold-load time at the current baud). Nothing selected: page settings and profile rules |
| Bottom drawer | Variables (live values, click to insert a reference), Events (device events and action results), Logs (daemon, plugins, device) |

Field kinds for generated forms (from JSON Schema `type` plus the `x-streamy` hint): string,
multiline, template string (with `${}` completion and resolved-value preview), number (input or
slider from `minimum` / `maximum`), boolean, enum, `app` (installed-app picker with icons),
`hotkey` (chord recorder), `icon`, `color` (tones first), `file`, action-step list (recursive).
Plugins cannot ship custom HTML.

Interactions: drag from palette to cell; drag key to key (swap) or to a page in the tree; corner
handle resizes spans snapped to the grid; multi-select; copy / cut / paste / duplicate; arrow keys
move the selection; Delete clears; Cmd-Z / Shift-Cmd-Z.

### 5.2 State and persistence

- One normalised store: `doc` (profiles, pages, keys from `/api/v1/config`), `rev`, `selection`,
  `catalog`, `device`, `mirror`, `pending` (unsent commands).
- Every edit is a command `{ apply(doc), invert(doc), ops: ConfigOp[] }`. Commands give undo / redo
  and optimistic local apply.
- **No Save button.** Pending commands are flushed 400 ms after the last edit as one
  `POST /api/v1/config/patch { baseRev, ops }`. On 200 the store adopts the new `rev`. On 409
  (the file changed on disk, or another client wrote) the editor refetches the config and re-applies
  its pending commands on top; a command that no longer applies is dropped with a toast.
- The daemon pushes the changed pages to the device (debounced 150 ms). Nothing reboots.
- While `selection` is inside a page, the editor sends `{ type: 'editing', page }`; the daemon
  pauses app-aware switching and shows that page. Leaving the page resumes it.

### 5.3 Daemon API

Base `http://127.0.0.1:47800`. Bound to 127.0.0.1 only. Every `/api/` request needs
`Authorization: Bearer <token>` (token in `.streamy/token`, mode 0600, injected into the served
`index.html` as `<meta name="streamy-token">`); requests with an `Origin` header other than
`http://127.0.0.1:<apiPort>` or `http://localhost:<apiPort>` (the port the daemon actually bound,
`DaemonOptions.apiPort`, default 47800) are refused. Bodies and replies are JSON unless noted.

| Method and path | Request | Response |
|---|---|---|
| `GET /` , `GET /assets/*` | | Editor bundle |
| `GET /api/v1/status` | | `{ version, rev, device: { connected, sim, fw, bootId, baud, mode, brightness, safe }, link: LinkStats, profile, page, switching: { mode, paused }, assetBytesSent, pressLatMs, permissions }` |
| `GET /api/v1/config` | | `{ rev, config, yaml, errors }` |
| `POST /api/v1/config/patch` | `{ baseRev, ops: ConfigOp[] }` | 200 `{ rev }`, 409 `{ rev }`, 422 `{ errors: ConfigIssue[] }` |
| `GET /api/v1/config/history` | | `[{ id, at, rev }]` |
| `POST /api/v1/config/history/:id/restore` | | `{ rev }` |
| `GET /api/v1/catalog` | | `{ plugins: [{ id, name, version, status, error?, settingsSchema?, actions: [{ id, title, description?, icon?, paramsSchema, defaultFace? }], tiles: [{ id, title, description?, icon?, paramsSchema, offline? }] }], themes, tones }` |
| `GET /api/v1/icons?q=&set=lucide\|apps&limit=60&offset=0` | | `{ total, items: [{ ref, name }] }` |
| `GET /api/v1/icons/render?ref=&px=64&tone=` | | `image/png` |
| `GET /api/v1/apps` | | `[{ bundleId, name, path }]` |
| `POST /api/v1/preview/key` | `{ profile, page, key: KeyDef }` | `image/png` (nothing is committed) |
| `GET /api/v1/assets/:id.png` | | Decoded asset as `image/png` |
| `POST /api/v1/upload?name=` | raw file body | `{ ref: "file:assets/<name>" }` |
| `POST /api/v1/device/press` | `{ profile, page, key, gesture }` | `{ result: ActionResult \| null }` (runs the real action path, `source: 'editor'`) |
| `POST /api/v1/device/command` | `{ op: 'brightness' \| 'homeGesture' \| 'swipeUp' \| 'showPage' \| 'resync' \| 'bench' \| 'verify' \| 'reboot', ... }` | op-specific |
| `POST /api/v1/switching` | `{ mode?, paused? }` | `{ mode, paused }` |
| `GET /api/v1/vars` | | `{ [ref]: VarValue }` |
| `POST /api/v1/expr/check` | `{ source, kind: 'expr' \| 'template' }` | `{ ok, deps, value?, error?: { pos, message } }` |
| `GET /api/v1/doctor` | | Same report as `streamy doctor` |
| `POST /api/v1/test/frontmost` | `{ bundleId, name }` | `{ ok }`. Makes `FakeMac` report that app as frontmost and fire `onFrontmost`. **Only exists with `--fake-mac` (or `--sim`)**; otherwise 404 |
| `POST /api/v1/test/exec-script` | `{ rules: [{ match, code?, stdout?, stderr?, delayMs? }] }` | `{ ok }`. Scripts `FakeExec` replies by command prefix. Same availability |
| `GET /api/v1/test/calls` | | `{ mac: [{ method, args }], exec: [{ cmd, cwd }] }`, the recorded `FakeMac` / `FakeExec` calls, so a test can assert what an action did. Same availability |

WebSocket `ws://127.0.0.1:47800/api/v1/ws?token=<token>`:

| Direction | Frame | Shape |
|---|---|---|
| C -> S | text | `{ type: 'subscribe', topics: ('status' \| 'config' \| 'mirror' \| 'vars' \| 'events' \| 'logs' \| 'cost')[] }` |
| C -> S | text | `{ type: 'editing', page: { profile, page } \| null }` |
| C -> S | text | `{ type: 'mirror.touch', phase: 'down' \| 'move' \| 'up', x, y }` (drives the sim; with hardware attached it is a test press on the key under the point) |
| S -> C | text | `{ type: 'status', ... }` (same shape as `GET /status`), on change, at most 2 per second |
| S -> C | text | `{ type: 'config', rev, source: 'api' \| 'file', errors }` |
| S -> C | text | `{ type: 'mirror.state', page, pressed: number[], mode, simulated, verified: { checked, matched, skipped } }` |
| S -> C | text | `{ type: 'vars', changes: { [ref]: VarValue } }` |
| S -> C | text | `{ type: 'event', at, kind: 'key' \| 'action' \| 'page' \| 'device', ... }` |
| S -> C | text | `{ type: 'log', at, level, source: 'daemon' \| 'plugin' \| 'device', tag, msg }` |
| S -> C | text | `{ type: 'cost', page, keys: [{ key, bytes, coldMs }] }` |
| S -> C | binary | Mirror rect: `u8 1, u8 0, u16 x, u16 y, u16 w, u16 h` (little-endian, 10 bytes) then `w*h` RGB565 little-endian pixels. A full 480x480 rect follows every `subscribe` to `mirror` |

### 5.4 Live mirror

- The pixels come from a `SimDevice` inside the daemon (section 7.1), fed by a message-level tee of
  the real session. The browser only expands RGB565 to RGB888 by bit replication and blits. It
  never lays out text and never re-renders an ink, so Skia-in-Node versus browser-canvas
  differences cannot appear.
- Mirror mode shows the real page, real presses (the device's `ev.key` are applied to the twin),
  patches and mode changes as they happen. Clicking a key calls `device/press`.
- `verify` asks the device for `fbCrc` of every exact rect on the visible page (section 7.1) and
  compares with the twin: badge `verified n/m`. With no hardware the badge reads `simulated`.
- With `--sim`, `--baud` and `--corrupt` on the CLI throttle and corrupt the in-memory duplex so
  cold-load cascades look as they will on the cable.

### 5.5 Editor design tokens

```css
:root {
  --sy-bg: #0B0C0F;        --sy-panel: #14161A;     --sy-panel-2: #1B1E24;   --sy-line: #262A31;
  --sy-ink: #EEF0F3;       --sy-ink-dim: #A0A5AC;   --sy-ink-mute: #5E646B;
  --sy-accent: #83C1FF;    --sy-ok: #5EDB81;        --sy-warn: #F4BF3F;      --sy-err: #FC5855;
  --sy-radius: 10px;       --sy-radius-sm: 6px;     --sy-gap: 8px;           --sy-pad: 12px;
  --sy-font: "Inter", system-ui, sans-serif;        /* 13px / 1.4, 600 for headings */
  --sy-mono: "JetBrains Mono", ui-monospace, monospace;   /* 12px */
  --sy-fast: 120ms;        --sy-ease: cubic-bezier(0.2, 0, 0, 1);
}
```

The tone and signal variables are overwritten at runtime from the active device theme, so the
editor chrome and the glass share one palette. Pane widths: left 264 px, right 320 px, drawer
200 px (collapsible). Minimum window 1180 x 720.

---

## 6. Visual design system for the 480 x 480 glass

Language: **Obsidian**. Lacquered slabs on black glass, coloured ink, tabular mono numerals.
Depth comes from light on edges, not from drop shadows, because the background is black.
One signature element, the light pipe, carries idle / active / busy state on every key.

### 6.1 Grid geometry

Status strip: 28 px at the top (per page; a page may hide it). Grid area: 480 x 452 at `y = 28`
(480 x 480 without the strip). The area is fully tiled by cells; there are no leftover gutters.

```
colW[i] = floor(480 / cols) + (i < 480 mod cols ? 1 : 0)
rowH[j] = floor(H / rows)   + (j < H mod rows   ? 1 : 0)        H = 452 or 480
cell(c, r, cs, rs) = union of the spanned cells
ins    = 5 when max(cols, rows) <= 3, 4 when it is 4, 3 when it is 5
radius = 28 / 22 / 18 for the same three classes; superellipse exponent 5
```

| Grid | Cell (w x h) | Body (w x h) | Visible gap | Body in mm (0.15 mm per px) |
|---|---|---|---|---|
| 2 x 2 | 240 x 226 | 230 x 216 | 10 | 34 x 32 |
| 3 x 3 (default) | 160 x 151 / 150 | 150 x 141 / 140 | 10 | 22 x 21 |
| 4 x 3 | 120 x 151 / 150 | 112 x 143 / 142 | 8 | 17 x 21 |
| 4 x 4 | 120 x 113 | 112 x 105 | 8 | 17 x 16 |
| 5 x 5 | 96 x 91 / 90 | 90 x 85 / 84 | 6 | 13 x 13 |
| 3 x 3, no strip | 160 x 160 | 150 x 150 | 10 | 22 x 22 |

Cols and rows are each 2..5 per page; spans are free rectangles. The smallest body (84 px) is
still 1.8 times the 46 px touch target.

### 6.2 Key anatomy

Back to front, 3 x 3 body (150 x 141) as the reference; other sizes scale by the table below.

1. **Plate** (host-rendered, cell-sized, opaque): page background in the gutter, superellipse
   body with a vertical gradient, 4x4 ordered-dithered to RGB565.
2. **Rim light**: 1 px inner top edge, white at 11%, fading to 0 by mid-height down the sides.
   **Rim shade**: 1 px inner bottom edge, black at 40%. Both baked into the plate.
3. **Light pipe** (native `rect` layer): 3 px high, 40% of the body width, centred, 6 px above the
   body's bottom edge, radius 1, in the key's tone. Opacity 30% idle, 100% active; becomes a 20 px
   scanner while busy.
4. **Ink**: icon centred at 42% of the body height; label centred, 10 px side padding, its box
   ending 14 px above the body bottom.
5. **Live layers**: value text, arc, bar, sparkline, countdown.
6. **Ring** (fx only): 2 px inner ring following the body shape.

| Class (max of cols, rows) | Line icon | App icon | Label | Label fallback | Line height |
|---|---|---|---|---|---|
| 2 or 3 | 64 px, stroke 1.75 | 88 px | Inter 600, 18 px | 16 px, then two lines at 16 px, then ellipsis | 22 px |
| 4 | 48 px | 64 px | Inter 600, 16 px | two lines at 16 px on tall spans, then ellipsis | 20 px |
| 5 | 36 px | 48 px | Inter 600, 16 px, one line (icon-only recommended) | ellipsis | 20 px |

Layouts (host-side presets in `@streamy/scene`; `Text` and `Canvas` allow free placement):

| Layout | Content |
|---|---|
| `stack` (default) | Icon over label |
| `hero` | Caption (Inter 600 16 px, `dim`) top-left inset 12; `Value xl` (num56) centred at 46% |
| `value` | Caption top-left; `Value lg` (num32) left-aligned at mid height; sparkline 28 px high along the bottom, inset 8 |
| `meter` | Arc diameter 96 (72 on 4 columns), stroke 8, sweep 135 deg to 45 deg (270 deg); 40 px icon or `Value md` inside; label below |
| `bleed` | Art fills the body; 40 px bottom scrim (black 0 -> 55%); label over it; rim light kept |

Plate styles and states (every variant is one shared asset per cell size):

| Style | Normal `pl[0]` | Pressed `pl[1]` | Active `pl[2]` | Ghost `pl[3]` |
|---|---|---|---|---|
| `slab` | #22262D -> #15181D | #101216 -> #15181D (inverted), rim light off, 2 px inner top shade at 35% black | The tone's `tint` gradient | No fill, 1 px outline white at 8% |
| `tint` | Tone tint top -> bottom | Tone press top -> bottom, rim light off | Tint + 1 px outline in the tone at 60% | same ghost |
| `solid` | Tone solid top -> bottom, 5 px glow of the tone at 35% into the gutter; ink flips to #0A0C10 | Solid darkened 12%, no glow | same as normal | same ghost |
| `ghost` | The ghost plate | Slab pressed | Ghost | Ghost |
| `bleed` | Art | Art darkened 18% | Art + 1 px tone outline | Art at 35% over `bg` |

### 6.3 Palette

Neutrals and signals:

| Token | Hex | Use | Contrast |
|---|---|---|---|
| `bg` | #050608 | Page background, gutters, strip | |
| `plateTop` / `plateBot` | #22262D / #15181D | Slab gradient | |
| `pressTop` / `pressBot` | #101216 / #15181D | Slab pressed | |
| `ink` | #EEF0F3 | Labels, values | 13.3:1 on plateTop, 15.6:1 on plateBot |
| `dim` | #A0A5AC | Captions, units, strip title | 6.1:1 on plateTop, 8.2:1 on bg |
| `mute` | #5E646B | Decorative only (hairlines, empty dots). **Never text** (2.5:1) | |
| `inkOnSolid` | #0A0C10 | Ink on solid plates | at least 5.4:1 |
| `ok` / `warn` / `err` | #5EDB81 / #F4BF3F / #FC5855 | Result rings, link dot, badges | |

Tones. Ink colours sit at OKLCH L 0.80, C about 0.13, so no tone shouts. Plate colours are derived
from the ink's hue `H`: tint = `oklch(0.27 0.045 H)` -> `oklch(0.20 0.040 H)`,
solid = `oklch(0.74 0.145 H)` -> `oklch(0.64 0.150 H)`, press = `oklch(0.17 0.035 H)` ->
`oklch(0.21 0.040 H)`, chroma reduced until in sRGB gamut. The table is normative
(`packages/render/src/tones.ts` must reproduce it; a Jest test pins it).

| Tone | Ink | Tint top / bottom | Solid top / bottom | Press top / bottom |
|---|---|---|---|---|
| amber | #F3AE58 | #34220B / #211201 | #E4982F / #C07B03 | #190C01 / #241503 |
| ember | #FF9F7F | #391E15 / #250F08 | #F78863 / #D66741 | #1C0904 / #28110A |
| rose | #FF99A7 | #391D21 / #250E11 | #F78193 / #D66075 | #1C080B / #281014 |
| orchid | #F59CD8 | #351D2D / #220E1C | #E684C8 / #C664A9 | #190914 / #24111E |
| violet | #CBAAFF | #2A2139 / #191125 | #BB93F7 / #9D73D7 | #120B1C / #1C1428 |
| azure | #83C1FF | #14283C / #061727 | #5FB0FE / #3490E2 | #04101E / #08192A |
| cyan | #37D2F2 | #042C34 / #001A20 | #00BFDF / #099DB7 | #001318 / #001C23 |
| mint | #5ED8A9 | #0D2D21 / #011C11 | #2DC794 / #02A578 | #00140C / #031E14 |
| lime | #A2CE72 | #1F2B12 / #101A05 | #8CBD53 / #6D9D2C | #0A1203 / #121C07 |

- Every tone ink is at least 8.8:1 on the slab; `inkOnSolid` is at least 5.4:1 on every solid.
- `neutral` uses `ink` for icons and `dim` for the pipe. `profile` resolves to the profile's tone.
- A profile without a tone gets one from its app icon: dominant hue on the host, snapped to the
  nearest tone.
- Semantics are fixed: errors and recording use `err`, running timers amber, success `ok`.
- Line icons are drawn in the key's tone; labels in `ink`.

### 6.4 Type and icons

| Role | Family and weight | Size | Where it is rendered |
|---|---|---|---|
| Label | Inter 600 | 18 / 16 | Host (Skia) into A8 ink |
| Caption | Inter 600 | 16 | Host into ink; device `ui16` for live captions |
| Live text | Inter 600 | 16 / 18 | Device fonts `ui16` / `ui18` (Latin-1) |
| Value sm / md | Inter 600 | 16 / 18 | Device `ui16` / `ui18` |
| Value lg / xl | JetBrains Mono 500 / 300 | 32 / 56 | Device `num32` / `num56` (tabular by construction) |
| Idle clock | JetBrains Mono 200 | 112 | Device `num112` |
| Strip title and clock | Inter 600 | 16 | Device `ui16` |

- Fonts: `@fontsource/inter` and `@fontsource/jetbrains-mono` (both OFL-1.1). The host registers
  the `latin` and `latin-ext` files with Skia under the stack
  `"Inter", "Inter Ext", "Apple Color Emoji"`; `tools/gen_fonts.sh` feeds the `latin` `.woff`
  files to `lv_font_conv`. If Skia or `lv_font_conv` rejects a `.woff`, convert once to `.ttf` in
  the script (M2 checks this).
- Legibility floor: no text below 16 px anywhere on the glass; labels 18 px on 3 columns or fewer.
  Emoji, non-Latin-1 text and any other typeface always travel as ink.
- Icons: `lucide-static` (ISC) SVGs, `stroke-width` 1.75, rendered at the target pixel size with
  `currentColor` forced to white and stored as A8 (tinted on the device). App icons come from
  `MacBridge.appIcon` at 256 px, transparent insets trimmed, downscaled with Skia's high-quality
  filter, stored as RGB565A8. App icons and emoji are rendered locally for this one user and are
  never committed to the repo.

### 6.5 Status strip (native, 28 px)

Background `bg`, 1 px bottom hairline white at 5%. Left: 8 px tone dot at x = 12, then the page or
profile title in `ui16` `dim` at x = 28. Centre: page dots when the ring has more than one page
(5 px dots, 7 px gap, `mute`; the active one is a 14 x 5 pill in `ink`). Right: `%H:%M` in `ui16`
`ink`, right-aligned at x = 452, then a 6 px link dot at x = 462 (`ok` live, `warn` stale or busy,
hollow `dim` ring when gone). In modes gone, hostSleep and hostLock the title is replaced by the
caption.

### 6.6 Motion

The panel shows 37.7 frames per second (26.5 ms each). Scan-out already pulls 17.4 MB/s from
PSRAM. Rule: never move pixels that do not change; budget pixels per frame, not milliseconds.

| Effect | Spec | Easing |
|---|---|---|
| Press-in | 1 frame: pressed plate, content down 2 px | step |
| Release | Back to the state plate after at least 80 ms pressed | step |
| Result ok | 2 px ring in `ok`, opacity 100% -> 0 over 8 frames (212 ms) | linear |
| Result err / deny | Ring in `err`, two pulses (3 frames on, 2 off, 3 on), content nudged 3 px left then right | step |
| Result warn | Ring in `warn`, one 8-frame fade | linear |
| Busy | Pipe becomes a 20 px scanner, 12 px per frame, after an action has been pending 250 ms | linear, ping-pong |
| Value change | Arc and bar ease to the new value over `an` (default 300 ms); text swaps; sparkline shifts one sample | ease-out (LVGL `lv_anim_path_ease_out`) |
| Page change | CASCADE: tiles are revealed in groups, one group per frame, within `pxBudget` (default 72,480 px = three 3 x 3 cells). `diag` for profile switches, `left` / `right` for swipes. Unchanged keys do not visibly change | step per tile |
| Attention pulse | Ring in the key's tone, 3 pulses, then static. Only for: timer finished, recording, error | step |
| Backlight | 14-bit LEDC fade through the gamma 2.2 curve: wake 200 ms, dim 600 ms, sleep 1000 ms | hardware fade |
| Idle clock drift | Offline page content shifts 1 px every 5 s inside a 24 x 24 px box | step |

Not used: full-screen alpha, slides, snapshots, transform scale or rotation, runtime masks, blur,
finger-tracked scrolling, permanently animating keys. The active state is static (active plate,
pipe at 100%).

### 6.7 States

| State | Trigger | Look |
|---|---|---|
| Normal | | `pl[0]`, pipe 30% |
| Pressed | Finger down on the key | `pl[1]`, content +2 px, rim light off |
| Active | `st` bit0 (frontmost app, toggle on, timer running) | `pl[2]`, pipe 100% |
| Busy | `st` bit2 (action pending more than 250 ms) | Pipe scanner |
| Disabled | `st` bit1 | Ghost plate, layers at `ghostOpa` (40%) |
| Host away (stale) | 3 s without a frame | Only the strip's link dot turns amber |
| Host away (gone) | 6 s without a frame | Keys with `off = 0` become ghost in place; `off = 1` keys unchanged |
| Offline page | 20 s without a frame (`goneMs`), or host asleep | Clock in `num112`, date in `ui18` `dim`, caption, running timers as rings, brightness keys |
| Error | `fx err` | Ring pulses + nudge; the key returns to its previous state |
| Missing asset | Ink or plate not yet on the device | Flat rect fallback for the plate; the ink layer is skipped until it lands |

Legibility gate (M4): photograph the glass at 60 cm with an 18 px label, a 16 px strip clock and a
`num32` value. If the 18 px label is not comfortably readable, the scale moves to 20 / 18 before
any plugin or layout work depends on it.

---

## 7. Simulator contract and test strategy

### 7.1 `@streamy/simulator`

`SimDevice` is the device side of the protocol in TypeScript: link reducer in role `device`, scene
model, gesture engine, mode machine, timers, asset store and an RGB565 compositor. It is the Jest
harness, the `--sim` device, the Playwright target and the editor mirror. It uses no real timers
and no wall clock: time only moves through `advance()`.

```ts
export interface Rect { readonly x: number; readonly y: number; readonly w: number; readonly h: number }
export interface SimOptions {
  readonly caps?: DeviceCaps;                 // default: the v1 firmware caps from section 1.6
  readonly rotation?: 0 | 90 | 180 | 270;     // affects touch mapping only; the framebuffer is logical
  readonly bootId?: number;
  readonly fonts: FontSet;                    // parsed lv_font_conv .bin files (ui16 ... num112)
  readonly store?: SimStore;                  // persistence across powerCycle(); in-memory by default
  readonly resetOnOpen?: boolean;             // emulate the DTR/RTS reset
  readonly bootMs?: number;                   // default 900
}
export class SimDevice {
  constructor(opts: SimOptions);

  // Byte-level peer: tests and --sim
  attach(duplex: ByteDuplex): void;

  // Message-level: the mirror tee. No link, no ACKs, no events sent anywhere.
  applyHostMessage(msg: Message): Message | undefined;     // returns the reply the firmware would send
  applyDeviceEvent(msg: Message): void;                    // real ev.key / ev.page / ev.state from hardware

  // Deterministic time and input
  advance(ms: number): void;
  touch(sample: { readonly x: number; readonly y: number; readonly down: boolean }): void;
  powerCycle(): void;                                      // ROM banner text, new bootId, restore from store
  softReset(resetReason: number): void;                    // banner + deep-sleep hop timing + ANNOUNCE

  // Observation
  framebuffer(): Uint16Array;                              // 480 * 480, logical orientation
  takeDirtyRects(): Rect[];
  fbCrc(r: Rect): number;                                  // same definition as sys.cmd fbCrc
  exactRects(page?: number): Rect[];                       // regions built only from exact-class pixels
  model(): SimModel;                                       // pages, shown, mode, timers, assets, backlight
  takeEvents(): Message[];                                 // D->H messages emitted since the last call
}
```

Exactness classes (what "the mirror matches the glass" means):

| Class | Content | Guarantee |
|---|---|---|
| Exact | Plates, `img` layers of every format (A8 tint uses the normative blend in 2.2), the strip background, square `rect` fills at opacity 255 | Bit-identical to the firmware. `fbCrc` must match on hardware |
| Near | `txt` (drawn from the same glyph bitmaps as the firmware fonts; single line, dots, or greedy word wrap), `bar`, rounded `rect`, the flat plate fallback | Same glyph shapes and advance widths; antialiased edges may differ by one level |
| Approximate | `arc`, `spark`, ring fallback, toast | Same geometry and colour; edge pixels differ |

`exactRects()` returns the cell rects of keys that contain only exact-class pixels. The editor's
`verified n/m` badge and the milestone checks use those rects only.

### 7.2 Host tests (Jest)

| Package | What is tested |
|---|---|
| `protocol` | Every hex vector in section 1 (`vectors.test.ts`); `fixtures/link` and `fixtures/proto`; fault injection: 10,000 messages across `memoryDuplexPair` with `flipRate 1e-3`, `dropRate 1e-2`, `dupRate 1e-2`, boot text injected mid-stream -> delivered exactly once, in order; baud ladder convergence when a rung is lossy; `pnpm gen` is idempotent |
| `expr` | Grammar, dependency tracking, error positions |
| `scene` | Grid geometry table of 6.1; lowering to v1 caps and to `BASELINE_CAPS`; diff produces minimal patches; layer limit merge |
| `render` | Tone table of 6.3; blob header and id (the 2x2 vector in 1.7); dither determinism; goldens are blob ids, regenerated deliberately on a Skia bump |
| `simulator` | `fixtures/behaviour` (gestures, local nav, timers, mode machine); `fixtures/scenes` (`fbCrc` of exact rects); `fixtures/blend` |
| `config` | Round trip keeps comments and `x-*` keys; `patch` with stale `baseRev` conflicts; invalid hand edit keeps the last good config; self-write is ignored by the watcher |
| `plugins-core` | Each action and tile against `FakeMac` / `FakeExec`; pomodoro phases across a simulated host loss |
| `core` | `DeviceSession` against `SimDevice`: cold connect, warm reconnect (0 asset bytes), device reset mid-transfer (the next session's first `asset.begin` succeeds), corrupt transfer -> ERR 6 -> retry, duplicate HELLO with the same nonce does not stall the session, request timeouts and retries (1.7), hot reload does not reopen the transport. Serial open: a spy on the binding fails the test if `set` is ever called with only one of `dtr` / `rts`, or before open completes (1.2) |
| `sdk-testing` | `createTestHost` mounts tiles and lowers them through `scene`; `FakeMac` / `FakeExec` record calls |
| `editor` | Store commands (apply / invert), span validation, schema-form rendering (React Testing Library) |

Playwright (`pnpm e2e`) starts `streamy up --sim --home <tmp> --no-open` and asserts on **model
and protocol state, never on pixel goldens**: drag a tile from the palette onto a key and read the
YAML on disk; edit a label and check `GET /config` plus a preserved comment; press a key on the
canvas and wait for the `event` with the fake action's result (scripted through
`POST /api/v1/test/exec-script`, read back with `GET /api/v1/test/calls`); inject a frontmost-app
change with `POST /api/v1/test/frontmost` and read `profile` from `/status` (these endpoints
exist only because `--sim` implies `--fake-mac`, 4.8); make an invalid hand edit and expect the error banner while
`/status` still reports the previous page.

### 7.3 Firmware host tests (`firmware/host_test`, ctest)

The portable components build on macOS with the stock clang. LVGL 9.6.0 is fetched at the pinned
tag and renders into a 480 x 480 memory framebuffer through the same partial-flush path.

| Suite | Input | Assertion |
|---|---|---|
| `link_cobs_crc`, `link_arq` | `fixtures/link/*.json` | Same frames, text and noise counts as the TS implementation; ARQ survives scripted loss, duplication and reordering |
| `proto_codec` | `fixtures/proto/*.json` | Decode then encode is byte-identical; unknown keys and types are skipped without error |
| `blend` | `fixtures/blend/mix565.json` | LVGL's `lv_color_16_16_mix` equals the fixture (the same file the simulator is tested against) |
| `gesture`, `mode`, `timers` | `fixtures/behaviour/*.json` | Same emitted events and model state as `SimDevice` |
| `scene_render` | `fixtures/scenes/*.json` | CRC of every exact rect equals the fixture's value (produced by `SimDevice`); near and approximate regions differ by at most 24 per channel on at most 2% of their pixels |
| `assets` | Blob vectors, truncated and corrupted blobs | Accept, reject with the right error code, never read out of bounds (built with ASan + UBSan) |

**Drift guard:** every behaviour implemented in both the firmware and `SimDevice` (press state,
gesture arbitration, local navigation, timers, mode machine, patch semantics) gets an event-script
fixture in `fixtures/behaviour/` that both ctest and Jest run, in the same milestone that adds the
behaviour. A behaviour without a fixture is not done.

On hardware: `streamy push-test` plays a scene fixture over the real link and compares `fbCrc` of
its exact rects with the fixture, so a bring-up step can be checked from the Mac without anyone
looking at the panel.

---

## 8. Milestones

Two tracks run in parallel. The host track (M1, M2, then M9 and M10 against the simulator) never
waits for firmware. The firmware track is M3 to M8. Hardware integration points are M5 (link),
M6 (scene) and the device halves of M9 and M10. Each milestone retires one risk and has a check
that is a command or a log line.

| # | Track | Deliverable | Verification (all must pass) |
|---|---|---|---|
| M0 | both | pnpm workspace scaffold (lint, prettier, jest, tsc), toolchain facts, port facts | `pnpm -v` prints `12.23.0`. `pnpm install && pnpm typecheck && pnpm lint && pnpm test` exit 0. `. ~/esp/esp-idf/export.sh && idf.py --version` prints `ESP-IDF v5.5.6`. `uvx esptool --port /dev/cu.usbserial-110 get-security-info` shows secure boot and flash encryption disabled. `shasum -a 256 .re/device/factory-dump-16mb.bin` recorded in `docs/bringup.md`. `pnpm tsx tools/port-reset-probe.ts /dev/cu.usbserial-110 20` prints `resets=<n>/20` (B1; the probe clears both lines in one call, so 0 is expected) |
| M1 | host | `@streamy/protocol`: schema + codegen, COBS, CRC, frames, link reducer, CBOR codec, fixtures | `pnpm --filter @streamy/protocol test` green, including `vectors.test.ts` (every vector in section 1) and the 10,000-message fault-injection test. `pnpm gen && git diff --exit-code` is clean |
| M2 | host | `expr`, `scene`, `render`, `simulator`, minimal `core` (`streamy up --sim`), **visual gate 1** | `pnpm test` green for those packages. `streamy up --sim --no-open` then `curl -s -H "Authorization: Bearer $(cat ~/.config/streamy/.streamy/token)" http://127.0.0.1:47800/api/v1/status` contains `"sim":true` and `"mode":"live"`. `pnpm --filter @streamy/render exec tsx scripts/visual-gate.ts` writes `docs/img/gate-3x3.png` (3 real app icons, 4 tones, a stats tile, a pomodoro) beside espdesktop's `4848s040-hero.jpg`; the user accepts it or the tokens change before M6 |
| M3 | fw | Boot skeleton, reset guard, crash counter, XIP on, panel + backlight, test patterns, `!` console | Flash succeeds. Log: `sy_boot: reset=POWERON ... safe=0`, `psram=8388608`, `sy_panel: ok`. `!reboot` -> next boot logs `reset=DEEPSLEEP orig=SW hop=1`. `!panic` -> `orig=PANIC hop=1` (B2). Three `!panic` within 10 s of boot each -> `safe=1`. `!pattern 1`: user confirms bars read red, green, blue, white left to right with a 1 px white border on all four edges (B9). Two `!stat` lines 10 minutes apart both show `swap_to=0` (B8). With `SY_RESET_HOP=n`, `!reboot` and `!panic` come back and the user confirms by eye that the image is correct (B2); if so the default flips to off. **Flash-write gate**: 1000 NVS writes plus a raw 4 KB erase/program loop in the `store` partition run while the panel animates; `swap_to=0` and `fbCrc` of a static pattern is unchanged. `python firmware/tools/sdkconfig_gate.py` passes (3.8). DTR toggle effect on red noted in `docs/bringup.md` |
| M4 | fw | GT911, LVGL in P2 mode with rotation, fonts, native strip, bench, **legibility gate** | Log: `sy_touch: gt911 addr=0x5D` or `0x14` (B4). `!touch`: four corners and the centre within 10 px, exactly one down and one up per tap. `sy_bench:` line recorded (B5, B11, B12). After a 30-minute animated soak `!stat` shows `swap_to=0`, `int_min>=48000` (B3), at least 25% of every task stack free and `largest` within the gates of 3.7. `LCD_RGB_RESTART_IN_VSYNC` A/B recorded. Photo at 60 cm accepted (section 6.7) |
| M5 | fw + host | `sy_link` + `sy_proto` on hardware; the host link worker, `streamy link-test` and `streamy doctor` (incl. `--soak`) | ctest `link_*` and `proto_codec` green. `streamy link-test` prints `up baud=<n> bootId=<hex>`. `streamy doctor --soak` prints the per-rung table (B6, B7); pass = 1 MiB echoed each way with matching SHA-256 at the chosen rung, goodput at least 20 KB/s, `rxOverrun=0`. Link recovers within 8 s from: unplug and replug, `kill -9` of the daemon and restart, the reset button, `sys.cmd reboot`. 20 daemon restarts logged with the number of device resets |
| M6 | fw + host | Scene on the device: theme, pages, patches, native layers, press feedback, gestures, ring + cascade, brightness, mode machine, `fbCrc`. Host: `DeviceSession` (hello, reconcile without assets), `PatchScheduler`, `streamy push-test`, `status`, `logs --device` | Behaviour fixtures green in ctest and Jest. `streamy push-test --page fixtures/scenes/grid3x3-flat.json` prints `exact rects: 9/9 match`. Tapping a key prints `ev.key tap p=1 k=4` in `streamy logs --device`. `streamy status` shows `pressLatMs` p50 at most 45 and max at most 80. Killing the daemon: link dot amber at 3 s, ghost keys at 6 s; restarting it returns to live without a device reboot |
| M7 | fw + host | Assets: transfer (host-chosen ids, two staging slots, packs), inflate, RAM cache, plates and inks, **visual gate 2**. Host: `AssetSync` and the `Renderer` integration | `streamy push-test --page fixtures/scenes/desk-icons.json` prints all exact rects matching. Cold and warm page times, the per-asset overhead `o` and the final round trip `R` are printed and the 1.8 cost model and its constants are replaced by the measured numbers (no tolerance against the planning table: it only has to be reported). 400 distinct inks pushed across 16 pages: no crash, evictions happen, no ERR 4 for an unpinned asset, `psram_min>=1048576`, cache-arena `largest>=65536` while `cacheUsed<90%`. A 3x3 page with 9 tones and all four states stays within its 786,432 B plate budget. A flipped byte in a transfer gives ERR 6 and the retry succeeds. Side-by-side photo of the glass and espdesktop's hero accepted by the user |
| M8 | fw + host | LittleFS store, scene persistence, offline and lock pages, timers across host loss | With the daemon stopped, power-cycle: the last page is on the glass, log `first_frame_ms<=1000` and `sy_scene: restored ... ms<=1500`. Reconnect: `streamy status` shows `assetBytesSent=0`. A pomodoro keeps counting with the daemon killed and its `ev.timer` arrives after reconnect. 30-minute soak with periodic store writes: `swap_to=0`. The offline page appears 20 s after the last valid frame (20 s after the daemon is killed, ghosting at 6 s) |
| M9 | host (+ device) | Daemon complete: config store, plugin host, action runner, built-ins, `MacBridge`, profile switching, `streamy init` | `pnpm test` green (`config`, `plugins-core`, `core`). With `examples/demo.yaml` (installed by `streamy init --demo`, shell enabled) on the device each of these works from a real key: launch app, open URL, hotkey, shell command (ok and err flash), media, volume, clock, pomodoro, CPU stats, multi-action. `streamy init` (the starter config) is checked separately: it loads, shows the Dock apps, clock, pomodoro, stats, media and volume, and leaves `core.shell` off. A hand edit of `streamy.yaml` reaches the glass within 1 s; an invalid edit shows a toast and the deck stays up. Switching VS Code <-> Safari flips the profile within 300 ms of focus with the helper, 700 ms with polling. `streamy doctor` prints TCC status with the grantee |
| M10 | host (+ device) | Editor with live mirror | `pnpm e2e` green against `--sim` (section 7.2). On the device: an edit in the editor appears on the glass within 1 s, physical presses show in the mirror, and the badge reads `verified n/n` |

### 8.1 Cut line for v1

**In v1 (M0 to M10):** everything above. One `streamy.yaml`; tap, long and double actions;
`states` with the expression subset; the built-in `core` plugin (launch, URL, hotkey, type, shell,
media, volume, multi-action, nav, brightness, app, clock, pomodoro, stats); app rules by bundle id;
user plugins with hot reload; editor with mirror; USB serial only.

**Out of v1 (do not build, do not stub beyond what this file reserves):** Wi-Fi, BLE, WebSocket
transport, OTA over the link, pairing; on-device PNG / JPEG, binfont loading, wallpaper, baked
full-page backdrops, screen grab; slides, fades, drag / dial / slider; native `ask` overlay
(`confirm()` uses the overlay page); permissions enforcement, Keychain secrets, `ctx.fetch`
gating, triggers, presets, expression functions and pipes; macro `parallel` / `repeat` / `wait`
and named macros; multi-file profiles and migrations; light theme; flex layout engine; native key
synthesis helper; LaunchAgent; a C-versus-TS SSIM gate; a caps-removed firmware variant.

**If time runs short, cut in this order** (never the editor, the nine required built-ins, the
link worker or persistence): 1. double tap; 2. `spark` layer (stats falls back to `Value` + `Bar`);
3. lock page; 4. 5 x 5 grids and 90 / 270 degree rotation; 5. flash eviction (store until full,
then RAM only); 6. `HelperBridge` (polling only); 7. `/history` and `/theme` routes (snapshots are
still written); 8. `verify` badge (keeps `simulated` / `live`).

**After v1, in order:** `HelperBridge` push events and a separately built key helper; mono-first
progressive icons; native `ask`; drag / dial; binfont theming; screen grab; SLIDE if the benchmark
allows; Wi-Fi WebSocket transport behind the same message layer; OTA; LaunchAgent.

### 8.2 Work packages

Agents own directories. The contracts in sections 1, 2, 4.2, 5.3 and 7.1 are frozen; a change to
any of them is made in this file first.

| Package | Owns | Depends on |
|---|---|---|
| WP-P | `packages/protocol`, `fixtures/link`, `fixtures/proto`, `fixtures/blend`, generated `sy_proto_gen.h` | sections 1, 2.2 |
| WP-S | `packages/simulator`, `fixtures/behaviour`, `fixtures/scenes` | WP-P types; sections 2, 7.1 |
| WP-R | `packages/expr`, `packages/scene`, `packages/render` | sections 2, 4.2, 6 |
| WP-C | `packages/config`, `packages/core` (daemon, CLI, API server, link worker). Split by milestone (4.3): M2 minimal `core` + `--sim`; M5 link worker, `link-test`, `doctor`; M6 `DeviceSession` + reconcile, `PatchScheduler`, `push-test`, `status`, `logs`; M7 `AssetSync` + `Renderer` integration; M9 config store, plugin host, action runner, profile switching, `init` | WP-P, WP-S, WP-R; sections 4, 5.3 |
| WP-T | `packages/types`, `packages/sdk-testing` | sections 4.2, 4.5; first to land (M0) |
| WP-M | `packages/sdk`, `packages/macos`, `packages/plugins-core` | section 4.5 to 4.7; WP-T |
| WP-E | `apps/editor`, Playwright specs | section 5 (API only) |
| WP-F1 | `firmware/main`, `sy_board`, `sy_display`, `sy_fonts`, `tools` | section 3 |
| WP-F2 | `sy_link`, `sy_proto`, their `host_test` suites | sections 1, 3.2; WP-P fixtures |
| WP-F3 | `sy_scene`, `sy_ui`, `sy_input`, `sy_assets`, their `host_test` suites | sections 2, 3.6; WP-S fixtures |

---

## 9. Open risks

| Risk | Mitigation | Decided at |
|---|---|---|
| Only 115200 is clean (the short probe passes 500000 to 2000000, the 16 KB soak is still to run) | Layered keys keep a cold line-icon page at about 1.7 s at 115200; flash cache makes it a one-time cost; ladder step 3 | M5 |
| Port open resets the board (measured: only when the modem lines are cleared one at a time or before open) | Both lines cleared in one call; daemon holds the port; warm path restores from flash in about 1.5 s; `bootId` resync | M0, M5 |
| Soft reset fails before `app_main` with XIP | Bootloader hook | M3 |
| RGB scan-out drifts, or the bounce buffer fails, under flash writes (the IDF guide says bounce mode cannot work with the cache disabled; every flash command stalls both cores) | XIP on so the cache stays enabled; writes coalesced into idle windows, none while a finger is down or between `asset.begin` and `asset.end`; `resync` command, RESTART_IN_VSYNC A/B; M3 flash-write gate; last resort: RAM-only cache | M3, M4, M8 |
| Pinned plates exceed the decoded cache | Host plate budget per built page (2.4), device flat fallback and `ev.warn`, fixed arena | M7 |
| Bounce ISR leaves too little of core 0 | Inflate in slices; smaller `rwnd`; lower baud does not help, fewer bytes do (layered keys) | M4 |
| LVGL partial-mode frame time too high for 3 tiles per frame | `pxBudget` from the benchmark; one tile per frame; hard cuts | M4, M6 |
| `serialport` does not load in a worker thread | Same module as a child process | M5 |
| Skia or `lv_font_conv` rejects `.woff` | Convert to `.ttf` in `gen_fonts.sh` and at host start | M2 |
| Deflated plate or icon sizes worse than estimated | Sizes logged by `push-test`; flat plates need nothing; mono-first icons | M7 |
| Near-class text differs visibly between mirror and glass | Same glyph bitmaps; scene fixtures bound the difference; exact rects are what the badge claims | M6 |
| TCC prompts on first key action | `streamy doctor`, device toast, editor banner | M9 |
| LittleFS mount or scan slow with hundreds of files | Persist the index as one file if the scan exceeds 300 ms | M8 |
