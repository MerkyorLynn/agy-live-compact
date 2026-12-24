'use strict'
// Adapted from Penro Loop by Xiangjin Xie (Apache-2.0). See NOTICE.
// Relative cold input, cached input and output priors for routing only.
const families = [
  ['gemini-4-neon', 10, 1, 40],
  ['gemini-4-carbon', 10, 1, 80],
  ['gemini-4-hydrogen', 10, 1, 60],
  ['claude-', 10, 1, 50],
  ['gpt-', 10, 2, 60],
  ['', 10, 1, 55]
]
const ceiling = 450000
const clamp = (n, min, max) => Math.min(max, Math.max(min, n))
const tokens = value => Math.ceil(Buffer.byteLength(value) / 4)
function setting(name, fallback) {
  const n = Number(process.env['AGY_LIVE_COMPACT_' + name])
  return Number.isSafeInteger(n) && n > 0 ? n : fallback
}

function economics(s = {}) {
  const model = String(s.latestModel || '').toLowerCase().split('/').pop()
  const [, cold, cached, out] = families.find(([prefix]) => model.startsWith(prefix))
  const tau = clamp(s.tau ?? 10, 4, 40)
  const q = Math.min(0.85, (1 + (s.reused || 0)) / (10 + (s.archivedOutputs || 0)))
  const pressure = clamp((s.promptTokens || 0) / ceiling, 0, 1)
  // Compare one cold insertion and future rentals to the expected cost of
  // a 1000-token recall, including tool overhead and cached prefix replay.
  const rental = cold + tau * (cached + (cold - cached) * (1 - (s.cacheHitRate ?? 0)))
  const reload = 1400 * cold + 350 * out + Math.min(s.promptTokens || 0, ceiling) * cached
  const floor = setting('MIN_TOKENS', 1100)
  const premium = clamp(550 + q * reload / rental, 0, 3200 - Math.min(floor, 3200))
  const thresholdTokens = Math.round(floor + premium * (1 - pressure) ** 2)
  return { thresholdTokens, tau, q, ceiling, checkpointWarnTokens: setting('WARN_TOKENS', 320000) }
}

function observeRecall(s, row) {
  s.recallHits++
  if (!row || s.recentReads.includes(row.target)) return
  s.recentReads = [row.target, ...s.recentReads].slice(0, 64)
  s.reused = Math.min(s.archivedOutputs, (s.reused || 0) + 1)
  const distance = Math.max(1, s.calls - row.calls)
  const target = Math.min(40, distance) / Math.LN2
  s.tau = clamp(s.tau + clamp(0.25 * (target - s.tau), -8, 8), 4, 40)
}

module.exports = { economics, observeRecall, tokens, ceiling }
