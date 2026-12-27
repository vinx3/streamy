# streamy

A homemade stream deck: a 4-inch, 480 x 480 touchscreen (the Guition ESP32-S3 4848S040 board)
plugged into your Mac over USB. Tap a key to open an app, run a shell command, control Spotify,
start a focus timer or join your next meeting.

<p align="center"><img src="docs/img/gate-3x3.png" width="360" alt="A 3x3 page as the device shows it: app keys, a focus timer, a CPU sparkline, a clock and three action keys"></p>

## How it works

Three small pieces, each doing one job:

```mermaid
flowchart LR
  yaml["streamy.yaml<br/>your keys, pages, profiles"]
  editor["Web editor<br/>(React, in the browser)"]
  daemon["Daemon on the Mac<br/>(TypeScript)"]
  board["Touchscreen<br/>(ESP32-S3 firmware in C)"]

  editor <-->|"edits over local HTTP"| daemon
  daemon <-->|"reads, watches, saves"| yaml
  daemon -->|"USB serial:<br/>key images + live values"| board
  board -->|"taps and swipes"| daemon
```

- **One YAML file is the whole setup.** Every key, page, profile, background and plugin setting
  lives in `~/.config/streamy/streamy.yaml`. Edit it by hand or in the web editor; save, and the
  screen updates in well under a second. A broken edit is rejected and the last good config stays.
- **The Mac knows what a key means.** The daemon launches apps, presses hotkeys, reads CPU,
  calendar and Spotify, draws every key's artwork (Skia), and serves the editor.
- **The board only knows how to draw.** The firmware is plain C on ESP-IDF and LVGL. It shows
  the images it is sent, runs a few live widgets on its own (clock, countdown, arc, bar,
  sparkline) and reports touches. It never learns what Slack or a pomodoro is, so new actions and
  tiles never need a reflash, and the clock keeps ticking when the Mac goes to sleep.

Between the two runs a small binary protocol (CBOR messages, COBS framing, CRC32, retransmits)
over the board's USB serial port. The full design is in
[`docs/architecture.md`](docs/architecture.md).

## Quick start

You need macOS, Node 22, pnpm (`corepack enable`) and the board on USB. No ESP toolchain: the
repo ships a ready firmware image, flashed with esptool (`brew install esptool` or
`brew install uv`).

```sh
pnpm install
pnpm streamy flash --backup stock.bin       # once: save the stock firmware, flash streamy
pnpm --filter @streamy/editor build         # once: build the web editor
pnpm streamy init                           # write a starter streamy.yaml from your installed apps
pnpm streamy up --open                      # run the daemon and open the editor
```

`pnpm streamy restore --image stock.bin` puts the stock firmware back. More detail, moving your
config to another Mac and troubleshooting are in [`docs/install.md`](docs/install.md).

## Run the daemon

```sh
pnpm streamy init      # writes ~/.config/streamy/streamy.yaml from the apps installed here
pnpm streamy up        # foreground; Ctrl-C stops it
```

In a second terminal:

```sh
pnpm streamy status            # link, device, config rev, profile
pnpm streamy press home log    # run a key's action as if it was tapped
pnpm streamy verify            # framebuffer CRCs of the shown page vs the rendered plates
pnpm streamy logs --device -f  # device log
pnpm streamy doctor            # toolchain, port, permissions
```

`link-test` and `push-test` open the port themselves, so stop the daemon before running them.
Hotkey and typing keys need Accessibility and Automation permission for the terminal app that
runs `streamy up`. `streamy doctor` shows whether that permission is granted.

## Editor

`streamy up` also serves a web editor at `http://127.0.0.1:47800/` (`streamy up --open` opens it).
Build it once with `pnpm --filter @streamy/editor build`. Drag actions and widgets onto the
device picture, set backgrounds and glass cards, add packs; every change is written back to
`streamy.yaml` and pushed to the board. The editor works without a board connected.

![The editor with a glass background on the Desk page](docs/img/editor-glass.png)

![The Packs gallery after adding the Slack pack](docs/img/editor-packs.png)

`STREAMY_DOC_SHOTS=1 pnpm --filter @streamy/editor e2e` regenerates these two screenshots.

## Config

`~/.config/streamy/streamy.yaml` (`--home` or `STREAMY_HOME` overrides the directory). Saving
the file updates the device in well under a second. A broken edit is reported in the log and as
a toast on the device, and the last good config stays live. A key is either a tile or an action:

```yaml
- { id: cpu, at: [2, 1], tile: core.stats, with: { metric: cpu, history: 30 } }
- id: tests
  at: [0, 2]
  do: core.shell # needs settings: { core: { shell: true } }
  with: { run: pnpm test, cwd: ~/Projects/app }
  face: { icon: lucide:flask-conical, label: Tests, tone: mint }
```

Built in: `core.app`, `core.launch`, `core.url`, `core.hotkey`, `core.type`, `core.shell`,
`core.media`, `core.volume`, `core.multi`, `core.nav`, `core.brightness`, `core.clock`,
`core.pomodoro` and `core.stats`. `caffeinate.start` (`minutes`, 1 to 1440), `caffeinate.stop` and
the `caffeinate.status` tile keep the Mac awake with a `caffeinate` process the plugin owns; they
load with `core` and publish `caffeinate:active`, `caffeinate:until`, `caffeinate:minutes` and
`caffeinate:left`. A profile with `when: [{ app: <bundle id> }]` is shown while
that app is frontmost.

### Device gestures

- **Tap** a key to run it; hold for its long press if it has one.
- **Swipe left or right** to move between the pages of the profile on screen.
- **Swipe down from the top edge** (start in the 28 px status strip at the top of the screen and
  drag at least 48 px down within 0.4 s) to go **home**: the first page of the default profile,
  the one shown when no app rule matches. It sticks while the same app stays in front, so a
  profile that follows an app (VS Code, Slack, Spotify) needs no Home key. Swipe down again while
  that app is still in front to go back to its profile; the next focus change follows the app
  rules again. Already home with nothing to go back to, the device shows a short "Home" toast.
  A downward drag that starts on a key is not the gesture. Turn it off with
  `device: { gestures: { home: off } }` (default `edgeSwipeDown`).
- **Swipe up from the bottom edge** (start in the bottom 32 px and drag at least 48 px up within
  0.4 s) to jump to one page of your choice, for example Spotify. Off by default: pick the page
  in the editor (page inspector, **Device**, "Swipe up from the bottom edge") or in the config:
  `device: { gestures: { swipeUp: { profile: spotify, page: main } } }` (`page` defaults to the
  profile's first page; `swipeUp: off` or leaving it out turns it off). Swipe up again while
  that page is on screen to go back to where you were. The key under the finger is not
  pressed. Needs firmware 0.1.3 and a running daemon: the deck only reports the swipe, the
  daemon decides where it goes, so changing the page never needs a flash.

## Calendar

`plugins: [core, calendar]` adds a rolling agenda (what is on now and next, today and the coming days) from the Mac's calendar store (EventKit), so your
Google calendars work as long as they are synced into the macOS Calendar app. There is no Google
API and no OAuth. Copy the YAML from [`packages/plugins-calendar/example.yaml`](packages/plugins-calendar/example.yaml):
a `calendar` profile with three wide `calendar.event` rows (`span: [3, 1]`, `index: 0..2`) and a
Desk key that opens it.

- `calendar.event { index, calendars? }`: one agenda row (start time, title, "in 12 min" or
  "now - 23 min left", a video icon when there is a meeting link). Blue and lit while the event is
  running, amber within 10 minutes of its start. Tap opens the Google Meet, Zoom or Teams link in
  the default browser (else the event's own URL); with no link the key flashes "No meeting link".
  Long-press opens Calendar at today. Rows fill in order across days, so index 0..2 are simply the
  next three things; events after today get a day label ("Tomorrow", "Mon", "Mon 7 Dec").
- `calendar.next { calendars? }`: the same for a 1x1 key (icon, "in 12m" or "now", short title).
- Variables: `calendar:count` (entries in the lookahead agenda), `calendar:todayCount` (timed
  events left today), `calendar:nextTitle`, `calendar:nextInMin` (minutes to the next start, -1
  when none) and `calendar:inMeeting`.
- Settings under `settings: { calendar: { allDay, soonMin, lookaheadDays, calendars } }`
  (`lookaheadDays` is 1 to 30, default 7).

The first run compiles `packages/macos/helper/streamy-events.swift` with `/usr/bin/swiftc` into
`<home>/.streamy/cache/helpers/` (about 5 s, rebuilt when the source changes) and macOS asks for
Calendar access for the terminal app that runs `streamy up`. If it was denied, the tiles read
"Calendar access needed" and the daemon log says where to allow it: System Settings > Privacy &
Security > Calendars. Events are re-read every 60 s. With nothing in the lookahead window the first row reads
"Nothing in the next 7 days".

## Backgrounds and glass

A page (or a whole profile) can have a photo or a built-in background, with the keys drawn as
frosted glass cards over it. The Mac renders everything: each key's plate is the part of the
background behind it, blurred and tinted inside the card, so the device only blits images. Live
values, the clock, icons and press feedback work as before, on top.

```yaml
profiles:
  - id: desk
    name: Desk
    grid: [3, 3]
    background: # profile-wide; a page may override background, cards, glass
      image: file:backgrounds/coast.jpg # under <config home>/assets/, or builtin:<name>
      fit: cover # cover (default) | contain
      position: [50, 50] # focal point in percent
      dim: 35 # 0..100 black overlay (default 35)
      blur: 0 # 0..40 px on the background itself (default 0)
    cards: glass # glass | solid (default: each key keeps its plate) | none
    glass: { blur: 18, tint: auto, opacity: 38, edge: true } # the defaults
    pages:
      - id: home
        background: { image: builtin:dusk }
        keys:
          - { at: [0, 0], tile: core.clock, face: { plate: solid } } # a key's face.plate wins
```

- Built-ins (generated, no photos bundled): `dusk`, `ocean`, `ember`, `forest`, `aurora`,
  `graphite`. In the editor, the Page panel (nothing selected) has a **Background** row of
  thumbnails with Upload (or drop an image on the device; PNG, JPEG or WebP up to 12 MB, stored in
  `<config home>/assets/backgrounds/`), Darken and Blur, and a **Cards** switch with glass blur,
  transparency and tint. "This page | Whole profile" chooses where the look is saved.
- `cards: glass` turns every key that would be a plain slab into glass and a tile's highlight
  (`tint`, for example the event in progress) into glass tinted in the key's tone. `none` puts
  the content straight on the photo; inks then get a soft dark shadow. `glass` and `none` also
  work as a key's `face.plate`.
- Empty cells and the gaps between keys show the background too. The 28 px status strip stays the
  theme colour (the firmware draws it), and a press darkens the whole cell, gap included.
- A missing or unreadable image is logged as a warning and the page falls back to the theme
  background; without a background, glass looks like the `tint` plate.
- Cost: a photo page is about 60 to 80 KB of plates and inks on the wire for a 3x3 grid with glass,
  about 2 s the first time it is shown at 500 kbaud (the editor prints it under the device, and
  `GET /api/v1/status` reports `page: { assetBytes, coldLoadMs }`). `cards: none` shows the sharp
  photo and costs about twice that; `blur: 2` to `4` on the background brings it down 15 to 30%.

## Packs

A pack is a ready-made profile for one app or one job: Slack, Spotify, Google Meet, Google
Calendar, VS Code and Browser ship built in. Adding one appends an ordinary profile to
`streamy.yaml` (marked `# from pack <id>`, nothing stays linked), adds any plugin it needs to
`plugins:`, and keeps its `when: [{ app }]` rule so it shows while that app is frontmost. Add one
from the editor's **Packs** button, or:

```sh
pnpm streamy packs                    # list them, with what is installable here
pnpm streamy packs add slack          # --no-follow drops the "show while Slack is frontmost" rule
```

A pack that follows no app (Google Calendar, Google Meet) also gets a key that opens it, in the
first free cell of your first profile's first page (`--no-shortcut` skips it; with no free cell
the CLI and the editor say so, and the palette's pack group offers an "Open <pack>" key to place
by hand). A profile opened by such a key stays on the deck when you switch to an app no profile
follows; an app with its own profile still takes over, and Back or Home leaves it.

Each pack's single keys are also in the editor palette (Actions, "From packs"). Hotkeys are the
app's documented defaults; every `pack.yaml` cites its source pages.

To make your own, drop a folder in `~/.config/streamy/packs/<id>/` (picked up on the next list,
no restart; the same `id` as a built-in pack replaces it):

```yaml
# ~/.config/streamy/packs/focus/pack.yaml
pack: 1
id: focus # kebab-case, unique
name: Focus
description: Music and the team board, one tap each.
icon: lucide:headphones # any icon ref; or put a 256 px icon.png next to pack.yaml
tone: violet
category: productivity # communication | media | productivity | dev | system | other
requires: { apps: [], plugins: [] } # apps: one must be installed; plugins: e.g. [calendar]
profile: # a profile as in streamy.yaml, without the id; `when: [{ app }]` to follow an app
  name: Focus
  grid: [2, 2]
  pages:
    - id: main
      keys:
        - { id: play, at: [0, 0], do: core.media, with: { control: playPause } }
        - { id: back, at: [0, 1], do: core.nav, with: { back: true } } # needed without `when`
        - id: board
          at: [1, 0]
          do: core.url
          with: { url: https://example.com/board }
          face: { icon: lucide:layout-grid, label: Board }
keys: # optional extra keys for the palette only (no `at`)
  - { id: mute, title: Mute, do: core.volume, with: { toggleMute: true } }
```

A pack whose profile has no `when` rule must have a Back or Home key (`do: core.nav, with:
{ back: true }`) on every page. A pack is checked with the same schema as the config. It cannot
contain `core.shell` keys,
`file:` icons or plugin files; an invalid pack is listed with its error and cannot be added.

## Spotify

`plugins: [core, spotify]` shows what Spotify is playing and controls it, through the app's own
AppleScript interface (no Web API, no login). Nothing is launched by polling: the script checks
that Spotify is running first. macOS asks once to let your terminal app control Spotify (System
Settings > Privacy & Security > Automation); until then the tiles read "Allow control of Spotify"
and a tap opens that pane.

- `spotify.nowPlaying`: a wide key (`span: [3, 1]` or `[2, 1]`) with the cover, title, artist, a
  progress bar and elapsed / total time. Lit while playing, dim with a pause glyph when paused.
  Tap plays or pauses, long-press opens Spotify. A closed Spotify reads "Spotify is closed" and a
  tap launches it.
- `spotify.cover`: a 1x1 key with the cover full-bleed and a small play / pause glyph.
- Actions `spotify.playPause`, `spotify.next`, `spotify.previous`, `spotify.toggleShuffle` and
  `spotify.toggleRepeat` target Spotify itself, not the system media keys.
- Variables: `spotify:title`, `spotify:artist`, `spotify:album`, `spotify:playing`,
  `spotify:running`, `spotify:progress` (0 to 1).
- Setting `settings: { spotify: { art: false } }` turns cover downloads off.

Spotify is read every 2 s while a Spotify key is on the deck, every 10 s otherwise and every 15 s
while the app is closed; the progress bar advances on the Mac between reads. Covers come only
from Spotify's image hosts (`*.scdn.co`), at most 2 MB each, kept in `<home>/.streamy/cache/spotify/`
(the last 50). The Spotify pack uses all of this.

## Writing a plugin

`streamy init` drops an example in `~/.config/streamy/plugins/hello.tsx`. List it in the config
with `plugins: [core, ./plugins/hello.tsx]` and use its tile with `tile: hello.counter`. The
daemon bundles it with esbuild and shares one copy of `@streamy/sdk` and `zod` with it:

```ts
import { definePlugin, Tile, Icon, Label } from '@streamy/sdk';
import { z } from 'zod';

export default definePlugin({
  id: 'hello',
  name: 'Hello',
  version: '0.1.0',
  setup(ctx) {
    ctx.tile({
      id: 'counter',
      title: 'Counter',
      params: z.object({ label: z.string().default('Taps') }),
      initial: () => ({ n: 0 }),
      view: ({ state, params }) =>
        Tile({
          children: [
            Icon({ src: 'lucide:hand' }),
            Label({ children: `${params.label} ${state.n}` }),
          ],
        }),
      on: { tap: (tile) => void tile.setState((s) => ({ n: s.n + 1 })) },
    });
  },
});
```

Actions use `ctx.action({ id, title, params, run })`. `run` returns `{ ok: true }` or
`{ ok: false, error }`, and the key flashes green or red.

## Development

- macOS with Node 22 and pnpm 12.23.0 (`corepack` picks it from `package.json`)
- ESP-IDF v5.5.6 at `~/esp/esp-idf` (only to build or flash the firmware)
- The board on USB (CH340, shows up as `/dev/cu.usbserial-*`)

```sh
pnpm install
pnpm typecheck && pnpm lint && pnpm test
```

### Firmware

```sh
pnpm fw:build          # idf.py build in firmware/
pnpm fw:flash          # idf.py -p /dev/cu.usbserial-110 -b 460800 flash (STREAMY_PORT overrides)
pnpm fw:release        # build + merge firmware/release/streamy-factory.bin and manifest.json
pnpm fw:test           # portable C tests (ctest) in firmware/host_test
```

The board boots to a "Waiting for host on USB" clock screen.

## Current limitations

This is a vertical slice of v1:

- **No simulator.** There is no `--sim` device; the editor's device picture is the closest thing.
- **No persistence on the device.** Assets and pages are cached in RAM only. After a board reset
  the daemon uploads everything again (about 50 KB, 3 s).
- **Pomodoro state.** The pomodoro phase lives in the daemon. After a daemon restart the tile
  starts idle, even though the device timer kept running.
- **Gestures.** Rotation is 0 or 180 only, grids go up to 3x3 in practice, and there is no
  double tap, lock page or `ask` prompt. A step with `confirm:` is declined with a toast.
- **Sparklines.** Firmware 0.1.1 draws them natively (a stats update is a small patch); with
  older firmware they are rendered on the Mac and uploaded as a small image about once a second.
- **Link settings.** The link runs at window 1, 500000 baud by default. Serial I/O runs in a child
  process because the serialport native binding crashes inside a worker thread.
- **macOS integration.** It goes through `osascript`, `open` and polling (`ShellBridge`), and
  sleep and wake are not detected.

## License

MIT, see [`LICENSE`](LICENSE). Bundled third-party material keeps its own licence: the Inter and
JetBrains Mono fonts (SIL Open Font License 1.1, compiled into the firmware and used by the
renderer), Lucide icons (ISC), LVGL (MIT) and ESP-IDF (Apache-2.0) in the firmware image.
streamy is not affiliated with Guition, Espressif or the makers of the apps its packs control.
