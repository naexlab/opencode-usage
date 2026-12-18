# opencode-usage

OpenCode CLI/TUI plugin that shows **OpenCode Go / Go Plus** remaining allowance and token usage statistics.

## Features

- Home footer: `Go left 5h 95% · wk 92% · mo 96% · 1.90B tok` (total tokens across all providers)
- Session prompt footer: compact version of the same summary
- Session sidebar (below Context), **OpenCode Go only**:
  - Go 5-hour / weekly / monthly remaining allowance bars
  - Go tokens total + Top 5 Go models with tokens and share
  - Uses Console workspace data when a Console API key is configured; falls back to local `opencode-go` sessions otherwise (label shows `30d` vs `local`)
- `/usage` dialog (all English), in this order:
  1. OpenCode Go remaining allowance (5-hour / weekly / monthly, progress bar, reset time)
  2. OpenCode Go token usage + **Top 5 Go models**
     - With a Console API key: workspace usage from Console (matches the web Activity page), e.g. `workspace usage (Console, last 30d)`
     - Without a key: local `opencode-go` sessions, with a note that Console data is unavailable
  3. All providers token usage (local sessions) + input/output/reasoning/cache breakdown + **Top 5 models across all providers**
- Refreshes every 60 seconds, and 1.5 seconds after a successful session execution
- Remaining allowance ≤ 10% turns yellow; limit reached / 0% turns red
- Dialog has inner padding (left/right 3, top 1, bottom 2, plus host top padding 1)

## Install

### One-liner (recommended)

```sh
curl -fsSL https://raw.githubusercontent.com/naexlab/opencode-usage/main/install.sh | bash
# or, with Node installed:
npx github:naexlab/opencode-usage
```

The installer clones the plugin into OpenCode's global plugin discovery
directory (`~/.config/opencode/plugins/opencode-usage`) and asks for the
Console API key (needs **Usage: Read**). The key is stored in
`~/.config/opencode/go-usage.json` (chmod 600); the plugin also reads
`OPENCODE_CONSOLE_API_KEY` and `cli.json` plugin options.

Flags: `--key oc_sk_...`, `--range 7d|30d|90d` (default `30d`), `--uninstall`,
`--force`. Re-running the installer updates the clone. GitCode is used as an
automatic fallback if the GitHub clone fails.

Review the script first if you prefer not to pipe remote code:
https://raw.githubusercontent.com/naexlab/opencode-usage/main/install.sh

### Manual

Add this directory to `plugins` in `~/.config/opencode/cli.json`:

```json
{
  "plugins": ["/Users/ken/Projects/ken/naex/opencode-usage"]
}
```

Save and the TUI reloads automatically, no restart needed.

## Matching the Console web page

Local session stats only cover this machine, so the Go Top 5 can differ from the
OpenCode Console web page (which shows workspace-level usage). To align the Go
token usage and Top 5 Go models with the web, configure a Console API key.

1. Create a key in OpenCode Console → **Account → Personal API keys** (or use a
   service account key). The key's workspace must be the Go workspace, and it
   needs **Usage: Read** (the **Read only** preset includes it). Member keys
   cannot read workspace usage and return HTTP 403.
2. Provide the key to the plugin, in one of three ways:

   - environment variable: `export OPENCODE_CONSOLE_API_KEY="oc_sk_..."`
   - `cli.json` plugin options (see below)
   - key file `~/.config/opencode/go-usage.json` (what the installer writes):
     ```json
     { "consoleApiKey": "oc_sk_...", "consoleRange": "30d" }
     ```
     Priority: `cli.json` options → environment variable → key file.

```json
{
  "plugins": [
    {
      "package": "/Users/ken/Projects/ken/naex/opencode-usage",
      "options": { "consoleApiKey": "oc_sk_...", "consoleRange": "30d" }
    }
  ]
}
```

3. `consoleRange` accepts `7d`, `30d`, or `90d` (default `30d`).

When the key works, the Go section in the dialog is titled
`OpenCode Go · workspace usage (Console, last 30d)` and the sidebar label
changes to `Go tokens (30d)`. On failure (missing/invalid key, HTTP 4xx), the
plugin keeps working with local data and shows a one-line note with the reason.

Caveats:

- The export API only supports rolling `7d` / `30d` / `90d` windows. It cannot
  query your exact billing month, so numbers can differ slightly from the
  billing-cycle view.
- Exported totals can trail recent requests by about a minute.
- The "All providers" table stays local on purpose: it includes models from your
  own third-party providers (DeepSeek, Zhipu, MiniMax, ...) that never pass
  through the Console workspace.

## Data sources

1. Go allowance: OpenCode V2 server experimental endpoint

```ts
const response = await context.client.experimental.usage.limits({ location })
// GET /api/experimental/usage/limits
// response.data.go = {
//   rolling: { percent, limited, resetsAt }, // 5-hour
//   weekly:  { percent, limited, resetsAt }, // weekly
//   monthly: { percent, limited, resetsAt }, // monthly
// }
```

`percent` is the used percentage; remaining = `100 - percent`. Go and Go Plus share this endpoint (Go Plus has higher limits).

2. Console workspace usage (optional, for Go tokens + Top 5 Go models)

```text
GET https://opencode.ai/console/api/v2/usage/export?range=30d
Authorization: Bearer oc_sk_...
```

CSV rows are aggregated by model; tokens = input + output + cache read + cache
write (5m + 1h). Go rows are identified by `provider === "opencode-go"` or by
matching the model list from `GET /inference/go/v1/models`.

3. Local token usage and model distribution: OpenCode V2 server local session statistics (defaults to all time, all projects)

```ts
const stats = await context.client.experimental.session.stats({ tools: "none" })
// GET /api/experimental/session/stats
// stats.tokens = { input, output, reasoning, cache: { read, write } }
// stats.models = [{ model: { id, providerID, variant }, steps, tokens, cost }]
```

- Total tokens uses the same formula as `opencode stats`: `input + output + reasoning + cache.read + cache.write`.
- Local Go model stats filter `providerID === "opencode-go"`; share is relative to the local Go total.
- All-provider model stats aggregate every provider; share is relative to the overall total.
- In all tables, models are grouped by model ID (different variants merged) and sorted by total tokens, top 5.

## Command

- Slash command: `/usage`
- Command palette: `ctrl+p` → **Show usage**
- The plugin registers command ID `usage.show`, which overrides the built-in `/usage` (View usage) command so `/usage` opens this enhanced dialog.

## Push to both remotes

The repo has three remotes: `github`, `gitcode`, and a `both` remote whose push
URLs point to both platforms:

```sh
git push both main   # pushes to GitHub + GitCode at once
git pushboth         # alias for the command above (repo-local git alias)
```

Fetch/pull still targets one remote at a time (`git fetch github`,
`git fetch gitcode`); `both` is push-only convenience. If one platform rejects
the push (e.g. non-fast-forward), the other may already be updated — resolve
and push the remaining one separately.

## Layout

```text
package.json      plugin package description, exports["./tui"] points to the TUI entry
src/tui.tsx       TUI plugin source
bin/init.js       npx entrypoint (wraps install.sh)
install.sh        one-liner installer / uninstaller
.nvmrc            Node 26 for local tooling only (typecheck / editor support)
```

## Notes

- The plugin itself runs inside OpenCode's embedded Bun runtime — no build step, and the Node version does not affect how it executes.
- Persistent slots use ASCII labels because OpenTUI blanks CJK wide characters in background slots while any dialog is open.
- Endpoints live under the `experimental` namespace; if OpenCode changes the paths in a future release, update `src/tui.tsx` accordingly.
