'use strict'
// Adapted from Penro Loop v1.2.0 by Xiangjin Xie (Apache-2.0). See NOTICE.
const { POLICY_PRIORS } = require('./penro-estimators')
const MODEL_CATALOG = {
  'gpt-5.4': { rates: [2.5, 0.25, 15], pricingCliffTokens: 272000 },
  'claude-opus-4-6': { rates: [5, 0.5, 25] },
  'claude-opus-4-7': { rates: [5, 0.5, 25] },
  'gpt-5.4-mini': { rates: [0.75, 0.075, 4.5] },
  'gpt-4.1-mini': { rates: [0.4, 0.1, 1.6] },
  'gpt-4o': { rates: [2.5, 1.25, 10] },
  'claude-sonnet-4-5': { rates: [3, 0.3, 15] },
  'claude-sonnet-4-6': { rates: [3, 0.3, 15] },
  'gemini-2.5-flash-lite': { rates: [0.1, 0.01, 0.4] },
  'gemini-2.5-flash': { rates: [0.3, 0.03, 2.5] },
  'gemini-2.5-pro': { rates: [1.25, 0.125, 10], pricingCliffTokens: 200000 },
  'deepseek-flash': { rates: [0.15, 0.003, 0.6], defaultLambda: 2 },
  'deepseek-v4-flash': { rates: [0.15, 0.003, 0.6], defaultLambda: 2 },
  'deepseek-v4.1-flash': { rates: [0.15, 0.003, 0.6], defaultLambda: 2 },
  'deepseek-v4-pro': { rates: [0.66, 0.022, 1.98] },
};

// Strict calendar/preview snapshot suffixes: YYYY-MM-DD, YYYYMMDD, preview/exp-MM-DD, or MMDD.
const SNAPSHOT_SUFFIX =
  /-(?:20\d{2}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])|20\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])|(?:preview|exp)-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])|(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01]))$/;

function normalizeModelId(model) {
  const bare = (model?.toLowerCase().split('/').at(-1) ?? '').replace(/\[[0-9]+[km]\]$/, '');
  if (!bare || Object.hasOwn(MODEL_CATALOG, bare)) return bare;
  return bare.replace(SNAPSHOT_SUFFIX, '');
}
function modelIdentity(name) {
  const id = typeof name === 'string' && normalizeModelId(name.trim())
  if (id && id !== 'auto' && id !== 'unknown') return id
}
function resolveDefaultLambda(model) {
  const key = normalizeModelId(model);
  if (Object.hasOwn(MODEL_CATALOG, key) && MODEL_CATALOG[key].defaultLambda !== undefined) {
    return MODEL_CATALOG[key].defaultLambda;
  }
  return key.includes('deepseek') && key.includes('flash') ? 2 : 1;
}
function resolvePricingCliff(model) {
  const key = normalizeModelId(model);
  return Object.hasOwn(MODEL_CATALOG, key) ? MODEL_CATALOG[key].pricingCliffTokens : undefined;
}
function resolvePriceRates(model, explicit, cost) {
  const valid = (p) =>
    p.length === 3 && p.every((n) => Number.isFinite(n) && n >= 0) && p[1] > 0 && p[0] >= p[1];
  if (explicit) {
    if (!valid(explicit)) throw Error('Invalid priceRates');
    return [...explicit];
  }
  if (cost) {
    const host = [cost.input, cost.cacheRead, cost.output];
    if (valid(host)) return host;
  }
  const key = normalizeModelId(model);
  if (Object.hasOwn(MODEL_CATALOG, key)) return [...MODEL_CATALOG[key].rates];
  // Relative routing priors for aliases without published reference cards.
  if (key.startsWith('deepseek-v4') && key.includes('flash')) return [...MODEL_CATALOG['deepseek-v4-flash'].rates];
  for (const [prefix, rates] of families) if (key.startsWith(prefix)) return [...rates];
  return [10, 1, 50];
}

const families = [
  ['gemini-4-neon', [10, 1, 40]],
  ['gemini-pro-orchestrator-neon', [10, 1, 40]],
  ['gemini-4-carbon', [10, 1, 80]],
  ['gemini-4-hydrogen', [10, 1, 60]],
  ['gemini-helium', [10, 1, 60]],
  ['gemini-4-', [10, 1, 60]],
  ['claude-', [10, 1, 50]],
  ['gpt-6', [10, 1, 60]],
  ['gpt-', [10, 2, 60]],
  ['deepseek-v4', MODEL_CATALOG['deepseek-v4-pro'].rates],
  ['deepseek-', [0.66, 0.022, 1.98]],
  ['glm-5', [10, 1, 40]],
];

/** [Exact Price Accounting] Cache-equivalent cost of 1 compaction turn + suffix KV cache rewrite. */
function computeFixedCompactionCost(
  rates,
  cacheWriteMultiplier,
  inputAfter,
  compactOutputTokens,
  suffixRewriteTokens,
) {
  const [rIn, rCached, rOut] = rates;
  const rC = Math.max(1e-9, rCached);
  const kOut = rOut / rC;
  const kRewrite = Math.max(0, (rIn * cacheWriteMultiplier - rCached) / rC);
  return Math.max(
    1,
    Math.round(Math.max(0, inputAfter) + kOut * compactOutputTokens + kRewrite * suffixRewriteTokens),
  );
}

/** [Exact Price Accounting] Cache-equivalent cost of 1 re-read round trip (plus reloading itemTokens). */
function computeReworkCost(
  rates,
  cacheWriteMultiplier,
  latestTokens,
  itemTokens = 0,
) {
  const [rIn, rCached, rOut] = rates;
  const rC = Math.max(1e-9, rCached);
  const kOut = rOut / rC;
  const kIn = (rIn * cacheWriteMultiplier) / rC;
  const kRewrite = Math.max(0, kIn - 1);
  return Math.max(
    1,
    Math.round(
      Math.max(0, latestTokens) +
        kOut * POLICY_PRIORS.ROUNDTRIP_OUT_TOKENS +
        kRewrite * POLICY_PRIORS.ROUNDTRIP_IN_TOKENS +
        kIn * Math.max(0, itemTokens),
    ),
  );
}

function measuredPreviewFloorBase(actualPreviewTokens, contentPreviewTokens) {
  return contentPreviewTokens !== undefined
    ? Math.max(actualPreviewTokens, contentPreviewTokens + POLICY_PRIORS.PREVIEW_METADATA_FLOOR_TOKENS)
    : actualPreviewTokens;
}

// The host appends a recall alongside the card. Rework already charges
// its first input. Subsequent calls still carry the recalled slice in KV.
function recallCost(rates, cacheWriteMultiplier, latestTokens, carryCalls, sliceTokens, preset) {
  return computeReworkCost(rates, cacheWriteMultiplier, latestTokens, sliceTokens) +
    (preset === 'paper-v1' ? 0 : Math.max(0, carryCalls) * sliceTokens);
}

function shouldOffloadMeasuredIngress(
  rates,
  cacheWriteMultiplier,
  latestTokens,
  carryCalls,
  totalTokens,
  actualPreviewTokens,
  qOffload,
  readHardCap,
  contentPreviewTokens,
  preset = 'latest',
) {
  const D = totalTokens - actualPreviewTokens;
  if (D <= 0) return false;
  const floorBase = measuredPreviewFloorBase(actualPreviewTokens, contentPreviewTokens);
  if (totalTokens < 2 * floorBase) return false;
  const kRt = recallCost(
    rates,
    cacheWriteMultiplier,
    latestTokens,
    carryCalls,
    Math.min(totalTokens, readHardCap),
    preset,
  );
  const rC = Math.max(1e-9, rates[1]);
  const carryFactor = (rates[0] * cacheWriteMultiplier) / rC + Math.max(0, carryCalls);
  return D * carryFactor > Math.max(0, Math.min(1, qOffload)) * kRt;
}

function computeBashIngressThreshold(
  rates,
  cacheWriteMultiplier,
  latestTokens,
  carryCalls,
  previewTokens,
  qOffload = POLICY_PRIORS.INIT_OFFLOAD_ALPHA /
    (POLICY_PRIORS.INIT_OFFLOAD_ALPHA + POLICY_PRIORS.INIT_OFFLOAD_BETA),
  readHardCap = POLICY_PRIORS.DEFAULT_READ_HARD_CAP,
  preset = 'latest',
) {
  const [rIn, rCached] = rates;
  const rC = Math.max(1e-9, rCached);
  const kRt = recallCost(
    rates,
    cacheWriteMultiplier,
    latestTokens,
    carryCalls,
    preset === 'paper-v1' ? POLICY_PRIORS.DEFAULT_RELOAD_SLICE_TOKENS :
      Math.min(POLICY_PRIORS.DEFAULT_RELOAD_SLICE_TOKENS, readHardCap),
    preset,
  );
  const carryFactor = (rIn * cacheWriteMultiplier) / rC + Math.max(0, carryCalls);
  const raw = previewTokens + (Math.max(0, Math.min(1, qOffload)) * kRt) / Math.max(1e-9, carryFactor);
  return Math.min(readHardCap, Math.max(2 * previewTokens, Math.round(raw)));
}

module.exports = { normalizeModelId, modelIdentity, resolveDefaultLambda, resolvePriceRates, resolvePricingCliff,
  computeFixedCompactionCost, computeReworkCost, measuredPreviewFloorBase,
  computeBashIngressThreshold, shouldOffloadMeasuredIngress }
