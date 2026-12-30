'use strict'
// Adapted from Penro Loop by Xiangjin Xie (Apache-2.0). See NOTICE.
const { POLICY_PRIORS } = require('./penro-estimators')
const LOCAL_COMPUTE_RATES = Object.freeze([10, 1, 25])
const UNLISTED_CLOUD_RATES = Object.freeze([1, 0.05, 5])
const MODEL_CATALOG = {
  'gpt-6.3-astra': { rates: [8, 0.4, 40] },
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

const WINDOW_SUFFIX = /\[(\d+)([km])\]$/i;
function modelWindow(model) {
  const tag = typeof model === 'string' && WINDOW_SUFFIX.exec(model.trim());
  if (!tag) return;
  const tokens = Number(tag[1]) * (tag[2].toLowerCase() === 'm' ? 1000000 : 1000);
  if (Number.isSafeInteger(tokens) && tokens > 0) return tokens;
}

function withoutModelWindow(model) {
  return typeof model === 'string' ? model.trim().replace(WINDOW_SUFFIX, '') : '';
}
function normalizeModelId(model) {
  const bare = withoutModelWindow(model).toLowerCase().split('/').at(-1);
  if (!bare || Object.hasOwn(MODEL_CATALOG, bare)) return bare;
  return bare.replace(SNAPSHOT_SUFFIX, '');
}
function modelIdentity(name) {
  const id = typeof name === 'string' && normalizeModelId(name.trim())
  if (id && id !== 'auto' && id !== 'unknown') return id
}
// An explicit provider can serve a model in a different vendor's namespace.
function modelProvider(model, provider) {
  if (provider) return provider.trim().toLowerCase();
  if (typeof model === 'string' && model.includes('/')) return model.split('/')[0].trim().toLowerCase();
}
function conflictingProviders(previous, next) {
  return !!(previous && next && previous.toLowerCase() !== next.toLowerCase());
}
function differentModelProviders(previous, next, provider, nextProvider) {
  // A provider can serve another vendor's model namespace. Compare like
  // fields first, falling back to the other signal only when one is absent.
  const from = modelProvider(previous) ?? provider?.toLowerCase();
  const to = modelProvider(next);
  if (conflictingProviders(from, to)) return true;
  return conflictingProviders(provider ?? from, nextProvider);
}
// A bare tool alias confirms model identity but says nothing about the route.
function toolModelName(previous, name, provider) {
  const prefix = modelProvider(previous);
  if (prefix && !modelProvider(name) && (!provider || prefix === provider.toLowerCase()) &&
      modelIdentity(previous) === modelIdentity(name)) return previous;
  return name.trim();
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
// Relative routing priors for aliases without published reference cards.
const families = [
  ['gemini-4-neon', [10, 1, 40]],
  ['gemini-pro-orchestrator-neon', [10, 1, 40]],
  ['gemini-4-carbon', [10, 1, 80]],
  ['gemini-4-hydrogen', [10, 1, 60]],
  ['gemini-helium', [10, 1, 60]],
  ['gemini-4-', [10, 1, 60]],
  ['claude-', [10, 1, 50]],
  ['gpt-6', [10, 1, 60]],
  ['gpt-', [10, 1, 50]],
  ['deepseek-v4', MODEL_CATALOG['deepseek-v4-pro'].rates],
  ['deepseek-', [0.66, 0.022, 1.98]],
  ['glm-5', [10, 1, 40]],
];

function referenceRates(model) {
  const key = normalizeModelId(model);
  if (Object.hasOwn(MODEL_CATALOG, key)) return MODEL_CATALOG[key].rates;
  if (key.startsWith('deepseek-v4') && key.includes('flash')) return MODEL_CATALOG['deepseek-v4-flash'].rates;
  for (const [prefix, rates] of families) if (key.startsWith(prefix)) return rates;
}

function isZeroCostCard(cost) {
  return !!cost && cost.input === 0 && cost.output === 0 && (cost.cacheRead ?? 0) === 0;
}

function isLocalEndpointUrl(baseUrl) {
  if (typeof baseUrl !== 'string') return false;
  let url;
  try { url = new URL(baseUrl); } catch { return false; }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
  // Match the parsed host only. A proxy's credentials, path and query are irrelevant.
  const host = url.hostname.replace(/\.$/, '');
  return host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') ||
    host === 'host.docker.internal' || host === '0.0.0.0' || host === '[::1]' ||
    /^\[(?:f[cd][\da-f]{2}|fe[89ab][\da-f]):/.test(host) ||
    /^(?:127|10|192\.168|172\.(?:1[6-9]|2\d|3[01])|169\.254)\./.test(host) && /^\d+(\.\d+){3}$/.test(host);
}

function isLocalProviderId(provider) {
  return typeof provider === 'string' &&
    /^(?:local|local-?ai|ollama|lm-?studio|llama[.-]?cpp|vllm|sglang|mlx|koboldcpp)$/i.test(provider.trim());
}

function zeroRates(rates) {
  return Array.isArray(rates) && rates.length === 3 && rates[0] === 0 && rates[1] === 0 && rates[2] === 0;
}

function validRates(rates) {
  return Array.isArray(rates) && rates.length === 3 && rates.every(Number.isFinite) &&
    rates[0] >= rates[1] && rates[1] > 0 && rates[2] >= 0;
}

function hostRates(cost, reference) {
  if (!cost) return;
  const { input, output } = cost;
  let { cacheRead } = cost;
  if (cacheRead === 0 && Number.isFinite(input) && input > 0) {
    // A missing cache charge on a metered card must still have a positive denominator.
    const [refInput, refCached] = reference ?? UNLISTED_CLOUD_RATES;
    cacheRead = (refCached / refInput) * input;
  }
  const rates = [input, cacheRead, output];
  if (validRates(rates)) return rates;
}

function resolveBillingRegime({ provider, model, baseUrl, cost, explicitRates, billingMode } = {}) {
  const mode = typeof billingMode === 'string' ? billingMode.trim().toLowerCase() : 'auto';
  if (mode === 'local' || mode === 'flat') return mode;
  if (mode !== 'metered' && (isLocalProviderId(provider ?? modelProvider(model)) || isLocalEndpointUrl(baseUrl))) return 'local';
  if (zeroRates(explicitRates) || isZeroCostCard(cost)) return 'flat';
  return validRates(explicitRates) || referenceRates(model) || hostRates(cost) ? 'known_cloud' : 'unlisted_cloud';
}

function resolvePriceRates(model, explicit, cost, options = {}) {
  if (explicit != null && !validRates(explicit) && !zeroRates(explicit)) throw Error('Invalid priceRates');
  const regime = options.billingRegime ?? resolveBillingRegime({ ...options, model, cost, explicitRates: explicit });
  if (regime === 'local' || regime === 'flat' || zeroRates(explicit) || isZeroCostCard(cost)) {
    return [...LOCAL_COMPUTE_RATES];
  }
  if (explicit) return [...explicit];
  const reference = referenceRates(model);
  return hostRates(cost, reference) ?? [...(reference ?? UNLISTED_CLOUD_RATES)];
}

// Direct cost callers can bypass resolvePriceRates with a free rate card.
function normalizeRates(rates) {
  return zeroRates(rates) ? LOCAL_COMPUTE_RATES : rates;
}

// Preserve the card's units for reporting. All four cost equations use only
// ratios, including when the host quotes a price per token instead of per million.
function cacheRatios(rates, cacheWriteMultiplier) {
  const [input, cacheRead, output] = normalizeRates(rates);
  const cached = cacheRead === 0 ? UNLISTED_CLOUD_RATES[1] : cacheRead / input;
  return { kIn: cacheWriteMultiplier / cached, kOut: (output / input) / cached };
}

/** [Exact Price Accounting] Cache-equivalent cost of 1 compaction turn + suffix KV cache rewrite. */
function computeFixedCompactionCost(
  rates,
  cacheWriteMultiplier,
  inputAfter,
  compactOutputTokens,
  suffixRewriteTokens,
) {
  const { kIn, kOut } = cacheRatios(rates, cacheWriteMultiplier);
  const kRewrite = Math.max(0, kIn - 1);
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
  return reworkCost(cacheRatios(rates, cacheWriteMultiplier), latestTokens, itemTokens);
}

function reworkCost({ kIn, kOut }, latestTokens, itemTokens) {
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
function recallCost(ratios, latestTokens, carryCalls, sliceTokens, preset) {
  return reworkCost(ratios, latestTokens, sliceTokens) +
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
  const ratios = cacheRatios(rates, cacheWriteMultiplier);
  const kRt = recallCost(
    ratios,
    latestTokens,
    carryCalls,
    Math.min(totalTokens, readHardCap),
    preset,
  );
  const carryFactor = ratios.kIn + Math.max(0, carryCalls);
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
  const ratios = cacheRatios(rates, cacheWriteMultiplier);
  const kRt = recallCost(
    ratios,
    latestTokens,
    carryCalls,
    preset === 'paper-v1' ? POLICY_PRIORS.DEFAULT_RELOAD_SLICE_TOKENS :
      Math.min(POLICY_PRIORS.DEFAULT_RELOAD_SLICE_TOKENS, readHardCap),
    preset,
  );
  const carryFactor = ratios.kIn + Math.max(0, carryCalls);
  if (carryFactor <= 0) return readHardCap;
  const raw = previewTokens + (Math.max(0, Math.min(1, qOffload)) * kRt) / carryFactor;
  return Math.min(readHardCap, Math.max(2 * previewTokens, Math.round(raw)));
}

module.exports = { normalizeModelId, modelIdentity, modelProvider, toolModelName, differentModelProviders, conflictingProviders,
  modelWindow, withoutModelWindow,
  resolveDefaultLambda, resolvePriceRates, resolvePricingCliff,
  LOCAL_COMPUTE_RATES, UNLISTED_CLOUD_RATES, isZeroCostCard, isLocalEndpointUrl, isLocalProviderId, resolveBillingRegime,
  computeFixedCompactionCost, computeReworkCost, measuredPreviewFloorBase,
  computeBashIngressThreshold, shouldOffloadMeasuredIngress }
