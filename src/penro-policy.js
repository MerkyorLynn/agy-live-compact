'use strict'
// Adapted from Penro Loop v1.2.0 by Xiangjin Xie (Apache-2.0). See NOTICE.
const { SessionEstimators, POLICY_PRIORS: P, resolvePreset } = require('./penro-estimators')
const { modelIdentity, resolvePriceRates, resolvePricingCliff, computeBashIngressThreshold,
  shouldOffloadMeasuredIngress } = require('./penro-rates')

const DEFAULT_CEILING = 450000
const MIN_ENV_CEILING = 32000
const MIN_OBSERVED_CEILING = 100000
const POLICY_KEYS = ['AGY_LIVE_COMPACT_CEILING', 'AGY_CLI_AUTO_COMPACT_OVERRIDE',
  'AGY_LIVE_COMPACT_MIN_TOKENS', 'AGY_LIVE_COMPACT_WARN_TOKENS',
  'AGY_LIVE_COMPACT_USER_BADGE', 'AGY_LIVE_COMPACT_PRESET', 'PENRO_PRESET']

// Use the same allowlist on disk and in the wrapped runner. Never copy the
// whole environment or persist the CLI skip list. Null means explicitly unset.
function policyEnv(env) {
  return Object.fromEntries(POLICY_KEYS.map(key => [key, env[key] ?? null]))
}
function sessionEnv(s) {
  return s.hookPolicy ?? process.env
}
// Keep the raw last sample available for diagnostics across a checkpoint.
function occupancyValid(s) {
  return s.occupancyValid !== false && (!(s.lastCheckpointStep >= 0) || s.modelStep > s.lastCheckpointStep)
}
function occupancy(s) {
  return occupancyValid(s) ? s.promptTokens || 0 : 0
}
const MAX_TRACKED = 256
const MIN_INGRESS = 2 * P.DEFAULT_PREVIEW_TOKENS
const hasHeadroom = (s, ceiling) => occupancy(s) < 0.65 * ceiling
const tokens = value => Math.ceil(Buffer.byteLength(value) / 4)
function setting(env, name, fallback) {
  const n = Number(env['AGY_LIVE_COMPACT_' + name])
  return Number.isSafeInteger(n) && n > 0 ? n : fallback
}

// Decimal shorthand deliberately errs early on hosts using binary units.
// Only accept whole token counts, including suffixed fractions such as 0.5M.
function parseCeiling(value) {
  const match = /^(\d+)(?:\.(\d+))?([km]?)$/i.exec(value?.trim())
  if (!match) return
  const places = { K: 3, M: 6 }[match[3].toUpperCase()] ?? 0
  const fraction = match[2] || ''
  if (fraction.length > places) return
  const n = Number(match[1] + fraction.padEnd(places, '0'))
  if (Number.isSafeInteger(n) && n >= MIN_ENV_CEILING) return n
}

function clearObservation(s) {
  delete s.observedCeiling
  delete s.observedCeilingModel
  delete s.observedCeilingStep
}

function invalidateObservation(s, model, prompt, step = s.lastCheckpointStep) {
  if (s.observedCeiling === undefined) return
  const active = modelIdentity(model)
  if (active && modelIdentity(s.observedCeilingModel) === active && s.observedCeilingStep === step &&
      Number.isSafeInteger(s.observedCeilingStep) && Number.isSafeInteger(s.observedCeiling) &&
      s.observedCeiling >= MIN_OBSERVED_CEILING && !(prompt > s.observedCeiling)) return
  clearObservation(s)
}

function observeHostModel(s, name) {
  const host = modelIdentity(name)
  if (!host) return
  // Auto-selected sessions can lack a host ID. Older snapshots can also
  // disagree with their own host after accepting a trailing usage row.
  const previous = modelIdentity(s.hookModelName)
  const latest = modelIdentity(s.latestModel)
  if ((previous && previous !== host) || ((latest || s.modelStep != null) && latest !== host)) {
    s.modelSwitchStep = Math.max(s.transcriptModelStep ?? -1, s.modelStep ?? -1, s.lastCheckpointStep ?? -1)
    clearObservation(s)
    s.occupancyValid = false
    if (s.estimators) delete s.estimators.prevLatest
    if (s.pendingDelivery?.kind === 'warning') delete s.pendingDelivery
    if (s.retryNotice?.kind === 'warning') delete s.retryNotice
  }
  s.latestModel = s.hookModelName = name.trim()
}

function effectiveCeiling(s, env) {
  invalidateObservation(s, s.latestModel, occupancy(s))
  return parseCeiling(env.AGY_LIVE_COMPACT_CEILING) ??
    parseCeiling(env.AGY_CLI_AUTO_COMPACT_OVERRIDE) ?? s.observedCeiling ?? DEFAULT_CEILING
}

// A configured preset (including legacy saved choices) outranks environment
// defaults. An inferred preset must follow the next hook's request.
function hasSessionPreset(s) {
  return s.presetSource === 'session' || (s.presetSource == null && s.preset !== undefined)
}

function bank(s, env = sessionEnv(s), choice) {
  s.presetSource ??= hasSessionPreset(s) ? 'session' : 'environment'
  const preset = resolvePreset(choice ?? (s.presetSource === 'session' ? s.preset : undefined), env)
  if (s.estimators instanceof SessionEstimators && preset === s.preset) return s.estimators
  const changed = s.preset !== undefined && s.preset !== preset
  s.preset = preset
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
  if (changed && est.experimental) {
    for (const trial of s.pendingOffloads || []) trial.registeredAt ??= est.registerOffload()
  }
  return (s.estimators = est)
}

function configure(s, { preset, frozen }) {
  if (preset === undefined && frozen === undefined) throw Error('Specify preset or frozen')
  if (frozen !== undefined && typeof frozen !== 'boolean') throw Error('Invalid frozen flag')
  if (preset !== undefined) {
    bank(s, sessionEnv(s), resolvePreset(preset))
    s.presetSource = 'session'
  }
  if (frozen !== undefined) s.frozen = frozen
}

function economics(s = {}, env = sessionEnv(s)) {
  const est = bank(s, env)
  const ceiling = effectiveCeiling(s, env)
  const priceRates = resolvePriceRates(s.latestModel)
  const pricingCliffTokens = resolvePricingCliff(s.latestModel) ?? null
  const q = est.getOffloadPrior()
  const carrySteps = est.getCarrySteps()
  const brakingMargin = est.getBrakingMargin(ceiling, P.DEFAULT_READ_HARD_CAP)
  const threshold = computeBashIngressThreshold(priceRates, 1, occupancy(s), carrySteps,
    P.DEFAULT_PREVIEW_TOKENS, q, P.DEFAULT_READ_HARD_CAP, s.preset)
  // The plugin's cost window can be larger than the host's native window.
  const warningCeiling = Math.min(ceiling, parseCeiling(env.AGY_CLI_AUTO_COMPACT_OVERRIDE) ?? ceiling)
  const earliest = Math.ceil(0.72 * warningCeiling)
  const latest = Math.max(earliest, warningCeiling - brakingMargin)
  // With ample room, aim to save at least one standard slice after the
  // preview and the expected appended recall (q * one slice).
  const floor = !est.paper && hasHeadroom(s, ceiling)
    ? P.DEFAULT_PREVIEW_TOKENS + P.DEFAULT_RELOAD_SLICE_TOKENS +
      Math.round(q * P.DEFAULT_RELOAD_SLICE_TOKENS) : MIN_INGRESS
  return { preset: s.preset, frozen: s.frozen, disabled: !!s.disabled, tau: est.getTau(), q, offload_q: q,
    offloadAlpha: est.offloadAlpha, offloadBeta: est.offloadBeta, carrySteps,
    occupancyValid: occupancyValid(s), p90: est.getStepStats().gP90, brakingMargin, priceRates, pricingCliffTokens,
    thresholdTokens: Math.max(setting(env, 'MIN_TOKENS', 0), floor, threshold), ceiling,
    checkpointWarnTokens: Math.max(earliest, Math.min(latest, setting(env, 'WARN_TOKENS', latest))) }
}

// The physical limit is independent of the optional checkpoint notice setting.
function underPressure(s, policy, incoming) {
  return policy.preset === 'latest' && occupancyValid(s) &&
    occupancy(s) + incoming >= policy.ceiling - policy.brakingMargin
}

// Cheap prefilter for both transports. The vault rechecks current pressure and
// measured savings under the writer lock, including for already wrapped calls.
function mayOffload(s, { tokens: total, pureRead, exitCode }, env = sessionEnv(s), policy = economics(s, env)) {
  if (s.frozen || s.disabled) return false
  if (pureRead && exitCode === 0 && total <= 12000 / 4 && hasHeadroom(s, policy.ceiling)) return false
  return total > (underPressure(s, policy, total)
    ? Math.max(MIN_INGRESS, setting(env, 'MIN_TOKENS', 0)) : policy.thresholdTokens)
}

function worthOffloading(s, details, env = sessionEnv(s)) {
  const { tokens: total, savedTokens, bodyTokens } = details
  const policy = economics(s, env)
  if (savedTokens < 250 || !mayOffload(s, details, env, policy)) return false
  return underPressure(s, policy, total) || shouldOffloadMeasuredIngress(policy.priceRates,
    1, occupancy(s), policy.carrySteps, total, total - savedTokens,
    policy.q, P.DEFAULT_READ_HARD_CAP, bodyTokens, policy.preset)
}

function registerOffload(s, target, env) {
  const est = bank(s, env)
  const pending = s.pendingOffloads ??= []
  if (pending.length >= MAX_TRACKED && pending.shift().registeredAt === undefined) est.observeOffload(false)
  pending.push({ target, createdStep: s.calls, registeredAt: est.registerOffload() })
}

function observeInvocation(s, sample, first, advanced, env) {
  const est = bank(s, env)
  if (first) {
    s.fileReads = []
    s.recentReads = []
    est.onUserTurn()
  }
  const checkpoint = advanced ? sample.lastCheckpointStep : s.lastCheckpointStep
  const activeModel = s.hookModelName ?? sample.latestModel ?? s.latestModel
  const identity = modelIdentity(sample.usageModel)
  const verified = identity && identity === modelIdentity(activeModel)
  const measured = sample.promptTokens !== undefined && (!(checkpoint >= 0) || sample.modelStep > checkpoint) &&
    (sample.modelStep === undefined || s.modelStep === undefined || sample.modelStep > s.modelStep)
  const fresh = verified && measured
  if (fresh) s.occupancyValid = true
  else if (advanced || sample.tailStart > (s.transcriptOffset ?? 0) ||
           sample.transcriptOffset < s.transcriptOffset) s.occupancyValid = false
  if (advanced) {
    const model = modelIdentity(sample.preCheckpointModel)
    const before = model && model === modelIdentity(activeModel) ? sample.preCheckpointPromptTokens : undefined
    if (Number.isSafeInteger(before) && before >= MIN_OBSERVED_CEILING) {
      s.observedCeiling = before
      s.observedCeilingModel = activeModel
      s.observedCeilingStep = checkpoint
    }
    est.observeCompaction({ kind: 'delete', pool: 'done',
      removedTokens: Math.max(0, (before ?? 0) - (fresh ? sample.promptTokens : 0)), summaryTokens: 0 })
    est.prevLatest = undefined
  }
  const peak = verified ? sample.maxPromptTokensObserved ?? sample.promptTokens : undefined
  invalidateObservation(s, activeModel, peak, checkpoint)
  // Standalone estimator callers can supply model-free deltas, never occupancy.
  if (measured && (verified || activeModel == null)) {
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

module.exports = { policyEnv, POLICY_KEYS, hasSessionPreset, SessionEstimators, POLICY_PRIORS: P, resolvePreset, economics, bank, configure,
  registerOffload, observeHostModel, observeInvocation, observeRecall, observeArchiveMiss, observeFiles,
  MIN_INGRESS, mayOffload, worthOffloading, tokens, ceiling: DEFAULT_CEILING,
  resolvePriceRates, resolvePricingCliff, computeBashIngressThreshold, shouldOffloadMeasuredIngress }
