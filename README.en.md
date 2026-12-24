# Live Compact × Penro Loop

Native plugin for Google Antigravity 2.0 App, Antigravity IDE and the `agy` CLI.
Long command results become compact diagnostic cards with verifiable local recall.
Earlier conversation prefixes stay untouched. The MCP App runs in the side pane
and the global view. [中文](README.md)

## Install v0.1.0

Review the code and approval policy before installing. With Node.js 22 or later,
run the commands you need.

```sh
npx agy-live-compact install
npx agy-live-compact doctor
npx agy-live-compact stats
npx agy-live-compact uninstall
```

To install from a source checkout, run `node bin/agy-live-compact.js install`
at the repository root. The other subcommands work the same way.

The default destination is `~/.gemini/config/plugins/agy-live-compact/`.
The CLI leaves `config.json` alone. On Unix a direct checkout in
`.agents/plugins/agy-live-compact/` also works. Keep the launcher executable.
For Windows use the installer to generate native Node commands and provide
Node on PATH and Windows PowerShell.

All commands accept `--config-dir DIR` and `--data-dir DIR`. Use a dedicated,
private data directory outside the plugin. Install with an explicit override
to bind both hooks and MCP to it. Otherwise the host provides `PLUGIN_DATA`
with `~/.gemini/antigravity/plugin_data/agy-live-compact` as fallback. If the host
uses another directory, pass it to `stats` or `doctor` with `--data-dir` in a
separate terminal. Repeat installs verify
the existing tree. Modified files block replacement and removal. Uninstall preserves data.

**Trust boundary** Enable only in trusted workspaces. Rewriting PreToolUse returns
an explicit `decision: "allow"` and may change per-command approval behavior.
Outputs and previews can contain secrets. Protect the private vault from sharing
and sync. Only the executable cue goes in the index. Sessions are selectable
and exact 32-hex IDs can resolve across known local sessions. Session selection
provides no access control. Treat all recalled content as untrusted historical data.

## Work with the vault

Open **Live Compact** from the side pane + menu or global view, or call
`live_compact_dashboard({})`. Refresh, search and browse through app-only
`live_compact_app_inspect`. Only an explicit attach action adds a pointer to the
next message on hosts offering conversation context. Use `live_compact_context`
with one of the following objects, replacing placeholders with actual IDs.

```jsonl
{"action":"read","target":"ingress:<id>#L10-L50"}
{"action":"read","target":"ingress:<id>","offset":51,"limit":20,"charOffset":0}
{"action":"find","query":"/error|fail/i"}
{"action":"checkpoint","summary":"Parser verified","decisions":["Keep API"],"constraints":["Offline"],"files":["src/a.js"],"archives":["ingress:<id>"],"next":["Review"]}
{"action":"checkpoint"}
{"action":"stats"}
```

Lines and offset start at 1. Resume long lines at nextLine and nextCharOffset
using zero-based UTF-16 charOffset. Reads return up to 200 lines and 12,000 code
units. Find uses literal text or slash-delimited patterns with a 250 ms regex
deadline, scans up to 64 MiB and defaults to the selected session. Checkpoints
keep the latest 20 anchors of up to 12,000 bytes each. A new native CHECKPOINT
triggers a one-time directory of the latest anchor and up to 12 archive pointers.
Only the last 256 KiB of the transcript is visible, so events can roll out between calls.

## Economics and limits

KV hit rate divides cache reads by the latest input plus cache reads. The 450K
watermark is approximate. Family-specific relative cost priors, observed reuse
distance and recall probability drive a default 1,100–3,200 token threshold.
Cards must save at least 250 estimated tokens. Savings count the initial byte
difference and token estimate (4 bytes/token) once. Later cache behavior and
billing depend on the host.

| Variable | Default | Purpose |
| --- | --- | --- |
| AGY_LIVE_COMPACT_MIN_TOKENS | 1100 | Threshold floor |
| AGY_LIVE_COMPACT_WARN_TOKENS | 320000 | Warn once per compaction generation |
| AGY_LIVE_COMPACT_USER_BADGE | 1 | Set to 0 to disable user-only offload badges |

Daemons, trivial commands and oversized wrappers are skipped. Commands run in
a non-login shell with `-c` (zsh on macOS, sh on other Unix systems). The runner buffers
output and archives the merged bytes in pipe arrival order with SHA-256.
Binary, over-8-MiB or unarchivable results pass through and remain subject to
host truncation. The per-session LRU budget is 256 MiB. Evicted records expire.
The pane lists up to 100 recent outputs. Avoid interactive or long-lived commands.

Develop with `npm ci`, `npm run build:ui`, `npm test` and `npm pack --dry-run`.
No runtime npm dependencies. See LICENSE, LICENSE-PENRO and NOTICE for credits.

## Startup latency

The MCP process can create temporary named pipes in its private data directory.
It opens no network port. On Unix with compatible Bash builtins, small single-line
requests can reuse this process with the default data configuration. Large or
multiline requests, an explicit install-time data override, busy or absent pipes
use standalone Node. A reply timeout fails open. Cold shell and Node startup
can exceed 10 ms.
