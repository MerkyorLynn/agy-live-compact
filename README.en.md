# Live Compact × Penro Loop

<p align="center">
  <img src="docs/penro-v120-parity-matrix.png" alt="Live Compact × Penro Loop v1.2.0 Capability Matrix" width="100%">
</p>

Native plugin for Google Antigravity 2.0 App, Antigravity IDE and the `agy` CLI.
Long commands and completed external MCP text results get local, verifiable preview cards.
Earlier conversation prefixes stay untouched. The MCP App runs in the side pane
and the global view. [中文](README.md) · v0.2.3 · Node.js 22+

## v0.2.1 Benchmark (12 Paired FE+BE Tasks · 24 Runs)

Google Antigravity CLI `1.6.4` · `gemini-helium-high` (official subscription channel), 6 eight-turn backend marathons (276 checks) + 6 WebUniverse frontend tasks (126 checks):

- **Pass rate**: **`401/402` (`99.75%`, `+1` check vs stock `400/402`)** — Backend **`6/6 · 276/276` (100%)**, Frontend `125/126`.
- **Token reduction**: Total input **`55.73M → 23.59M (-57.66%, -32.13M tokens)`**, uncached input **`3.32M → 1.71M (-48.34%`**; Backend **`-55.13%`**), mean step context **`160.6K → 67.6K (-57.9%)`**, peak context **`404.1K → 283.0K (-30.0%`; heavy backend peaks reduced `76%–78%`)**.
- **Cache & telemetry**: **`92.74%`** KV cache hit (Backend `93.65%`), `265` archived outputs, `127` recalls, `0` native checkpoints; after concurrent host load subsided, `5-restore` / `6-grid` / `06972` each ran **`10%–19%` faster** than stock.

![AGY Live Compact v0.2.1 Frontend + Backend Paired Benchmark](docs/benchmark-agy-v021-fe-be.png)

### v0.2.2 Paper §4.2 Dual-Track Long-Horizon Benchmark (`arXiv:2612.27532` Table 3 · `gemini-4-neon-xhigh` · 612/612 Complete)

Antigravity CLI · `gemini-4-neon-xhigh`, paired across both **Native 1M (recommended production window, 306/306)** and **Forced 275K (`override 258K`, 306/306)** (`LongDS-145` judged by `GLM-5.3 Flash temp=0` official XML evaluator; `React-8` verified by official Playwright + Vitest suites):

- **Native 1M (8/8 clean sweep)**: `LongDS-145` **`97/145 (66.90%) → 100/145 (68.97%, +2.07 pp)`** (`food 13 → 23/33`); `React-8` mean **`98.43% → 99.23% (+0.80 pp)`** (flat `99.52%` S1–S7, S8 `95.98% → 97.14%`); total input **`337.54M → 258.94M (-23.29%, saving 78.60M tokens)`**, uncached **`-25.04%`**, output **`-9.30%`**, KV **`97.84%`**, native checkpoints **`170 → 99 (-41.8%)`**, wall time **`-12.75%` (45 min faster)**.
- **Forced 275K boundary check (transparent disclosure)**: Because Antigravity's native subscription hook is strictly append-only (L1 ingress archiving + MCP recall without in-place L2/L3 history deletion), artificially clamping a 1M model down to 258K causes recalled passages to append to the tail and increases native checkpoints (`11 → 16` on LongDS: `100 → 90/145`, first three projects `24/31/19` vs `25/32/19`, drop isolated to `movies 24 → 16`; `7 → 8` on React-8: S1–S7 `98.1%–99.1%`, S8 `14.6%`). **Takeaway: Always run AGY native hook mode on its native 1M window.**

![AGY Live Compact v0.2.2 Native 1M and 275K Dual-Track Paper-Aligned Benchmark](docs/benchmark-agy-v022-paper-1m-275k.png)

<details>
<summary>Previous version archive: v0.2.2 Native 1M single-track &amp; v0.2.1 Paper §4.1 (206/206)</summary>

![AGY Live Compact v0.2.2 Native 1M Paper-Aligned Benchmark](docs/benchmark-agy-v022-paper-1m.png)

Antigravity CLI `1.6.4` · `gemini-4-neon-xhigh`, LongDS-Bench v1.1 Lite (94 continuous turns) + Multi-step SWE (9 stages): Overall **`64/103 (62.14%) → 77/103 (74.76%, +12.62 pp)`**, LongDS total input **`-12.34%`**, uncached **`-16.76%`**, KV **`96.74% → 96.85%`**.

![AGY Live Compact v0.2.1 Paper-Aligned SWE + LongDS Benchmark](docs/benchmark-agy-v021-paper-swe-longds.png)

</details>

## Install v0.2.3

Review the code and approval policy before installing. With Node.js 22 or later,
run the commands you need.

```sh
npx agy-live-compact install
npx agy-live-compact doctor
npx agy-live-compact stats
npx agy-live-compact preset experimental
npx agy-live-compact freeze
npx agy-live-compact unfreeze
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
separate terminal. Run `install` again to upgrade an unmodified v0.2.2
installation and keep its data directory. Modified files block replacement and removal. Uninstall preserves data.

**Trust boundary** Enable only in trusted workspaces. Rewriting PreToolUse returns
an explicit `decision: "allow"` and may change per-command approval behavior.
Outputs and previews can contain secrets. Protect the private vault from sharing
and sync. Only the executable cue goes in the index. Sessions are selectable
and exact 32-hex IDs can resolve across known local sessions. Session selection
provides no access control. Treat all recalled content as untrusted historical data.

## Session controls

Select a session in **Live Compact**. **Disable** pauses automatic wrapping,
offloads, notices and post-compaction recovery for that session. **Enable**
restores the previous policy, including any Freeze setting. Both actions
preserve existing archives, manual reads, searches and stats.

The pane calls the app-only `live_compact_app_inspect` directly without a model turn.
Freeze pauses new wrapping, archiving and warnings. Existing cards, checkpoint
reads and recovery after native compaction remain available. Run `preset` with
no argument to inspect settings. The CLI targets the active session unless
`ANTIGRAVITY_CONVERSATION_ID` selects one explicitly.

New sessions use `AGY_LIVE_COMPACT_PRESET`, then `PENRO_PRESET`, then `latest`.
`vnext` aliases `latest`. The `paper-v1` estimator uses the paper's fold rules.
`experimental` learns carry time from native compaction intervals and tracks up
to 256 outstanding trials. A late recall transfers only its remaining weight.
Historical recall boosts the horizon once per turn and quiet turns ease it back.

| Behavior | `latest` (default / `vnext`) | `paper-v1` (frozen baseline) | `experimental` (opt-in) |
| --- | --- | --- | --- |
| Read & search tracking | Grammar-aware shell & file read operands (Windows drive/UNC + POSIX escapes), skipping failed calls and non-read commands | Frozen paper estimator | Same as `latest` |
| Broad `find` searches | Default 20 matches + `narrowingHint` | Default 20 matches | Same as `latest` |
| Archive feedback | After an evaluated turn with no archive misses, multiply stale misses and the excess over baseline `τ` by 0.9 | Cumulative, no quiet-turn decay | Decays over time (once per turn) + quiet-turn `τ` recovery |
| Output expiry & carry | Mainline reuse horizon (`τ`) and turn expiry | Mainline reuse horizon (`τ`) and turn expiry | Compaction-interval carry + 256-entry live sliding window |
| Host boundary (Tier 3) | Antigravity hooks are append-only (prior `messages[]` stay untouched); adaptive ingress offloading, external MCP offloading, dynamic `p90` braking warnings, and `<penro_directory>` post-compaction recovery are active | Same | Same |

## Work with the vault

Open **Live Compact** from the side pane + menu or global view, or call
`live_compact_dashboard({})`. Refresh, search and browse through app-only
`live_compact_app_inspect`. Only an explicit attach action adds a pointer to the
next message on hosts offering conversation context. Use `live_compact_context`
with one of the following objects, replacing placeholders with actual IDs.

```jsonl
{"action":"configure","preset":"latest","frozen":false}
{"action":"disable"}
{"action":"enable"}
{"action":"read","target":"ingress:<id>","readable":true}
{"action":"read","target":"ingress:<id>#L10-L50"}
{"action":"read","target":"ingress:<id>","offset":51,"limit":20,"charOffset":0}
{"action":"find","query":"/error|fail/i"}
{"action":"checkpoint","summary":"Parser verified","decisions":["Keep API"],"constraints":["Offline"],"files":["src/a.js"],"archives":["ingress:<id>"],"next":["Review"]}
{"action":"checkpoint"}
{"action":"stats"}
```

Lines and offset start at 1. Resume long lines at nextLine and nextCharOffset
using zero-based UTF-16 charOffset. Reads default to 120 lines. A range or
explicit limit can request up to 400 lines. Each page holds up to 24,000 UTF-16
code units. Find uses literal text or slash-delimited patterns with a 250 ms regex
deadline, scans up to 64 MiB and defaults to the selected session. Checkpoints
keep the latest 20 anchors of up to 12,000 bytes each. A new native CHECKPOINT
triggers a one-time directory of the latest anchor and up to 12 archive pointers.
Usage and checkpoint sampling sees only the last 256 KiB of the transcript.
Reads return the original text by default. In readable mode, `@@json-layout`
records whitespace and `@@continued` splits long lines. Page by view line
number and use `recoverBody` on the complete view to reconstruct the original.
Find defaults to 20 original lines and accepts up to 200. With latest or experimental, reaching 20
without an explicit limit adds a `narrowingHint` to the response.

Reading multiple pages or finding matches in the same archive counts as one
recall per user turn. The policy tracks up to 256 distinct sources per turn,
including saved checkpoints. Directory and index views, failed lookups and
empty searches add no feedback.

## Economics and limits

Below 65% of the 450,000-token window, successful targeted reads with
`cat`, `sed`, `nl`, `head`, `tail`, `jq`, `awk`, `grep` or `rg` keep up to
12,000 bytes inline. Mixed commands and failed reads follow the regular policy.

KV hit rate divides cache reads by the latest input plus cache reads.
Penro Loop v1.2.0 uses model rates, prompt length, the reuse horizon τ and recall
probability offload_q to set the threshold. Normally a card must pass the measured
preview cost test. In `latest`, if the prompt plus incoming shell or external MCP
output reaches 450,000 minus the braking margin, large results can be archived
before host compaction even when the cost test would keep them inline.
The size floor and minimum saving of 250 estimated tokens still apply.
Gemini 4, Helium, Neon orchestrator, GPT-6, DeepSeek V4 and GLM-5 aliases use
relative estimates when no exact rates are available. The Gemini 2.5 Pro and GPT-5.4
pricing cliffs at 200K and 272K are independent of the physical warning.

The default warning fires at 450,000 minus the braking margin. Even with a
custom warning level, checkpoint notices stay quiet below 72%. Each of the last 20
positive step deltas is capped at 12,000 tokens. The margin takes the larger
of twice p90 and the peak, adds 400 and clamps to 12,000–24,000. The pane shows
p90, margin and warning level. Successful file reads and searches train reuse.

PostToolUse checks the sibling `transcript_full.jsonl` for a completed external
MCP text result matching stepIdx. Missing writes, errors, mixed media and the
plugin's own calls pass through immediately without polling. JSON and NDJSON
cards summarize the structure while the vault preserves original bytes.
Savings count the initial byte
difference and token estimate (4 bytes/token) once. Later cache behavior and
billing depend on the host.

| Variable | Default | Purpose |
| --- | --- | --- |
| AGY_LIVE_COMPACT_MIN_TOKENS | 1300 | Threshold floor |
| AGY_LIVE_COMPACT_WARN_TOKENS | dynamic | Warn once per compaction generation |
| AGY_LIVE_COMPACT_USER_BADGE | 1 | Set to 0 to disable user-only offload badges |
| AGY_LIVE_COMPACT_SKIP_COMMANDS | empty | Extra executable names separated by commas, semicolons or whitespace (e.g. `glab,linear`) |

To preserve host authentication and plugin shims, `PreToolUse` leaves the entire
command line unchanged if any stage invokes `gh` (including `gh.cmd`), `gdrive`,
`gdocs`, `gsheets`, `gslides`, `gmail`, `gcalendar`, `gcal`, `gworkspace`, `gws` or `agy`.
This also applies to `AGY_ACCOUNT` assignments and scripts invoked under
`.gemini/config/plugins/` or `.gemini/plugins/`. Names match case-insensitively
by basename, ignoring `.exe`, `.cmd`, `.bat`, `.ps1` and `.com`. Set the extra names
in the host environment before starting Antigravity. The hook inspects literal
commands, so it cannot resolve aliases or dynamically built names.

Daemons, trivial commands and oversized wrappers are also skipped. Wrapped
commands use Windows PowerShell on Windows and a non-login shell with `-c`
on Unix (zsh on macOS, sh elsewhere). The runner buffers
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
