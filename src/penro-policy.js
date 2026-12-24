'use strict'
// Adapted from Penro Loop v1.2.0 by Xiangjin Xie (Apache-2.0). See NOTICE.
const { SessionEstimators, POLICY_PRIORS: P, resolvePreset } = require('./penro-estimators')
const { resolvePriceRates, resolvePricingCliff, computeBashIngressThreshold,
  shouldOffloadMeasuredIngress } = require('./penro-rates')

const ceiling = 450000
const MAX_TRACKED = 256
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
  return { preset: s.preset, frozen: s.frozen, tau: est.getTau(), q, offload_q: q,
    offloadAlpha: est.offloadAlpha, offloadBeta: est.offloadBeta, carrySteps,
    p90: est.getStepStats().gP90, brakingMargin, priceRates, pricingCliffTokens,
    thresholdTokens: Math.max(setting('MIN_TOKENS', 0), threshold), ceiling,
    checkpointWarnTokens: setting('WARN_TOKENS', ceiling - brakingMargin) }
}

function worthOffloading(s, { tokens: total, savedTokens, bodyTokens }) {
  if (s.frozen || savedTokens < 250) return false
  const policy = economics(s)
  return total > policy.thresholdTokens && shouldOffloadMeasuredIngress(policy.priceRates,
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
    est.onUserTurn()
  }
  if (advanced) {
    // Native checkpoints expose no reliable summary/output usage. Learn the interval only.
    est.observeCompaction({ kind: 'delete', pool: 'done',
      removedTokens: Math.max(0, s.promptTokens - (sample.promptTokens ?? s.promptTokens)), summaryTokens: 0 })
    est.prevLatest = undefined
  }
  if (sample.promptTokens !== undefined && (sample.modelStep === undefined || sample.modelStep !== s.modelStep)) {
    est.observeStep(sample.promptTokens, P.DEFAULT_READ_HARD_CAP)
  }
  const horizon = Math.round(est.getTau())
  s.pendingOffloads = (s.pendingOffloads || []).filter(trial => {
    if (est.experimental || (!first && s.calls - trial.createdStep < horizon)) return true
    if (trial.registeredAt === undefined) est.observeOffload(false)
    return false
  })
}

function observeRecall(s, row) {
  const est = bank(s)
  s.recallHits++
  const i = s.pendingOffloads?.findIndex(r => r.target === row.target) ?? -1
  if (i >= 0) {
    const [trial] = s.pendingOffloads.splice(i, 1)
    if (trial.registeredAt === undefined) est.observeOffload(true)
    else est.creditReread(trial.registeredAt)
    s.reused = (s.reused || 0) + 1
  }
  if (!s.recentReads.includes(row.target)) {
    s.recentReads = [row.target, ...s.recentReads].slice(0, MAX_TRACKED)
    est.observeReuse(Math.max(1, s.calls - row.calls))
  }
}

function observeFiles(s, targets, step) {
  const est = bank(s)
  const files = new Map(s.fileReads)
  for (const target of targets) {
    if (target.startsWith('ingress:')) {
      const row = s.recent.find(r => r.target === target) ||
        s.pendingOffloads?.find(r => r.target === target)
      if (row) observeRecall(s, { target, calls: row.calls ?? row.createdStep })
    } else if (target === 'history.txt' || target.startsWith('catalog/')) {
      est.observeReuse(est.getTau(), true)
    } else {
      const last = files.get(target)
      if (last !== undefined && step > last) est.observeReuse(step - last)
      files.delete(target)
      files.set(target, Math.max(step, last ?? 0))
    }
  }
  s.fileReads = [...files].slice(-MAX_TRACKED)
}

module.exports = { SessionEstimators, POLICY_PRIORS: P, resolvePreset, economics, bank, configure,
  registerOffload, observeInvocation, observeRecall, observeFiles, worthOffloading, tokens, ceiling,
  resolvePriceRates, resolvePricingCliff, computeBashIngressThreshold, shouldOffloadMeasuredIngress }
