# Changelog

## [0.2.1] - 2026-12-24

- Added cryptographic bundle verification for prior published `agy-live-compact` releases (`0.1.0`, `0.2.0`) so `npx agy-live-compact install` and `uninstall` upgrade or remove existing unmodified installations atomically in one command while continuing to reject tampered plugin files.

## [0.2.0] - 2026-12-24

- Aligned policy estimators and model cards with Penro Loop `v1.2.0` (`arXiv:2612.27532`): added full `SessionEstimators` (`offloadAlpha` / `offloadBeta` adaptive recall probability `offload_q`, EWMA reuse horizon `τ`, Winsorized step-delta `p90` physical braking margin), tiered model tariffs and `200K` / `272K` pricing cliffs (`Gemini 4 Neon/Carbon/Hydrogen`, `Gemini 2.5`, `Claude`, `GPT`, `DeepSeek`), and all three presets (`latest` / `vnext`, `paper-v1`, `experimental`).
- Added mid-session `Freeze` / `Resume` controls and live preset switching across the Side-Pane MCP App Dashboard (`live_compact_app_inspect` `configure`, zero model tokens), `live_compact_context` (`configure`), and CLI (`agy-live-compact preset|freeze|unfreeze`).
- Added wildcard (`*`) `PreToolUse` / `PostToolUse` read-target tracking (`src/penro-read-targets.js`) supporting POSIX and Windows drive/UNC backslash shell commands while skipping failed calls and non-read commands, plus completed external MCP text output offloading via `transcript_full.jsonl` (`src/external-mcp.js`).
- Added structural JSON / NDJSON ingress preview cards, lossless `structure-view` (`@@json-layout` / `@@continued`) readable archive mode (`readable: true`), and 20-match `find` `narrowingHint` on `latest` and `experimental`.

## [0.1.0] - 2026-12-24

- Initial Google Antigravity native plugin (`Antigravity 2.0 App`, `Antigravity IDE`, `agy` CLI) with `run_command` output offloading, private `0700`/`0600` Shadow Vault, post-compaction `<penro_directory>` checkpoint recovery, and MCP App side-pane dashboard.
