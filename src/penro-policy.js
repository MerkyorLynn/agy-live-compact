'use strict'
// Adapted from Penro Loop v1.2.0 by Xiangjin Xie (Apache-2.0). See NOTICE.
const { SessionEstimators, POLICY_PRIORS: P, resolvePreset } = require('./penro-estimators')
const { resolvePriceRates, resolvePricingCliff, computeBashIngressThreshold,
  shouldOffloadMeasuredIngress } = require('./penro-rates')

const ceiling = 450000
const MAX_TRACKED = 256
const MIN_INGRESS = 2 * P.DEFAULT_PREVIEW_TOKENS
const tokens = value => Math.ceil(Buffer.byteLength(value) / 4)
function setting(name, fallback) {
  const n = Number(process.env['AGY_LIVE_COMPACT_' + name])
  return Number.isSafeInteger(n) && n > 0 ? n : fallback
}

// Restore data, never methods or mode flags, from a previous hook process.
function bank(s) {
  if (s.estimators instanceof SessionEstimators) return s.estimators
  s.preset = resolvePreset(s.preset)
  s.frozen ??= false
  const est = new SessionEstimators(s.preset)
  if (s.estimators) {
    for (const key of Object.keys(est)) {
      if (key !== 'paper' && key !== 'experimental' && Object.hasOwn(s.estimators, key)) {
        est[key] = s.estimators[key]
      }
    }
  } else if (Number.isFinite(s.tau)) {
    est.tau = est.baseTau = Math.max(P.TAU_MIN, Math.min(P.TAU_MAX, s.tau))
  }
  // Discount late trials even after the session leaves experimental mode.
  est.carryDiscounts = s.pendingOffloads?.some(t => t.registeredAt !== undefined) ?? false
  return (s.estimators = est)
}

function configure(s, { preset, frozen }) {
  if (preset === undefined && frozen === undefined) throw Error('Specify preset or frozen')
  if (frozen !== undefined && typeof frozen !== 'boolean') throw Error('Invalid frozen flag')
  const est = bank(s)
  if (preset !== undefined) {
    s.preset = resolvePreset(preset)
    est.carryDiscounts ||= est.experimental
    est.paper = s.preset === 'paper-v1'
    est.experimental = s.preset === 'experimental'
    // A pending trial enters the discounted bank exactly once, even across switches.
    if (est.experimental) {
      for (const trial of s.pendingOffloads || []) trial.registeredAt ??= est.registerOffload()
    }
  }
  if (frozen !== undefined) s.frozen = frozen
}

function economics(s = {}) {
  const est = bank(s)
  const priceRates = resolvePriceRates(s.latestModel)
  const pricingCliffTokens = resolvePricingCliff(s.latestModel) ?? null
  const q = est.getOffloadPrior()
  const carrySteps = est.getCarrySteps()
  const brakingMargin = est.getBrakingMargin(ceiling, P.DEFAULT_READ_HARD_CAP)
  const threshold = computeBashIngressThreshold(priceRates, 1, s.promptTokens || 0, carrySteps,
    P.DEFAULT_PREVIEW_TOKENS, q)
  return { preset: s.preset, frozen: s.frozen, disabled: !!s.disabled, tau: est.getTau(), q, offload_q: q,
    offloadAlpha: est.offloadAlpha, offloadBeta: est.offloadBeta, carrySteps,
    p90: est.getStepStats().gP90, brakingMargin, priceRates, pricingCliffTokens,
    thresholdTokens: Math.max(setting('MIN_TOKENS', 0), threshold), ceiling,
    checkpointWarnTokens: Math.max(Math.ceil(0.72 * ceiling), setting('WARN_TOKENS', ceiling - brakingMargin)) }
}

// The physical limit is independent of the optional checkpoint notice setting.
function underPressure(s, policy, incoming) {
  return policy.preset === 'latest' &&
    (s.promptTokens || 0) + incoming >= policy.ceiling - policy.brakingMargin
}

// Cheap prefilter for both transports. The vault rechecks current pressure and
// measured savings under the writer lock, including for already wrapped calls.
function mayOffload(s, { tokens: total, pureRead, exitCode }, policy = economics(s)) {
  if (s.frozen || s.disabled) return false
  if (pureRead && exitCode === 0 && total <= 12000 / 4 && (s.promptTokens || 0) < 0.65 * policy.ceiling) return false
  return total > (underPressure(s, policy, total)
    ? Math.max(MIN_INGRESS, setting('MIN_TOKENS', 0)) : policy.thresholdTokens)
}

function worthOffloading(s, details) {
  const { tokens: total, savedTokens, bodyTokens } = details
  const policy = economics(s)
  if (savedTokens < 250 || !mayOffload(s, details, policy)) return false
  return underPressure(s, policy, total) || shouldOffloadMeasuredIngress(policy.priceRates,
    1, s.promptTokens || 0, policy.carrySteps, total, total - savedTokens,
    policy.q, P.DEFAULT_READ_HARD_CAP, bodyTokens)
}

function registerOffload(s, target) {
  const est = bank(s)
  const pending = s.pendingOffloads ??= []
  if (pending.length >= MAX_TRACKED && pending.shift().registeredAt === undefined) est.observeOffload(false)
  pending.push({ target, createdStep: s.calls, registeredAt: est.registerOffload() })
}

function observeInvocation(s, sample, first, advanced) {
  const est = bank(s)
  if (first) {
    s.fileReads = []
    s.recentReads = []
    est.onUserTurn()
  }
  if (advanced) {
    // Native checkpoints expose no reliable summary/output usage. Learn the interval only.
    est.observeCompaction({ kind: 'delete', pool: 'done',
      removedTokens: Math.max(0, s.promptTokens - (sample.promptTokens ?? s.promptTokens)), summaryTokens: 0 })
    est.prevLatest = undefined
  }
  if (sample.promptTokens !== undefined && (sample.modelStep === undefined || sample.modelStep !== s.modelStep)) {
    est.observeStep(sample.promptTokens, P.DEFAULT_READ_HARD_CAP, !s.disabled && !s.frozen)
  }
  const horizon = Math.round(est.getTau())
  s.pendingOffloads = (s.pendingOffloads || []).filter(trial => {
    if (est.experimental || (!first && s.calls - trial.createdStep < horizon)) return true
    if (trial.registeredAt === undefined) est.observeOffload(false)
    return false
  })
}

// Persist the current turn's canonical IDs across hook and MCP processes.
// Stop admitting sources at the cap so old pages cannot earn credit again.
function observeArchiveMiss(s, target) {
  const seen = s.recentReads ??= []
  if (seen.length >= MAX_TRACKED || seen.includes(target)) return false
  seen.push(target)
  const est = bank(s)
  est.observeReuse(est.getTau(), true)
  return true
}

function observeRecall(s, row) {
  if (!observeArchiveMiss(s, row.target)) return
  const est = bank(s)
  s.recallHits = (s.recallHits || 0) + 1
  const i = s.pendingOffloads?.findIndex(r => r.target === row.target) ?? -1
  if (i >= 0) {
    const [trial] = s.pendingOffloads.splice(i, 1)
    if (trial.registeredAt === undefined) est.observeOffload(true)
    else est.creditReread(trial.registeredAt)
    s.reused = (s.reused || 0) + 1
  }
}

function observeFiles(s, targets, step) {
  const est = bank(s)
  const files = new Map(s.fileReads)
  for (const target of targets) {
    if (target.startsWith('ingress:')) {
      const row = s.recent?.find(r => r.target === target) ||
        s.pendingOffloads?.find(r => r.target === target)
      if (row) observeRecall(s, row)
    } else if (target === 'history.txt') {
      observeArchiveMiss(s, target)
    } else if (target !== 'catalog' && !target.startsWith('catalog/')) {
      const last = files.get(target)
      if (last !== undefined && step > last) est.observeReuse(step - last)
      files.delete(target)
      files.set(target, Math.max(step, last ?? 0))
    }
  }
  s.fileReads = [...files].slice(-MAX_TRACKED)
}

module.exports = { SessionEstimators, POLICY_PRIORS: P, resolvePreset, economics, bank, configure,
  registerOffload, observeInvocation, observeRecall, observeArchiveMiss, observeFiles,
  MIN_INGRESS, mayOffload, worthOffloading, tokens, ceiling,
  resolvePriceRates, resolvePricingCliff, computeBashIngressThreshold, shouldOffloadMeasuredIngress }
