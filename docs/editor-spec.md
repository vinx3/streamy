# streamy editor: build spec (v1)

This file is the contract between the daemon API work (`packages/core`) and the React app
(`apps/editor`). Both sides are built in parallel from this text. It replaces sections 5.1 to 5.4
of `docs/architecture.md` for this build; section 5.5 (design tokens) and section 6 (the glass
design system) still apply. Where this file is silent, choose the simplest thing and note it.

## 1. Scope

In: a local web editor served by the daemon at `http://127.0.0.1:47800/` that edits
`streamy.yaml` visually, with a live picture of the device.

Out (do not build): the `@streamy/simulator` twin and RGB565 mirror stream, WebSocket, config
history UI, theme editor route, plugin settings forms, multi-select, span resize handles, a
hotkey chord recorder (plain text field with a hint is fine), cost readout, file upload.

Decisions that differ from the architecture doc, and why:

| Topic | Decision | Why |
|---|---|---|
| Live mirror | Server-rendered PNG of the shown page (`previewPage` in `@streamy/render`), refetched on a `mirror` event | No simulator exists; the preview compositor already matches the device |
| Push channel | Server-Sent Events, not WebSocket | No new dependency, one direction is enough |
| Persistence | Autosave: ops flushed 400 ms after the last edit with `baseRev`; no Save button | Same as the architecture doc |
| Raw YAML | A YAML tab that edits the whole file with validation | Developer user; escape hatch for anything the forms lack |

## 2. Daemon API additions (`packages/core`)

All existing routes stay. Rules that already hold and must keep holding: bound to 127.0.0.1,
`Authorization: Bearer <token>` (or `?token=`) on every `/api/` request, foreign `Origin`
refused. Errors are `{ "error": string }` with a 4xx or 5xx status.

### 2.1 Static editor

- `GET /` and any non-`/api/` path without a file extension: `apps/editor/dist/index.html` with
  `<meta name="streamy-token" content="...">` injected into `<head>`.
- `GET /assets/*` and other files under `apps/editor/dist`: served with the right content type.
- If `dist` does not exist: a plain-text page telling the user to run `pnpm --filter
  @streamy/editor build`.
- `streamy up` prints the editor URL. `streamy up --open` opens it in the default browser.

### 2.2 Routes

| Method and path | Request | Response |
|---|---|---|
| `GET /api/v1/config` | | `{ rev: number, config: Config \| null, yaml: string, errors: ConfigIssue[] }` |
| `POST /api/v1/config/patch` | `{ baseRev: number, ops: ConfigOp[] }` | 200 `{ rev }`; 409 `{ rev }` when `baseRev` is stale; 422 `{ errors: ConfigIssue[] }` when the result is invalid (nothing is written) |
| `PUT /api/v1/config/yaml` | `{ baseRev: number, yaml: string }` | same three outcomes as `patch` |
| `GET /api/v1/catalog` | | `Catalog` (2.3) |
| `GET /api/v1/apps` | | `[{ bundleId: string, name: string, path: string }]`, sorted by name |
| `GET /api/v1/icons?q=&set=lucide\|apps&limit=60&offset=0` | | `{ total: number, items: [{ ref: string, name: string }] }`. `ref` is what goes into `face.icon` (`lucide:<name>` or `app:<bundleId>`) |
| `GET /api/v1/icons/render?ref=&px=48&tone=` | | `image/png`, transparent background, `Cache-Control: max-age=3600` |
| `GET /api/v1/preview/page?profile=&page=` | | `image/png` 480 x 480 of that page with current live values, whether or not the device shows it |
| `POST /api/v1/preview/key` | `{ profile, page, key: KeyDef }` | `image/png` of that one key body at device size; nothing is saved. 422 with `{ errors }` if the key is invalid |
| `GET /api/v1/mirror.png` | | `image/png` 480 x 480 of the page the device is showing now (the daemon's own page model, not a readback). 480 x 480 "no device" placeholder when nothing is shown |
| `POST /api/v1/editing` | `{ profile: string, page: string } \| null` | `{ ok: true }`. Non-null: pause app-aware switching and show that page on the device. `null`: resume switching |
| `POST /api/v1/device/press` | `{ profile, page, key, gesture: 'tap' \| 'long' }` | exists already |
| `POST /api/v1/device/command` | `{ op: 'brightness', value: 0..100 }` and the ops that exist already | exists already; add `brightness` if missing |
| `GET /api/v1/events?token=` | | SSE stream (2.4) |

`ConfigOp`, `ConfigPath`, `Config`, `KeyDef`, `ConfigIssue` are the types exported by
`@streamy/config`. Paths are arrays of keys and indexes into the YAML document, for example
`['profiles', 0, 'pages', 1, 'keys', 3, 'face', 'label']`.

Binary responses need the `Handler` type in `api.ts` to return either JSON or
`{ status, body: Uint8Array, contentType, headers? }`. `PUT` bodies are read like `POST`.

### 2.3 Catalog

```ts
interface Catalog {
  plugins: {
    id: string;
    name: string;
    status: 'ok' | 'error';
    error?: string;
    actions: CatalogEntry[];
    tiles: CatalogEntry[];
  }[];
  tones: { id: string; hex: string }[];      // from the active theme, in display order
  plateStyles: string[];                     // for example slab, tint, solid, ghost, bleed
  grids: { cols: number; rows: number }[];   // allowed page grids, 2..4 each for now
}
interface CatalogEntry {
  id: string;              // what goes into `do:` or `tile:`, for example core.hotkey
  title: string;
  description?: string;
  icon?: string;           // an icon ref for the palette
  paramsSchema: JsonSchema; // JSON Schema (draft 2020-12 subset) derived from the zod schema
  defaultFace?: { icon?: string; label?: string; tone?: string };
}
```

`paramsSchema` properties may carry `x-streamy: 'app' | 'hotkey' | 'icon' | 'multiline' |
'template' | 'steps'` so the form can pick a richer field. Unknown hints fall back to the plain
field for the JSON type.

### 2.4 Events (SSE)

`Content-Type: text/event-stream`. One JSON object per `data:` line, with an `event:` name. A
comment line every 15 s keeps the connection open. On connect the server sends `status`,
`config` and `mirror` once.

| Event | Data | When |
|---|---|---|
| `status` | same object as `GET /api/v1/status` | on change, at most 2 per second |
| `config` | `{ rev: number, source: 'api' \| 'file', errors: ConfigIssue[] }` | after every load or write |
| `mirror` | `{ profile: string \| null, page: string \| null, seq: number }` | when the shown page or anything drawn on it changes, at most 4 per second. The client refetches `mirror.png?seq=` |
| `key` | `{ profile, page, key, gesture, source: 'device' \| 'editor' \| 'cli' }` | a key was pressed |
| `action` | `{ profile, page, key, ok: boolean, message?: string, ms: number }` | an action finished |
| `log` | `{ at: number, level, source: 'daemon' \| 'plugin' \| 'device', tag: string, msg: string }` | each log line |

### 2.5 Tests (Jest, in `packages/core`)

Against a daemon started with a temp home, `--fake-mac` and no serial port: every route in 2.2
returns the documented shape; PNG routes return a valid PNG of the documented size; `patch`
with a stale `baseRev` gives 409 and with an invalid result gives 422 and leaves the file
untouched; a `patch` produces a `config` and a `mirror` event; token and Origin rules hold for
the new routes including SSE.

## 3. Editor app (`apps/editor`)

Package `@streamy/editor`. Vite + React 19 + TypeScript strict (no `any`), Zustand for state,
dnd-kit for drag and drop, plain CSS (CSS modules or one stylesheet) using the tokens in
`docs/architecture.md` section 5.5. Fonts from `@fontsource/inter` and
`@fontsource/jetbrains-mono`. No UI component library. Unit tests with Jest + React Testing
Library; end-to-end with Playwright.

`vite dev` proxies `/api` to `http://127.0.0.1:47800` and reads the token from
`VITE_STREAMY_TOKEN` when the meta tag is absent. `pnpm --filter @streamy/editor build` writes
`apps/editor/dist`.

### 3.1 Layout

One screen, minimum 1180 x 720, dark. No modal ever covers the device canvas.

| Area | Content |
|---|---|
| Top bar | App name; link pill (connected / offline, baud, device mode) from `status`; profile switcher; "Follow frontmost app" toggle (off while editing, per 3.3); brightness slider; undo / redo; a "saved" / "saving" / error indicator |
| Left (264 px) | Profile and page tree (select, add, rename, delete, reorder pages by drag); below it the palette: tabs Actions and Tiles from the catalog, with search; entries drag onto the canvas |
| Centre | The device, drawn in a bezel, at 1x (480 px) with a 2x toggle when the window allows. Two modes on a switch: **Edit** shows `preview/page` for the selected page with an overlay (selection ring, drop targets, hover outline); **Live** shows `mirror.png` and clicking a key sends `device/press`. Grid picker (cols and rows) for the page |
| Right (320 px) | Inspector for the selected key: kind (action or tile) and which one; params form generated from `paramsSchema`; face (icon picker over Lucide and installed apps with search, label, tone swatches, plate style); gestures (tap and long: each one action with its own params form); states (`when` expression plus the face fields it overrides, add and remove rows). Nothing selected: page title, grid, and profile name and app rules |
| Bottom drawer (200 px, collapsible) | Tabs: Events (`key` and `action` events), Logs (`log` events, level filter), YAML (the raw file in a monospace textarea with a "Apply" button that calls `config/yaml`, showing `errors` inline) |

Overlay geometry comes from the same grid maths as the device (architecture doc 6.1): status
strip 28 px, cells tile the remaining 480 x 452 area. Implement it once in a pure function with
tests, so hit-testing and drop targets match the picture.

### 3.2 Interactions

- Click a key to select it; click an empty cell to select the cell (the inspector then offers
  "add key here"). Arrow keys move the selection; Delete or Backspace removes the key.
- Drag a palette entry onto a cell: creates a key there with the entry's `defaultFace` and
  default params (from schema defaults). Onto an occupied cell: replaces after the drop target
  shows a "replace" state.
- Drag a key onto another cell: move, or swap when occupied.
- Cmd-Z / Shift-Cmd-Z undo and redo. Cmd-D duplicates the selected key into the next free cell.
- Every form change updates the picture within about half a second: the edit is applied
  locally, flushed after 400 ms, and the canvas refetches `preview/page` on the next `config`
  event.

### 3.3 State and saving

- Store: `doc` (the `config` object), `rev`, `yaml`, `errors`, `selection`, `catalog`,
  `status`, `mode` (edit or live), `pending` ops, undo and redo stacks.
- Every edit is a command with `ops: ConfigOp[]` and inverse `ops`. Applying a command updates
  `doc` optimistically and queues the ops.
- Flush: 400 ms after the last edit, one `POST config/patch { baseRev: rev, ops }`. 200: adopt
  `rev`. 409: refetch config, drop the queue, show a toast "file changed on disk, reloaded".
  422: undo the offending command locally and show the first error in a toast.
- A `config` event with `source: 'file'` and a newer `rev` refetches the config (the user
  edited the YAML by hand); selection is kept when the key still exists.
- While a page is selected in Edit mode the editor calls `POST editing { profile, page }` so
  the device shows that page; switching to Live mode or closing the tab (`beforeunload`,
  `sendBeacon`) calls `editing null`.

### 3.4 Generated forms

From `paramsSchema`: `string` (text input), `string` with `enum` (select), `number` /
`integer` (number input; slider when both `minimum` and `maximum` exist), `boolean` (switch),
`array` of objects with `x-streamy: 'steps'` (ordered list of action steps, each with an action
select and its own nested form, add / remove / reorder), plus the `x-streamy` hints: `app`
(searchable installed-app picker with icons), `icon` (the icon picker), `multiline`
(textarea), `template` and `hotkey` (text input with a hint line). Required fields are marked;
schema `description` is the help text. Unknown shapes render a JSON textarea for that field.

### 3.5 Tests

- Jest: grid geometry and hit-testing; command apply / invert round trips; the ops generated
  for add, move, swap, delete, face edit; the form generator for each field kind; the flush
  logic for 200, 409 and 422 with a fake fetch.
- Playwright (`pnpm --filter @streamy/editor e2e`): starts the real daemon with a temp home,
  `--fake-mac`, no serial port and a free API port; then: the page loads and shows the starter
  deck picture; selecting a key shows its inspector; changing a label changes the saved YAML
  (read back through the API) and the picture; dragging a palette action onto an empty cell
  creates a key; undo removes it; the YAML tab rejects an invalid edit with an inline error.

## 4. Verification before calling it done

Root `pnpm typecheck && pnpm lint && pnpm test` green; `pnpm --filter @streamy/editor build`
succeeds; `pnpm --filter @streamy/editor e2e` green; with the real daemon running, opening
`http://127.0.0.1:47800/` shows the editor and an edit reaches the device.
