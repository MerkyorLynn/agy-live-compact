# Changelog

## [0.2.3] - 2026-12-27

- Flush buffered stdout/stderr before forwarding SIGINT, SIGTERM or SIGHUP to a wrapped shell command, so partial output survives cancellation and timeouts instead of being dropped when the runner is stopped.
- Skip Shadow Vault offloading for a wrapped command that received a forwarded termination signal, even when the child exits with status 0 after trapping it.
- Add regression tests for signal-forwarded partial output and cancelled-command offloading.

## [0.2.2] - 2026-12-26

- Count each recalled source once per user turn, up to 256 sources. Directory and index views, failed lookups and empty searches leave feedback unchanged. In `latest`, quiet working turns decay stale miss feedback by 0.9.
- Keep successful targeted shell reads up to 12,000 bytes inline below 65% utilization. In `latest`, account for incoming shell and external MCP output before the host reaches its compaction margin. Suppress checkpoint warnings below 72%.
- Increase archive reads to 120 lines by default, up to 400 lines and 24,000 UTF-16 units per page. Describe targets, ranges and continuation fields in the MCP schema.
- Extend relative cost estimates for Gemini 4, Helium, Neon orchestrator, GPT-6, DeepSeek V4 and GLM-5 aliases.
- Add per-session Disable and Enable in MCP and the dashboard, preserving recall, stats and the previous Freeze setting (thanks @baother). Support verified upgrades from v0.2.1.

## [0.2.1] - 2026-12-24

- Added cryptographic bundle verification for prior published `agy-live-compact` releases (`0.1.0`, `0.2.0`) so `npx agy-live-compact install` and `uninstall` upgrade or remove existing unmodified installations atomically in one command while continuing to reject tampered plugin files.
- **v0.2.1 Paired Frontend + Backend Benchmark (`agy 1.6.4` · `gemini-helium-high`, 12 paired tasks / 24 runs / 402 checks)**: Passed **`401/402` checks (`99.75%`, `+1` vs Stock `400/402`; Backend `6/6` · `276/276` 100%)**, cutting total input by **`-57.66%`** (`55.73M → 23.59M`, saving `32.13M` tokens), uncached input by **`-48.34%`** (Backend **`-55.13%`**), mean step context by **`-57.90%`** (`160.6K → 67.6K`), and peak context by **`-29.97%`** (`404.1K → 283.0K`; heavy backend tasks `3-coldstore`/`5-restore`/`6-grid` dropped `76%–78%`), with **`265` archived outputs**, **`127` recalls**, **`0` native checkpoints**, and KV hit **`92.74%`** (Backend `93.65%`). Chart: [benchmark-agy-v021-fe-be.png](docs/benchmark-agy-v021-fe-be.png) *(Paper-aligned `arXiv:2612.27532` SWE + LongDS chart on `gemini-4-neon-xhigh` will be appended upon completion)*.

## [0.2.0] - 2026-12-24

- Aligned policy estimators and model cards with Penro Loop `v1.2.0` (`arXiv:2612.27532`): added full `SessionEstimators` (`offloadAlpha` / `offloadBeta` adaptive recall probability `offload_q`, EWMA reuse horizon `τ`, Winsorized step-delta `p90` physical braking margin), tiered model tariffs and `200K` / `272K` pricing cliffs (`Gemini 4 Neon/Carbon/Hydrogen`, `Gemini 2.5`, `Claude`, `GPT`, `DeepSeek`), and all three presets (`latest` / `vnext`, `paper-v1`, `experimental`).
- Added mid-session `Freeze` / `Resume` controls and live preset switching across the Side-Pane MCP App Dashboard (`live_compact_app_inspect` `configure`, zero model tokens), `live_compact_context` (`configure`), and CLI (`agy-live-compact preset|freeze|unfreeze`).
- Added wildcard (`*`) `PreToolUse` / `PostToolUse` read-target tracking (`src/penro-read-targets.js`) supporting POSIX and Windows drive/UNC backslash shell commands while skipping failed calls and non-read commands, plus completed external MCP text output offloading via `transcript_full.jsonl` (`src/external-mcp.js`).
- Added structural JSON / NDJSON ingress preview cards, lossless `structure-view` (`@@json-layout` / `@@continued`) readable archive mode (`readable: true`), and 20-match `find` `narrowingHint` on `latest` and `experimental`.

## [0.1.0] - 2026-12-24

- Initial Google Antigravity native plugin (`Antigravity 2.0 App`, `Antigravity IDE`, `agy` CLI) with `run_command` output offloading, private `0700`/`0600` Shadow Vault, post-compaction `<penro_directory>` checkpoint recovery, and MCP App side-pane dashboard.
