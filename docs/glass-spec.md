# streamy backgrounds and glass keys: build spec (v1)

A page can have a photo (or generated) background, and keys can be frosted glass over it. The
ESP32 cannot blur in real time, so the Mac renders everything: for each key it takes the part
of the background behind that key, blurs and tints it, and ships the result as that key's
plate. Live values, text, icons and press feedback keep working exactly as today, on top.

No firmware change in this version. If something cannot be done well without one, do the best
host-only version, and write down the firmware change that would improve it.

## 1. Config

```yaml
profiles:
  - id: desk
    background:                 # optional, profile-wide default
      image: file:backgrounds/coast.jpg   # relative to the config home's assets/, or builtin:<name>
      fit: cover                # cover (default) | contain
      position: [50, 50]        # focal point in percent, default centre
      dim: 35                   # 0..100, black overlay, default 35
      blur: 0                   # 0..40 px on the background itself, default 0
    cards: glass                # glass | solid | none, default solid (today's look)
    glass:                      # optional tuning, all with defaults
      blur: 18                  # 0..40 px behind each card
      tint: auto                # auto (derived from the photo under the card) | a tone | #RRGGBB
      opacity: 38               # 0..100, strength of the tint
      edge: true                # 1 px light top edge and dark bottom edge
    pages:
      - id: home
        background: { image: builtin:dusk }   # a page may override background, cards, glass
        cards: glass
        keys:
          - { id: clock, at: [0, 1], tile: core.clock, face: { plate: glass } }  # per key too
```

- `cards` sets the default plate style for every key on the page; a key's `face.plate` still
  wins. `glass` is added to the plate styles. `none` draws no card: content sits directly on
  the background (with a soft shadow under text and icons for legibility).
- Without a `background`, `glass` falls back to the existing `tint` style, so a config never
  breaks when an image is missing. A missing or unreadable image is a config warning, not an
  error; the page renders with the theme background.
- Built-in backgrounds are generated procedurally at render time (no bundled photos, no
  licensing): at least six, for example `builtin:dusk`, `ocean`, `ember`, `forest`, `aurora`,
  `graphite` (soft multi-stop gradients with gentle noise so they dither well).

## 2. Rendering (`@streamy/render`, `@streamy/scene`)

- Background pipeline: decode (PNG, JPEG, WebP via the Skia dependency already in use), scale
  to 480 x 480 by `fit` and `position`, apply `blur`, apply `dim`. Cache by content hash and
  parameters.
- Every pixel of the page shows the background, including: gutters between keys, empty cells,
  and the status strip. Find out how empty cells and the strip are painted today and make them
  carry the background with what the device already supports (for example non-interactive
  plate-only keys for empty cells). If the strip cannot show an image without a firmware
  change, choose between hiding nothing and painting the strip in the background's average
  dimmed colour at its top edge, and note it.
- Glass plate for a key: crop the background under the key's cell; inside the superellipse
  body apply the glass blur, the tint at `opacity`, and the edge light; outside the body keep
  the plain background. Same dithering to RGB565 as existing plates. Text and icon inks are
  unchanged, but on glass and `none` they get a 1 px soft dark shadow so white text holds up
  over bright photos.
- State variants (pressed, active, disabled) must not multiply the upload. Check how the
  device shows a press today; prefer the existing device-side effect over a second full plate
  per key. If a variant plate is unavoidable, generate it lazily.
- Asset identity stays content-addressed, so two keys with identical pixels share one upload
  and changing only the dim re-sends only what changed.
- Cost reporting: the page compile exposes the total asset bytes and the estimated cold-load
  time at the current link speed, so the editor can show it.

Quality bar, checked by eye on preview PNGs (the preview goes through the same RGB565 path):
no visible banding in the blurred glass, no seams between adjacent cells, card edges crisp,
text legible over the brightest part of a photo at the default dim.

## 3. Daemon

| Method and path | Request | Response |
|---|---|---|
| `GET /api/v1/backgrounds` | | `[{ ref, name, kind: 'builtin' \| 'file', bytes? }]` |
| `GET /api/v1/backgrounds/thumb?ref=&px=160` | | `image/png` thumbnail |
| `POST /api/v1/upload?name=` | raw image body, PNG / JPEG / WebP, at most 12 MB | `{ ref: "file:backgrounds/<name>" }`; stored under `<config home>/assets/backgrounds/`, name sanitised, the image decoded once to prove it is one; 415 or 413 otherwise |
| `GET /api/v1/preview/page` (existing) | | now includes background and glass |
| `GET /api/v1/status` (existing) | | gains `page: { assetBytes, coldLoadMs }` for the shown page |

## 4. Editor

In the Page panel (nothing selected), in the editor's existing visual style:

- **Background** section: a row of thumbnails (None, the built-ins, uploaded images) with the
  selected one ringed; an "Upload image" button and drag-and-drop of a file onto the device;
  a "Darken" slider and a "Blur" slider with value pills; a scope switch "This page | Whole
  profile".
- **Cards** section: segmented `Glass | Solid | None`; when Glass, sliders for blur and
  transparency and a tint control (Auto plus the tone dots).
- A dim cost line under the device when a background is set: "Photo page · 310 KB · about 8 s
  first load".
- The key inspector's Face tab offers Glass among the plate styles.

## 5. Tests

- Jest: config schema (defaults, page overriding profile, missing image is a warning); the
  background pipeline (fit, position, dim) on small fixtures; glass plate pixels differ from
  the plain crop inside the body and match it outside; identical cells share an asset id;
  empty cells and gutters carry the background; a page without background is byte-identical
  to before this change (no regression in existing snapshot or hash tests).
- Daemon: the three routes, upload limits and type checks, sanitised names, token rules.
- Editor: Jest for the Background and Cards controls and the ops they emit; Playwright:
  choosing a built-in background and Glass changes the saved YAML and the device picture.

## 6. Out of scope

Animated or slideshow backgrounds, live blur, per-key background images, firmware-side image
decoding, flash persistence of assets, raising the link speed.
