# streamy packs: build spec (v1)

A **pack** is a ready-made bundle for one app or one job: a profile with prebuilt keys that the
user adds to their deck in one click, optionally following an app. Packs are data, not code. A
pack may require a plugin (the Calendar pack needs the `calendar` plugin) but most are only
hotkeys, URLs, app launches and existing widgets.

## 1. Goals

- Adding "Slack" gives a working Slack profile that appears while Slack is frontmost.
- A pack does not have to fill a 3x3 grid; it declares its own grid and may leave cells empty.
- The user owns the result: installing a pack writes ordinary profiles and keys into
  `streamy.yaml`. Nothing stays linked to the pack, so every key is editable afterwards.
- Individual pack keys are also available one at a time from the editor palette.
- Third parties can add packs by dropping a folder next to the config, with no rebuild.

## 2. Format

One folder per pack: `pack.yaml` plus optional `icon.png` (256 px).

```yaml
pack: 1                       # format version
id: slack                     # unique, kebab-case
name: Slack
description: Jump, search, unreads, status and huddle controls.
icon: app:com.tinyspeck.slackmacgap     # any icon ref; or file:icon.png
tone: orchid
category: communication       # communication | media | productivity | dev | system | other
requires:
  apps: [com.tinyspeck.slackmacgap]     # at least one must be installed for "follows app"
  plugins: [core]                       # must be in `plugins:`; the installer adds missing ones
profile:                      # an ordinary profile body (see the config schema)
  name: Slack
  tone: orchid
  when: [{ app: com.tinyspeck.slackmacgap }]
  grid: [3, 2]
  pages:
    - id: main
      title: Slack
      keys:
        - { id: jump, at: [0, 0], do: core.hotkey, with: { keys: cmd+k },
            face: { icon: lucide:search, label: Jump to } }
keys:                         # optional extra single keys offered in the palette only
  - { id: dnd, title: Pause notifications, do: core.hotkey, with: { keys: ... },
      face: { icon: lucide:bell-off, label: DND } }
notes: Shortcuts assume Slack's default key bindings.
```

Rules:

- `profile` is validated with the same schema as a profile in `streamy.yaml`, after the
  pack's required plugins are assumed loaded. An invalid pack is listed with its error and
  cannot be installed.
- Every key in `profile.pages[].keys` and in `keys` is a normal `KeyDef`; `keys` entries carry
  an extra `title` and have no `at`.
- Packs never contain shell commands (`core.shell`) or scripts. The loader rejects them. A
  pack is something a user may install from a stranger.
- A pack whose profile has no `when` rule is reached only by a key, so every page of it must
  have a way back: a key with `do: core.nav` and `with: { back: true }` or `{ home: true }` (or
  a `nav: back` / `nav: home` tap step). The loader rejects a pack without one.
- A pack whose profile follows an app (`when: [{ app: ... }]`) may fill every cell with
  shortcuts and spend no key on the way back: the device's home gesture (a swipe down from the
  top edge, `device.gestures.home`, firmware 0.1.2) goes to the default profile's first page from
  anywhere, and the same gesture returns to the app's profile. Such packs rely on it. A swipe up
  from the bottom edge (`device.gestures.edgeSwipeUp`, default the `spotify` profile, needs
  firmware with the bottom gesture) opens that profile's first page the same way, and a second swipe up returns.
- Hotkeys must be the app's documented defaults, checked against the vendor's own
  documentation when the pack is written, with the source URL in a comment. Where a feature
  has no default shortcut (for example opening Slack AI), use the app's URL scheme or command
  palette route if one is documented; otherwise leave the key out rather than guess.

## 3. Where packs live

| Location | Purpose |
|---|---|
| `packages/packs/packs/<id>/` | Built-in packs, shipped with streamy |
| `<config home>/packs/<id>/` | User packs; picked up on daemon start and on change |

A user pack with the same `id` as a built-in one replaces it.

## 4. Built-in packs for v1

| Pack | Follows app | Grid | Contents |
|---|---|---|---|
| Slack | Slack | 3 x 3 | Jump to (quick switcher), search, all unreads, threads, mentions and reactions, set status, toggle huddle mute, mark all read, back/forward in history; plus whatever else has a documented default shortcut |
| Spotify | Spotify | 3 x 3 | A `spotify.nowPlaying` row (cover, title, artist, progress), then previous / play-pause / next (`spotify.*` actions) and volume down / up / like. Requires the `spotify` plugin. `spotify.cover`, shuffle and repeat are palette-only |
| Google Calendar | none (reached by a key) | 3 x 3 | Three full-width agenda rows using the `calendar.event` widget, index 0 to 2. Requires the `calendar` plugin; if that plugin is not present in the repo yet, ship this pack only when it is |
| Google Meet | browser tab is not detectable, so none | 3 x 2 | Toggle mic, toggle camera, raise hand, captions, leave call (Meet's documented shortcuts), new meeting (`https://meet.new`) |
| VS Code | VS Code | 3 x 3 | Command palette, quick open, toggle terminal, toggle sidebar, go to symbol, search in files, format document, toggle comment, split editor |
| Browser | Chrome / Safari / Arc (whichever is installed) | 3 x 2 | New tab, reopen closed tab, previous / next tab, reload, address bar |

The existing starter config's `code` profile may be regenerated from the VS Code pack so there
is one source of truth, as long as the user's current config is not touched.

## 5. Daemon

| Method and path | Request | Response |
|---|---|---|
| `GET /api/v1/packs` | | `[{ id, name, description, icon, tone, category, source: 'builtin' \| 'user', requires, installable: boolean, reason?: string, installedAs?: string, grid, keyCount, error?: string }]`. `installable` is false with a `reason` when a required app is missing; `installedAs` is the profile id when a profile created from this pack exists |
| `GET /api/v1/packs/:id/preview.png` | | `image/png` 480 x 480 render of the pack's first page, with the same compositor as `preview/page` |
| `POST /api/v1/packs/:id/install` | `{ baseRev: number, followApp?: boolean, addShortcut?: boolean, shortcutAt?: { profile, page } }` | 200 `{ rev, profile: string, shortcut: { profile, page, key, at } \| null, shortcutNote?: string }`; 409 `{ rev }`; 422 `{ errors }`. Appends the profile (id made unique: `slack`, `slack-2`), adds missing required plugins to `plugins:`, drops `when` if `followApp` is false, records the origin as a YAML comment `# from pack slack` above the profile, and adds the launcher key (5.1). One atomic config write |

The catalog (`GET /api/v1/catalog`) gains `packs: [{ id, name, icon, keys: [{ id, title, key:
KeyDef }] }]` so the palette can offer single keys from every pack (profile keys and extra
`keys`).

CLI: `streamy packs` lists them; `streamy packs add <id> [--no-follow] [--no-shortcut]` installs
one and prints where the launcher key went.

### 5.1 Reaching a profile that follows no app

- **Launcher key.** `addShortcut` defaults to true when the installed profile has no `when`
  rule (the pack has none, or `followApp` is false). The same write adds one key
  `{ id: open-<profile>, do: core.nav, with: { profile, page }, face: { icon, label, tone } }`
  (the pack's icon and tone, the profile's name as label) that opens the new profile's first
  page. It goes in the first free cell, row by row, of `shortcutAt` or else of the first page of
  the first profile (the one shown when no app rule matches), then of that profile's later
  pages. With no free cell the profile is still added; `shortcut` is null and `shortcutNote`
  says so ("No free cell on Desk; add an "Open Calendar" key from the palette"). Once a pack's
  profile is installed, its catalog entry starts with an "Open <pack>" key for placing by hand.
- **`core.nav { page, profile? }`.** `profile` names the profile of `page`; without it a page
  of the key's own profile wins and then any page with that id (as before). The launcher key
  always writes both, since several profiles may have a page `main`.
- **Sticky manual navigation.** Opening a page of another profile by key (on the device or from
  the host) starts a manual visit to that profile. While it lasts, a change of frontmost app to
  an app no profile follows does not switch profiles. An app that some profile's `when` rule
  matches still takes over; when it loses focus the deck returns to the visited profile.
  Leaving the profile by key (back, home, or a nav to another profile) ends the visit; `home`
  during a visit goes to the first page of the profile the rules pick. With no visit,
  app-aware switching is unchanged, and so is the editor's `POST /api/v1/editing` pause.

Tests (Jest): every built-in pack loads and validates; the shell-command rejection; install
writes a valid config and is refused with a stale `baseRev`; a missing required app marks the
pack not installable but still previewable; a user pack overrides a built-in one.

## 6. Editor

- A **Packs** button in the top bar (where the reference builder has Templates) opens a
  gallery panel in the same visual style as the rest of the editor: one card per pack with its
  preview picture, icon, name, description, grid size, key count and a "follows <App>" chip.
  Category filter chips and search at the top.
- Card actions: **Add to deck** (coral primary; installs and selects the new profile) with a
  "Show automatically when <App> is frontmost" switch (on by default when the pack follows an
  app); "Added" state with "Open" when already installed; a dim reason when not installable.
- The palette gets one collapsible group per pack under the Actions tab, listing its single
  keys as draggable cards (dropping one creates that key with its face).
- Tests: Jest for the gallery states; Playwright: adding the Slack pack creates a `slack`
  profile in the saved YAML with a `when` rule, and the device picture shows its keys.

## 7. Out of scope

A remote pack registry or marketplace, pack versioning and updates, packs that ship plugin
code, per-machine profiles, and time-based automatic switching to the Calendar profile.
