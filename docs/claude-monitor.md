# Claude monitor

Shows every open Claude Code session on the deck, and what Claude has cost today.

## What it shows

- **Claude key** (`claude.status`, from the Claude monitor pack's key list): a ring with the
  context fill of the session that needs you most, today's spend in dollars, and a badge with
  the number of sessions that are waiting for input or done (red when any is waiting). Tap it
  to open the sessions page.
- **Claude sessions page**: one key per open session, most urgent first (waiting, done,
  working, idle; newest first within each). Each key has the project name (the folder Claude
  runs in), a state badge (INPUT, DONE, RUN, IDLE), a context bar (green under 50 %, amber
  under 80 %, red above) and the size as `123k/200k`. With more sessions than keys the last key
  reads `+N more`. Tap a session to focus its Rex pane (`rex focus <block>`); a session that
  was not started inside Rex has no pane and the tap does nothing.
- **Claude spend page**: swipe left from the sessions page. Today's (local day) total, then the
  top four projects and the top four models.

## Install

1. Add the pack (the daemon must be running via `pnpm streamy up`). It turns the `claude`
   plugin on and adds the two pages:

   ```sh
   pnpm streamy packs add claude
   ```

2. In the repo, print the hooks and paste the `hooks` object into `~/.claude/settings.json`
   (streamy never edits that file). This does not need the daemon:

   ```sh
   pnpm streamy claude hooks
   ```

3. Put the "Claude" key on a page from the editor's key palette.

Each hook command runs node directly by absolute path
(`"<node>" "<repo>/packages/plugins-claude/bin/claude-hook.mjs"`), so it does not depend on
`streamy` being on your PATH and starts in about 30 ms (no tsx). Re-run `pnpm streamy claude
hooks` if you move the repo or change your node version. `streamy claude hook` still works and
does the same thing, only slower. The hook writes one small file per session to
`~/.config/streamy/claude/sessions/` and removes it when the session ends. It always exits 0 and
quickly, so it cannot stall Claude Code; errors go to `~/.config/streamy/claude/hook.log`. A
session file older than 12 hours is ignored.

| Hook event                               | State   |
| ---------------------------------------- | ------- |
| SessionStart                             | idle    |
| UserPromptSubmit, PreToolUse, PostToolUse | working |
| Notification                             | waiting |
| Stop                                     | done    |
| SessionEnd                               | removed |

`done` stays until the next prompt.

## Spend is an estimate

Dollars are list-price estimates: the API list price of the tokens in your local transcripts (`~/.claude/projects`),
using a price table in `packages/plugins-claude/src/pricing.ts` (as of 2026-11). Subscription
plans are not billed this way and enterprise contracts have their own pricing, so the figures
will not match your invoice; read them as "what this would cost at list price".
Models missing from the table are counted as tokens only (the total tile says how many).

## Settings

```yaml
settings:
  claude:
    dumbZone: 200000 # context size (tokens) at which a session bar is full
    sessionSlots: 8 # session keys on the sessions page
```

The pack's sessions page has 8 keys; change `sessionSlots` only together with the page.
