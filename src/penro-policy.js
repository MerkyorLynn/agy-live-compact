'use strict'
// Adapted from Penro Loop by Xiangjin Xie (Apache-2.0). See NOTICE.
const { createHash } = require('node:crypto')
const { isDeepStrictEqual } = require('node:util')
const { SessionEstimators, POLICY_PRIORS: P, resolvePreset } = require('./penro-estimators')
const { telemetry } = require('./telemetry')
const { modelIdentity, toolModelName, differentModelProviders, modelProvider, conflictingProviders,
  modelWindow, withoutModelWindow, normalizeModelId, resolveBillingRegime, resolvePriceRates,
  resolvePricingCliff, computeBashIngressThreshold, shouldOffloadMeasuredIngress } = require('./penro-rates')

const MIN_ENV_CEILING = 32000
const MIN_OBSERVED_CEILING = 100000
const POLICY_KEYS = ['AGY_LIVE_COMPACT_CEILING', 'AGY_CLI_AUTO_COMPACT_OVERRIDE',
  'AGY_LIVE_COMPACT_BILLING_MODE',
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
function occupancyValid(s, checkpoint = s.lastCheckpointStep) {
  return s.occupancyValid !== false && (!(checkpoint >= 0) || s.modelStep > checkpoint)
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

function clearCeilings(s) {
  clearObservation(s)
  delete s.ratchetedCeiling
}

// Both checkpoint observations and cold-start increases belong to the
// active usage sample, even if an override was lifted between scans.
function recordCeiling(s, ceiling, checkpointStep) {
  if (checkpointStep === undefined) s.ratchetedCeiling = ceiling
  else {
    s.observedCeiling = ceiling
    s.observedCeilingModel = s.latestModel
    s.observedCeilingStep = checkpointStep
  }
  const snapshot = s.transcriptSnapshot
  if (!snapshot) return
  snapshot.ceilingStep = s.modelStep
  // A cold-start increase can be learned between scans when both limits
  // are lifted. Replay must allow that same sample to calibrate again.
  if (checkpointStep === undefined && snapshot.overrideKey) {
    // Older snapshots can also carry this key on skipped duplicates.
    for (const mark of snapshot.rowMarks) {
      if (mark[2] === snapshot.overrideKey) mark[3] = mark[4] = null
    }
    delete snapshot.overrideKey
  }
}

// A bare hook name must not hide the window on the last verified usage row.
function activeWindow(s, model = s?.latestModel) {
  return s?.explicitModelWindow ?? s?.transcriptModelWindow ?? modelWindow(model)
}

// A bare alias carries no evidence against a verified checkpoint.
function conflictingWindows(previous, current) {
  return previous !== undefined && current !== undefined && previous !== current
}

function verifiedObservation(s, model, prompt, step = s.lastCheckpointStep) {
  if (s.observedCeiling === undefined) return
  if (s.observedCeilingStep <= s.windowSwitchStep) {
    if (s.modelStep > s.windowSwitchStep) clearObservation(s)
    return
  }
  const active = modelIdentity(model)
  const window = activeWindow(s, model)
  if (active && modelIdentity(s.observedCeilingModel) === active && s.observedCeilingStep === step &&
      Number.isSafeInteger(s.observedCeilingStep) && Number.isSafeInteger(s.observedCeiling) &&
      s.observedCeiling >= MIN_OBSERVED_CEILING && (!window || s.observedCeiling <= window) &&
      !(prompt > s.observedCeiling)) return s.observedCeiling
  clearObservation(s)
}

function clearBilling(s) {
  delete s.cost
  delete s.provider
  delete s.baseUrl
}

// Registrations and host selections share the session writer's clock.
// A completion uses its registration number, never its arrival order.
function nextBillingSeq(s) {
  return (s.mcpCallSeq = (s.mcpCallSeq || 0) + 1)
}

// Hooks and transcript rows may supply different parts of the same card.
// Only conflicting route evidence invalidates the other fields.
function conflictingRoute(s, { provider, baseUrl }, previousProvider = s.provider) {
  return conflictingProviders(previousProvider, provider) || (baseUrl && s.baseUrl && baseUrl !== s.baseUrl)
}

function mergeBilling(s, billing, previousProvider) {
  if (conflictingRoute(s, billing, previousProvider)) clearBilling(s)
  const { provider, baseUrl, cost } = billing
  if (provider) s.provider = provider
  if (baseUrl) s.baseUrl = baseUrl
  if (cost) s.cost = cost
  return s
}

// Keep the host's own fields separate from the effective card. A replacement
// can remove a transcript endpoint or price without retracting a hook choice.
function recordHostBilling(s, billing, step) {
  if (s.transcriptSnapshot) delete s.transcriptSnapshot.overriddenHost
  mergeBilling(s.hostBilling ??= {}, billing)
  s.hostBillingStep = Math.max(s.hostBillingStep ?? -1, step)
  if (conflictingRoute(s, s.hostBilling)) s.hostRouteStep = s.hostBillingStep
}

function observeBilling(s, billing, checkpoint) {
  if (!billing.provider && !billing.baseUrl && !billing.cost) return s
  clearToolRoutes(s)
  return mergeHostBilling(s, billing, checkpoint)
}

function mergeHostBilling(s, billing, checkpoint) {
  // A persisted session may predate retirement of its old card.
  retireSupersededBilling(s)
  const pinnedStep = Math.max(s.activeModelMaxStep ?? -1, s.hookModelName ? s.explicitModelSinceStep ?? 0 : -1)
  recordHostBilling(s, billing, Math.max(transcriptStep(s, checkpoint), pinnedStep))
  return mergeBilling(s, s.hostBilling)
}

function observeTranscriptBilling(s, { step, billing }, selected) {
  if (!billing || (!billing.provider && !billing.baseUrl && !billing.cost)) return
  if (conflictingProviders(selected, billing.provider)) {
    // The saved selector replays the veto. Only a live prefix supplying
    // the first provider establishes a host route that survives release.
    if (s.provider || s.hostBilling?.provider || selected !== s.hostExplicitProvider) return
    clearToolRoutes(s)
    recordHostBilling(s, { provider: selected }, step)
    return
  }
  // A route change retires even a price supplied on a separate, untagged
  // row. Otherwise a newer host card wins only for the fields it supplied.
  if (step <= (s.hostRouteStep ?? -1)) return
  if (step <= (s.hostBillingStep ?? -1)) {
    if (!s.hostBilling || conflictingRoute(s.hostBilling, billing)) return
    billing = { ...billing, ...s.hostBilling }
  }
  // The base and its ordered replies belong to one host card. Neither can
  // be folded into a newer transcript card, even on the same provider.
  clearToolRoutes(s)
  mergeBilling(s, billing, s.provider ?? modelProvider(s.latestModel))
  retireSupersededBilling(s)
}

// Keep only host fields that still describe the effective card. A separate
// route can be restored on retraction or reselection, never by a partial reply.
function retireSupersededBilling(s) {
  const host = s.hostBilling
  if (!host) return
  // A switch may drop one field entirely when the other came from the log.
  if ((host.provider && host.provider.toLowerCase() !== s.provider?.toLowerCase()) ||
      (host.baseUrl && host.baseUrl !== s.baseUrl)) {
    if (s.transcriptSnapshot) s.transcriptSnapshot.overriddenHost = host
    delete s.hostBilling
  } else if (host.cost && !isDeepStrictEqual(host.cost, s.cost)) {
    const { cost, ...route } = host
    if (route.provider || route.baseUrl) s.hostBilling = route
    else delete s.hostBilling
  }
}

function restoreHostBilling(s) {
  clearBilling(s)
  if (s.hostBilling) mergeBilling(s, s.hostBilling)
}

function clearToolRoutes(s) {
  if (s.toolRouteCalls) s.toolRouteCalls = []
  delete s.toolRouteBase
}

// Compare the whole batch, since valid partial replies can already have
// changed the effective card since registration. Older saved sessions may
// still contain a batch for a superseded price.
function currentToolRoutes(s) {
  if (!s.toolRouteCalls?.length) return true
  if (!s.toolRouteBase) return false
  const card = foldToolBilling({}, s.toolRouteBase, s.toolRouteCalls)
  return card.provider === s.provider && card.baseUrl === s.baseUrl && isDeepStrictEqual(card.cost, s.cost)
}

function registerToolRoute(s, key, authoritative) {
  const seq = nextBillingSeq(s)
  // A repeated explicit card also supersedes pending replies. A bare
  // registration leaves the other parallel calls on the same route.
  if (authoritative || !currentToolRoutes(s)) {
    clearToolRoutes(s)
    s.billingSeq = seq
  }
  if (!key) return
  const calls = s.toolRouteCalls ??= []
  if (!calls.length) s.toolRouteBase = { provider: s.provider, baseUrl: s.baseUrl, cost: s.cost,
    hostBilling: { ...s.hostBilling } }
  if (calls.length >= 64) {
    // Retire the oldest registration without losing its compatible fields.
    const oldest = calls.shift()
    if (oldest.billing) {
      mergeBilling(s.toolRouteBase, oldest.billing)
      mergeBilling(s.toolRouteBase.hostBilling ??= {}, oldest.billing)
    }
  }
  calls.push({ key, seq, selected: authoritative ? s.provider : undefined })
}

function completeToolBilling(s, call, billing) {
  if (!currentToolRoutes(s)) {
    clearToolRoutes(s)
    return s
  }
  mergeBilling(call.billing ??= {}, billing)
  return foldToolBilling(s, s.toolRouteBase, s.toolRouteCalls)
}

function foldToolBilling(s, base, calls) {
  // The writer appends registrations in ascending seq order. Always fold
  // from the original card, never from an arrival-order intermediate result.
  clearBilling(s)
  mergeBilling(s, base)
  retireSupersededBilling(base) // A registration may predate the retirement fix.
  s.hostBilling = { ...base.hostBilling }
  for (const entry of calls) {
    if (!entry.billing) continue
    mergeHostBilling(s, entry.billing)
    s.billingSeq = entry.seq
  }
  return s
}

function resetModel(s, step = transcriptStep(s)) {
  s.activeModelMaxStep = s.modelSwitchStep = step
  clearCeilings(s)
  delete s.transcriptModelWindow
  delete s.lastUsageTagged
  delete s.hookModelName
  clearToolRoutes(s)
  clearBilling(s)
  delete s.hostBilling
  if (s.transcriptSnapshot) delete s.transcriptSnapshot.overriddenHost
  delete s.hostBillingStep
  delete s.hostRouteStep
  s.occupancyValid = false
  if (s.estimators) delete s.estimators.prevLatest
  if (s.pendingDelivery?.kind === 'warning') delete s.pendingDelivery
  if (s.retryNotice?.kind === 'warning') delete s.retryNotice
}

function observeModel(s, identity, step) {
  // Auto-selected sessions can lack a host ID. Older snapshots can also
  // disagree with their own host after accepting a trailing usage row.
  const previous = modelIdentity(s.hookModelName)
  const latest = modelIdentity(s.latestModel)
  if ((previous && previous !== identity) || ((latest || s.modelStep != null) && latest !== identity)) {
    resetModel(s, step)
    return true
  }
  return false
}

function pendingRows(sample) {
  return sample?.newRows ?? sample?.rows ?? []
}

// An unread row for the incoming selection must not advance the old host's
// rejection cursor. Bare same-model rows still belong to the old window.
function drainPreviousWindow(s, sample, host, window) {
  const seen = transcriptStep(s)
  const previous = modelIdentity(s.hookModelName) ?? modelIdentity(s.latestModel)
  const rows = pendingRows(sample)
  const first = rows.findIndex(row => {
    if (row.step <= seen || row.promptTokens === undefined) return false
    const model = modelIdentity(row.model)
    if (!model || (host && model !== host)) return false
    const tag = modelWindow(row.model)
    return tag ? tag === window : !!(host || previous) && model !== previous
  })
  if (first < 0) {
    applyTranscript(s, sample, bank(s))
    return { rows: [] }
  }
  if (first === 0) return sample
  // Consume the snapshot metadata once, including any replay of old rows.
  applyTranscript(s, sample, bank(s), {}, rows.slice(0, first))
  return { rows: rows.slice(first) }
}

function observeHostModel(s, name, { tool = false, provider, transcriptPath } = {}, sample) {
  const window = modelWindow(name)
  const host = modelIdentity(name)
  const selected = modelProvider(name, provider)
  const switching = conflictingWindows(activeWindow(s), window)
  const remaining = switching
    ? drainPreviousWindow(s, sample ?? scanTranscript(s, transcriptPath), host, window) : sample
  if (!tool || switching) clearToolRoutes(s)
  if (!tool) {
    // The first host selection precedes registration 1.
    s.billingSeq = s.mcpCallSeq === undefined ? 0 : nextBillingSeq(s)
  }
  // Tools can report the current route, but only the host selects which
  // model's transcript rows the next invocation may accept.
  if (host) {
    // Only a new host/tool selection retires the old selector. A transcript
    // switch happens after this invocation has already declared its window.
    if (observeModel(s, host)) {
      // Only the host can impose a boundary that survives replacing the log.
      s.explicitModelSwitchStep = s.modelSwitchStep
      if (s.transcriptSnapshot) s.transcriptSnapshot.growthBreakSteps = [...growthBreakSteps(s)]
      if (s.explicitModelWindow && !window) s.windowSwitchStep = transcriptStep(s)
      delete s.explicitModelWindow
      delete s.hostWindowSinceStep
      delete s.hostExplicitProvider
    } else if (differentModelProviders(s.latestModel, name, s.provider, provider)) {
      // Only the host can reselect a route that the transcript displaced.
      // An MCP namespace alone is not a new price for that route.
      if (!tool) s.hostBilling ??= s.transcriptSnapshot?.overriddenHost
      const transcriptProvider = s.hostBilling?.provider ? undefined : s.provider
      if (s.hostBilling?.provider?.toLowerCase() !== selected) delete s.hostBilling
      restoreHostBilling(s)
      if (!provider && conflictingProviders(transcriptProvider, selected)) s.hostBilling = { provider: selected }
      s.hostBillingStep = Math.max(s.hostBillingStep ?? -1, transcriptStep(s))
      s.hostRouteStep = s.hostBillingStep
    }
    if (!tool && !s.hookModelName) s.explicitModelSinceStep = transcriptStep(s)
    if (!tool) s.hookModelName = name.trim()
  } else if (!tool) {
    delete s.hookModelName
  }
  // Only a selection can pin a route. Bare tools leave the host's choice
  // intact, and a new bare invocation releases it without losing the card.
  if (selected) s.hostExplicitProvider = selected
  else if (!tool) {
    if (s.hostExplicitProvider && !s.provider) s.provider = s.hostBilling?.provider
    delete s.hostExplicitProvider
  }
  if (window) {
    // A host can adopt a transcript window without invalidating its calibration.
    if (window !== s.explicitModelWindow) s.hostWindowSinceStep = transcriptStep(s)
    if (switching || (activeWindow(s) === undefined && transcriptStep(s) >= 0)) {
      clearCeilings(s)
      // Only usage belonging to the new selector can calibrate its window.
      s.windowSwitchStep = transcriptStep(s)
    }
    s.explicitModelWindow = window
  } else if (!tool && s.explicitModelWindow) {
    s.windowSwitchStep = transcriptStep(s)
    delete s.ratchetedCeiling
    // A bare echo of a qualified snapshot can still expose its raw count
    // for diagnostics. The switch boundary excludes it from calibration.
    const snapshot = host && !selected && modelProvider(s.latestModel) &&
      sample?.verifiedRows && !pendingRows(sample).length &&
      sample.rows.findLast(row => row.step < s.observedCeilingStep)
    if (!snapshot || withoutModelWindow(snapshot.model).split('/').at(-1).toLowerCase() === host) clearObservation(s)
    // Don't recover a retired selector tag from the raw model name.
    if (!host && modelWindow(s.latestModel)) s.latestModel = withoutModelWindow(s.latestModel)
    delete s.explicitModelWindow
    delete s.hostWindowSinceStep
  }
  if (host) s.latestModel = tool ? toolModelName(s.latestModel, name, provider) : name.trim()
  // Only PreInvocation supplies a sample and consumes the remaining rows
  // itself. Other hooks must finish the same scan under the session lock.
  if (!sample && pendingRows(remaining).length) applyTranscript(s, remaining, bank(s))
  return remaining
}

function resolveModelColdStartCeiling(model, currentOccupancy = 0, session) {
  const window = activeWindow(session, model)
  const key = normalizeModelId(model)
  const matches = pattern => pattern.test(key) || (typeof model === 'string' && pattern.test(model.trim()))
  let base = 170000
  if (Number.isSafeInteger(window) && window > 0) base = Math.max(MIN_ENV_CEILING, Math.floor(0.8 * window))
  else if (matches(/^gemini(?:$|[-_./\s])/i)) base = 450000
  else if (matches(/^deepseek(?:$|[-_./\s])/i) || /^gpt-4o/.test(key)) base = 108000
  else if (/^(?:gpt-(?:5|6|4\.1)|o[34])/.test(key)) base = 240000

  // Bound saved estimates as well as new ones, even after a smaller prompt.
  const cap = Math.min(window ?? Infinity, base === 450000 || base >= 800000 ? 800000 : 450000)
  if (session?.ratchetedCeiling > cap) recordCeiling(session, cap)
  const prior = Math.max(base, session?.ratchetedCeiling ?? 0)
  if (currentOccupancy <= 0.9 * base) return prior
  const raised = Math.max(prior, Math.min(cap, Math.ceil(currentOccupancy / 0.75)))
  if (session && raised > prior) recordCeiling(session, raised)
  return raised
}

function ceilingOverrides(env) {
  return {
    cliOverride: parseCeiling(env.AGY_CLI_AUTO_COMPACT_OVERRIDE) ?? null,
    pluginCeiling: parseCeiling(env.AGY_LIVE_COMPACT_CEILING) ?? null
  }
}

function effectiveCeiling(s, env = sessionEnv(s), model = s.latestModel, current = occupancy(s), step = s.lastCheckpointStep,
  { cliOverride, pluginCeiling } = ceilingOverrides(env)) {
  // Keep pre-switch occupancy for pressure and growth, but never use it to
  // calibrate the new window, including when economics runs after replay.
  if (s.modelStep <= s.windowSwitchStep) current = 0
  const observed = verifiedObservation(s, model, current, step)
  const verifiedHostCeiling = cliOverride ?? observed
  if (verifiedHostCeiling) return pluginCeiling ? Math.min(pluginCeiling, verifiedHostCeiling) : verifiedHostCeiling
  return pluginCeiling ?? resolveModelColdStartCeiling(model, current, s)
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
    if (!s.estimators.deltaSteps) {
      // Untagged observations have only one known upper bound. Preserve
      // them as a block on continuation and rebuild them on overlap.
      const priors = P.INIT_STEP_DELTAS
      const seeded = priors.every((delta, i) => est.deltas[i] === delta)
      const last = s.modelStep ?? -1
      est.deltaSteps = est.deltas.map((_, i) => seeded && i < priors.length ? -1 : last)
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
  // priceRates on a saved session is a previous result, never an explicit override.
  const billingRegime = resolveBillingRegime({ model: s.latestModel, provider: s.provider ?? s.hostExplicitProvider,
    baseUrl: s.baseUrl, cost: s.cost, explicitRates: s.explicitRates, billingMode: env.AGY_LIVE_COMPACT_BILLING_MODE })
  const priceRates = resolvePriceRates(s.latestModel, s.explicitRates, s.cost, { billingRegime })
  const pricingCliffTokens = billingRegime === 'local' || billingRegime === 'flat'
    ? undefined : resolvePricingCliff(s.latestModel)
  const q = est.getOffloadPrior()
  const carrySteps = est.getCarrySteps()
  const brakingMargin = est.getBrakingMargin(ceiling, P.DEFAULT_READ_HARD_CAP)
  const threshold = computeBashIngressThreshold(priceRates, 1, occupancy(s), carrySteps,
    P.DEFAULT_PREVIEW_TOKENS, q, P.DEFAULT_READ_HARD_CAP, s.preset)
  const earliest = Math.ceil(0.72 * ceiling)
  const latest = Math.max(earliest, ceiling - brakingMargin)
  // With ample room, aim to save at least one standard slice after the
  // preview and the expected appended recall (q * one slice).
  const floor = !est.paper && hasHeadroom(s, ceiling)
    ? P.DEFAULT_PREVIEW_TOKENS + P.DEFAULT_RELOAD_SLICE_TOKENS +
      Math.round(q * P.DEFAULT_RELOAD_SLICE_TOKENS) : MIN_INGRESS
  return { preset: s.preset, frozen: s.frozen, disabled: !!s.disabled, tau: est.getTau(), q, offload_q: q,
    offloadAlpha: est.offloadAlpha, offloadBeta: est.offloadBeta, carrySteps,
    occupancyValid: occupancyValid(s), p90: est.getStepStats().gP90, brakingMargin, billingRegime, priceRates, pricingCliffTokens,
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

// The cursor includes rejected MODEL rows. A later change of host cannot
// admit them, and a checkpoint cannot look past one to borrow older usage.
function transcriptStep(s, checkpoint = s.lastCheckpointStep) {
  return Math.max(s.transcriptModelStep ?? -1, s.modelStep ?? -1, checkpoint ?? -1, s.modelSwitchStep ?? -1)
}

// A host round trip between two matching usage rows leaves no trace in the log.
// v0.2.5 had only the host cursor. New automatic switches are replayable.
function growthBreakSteps(s) {
  const prior = s.transcriptSnapshot
  const steps = new Set(prior?.growthBreakSteps)
  s.explicitModelSwitchStep ??= (prior ? prior.growthBreakSteps?.at(-1) : s.modelSwitchStep) ?? -1
  if (s.explicitModelSwitchStep >= 0) steps.add(s.explicitModelSwitchStep)
  return steps
}

// Calibration belongs to a specific occupancy. The selector belongs to the
// step, even if the occupancy is corrected. A null provider means no pin.
function markCalibration(s, sample) {
  if (!sample.newRows.length) return
  const previous = new Map()
  const selectors = new Map()
  if (sample.replay) {
    for (const [, , key, cliOverride, pluginCeiling = null, selector] of s.transcriptSnapshot?.rowMarks ?? []) {
      // Older snapshots may repeat the accepted key with a stale override.
      if (key && !previous.has(key)) previous.set(key, { cliOverride, pluginCeiling })
      if (selector?.provider !== undefined) selectors.set(selector.step, selector)
    }
  }
  const current = ceilingOverrides(sessionEnv(s))
  for (const [i, row] of sample.newRows.entries()) {
    if (row.promptTokens === undefined) continue
    const key = createHash('sha256').update(JSON.stringify([row.step, row.model, row.promptTokens]))
      .digest('hex').slice(0, 32)
    row.overrides = previous.get(key) ?? current
    row.selector = selectors.get(row.step) ?? { step: row.step }
    row.calibrationKey = key
    row.mark = sample.snapshot.rowMarks[sample.verifiedRows + i]
  }
}

function updateCacheStats(s, row) {
  s.cacheReadTokens = row.cacheReadTokens
  s.cacheHitRate = row.promptTokens ? row.cacheReadTokens / row.promptTokens : 0
}

function scanTranscript(s, path) {
  const sample = telemetry(path, s)
  if (sample.transcriptOffset === undefined) return sample
  const { dev, ino, tailStart, transcriptOffset } = sample
  const prior = s.transcriptSnapshot
  const file = createHash('sha256').update(JSON.stringify([path, dev, ino])).digest('hex')
  sample.snapshot.file = file
  sample.snapshot.ceilingStep = prior?.ceilingStep
  sample.snapshot.overrideKey = prior?.overrideKey
  const sliding = tailStart > 0 && transcriptOffset > s.transcriptOffset
  const prevStep = transcriptStep(s)
  // A late step is an insertion in the sorted history, even if its bytes
  // were appended. This also covers a restored checkpoint after truncation.
  if (sample.prefixUnchanged && (!sample.newRows.length || sample.newRows[0].step > prevStep)) return sample
  // An unrelated tool status edit can change the bytes and shift offsets.
  // Compare the entire visible history in step order, including duplicates,
  // before deciding to recalibrate old usage under today's settings.
  if (!sample.prefixUnchanged && prior?.rowMarks && tailStart <= s.transcriptOffset) {
    const visible = prior.rowMarks.filter(([pos]) => pos >= tailStart)
    const seen = sample.rows.findLastIndex(row => row.step <= prevStep) + 1
    if (seen === visible.length && visible.every(([, hash], i) => hash === sample.rowMarks[i][1])) {
      // Keep the original decisions at the new byte positions. A legacy
      // CLI-only calibration mark has no plugin ceiling.
      for (const [i, mark] of visible.entries()) {
        const next = sample.snapshot.rowMarks[i]
        next.push(...mark.slice(2))
        if (next.length === 4) next.push(null)
      }
      sample.cacheUpdate = sample.rows.find(row => row.step === s.modelStep && row.promptTokens === s.promptTokens)
      sample.verifiedRows = seen
      sample.newRows = sample.rows.slice(seen)
      return sample
    }
  }
  // v0.2.5 saved only the offset. Keep pressure on the first overlapping
  // slide with no visible usage or checkpoint. Never skip a visible correction.
  if (!prior && tailStart > 0 && tailStart <= s.transcriptOffset &&
      transcriptOffset >= s.transcriptOffset && !sample.rows.length) return sample
  // A host may have provided a card before the first transcript scan.
  if (s.transcriptOffset === undefined && transcriptStep(s) < 0 && s.observedCeiling === undefined &&
      s.ratchetedCeiling === undefined) return sample
  // A short continuation can omit the peak even when the whole file fits.
  // Replay a visible source, including a same-inode correction.
  sample.newRows = sample.rows
  sample.snapshot.rowMarks = sample.rowMarks
  sample.verifiedRows = 0
  const first = sample.rows[0]?.step ?? (sliding && prior?.file === file ? Infinity : -1)
  sample.ceilingSlidOut = (s.observedCeilingStep ?? prior?.ceilingStep) < first
  sample.replay = true
  return sample
}

function resetTranscript(s, est, keepCeiling, minVisibleStep) {
  // Only transcript evidence expires. The selector boundary, checkpoint
  // delivery state, anchors and learned reuse feedback belong to the session.
  if (s.explicitModelSwitchStep >= 0) s.modelSwitchStep = s.explicitModelSwitchStep
  else delete s.modelSwitchStep
  if (!keepCeiling) {
    clearCeilings(s)
    delete s.transcriptModelWindow
    // Keep the identity of an auto-selected card so the first replacement
    // row can retire it on a model change.
    s.latestModel = s.hookModelName ?? (s.hostBilling && modelIdentity(s.latestModel)) ?? 'unknown'
  }
  clearToolRoutes(s)
  restoreHostBilling(s)
  for (const key of ['transcriptStep', 'transcriptModelStep', 'modelStep', 'lastUsageTagged']) delete s[key]
  // Retain the last raw counters for diagnostics only, as for an unseen gap.
  s.occupancyValid = false
  const growth = new SessionEstimators(s.preset)
  for (const key of ['prevLatest', 'stageCalls', 'intervalSteps', 'carrySteps']) est[key] = growth[key]
  // Both the estimator window and telemetry are in step order. Retain only
  // the prefix before the first visible row, even for a short continuation.
  // If the whole window is superseded, start with the cold-start priors.
  const count = est.deltaSteps.findLastIndex(step => step < minVisibleStep) + 1
  if (count) {
    growth.deltas = est.deltas.slice(0, count)
    growth.deltaSteps = est.deltaSteps.slice(0, count)
  }
  return growth
}

function applyRow(s, row, est, env, cursor) {
  if (row.checkpoint) {
    // Compaction is session-wide. A model switch can retire earlier usage,
    // but cannot retire its checkpoint or change a pending delivery's owner.
    if (row.step <= cursor.checkpoint) return
    const verified = cursor.usageVisible && Number.isSafeInteger(s.modelStep) && s.modelStep === s.transcriptModelStep &&
      occupancyValid(s, cursor.checkpoint)
    const before = verified ? s.promptTokens : undefined
    clearCeilings(s)
    cursor.checkpoint = row.step
    s.occupancyValid = false
    if (s.modelStep > (s.windowSwitchStep ?? -1) && Number.isSafeInteger(before) &&
        before >= MIN_OBSERVED_CEILING && modelIdentity(s.latestModel)) {
      recordCeiling(s, before, row.step)
    }
    if (row.step > cursor.previousCheckpoint) {
      s.compactions = (s.compactions ?? 0) + 1
      est.observeCompaction({ kind: 'delete', pool: 'done', removedTokens: before ?? 0, summaryTokens: 0 })
    } else est.endCompactionInterval()
    est.prevLatest = undefined
    return
  }

  const step = transcriptStep(s, cursor.checkpoint)
  if (row.step <= step) return
  const identity = modelIdentity(row.model)
  const host = modelIdentity(s.hookModelName)
  // Releasing a pin cannot admit the vetoed model, but a correction at
  // the same step may belong to a different model.
  const key = row.step + ':' + identity
  if (host && identity && identity !== host) cursor.rejected.add(key)
  if (!identity || row.promptTokens === undefined || cursor.rejected.has(key)) {
    s.transcriptModelStep = row.step
    return
  }
  // Switch against the previous cursor, before advancing it to this row.
  // Rejected billing must not invalidate a compatible same-model card.
  if (!host) observeModel(s, identity, step)
  // A historical switch can clear a later host card. Restore it before merging newer prices.
  if (!s.hostBilling && identity === cursor.billingModel && step < cursor.card.hostBillingStep) {
    Object.assign(s, cursor.card)
    restoreHostBilling(s)
  }
  // A scan can straddle a window switch. Capture the provider at the point
  // of acceptance, before a future qualified selector can veto this row.
  const selector = row.selector ?? {}
  if (selector.provider === undefined) selector.provider = s.hostExplicitProvider ?? null
  observeTranscriptBilling(s, row, selector.provider)
  if (!host) s.latestModel = row.model
  const window = modelWindow(row.model)
  const conflict = conflictingWindows(s.transcriptModelWindow, window)
  if (conflict) clearCeilings(s)
  // Keep the last explicit window through bare aliases. Growth estimates
  // still compare only adjacent samples with the same window annotation.
  const tagged = window !== undefined
  const previouslyTagged = s.lastUsageTagged ?? (s.transcriptModelWindow !== undefined)
  if (conflict || tagged !== previouslyTagged) est.prevLatest = undefined
  s.lastUsageTagged = tagged
  if (tagged) s.transcriptModelWindow = window
  s.transcriptModelStep = s.modelStep = row.step
  s.promptTokens = row.promptTokens
  updateCacheStats(s, row)
  // Only accepted usage can supply calibration for a future replay.
  if (row.mark) {
    const { cliOverride, pluginCeiling } = row.overrides
    row.mark.push(row.calibrationKey, cliOverride, pluginCeiling, selector)
    s.transcriptSnapshot.overrideKey = cliOverride || pluginCeiling ? row.calibrationKey : undefined
  }
  s.occupancyValid = true
  cursor.usageVisible = true
  // The saved host name can itself carry a window declared after this row.
  effectiveCeiling(s, env, row.model, row.promptTokens, cursor.checkpoint, row.overrides)
  est.observeStep(row.promptTokens, P.DEFAULT_READ_HARD_CAP, row.step)
}

// Growth belongs to the whole session, including models retired for occupancy
// and billing. Only compare adjacent accepted samples within the same regime.
function replayDeltas(est, growth, rows, { rejected, breaks }) {
  const boundaries = [...breaks].sort((a, b) => b - a)
  let model, window, step = -1
  for (const row of rows) {
    if (row.checkpoint) {
      growth.prevLatest = undefined
      step = row.step
      continue
    }
    if (row.step <= step) continue
    step = row.step
    const identity = modelIdentity(row.model)
    if (!identity || row.promptTokens === undefined) continue
    if (rejected.has(step + ':' + identity)) continue
    // A boundary can fall on a rejected or subsequently removed row.
    while (boundaries.length && boundaries.at(-1) < step) {
      growth.prevLatest = undefined
      boundaries.pop()
    }
    const tag = modelWindow(row.model)
    if (identity !== model || tag !== window) growth.prevLatest = undefined
    growth.observeStep(row.promptTokens, P.DEFAULT_READ_HARD_CAP, step)
    model = identity
    window = tag
  }
  est.deltas = growth.deltas
  est.deltaSteps = growth.deltaSteps
}

function applyTranscript(s, sample, est, billing = {}, rows = pendingRows(sample)) {
  const env = sessionEnv(s)
  // Seed delivery history from the old session before any replay, including
  // when a tool hook reads a checkpoint ahead of PreInvocation.
  s.lastCheckpointNotifiedStep ??= s.pendingRecovery ? -1 : (s.lastCheckpointStep ?? -1)
  const keepCeiling = sample.ceilingSlidOut && (s.observedCeiling || s.ratchetedCeiling)
  const overridden = s.transcriptSnapshot?.overriddenHost
  if (overridden && sample.replay) s.hostBilling ??= overridden
  else if (overridden && sample.snapshot) sample.snapshot.overriddenHost = overridden
  // Replay needs its own checkpoint cursor to rebuild calibration in order.
  const { hookModelName, explicitModelWindow, hostBilling, hostBillingStep, hostRouteStep } = s
  const cursor = {
    billingModel: sample.replay && hostBilling && modelIdentity(s.latestModel),
    card: hostBilling && { hostBilling, hostBillingStep, hostRouteStep },
    rejected: new Set(s.transcriptSnapshot?.rejectedSteps),
    breaks: growthBreakSteps(s),
    // Continuous slides retain pressure, but a checkpoint needs a visible
    // pre-compaction sample or fresh usage from this batch.
    usageVisible: sample.verifiedRows !== 0,
    checkpoint: sample.replay && !keepCeiling ? -1 : (s.lastCheckpointStep ?? -1),
    previousCheckpoint: Math.max(s.lastCheckpointStep ?? -1, s.lastCheckpointNotifiedStep)
  }
  const pending = sample.replay && s.pendingDelivery?.expiresAt > Date.now() && s.pendingDelivery
  const activeModelMaxStep = s.activeModelMaxStep ??= transcriptStep(s)
  const growth = sample.replay && resetTranscript(s, est, keepCeiling, rows[0]?.step ?? Infinity)
  if (s.modelStep <= s.explicitModelSwitchStep) est.prevLatest = undefined
  if (sample.tailStart > (s.transcriptOffset ?? 0) ||
      (sample.transcriptOffset < s.transcriptOffset && !sample.verifiedRows)) {
    s.occupancyValid = false
    est.prevLatest = undefined
  }
  if (sample.transcriptOffset !== undefined) s.transcriptOffset = sample.transcriptOffset
  if (sample.cacheUpdate) updateCacheStats(s, sample.cacheUpdate)
  if (sample.snapshot) {
    markCalibration(s, sample)
    sample.snapshot.growthBreakSteps = [...cursor.breaks]
    s.transcriptSnapshot = sample.snapshot
  }
  function restoreActiveSelector() {
    if (!hookModelName || s.hookModelName) return
    const active = modelIdentity(hookModelName)
    if (observeModel(s, active, transcriptStep(s, cursor.checkpoint)) && active === cursor.billingModel) {
      Object.assign(s, cursor.card)
      restoreHostBilling(s)
    }
    Object.assign(s, { latestModel: hookModelName, hookModelName, activeModelMaxStep })
  }
  // Host fields win on each step, including when they retire an endpoint.
  // Applying them only at the end would also discard later compatible cards.
  if (!rows.length) observeBilling(s, billing, cursor.checkpoint)
  for (const row of rows) {
    // Replay automatic switches before the pin, including the ones that retired a checkpoint.
    if (hookModelName && row.step < s.explicitModelSinceStep) delete s.hookModelName
    else restoreActiveSelector()
    if (explicitModelWindow && row.step <= s.hostWindowSinceStep) delete s.explicitModelWindow
    applyRow(s, row, est, env, cursor)
    if (explicitModelWindow) s.explicitModelWindow = explicitModelWindow
    if (row === rows.at(-1)) restoreActiveSelector()
    if (!hookModelName || s.hookModelName) observeBilling(s, billing, cursor.checkpoint)
  }
  if (s.transcriptSnapshot && cursor.rejected.size) s.transcriptSnapshot.rejectedSteps = [...cursor.rejected]
  if (growth) replayDeltas(est, growth, rows, cursor)
  // A continuation can omit a checkpoint even when the whole file fits.
  s.lastCheckpointStep = Math.max(cursor.previousCheckpoint, cursor.checkpoint)
  s.activeModelMaxStep = Math.max(s.activeModelMaxStep, transcriptStep(s))
  // Replaying an automatic model switch cannot revoke an outstanding claim.
  if (pending && pending.generation === s.lastCheckpointStep) s.pendingDelivery = pending
}

function observeInvocation(s, sample, first, billing = {}) {
  const est = bank(s)
  if (first) {
    s.fileReads = []
    s.recentReads = []
    est.onUserTurn()
  }
  applyTranscript(s, sample, est, billing)
  // Standalone estimator callers can supply model-free deltas, never occupancy.
  if (s.latestModel == null && sample.promptTokens !== undefined &&
      (sample.modelStep === undefined || sample.modelStep > transcriptStep(s))) {
    est.observeStep(sample.promptTokens, P.DEFAULT_READ_HARD_CAP, sample.modelStep)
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
  registerOffload, observeHostModel, nextBillingSeq, registerToolRoute, completeToolBilling, observeBilling, transcriptStep,
  scanTranscript, observeInvocation, observeRecall, observeArchiveMiss, observeFiles,
  MIN_INGRESS, mayOffload, worthOffloading, tokens, effectiveCeiling, resolveModelColdStartCeiling,
  resolvePriceRates, resolvePricingCliff, computeBashIngressThreshold, shouldOffloadMeasuredIngress }
