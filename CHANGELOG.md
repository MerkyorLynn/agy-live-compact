# Changelog

## [0.3.2] - 2026-12-31

- Thanks to @ercha for [#6](https://github.com/MerkyorLynn/agy-live-compact/issues/6). Limit serialized `live_compact_context` pages to 7.5 KB for `read` (plus the optional `hit`) and 8 KB for `find`. Staying below the Desktop App’s ~10 KB MCP cutoff avoids a second truncation and an extra `read_file` call, which affected ~41.6% of reported reads.
- Serialize Windows ACL initialization with a per-directory lock in `tmpdir()` and reuse `checkedDirs` within each `editSession()` to fix intermittent concurrent updates on Node 24.

The Desktop App previews ~10 KB (~2,580 tokens) of long `run_command` outputs and writes the rest to disk. The `agy` CLI has no such cutoff. Desktop `savedTokens` counts raw output kept out of the transcript. Each archived long output replaces that preview with a ~315-token diagnostic card, with regex `find` and `checkpoint` anchors for recall. Set `AGY_LIVE_COMPACT_MIN_TOKENS=2600` to keep smaller outputs inline based on estimated tokens.

## [0.3.1] - 2026-12-30

- Fix a Windows race when multiple processes initialize the data or sessions directory. Retry ACL checks up to five times, reuse a verified grant, and stop immediately if the directory changes identity.
- Verify unmodified v0.3.0 installations during upgrades and preserve the data directory.

## [0.3.0] - 2026-12-29

- Full Penro Loop v1.2.1 alignment. `latest` and `vnext` retain the cumulative archive-miss brake. Only `experimental` decays misses by 0.9.
- Fix the warn-early/offload-late inversion. One self-calibrating ceiling now governs warnings, headroom and L1 offload pressure. The host limit caps the plugin setting. Model families, window tags and fresh usage guide cold starts.
- Add the `gpt-6.3-astra` card, correct the generic `gpt-` cache-read ratio to 10% and use 5% for unlisted cloud models. Derive a positive cache rate for partially priced cards.
- Add `AGY_LIVE_COMPACT_BILLING_MODE` (`auto`, `metered`, `local`, `flat`) and display the resolved regime in stats and the dashboard. Local and flat plans retain tail-only offloading without cloud pricing cliffs.
- Forward billing mode through warm hooks and wrapped commands. Verify unmodified v0.2.5 bundles during upgrades.

## [0.2.5] - 2026-12-29

- Keep original JSON and NDJSON tokens in shell and external MCP previews. Leave failed, cancelled or mismatched MCP results inline.
- Recognize more auth and plugin command positions in PowerShell, CMD, xargs and zsh. Exclude bypassed commands from reread estimates.
- Verify Windows directory privacy before changing permissions and after repairs. Recover verified custom data bindings after interrupted upgrades.
- Forward signals during launch, bound post-exit draining and add optional EOF and delayed streaming controls.
- Return UTF-16 columns and lengths for each find match. Jump to the match in the dashboard and optionally include a hit on a sequential read.

## [0.2.4] - 2026-12-28

- Preserve the latest hook policy across delayed shell completions. Deduplicate retries and recover unacknowledged warnings and recovery directories.
- Resolve exact checkpoint IDs across sessions, require a conversation ID for ambiguous actions and keep secondary recall feedback best-effort.
- Calibrate from the last model sample before a checkpoint, discard contradicted estimates, bound warnings and wait for fresh usage before applying pressure.
- Account for recalled KV and apply the adaptive small-output floor in `latest` and `experimental`, preserve the `paper-v1` baseline and count each recalled source once per turn.

## [0.2.3] - 2026-12-27

- Skip `PreToolUse` command wrapping for Antigravity plugin and auth CLIs (`gh` / `gh.cmd`, `gdrive`, `gdocs`, `gsheets`, `gslides`, `gmail`, `gcalendar`, `gcal`, `gworkspace`, `gws`, `agy`), `AGY_ACCOUNT=...` account-routed commands, and scripts invoked under `.gemini/config/plugins/` or `.gemini/plugins/` (including PowerShell `& "..."`, `cmd /c`, pipelines and chained commands), preventing host credential injection (`GH_TOKEN` / OAuth) and shim checks from breaking (#3, thanks @thomaswcy0116).
- Add opt-in `AGY_LIVE_COMPACT_SKIP_COMMANDS` environment variable (names separated by commas, semicolons or whitespace) to bypass wrapping for additional CLIs without editing installed plugin files. Warm hooks version the local pipe (`v2`) and forward the caller's skip list per request.
- Flush buffered stdout/stderr immediately (and stream subsequent output directly) before forwarding `SIGINT`, `SIGTERM`, or `SIGHUP` to a wrapped shell command, and skip Shadow Vault offloading for signal-terminated commands even if the child traps the signal and exits `0` (#4, thanks @Turroise).
- Verify v0.2.2 installations from the release tag and subsequent benchmark README before upgrading. Preserve the bound data directory and roll back a failed directory swap.

## [0.2.2] - 2026-12-26

- Count each recalled source once per user turn, up to 256 sources. Directory and index views, failed lookups and empty searches leave feedback unchanged. In `latest`, quiet working turns decay stale miss feedback by 0.9.
- Keep successful targeted shell reads up to 12,000 bytes inline below 65% utilization. In `latest`, account for incoming shell and external MCP output before the host reaches its compaction margin. Suppress checkpoint warnings below 72%.
- Increase archive reads to 120 lines by default, up to 400 lines and 24,000 UTF-16 units per page. Describe targets, ranges and continuation fields in the MCP schema.
- Extend relative cost estimates for Gemini 4, Helium, Neon orchestrator, GPT-6, DeepSeek V4 and GLM-5 aliases.
- Add per-session Disable and Enable in MCP and the dashboard, preserving recall, stats and the previous Freeze setting (thanks @baother). Support verified upgrades from v0.2.1.

## [0.2.1] - 2026-12-24

- Added cryptographic bundle verification for prior published `agy-live-compact` releases (`0.1.0`, `0.2.0`) so `npx agy-live-compact install` and `uninstall` upgrade or remove existing unmodified installations atomically in one command while continuing to reject tampered plugin files.
- **v0.2.1 Paired Frontend + Backend Benchmark (`agy 1.6.4` · `gemini-helium-high`, 12 paired tasks / 24 runs / 402 checks)**: Passed **`401/402` checks (`99.75%`, `+1` vs Stock `400/402`; Backend `6/6` · `276/276` 100%)**, cutting total input by **`-57.66%`** (`55.73M → 23.59M`, saving `32.13M` tokens), uncached input by **`-48.34%`** (Backend **`-55.13%`**), mean step context by **`-57.90%`** (`160.6K → 67.6K`), and peak context by **`-29.97%`** (`404.1K → 283.0K`; heavy backend tasks `3-coldstore`/`5-restore`/`6-grid` dropped `76%–78%`), with **`265` archived outputs**, **`127` recalls**, **`0` native checkpoints**, and KV hit **`92.74%`** (Backend `93.65%`). Chart: [benchmark-agy-v021-fe-be.png](docs/benchmark-agy-v021-fe-be.png) · [Paper-aligned SWE + LongDS chart](docs/benchmark-agy-v021-paper-swe-longds.png).

## [0.2.0] - 2026-12-24

- Aligned policy estimators and model cards with Penro Loop `v1.2.0` (`arXiv:2612.27532`): added full `SessionEstimators` (`offloadAlpha` / `offloadBeta` adaptive recall probability `offload_q`, EWMA reuse horizon `τ`, Winsorized step-delta `p90` physical braking margin), tiered model tariffs and `200K` / `272K` pricing cliffs (`Gemini 4 Neon/Carbon/Hydrogen`, `Gemini 2.5`, `Claude`, `GPT`, `DeepSeek`), and all three presets (`latest` / `vnext`, `paper-v1`, `experimental`).
- Added mid-session `Freeze` / `Resume` controls and live preset switching across the Side-Pane MCP App Dashboard (`live_compact_app_inspect` `configure`, zero model tokens), `live_compact_context` (`configure`), and CLI (`agy-live-compact preset|freeze|unfreeze`).
- Added wildcard (`*`) `PreToolUse` / `PostToolUse` read-target tracking (`src/penro-read-targets.js`) supporting POSIX and Windows drive/UNC backslash shell commands while skipping failed calls and non-read commands, plus completed external MCP text output offloading via `transcript_full.jsonl` (`src/external-mcp.js`).
- Added structural JSON / NDJSON ingress preview cards, lossless `structure-view` (`@@json-layout` / `@@continued`) readable archive mode (`readable: true`), and 20-match `find` `narrowingHint` on `latest` and `experimental`.

## [0.1.0] - 2026-12-24

- Initial Google Antigravity native plugin (`Antigravity 2.0 App`, `Antigravity IDE`, `agy` CLI) with `run_command` output offloading, private `0700`/`0600` Shadow Vault, post-compaction `<penro_directory>` checkpoint recovery, and MCP App side-pane dashboard.
