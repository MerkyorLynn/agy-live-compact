# Live Compact × Penro Loop

<p align="center">
  <img src="docs/penro-v121-parity-matrix.png" alt="Live Compact × Penro Loop v1.2.1 4-Repo Capability Alignment Matrix" width="100%">
</p>

Native plugin for Google Antigravity 2.0 App, Antigravity IDE and the `agy` CLI.
Long commands and completed external MCP text results get local, verifiable preview cards.
Earlier conversation prefixes stay untouched. The MCP App runs in the side pane
and the global view. [中文](README.md) · v0.3.2 · Node.js 22+

## v0.3.2

2026-12-31 · Thanks to @ercha for reporting [#6](https://github.com/MerkyorLynn/agy-live-compact/issues/6).

- `live_compact_context` now measures serialized JSON in UTF-8 bytes. Pages stay below the Desktop App’s ~10 KB inline MCP limit, with up to 7.5 KB for `read` (plus an optional `hit`) and 8 KB for `find`. This avoids the extra `read_file` round-trip caused by double truncation in ~41.6% of the reported `read` recalls.
- On Windows, a per-directory lock in `tmpdir()` serializes ACL setup. Each `editSession()` reuses `checkedDirs` during the update, fixing intermittent failures with concurrent sessions on Node 24.

### Antigravity Desktop App vs. CLI (`agy`)

The CLI does not truncate `run_command` at 10 KB. The Desktop App writes outputs over ~10 KB (~2,580 tokens) to disk and keeps a preview inline.
On desktop, `savedTokens` counts raw output kept out of the transcript. For each such archive, a ~315-token diagnostic card replaces the ~2,580-token preview. Regex `find` and `checkpoint` anchors let you revisit the output.
To keep command output under 10 KB inline, optionally set `AGY_LIVE_COMPACT_MIN_TOKENS=2600`. The threshold uses estimated tokens, so the byte cutoff is approximate.

## v0.3.1

On Windows, concurrent processes initializing the data or `sessions` directory
retry permission checks up to five times. Each retry checks whether another
process already secured the directory. If the directory changes identity, the
operation stops immediately.

## v0.3.0

Warnings and L1 offloading now share one ceiling. With a 500K plugin setting
and a 200K host limit, a 12K braking margin puts both thresholds at 188K.
Offloading counts the incoming result, so it can act before the next model step.
Penro Loop v1.2.1 keeps archive misses cumulative in `latest`. The dashboard
shows the billing regime selected by `AGY_LIVE_COMPACT_BILLING_MODE`.

## Native 1M Benchmark · v0.3.0 · `Gemini Helium xhigh` (306/306 paired turns completed)

Antigravity CLI (official append-only subscription channel) · `gemini-helium-xhigh` · **Native 1M context window** (`override=984K`, aligned with `arXiv:2612.27532` §4.2 Table 3). Stock and `v0.3.0` each completed all 8 consecutive `React-8` full-stack migration stages and 145 single-session `LongDS-145` turns (uniformly judged by `Kimi K3.2 Flash`). Raw JSON metrics: [`docs/benchmark-agy-v030-helium-1m.json`](docs/benchmark-agy-v030-helium-1m.json).

- **`React-8 SWE` strict 100% binary solves tripled (`2/8 → 6/8`)**: `S1–S4` and `S6–S7` all passed at **100%** (S1–S7 mean **`99.87%`** vs stock `99.52%`; stock solved only S1–S2). Wall clock dropped from `8,786.8s` to **`5,953.9s (−32.2%, 47.2 min faster)`**, peak context fell from `786.5K` to `777.0K`, and native compaction was pushed back from **S7 to S8** (`31` archived / `8` recalls / `627.2K` saved tokens; S8 scored `14.81%` due to an async `setState` effect-rule gate, giving an 8-stage mean of `89.24%`).
- **48.6 min faster end-to-end (`−22.3%`) with delayed compaction on both suites**: Combined wall clock fell `13,049.0s → 10,134.7s` while preserving **`97.72%`** KV cache hit rate (on par with stock `97.92%`).
- **Disciplined Penro v1.2.1 behavior on `LongDS-145`**: Under the spacious 1M window, `v0.3.0` archived only **`6`** oversized outputs with **`6/6` (100%) recalls** (`19.4K` saved tokens; zero offloads during `football`/`movies`), delaying native compaction by **`+27` turns (T81 → T108)** and finishing `81.4s` faster (`88/145` vs stock `105/145` under K3.2 Flash — single-run variance rather than archive blindness).

![AGY Live Compact v0.3.0 Native 1M Paper-Aligned Benchmark](docs/benchmark-agy-v030-helium-1m.png)

<details>
<summary>Release benchmarks &amp; version archive: v0.2.2 Native 1M Sweep (100/145 &amp; 99.23%, −23.3% input), v0.2.4 275K Constrained-Window Turnaround (108/145, +8 vs Stock), v0.2.1 FE+BE 12 tasks (−57.7% input) &amp; Paper §4.1 (206/206)</summary>

### v0.2.2 · Native 1M Benchmark · 306/306 paired turns completed

Antigravity CLI · `gemini-4-neon-xhigh` · **Native 1M context window** (`arXiv:2612.27532` §4.2, Table 3). Stock and v0.2.2 each completed 145 `LongDS-145` turns in a single session and 8 consecutive `React-8` stages, for 306 turns in total. The official XML evaluator used `GLM-5.3 Flash temp=0` to score `LongDS-145`. Playwright and Vitest verified `React-8`.

- **`LongDS-145` accuracy** rose from `97/145 (66.90%)` to `100/145 (68.97%, +2.07 pp)`, with `food` improving from `13/33` to `23/33`.
- **`React-8` mean score** rose from `98.43%` to `99.23% (+0.80 pp)`. S1–S7 held at `99.52%`, and S8 improved from `95.98%` to `97.14% (+1.16 pp)`.
- **Total input −23.3%, uncached −25.0%, and 45 min faster end-to-end**. Total input fell from `337.54M` to `258.94M (-23.29%, saving 78.60M tokens)`, uncached billed input from `7.47M` to `5.60M (-25.04%)`, and output by `9.30%`. The KV cache hit rate reached `97.84%` (`React-8 +0.56 pp`), native checkpoints fell from `170` to `99 (-41.8%)`, and wall time dropped by `2,696 s (-12.75%)`.

![AGY Live Compact v0.2.2 Native 1M Paper-Aligned Benchmark](docs/benchmark-agy-v022-paper-1m.png)

### v0.2.4 · 275K Constrained-Window LongDS-145 Turnaround (`arXiv:2612.27532` · `gemini-4-neon-xhigh` · 435 Turns)

Antigravity CLI · `gemini-4-neon-xhigh` · `AGY_CLI_AUTO_COMPACT_OVERRIDE=258K` (single-session 4-project 145-turn benchmark judged by `GLM-5.3 Flash temp=0` official XML evaluator):

- **Decisive accuracy turnaround**: **`90/145 (v0.2.2) → 108/145 (74.48%)`**, beating same-window Stock **`100/145 (+8 tasks / +5.52 pp)`**, surging **`+18 tasks (+12.41 pp)`** over `v0.2.2`, and even surpassing full Native 1M Stock (`97/145`) and `v0.2.2` (`100/145`). Late-session recall dominates: **`earthquakes 35/36 (97.2%, +16 tasks)`** and **`movies 28/34 (+4 vs Stock / +12 vs v0.2.2)`**.
- **Core architecture fixes verified in live telemetry**: Pre-compaction structured anchors **`0 → 15` (`15/15` = 100% saved before every native compaction)**, disciplined L1 archiving **`77 → 22 (-71.4%)`**, targeted line-range recalls **`0 → 15` (`68.2%` hit rate)**, exact `258,000` ceiling awareness; vs `v0.2.2`, uncached input **`-22.6%` (`5.80M → 4.49M`)**, total input **`-11.8%`**, **`62.6 min` faster**, and **`96.30%`** KV hit (matching Stock `96.32%`).

![AGY Live Compact v0.2.4 275K Constrained-Window LongDS-145 Turnaround](docs/benchmark-agy-v024-275k-longds145.png)

### v0.2.2 Paper §4.2 Dual-Track Benchmark (Native 1M &amp; Forced 275K · 612/612 Complete)

Antigravity CLI · `gemini-4-neon-xhigh`, paired across **Native 1M (306/306)** and **Forced 275K (`override 258K`, 306/306)**:

![AGY Live Compact v0.2.2 Native 1M and 275K Dual-Track Paper-Aligned Benchmark](docs/benchmark-agy-v022-paper-1m-275k.png)

### v0.2.1 Benchmark (12 Paired FE+BE Tasks · 24 Runs)

Google Antigravity CLI `1.6.4` · `gemini-helium-high` (official subscription channel), 6 eight-turn backend marathons (276 checks) + 6 WebUniverse frontend tasks (126 checks):

- **Pass rate**: **`401/402` (`99.75%`, `+1` check vs stock `400/402`)** — Backend **`6/6 · 276/276` (100%)**, Frontend `125/126`.
- **Token reduction**: Total input **`55.73M → 23.59M (-57.66%, -32.13M tokens)`**, uncached input **`3.32M → 1.71M (-48.34%`**; Backend **`-55.13%`**), mean step context **`160.6K → 67.6K (-57.9%)`**, peak context **`404.1K → 283.0K (-30.0%`; heavy backend peaks reduced `76%–78%`)**.
- **Cache & telemetry**: **`92.74%`** KV cache hit (Backend `93.65%`), `265` archived outputs, `127` recalls, `0` native checkpoints; after concurrent host load subsided, `5-restore` / `6-grid` / `06972` each ran **`10%–19%` faster** than stock.

![AGY Live Compact v0.2.1 Frontend + Backend Paired Benchmark](docs/benchmark-agy-v021-fe-be.png)

### v0.2.1 Paper §4.1 Benchmark (206/206 Complete)

Antigravity CLI `1.6.4` · `gemini-4-neon-xhigh`, LongDS-Bench v1.1 Lite (94 continuous turns) + Multi-step SWE (9 stages): Overall **`64/103 (62.14%) → 77/103 (74.76%, +12.62 pp)`**, LongDS total input **`-12.34%`**, uncached **`-16.76%`**, KV **`96.74% → 96.85%`**.

![AGY Live Compact v0.2.1 Paper-Aligned SWE + LongDS Benchmark](docs/benchmark-agy-v021-paper-swe-longds.png)

</details>

### Command output and recovery

JSON and NDJSON previews preserve the original numbers, escapes and duplicate keys.
Search lists each match on a line. Click a result to open its exact column, or use
`read` with `query` to get a match alongside the current page. Failed or mismatched
MCP results stay inline. Auth commands bypass wrapping and file-read tracking.
Windows reuses verified private directories, and interrupted upgrades recover the
verified data directory binding.

The runner inherits stdin by default. Set `AGY_LIVE_COMPACT_STDIN_IGNORE=1` for
immediate EOF or `AGY_LIVE_COMPACT_STREAM_AFTER_MS=2000` to stream after two seconds.
Once streaming starts, the command keeps its live output without an archive card.
`AGY_LIVE_COMPACT_CLOSE_GRACE_MS` controls the post-exit wait (750 ms by default,
up to 3,000 ms), with a 256 KiB limit per pipe.

## Install v0.3.2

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

The installer uses the Antigravity user plugin directory by default.
The CLI leaves `config.json` alone. On Unix a direct checkout in
`.agents/plugins/agy-live-compact/` also works. Keep the launcher executable.
For Windows use the installer to generate native Node commands and provide
Node on PATH and Windows PowerShell.

All commands accept `--config-dir DIR` and `--data-dir DIR`. Use a dedicated,
private data directory outside the plugin. Install with an explicit override
to bind both hooks and MCP to it. Otherwise the host provides `PLUGIN_DATA`
with the standard user plugin data directory as fallback. If the host
uses another directory, pass it to `stats` or `doctor` with `--data-dir` in a
separate terminal. Run `install` again to upgrade an unmodified v0.2.3, v0.2.4, v0.2.5 or v0.3.0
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
no argument to inspect settings. The CLI displays the active session by default.
Set `ANTIGRAVITY_CONVERSATION_ID` to select a session explicitly. This is
required for CLI changes when another session holds data or settings.

An explicit session preset takes priority. Otherwise each hook uses `AGY_LIVE_COMPACT_PRESET`, then `PENRO_PRESET`, then `latest`.

**Upgrading from v0.2.3 to v0.2.4.** v0.2.3 saved the resolved preset without
`presetSource`. A saved `latest` could be the default or a deliberate choice.
To preserve user choices, v0.2.4 treats every saved legacy preset as a session
setting (`presetSource: "session"`). Use the pane, CLI or `configure` to change it.
Sessions without a saved preset follow the hook environment
(`presetSource: "environment"`) until you explicitly select a preset, including `latest`.

`vnext` aliases `latest`. The `paper-v1` estimator uses the paper's fold rules.
`experimental` learns carry time from native compaction intervals and tracks up
to 256 outstanding trials. A late recall transfers only its remaining weight.
Historical recall boosts the horizon once per turn and quiet turns ease it back.

| Behavior | `latest` (default / `vnext`) | `paper-v1` (frozen baseline) | `experimental` (opt-in) |
| --- | --- | --- | --- |
| Read & search tracking | Grammar-aware shell & file read operands (Windows drive/UNC + POSIX escapes), skipping failed calls and non-read commands | Frozen paper estimator | Same as `latest` |
| Broad `find` searches | Default 20 matches + `narrowingHint` | Default 20 matches | Same as `latest` |
| Archive feedback | Cumulative archive-miss brake across turns | Cumulative | Misses decay by 0.9 per turn and completed-work compaction. Quiet turns ease `τ` toward baseline |
| Output expiry & carry | Mainline reuse horizon (`τ`) and turn expiry | Mainline reuse horizon (`τ`) and turn expiry | Compaction-interval carry + 256-entry live sliding window |
| Host boundary (Tier 3) | Antigravity hooks are append-only (prior `messages[]` stay untouched); adaptive ingress offloading, external MCP offloading, dynamic `p90` braking warnings, and `<penro_directory>` post-compaction recovery are active | Same | Same |

## Work with the vault

Open **Live Compact** from the side pane + menu or global view, or call
`live_compact_dashboard({})`. Refresh, search and browse through app-only
`live_compact_app_inspect`. Only an explicit attach action adds a pointer to the
next message on hosts offering conversation context. Use `live_compact_context`
with one of the following objects, replacing placeholders with actual IDs.
Include the exact `conversationId` from the current `<live_compact_notice>` or
`<penro_directory>`. If another session holds data or settings, searches without
a target, checkpoint saves, latest-checkpoint reads and controls require an
explicit session ID. Idle time alone never resolves this ambiguity.
A complete `checkpoint:<id>` or `ingress:<id>` resolves to its owner.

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
explicit limit can request up to 400 lines. Each JSON page holds up to 7,500 bytes
before the optional `hit`. Find uses literal text or slash-delimited patterns with a 250 ms regex
deadline, scans up to 64 MiB and defaults to the selected session. Checkpoints
keep the latest 20 anchors of up to 12,000 bytes each. A new native CHECKPOINT
triggers a one-time directory of the latest anchor and up to 12 archive pointers.
Each scan reads the last 256 KiB of the transcript once, including after a file
replacement. If the model row before a checkpoint falls outside that window,
the plugin discards that calibration and uses the configured limit or model estimate.
Reads return the original text by default. In readable mode, `@@json-layout`
records whitespace and `@@continued` splits long lines. Page by view line
number and use `recoverBody` on the complete view to reconstruct the original.
Find defaults to 20 matches and accepts up to 200, with an 8,000-byte JSON page limit.
With latest or experimental, reaching the default 20 matches or cutting a page
at the byte limit adds a `narrowingHint` with the next offset.

Reading multiple pages or finding matches in the same archive counts as one
recall per user turn. An exact ingress pointer credits its vault owner even if
another session is active. An explicitly selected reader gets turn-local
feedback when its session is writable. Only the owner settles the original offload. The policy tracks up to 256 distinct sources per turn,
including saved checkpoints. Directory and index views, failed lookups and
empty searches add no feedback.

## Economics and limits

The host limit comes from `AGY_CLI_AUTO_COMPACT_OVERRIDE` or, when unset or invalid,
the last model sample before the newest native checkpoint.
`AGY_LIVE_COMPACT_CEILING` can lower that limit. Without a verified host limit,
the plugin uses the configured ceiling or a model estimate. Explicit limits start at 32,000
tokens and accept decimal shorthand such as `258K` (258,000) or `1M` (1,000,000).
Calibration requires a model ID and valid usage of at least 100,000 tokens on
the final model row before the checkpoint. A model change or a larger prompt
invalidates it. After a checkpoint or a gap in the 256 KiB transcript scan,
pressure decisions wait for fresh model usage.
The dashboard displays the policy recorded by the hook.

A model suffix such as `[1m]` or `[200k]` sets the initial estimate to 80% of the
tagged window, with a 32K minimum. Otherwise the following estimates apply.

| Model family | Initial ceiling |
| --- | ---: |
| DeepSeek, GPT-4o | 108K |
| Claude, unknown, empty or `auto` | 170K |
| GPT-5, GPT-6, GPT-4.1, o3, o4 | 240K |
| Gemini (all variants) | 450K |

Above 90% of the initial estimate, the plugin raises it to target 75% utilization.
This adjustment stops at 450K, or 800K for the 1M tier. It applies only to
model estimates. The highest estimate holds until a model switch or native checkpoint.
An explicit `[1m]` tag starts at 800K, including on `auto[1m]`.

Below 65% of the effective ceiling, successful targeted reads with
`cat`, `sed`, `nl`, `head`, `tail`, `jq`, `awk`, `grep` or `rg` keep up to
12,000 bytes inline. Mixed commands and failed reads follow the regular policy.

KV hit rate divides cache reads by the latest input plus cache reads.
Penro Loop v1.2.1 uses model rates, prompt length, the reuse horizon τ and recall
probability offload_q to set the threshold. Normally a card must pass the measured
preview cost test. In `latest` and `experimental` both cost checks include the cached
cost of carrying a recalled slice alongside the card. `paper-v1` keeps its original equations.
Below 65% occupancy, both `latest` and `experimental` reserve a minimum of
650 preview tokens, one 1,000-token slice of savings and the expected recall
size (`offload_q × 1,000`, rounded). If the prompt plus incoming shell or external MCP
output in `latest` reaches the ceiling minus the braking margin, large results can be archived
before host compaction even when the cost test would keep them inline.
The size floor and minimum saving of 250 estimated tokens still apply.
Rates are ordered as input, cache read and output. `gpt-6.3-astra` uses
`[8, 0.4, 40]`. The generic `gpt-` fallback uses `[10, 1, 50]` (10% cache read).
Cloud models without a card or family match use `[1, 0.05, 5]` (5%).
For paid input with a zero cache rate, the policy estimates cache reads from
the model ratio or 5% if unknown.

In `auto`, a local provider or endpoint selects `local` and an all-zero card
selects `flat`. Use `metered` for a paid service behind a local proxy. Set
`local` or `flat` explicitly when the host supplies only a model name.
Both use relative compute weights `[10, 1, 25]` and omit the 200K and 272K
cloud pricing cliffs. L1 can still shorten incoming outputs to reduce KV memory
use and time to first token. Stats report `billingRegime` as `local`, `flat`,
`known_cloud` or `unlisted_cloud`.

The default warning fires at the effective ceiling minus the braking margin. It can appear
mid-turn, at most once per native checkpoint cycle. The archive count badge
appears only at the start of a turn. Custom warnings stay between 72% and the
default warning level. For small windows the 72% floor takes priority. Each of the last 20
positive step deltas is capped at 12,000 tokens. The margin takes the larger
of twice p90 and the peak, adds 400 and clamps to 12,000–24,000, capped at 35% of the ceiling. The pane shows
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
| AGY_LIVE_COMPACT_CEILING | automatic | Set a ceiling bounded by the verified host limit |
| AGY_LIVE_COMPACT_BILLING_MODE | auto | Select `auto`, `metered`, `local` or `flat` |
| AGY_LIVE_COMPACT_MIN_TOKENS | 1300 | Absolute floor, including under pressure |
| AGY_LIVE_COMPACT_WARN_TOKENS | dynamic | Warn once per compaction generation |
| AGY_LIVE_COMPACT_USER_BADGE | 1 | Set to 0 to disable user-only offload badges |
| AGY_LIVE_COMPACT_SKIP_COMMANDS | empty | Extra executable names separated by commas, semicolons or whitespace (e.g. `glab,linear`) |

To preserve host authentication and plugin shims, `PreToolUse` leaves the entire
command line unchanged if any stage invokes `gh` (including `gh.cmd`), `gdrive`,
`gdocs`, `gsheets`, `gslides`, `gmail`, `gcalendar`, `gcal`, `gworkspace`, `gws` or `agy`.
This also applies to `AGY_ACCOUNT` assignments and scripts invoked under
the host plugin directories. Names match case-insensitively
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
use standalone Node. Each warm request supplies the caller's settings.
On timeout, a standalone invocation can deliver an unacknowledged warning.
Tool completions are never replayed. Cold shell and Node startup can exceed 10 ms.
