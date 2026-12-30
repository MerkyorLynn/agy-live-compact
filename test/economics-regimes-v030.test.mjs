import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs, { readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { context, stats } from '../src/context.js'
import { handle } from '../src/hook-cli.js'
import { economics, mayOffload, observeInvocation, policyEnv, resolveModelColdStartCeiling,
  scanTranscript, SessionEstimators, worthOffloading } from '../src/penro-policy.js'
import { snapshot, update } from '../src/storage.js'
import { get as getArchive } from '../src/shadow.js'
import { TAIL } from '../src/telemetry.js'
import { LOCAL_COMPUTE_RATES, UNLISTED_CLOUD_RATES, isZeroCostCard, isLocalEndpointUrl,
  isLocalProviderId, resolveBillingRegime, resolvePriceRates, computeFixedCompactionCost,
  computeReworkCost, computeBashIngressThreshold, shouldOffloadMeasuredIngress } from '../src/penro-rates.js'
import { append, fixture, model, resetPolicyEnv, run, tool, win } from './support.mjs'

test.beforeEach(resetPolicyEnv)

const limits = { AGY_LIVE_COMPACT_CEILING: '500000', AGY_CLI_AUTO_COMPACT_OVERRIDE: '200000' }
const card = { tokens: 1500, savedTokens: 1200, bodyTokens: 190, exitCode: 0, pureRead: true }
const free = { input: 0, cacheRead: 0, output: 0 }

function usage(step, name, prompt, extra) {
  return { ...model(step, prompt, 0), model: name, ...extra }
}

function replaceTranscript(input, mode, ...rows) {
  const original = input.transcriptPath
  if (mode !== 'rewrite') input.transcriptPath += '.new'
  writeFileSync(input.transcriptPath, '')
  append(input, ...rows)
  if (mode === 'rename') {
    renameSync(input.transcriptPath, original)
    input.transcriptPath = original
  }
}

function completeMcp({ base, hook }, call, stepIdx, tokens) {
  writeFileSync(join(base, 'transcript_full.jsonl'), JSON.stringify({
    type: 'MCP_TOOL', step_index: stepIdx, tool_call_id: call.toolCall.id, result: 'x'.repeat(tokens * 4) }))
  return hook('PostToolUse', { ...call, stepIdx })
}

function assertPressure(s, notice, prompt, ceiling) {
  assert.equal(s.promptTokens, prompt)
  assert.equal(s.occupancyValid, true)
  assert.equal(s.ceiling, ceiling)
  assert.equal(s.checkpointWarnTokens, ceiling - 12000)
  assert.match(JSON.stringify(notice), /live_compact_notice/)
  assert.ok(mayOffload(s, card))
  assert.ok(worthOffloading(s, card))
}

test('a tool model cannot pin the next auto invocation to the old 8K sample', t => {
  const { input, env, hook, state } = fixture(t)
  Object.assign(env, limits)
  input.modelName = 'auto'
  append(input, usage(1, 'gemini-2.5-pro', 8000))
  hook('PreInvocation', { invocationNum: 0 })
  const call = { modelName: 'gemini-2.5-pro', toolCall: tool('pwd') }
  hook('PreToolUse', call)
  hook('PostToolUse', call)
  assert.equal(state().hookModelName, undefined)
  append(input, usage(2, 'gpt-5.4', 195000))
  const notice = hook('PreInvocation', { invocationNum: 1 })
  assert.equal(state().latestModel, 'gpt-5.4')
  assertPressure(state(), notice, 195000, 200000)
})

test('automatic and anonymous invocations release an explicit host before reading fresh usage', t => {
  for (const modelName of ['auto', 'unknown', '', undefined]) {
    const { input, hook, state } = fixture(t)
    hook('SessionStart')
    append(input, usage(1, 'deepseek-chat', 97000))
    const notice = hook('PreInvocation', { invocationNum: 0, modelName })
    assert.equal(state().hookModelName, undefined)
    assert.equal(state().latestModel, 'deepseek-chat')
    assertPressure(state(), notice, 97000, 108000)
  }
})

test('auto[200k] warns and archives on the invocation that switches from Claude to GPT-5.4', t => {
  const f = fixture(t)
  f.input.modelName = 'auto[200k]'
  append(f.input, usage(1, 'claude-sonnet-4-6', 8000))
  f.hook('PreInvocation', { invocationNum: 0 })
  assert.equal(f.state().latestModel, 'claude-sonnet-4-6')
  append(f.input, usage(2, 'gpt-5.4', 199000))
  const notice = f.hook('PreInvocation', { invocationNum: 1 })
  const s = f.state()
  assert.equal(s.latestModel, 'gpt-5.4')
  assert.equal(s.explicitModelWindow, 200000)
  assertPressure(s, notice, 199000, 200000)
  const call = { modelName: 'gpt-5.4', toolCall: { name: 'mcp_lookup', id: 'pressure' } }
  f.hook('PreToolUse', call)
  assert.match(completeMcp(f, call, 3, 1500).overwriteResult, /shadow:ingress:/)
  assert.equal(f.state().archivedOutputs, 1)
})

test('leaving auto[1m] drops its calibration before DeepSeek reaches 97K', t => {
  const { input, hook, state } = fixture(t)
  append(input, usage(1, 'gpt-5.4', 550000), { type: 'CHECKPOINT', step_index: 2 }, usage(3, 'gpt-5.4', 8000))
  hook('PreInvocation', { invocationNum: 0, modelName: 'auto[1m]' })
  assert.equal(state().explicitModelWindow, 1000000)
  assert.equal(state().observedCeiling, 550000)
  append(input, usage(4, 'deepseek-chat', 97000))
  const notice = hook('PreInvocation', { invocationNum: 1, modelName: 'auto' })
  assert.equal(state().explicitModelWindow, undefined)
  assert.equal(state().observedCeiling, undefined)
  assert.equal(state().ratchetedCeiling, undefined)
  assertPressure(state(), notice, 97000, 108000)
})

test('removing an anonymous window also resets the ratchet without a model change', t => {
  const { input, hook, state } = fixture(t)
  append(input, usage(1, 'deepseek-chat', 149000), usage(2, 'deepseek-chat', 8000))
  hook('PreInvocation', { invocationNum: 0, modelName: 'auto[200k]' })
  assert.equal(state().ratchetedCeiling, 198667)
  hook('PreInvocation', { invocationNum: 1, modelName: 'auto' })
  assert.equal(state().explicitModelWindow, undefined)
  assert.equal(state().ratchetedCeiling, undefined)
  assert.equal(state().ceiling, 108000)
})

test('bare auto keeps only independently verified window tags when no new row arrives', t => {
  for (const [name, expected] of [['gpt-5.4', 240000], ['gpt-5.4[200k]', 160000]]) {
    const { input, hook, state } = fixture(t)
    append(input, usage(1, name, 8000))
    hook('PreInvocation', { invocationNum: 0, modelName: 'openai/gpt-5.4[1m]' })
    assert.equal(state().ceiling, 800000)
    hook('PreInvocation', { invocationNum: 1, modelName: 'auto' })
    assert.equal(state().explicitModelWindow, undefined)
    assert.equal(state().latestModel, 'openai/gpt-5.4')
    assert.equal(state().ceiling, expected)
  }
})

test('a verified transcript window applies equally to a bare matching host and auto', t => {
  for (const modelName of ['gpt-5.4', 'auto']) {
    const { input, hook, state } = fixture(t)
    input.modelName = modelName
    append(input, usage(1, 'gpt-5.4[200k]', 199000))
    const notice = hook('PreInvocation', { invocationNum: 0 })
    assertPressure(state(), notice, 199000, 200000)
    hook('PreToolUse', { toolCall: tool('pwd') })
    hook('PreInvocation', { invocationNum: 1 })
    assert.equal(state().ceiling, 200000)
    append(input, usage(2, 'gpt-5.4[200k]', 8000))
    hook('PreInvocation', { invocationNum: 2 })
    assert.equal(state().ratchetedCeiling, 200000)
  }
})

for (const [label, expected, start, row, invocation, mode] of [
  ['zero-cost card at session start', 'flat', { cost: free }],
  ['combined zero-cost card and provider', 'flat', {}, {}, { cost: free, provider: 'openai' }],
  ['transcript zero-cost card and separate hook provider', 'flat', {}, { cost: free }, { provider: 'openai' }],
  ['provider on invocation', 'local', {}, {}, { provider: 'ollama' }],
  ['localhost endpoint in telemetry', 'local', {}, { base_url: 'http://localhost:11434/v1' }],
  ['explicit flat override', 'flat', {}, {}, {}, 'flat'],
  ['metered control', 'known_cloud']
]) {
  test('saved GPT-5.4 billing reaches the shell runner with ' + label, { skip: win }, t => {
    const { root, input, hook, env, state } = fixture(t)
    input.modelName = 'gpt-5.4'
    if (mode) env.AGY_LIVE_COMPACT_BILLING_MODE = mode
    hook('SessionStart', start)
    append(input, usage(1, input.modelName, 200000, row))
    hook('PreInvocation', { invocationNum: 0, ...invocation })
    const cloud = expected === 'known_cloud'
    for (const s of [state(), stats(root, input.conversationId)]) {
      assert.equal(s.promptTokens, 200000)
      assert.equal(s.billingRegime, expected)
      assert.equal(s.pricingCliffTokens, cloud ? 272000 : undefined)
      assert.equal(s.thresholdTokens, cloud ? 1873 : 1812)
      assert.deepEqual(s.priceRates, cloud ? [2.5, 0.25, 15] : LOCAL_COMPUTE_RATES)
    }
    const body = 'x'.repeat(1840 * 4)
    writeFileSync(join(input.cwd, 'text'), body)
    const toolCall = tool('cat text; true')
    const wrapped = hook('PreToolUse', { toolCall }).overwrite.CommandLine
    const result = run('/bin/sh', ['-c', wrapped], { env: { ...env, AGY_LIVE_COMPACT_BILLING_MODE: 'metered' } })
    assert.equal(result.status, 0, result.stderr)
    if (cloud) assert.equal(result.stdout, body)
    else assert.match(result.stdout, /shadow:ingress:/)
    assert.equal(state().archivedOutputs, cloud ? 0 : 1)
    assert.equal(state().billingRegime, expected)
    assert.deepEqual(hook('PostToolUse', { toolCall }), cloud ? {} : { overwriteResult: result.stdout })
  })
}

test('only fresh matching usage updates billing and host changes discard the previous card', t => {
  const { input, hook, state } = fixture(t)
  input.modelName = 'gpt-5.4'
  const invoke = extra => hook('PreInvocation', { invocationNum: 1, ...extra })
  append(input, usage(1, input.modelName, 200000, { cost: free, model_provider: 'ollama',
    api_base: 'http://user:pass@localhost:11434/v1?key=private#fragment' }))
  invoke()
  assert.deepEqual(state().cost, free)
  assert.equal(state().provider, 'ollama')
  assert.equal(state().baseUrl, 'http://localhost:11434')
  invoke({ provider_id: 'openai', endpoint: 'https://api.example.org', cost: { input: 2, cacheRead: 1, output: 3 } })
  append(input, usage(2, 'other', 200000, { provider: 'ollama', cost: free }))
  invoke()
  assert.equal(state().billingRegime, 'known_cloud')
  assert.deepEqual(state().priceRates, [2, 1, 3])
  invoke({ modelName: 'gemini-2.5-pro', provider: 'new-host' })
  assert.equal(state().provider, 'new-host')
  assert.equal(state().cost, undefined)
  assert.equal(state().baseUrl, undefined)
  assert.equal(state().pricingCliffTokens, 200000)
  invoke({ modelName: 'gpt-5.4' })
  assert.equal(state().provider, undefined)
  assert.equal(state().pricingCliffTokens, 272000)
})

test('a tool hook can supply billing or switch to a model with no card', t => {
  const { input, hook, state } = fixture(t)
  input.modelName = 'gpt-5.4'
  hook('SessionStart')
  const toolCall = tool('pwd')
  hook('PreToolUse', { toolCall, baseUrl: 'http://127.0.0.1:8080', cost: free })
  assert.equal(state().billingRegime, 'local')
  assert.equal(state().pricingCliffTokens, undefined)
  hook('PreToolUse', { toolCall, modelName: 'gemini-2.5-pro' })
  assert.equal(state().baseUrl, undefined)
  assert.equal(state().cost, undefined)
  assert.equal(state().billingRegime, 'known_cloud')
  assert.equal(state().pricingCliffTokens, 200000)
})

const ollama = { provider: 'ollama', baseUrl: 'http://127.0.0.1:11434', cost: free }
const paid = { input: 2.5, cacheRead: 0.25, output: 15 }
const cloud = { provider: 'openai', baseUrl: 'https://api.openai.com', cost: paid }

function assertArchived(f, step, tokens, modelName = 'gpt-5.4', completion = {}) {
  const call = { modelName, toolCall: { name: 'mcp_lookup', id: 'probe' } }
  f.hook('PreToolUse', call)
  assert.match(completeMcp(f, { ...call, ...completion }, step, tokens).overwriteResult, /shadow:ingress:/)
  const s = f.state()
  assert.equal(s.archivedOutputs, 1)
  const { data } = getArchive(f.root, f.input.conversationId, s.recent[0].target, false)
  assert.equal(data.toString(), 'x'.repeat(tokens * 4))
}

function assertInline(f, step, tokens, modelName = 'gpt-5.4', completion = {}) {
  const call = { modelName, toolCall: { name: 'mcp_lookup', id: 'probe' } }
  f.hook('PreToolUse', call)
  assert.deepEqual(completeMcp(f, { ...call, ...completion }, step, tokens), {})
  assert.equal(f.state().archivedOutputs, 0)
}

function parallelMcp(t, learned, order, cards) {
  const f = fixture(t)
  f.input.modelName = 'gpt-5.4'
  append(f.input, usage(1, f.input.modelName, 200000, learned ? cloud : {}))
  f.hook('PreInvocation', { invocationNum: 0 })
  assert.equal(f.state().provider, learned ? 'openai' : undefined)
  const call = id => ({ toolCall: { name: 'mcp_lookup', id: String(id) } })
  for (const id of [1, 2]) f.hook('PreToolUse', call(id))
  for (const id of order) completeMcp(f, { ...call(id), ...cards[id - 1] }, id + 1, 10)
  assert.equal(f.state().billingSeq, 2)
  return f
}

for (const learned of [false, true]) {
  for (const order of [[1, 2], [2, 1]]) {
    test(`MCP completion order ${order.join(' then ')} with learned OpenAI billing ${learned}`, t => {
      const f = parallelMcp(t, learned, order, [cloud, ollama])
      for (const view of [f.state(), stats(f.root, f.input.conversationId)]) {
        assert.equal(view.provider, 'ollama')
        assert.equal(view.baseUrl, ollama.baseUrl)
        assert.deepEqual(view.cost, free)
        assert.equal(view.billingRegime, 'local')
        assert.equal(view.thresholdTokens, 1812)
      }
      assertArchived(f, 4, 1840)
    })

    test(`partial MCP cards merge in registration order (${order.join(' then ')}, learned ${learned})`, t => {
      const f = parallelMcp(t, learned, order, [{ cost: free }, { provider: 'openai' }])
      for (const s of [f.state(), stats(f.root, f.input.conversationId)]) {
        assert.equal(s.provider, 'openai')
        assert.equal(s.baseUrl, learned ? cloud.baseUrl : undefined)
        assert.deepEqual(s.cost, free)
        assert.equal(s.billingRegime, 'flat')
        assert.equal(s.thresholdTokens, 1812)
      }
      assertArchived(f, 4, 1840)
    })
  }
}

test('MCP keeps the oldest completed price when bounding replay and retires it on a model switch', t => {
  const f = fixture(t)
  f.input.modelName = 'gpt-5.4'
  f.hook('PreInvocation', { invocationNum: 0 })
  const call = id => ({ toolCall: { name: 'mcp_lookup', id: String(id) } })
  f.hook('PreToolUse', call(1))
  completeMcp(f, { ...call(1), cost: free }, 1, 10)
  for (let id = 2; id <= 65; id++) {
    handle(f.root, { ...f.input, hookEventName: 'PreToolUse', ...call(id) }, f.env)
  }
  completeMcp(f, { ...call(65), provider: 'openai' }, 65, 10)
  completeMcp(f, { ...call(1), cost: paid }, 1, 10)
  const s = f.state()
  assert.equal(s.toolRouteCalls.length, 64)
  assert.equal(s.toolRouteCalls[0].seq, 2)
  assert.equal(s.billingSeq, 65)
  assert.deepEqual(s.cost, free)
  assert.ok(!Object.hasOwn(stats(f.root, f.input.conversationId), 'toolRouteBase'))
  f.hook('PreToolUse', { ...call(66), modelName: 'claude-sonnet-4-6' })
  f.hook('PreToolUse', call(67))
  completeMcp(f, { ...call(64), cost: free }, 64, 10)
  assert.equal(f.state().toolRouteCalls.length, 1)
  assert.equal(f.state().cost, undefined)
})

for (const field of ['modelName', 'model']) {
  test('MCP completion alone can identify the provider by ' + field + ' prefix', t => {
    const f = fixture(t)
    f.input.modelName = 'gpt-5.4'
    append(f.input, usage(1, f.input.modelName, 200000, cloud))
    f.hook('PreInvocation', { invocationNum: 0 })
    const call = { toolCall: { name: 'mcp_lookup', id: 'prefix' } }
    f.hook('PreToolUse', call)
    const result = completeMcp(f, { ...call, [field]: 'ollama/gpt-5.4' }, 2, 1840)
    const s = f.state()
    assert.equal(s.billingSeq, 1)
    assert.equal(s.latestModel, 'gpt-5.4')
    assert.equal(s.provider, 'ollama')
    assert.equal(s.cost, undefined)
    assert.equal(s.baseUrl, undefined)
    assert.equal(s.billingRegime, 'local')
    assert.equal(s.thresholdTokens, 1812)
    assert.match(result.overwriteResult, /shadow:ingress:/)
  })
}

test('MCP completion cannot override an explicit host provider or prefix', t => {
  for (const host of [{ modelName: 'ollama/gpt-5.4' }, { provider: 'ollama' }]) {
    const f = fixture(t)
    f.input.modelName = 'gpt-5.4'
    append(f.input, usage(1, f.input.modelName, 200000))
    f.hook('PreInvocation', { invocationNum: 0, ...host })
    const call = { toolCall: { name: 'mcp_lookup', id: 'conflict' } }
    f.hook('PreToolUse', call)
    completeMcp(f, { ...call, provider: 'openai', cost: paid }, 2, 10)
    completeMcp(f, { ...call, modelName: 'openai/gpt-5.4' }, 2, 10)
    completeMcp(f, { ...call, model: 'ollama/claude-sonnet-4-6', cost: paid }, 2, 10)
    assert.equal(f.state().billingSeq, 0)
    assert.equal(f.state().cost, undefined)
    assert.equal(f.state().billingRegime, 'local')
    assert.equal(stats(f.root, f.input.conversationId).hostExplicitProvider, undefined)
    assertArchived(f, 3, 1840)
  }
})

test('filling in the endpoint preserves a card until the endpoint actually changes', t => {
  const { input, hook, state } = fixture(t)
  input.modelName = 'gpt-5.4'
  hook('SessionStart', { cost: free })
  hook('PreInvocation', { invocationNum: 0, baseUrl: 'https://api.example.org/v1' })
  assert.deepEqual(state().cost, free)
  assert.equal(state().billingRegime, 'flat')
  hook('PreInvocation', { invocationNum: 1, baseUrl: 'https://api.openai.com/v1' })
  assert.equal(state().cost, undefined)
  assert.equal(state().billingRegime, 'known_cloud')
})

test('a provider prefix switch invalidates billing but preserves same-model usage', t => {
  for (const auto of [false, true]) {
    const { input, hook, state } = fixture(t)
    const invoke = (step, name, extra) => {
      append(input, usage(step, name, 200000, extra))
      hook('PreInvocation', { invocationNum: step - 1, modelName: auto ? 'auto' : name })
    }
    invoke(1, 'openai/gpt-5.4', { provider: 'openai', baseUrl: 'https://api.openai.com', cost: paid })
    assert.equal(state().billingRegime, 'known_cloud')
    invoke(2, 'ollama/gpt-5.4')
    const s = state()
    assert.equal(s.provider, 'ollama')
    assert.equal(s.baseUrl, undefined)
    assert.equal(s.cost, undefined)
    assert.equal(s.billingRegime, 'local')
    assert.equal(s.pricingCliffTokens, undefined)
    assert.equal(s.occupancyValid, true)
    assert.equal(s.modelStep, 2)
  }
})

test('an explicit Ollama prefix keeps fresh usage but rejects OpenAI billing on a bare model', t => {
  const f = fixture(t)
  const cloud = { provider: 'openai', baseUrl: 'https://api.openai.com', cost: paid }
  f.input.modelName = 'openai/gpt-5.4'
  f.hook('SessionStart', cloud)
  append(f.input, usage(1, 'gpt-5.4', 200000, cloud))
  f.hook('PreInvocation', { modelName: 'ollama/gpt-5.4', invocationNum: 0 })
  const call = { modelName: 'gpt-5.4', toolCall: { name: 'mcp_lookup', id: 'bare-after-switch' } }
  const current = f.state()
  f.hook('PreToolUse', call)
  for (const s of [current, f.state()]) {
    assert.equal(s.latestModel, 'ollama/gpt-5.4')
    assert.equal(s.promptTokens, 200000)
    assert.equal(s.provider, undefined)
    assert.equal(s.baseUrl, undefined)
    assert.equal(s.cost, undefined)
    assert.equal(s.billingRegime, 'local')
    assert.equal(s.thresholdTokens, 1812)
    assert.equal(s.pricingCliffTokens, undefined)
  }
  assert.match(completeMcp(f, call, 2, 1840).overwriteResult, /shadow:ingress:/)
})

test('a bare tool model preserves the selected Ollama prefix and archives 1840 tokens', t => {
  const f = fixture(t)
  f.input.modelName = 'ollama/gpt-5.4'
  append(f.input, usage(1, 'gpt-5.4', 200000))
  f.hook('PreInvocation', { invocationNum: 0 })
  const call = { modelName: 'gpt-5.4', toolCall: { name: 'mcp_lookup', id: 'bare' } }
  f.hook('PreToolUse', call)
  const s = f.state()
  assert.equal(s.latestModel, 'ollama/gpt-5.4')
  assert.equal(s.billingRegime, 'local')
  assert.equal(s.thresholdTokens, 1812)
  assert.equal(s.pricingCliffTokens, undefined)
  assert.match(completeMcp(f, call, 2, 1840).overwriteResult, /shadow:ingress:/)
  assert.equal(f.state().archivedOutputs, 1)
})

test('a repeated model namespace and an unpaired MCP reply preserve the explicit provider', t => {
  const f = fixture(t)
  f.input.modelName = 'openai/gpt-5.4'
  append(f.input, usage(1, 'gpt-5.4', 200000))
  f.hook('PreInvocation', { invocationNum: 0, provider: 'ollama' })
  f.hook('PreInvocation', { invocationNum: 1 })
  assert.equal(f.state().provider, 'ollama')
  completeMcp(f, { toolCall: { name: 'mcp_lookup', id: 'unpaired' }, provider: 'openai', cost: paid }, 2, 10)
  assert.equal(f.state().provider, 'ollama')
  assert.equal(f.state().cost, undefined)
  assert.equal(f.state().billingRegime, 'local')
})

test('a delayed OpenAI completion cannot replace newer Ollama billing on the same bare model', t => {
  const f = fixture(t)
  f.input.modelName = 'gpt-5.4'
  append(f.input, usage(1, f.input.modelName, 200000))
  f.hook('PreInvocation', { invocationNum: 0 })
  const old = { toolCall: { name: 'mcp_lookup', id: 'cloud' }, provider: 'openai', cost: paid }
  f.hook('PreToolUse', old)
  assert.equal(f.state().thresholdTokens, 1873)
  f.hook('PreToolUse', { toolCall: { name: 'mcp_lookup', id: 'local' }, ...ollama })
  const result = completeMcp(f, old, 2, 1840)
  const s = f.state()
  assert.equal(s.provider, 'ollama')
  assert.equal(s.baseUrl, ollama.baseUrl)
  assert.deepEqual(s.cost, free)
  assert.equal(s.billingRegime, 'local')
  assert.equal(s.thresholdTokens, 1812)
  assert.equal(s.pricingCliffTokens, undefined)
  assert.match(result.overwriteResult, /shadow:ingress:/)
  assert.equal(s.archivedOutputs, 1)
})

test('parallel MCP completions cannot roll billing back to an older OpenAI endpoint', t => {
  const f = fixture(t)
  f.input.modelName = 'gpt-5.4'
  append(f.input, usage(1, f.input.modelName, 200000))
  f.hook('PreInvocation', { invocationNum: 0 })
  const older = { toolCall: { name: 'mcp_lookup', id: 'older' } }
  const newer = { toolCall: { name: 'mcp_lookup', id: 'newer' } }
  f.hook('PreToolUse', older)
  f.hook('PreToolUse', newer)
  const [first, second] = f.state().toolRouteCalls
  completeMcp(f, { ...newer, ...ollama }, 3, 10)
  const local = f.state()
  // No provider field on the late completion. The endpoint alone conflicts.
  const result = completeMcp(f, { ...older, baseUrl: 'https://api.openai.com', cost: paid }, 2, 1840)
  for (const s of [local, f.state()]) {
    assert.equal(s.billingRegime, 'local')
    assert.equal(s.provider, 'ollama')
    assert.equal(s.baseUrl, ollama.baseUrl)
    assert.deepEqual(s.cost, free)
    assert.equal(s.thresholdTokens, 1812)
    assert.equal(s.pricingCliffTokens, undefined)
  }
  assert.equal(second.seq, first.seq + 1)
  assert.equal(local.billingSeq, second.seq)
  assert.equal(f.state().billingSeq, second.seq)
  assert.match(result.overwriteResult, /shadow:ingress:/)
  assert.equal(f.state().archivedOutputs, 1)
})

test('a repeated card or new invocation advances billing even when prices do not change', t => {
  for (const event of ['PreToolUse', 'PostToolUse', 'PreInvocation', 'shell']) {
    const f = fixture(t)
    f.input.modelName = 'gpt-5.4'
    f.hook('PreInvocation', { invocationNum: 0, ...ollama })
    const older = { toolCall: { name: 'mcp_lookup', id: 'older' } }
    const newer = { toolCall: { name: 'mcp_lookup', id: 'newer' } }
    f.hook('PreToolUse', older)
    const prior = f.state().mcpCallSeq
    if (event === 'PostToolUse') {
      f.hook('PreToolUse', newer)
      completeMcp(f, { ...newer, ...ollama }, 3, 10)
    } else if (event === 'PreInvocation') f.hook(event, { invocationNum: 1 })
    else f.hook('PreToolUse', { ...ollama, toolCall: event === 'shell' ? tool('pwd') : newer.toolCall })
    const seq = f.state().billingSeq
    assert.ok(seq > prior, event)
    completeMcp(f, { ...older, cost: paid }, 2, 10)
    const s = f.state()
    assert.equal(s.billingSeq, seq, event)
    assert.deepEqual(s.cost, free, event)
    const view = stats(f.root, f.input.conversationId)
    assert.equal(view.billingSeq, undefined)
    assert.equal(view.mcpCallSeq, undefined)
  }
})

test('MCP billing accepts parallel calls on the current route and rejects an older cost-only reply', t => {
  const f = fixture(t)
  f.input.modelName = 'gpt-5.4'
  append(f.input, usage(1, f.input.modelName, 200000))
  f.hook('PreInvocation', { invocationNum: 0 })
  const call = id => ({ toolCall: { name: 'mcp_lookup', id } })
  const old = call('previous-route')
  const current = call('current-route')
  f.hook('PreToolUse', { ...old, provider: 'openai', cost: paid })
  f.hook('PreToolUse', { ...current, provider: 'ollama' })
  f.hook('PreToolUse', call('parallel'))
  completeMcp(f, { ...current, cost: free }, 2, 10)
  assert.deepEqual(f.state().cost, free)
  completeMcp(f, { ...old, cost: paid }, 3, 10)
  assert.deepEqual(f.state().cost, free)
  assert.equal(f.state().provider, 'ollama')
  assert.ok(!JSON.stringify(f.state()).includes('current-route'))
  assert.ok(!Object.hasOwn(stats(f.root, f.input.conversationId), 'toolRouteCalls'))
})

test('late MCP and transcript billing cannot undo a provider prefix switch', t => {
  const { base, input, hook, state } = fixture(t)
  input.modelName = 'openai/gpt-5.4'
  const cloud = { provider: 'openai', cost: paid }
  append(input, usage(1, input.modelName, 8000, cloud))
  hook('PreInvocation', { invocationNum: 0 })
  const toolCall = { name: 'mcp_lookup', id: 'cloud' }
  hook('PreToolUse', { toolCall })
  const modelName = 'ollama/gpt-5.4'
  hook('PreToolUse', { modelName, toolCall: { ...toolCall, id: 'local' } })
  assert.equal(state().billingRegime, 'local')
  writeFileSync(join(base, 'transcript_full.jsonl'), JSON.stringify({
    type: 'MCP_TOOL', step_index: 2, tool_call_id: toolCall.id, result: 'old' }))
  hook('PostToolUse', { toolCall, stepIdx: 2, ...cloud })
  assert.equal(state().billingRegime, 'local')
  append(input, usage(3, input.modelName, 12000, cloud))
  hook('PreInvocation', { invocationNum: 1, modelName })
  assert.equal(state().promptTokens, 12000)
  assert.equal(state().provider, undefined)
  assert.equal(state().cost, undefined)
  assert.equal(state().billingRegime, 'local')
})

test('switching GPT-5.4 from Ollama to OpenAI keeps the same 1840 tokens inline as a fresh paid session', { skip: win }, t => {
  const { input, hook, env, state } = fixture(t)
  input.modelName = 'gpt-5.4'
  hook('SessionStart', ollama)
  assert.equal(state().billingRegime, 'local')
  append(input, usage(1, input.modelName, 200000, ollama))
  hook('PreInvocation', { invocationNum: 0, provider: 'openai' })
  const s = state()
  assert.equal(s.provider, 'openai')
  assert.equal(s.baseUrl, undefined)
  assert.equal(s.cost, undefined)
  assert.equal(s.billingRegime, 'known_cloud')
  assert.equal(s.pricingCliffTokens, 272000)
  assert.equal(s.thresholdTokens, 1873)
  const body = 'x'.repeat(1840 * 4)
  writeFileSync(join(input.cwd, 'text'), body)
  const toolCall = tool('cat text; true')
  const wrapped = hook('PreToolUse', { toolCall }).overwrite.CommandLine
  const result = run('/bin/sh', ['-c', wrapped], { env })
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.stdout, body)
  assert.deepEqual(hook('PostToolUse', { toolCall }), {})
  assert.equal(state().archivedOutputs, 0)
})

test('same-model endpoint and paid card changes invalidate only obsolete route metadata', t => {
  const { input, hook, state } = fixture(t)
  input.modelName = 'gpt-5.4'
  hook('SessionStart', ollama)
  append(input, usage(1, input.modelName, 200000, { base_url: 'https://api.example.org/v1' }))
  hook('PreInvocation', { invocationNum: 0 })
  assert.equal(state().baseUrl, 'https://api.example.org')
  assert.equal(state().provider, undefined)
  assert.equal(state().cost, undefined)
  assert.equal(state().billingRegime, 'known_cloud')
  hook('SessionStart', { ...ollama, cost: paid })
  assert.equal(state().billingRegime, 'local')
  hook('PreToolUse', { toolCall: tool('pwd'), cost: paid })
  assert.equal(state().provider, 'ollama')
  assert.equal(state().baseUrl, ollama.baseUrl)
  assert.equal(state().billingRegime, 'local')
  hook('PreToolUse', { toolCall: tool('pwd'), modelName: 'openai/gpt-5.4', cost: paid })
  assert.equal(state().provider, undefined)
  assert.equal(state().baseUrl, undefined)
  assert.deepEqual(state().cost, paid)
  assert.equal(state().billingRegime, 'known_cloud')
  hook('PreToolUse', { toolCall: tool('pwd'), ...ollama })
  hook('PreToolUse', { toolCall: tool('pwd'), provider: 'openai', baseUrl: 'https://api.example.org' })
  assert.equal(state().provider, 'openai')
  assert.equal(state().baseUrl, 'https://api.example.org')
  assert.equal(state().cost, undefined)
  assert.equal(state().thresholdTokens, 1873)
})

test('a positive card replaces a zero card without implying a route change', t => {
  const { input, hook, state } = fixture(t)
  input.modelName = 'gpt-5.4'
  hook('SessionStart', ollama)
  hook('PreInvocation', { invocationNum: 0, cost: paid })
  assert.deepEqual(state().cost, paid)
  assert.equal(state().provider, 'ollama')
  assert.equal(state().baseUrl, ollama.baseUrl)
  assert.equal(state().billingRegime, 'local')
  hook('PreInvocation', { invocationNum: 1, provider: 'openai', cost: paid })
  assert.deepEqual(state().cost, paid)
  assert.equal(state().provider, 'openai')
  assert.equal(state().baseUrl, undefined)
  assert.equal(state().billingRegime, 'known_cloud')
})

test('external MCP accepts a post-only zero-cost card after a model-only tool switch', t => {
  const { base, input, hook, state } = fixture(t)
  append(input, usage(1, input.modelName, 200000))
  hook('PreInvocation', { invocationNum: 0, cost: paid })
  input.modelName = 'gpt-5.4'
  const toolCall = { name: 'mcp_data_lookup', id: 'switch' }
  hook('PreToolUse', { toolCall })
  writeFileSync(join(base, 'transcript_full.jsonl'), JSON.stringify({
    type: 'MCP_TOOL', step_index: 2, tool_call_id: toolCall.id, result: 'x'.repeat(1840 * 4) }))
  const result = hook('PostToolUse', { toolCall, stepIdx: 2, cost: free })
  const s = state()
  assert.deepEqual(s.cost, free)
  assert.equal(s.latestModel, 'gpt-5.4')
  assert.equal(s.hookModelName, undefined)
  assert.equal(s.occupancyValid, false)
  assert.equal(s.billingRegime, 'flat')
  assert.match(result.overwriteResult, /shadow:ingress:/)
  assert.equal(s.archivedOutputs, 1)
})

for (const event of ['PreInvocation', 'PreToolUse', 'PostToolUse']) {
  test('external MCP archives 1840 tokens with a zero-cost card only on ' + event, t => {
    const { base, input, hook, state } = fixture(t)
    input.modelName = 'gpt-5.4'
    const billing = name => name === event ? { cost: free } : {}
    append(input, usage(1, input.modelName, 200000))
    hook('PreInvocation', { invocationNum: 0, ...billing('PreInvocation') })
    const toolCall = { name: 'mcp_data_lookup', id: 'lookup' }
    hook('PreToolUse', { toolCall, ...billing('PreToolUse') })
    writeFileSync(join(base, 'transcript_full.jsonl'), JSON.stringify({
      type: 'MCP_TOOL', step_index: 2, tool_call_id: toolCall.id, result: 'x'.repeat(1840 * 4) }))
    const result = hook('PostToolUse', { toolCall, stepIdx: 2, ...billing('PostToolUse') })
    assert.equal(state().billingRegime, 'flat')
    assert.equal(state().thresholdTokens, 1812)
    assert.equal(state().pricingCliffTokens, undefined)
    assert.match(result.overwriteResult, /shadow:ingress:/)
    assert.equal(state().archivedOutputs, 1)
  })
}

test('external MCP merges a split zero-cost card, provider and endpoint across hooks', t => {
  const { base, input, hook, state } = fixture(t)
  input.modelName = 'gpt-5.4'
  append(input, usage(1, input.modelName, 200000, { cost: free }))
  hook('PreInvocation', { invocationNum: 0 })
  const toolCall = { name: 'mcp_data_lookup', id: 'split' }
  hook('PreToolUse', { toolCall, provider: 'openai' })
  writeFileSync(join(base, 'transcript_full.jsonl'), JSON.stringify({
    type: 'MCP_TOOL', step_index: 2, tool_call_id: toolCall.id, result: 'x'.repeat(1840 * 4) }))
  const result = hook('PostToolUse', { toolCall, stepIdx: 2, baseUrl: 'https://api.openai.com/v1' })
  const s = state()
  assert.equal(s.provider, 'openai')
  assert.equal(s.baseUrl, 'https://api.openai.com')
  assert.deepEqual(s.cost, free)
  assert.equal(s.billingRegime, 'flat')
  assert.deepEqual(s.priceRates, [10, 1, 25])
  assert.equal(s.pricingCliffTokens, undefined)
  assert.match(result.overwriteResult, /shadow:ingress:/)
  assert.equal(s.archivedOutputs, 1)
})

test('cache-equivalent costs and both ingress decisions are independent of rate units', () => {
  const measure = rates => ({
    compaction: computeFixedCompactionCost(rates, 1, 150000, 1000, 2000),
    rework: computeReworkCost(rates, 1, 150000, 1000),
    threshold: computeBashIngressThreshold(rates, 1, 150000, 10, 650),
    measured: shouldOffloadMeasuredIngress(rates, 1, 150000, 10, 1500, 300, 0.1, 12000, 190)
  })
  const reference = measure([1, 0.05, 5])
  assert.equal(reference.threshold, 1392)
  assert.equal(reference.measured, true)
  for (const [input, cacheRead, output] of [[1, 0, 5], [1e-8, 0, 5e-8], [1e-9, 0, 5e-9]]) {
    const s = { latestModel: 'unlisted', promptTokens: 150000, cost: { input, cacheRead, output } }
    const policy = economics(s, {})
    assert.equal(policy.thresholdTokens, 1392)
    assert.equal(mayOffload(s, card), true)
    assert.equal(worthOffloading(s, card), true)
    assert.deepEqual(measure(policy.priceRates), reference)
    assert.deepEqual(measure([input, cacheRead, output]), reference)
    assert.deepEqual(measure([input, input * 0.05, output]), reference)
  }
})

test('the host limit governs the warning, read protection and both L1 pressure checks', () => {
  const s = { latestModel: 'gemini-4-carbon', promptTokens: 186499 }
  const policy = economics(s, limits)
  assert.equal(policy.ceiling, 200000)
  assert.equal(policy.brakingMargin, 12000)
  assert.equal(policy.checkpointWarnTokens, 188000)
  assert.ok(policy.thresholdTokens > card.tokens)
  for (const check of [mayOffload, worthOffloading]) {
    assert.equal(check(s, card, limits), false)
    assert.equal(check({ ...s, promptTokens: 186500 }, card, limits), true)
    assert.equal(check({ ...s, promptTokens: 186500, occupancyValid: false }, card, limits), false)
    const read = { ...card, tokens: 3000, savedTokens: 2700 }
    assert.equal(check({ ...s, promptTokens: 129999 }, read, limits), false)
    assert.equal(check({ ...s, promptTokens: 130000 }, read, limits), true)
  }
  const early = { ...limits, AGY_LIVE_COMPACT_WARN_TOKENS: '1000' }
  assert.equal(economics(s, early).checkpointWarnTokens, 144000)
  assert.equal(mayOffload(s, card, early), false)
})

test('a verified checkpoint bounds the user limit until contradicted or superseded by the CLI', () => {
  const s = { latestModel: 'gpt-5.4', observedCeilingModel: 'gpt-5.4', observedCeiling: 180000,
    observedCeilingStep: 7, lastCheckpointStep: 7, modelStep: 8, promptTokens: 178000 }
  assert.equal(economics(s, {}).ceiling, 180000)
  assert.equal(economics(s, { AGY_LIVE_COMPACT_CEILING: '500K' }).ceiling, 180000)
  assert.equal(economics(s, { AGY_LIVE_COMPACT_CEILING: '150K' }).ceiling, 150000)
  assert.equal(economics(s, limits).ceiling, 200000)
  s.promptTokens = 180001
  assert.equal(economics(s, {}).ceiling, 240000)
  assert.equal(s.observedCeiling, undefined)
  assert.equal(economics(s, { AGY_LIVE_COMPACT_CEILING: '500K' }).ceiling, 500000)
})

test('raw window suffixes outrank normalized model families at cold start', () => {
  for (const [expected, models] of [
    [170000, ['claude-sonnet-4-6', 'auto', undefined, '', 'unknown', 'hy4', 'geminix', 'deepseeker']],
    [240000, ['vendor/GPT-6.3-ASTRA', 'gpt-5.4', 'gpt-4.1-mini', 'o3', 'o4-mini']],
    [108000, ['deepseek', 'DeepSeek/V4', 'deepseek-v4-flash', 'deepseek-chat', 'gpt-4o-mini']],
    [450000, ['gemini', 'Gemini_3', 'gemini/3', 'gemini-4-neon', 'gemini-2.5-pro', 'gemini-helium-high',
      'gemini-pro-orchestrator-neon']],
    [800000, ['vendor/Claude-sonnet-4-6[1M]', 'auto[1m]', 'gemini-4-neon[1m]']],
    [160000, ['gpt-5.4[200k]']], [217600, ['gpt-5.4[272K]']], [102400, ['custom[128k]']],
    [32000, ['small[16k]']]
  ]) {
    for (const latestModel of models) {
      assert.equal(resolveModelColdStartCeiling(latestModel, 0), expected, latestModel)
      assert.equal(economics({ latestModel }, {}).ceiling, expected, latestModel)
    }
  }
})

test('a 200K window caps the ratchet, warns at 199K and archives another 1500 tokens', { skip: win }, t => {
  const { input, hook, env, state } = fixture(t)
  input.modelName = 'gpt-5.4[200k]'
  append(input, usage(1, 'gpt-5.4', 199000))
  const notice = hook('PreInvocation', { invocationNum: 0 })
  assert.equal(state().ceiling, 200000)
  assert.equal(state().ratchetedCeiling, 200000)
  assert.equal(state().checkpointWarnTokens, 188000)
  assert.match(JSON.stringify(notice), /live_compact_notice/)
  writeFileSync(join(input.cwd, 'text'), 'x'.repeat(1500 * 4))
  const toolCall = tool('cat text')
  const wrapped = hook('PreToolUse', { toolCall }).overwrite.CommandLine
  const result = run('/bin/sh', ['-c', wrapped], { env })
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /shadow:ingress:/)
  assert.deepEqual(hook('PostToolUse', { toolCall }), { overwriteResult: result.stdout })
  assert.equal(state().archivedOutputs, 1)
})

for (const mode of ['rewrite', 'rename']) {
  test('same-length transcript ' + mode + ' warns immediately at 199K', t => {
    const { input, hook, state, env } = fixture(t)
    input.modelName = 'gpt-5.4'
    env.AGY_CLI_AUTO_COMPACT_OVERRIDE = '200K'
    append(input, usage(1, input.modelName, 120000))
    assert.deepEqual(hook('PreInvocation', { invocationNum: 0 }), {})
    const replacement = JSON.stringify(usage(2, input.modelName, 199000)) + '\n'
    assert.equal(Buffer.byteLength(replacement), state().transcriptOffset)
    const file = input.transcriptPath
    if (mode === 'rename') {
      writeFileSync(file + '.new', replacement)
      renameSync(file + '.new', file)
    } else writeFileSync(file, replacement)
    const notice = hook('PreInvocation', { invocationNum: 1 })
    const s = state()
    assert.equal(s.modelStep, 2)
    assert.equal(s.promptTokens, 199000)
    assert.equal(s.occupancyValid, true)
    assert.equal(s.ceiling, 200000)
    assert.match(JSON.stringify(notice), /live_compact_notice/)
    assert.match(JSON.stringify(notice), /199,000 tokens/)
    assert.deepEqual(hook('PreInvocation', { invocationNum: 2 }), {})
  })
}

const checkpoint2 = { step_index: 2, type: 'CHECKPOINT' }

test('a 2 MiB transcript takes one 256 KiB tail read even on replacement', t => {
  const { input } = fixture(t)
  const rows = [...Array(32).fill({ source: 'USER', text: 'x'.repeat(65536) }), usage(1, 'gpt-5.4', 199000)]
  const s = { latestModel: 'unknown', lastCheckpointStep: -1 }
  const read = fs.readSync
  const reads = []
  t.mock.method(fs, 'readSync', (...args) => {
    const n = read(...args)
    reads.push([args[4], args[3], n])
    return n
  })
  for (const mode of ['rewrite', 'unchanged', 'rename', 'path change']) {
    if (mode !== 'unchanged') replaceTranscript(input, mode, ...rows)
    const size = fs.statSync(input.transcriptPath).size
    assert.equal(size, 2098191)
    reads.length = 0
    const sample = scanTranscript(s, input.transcriptPath)
    assert.deepEqual(reads, [[size - 262144, 262144, 262144]], mode)
    assert.equal(sample.tailStart, size - TAIL)
    assert.deepEqual(sample.rows.map(row => row.step), [1])
    observeInvocation(s, sample, false)
    assert.equal(s.promptTokens, 199000)
  }
})

for (const legacy of [false, true]) {
  for (const mode of ['rewrite', 'rename', 'path change']) {
    test((legacy ? 'v0.2.5 upgrade' : 'current session') + ' corrected step 1 after ' + mode, t => {
      const f = fixture(t)
      const { input, hook, state } = f
      input.modelName = 'gpt-5.4'
      append(input, usage(1, input.modelName, 199000))
      hook('PreInvocation', { invocationNum: 0 })
      assert.equal(state().promptTokens, 199000)
      if (legacy) {
        // v0.2.5 saved the offset and step, but had no file identity or snapshot.
        update(f.root, input.conversationId, s => {
          delete s.transcriptSnapshot
          delete s.lastCheckpointNotifiedStep
        })
      }
      replaceTranscript(input, mode, usage(1, input.modelName, 120000), checkpoint2, usage(3, input.modelName, 8000))
      hook('PreInvocation', { invocationNum: 1 })
      assert.equal(state().observedCeiling, 120000)
      assertCorrected(f, 2)
    })
  }
}

function assertCorrected(f, invocationNum) {
  append(f.input, usage(4, 'gpt-5.4', 115000))
  const notice = f.hook('PreInvocation', { invocationNum })
  const s = f.state()
  assert.equal(s.ceiling, 120000)
  assert.equal(s.checkpointWarnTokens, 96000)
  assert.equal(s.compactions, 1)
  assert.match(JSON.stringify(notice), /live_compact_notice/)
  assertArchived(f, 5, 1500)
}

for (const visible of [true, false]) {
  test('273209-byte transcript with corrected step 1 ' + (visible ? 'inside' : 'outside') + ' the tail', t => {
    const f = fixture(t)
    const { input, hook, state } = f
    input.modelName = 'gpt-5.4'
    const pad = { source: 'USER', text: 'p'.repeat(134000) }
    const layout = n => {
      const row = { text: 'a'.repeat(5000), ...usage(1, input.modelName, n) }
      return visible ? [pad, row, pad] : [row, pad, pad]
    }
    for (const [invocationNum, row] of layout(199000).entries()) {
      append(input, row)
      hook('PreInvocation', { invocationNum })
    }
    assert.equal(state().transcriptOffset, 273209)
    replaceTranscript(input, 'rewrite', ...layout(120000), checkpoint2, usage(3, input.modelName, 8000))
    const bytes = readFileSync(input.transcriptPath)
    assert.equal(bytes.indexOf('120000') >= bytes.length - TAIL, visible)
    hook('PreInvocation', { invocationNum: 3 })
    assert.equal(state().promptTokens, 8000)
    if (visible) return assertCorrected(f, 4)
    // In R9 the only corrected digits are at byte 5102. No tail-only
    // reader can distinguish this from a different count at that offset.
    assert.equal(bytes.indexOf('120000'), 5102)
    assert.equal(state().observedCeiling, undefined)
    append(input, usage(4, input.modelName, 115000))
    const notice = hook('PreInvocation', { invocationNum: 4 })
    assert.equal(state().ceiling, 240000)
    assert.deepEqual(notice, {})
    assertInline(f, 5, 1500)
  })
}

test('same-length correction after checkpoint recovery warns once without repeating recovery', t => {
  const f = fixture(t)
  const { input, root, hook, state } = f
  input.modelName = 'gpt-5.4'
  context(root, input.conversationId, { action: 'checkpoint', summary: 'saved anchor' })
  const rows = count => [usage(1, input.modelName, count), checkpoint2,
    usage(3, input.modelName, 8000), usage(4, input.modelName, 115000)]
  append(input, ...rows(199000))
  assert.match(JSON.stringify(hook('PreInvocation', { invocationNum: 0 })), /penro_directory/)
  const before = state()
  assert.equal(before.ceiling, 199000)
  replaceTranscript(input, 'rewrite', ...rows(120000))
  assert.equal(fs.statSync(input.transcriptPath).size, before.transcriptOffset)
  assert.match(JSON.stringify(hook('PreInvocation', { invocationNum: 1 })), /live_compact_notice/)
  assert.equal(state().ceiling, 120000)
  assert.equal(state().checkpointWarnTokens, 96000)
  assert.equal(state().compactions, 1)
  assert.deepEqual(hook('PreInvocation', { invocationNum: 2 }), {})
  assertArchived(f, 5, 1500)
})

for (const mode of ['append', 'rename', 'path change']) {
  test('preserved checkpoint 2 delivers recovery then warning just once on ' + mode, t => {
    const f = fixture(t)
    f.env.AGY_CLI_AUTO_COMPACT_OVERRIDE = '200K'
    f.input.modelName = 'gpt-5.4'
    context(f.root, f.input.conversationId, { action: 'checkpoint', summary: 'saved anchor' })
    const rows = [usage(1, 'gpt-5.4', 150000), checkpoint2, usage(3, 'gpt-5.4', 8000)]
    append(f.input, ...rows)
    const notices = [f.hook('PreInvocation', { invocationNum: 0 })]
    for (const step of [4, 5, 6]) {
      const row = usage(step, 'gpt-5.4', 190000 + step * 1000)
      rows.push(row)
      if (mode === 'append') append(f.input, row)
      else replaceTranscript(f.input, mode, ...rows)
      notices.push(f.hook('PreInvocation', { invocationNum: step - 3 }))
    }
    assert.match(JSON.stringify(notices[0]), /penro_directory.*saved anchor/)
    assert.match(JSON.stringify(notices[1]), /live_compact_notice/)
    assert.deepEqual(notices.slice(2), [{}, {}])
    const s = f.state()
    assert.equal(s.compactions, 1)
    assert.equal(s.warnedAt, 2)
    assert.equal(s.promptTokens, 196000)
    assert.equal(s.checkpointWarnTokens, 176000)
    append(f.input, { type: 'CHECKPOINT', step_index: 7 })
    assert.match(JSON.stringify(f.hook('PreInvocation', { invocationNum: 4 })), /penro_directory/)
    assert.equal(f.state().compactions, 2)
  })
}

test('checkpoint replay rebuilds experimental intervals without repeating delivery or feedback', t => {
  const { root, env, input, hook, state } = fixture(t)
  env.AGY_LIVE_COMPACT_PRESET = 'experimental'
  input.modelName = 'gpt-5.4'
  context(root, input.conversationId, { action: 'checkpoint', summary: 'saved anchor' })
  const rows = [usage(1, input.modelName, 150000), checkpoint2, usage(3, input.modelName, 8000)]
  append(input, ...rows)
  assert.match(JSON.stringify(hook('PreInvocation', { invocationNum: 0 })), /penro_directory/)
  const initial = state().estimators
  assert.equal(initial.doneCompactions, 1)
  assert.equal(initial.carrySteps, 7.3)
  for (const empty of [false, true]) {
    if (empty) {
      writeFileSync(input.transcriptPath, '')
      assert.deepEqual(hook('PreInvocation', { invocationNum: 2 }), {})
    }
    replaceTranscript(input, 'rename', ...rows, usage(4, input.modelName, 9000))
    assert.deepEqual(hook('PreInvocation', { invocationNum: empty ? 3 : 1 }), {})
    const s = state()
    assert.equal(s.compactions, 1)
    assert.equal(s.estimators.doneCompactions, initial.doneCompactions)
    assert.equal(s.estimators.carrySteps, initial.carrySteps)
    assert.equal(s.estimators.intervalSteps, 2)
  }
})

for (const mode of ['rewrite', 'rename', 'path change']) {
  test('same-model ' + mode + ' drops missing billing evidence and honors explicit selections', t => {
    const f = fixture(t)
    f.input.modelName = 'gpt-5.4'
    append(f.input, usage(1, f.input.modelName, 199000, ollama))
    f.hook('PreInvocation', { invocationNum: 0 })
    assert.equal(f.state().billingRegime, 'local')
    replaceTranscript(f.input, mode, usage(1, f.input.modelName, 200000))
    f.hook('PreInvocation', { invocationNum: 1 })
    const s = f.state()
    assert.equal(s.billingRegime, 'known_cloud')
    assert.equal(s.thresholdTokens, 1873)
    for (const key of ['cost', 'provider', 'baseUrl']) assert.equal(s[key], undefined, key)
    assertInline(f, 2, 1840)
    replaceTranscript(f.input, mode, usage(1, f.input.modelName, 200000, cloud))
    f.hook('PreInvocation', { invocationNum: 2, provider: 'ollama' })
    assert.equal(f.state().provider, 'ollama')
    assert.equal(f.state().billingRegime, 'local')
    assert.equal(f.state().cost, undefined)
    f.env.AGY_LIVE_COMPACT_BILLING_MODE = 'flat'
    replaceTranscript(f.input, mode, usage(1, f.input.modelName, 200000))
    f.hook('PreInvocation', { invocationNum: 3 })
    assert.equal(f.state().billingRegime, 'flat')
  })
}

for (const mode of ['append', 'rename', 'path change']) {
  test('rejected usage stays rejected after a model switch and ' + mode, t => {
    const f = fixture(t)
    Object.assign(f.env, limits)
    f.input.modelName = 'claude-sonnet-4-6'
    const previous = usage(1, 'gpt-5.4', 199000)
    append(f.input, previous)
    assert.deepEqual(f.hook('PreInvocation', { invocationNum: 0 }), {})
    f.input.modelName = 'gpt-5.4'
    assert.deepEqual(f.hook('PreInvocation', { invocationNum: 1 }), {})
    assert.equal(f.state().modelSwitchStep, 1)
    if (mode !== 'append') replaceTranscript(f.input, mode, previous)
    assert.deepEqual(f.hook('PreInvocation', { invocationNum: 2 }), {})
    assert.equal(f.state().modelSwitchStep, 1)
    assert.equal(f.state().occupancyValid, false)
    assertInline(f, 2, 1500)
    append(f.input, usage(3, f.input.modelName, 199000))
    const notice = f.hook('PreInvocation', { invocationNum: 3 })
    assertPressure(f.state(), notice, 199000, 200000)
  })
}

for (const mode of ['append', 'rename', 'path change', 'tail slide']) {
  for (const [label, host, previous, regime] of [
    ['Ollama', ollama, undefined, 'local'],
    ['zero cost', { cost: free }, undefined, 'flat'],
    ['OpenAI over earlier Ollama', { provider: 'openai' }, ollama, 'known_cloud']
  ]) {
    test('host billing keeps ' + label + ' on ' + mode, t => {
      const f = fixture(t)
      f.input.modelName = 'gpt-5.4'
      const first = usage(1, f.input.modelName, 200000, previous)
      const next = usage(2, f.input.modelName, 200000)
      append(f.input, first)
      const size = () => fs.statSync(f.input.transcriptPath).size
      if (mode === 'tail slide') {
        fs.appendFileSync(f.input.transcriptPath, ' '.repeat(262128 - size()) + '\n')
        assert.equal(size(), 262129)
      }
      f.hook('PreInvocation', { invocationNum: 0 })
      if (previous) assert.equal(f.state().billingRegime, 'local')
      f.hook('PreInvocation', { invocationNum: 1, ...host })
      assert.equal(f.state().billingRegime, regime)
      if (mode === 'append' || mode === 'tail slide') append(f.input, next)
      else replaceTranscript(f.input, mode, first, next)
      if (mode === 'tail slide') assert.equal(size(), 262272)
      f.hook('PreInvocation', { invocationNum: 2 })
      const s = f.state()
      assert.equal(s.modelStep, 2)
      assert.equal(s.billingRegime, regime)
      for (const key of ['provider', 'baseUrl', 'cost']) assert.deepEqual(s[key], host[key], key)
      if (regime === 'known_cloud') {
        assert.equal(s.thresholdTokens, 1873)
        assertInline(f, 3, 1840)
      } else {
        assert.equal(s.thresholdTokens, 1812)
        assertArchived(f, 3, 1840)
      }
    })
  }
}

test('only newer transcript billing can override a host card, and only while present', t => {
  const f = fixture(t)
  f.input.modelName = 'gpt-5.4'
  const first = usage(1, f.input.modelName, 200000, cloud)
  append(f.input, first)
  f.hook('PreInvocation', { invocationNum: 0 })
  f.hook('SessionStart', ollama)
  const next = usage(2, f.input.modelName, 200000, cloud)
  append(f.input, next)
  f.hook('PreInvocation', { invocationNum: 1 })
  assert.equal(f.state().billingRegime, 'known_cloud')
  replaceTranscript(f.input, 'rename', first, next)
  f.hook('PreInvocation', { invocationNum: 2 })
  assert.equal(f.state().billingRegime, 'known_cloud')
  replaceTranscript(f.input, 'path change', first, usage(2, f.input.modelName, 200000))
  f.hook('PreInvocation', { invocationNum: 3 })
  const s = f.state()
  assert.equal(s.billingRegime, 'local')
  assert.deepEqual(s.cost, free)
  assert.equal(s.baseUrl, ollama.baseUrl)
  assertArchived(f, 3, 1840)
})

test('reselecting a host provider after a transcript override keeps its own endpoint and price', t => {
  const f = fixture(t)
  f.input.modelName = 'gpt-5.4'
  const first = usage(1, f.input.modelName, 200000)
  const next = usage(2, f.input.modelName, 200000, cloud)
  append(f.input, first)
  f.hook('PreInvocation', { invocationNum: 0, ...ollama })
  append(f.input, next)
  f.hook('PreInvocation', { invocationNum: 1 })
  assert.equal(f.state().billingRegime, 'known_cloud')
  f.hook('PreInvocation', { invocationNum: 2, provider: 'ollama' })
  assert.deepEqual(f.state().cost, free)
  replaceTranscript(f.input, 'rename', first, next)
  f.hook('PreInvocation', { invocationNum: 3 })
  const s = f.state()
  assert.equal(s.billingRegime, 'local')
  assert.deepEqual(s.cost, free)
  assert.equal(s.baseUrl, ollama.baseUrl)
  assertArchived(f, 3, 1840)
})

test('replay retains split tool billing without promoting the old transcript endpoint', t => {
  const f = fixture(t)
  f.input.modelName = 'gpt-5.4'
  append(f.input, usage(1, f.input.modelName, 200000, cloud))
  f.hook('PreInvocation', { invocationNum: 0 })
  const toolCall = { name: 'mcp_lookup', id: 'split' }
  f.hook('PreToolUse', { toolCall, provider: 'openai' })
  completeMcp(f, { toolCall, cost: free }, 2, 10)
  assert.equal(f.state().baseUrl, cloud.baseUrl)
  replaceTranscript(f.input, 'rename', usage(1, f.input.modelName, 200000))
  f.hook('PreInvocation', { invocationNum: 1 })
  const s = f.state()
  assert.equal(s.provider, 'openai')
  assert.deepEqual(s.cost, free)
  assert.equal(s.baseUrl, undefined)
  assert.equal(s.billingRegime, 'flat')
  assertArchived(f, 3, 1840)
})

test('auto drops a host-supplied Claude card when only bare GPT remains in the replacement', t => {
  const f = fixture(t)
  f.input.modelName = 'auto'
  append(f.input, usage(1, 'claude-sonnet-4-6', 8000))
  f.hook('PreInvocation', { invocationNum: 0, ...ollama })
  assert.equal(f.state().billingRegime, 'local')
  replaceTranscript(f.input, 'rename', usage(2, 'gpt-5.4', 200000))
  f.hook('PreInvocation', { invocationNum: 1 })
  const s = f.state()
  assert.equal(s.billingRegime, 'known_cloud')
  assert.equal(s.thresholdTokens, 1873)
  assert.equal(s.hostBilling, undefined)
  assertInline(f, 3, 1840)
})

for (const mode of ['fresh', 'append', 'rewrite', 'rename', 'path change']) {
  test('auto switches from Claude on Ollama to bare GPT billing on ' + mode, t => {
    const f = fixture(t)
    f.input.modelName = 'auto'
    if (mode !== 'fresh') {
      append(f.input, usage(1, 'claude-sonnet-4-6', 8000, ollama))
      f.hook('PreInvocation', { invocationNum: 0 })
      assert.equal(f.state().billingRegime, 'local')
    }
    const next = usage(2, 'gpt-5.4', 200000)
    if (mode === 'append' || mode === 'fresh') append(f.input, next)
    else replaceTranscript(f.input, mode, next)
    f.hook('PreInvocation', { invocationNum: 1 })
    const s = f.state()
    assert.equal(s.latestModel, 'gpt-5.4')
    assert.equal(s.billingRegime, 'known_cloud')
    assert.equal(s.thresholdTokens, 1873)
    for (const key of ['cost', 'provider', 'baseUrl']) assert.equal(s[key], undefined, key)
    assertInline(f, 3, 1840)
  })
}

for (const mode of ['rewrite', 'path change', 'shrink', 'append']) {
  test('transcript ' + mode + ' delivers checkpoint 2 recovery exactly once', t => {
    const { input, hook, root, state } = fixture(t)
    input.modelName = 'gpt-5.4'
    append(input, usage(1, input.modelName, 120000))
    if (mode === 'shrink') append(input, { source: 'USER', text: 'x'.repeat(256) })
    hook('PreInvocation', { invocationNum: 0 })
    context(root, input.conversationId, { action: 'checkpoint', summary: 'saved anchor' })
    if (mode === 'path change') input.transcriptPath += '.new'
    if (mode !== 'append') writeFileSync(input.transcriptPath, '')
    append(input, { type: 'CHECKPOINT', step_index: 2 }, usage(3, input.modelName, 8000))
    const recovery = hook('PreInvocation', { invocationNum: 1 })
    assert.match(JSON.stringify(recovery), /<penro_directory>.*saved anchor/)
    assert.equal(state().lastCheckpointStep, 2)
    assert.equal(state().promptTokens, 8000)
    assert.deepEqual(hook('PreInvocation', { invocationNum: 2 }), {})
    assert.equal(state().compactions, 1)
  })
}

// Enumerate every placement of hook boundaries, starting with one hook per row.
function* partitions(n) {
  if (!n) yield []
  for (let i = 1; i <= n; i++) {
    for (const rest of partitions(n - i)) yield [i, ...rest]
  }
}

function replayPartitions(t, host, rows, verify, billing = {}) {
  let reference
  for (const batches of partitions(rows.length)) {
    const f = fixture(t)
    f.input.modelName = host
    let offset = 0, notice
    for (const [invocationNum, count] of batches.entries()) {
      append(f.input, ...rows.slice(offset, offset + count))
      offset += count
      notice = f.hook('PreInvocation', { invocationNum, ...billing })
    }
    const s = f.state()
    // Only clock time and the number of hook calls depend on partitioning.
    const { calls, createdAt, updatedAt, ...saved } = s
    const result = { saved, notice }
    reference ??= result
    assert.deepEqual(result, reference, host + ' batches ' + batches.join('+'))
    verify(f, s, notice)
  }
}

for (const host of ['auto', 'gpt-5.4[200k]']) {
  test('all scan partitions preserve checkpoint calibration across a bare alias on ' + host, t => {
    const rows = [usage(1, 'gpt-5.4[200k]', 150000), { type: 'CHECKPOINT', step_index: 2 },
      usage(3, 'gpt-5.4', 8000), usage(4, 'gpt-5.4[200k]', 140000)]
    replayPartitions(t, host, rows, (f, s, notice) => {
      assert.equal(s.observedCeiling, 150000)
      assert.equal(s.compactions, 1)
      assert.equal(s.ratchetedCeiling, undefined)
      assertPressure(s, notice, 140000, 150000)
      assertArchived(f, 5, 1500)
    })
  })
}

test('all scan partitions retire obsolete peaks on an automatic model round trip', t => {
  const rows = [usage(1, 'gpt-5.4[200k]', 149000), usage(2, 'claude-sonnet-4-6', 8000),
    usage(3, 'gpt-5.4[200k]', 8000), usage(4, 'gpt-5.4[200k]', 140000)]
  replayPartitions(t, 'auto', rows, (f, s, notice) => {
    assert.equal(s.ratchetedCeiling, undefined)
    assert.equal(s.ceiling, 160000)
    assert.equal(s.checkpointWarnTokens, 136000)
    assert.match(JSON.stringify(notice), /live_compact_notice/)
    assertArchived(f, 5, 1500)
  })
})

test('all scan partitions merge a zero card and a later provider', t => {
  const rows = [usage(1, 'gpt-5.4', 200000, { cost: free }), usage(2, 'gpt-5.4', 200000, { provider: 'openai' })]
  replayPartitions(t, 'gpt-5.4', rows, (f, s) => {
    assert.deepEqual(s.cost, free)
    assert.equal(s.provider, 'openai')
    assert.equal(s.billingRegime, 'flat')
    assert.equal(s.thresholdTokens, 1812)
    assertArchived(f, 3, 1840)
  })
})

test('all scan partitions apply the host endpoint before merging the next card', t => {
  const rows = [usage(1, 'gpt-5.4', 200000, { baseUrl: 'https://former.example.org', cost: paid }),
    usage(2, 'gpt-5.4', 200000, { cost: free })]
  const baseUrl = 'https://api.openai.com'
  replayPartitions(t, 'gpt-5.4', rows, (f, s) => {
    assert.equal(s.baseUrl, baseUrl)
    assert.deepEqual(s.cost, free)
    assert.equal(s.billingRegime, 'flat')
    assert.equal(s.thresholdTokens, 1812)
    assertArchived(f, 3, 1840)
  }, { baseUrl })
})

test('a rejected transcript provider cannot remove a prior compatible card', t => {
  const rows = [usage(1, 'gpt-5.4', 198000, { cost: free }),
    usage(2, 'gpt-5.4', 200000, { provider: 'ollama', cost: paid })]
  for (const host of ['auto', 'gpt-5.4']) {
    replayPartitions(t, host, rows, (f, s) => {
      assert.equal(s.promptTokens, 200000)
      assert.equal(s.provider, 'openai')
      assert.deepEqual(s.cost, free)
      assert.equal(s.billingRegime, 'flat')
      assertArchived(f, 3, 1840)
    }, { provider: 'openai' })
  }
})

test('transcript provider prefix and explicit field agree under a bare host', t => {
  for (const row of [usage(1, 'ollama/gpt-5.4', 200000), usage(1, 'gpt-5.4', 200000, { provider: 'ollama' })]) {
    const f = fixture(t)
    f.input.modelName = 'gpt-5.4'
    append(f.input, row)
    f.hook('PreInvocation', { invocationNum: 0 })
    const s = f.state()
    assert.equal(s.latestModel, 'gpt-5.4')
    assert.equal(s.provider, 'ollama')
    assert.equal(s.billingRegime, 'local')
    assert.equal(s.thresholdTokens, 1812)
    assertArchived(f, 2, 1840)
  }
})

for (const batches of partitions(3)) {
  test('transcript window switch preserves pressure with batch sizes ' + batches.join('+'), t => {
    const f = fixture(t)
    f.input.modelName = 'auto'
    const rows = [usage(1, 'gpt-5.4[1m]', 550000), usage(2, 'gpt-5.4[200k]', 8000),
      usage(3, 'gpt-5.4[200k]', 140000)]
    let notice
    for (const [invocationNum, count] of batches.entries()) {
      append(f.input, ...rows.splice(0, count))
      notice = f.hook('PreInvocation', { invocationNum })
    }
    const s = f.state()
    assert.equal(s.promptTokens, 140000)
    assert.equal(s.ceiling, 160000)
    assert.equal(s.ratchetedCeiling, undefined)
    assert.equal(s.checkpointWarnTokens, 136000)
    assert.match(JSON.stringify(notice), /live_compact_notice/)
    const call = { modelName: 'gpt-5.4', toolCall: { name: 'mcp_lookup', id: 'window' } }
    f.hook('PreToolUse', call)
    assert.match(completeMcp(f, call, 4, 1500).overwriteResult, /shadow:ingress:/)
    assert.equal(f.state().archivedOutputs, 1)
  })
}

test('a batch returning to a prior window retires its saved ratchet and earlier peaks', t => {
  const { input, hook, state } = fixture(t)
  input.modelName = 'gpt-5.4'
  append(input, usage(1, 'gpt-5.4[200k]', 149000))
  hook('PreInvocation', { invocationNum: 0 })
  assert.equal(state().ratchetedCeiling, 198667)
  append(input, usage(2, 'gpt-5.4[200k]', 199000), usage(3, 'gpt-5.4[1m]', 550000),
    usage(4, 'gpt-5.4[200k]', 8000))
  hook('PreInvocation', { invocationNum: 1 })
  assert.equal(state().ratchetedCeiling, undefined)
  assert.equal(state().ceiling, 160000)
})

test('a checkpoint calibrates only its own window regardless of scan boundaries', t => {
  for (const [suffix, expected] of [['[1m]', 160000], ['[200k]', 150000], ['', 150000]]) {
    for (const split of [false, true]) {
      const { input, hook, state } = fixture(t)
      input.modelName = 'auto'
      append(input, usage(1, 'gpt-5.4' + suffix, 150000), { type: 'CHECKPOINT', step_index: 2 })
      if (split) hook('PreInvocation', { invocationNum: 0 })
      append(input, usage(3, 'gpt-5.4[200k]', 8000))
      hook('PreInvocation', { invocationNum: 1 })
      assert.equal(state().ceiling, expected, JSON.stringify({ suffix, split }))
    }
  }
})

test('a tool switch flushes a replaced transcript and leaves checkpoint recovery for the next invocation', t => {
  const { input, hook, root, state } = fixture(t)
  input.modelName = 'auto[200k]'
  append(input, usage(9, 'gpt-5.4', 199000))
  hook('PreInvocation', { invocationNum: 0 })
  context(root, input.conversationId, { action: 'checkpoint', summary: 'retained anchor' })
  writeFileSync(input.transcriptPath, '')
  append(input, { source: 'USER', text: 'x'.repeat(300000) },
    usage(1, 'gpt-5.4', 120000), checkpoint2, usage(3, 'gpt-5.4', 8000))
  input.modelName = 'auto[1m]'
  hook('PreToolUse', { toolCall: { name: 'mcp_lookup', id: 'switch' } })
  const s = state()
  assert.equal(s.lastCheckpointStep, 2)
  assert.equal(s.windowSwitchStep, 3)
  assert.equal(s.promptTokens, 8000)
  assert.equal(s.ceiling, 800000)
  assert.match(JSON.stringify(hook('PreInvocation', { invocationNum: 1 })), /penro_directory.*retained anchor/)
  assert.deepEqual(hook('PreInvocation', { invocationNum: 2 }), {})
  assert.equal(state().compactions, 1)
})

test('a tool switch cannot infer a checkpoint outside the tail of a replacement', t => {
  const { input, hook, root, state } = fixture(t)
  input.modelName = 'auto[200k]'
  append(input, usage(9, 'gpt-5.4', 199000))
  hook('PreInvocation', { invocationNum: 0 })
  context(root, input.conversationId, { action: 'checkpoint', summary: 'retained anchor' })
  replaceTranscript(input, 'rewrite', usage(1, 'gpt-5.4', 120000), checkpoint2,
    { source: 'USER', text: 'x'.repeat(300000) }, usage(3, 'gpt-5.4', 8000))
  input.modelName = 'auto[1m]'
  hook('PreToolUse', { toolCall: { name: 'mcp_lookup', id: 'switch' } })
  const s = state()
  assert.equal(s.lastCheckpointStep, -1)
  assert.equal(s.windowSwitchStep, 3)
  assert.equal(s.promptTokens, 8000)
  assert.equal(s.ceiling, 800000)
  assert.deepEqual(hook('PreInvocation', { invocationNum: 1 }), {})
  assert.equal(state().compactions, 0)
})

for (const selector of ['gpt-5.4', 'auto']) {
  for (const [event, extra] of [
    ['PreInvocation', { invocationNum: 1 }], ['SessionStart', {}],
    ['PreToolUse', { toolCall: { name: 'mcp_lookup', id: 'switch' } }],
    ['PreToolUse', { toolCall: tool('echo switch') }]
  ]) {
    const entry = extra.toolCall ? event + ' ' + extra.toolCall.name : event
    for (const mode of ['append', 'rename', 'path change']) {
      test(selector + ' ignores the 1M peak after a 200K switch at ' + entry + ' then ' + mode, t => {
        const f = fixture(t)
        f.input.modelName = selector + '[1m]'
        const previous = [usage(1, 'gpt-5.4', 550000), usage(2, 'gpt-5.4', 8000)]
        append(f.input, ...previous)
        f.hook('PreInvocation', { invocationNum: 0 })
        f.input.modelName = selector + '[200k]'
        f.hook(event, extra)
        assert.equal(f.state().windowSwitchStep, 2)
        const next = usage(3, 'gpt-5.4', 140000)
        if (mode === 'append') append(f.input, next)
        else replaceTranscript(f.input, mode, ...previous, next)
        const notice = f.hook('PreInvocation', { invocationNum: 2 })
        const s = f.state()
        assert.equal(s.ratchetedCeiling, undefined)
        assert.equal(s.observedCeiling, undefined)
        assert.equal(s.ceiling, 160000)
        assert.equal(s.checkpointWarnTokens, 136000)
        assert.match(JSON.stringify(notice), /live_compact_notice/)
        assertArchived(f, 4, 1500)
      })

      test(selector + ' unread 150K prompt before 1M switch at ' + entry + ' then ' + mode, t => {
        const f = fixture(t)
        f.input.modelName = selector + '[200k]'
        f.hook('PreInvocation', { invocationNum: 0 })
        const prompt = usage(1, 'gpt-5.4', 150000)
        append(f.input, prompt)
        f.input.modelName = selector + '[1m]'
        f.hook(event, extra)
        const boundary = f.state()
        assert.equal(boundary.promptTokens, 150000)
        assert.equal(boundary.modelStep, 1)
        assert.equal(boundary.windowSwitchStep, 1)
        const next = usage(3, 'gpt-5.4', 8000)
        if (mode === 'append') append(f.input, checkpoint2, next)
        else replaceTranscript(f.input, mode, prompt, checkpoint2, next)
        assert.deepEqual(f.hook('PreInvocation', { invocationNum: 2 }), {})
        append(f.input, usage(4, 'gpt-5.4', 140000))
        assert.deepEqual(f.hook('PreInvocation', { invocationNum: 3 }), {})
        const s = f.state()
        assert.equal(s.compactions, 1)
        assert.equal(s.explicitModelWindow, 1000000)
        assert.equal(s.observedCeiling, undefined)
        assert.equal(s.ceiling, 800000)
        assert.equal(s.checkpointWarnTokens, 776000)
        assertInline(f, 5, 1500)
      })
    }
  }
}

for (const selector of ['gpt-5.4', 'auto']) {
  test(selector + ' selector switch never calibrates 1M from the previous 200K prompt', t => {
    for (const timing of ['before', 'batched', 'unread prompt', 'after']) {
      const f = fixture(t)
      const checkpoint = { type: 'CHECKPOINT', step_index: 2 }
      f.input.modelName = selector + '[200k]'
      const prompt = usage(1, 'gpt-5.4', 150000)
      if (timing !== 'unread prompt') append(f.input, prompt)
      f.hook('PreInvocation', { invocationNum: 0 })
      if (timing === 'before') {
        append(f.input, checkpoint)
        f.hook('PreInvocation', { invocationNum: 1 })
        assert.equal(f.state().observedCeiling, 150000)
      }
      f.input.modelName = selector + '[1m]'
      if (timing === 'after') f.hook('PreInvocation', { invocationNum: 1 })
      if (timing === 'unread prompt') append(f.input, prompt)
      if (timing !== 'before') append(f.input, checkpoint)
      append(f.input, usage(3, 'gpt-5.4', 8000))
      assert.deepEqual(f.hook('PreInvocation', { invocationNum: 2 }), {})
      append(f.input, usage(4, 'gpt-5.4', 140000))
      const notice = f.hook('PreInvocation', { invocationNum: 3 })
      const s = f.state()
      assert.equal(s.compactions, 1)
      assert.equal(s.observedCeiling, undefined, timing)
      assert.equal(s.ceiling, 800000, timing)
      assert.equal(s.checkpointWarnTokens, 776000, timing)
      assert.deepEqual(notice, {})
      const call = { modelName: 'gpt-5.4', toolCall: { name: 'mcp_lookup', id: 'probe' } }
      f.hook('PreToolUse', call)
      assert.deepEqual(completeMcp(f, call, 5, 1500), {})
      assert.equal(f.state().archivedOutputs, 0)
      append(f.input, { type: 'CHECKPOINT', step_index: 6 })
      f.hook('PreInvocation', { invocationNum: 4 })
      assert.equal(f.state().observedCeiling, 140000, timing)
    }
  })
}

test('changing a declared window drops the old calibration and high water mark without losing usage', t => {
  const { input, hook, state } = fixture(t)
  input.modelName = 'gpt-5.4[1m]'
  append(input, usage(1, 'gpt-5.4', 550000), { type: 'CHECKPOINT', step_index: 2 }, usage(3, 'gpt-5.4', 8000))
  hook('PreInvocation', { invocationNum: 0 })
  assert.equal(state().observedCeiling, 550000)
  input.modelName = 'gpt-5.4[200k]'
  hook('PreInvocation', { invocationNum: 1 })
  assert.equal(state().observedCeiling, undefined)
  assert.equal(state().observedCeilingModel, undefined)
  assert.equal(state().observedCeilingStep, undefined)
  assert.equal(state().ceiling, 160000)
  assert.equal(state().occupancyValid, true)
  append(input, usage(4, 'gpt-5.4', 147000), usage(5, 'gpt-5.4', 8000))
  hook('PreInvocation', { invocationNum: 2 })
  assert.equal(state().ratchetedCeiling, 196000)
  hook('PreInvocation', { invocationNum: 3, modelName: 'gpt-5.4[180k]' })
  assert.equal(state().ratchetedCeiling, undefined)
  assert.equal(state().ceiling, 144000)
})

test('a saved overestimate cannot bypass the window on a smaller prompt or an automatic selector', () => {
  for (const model of [{ latestModel: 'gpt-5.4[200k]' }, { latestModel: 'gpt-5.4', explicitModelWindow: 200000 }]) {
    const s = { ...model, ratchetedCeiling: 265334, promptTokens: 8000 }
    assert.ok(economics(s, {}).ceiling <= 200000)
    assert.ok(s.ratchetedCeiling === undefined || s.ratchetedCeiling <= 200000)
  }
  assert.equal(resolveModelColdStartCeiling('auto[1m]', 990000), 800000)
})

test('hook model families and anonymous window tags survive session reload and automatic selection', t => {
  for (const [modelName, expected] of [
    ['gemini-3-pro', 450000], ['vendor/Gemini-3.1-pro-preview', 450000], ['deepseek', 108000],
    ['auto[1m]', 800000], ['unknown[200K]', 160000]
  ]) {
    const { input, hook, state } = fixture(t)
    input.modelName = modelName
    hook('SessionStart')
    assert.equal(state().ceiling, expected, modelName)
    const selected = modelName.includes('[') ? 'gpt-5.4' : modelName
    append(input, usage(1, selected, 15000))
    hook('PreInvocation', { invocationNum: 0 })
    assert.equal(state().ceiling, expected, modelName)
    assert.equal(state().latestModel, selected)
    assert.equal(state().occupancyValid, true)
    hook('PreInvocation', { invocationNum: 1, modelName: 'claude-test' })
    assert.equal(state().ceiling, 170000)
  }
})

test('the cold-start high water mark survives a dip and resets at a native checkpoint', t => {
  const { input, hook, state } = fixture(t)
  input.modelName = 'claude-test'
  const invoke = (...rows) => {
    append(input, ...rows)
    hook('PreInvocation', { invocationNum: 1 })
    return state()
  }
  assert.equal(invoke(usage(1, input.modelName, 169000)).ceiling, 225334)
  const dipped = invoke(usage(2, input.modelName, 152999))
  assert.equal(dipped.ceiling, 225334)
  assert.equal(dipped.ratchetedCeiling, 225334)
  assert.equal(dipped.checkpointWarnTokens, 225334 - dipped.brakingMargin)
  const calibrated = invoke({ type: 'CHECKPOINT', step_index: 3 }, usage(4, input.modelName, 8000))
  assert.equal(calibrated.ratchetedCeiling, undefined)
  assert.equal(calibrated.ceiling, 152999)
  const reset = invoke({ type: 'CHECKPOINT', step_index: 5 }, usage(6, input.modelName, 7000))
  assert.equal(reset.observedCeiling, undefined)
  assert.equal(reset.ceiling, 170000)
})

test('a live Gemini prompt invalidates a smaller checkpoint and ratchets on the same invocation', t => {
  const { input, hook, state } = fixture(t)
  const name = 'gemini-4-neon-xhigh'
  input.modelName = name
  append(input, usage(1, name, 258000), { type: 'CHECKPOINT', step_index: 2 }, usage(3, name, 8000))
  hook('PreInvocation', { invocationNum: 0 })
  assert.equal(state().ceiling, 258000)
  append(input, usage(4, name, 509467))
  hook('PreInvocation', { invocationNum: 1 })
  assert.equal(state().observedCeiling, undefined)
  assert.equal(state().ceiling, 679290)
  assert.equal(state().ratchetedCeiling, 679290)
  append(input, usage(5, name, 100000))
  hook('PreInvocation', { invocationNum: 2 })
  assert.equal(state().ceiling, 679290)
  append(input, usage(6, name, 570000), usage(7, name, 90000))
  hook('PreInvocation', { invocationNum: 3 })
  assert.equal(state().promptTokens, 90000)
  assert.equal(state().ceiling, 760000)
  hook('SessionStart', { modelName: 'deepseek' })
  assert.equal(state().ratchetedCeiling, undefined)
  assert.equal(state().ceiling, 108000)
})

test('automatic model switches reset both billing and the cold-start ceiling', t => {
  const { input, hook, state } = fixture(t)
  input.modelName = 'auto'
  append(input, usage(1, 'claude-test', 169000, { provider_id: 'ollama' }))
  hook('PreInvocation', { invocationNum: 0 })
  assert.equal(state().billingRegime, 'local')
  assert.equal(state().ceiling, 225334)
  append(input, usage(2, 'deepseek-chat', 7000))
  hook('PreInvocation', { invocationNum: 1 })
  assert.equal(state().provider, undefined)
  assert.equal(state().billingRegime, 'known_cloud')
  assert.equal(state().ceiling, 108000)
})

test('only fresh, uncalibrated occupancy above 90% raises the model estimate', () => {
  const ceiling = (latestModel, promptTokens, extra = {}) => economics({ latestModel, promptTokens, ...extra }, {}).ceiling
  assert.equal(ceiling('auto', 153000), 170000)
  assert.equal(ceiling('auto', 153001), 204002)
  assert.equal(ceiling('auto', 400000), 450000)
  assert.equal(ceiling('deepseek-chat', 120000), 160000)
  assert.equal(ceiling('gpt-5.4', 220000), 293334)
  assert.equal(ceiling('gemini-4-neon', 405000), 450000)
  assert.equal(ceiling('gemini-4-neon', 450000), 600000)
  assert.equal(ceiling('gemini-4-neon', 700000), 800000)
  assert.equal(ceiling('claude-test[1m]', 780000), 800000)
  assert.equal(ceiling('auto', 400000, { occupancyValid: false }), 170000)
  assert.equal(ceiling('auto', 400000, { lastCheckpointStep: 9, modelStep: 8 }), 170000)
})

test('catalog, family and unlisted cloud priors remain distinct and safe to reuse', () => {
  assert.ok(Object.isFrozen(LOCAL_COMPUTE_RATES))
  assert.ok(Object.isFrozen(UNLISTED_CLOUD_RATES))
  assert.deepEqual(LOCAL_COMPUTE_RATES, [10, 1, 25])
  assert.deepEqual(UNLISTED_CLOUD_RATES, [1, 0.05, 5])
  for (const [model, expected, regime] of [
    ['vendor/GPT-6.3-ASTRA-2026-12-01[1m]', [8, 0.4, 40], 'known_cloud'],
    ['gpt-unlisted', [10, 1, 50], 'known_cloud'],
    ['deepseek-v4-flash', [0.15, 0.003, 0.6], 'known_cloud'],
    ['hy4', [1, 0.05, 5], 'unlisted_cloud'],
    ['unknown', [1, 0.05, 5], 'unlisted_cloud']
  ]) {
    assert.equal(resolveBillingRegime({ model }), regime)
    const rates = resolvePriceRates(model)
    assert.deepEqual(rates, expected)
    rates[0] = 123
    assert.deepEqual(resolvePriceRates(model), expected)
  }
})

test('direct zero rate triples give finite local costs and identical ingress decisions', () => {
  const zero = Object.freeze([0, 0, 0])
  const costs = rates => [
    computeFixedCompactionCost(rates, 1, 150000, 1000, 2000),
    computeReworkCost(rates, 1, 150000, 1000),
    computeBashIngressThreshold(rates, 1, 150000, 10, 650)
  ]
  assert.ok(costs(zero).every(Number.isFinite))
  assert.deepEqual(costs(zero), costs(LOCAL_COMPUTE_RATES))
  const measured = rates => shouldOffloadMeasuredIngress(rates, 1, 150000, 10, 1500, 300, 0.1, 12000, 190)
  assert.equal(measured(zero), true)
  assert.equal(measured(zero), measured(LOCAL_COMPUTE_RATES))
})

test('zero and partially priced cards have finite positive cache denominators', () => {
  const free = { input: 0, output: 0 }
  assert.equal(isZeroCostCard(free), true)
  assert.equal(isZeroCostCard({ ...free, cacheRead: 0 }), true)
  for (const cost of [null, {}, { input: 0 }, { ...free, cacheRead: 1 }, { ...free, output: 1 }]) {
    assert.equal(isZeroCostCard(cost), false)
  }
  assert.deepEqual(resolvePriceRates('gpt-5.4', [0, 0, 0]), LOCAL_COMPUTE_RATES)
  assert.deepEqual(resolvePriceRates('gpt-5.4', undefined, free), LOCAL_COMPUTE_RATES)
  assert.throws(() => resolvePriceRates('gpt-5.4', [1, 0, 3]), /Invalid priceRates/)
  const host = { input: 10, cacheRead: 0, output: 0 }
  assert.deepEqual(resolvePriceRates('gpt-5.4', undefined, host), [10, 1, 0])
  assert.deepEqual(resolvePriceRates('unlisted', undefined, host), [10, 0.5, 0])
  assert.deepEqual(resolvePriceRates('gpt-4o', undefined, { ...host, output: 15 }), [10, 5, 15])
  assert.deepEqual(resolvePriceRates('unlisted', [6, 1, 7], host), [6, 1, 7])
  assert.equal(resolveBillingRegime({ cost: host }), 'known_cloud')
  assert.equal(resolveBillingRegime({ explicitRates: [6, 1, 7] }), 'known_cloud')
})

test('auto identifies local providers and parsed hosts while metered supports a local proxy', () => {
  for (const provider of ['Ollama', 'lm-studio', 'lmstudio', 'llama.cpp', 'vllm', 'local']) {
    assert.equal(isLocalProviderId(provider), true)
    assert.equal(resolveBillingRegime({ provider, model: 'gpt-5.4' }), 'local')
  }
  for (const provider of ['openai', 'locality', 'ollama-cloud', undefined]) {
    assert.equal(isLocalProviderId(provider), false)
  }
  for (const baseUrl of ['http://localhost:11434/v1', 'http://127.0.0.2', 'http://[::1]:8080',
    'http://10.1.2.3', 'http://192.168.1.9', 'https://172.31.2.3/v1', 'http://host.docker.internal']) {
    assert.equal(isLocalEndpointUrl(baseUrl), true, baseUrl)
    assert.equal(resolveBillingRegime({ baseUrl }), 'local')
  }
  for (const url of ['malformed', undefined, 'https://localhost.example.com', 'http://172.32.1.1',
    'https://10.example.com', 'https://localhost@example.org/127.0.0.1', 'file://localhost/tmp']) {
    assert.equal(isLocalEndpointUrl(url), false, url)
  }
  const model = 'ollama/gpt-5.4'
  assert.equal(resolveBillingRegime({ model }), 'local')
  assert.deepEqual(resolvePriceRates(model), LOCAL_COMPUTE_RATES)
  const metered = { billingMode: 'metered', baseUrl: 'http://localhost:8080' }
  assert.equal(resolveBillingRegime({ model, ...metered }), 'known_cloud')
  assert.deepEqual(resolvePriceRates(model, undefined, undefined, metered), [2.5, 0.25, 15])
})

test('local and flat sessions keep L1 offload active and remove cloud pricing cliffs', () => {
  for (const [mode, extra, expected] of [
    ['local', {}, 'local'], ['flat', {}, 'flat'], ['auto', { provider: 'ollama' }, 'local'],
    ['auto', { baseUrl: 'http://[::1]/v1' }, 'local'], ['auto', { cost: { input: 0, output: 0 } }, 'flat'],
    ['auto', { explicitRates: [0, 0, 0] }, 'flat']
  ]) {
    const hookPolicy = policyEnv({ ...limits, AGY_LIVE_COMPACT_BILLING_MODE: mode })
    const s = { latestModel: 'gpt-5.4', promptTokens: 186500, hookPolicy, ...extra }
    const policy = economics(s)
    assert.equal(policy.billingRegime, expected)
    assert.deepEqual(policy.priceRates, LOCAL_COMPUTE_RATES)
    assert.equal(policy.pricingCliffTokens, undefined)
    assert.ok(mayOffload(s, card))
    assert.ok(worthOffloading(s, card))
    assert.ok(worthOffloading({ ...s, promptTokens: 5000 }, { tokens: 5000, savedTokens: 4200, bodyTokens: 600 }))
    assert.equal(worthOffloading({ ...s, frozen: true }, card), false)
  }
  const state = { latestModel: 'gemini-2.5-pro' }
  Object.assign(state, economics(state, { AGY_LIVE_COMPACT_BILLING_MODE: 'flat' }))
  const restored = economics(JSON.parse(JSON.stringify(state)), { AGY_LIVE_COMPACT_BILLING_MODE: 'metered' })
  assert.equal(restored.billingRegime, 'known_cloud')
  assert.equal(restored.pricingCliffTokens, 200000)
  assert.deepEqual(restored.priceRates, [1.25, 0.125, 10])
})

test('Penro Loop v1.2.1 keeps cumulative misses in latest and discounts only experimental', () => {
  for (const preset of ['latest', 'vnext', 'paper-v1', 'experimental']) {
    const bank = new SessionEstimators(preset)
    bank.observeReuse(10, true)
    bank.onUserTurn()
    bank.observeStep(1234, 12000)
    bank.onUserTurn()
    assert.equal(bank.archiveMisses, preset === 'experimental' ? 0.81 : 1)
    bank.observeCompaction({ kind: 'delete', pool: 'done', removedTokens: 500, summaryTokens: 0 })
    assert.equal(bank.archiveMisses, preset === 'experimental' ? 0.81 * 0.9 : 1)
  }
})

test('repository files contain no confidential preview identifiers', () => {
  // Compare overlapping candidate fragments without embedding or logging private identifiers.
  const restricted = new Set([
    'c30cdb6ec03a535024913844815c248fff32b20c825212fdb89edfb70f6ce7c6',
    '541c9d496fd8c3f49a43c85915471a5afce11645cb2f8e0988a88b11f9a29f5c',
    'bc793b7c3f6f6a3b784e0a306e867dfb12f70c00e0c434e471d0ed5722b14362'
  ])
  const files = execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'],
    { encoding: 'utf8' }).split('\0').filter(Boolean)
  assert.ok(files.includes('src/ui/dashboard.html'))
  let matches = 0
  for (const file of files) {
    const text = (file + '\n' + readFileSync(file, 'latin1')).toLowerCase()
    for (const [, part] of text.matchAll(/(?=([a-z]{4}-?\d|\d{6}))/g)) {
      if (restricted.has(createHash('sha256').update(part).digest('hex'))) matches++
    }
  }
  assert.equal(matches, 0)
})

function extendTranscript(input, mode, rows, ...next) {
  if (mode === 'append') append(input, ...next)
  else replaceTranscript(input, mode, ...rows, ...next)
}

for (const mode of ['rename', 'path change']) {
  test('R11 identical bytes skip replay and refresh the append cursor on ' + mode, t => {
    const { input } = fixture(t)
    const s = { lastCheckpointStep: -1 }
    const row = usage(1, 'gpt-5.4', 150000)
    append(input, row)
    observeInvocation(s, scanTranscript(s, input.transcriptPath), false)
    replaceTranscript(input, mode, row)
    const copy = scanTranscript(s, input.transcriptPath)
    assert.ok(!copy.replay)
    assert.equal(copy.verifiedRows, 1)
    observeInvocation(s, copy, false)
    append(input, checkpoint2)
    const extended = scanTranscript(s, input.transcriptPath)
    assert.equal(extended.verifiedRows, 1)
    observeInvocation(s, extended, false)
    replaceTranscript(input, mode, usage(1, 'gpt-5.4', 120000), checkpoint2)
    assert.equal(scanTranscript(s, input.transcriptPath).replay, true)
  })

  test('R11 ' + mode + ' measures each positive delta once across repeated replay', t => {
    const { input, hook, state } = fixture(t)
    input.modelName = 'gpt-5.4'
    const rows = [usage(1, input.modelName, 8000), usage(2, input.modelName, 10000)]
    append(input, ...rows)
    hook('PreInvocation', { invocationNum: 0 })
    const { deltas } = state().estimators
    assert.equal(deltas.at(-1), 2000)
    for (const step of [3, 4, 5]) {
      rows.push(usage(step, input.modelName, rows.at(-1).input_tokens + step * 1000))
      replaceTranscript(input, mode, ...rows)
      hook('PreInvocation', { invocationNum: step - 2 })
      deltas.push(step * 1000)
      assert.deepEqual(state().estimators.deltas, deltas)
    }
  })

  test('R11 ' + mode + ' retires a separate untagged price with its old provider', t => {
    const f = fixture(t)
    f.input.modelName = 'gpt-5.4'
    const rows = [usage(1, f.input.modelName, 200000, { provider: 'ollama' }),
      usage(2, f.input.modelName, 200000, { cost: free })]
    append(f.input, ...rows)
    f.hook('PreInvocation', { invocationNum: 0 })
    f.hook('PreInvocation', { invocationNum: 1, provider: 'openai' })
    replaceTranscript(f.input, mode, ...rows, usage(3, f.input.modelName, 200000))
    f.hook('PreInvocation', { invocationNum: 2 })
    const s = f.state()
    assert.equal(s.provider, 'openai')
    assert.equal(s.cost, undefined)
    assert.equal(s.billingRegime, 'known_cloud')
    assert.equal(s.thresholdTokens, 1873)
    assertInline(f, 4, 1840)
  })
}

for (const mode of ['append', 'rename', 'path change']) {
  test('R11 checkpoint before an auto model switch keeps one warning generation on ' + mode, t => {
    const { root, input, env, hook, state } = fixture(t)
    input.modelName = 'auto'
    Object.assign(env, limits)
    context(root, input.conversationId, { action: 'checkpoint', summary: 'before switch' })
    const rows = [usage(1, 'claude-sonnet-4-6', 150000), checkpoint2,
      usage(3, 'claude-sonnet-4-6', 8000), usage(4, 'gpt-5.4', 199000)]
    append(input, ...rows)
    assert.match(JSON.stringify(hook('PreInvocation', { invocationNum: 0 })), /penro_directory.*before switch/)
    assert.equal(state().modelSwitchStep, 3)
    assert.match(JSON.stringify(hook('PreInvocation', { invocationNum: 1 })), /live_compact_notice/)
    if (mode !== 'append') replaceTranscript(input, mode, ...rows)
    assert.deepEqual(hook('PreInvocation', { invocationNum: 2 }), {})
    extendTranscript(input, mode, rows, usage(5, 'gpt-5.4', 199000))
    assert.deepEqual(hook('PreInvocation', { invocationNum: 3 }), {})
    const s = state()
    assert.equal(s.lastCheckpointStep, 2)
    assert.equal(s.warnedAt, 2)
    assert.equal(s.compactions, 1)
  })

  test('R11 tool switch preserves pending recovery before the GPT warning on ' + mode, t => {
    const { root, input, env, hook, state } = fixture(t)
    input.modelName = 'auto[1m]'
    Object.assign(env, limits)
    context(root, input.conversationId, { action: 'checkpoint', summary: 'tool anchor' })
    hook('PreInvocation', { invocationNum: 0 })
    const rows = [usage(1, 'claude-sonnet-4-6', 150000), checkpoint2, usage(3, 'claude-sonnet-4-6', 8000)]
    append(input, ...rows)
    input.modelName = 'gpt-5.4[200k]'
    hook('PreToolUse', { toolCall: tool('pwd') })
    assert.equal(state().lastCheckpointStep, 2)
    assert.equal(state().modelSwitchStep, 3)
    const next = usage(4, 'gpt-5.4', 199000)
    extendTranscript(input, mode, rows, next)
    const delivery = { confirmWrite: true, nonce: 'recovery' }
    const recovery = handle(root, { ...input, hookEventName: 'PreInvocation', invocationNum: 1 }, env, delivery)
    assert.match(JSON.stringify(recovery), /penro_directory.*tool anchor/)
    const claim = state().pendingDelivery
    assert.equal(claim.generation, 2)
    extendTranscript(input, mode, [...rows, next], { source: 'USER', text: 'more' })
    hook('PreToolUse', { modelName: 'gpt-5.4[1m]', toolCall: tool('pwd') })
    assert.deepEqual(state().pendingDelivery, claim)
    assert.equal(state().lastCheckpointStep, 2)
    update(root, input.conversationId, s => { s.pendingDelivery.expiresAt = 0 })
    assert.deepEqual(hook('PreInvocation', { invocationNum: 1 }), recovery)
    assert.match(JSON.stringify(hook('PreInvocation', { invocationNum: 2 })), /live_compact_notice/)
    assert.deepEqual(hook('PreInvocation', { invocationNum: 3 }), {})
    assert.equal(state().compactions, 1)
  })

  test('R11 measured Claude growth survives an explicit GPT switch and ' + mode, t => {
    const f = fixture(t)
    Object.assign(f.env, limits)
    f.input.modelName = 'claude-sonnet-4-6'
    const rows = [usage(1, f.input.modelName, 8000), usage(2, f.input.modelName, 52000)]
    append(f.input, ...rows)
    f.hook('PreInvocation', { invocationNum: 0 })
    const { deltas } = f.state().estimators
    assert.equal(deltas.at(-1), 12000)
    f.input.modelName = 'gpt-5.4'
    f.hook('PreInvocation', { invocationNum: 1 })
    extendTranscript(f.input, mode, rows, usage(3, f.input.modelName, 180000))
    const notice = f.hook('PreInvocation', { invocationNum: 2 })
    const s = f.state()
    assert.deepEqual(s.estimators.deltas, deltas)
    assert.equal(s.checkpointWarnTokens, 176000)
    assert.match(JSON.stringify(notice), /live_compact_notice/)
    assertArchived(f, 4, 1500)
  })

  for (const selector of ['auto', 'deepseek']) {
    test('R11 ' + selector + ' releases the 200K peak before ' + mode, t => {
      const f = fixture(t)
      f.input.modelName = selector + '[200k]'
      const rows = [usage(1, 'deepseek', 149000), usage(2, 'deepseek', 8000)]
      append(f.input, ...rows)
      f.hook('PreInvocation', { invocationNum: 0 })
      assert.equal(f.state().ratchetedCeiling, 198667)
      f.input.modelName = selector
      f.hook('PreInvocation', { invocationNum: 1 })
      assert.equal(f.state().windowSwitchStep, 2)
      extendTranscript(f.input, mode, rows, usage(3, 'deepseek', 97000))
      const notice = f.hook('PreInvocation', { invocationNum: 2 })
      const s = f.state()
      assert.equal(s.ratchetedCeiling, undefined)
      assert.equal(s.ceiling, 108000)
      assert.equal(s.checkpointWarnTokens, 84000)
      assert.match(JSON.stringify(notice), /live_compact_notice/)
      const call = { modelName: 'deepseek', toolCall: { name: 'mcp_lookup', id: 'deepseek' } }
      f.hook('PreToolUse', call)
      assert.match(completeMcp(f, call, 4, 1500).overwriteResult, /shadow:ingress:/)
      assert.equal(f.state().archivedOutputs, 1)
    })
  }

  for (const [label, prior, host, expected] of [
    ['compatible price', { cost: free }, { provider: 'openai' }, { provider: 'openai', cost: free }],
    ['compatible endpoint', { ...cloud, cost: free }, { cost: paid }, cloud],
    ['retired provider', ollama, { provider: 'openai' }, { provider: 'openai' }],
    ['retired endpoint', ollama, { baseUrl: cloud.baseUrl }, { baseUrl: cloud.baseUrl }]
  ]) {
    test('R11 split billing with ' + label + ' on ' + mode, t => {
      const f = fixture(t)
      f.input.modelName = 'gpt-5.4'
      const first = usage(1, f.input.modelName, 200000, prior)
      append(f.input, first)
      f.hook('PreInvocation', { invocationNum: 0 })
      f.hook('PreInvocation', { invocationNum: 1, ...host })
      extendTranscript(f.input, mode, [first], usage(2, f.input.modelName, 200000))
      f.hook('PreInvocation', { invocationNum: 2 })
      const s = f.state()
      assert.deepEqual(s.hostBilling, host)
      for (const key of ['provider', 'baseUrl', 'cost']) assert.deepEqual(s[key], expected[key], key)
      const flat = expected.cost === free
      assert.equal(s.billingRegime, flat ? 'flat' : 'known_cloud')
      assert.equal(s.thresholdTokens, flat ? 1812 : 1873)
      if (flat) assertArchived(f, 3, 1840)
      else assertInline(f, 3, 1840)
    })
  }
}

const selectorHooks = [
  ['SessionStart', {}], ['PreInvocation', { invocationNum: 1 }],
  ['PreToolUse', { toolCall: { name: 'mcp_lookup', id: 'card' } }],
  ['PreToolUse', { toolCall: tool('pwd') }],
  ['PreToolUse', { toolCall: { name: 'view_file', id: 'read', args: { AbsolutePath: '/example.txt' } } }]
]

for (const [event, extra] of selectorHooks) {
  for (const [regime, host] of [['flat', { cost: free }], ['local', ollama]]) {
    test('R11 ' + (extra.toolCall?.name ?? event) + ' repeats a ' + regime + ' card before a tail slide', t => {
      const f = fixture(t)
      f.input.modelName = 'gpt-5.4'
      const size = () => fs.statSync(f.input.transcriptPath).size
      append(f.input, usage(1, f.input.modelName, 200000, host))
      fs.appendFileSync(f.input.transcriptPath, ' '.repeat(262128 - size()) + '\n')
      assert.equal(size(), 262129)
      f.hook('PreInvocation', { invocationNum: 0 })
      assert.equal(f.state().hostBilling, undefined)
      f.hook(event, { ...extra, ...host })
      assert.deepEqual(f.state().hostBilling, host)
      append(f.input, usage(2, f.input.modelName, 200000))
      assert.equal(size(), 262272)
      f.hook('PreInvocation', { invocationNum: 2 })
      const s = f.state()
      assert.equal(s.modelStep, 2)
      assert.deepEqual(s.hostBilling, host)
      assert.equal(s.billingRegime, regime)
      assert.equal(s.thresholdTokens, 1812)
      assertArchived(f, 3, 1840)
    })
  }
}

for (const [event, extra] of selectorHooks) {
  const entry = extra.toolCall?.name ?? event
  for (const mode of ['append', 'rename', 'path change']) {
    for (const model of ['gpt-5.4', 'gpt-5.4[200k]']) {
      test(`R12 ${entry} accepts unread ${model} on simultaneous model and window switch via ${mode}`, t => {
        const f = fixture(t)
        Object.assign(f.env, limits)
        f.input.modelName = 'claude-sonnet-4-6[1m]'
        const rows = [usage(1, 'claude-sonnet-4-6', 8000), usage(2, 'claude-sonnet-4-6', 52000)]
        append(f.input, ...rows)
        f.hook('PreInvocation', { invocationNum: 0 })
        extendTranscript(f.input, mode, rows, usage(3, model, 180000))
        f.input.modelName = 'gpt-5.4[200k]'
        const result = f.hook(event, extra)
        const notice = event === 'PreInvocation' ? result : f.hook('PreInvocation', { invocationNum: 2 })
        const s = f.state()
        assert.equal(s.modelSwitchStep, 2)
        assert.equal(s.windowSwitchStep, 2)
        assert.equal(s.modelStep, 3)
        assert.equal(s.promptTokens, 180000)
        assert.equal(s.occupancyValid, true)
        assert.equal(s.ceiling, 200000)
        assert.equal(s.checkpointWarnTokens, 176000)
        assert.match(JSON.stringify(notice), /live_compact_notice/)
        assertArchived(f, 4, 1500)
      })
    }
  }
}

for (const mode of ['rewrite', 'rename', 'path change']) {
  for (const [event, extra] of selectorHooks) {
    const entry = extra.toolCall?.name ?? event
    test(`R12 checkpoint observed by ${entry} survives a one-row continuation via ${mode}`, t => {
      const { input, env, root, hook, state } = fixture(t)
      Object.assign(env, limits)
      input.modelName = 'auto[1m]'
      context(root, input.conversationId, { action: 'checkpoint', summary: 'saved anchor' })
      hook('PreInvocation', { invocationNum: 0 })
      append(input, usage(1, 'claude-sonnet-4-6', 150000), checkpoint2, usage(3, 'claude-sonnet-4-6', 8000))
      input.modelName = 'gpt-5.4[200k]'
      const result = hook(event, extra)
      assert.equal(state().lastCheckpointStep, 2)
      assert.equal(state().compactions, 1)
      replaceTranscript(input, mode, usage(4, 'gpt-5.4', 199000))
      const recovery = event === 'PreInvocation' ? result : hook('PreInvocation', { invocationNum: 1 })
      assert.match(JSON.stringify(recovery), /penro_directory.*saved anchor/)
      assert.match(JSON.stringify(hook('PreInvocation', { invocationNum: 2 })), /live_compact_notice/)
      assert.deepEqual(hook('PreInvocation', { invocationNum: 3 }), {})
      const s = state()
      assert.equal(s.lastCheckpointStep, 2)
      assert.equal(s.warnedAt, 2)
      assert.equal(s.compactions, 1)
    })
  }

  test('R12 a one-row ' + mode + ' after the warning cannot reopen checkpoint 2', t => {
    const { input, env, root, hook, state } = fixture(t)
    Object.assign(env, limits)
    input.modelName = 'auto'
    context(root, input.conversationId, { action: 'checkpoint', summary: 'saved anchor' })
    const last = usage(4, 'gpt-5.4', 199000)
    append(input, usage(1, 'claude-sonnet-4-6', 150000), checkpoint2, usage(3, 'claude-sonnet-4-6', 8000), last)
    assert.match(JSON.stringify(hook('PreInvocation', { invocationNum: 0 })), /penro_directory.*saved anchor/)
    assert.match(JSON.stringify(hook('PreInvocation', { invocationNum: 1 })), /live_compact_notice/)
    replaceTranscript(input, mode, last)
    assert.deepEqual(hook('PreInvocation', { invocationNum: 2 }), {})
    const s = state()
    assert.equal(s.lastCheckpointStep, 2)
    assert.equal(s.warnedAt, 2)
    assert.equal(s.compactions, 1)
  })

  test('R12 a pending recovery claim survives a short ' + mode, t => {
    const { input, env, root, hook, state } = fixture(t)
    Object.assign(env, limits)
    input.modelName = 'gpt-5.4'
    context(root, input.conversationId, { action: 'checkpoint', summary: 'saved anchor' })
    append(input, usage(1, input.modelName, 150000), checkpoint2, usage(3, input.modelName, 8000))
    const recovery = handle(root, { ...input, hookEventName: 'PreInvocation', invocationNum: 0 }, env,
      { confirmWrite: true, nonce: 'original' })
    const pending = state().pendingDelivery
    assert.equal(pending.generation, 2)
    replaceTranscript(input, mode, usage(4, input.modelName, 199000))
    assert.deepEqual(hook('PreInvocation', { invocationNum: 1 }), {})
    assert.deepEqual(state().pendingDelivery, pending)
    assert.equal(state().lastCheckpointStep, 2)
    update(root, input.conversationId, s => { s.pendingDelivery.expiresAt = 0 })
    assert.deepEqual(hook('PreInvocation', { invocationNum: 2 }), recovery)
    assert.match(JSON.stringify(hook('PreInvocation', { invocationNum: 3 })), /live_compact_notice/)
    assert.deepEqual(hook('PreInvocation', { invocationNum: 4 }), {})
    assert.equal(state().compactions, 1)
  })

  test('R12 a short ' + mode + ' preserves a warning claim during an automatic switch', t => {
    const { input, env, root, hook, state } = fixture(t)
    Object.assign(env, limits)
    input.modelName = 'auto'
    context(root, input.conversationId, { action: 'checkpoint', summary: 'saved anchor' })
    append(input, usage(1, 'claude-sonnet-4-6', 150000), checkpoint2, usage(3, 'claude-sonnet-4-6', 199000))
    const recovery = hook('PreInvocation', { invocationNum: 0, provider: 'anthropic' })
    assert.match(JSON.stringify(recovery), /penro_directory.*saved anchor/)
    const warning = handle(root, { ...input, hookEventName: 'PreInvocation', invocationNum: 1 }, env,
      { confirmWrite: true, nonce: 'warning' })
    const pending = state().pendingDelivery
    assert.equal(pending.kind, 'warning')
    assert.equal(pending.generation, 2)
    replaceTranscript(input, mode, usage(4, 'gpt-5.4', 199000))
    assert.deepEqual(hook('PreInvocation', { invocationNum: 2 }), {})
    assert.deepEqual(state().pendingDelivery, pending)
    update(root, input.conversationId, s => { s.pendingDelivery.expiresAt = 0 })
    assert.deepEqual(hook('PreInvocation', { invocationNum: 3 }), warning)
    assert.deepEqual(hook('PreInvocation', { invocationNum: 4 }), {})
  })
}

for (const mode of ['append', 'rename', 'path change']) {
  for (const [modelName, prompt, ceiling, archive] of [
    ['deepseek', 97000, 108000, true], ['gpt-5.4', 140000, 240000, false]
  ]) {
    test(`R12 removing the ${modelName} selector retires checkpoint calibration before ${mode}`, t => {
      const f = fixture(t)
      f.input.modelName = modelName + '[200k]'
      const rows = [usage(1, modelName, 150000), checkpoint2, usage(3, modelName, 8000)]
      append(f.input, ...rows)
      f.hook('PreInvocation', { invocationNum: 0 })
      assert.equal(f.state().observedCeiling, 150000)
      f.input.modelName = modelName
      f.hook('PreInvocation', { invocationNum: 1 })
      assert.equal(f.state().observedCeiling, undefined)
      extendTranscript(f.input, mode, rows, usage(4, modelName, prompt))
      const notice = f.hook('PreInvocation', { invocationNum: 2 })
      const s = f.state()
      assert.equal(s.ceiling, ceiling)
      assert.equal(s.checkpointWarnTokens, ceiling - 24000)
      assert.equal(s.observedCeiling, undefined)
      if (archive) assert.match(JSON.stringify(notice), /live_compact_notice/)
      else assert.deepEqual(notice, {})
      const call = { modelName, toolCall: { name: 'mcp_lookup', id: 'pressure' } }
      f.hook('PreToolUse', call)
      const result = completeMcp(f, call, 5, 1500)
      if (archive) assert.match(result.overwriteResult, /shadow:ingress:/)
      else assert.deepEqual(result, {})
      assert.equal(f.state().archivedOutputs, Number(archive))
    })
  }

  for (const prior of [false, true]) {
    test(`R12 prefix overrides ${prior ? 'previous' : 'incoming'} billing through release and ${mode}`, t => {
      const f = fixture(t)
      f.input.modelName = 'gpt-5.4'
      const first = usage(1, 'gpt-5.4', 200000, ollama)
      append(f.input, first)
      if (prior) {
        f.hook('PreInvocation', { invocationNum: 0 })
        assert.equal(f.state().billingRegime, 'local')
      }
      f.input.modelName = 'openai/gpt-5.4'
      f.hook('PreInvocation', { invocationNum: prior ? 1 : 0 })
      assert.equal(f.state().billingRegime, 'known_cloud')
      f.input.modelName = 'gpt-5.4'
      extendTranscript(f.input, mode, [first], usage(2, f.input.modelName, 200000))
      f.hook('PreInvocation', { invocationNum: 2 })
      const s = f.state()
      assert.equal(s.billingRegime, 'known_cloud')
      assert.equal(s.thresholdTokens, 1873)
      assert.deepEqual(s.hostBilling, { provider: 'openai' })
      assert.equal(s.hostBillingStep, 1)
      assert.equal(s.provider, 'openai')
      assert.equal(s.baseUrl, undefined)
      assert.equal(s.cost, undefined)
      assertInline(f, 3, 1840)
    })
  }
}

for (const mode of ['rewrite', 'rename', 'path change']) {
  test('R12 an in-tail correction replaces the growth sample before switching models via ' + mode, t => {
    const f = fixture(t)
    Object.assign(f.env, limits)
    f.input.modelName = 'claude-sonnet-4-6'
    const first = usage(1, f.input.modelName, 8000)
    append(f.input, first, usage(2, f.input.modelName, 12000))
    f.hook('PreInvocation', { invocationNum: 0 })
    const expected = f.state().estimators.deltas
    assert.equal(expected.pop(), 4000)
    expected.push(12000)
    replaceTranscript(f.input, mode, first, usage(2, f.input.modelName, 52000))
    f.hook('PreInvocation', { invocationNum: 1 })
    assert.equal(f.state().promptTokens, 52000)
    assert.deepEqual(f.state().estimators.deltas, expected)
    f.input.modelName = 'gpt-5.4'
    f.hook('PreInvocation', { invocationNum: 2 })
    append(f.input, usage(3, f.input.modelName, 180000))
    const notice = f.hook('PreInvocation', { invocationNum: 3 })
    const s = f.state()
    assert.deepEqual(s.estimators.deltas, expected)
    assert.equal(s.checkpointWarnTokens, 176000)
    assert.match(JSON.stringify(notice), /live_compact_notice/)
    assertArchived(f, 4, 1500)
  })
}

for (const mode of ['append', 'rename', 'path change']) {
  test('R12 a provider alias cannot keep the retired window active on ' + mode, t => {
    const f = fixture(t)
    f.input.modelName = 'openai/gpt-5.4[200k]'
    const rows = [usage(1, 'gpt-5.4', 150000), checkpoint2, usage(3, 'gpt-5.4', 8000)]
    append(f.input, ...rows)
    f.hook('PreInvocation', { invocationNum: 0 })
    assert.equal(f.state().ceiling, 150000)
    f.input.modelName = 'gpt-5.4'
    f.hook('PreInvocation', { invocationNum: 1 })
    assert.equal(f.state().explicitModelWindow, undefined)
    assert.equal(f.state().observedCeiling, undefined)
    assert.equal(f.state().ceiling, 240000)
    extendTranscript(f.input, mode, rows, usage(4, 'gpt-5.4', 140000))
    assert.deepEqual(f.hook('PreInvocation', { invocationNum: 2 }), {})
    assert.equal(f.state().observedCeiling, undefined)
    assert.equal(f.state().checkpointWarnTokens, 216000)
    assertInline(f, 5, 1500)
  })
}

function claudeGrowth(t, second, split = false) {
  const f = fixture(t)
  Object.assign(f.env, limits)
  f.input.modelName = 'claude-sonnet-4-6'
  const rows = [usage(1, f.input.modelName, 8000), usage(2, f.input.modelName, second)]
  append(f.input, rows[0])
  if (split) f.hook('PreInvocation', { invocationNum: 0 })
  append(f.input, rows[1])
  f.hook('PreInvocation', { invocationNum: Number(split) })
  const priors = f.state().estimators.deltas
  assert.equal(priors.pop(), Math.min(second - 8000, 12000))
  f.input.modelName = 'gpt-5.4'
  return { f, rows, priors }
}

function assertGrowthWarning(f, notice, deltas) {
  const s = f.state()
  assert.equal(s.promptTokens, 180000)
  assert.equal(s.occupancyValid, true)
  assert.deepEqual(s.estimators.deltas, deltas)
  assert.equal(s.p90, 12000)
  assert.equal(s.checkpointWarnTokens, 176000)
  assert.match(JSON.stringify(notice), /live_compact_notice/)
  assertArchived(f, s.modelStep + 1, 1500)
}

for (const [event, extra] of selectorHooks) {
  const entry = extra.toolCall?.name ?? event
  for (const mode of ['rewrite', 'rename', 'path change']) {
    for (const split of [false, true]) {
      for (const ready of [false, true]) {
        const timing = ready ? 'before' : 'after'
        test(`R13 corrected growth via ${mode}, ${split ? 'two scans' : 'one scan'}, GPT row ${timing} ${entry}`, t => {
          const { f, rows, priors } = claudeGrowth(t, 12000, split)
          rows[1].input_tokens = 52000
          const gpt = usage(3, f.input.modelName, 180000)
          if (ready) rows.push(gpt)
          replaceTranscript(f.input, mode, ...rows)
          // The first hook after the correction already selects GPT.
          const result = f.hook(event, event === 'PreInvocation' ? { invocationNum: 2 } : extra)
          if (!ready) append(f.input, gpt)
          const notice = ready && event === 'PreInvocation' ? result : f.hook('PreInvocation', { invocationNum: 3 })
          assertGrowthWarning(f, notice, [...priors, 12000])
        })
      }
    }
  }
}

for (const mode of ['append', 'rename', 'path change']) {
  test('R13 both Claude and GPT contribute growth exactly once on ' + mode, t => {
    const { f, rows, priors } = claudeGrowth(t, 52000)
    f.hook('PreInvocation', { invocationNum: 1 })
    const first = usage(3, f.input.modelName, 175000)
    extendTranscript(f.input, mode, rows, first)
    assert.deepEqual(f.hook('PreInvocation', { invocationNum: 2 }), {})
    extendTranscript(f.input, mode, [...rows, first], usage(4, f.input.modelName, 180000))
    const notice = f.hook('PreInvocation', { invocationNum: 3 })
    assertGrowthWarning(f, notice, [...priors, 12000, 5000])
  })
}

for (const mode of ['rewrite', 'rename', 'path change']) {
  for (const corrected of [8000, 4000]) {
    test(`R13 correcting 52K to ${corrected} removes the obsolete growth sample via ${mode}`, t => {
      const { f, rows, priors } = claudeGrowth(t, 52000)
      rows[1].input_tokens = corrected
      replaceTranscript(f.input, mode, ...rows)
      f.hook('PreInvocation', { invocationNum: 1 })
      append(f.input, usage(3, f.input.modelName, 180000))
      const notice = f.hook('PreInvocation', { invocationNum: 2 })
      const s = f.state()
      assert.deepEqual(s.estimators.deltas, priors)
      assert.equal(s.checkpointWarnTokens, 188000)
      assert.deepEqual(notice, {})
      assertInline(f, 4, 1500)
    })
  }
}

for (const mode of ['append', 'rename', 'path change']) {
  test('R13 release to auto retains the accepted GPT checkpoint before rejected Claude on ' + mode, t => {
    const f = fixture(t)
    f.input.modelName = 'gpt-5.4'
    const rows = [usage(1, 'gpt-5.4', 150000), checkpoint2, usage(3, 'gpt-5.4', 8000),
      usage(4, 'claude-sonnet-4-6', 199000)]
    append(f.input, ...rows)
    f.hook('PreInvocation', { invocationNum: 0 })
    assert.equal(f.state().observedCeiling, 150000)
    assert.equal(f.state().modelStep, 3)
    f.input.modelName = 'auto'
    f.hook('PreInvocation', { invocationNum: 1 })
    extendTranscript(f.input, mode, rows, usage(5, 'gpt-5.4', 140000))
    const notice = f.hook('PreInvocation', { invocationNum: 2 })
    const s = f.state()
    assert.equal(s.compactions, 1)
    assert.equal(s.ceiling, 150000)
    assert.equal(s.checkpointWarnTokens, 126000)
    assert.match(JSON.stringify(notice), /live_compact_notice/)
    assertArchived(f, 6, 1500)
  })

  test('R13 release to auto retains accepted local billing before rejected Claude on ' + mode, t => {
    const f = fixture(t)
    f.input.modelName = 'gpt-5.4'
    const rows = [usage(1, 'gpt-5.4', 200000, ollama), usage(2, 'claude-sonnet-4-6', 199000, cloud)]
    append(f.input, ...rows)
    f.hook('PreInvocation', { invocationNum: 0 })
    assert.equal(f.state().billingRegime, 'local')
    f.input.modelName = 'auto'
    extendTranscript(f.input, mode, rows, usage(3, 'gpt-5.4', 200000))
    f.hook('PreInvocation', { invocationNum: 1 })
    const s = f.state()
    assert.equal(s.billingRegime, 'local')
    assert.equal(s.thresholdTokens, 1812)
    assertArchived(f, 4, 1840)
  })
}

for (const field of ['ratchetedCeiling', 'observedCeiling']) {
  test('R13 an append-only tail slide retains DeepSeek ' + field, t => {
    const { input, state, hook } = fixture(t)
    input.modelName = 'auto'
    if (field === 'ratchetedCeiling') append(input, usage(1, 'deepseek', 149000))
    else append(input, usage(1, 'deepseek', 198667), checkpoint2, usage(3, 'deepseek', 8000))
    fs.appendFileSync(input.transcriptPath, ' '.repeat(TAIL - fs.statSync(input.transcriptPath).size - 1) + '\n')
    hook('PreInvocation', { invocationNum: 0 })
    assert.equal(state()[field], 198667)
    append(input, usage(4, 'deepseek', 9000))
    hook('PreInvocation', { invocationNum: 1 })
    const s = state()
    assert.equal(s.promptTokens, 9000)
    assert.equal(s[field], 198667)
    assert.equal(s.ceiling, 198667)
    append(input, { step_index: 5, type: 'CHECKPOINT' })
    hook('PreInvocation', { invocationNum: 2 })
    assert.equal(state().ceiling, 108000)
  })
}

function slidingGrowth(t, mode) {
  const { f, rows, priors } = claudeGrowth(t, 52000, true)
  const { input, hook, state } = f
  hook('PreInvocation', { invocationNum: 2 })
  const pad = { step_index: 3, source: 'USER', text: '' }
  const first = usage(4, input.modelName, 175000)
  const size = () => fs.statSync(input.transcriptPath).size
  pad.text = 'p'.repeat(262133 - size() - Buffer.byteLength(JSON.stringify(pad) + '\n' + JSON.stringify(first) + '\n'))
  append(input, pad, first)
  assert.equal(size(), 262133)
  assert.deepEqual(hook('PreInvocation', { invocationNum: 3 }), {})
  assert.deepEqual(state().estimators.deltas, [...priors, 12000])

  extendTranscript(input, mode, [...rows, pad, first], usage(5, input.modelName, 180000))
  assert.equal(size(), 262276)
  const s = snapshot(f.root, input.conversationId)
  const deltas = s.estimators.deltas
  const read = fs.readSync
  const reads = []
  const spy = t.mock.method(fs, 'readSync', (...args) => {
    const n = read(...args)
    reads.push([args[4], args[3], n])
    return n
  })
  const sample = scanTranscript(s, input.transcriptPath)
  spy.mock.restore()
  assert.deepEqual(reads, [[132, TAIL, TAIL]])
  assert.deepEqual(sample.rows.map(row => row.step), [2, 4, 5])
  observeInvocation(s, sample, false)
  const expected = [...priors, 12000, 5000]
  assertGrowthWarning(f, hook('PreInvocation', { invocationNum: 4 }), expected)
  if (mode === 'append') assert.equal(s.estimators.deltas, deltas)
  assert.deepEqual(s.estimators.deltas, expected)
  assert.deepEqual(s.estimators.deltaSteps.slice(-2), [2, 5])
}

test('R14 an append from 262133 to 262276 bytes keeps growth outside the sliding tail', t => slidingGrowth(t, 'append'))

test('R14 same-file growth with an edited visible row still replays the sliding tail', t => {
  const { input, hook, state } = fixture(t)
  input.modelName = 'gpt-5.4'
  const rows = [usage(1, input.modelName, 8000), { source: 'USER', text: 'p'.repeat(TAIL - 500) },
    usage(2, input.modelName, 10000), usage(3, input.modelName, 22000)]
  append(input, ...rows)
  hook('PreInvocation', { invocationNum: 0 })
  assert.ok(state().transcriptOffset < TAIL)
  assert.equal(state().estimators.deltas.at(-1), 12000)
  rows[2].input_tokens = 20000
  replaceTranscript(input, 'rewrite', ...rows, usage(4, input.modelName, 27000))
  hook('PreInvocation', { invocationNum: 1 })
  assert.ok(state().transcriptOffset > TAIL)
  assert.deepEqual(state().estimators.deltas, [...new SessionEstimators().deltas, 2000, 5000])
})

for (const mode of ['rewrite', 'rename', 'path change']) {
  test('R14 explicit GPT admits a corrected model at a previously rejected step via ' + mode, t => {
    const f = fixture(t)
    Object.assign(f.env, limits)
    f.input.modelName = 'gpt-5.4'
    const first = usage(1, f.input.modelName, 8000)
    append(f.input, first, usage(2, 'claude-sonnet-4-6', 199000))
    assert.deepEqual(f.hook('PreInvocation', { invocationNum: 0 }), {})
    assert.equal(f.state().promptTokens, 8000)
    replaceTranscript(f.input, mode, first, usage(2, f.input.modelName, 199000))
    const notice = f.hook('PreInvocation', { invocationNum: 1 })
    const s = f.state()
    assert.equal(s.promptTokens, 199000)
    assert.equal(s.modelStep, 2)
    assert.equal(s.occupancyValid, true)
    assert.equal(s.checkpointWarnTokens, 176000)
    assert.match(JSON.stringify(notice), /live_compact_notice/)
    assertArchived(f, 3, 1500)
  })

  test('R14 a checkpoint inserted via ' + mode + ' invalidates the old growth pair', t => correctGrowth(t, mode))
}

function correctGrowth(t, mode, { padding = 0, remove = false } = {}) {
  const f = fixture(t)
  Object.assign(f.env, limits)
  f.input.modelName = 'claude-sonnet-4-6'
  const rows = padding ? [{ source: 'USER', text: 'p'.repeat(padding) }] : []
  rows.push(usage(1, f.input.modelName, 8000))
  const last = usage(3, f.input.modelName, 52000)
  append(f.input, ...rows, last)
  f.hook('PreInvocation', { invocationNum: 0 })
  assert.equal(f.state().estimators.deltas.at(-1), 12000)
  if (!remove) rows.push(checkpoint2, last)
  replaceTranscript(f.input, mode, ...rows)
  const sample = scanTranscript(snapshot(f.root, f.input.conversationId), f.input.transcriptPath)
  assert.deepEqual(sample.rows.map(row => row.step), remove ? [1] : [1, 2, 3])
  if (padding) assert.equal(sample.tailStart, padding + 368 - TAIL)
  f.hook('PreInvocation', { invocationNum: 1 })
  if (!remove) assert.equal(f.state().lastCheckpointStep, 2)
  assert.deepEqual(f.state().estimators.deltas, new SessionEstimators().deltas)
  f.input.modelName = 'gpt-5.4'
  f.hook('PreInvocation', { invocationNum: 2 })
  append(f.input, usage(4, f.input.modelName, 180000))
  assertNoGrowthWarning(f, f.hook('PreInvocation', { invocationNum: 3 }))
}

function assertNoGrowthWarning(f, notice) {
  const s = f.state()
  assert.equal(s.promptTokens, 180000)
  assert.equal(s.occupancyValid, true)
  assert.deepEqual(s.estimators.deltas, new SessionEstimators().deltas)
  assert.equal(s.checkpointWarnTokens, 188000)
  assert.deepEqual(notice, {})
  assertInline(f, s.modelStep + 1, 1500)
}

for (const mode of ['append', 'rename', 'path change']) {
  test('R14 a GPT to Claude to GPT round trip breaks growth on ' + mode, t => {
    const f = fixture(t)
    Object.assign(f.env, limits)
    f.input.modelName = 'gpt-5.4'
    const first = usage(1, f.input.modelName, 8000)
    append(f.input, first)
    f.hook('PreInvocation', { invocationNum: 0 })
    f.hook('PreInvocation', { invocationNum: 1, modelName: 'claude-sonnet-4-6' })
    f.hook('PreInvocation', { invocationNum: 2 })
    extendTranscript(f.input, mode, [first], usage(2, f.input.modelName, 180000))
    assertNoGrowthWarning(f, f.hook('PreInvocation', { invocationNum: 3 }))
  })
}

for (const mode of ['rewrite', 'rename', 'path change']) {
  test('R15 growth survives the 262133 to 262276 byte slide via ' + mode, t => slidingGrowth(t, mode))

  test('R15 a 286-byte two-row continuation keeps pre-window growth via ' + mode, t => {
    const { f, priors } = claudeGrowth(t, 52000)
    f.hook('PreInvocation', { invocationNum: 1 })
    replaceTranscript(f.input, mode, usage(3, f.input.modelName, 175000), usage(4, f.input.modelName, 180000))
    assert.equal(fs.statSync(f.input.transcriptPath).size, 286)
    assertGrowthWarning(f, f.hook('PreInvocation', { invocationNum: 2 }), [...priors, 12000, 5000])
    assert.deepEqual(f.state().estimators.deltaSteps.slice(-2), [2, 4])
  })

  for (const padding of [TAIL, 2 * 1024 * 1024]) {
    test(`R15 inserting a checkpoint after ${padding} bytes of USER padding via ${mode}`,
      t => correctGrowth(t, mode, { padding }))
  }
  test('R15 removing the 52K row removes its growth via ' + mode, t => correctGrowth(t, mode, { remove: true }))
}

// Run the released hook and its own dependencies so the upgrade starts
// with exactly the state that v0.2.5 serialized, including missing fields.
function legacyHook(f) {
  const revision = '1e0dca943f9622bf2118c1b41dda7205ebc67638'
  const dir = join(f.base, 'legacy')
  fs.mkdirSync(dir)
  const files = execFileSync('git', ['ls-tree', '--name-only', revision + ':src'], { encoding: 'utf8' })
  for (const file of files.split('\n').filter(name => name.endsWith('.js'))) {
    writeFileSync(join(dir, file), execFileSync('git', ['show', revision + ':src/' + file]))
  }
  return (invocationNum, modelName = f.input.modelName) => {
    const input = JSON.stringify({ ...f.input, hookEventName: 'PreInvocation', invocationNum, modelName })
    const result = run(process.execPath, [join(dir, 'hook-cli.js')], { env: f.env, input })
    assert.equal(result.status, 0, result.stderr)
    return JSON.parse(result.stdout)
  }
}

function legacyRoundTrip(f) {
  const invoke = legacyHook(f)
  for (const [invocationNum, modelName] of ['gpt-5.4', 'claude-sonnet-4-6', 'gpt-5.4'].entries()) {
    assert.deepEqual(invoke(invocationNum, modelName), {})
  }
  const saved = snapshot(f.root, f.input.conversationId)
  assert.equal(saved.modelSwitchStep, 1)
  assert.equal(saved.latestModel, 'gpt-5.4')
  assert.equal(saved.transcriptSnapshot, undefined)
  assert.equal(saved.estimators.deltaSteps, undefined)
}

for (const mode of ['append', 'rename', 'path change']) {
  test('R15 a real v0.2.5 GPT to Claude to GPT switch bounds growth after upgrade via ' + mode, t => {
    const f = fixture(t)
    Object.assign(f.env, limits)
    f.input.modelName = 'gpt-5.4'
    const first = usage(1, f.input.modelName, 8000)
    append(f.input, first)
    legacyRoundTrip(f)
    extendTranscript(f.input, mode, [first], usage(2, f.input.modelName, 180000))
    assertNoGrowthWarning(f, f.hook('PreInvocation', { invocationNum: 3 }))
    const saved = snapshot(f.root, f.input.conversationId)
    assert.equal(saved.explicitModelSwitchStep, 1)
    assert.deepEqual(saved.transcriptSnapshot.growthBreakSteps, [1])
  })
}

for (const mode of ['rewrite', 'rename', 'path change']) {
  test('R15 correcting auto step 4 restores the GPT checkpoint via ' + mode, t => {
    const f = fixture(t)
    f.input.modelName = 'auto'
    const rows = [usage(1, 'gpt-5.4', 150000), checkpoint2, usage(3, 'gpt-5.4', 8000)]
    append(f.input, ...rows, usage(4, 'claude-sonnet-4-6', 15000))
    f.hook('PreInvocation', { invocationNum: 0 })
    assert.equal(f.state().modelSwitchStep, 3)
    assert.equal(f.state().observedCeiling, undefined)
    replaceTranscript(f.input, mode, ...rows, usage(4, 'gpt-5.4', 140000))
    assert.equal(fs.statSync(f.input.transcriptPath).size, 464)
    const notice = f.hook('PreInvocation', { invocationNum: 1 })
    const s = f.state()
    assert.equal(s.ceiling, 150000)
    assert.equal(s.observedCeilingStep, 2)
    assert.equal(s.modelSwitchStep, undefined)
    assert.equal(s.checkpointWarnTokens, 126000)
    assert.equal(s.compactions, 1)
    assert.match(JSON.stringify(notice), /live_compact_notice/)
    assert.deepEqual(f.hook('PreInvocation', { invocationNum: 2 }), {})
    assertArchived(f, 5, 1500)
  })

  for (const [regime, billing] of [['local', ollama], ['flat', { cost: free }]]) {
    test(`R15 correcting auto step 4 restores ${regime} GPT billing via ${mode}`, t => {
      const f = fixture(t)
      f.input.modelName = 'auto'
      const rows = [usage(1, 'gpt-5.4', 200000, billing), usage(3, 'gpt-5.4', 200000)]
      append(f.input, ...rows, usage(4, 'claude-sonnet-4-6', 15000, cloud))
      f.hook('PreInvocation', { invocationNum: 0 })
      assert.equal(f.state().modelSwitchStep, 3)
      assert.equal(f.state().provider, 'openai')
      replaceTranscript(f.input, mode, ...rows, usage(4, 'gpt-5.4', 200000))
      f.hook('PreInvocation', { invocationNum: 1 })
      const s = f.state()
      assert.equal(s.billingRegime, regime)
      assert.equal(s.thresholdTokens, 1812)
      assertArchived(f, 5, 1840)
    })
  }
}

test('R15 rolling growth retains only steps before the replacement and caps both arrays together', t => {
  const { input, hook, state } = fixture(t)
  input.modelName = 'gpt-5.4'
  const row = step => usage(step, input.modelName, step ** 2)
  const range = (first, last) => Array.from({ length: last - first + 1 }, (_, i) => i + first)
  append(input, ...range(1, 27).map(row))
  hook('PreInvocation', { invocationNum: 0 })
  assert.deepEqual(state().estimators.deltaSteps, range(8, 27))
  // Even the delta ending at step 24 is superseded. The new tail begins
  // there, so only the pair ending at step 25 can contribute fresh growth.
  const rows = [row(24), usage(25, input.modelName, 1076), row(26)]
  replaceTranscript(input, 'rename', ...rows)
  hook('PreInvocation', { invocationNum: 1 })
  assert.deepEqual(state().estimators.deltaSteps, [...range(8, 23), 25])
  assert.deepEqual(state().estimators.deltas, [...range(8, 23).map(n => 2 * n - 1), 500])
  append(input, ...range(27, 31).map(row))
  hook('PreInvocation', { invocationNum: 2 })
  assert.deepEqual(state().estimators.deltaSteps, [...range(10, 23), 25, ...range(27, 31)])
  assert.equal(state().estimators.deltas.length, 20)
})

test('R15 a legacy untagged bank survives a short continuation and a second correction', t => {
  const { f, priors } = claudeGrowth(t, 52000)
  update(f.root, f.input.conversationId, s => { delete s.estimators.deltaSteps })
  const first = usage(3, f.input.modelName, 175000)
  replaceTranscript(f.input, 'rename', first, usage(4, f.input.modelName, 175500))
  f.hook('PreInvocation', { invocationNum: 1 })
  assert.deepEqual(f.state().estimators.deltas, [...priors, 12000, 500])
  replaceTranscript(f.input, 'rewrite', first, usage(4, f.input.modelName, 180000))
  assertGrowthWarning(f, f.hook('PreInvocation', { invocationNum: 2 }), [...priors, 12000, 5000])
})

for (const removed of [false, true]) {
  test('R15 a host growth break survives a ' + (removed ? 'removed' : 'rejected') + ' boundary row', t => {
    const f = fixture(t)
    Object.assign(f.env, limits)
    f.input.modelName = 'gpt-5.4'
    const rows = [usage(1, f.input.modelName, 8000), usage(2, 'claude-sonnet-4-6', 15000)]
    append(f.input, ...rows)
    f.hook('PreInvocation', { invocationNum: 0 })
    f.hook('PreInvocation', { invocationNum: 1, modelName: 'claude-sonnet-4-6' })
    f.hook('PreInvocation', { invocationNum: 2 })
    assert.equal(f.state().explicitModelSwitchStep, 2)
    if (removed) rows.pop()
    replaceTranscript(f.input, 'rename', ...rows, usage(3, f.input.modelName, 180000))
    assertNoGrowthWarning(f, f.hook('PreInvocation', { invocationNum: 3 }))
  })
}

test('R16 an omitted billing step keeps the host card behind a newer transcript price', t => {
  const { input, hook, state } = fixture(t)
  input.modelName = 'auto'
  const first = usage(1, 'claude-sonnet-4-6', 8000)
  const next = usage(3, 'gpt-5.4', 200000)
  append(input, first, usage(2, 'gpt-5.4', 200000))
  hook('PreInvocation', { invocationNum: 0 })
  hook('SessionStart', { cost: free })
  replaceTranscript(input, 'rename', first, next)
  hook('PreInvocation', { invocationNum: 1 })
  assert.equal(state().hostBillingStep, 2)
  assert.equal(state().billingRegime, 'flat')
  replaceTranscript(input, 'rewrite', first, { ...next, ...cloud })
  hook('PreInvocation', { invocationNum: 2 })
  assert.equal(state().hostBillingStep, 2)
  assert.equal(state().billingRegime, 'known_cloud')
})

for (const mode of ['append', 'rewrite', 'rename', 'path change']) {
  test('R16 pinning the active GPT keeps earlier automatic Claude growth via ' + mode, t => {
    const f = fixture(t)
    Object.assign(f.env, limits)
    f.input.modelName = 'auto'
    const rows = [usage(1, 'claude-sonnet-4-6', 8000), usage(2, 'claude-sonnet-4-6', 52000),
      usage(3, 'gpt-5.4', 175000)]
    append(f.input, ...rows)
    f.hook('PreInvocation', { invocationNum: 0 })
    f.input.modelName = 'gpt-5.4'
    f.hook('PreInvocation', { invocationNum: 1 })
    extendTranscript(f.input, mode, rows, usage(4, f.input.modelName, 180000))
    const notice = f.hook('PreInvocation', { invocationNum: 2 })
    assertGrowthWarning(f, notice, [...new SessionEstimators().deltas, 12000, 5000])
    append(f.input, usage(5, 'claude-sonnet-4-6', 8000))
    f.hook('PreInvocation', { invocationNum: 3 })
    assert.equal(f.state().modelStep, 4)
    assert.deepEqual(snapshot(f.root, f.input.conversationId).transcriptSnapshot.rejectedSteps, ['5:claude-sonnet-4-6'])
  })

  test('R16 pinning GPT after an automatic round trip keeps its checkpoint retired via ' + mode, t => {
    const { input, hook, state } = fixture(t)
    input.modelName = 'auto'
    const rows = [usage(1, 'gpt-5.4', 150000), checkpoint2, usage(3, 'gpt-5.4', 8000),
      usage(4, 'claude-sonnet-4-6', 15000), usage(5, 'gpt-5.4', 8000)]
    append(input, ...rows)
    hook('PreInvocation', { invocationNum: 0 })
    input.modelName = 'gpt-5.4'
    hook('PreInvocation', { invocationNum: 1 })
    extendTranscript(input, mode, rows, usage(6, input.modelName, 140000))
    assert.deepEqual(hook('PreInvocation', { invocationNum: 2 }), {})
    const s = state()
    assert.equal(s.observedCeiling, undefined)
    assert.equal(s.ceiling, 240000)
    assert.equal(s.checkpointWarnTokens, 216000)
    assert.equal(s.compactions, 1)
  })

  for (const [event, extra] of selectorHooks) {
    for (const [regime, host] of [['local', ollama], ['flat', { cost: free }]]) {
      test(`R16 ${extra.toolCall?.name ?? event} keeps step 2 ${regime} billing through auto replay via ${mode}`, t => {
        const f = fixture(t)
        f.input.modelName = 'auto'
        const rows = [usage(1, 'claude-sonnet-4-6', 8000), usage(2, 'gpt-5.4', 200000)]
        append(f.input, ...rows)
        f.hook('PreInvocation', { invocationNum: 0 })
        f.hook(event, { ...extra, ...host })
        assert.equal(f.state().hostBillingStep, 2)
        extendTranscript(f.input, mode, rows, usage(3, 'gpt-5.4', 200000))
        f.hook('PreInvocation', { invocationNum: 2 })
        const s = f.state()
        assert.deepEqual(s.hostBilling, host)
        assert.equal(s.hostBillingStep, 2)
        assert.equal(s.billingRegime, regime)
        assert.equal(s.thresholdTokens, 1812)
        assertArchived(f, 4, 1840)
      })
    }
  }

  test('R16 a tool between the first warning reservation and write preserves delivery via ' + mode, t => {
    const { base, input, env, state, hook } = fixture(t)
    Object.assign(env, limits)
    input.modelName = 'auto[200k]'
    const rows = [usage(1, 'claude-sonnet-4-6', 8000), usage(2, 'gpt-5.4', 199000)]
    append(input, ...rows)
    const next = usage(3, 'gpt-5.4', 199000)
    const path = input.transcriptPath
    const target = mode === 'rename' || mode === 'path change' ? path + '.new' : path
    if (mode === 'path change') input.transcriptPath = target
    const toolInput = { ...input, hookEventName: 'PreToolUse', modelName: 'auto[1m]',
      toolCall: { name: 'mcp_lookup', id: 'interleaved' } }
    const data = (mode === 'append' ? [next] : [...rows, next]).map(row => JSON.stringify(row) + '\n').join('')
    // Interleave after the real CLI releases the reservation lock, before writeNotice reacquires it.
    const preload = join(base, 'interleave.cjs')
    writeFileSync(preload, `
      const fs = require('node:fs')
      const assert = require('node:assert/strict')
      const storage = require(process.cwd() + '/src/storage')
      const edit = storage.editSession
      storage.editSession = (...args) => {
        const result = edit(...args)
        const claim = storage.snapshot(args[0], args[1]).pendingDelivery
        assert.equal(claim.generation, -1)
        fs.writeFileSync(${JSON.stringify(target)}, ${JSON.stringify(data)}, { flag: '${mode === 'append' ? 'a' : 'w'}' })
        if (${mode === 'rename'}) fs.renameSync(${JSON.stringify(target)}, ${JSON.stringify(path)})
        const reply = require('node:child_process').execFileSync(process.execPath, ['src/hook-cli.js'],
          { input: JSON.stringify(${JSON.stringify(toolInput)}) })
        assert.deepEqual(JSON.parse(reply), {})
        assert.ok(claim.expiresAt > Date.now())
        return result
      }
    `)
    const output = run(process.execPath, ['--require', preload, 'src/hook-cli.js'], { env,
      input: JSON.stringify({ ...input, transcriptPath: path, hookEventName: 'PreInvocation', invocationNum: 0 }) })
    assert.equal(output.status, 0, output.stderr)
    assert.match(output.stdout, /live_compact_notice/)
    const s = state()
    assert.equal(s.modelStep, 3)
    assert.equal(s.promptTokens, 199000)
    assert.equal(s.checkpointWarnTokens, 188000)
    assert.equal(s.warnedAt, -1)
    assert.equal(s.pendingDelivery, undefined)
    assert.deepEqual(hook('PreInvocation', { invocationNum: 1 }), {})
  })
}

for (const selector of ['gpt-5.4[200k]', 'auto[200k]']) {
  for (const [event, extra] of selectorHooks) {
    for (const mode of ['append', 'rewrite', 'rename', 'path change']) {
      test(`R17 ${extra.toolCall?.name ?? event} excludes bare usage from ${selector} calibration via ${mode}`, t => {
        const f = fixture(t)
        f.input.modelName = 'gpt-5.4'
        const rows = [usage(1, 'gpt-5.4', 130000), usage(2, 'gpt-5.4', 145000)]
        for (const [invocationNum, row] of rows.entries()) {
          append(f.input, row)
          assert.deepEqual(f.hook('PreInvocation', { invocationNum }), {})
        }
        f.input.modelName = selector
        extendTranscript(f.input, mode, rows, usage(3, 'gpt-5.4', 144000))
        if (event !== 'PreInvocation') f.hook(event, extra)
        const notice = f.hook('PreInvocation', { invocationNum: 2 })
        const s = f.state()
        assert.equal(s.promptTokens, 144000)
        assert.equal(s.ceiling, 160000)
        assert.equal(s.checkpointWarnTokens, 136000)
        assert.equal(s.windowSwitchStep, 2)
        assert.match(JSON.stringify(notice), /live_compact_notice/)
        assertArchived(f, 4, 1500)
      })
    }
  }
}

function transcriptFirstWindow(t, mode, model, selector, first, second, event, extra) {
  const f = fixture(t)
  f.input.modelName = model
  const tagged = model + '[200k]'
  const rows = [usage(1, model, first), usage(2, tagged, second)]
  for (const [invocationNum, row] of rows.entries()) {
    append(f.input, row)
    assert.deepEqual(f.hook('PreInvocation', { invocationNum }), {})
  }
  f.input.modelName = selector
  f.hook(event, extra)
  extendTranscript(f.input, mode, rows, usage(3, tagged, 144000))
  const notice = f.hook('PreInvocation', { invocationNum: 3 })
  const s = f.state()
  assert.equal(s.modelStep, 3)
  assert.equal(s.promptTokens, 144000)
  return { f, s, notice }
}

for (const mode of ['append', 'rewrite', 'rename', 'path change']) {
  for (const selector of ['gpt-5.4[200k]', 'auto[200k]']) {
    for (const [event, extra] of selectorHooks) {
      test(`R18 ${extra.toolCall?.name ?? event} respects the transcript tag before ${selector} via ${mode}`, t => {
        const { f, s, notice } = transcriptFirstWindow(t, mode, 'gpt-5.4', selector, 145000, 130000, event, extra)
        assert.equal(s.ceiling, 160000)
        assert.equal(s.ratchetedCeiling, undefined)
        assert.equal(s.checkpointWarnTokens, 136000)
        assert.match(JSON.stringify(notice), /live_compact_notice/)
        assertArchived(f, 4, 1500)
      })
    }
  }

  for (const [model, second, ceiling, peakStep] of [
    ['deepseek', 131000, 173334, 1], ['gpt-5.4', 149000, 198667, 2]
  ]) {
    for (const selector of [model + '[200k]', 'auto[200k]']) {
      test(`R18 ${model} retains step ${peakStep} calibration before ${selector} via ${mode}`, t => {
        const { f, s, notice } = transcriptFirstWindow(t, mode, model, selector, 130000, second,
          'PreInvocation', { invocationNum: 2 })
        assert.equal(s.ceiling, ceiling)
        assert.equal(s.ratchetedCeiling, ceiling)
        assert.equal(snapshot(f.root, f.input.conversationId).transcriptSnapshot.ceilingStep, peakStep)
        assert.deepEqual(notice, {})
      })
    }
  }
}

// Exercise the same hook and on-disk session boundaries without spawning
// a separate process for every cell of the cross-product.
function matrixFixture(t) {
  const f = fixture(t)
  f.hook = (hookEventName, extra) => handle(f.root, { ...f.input, hookEventName, ...extra }, f.env)
  return f
}

const ceilingSettings = {
  CLI: { AGY_CLI_AUTO_COMPACT_OVERRIDE: '200K' },
  plugin: { AGY_LIVE_COMPACT_CEILING: '200K' },
  combined: { AGY_CLI_AUTO_COMPACT_OVERRIDE: '250K', AGY_LIVE_COMPACT_CEILING: '200K' }
}

function clearOverrides(env, overrides) {
  for (const key of Object.keys(overrides)) delete env[key]
}

function checkShortContinuation(f, mode, event, extra, overrides, edit) {
  const { input, hook, state, env } = f
  const tagged = 'gpt-5.4[200k]'
  input.modelName = tagged
  Object.assign(env, overrides)
  const rows = [usage(1, tagged, 8000), usage(2, tagged, 149000)]
  for (const [i, row] of rows.entries()) {
    append(input, row)
    hook('PreInvocation', { invocationNum: i })
  }
  if (overrides) {
    assert.equal(state().ceiling, 200000)
    assert.equal(state().ratchetedCeiling, undefined)
    clearOverrides(env, overrides)
    hook(event, event === 'PreInvocation' ? { invocationNum: 2 } : extra)
  }
  const peak = snapshot(f.root, input.conversationId)
  assert.equal(peak.ratchetedCeiling, 198667)
  assert.equal(peak.transcriptSnapshot.ceilingStep, 2)
  if (!overrides && event !== 'PreInvocation') hook(event, extra)
  if (edit) correctHistory(rows, edit)
  extendTranscript(input, mode, edit ? rows : [], usage(3, tagged, 144000))
  assert.deepEqual(hook('PreInvocation', { invocationNum: overrides ? 3 : 2 }), {})
  const s = state()
  assert.equal(s.modelStep, 3)
  assert.equal(s.ceiling, 198667)
  assert.equal(s.checkpointWarnTokens, 174667)
  assertInline(f, 4, 1500, tagged)
}

function checkCeilingOverride(f, mode, event, extra, temporary, edit, overrides = ceilingSettings.CLI) {
  const { input, hook, env, state } = f
  const tagged = 'gpt-5.4[200k]'
  input.modelName = tagged
  if (!temporary) Object.assign(env, overrides)
  const rows = [usage(1, tagged, 149000), usage(2, tagged, 130000)]
  const toolRow = { type: 'MCP_TOOL', step_index: 3, status: 'RUNNING' }
  for (const [invocationNum, row] of rows.entries()) {
    append(input, row)
    if (edit === 'tool' && invocationNum === 1) append(input, toolRow)
    assert.deepEqual(hook('PreInvocation', { invocationNum }), {})
  }
  assert.equal(state().ratchetedCeiling, temporary ? 198667 : undefined)
  if (temporary) Object.assign(env, overrides)
  else clearOverrides(env, overrides)
  if (event !== 'PreInvocation') hook(event, extra)
  if (edit === 'tool') rows.push({ ...toolRow, status: 'SUCCESS' })
  if (edit === 'split') rows[1] = usage(2, tagged, 129999, { cache_read_tokens: 1 })
  const step = rows.length + 1
  extendTranscript(input, mode, rows, usage(step, tagged, 144000))
  if (edit) assert.equal(fs.statSync(input.transcriptPath).size, edit === 'tool' ? 501 : 447)
  let notice = hook('PreInvocation', { invocationNum: 2 })
  if (temporary) {
    assert.equal(state().ceiling, 200000)
    assert.deepEqual(notice, {})
    clearOverrides(env, overrides)
    notice = hook('PreInvocation', { invocationNum: 3 })
  }
  const s = state()
  assert.equal(s.modelStep, step)
  assert.equal(s.promptTokens, 144000)
  assert.equal(s.ceiling, temporary ? 198667 : 160000)
  assert.equal(s.checkpointWarnTokens, temporary ? 174667 : 136000)
  if (temporary) {
    assert.deepEqual(notice, {})
    assertInline(f, step + 1, 1500, tagged)
  } else {
    assert.match(JSON.stringify(notice), /live_compact_notice/)
    assertArchived(f, step + 1, 1500, tagged)
  }
}

function checkMcpRoute(t, mode, event, extra, local, qualified, completion = {}, price) {
  const f = fixture(t)
  const { input, hook, state } = f
  const bare = 'gpt-5.4'
  const selected = 'openai/' + bare
  input.modelName = local ? 'auto' : bare
  const rows = local
    ? [usage(1, selected, 200000, ollama)]
    : [usage(1, bare, 200000, { provider: 'ollama' }), usage(2, bare, 200000, { provider: 'openai', cost: price })]
  for (const [invocationNum, row] of rows.entries()) {
    append(input, row)
    hook('PreInvocation', { invocationNum, cost: !local && invocationNum === 0 ? free : undefined })
  }
  const regime = local ? 'local' : 'known_cloud'
  const threshold = local ? 1812 : 1873
  assert.equal(state().billingRegime, regime)
  assert.equal(state().thresholdTokens, threshold)
  if (!local) {
    assert.equal(state().hostBilling?.cost, undefined)
    assert.deepEqual(state().cost, price)
  }
  input.modelName = selected
  if (event !== 'PreInvocation') hook(event, extra)
  extendTranscript(input, mode, rows, usage(rows.length + 1, bare, 200000))
  hook('PreInvocation', { invocationNum: rows.length })
  const s = state()
  assert.equal(s.modelStep, rows.length + 1)
  assert.equal(s.billingRegime, regime)
  assert.equal(s.thresholdTokens, threshold)
  const check = local ? assertArchived : assertInline
  check(f, rows.length + 2, 1840, qualified ? selected : bare, completion)
  const after = state()
  assert.equal(after.billingRegime, regime)
  assert.equal(after.thresholdTokens, threshold)
  assert.equal(after.provider, s.provider)
  assert.deepEqual(after.cost, s.cost)
  if (!local) assert.equal(after.hostBilling?.cost, undefined)
}

test('R21 replay refreshes the cache split and recalibrates a corrected peak', t => {
  const { input, hook, state, env } = fixture(t)
  input.modelName = 'gpt-5.4[200k]'
  append(input, usage(1, input.modelName, 149000))
  hook('PreInvocation', { invocationNum: 0 })
  env.AGY_CLI_AUTO_COMPACT_OVERRIDE = '200K'
  replaceTranscript(input, 'rewrite', usage(1, input.modelName, 148999, { cache_read_tokens: 1 }))
  hook('PreInvocation', { invocationNum: 1 })
  assert.equal(state().cacheReadTokens, 1)
  assert.equal(state().cacheHitRate, 1 / 149000)
  assert.equal(state().ratchetedCeiling, 198667)
  delete env.AGY_CLI_AUTO_COMPACT_OVERRIDE
  replaceTranscript(input, 'rename', usage(1, input.modelName, 130000))
  hook('PreInvocation', { invocationNum: 2 })
  assert.equal(state().ceiling, 160000)
  assert.equal(state().ratchetedCeiling, undefined)
})

test('R21 a short replacement retires the peak on a model, window or checkpoint boundary', t => {
  for (const next of ['claude-sonnet-4-6[200k]', 'gpt-5.4[1m]', 'checkpoint']) {
    const { input, hook, state } = fixture(t)
    input.modelName = 'auto'
    append(input, usage(1, 'gpt-5.4[200k]', 149000))
    hook('PreInvocation', { invocationNum: 0 })
    assert.equal(state().ratchetedCeiling, 198667)
    replaceTranscript(input, 'rewrite', next === 'checkpoint' ? checkpoint2 : usage(2, next, 8000))
    hook('PreInvocation', { invocationNum: 1 })
    assert.equal(state().ratchetedCeiling, undefined, next)
  }
})

test('R21 a paid transcript price retires a free host card even on the same provider', t => {
  const f = fixture(t)
  f.input.modelName = 'gpt-5.4'
  append(f.input, usage(1, f.input.modelName, 200000))
  f.hook('PreInvocation', { invocationNum: 0, provider: 'openai', cost: free })
  append(f.input, usage(2, f.input.modelName, 200000, { cost: paid }))
  f.hook('PreInvocation', { invocationNum: 1 })
  assert.equal(f.state().hostBilling?.cost, undefined)
  assertInline(f, 3, 1840, f.input.modelName, { provider: 'openai' })
  assert.deepEqual(f.state().cost, paid)
})

test('R21 an in-flight MCP registration cannot restore an obsolete host price', t => {
  const f = fixture(t)
  f.input.modelName = 'openai/gpt-5.4'
  append(f.input, usage(1, f.input.modelName, 200000, cloud))
  f.hook('PreInvocation', { invocationNum: 0 })
  const call = { toolCall: { name: 'mcp_lookup', id: 'pending' } }
  f.hook('PreToolUse', call)
  update(f.root, f.input.conversationId, s => {
    s.hostBilling = s.toolRouteBase.hostBilling = { cost: free }
  })
  assert.deepEqual(completeMcp(f, { ...call, provider: 'openai' }, 2, 1840), {})
  assert.equal(f.state().hostBilling?.cost, undefined)
  assert.deepEqual(f.state().cost, paid)
})

test('R22 cache corrections keep each row’s own overrides, including legacy CLI-only marks', t => {
  const { input, root, env, hook } = matrixFixture(t)
  const name = input.modelName = 'gpt-5.4[200k]'
  const rows = [usage(1, name, 149000), usage(2, name, 130000), usage(3, name, 120000)]
  const settings = [ceilingSettings.CLI, ceilingSettings.plugin, ceilingSettings.combined]
  for (const [i, row] of rows.entries()) {
    Object.assign(env, settings[i])
    append(input, row)
    hook('PreInvocation', { invocationNum: i })
    clearOverrides(env, settings[i])
  }
  const pairs = () => snapshot(root, input.conversationId).transcriptSnapshot.rowMarks.map(mark => mark.slice(3, 5))
  const history = [[200000, null], [null, 200000], [250000, 200000]]
  assert.deepEqual(pairs(), history)
  update(root, input.conversationId, s => { s.transcriptSnapshot.rowMarks[0].splice(4) })
  env.AGY_LIVE_COMPACT_CEILING = '180K'
  rows[1] = usage(2, name, 129999, { cache_read_tokens: 1 })
  replaceTranscript(input, 'rename', ...rows, usage(4, name, 144000))
  hook('PreInvocation', { invocationNum: 3 })
  assert.deepEqual(pairs(), [...history, [null, 180000]])
})

const premium = { input: 8, cacheRead: 0.4, output: 40 }
const routeChanges = [
  ['paid to free', cloud, { cost: free }, 'flat'],
  ['paid to paid', { ...cloud, cost: premium }, { provider: cloud.provider, cost: paid }, 'known_cloud'],
  ['free to paid', { ...cloud, cost: free }, { cost: paid }, 'known_cloud'],
  ['local to cloud', ollama, cloud, 'known_cloud'],
  ['cloud to local', cloud, ollama, 'local'],
  ['retained local', ollama, {}, 'local']
]

function correctHistory(rows, edit) {
  const row = rows[edit === 'replay' ? 0 : edit - 1]
  row.input_tokens--
  if (edit !== 'replay') row.cache_read_tokens++
}

for (const edit of [1, 2, 'replay']) {
  const change = edit === 'replay' ? 'an occupancy correction' : 'a cache split at step ' + edit
  test('R23 a peak learned after override removal survives ' + change, t => {
    for (const overrides of Object.values(ceilingSettings)) {
      checkShortContinuation(matrixFixture(t), 'rename', 'PreInvocation', {}, overrides, edit)
    }
  })

  test('R23 a later qualified pin preserves the original Ollama route after ' + change, t => {
    for (const completion of [{}, { provider: ollama.provider }]) {
      const f = matrixFixture(t)
      const { input, hook, state } = f
      const selected = 'openai/gpt-5.4'
      const rows = [usage(1, selected, 200000, ollama), usage(2, 'gpt-5.4', 200000)]
      input.modelName = 'auto'
      // A duplicate skipped at ingestion must not overwrite the accepted selector.
      if (edit === 'replay') rows.splice(1, 0, { ...rows[0] })
      append(input, ...rows.slice(0, -1))
      hook('PreInvocation', { invocationNum: 0 })
      input.modelName = selected
      append(input, rows.at(-1))
      hook('PreInvocation', { invocationNum: 1 })
      assert.equal(state().provider, ollama.provider)
      correctHistory(rows, edit)
      replaceTranscript(input, 'path change', ...rows, usage(3, 'gpt-5.4', 200000))
      hook('PreInvocation', { invocationNum: 2 })
      assert.equal(state().provider, ollama.provider)
      assertArchived(f, 4, 1840, selected, completion)
      assert.equal(state().billingRegime, 'local')
      assert.equal(state().thresholdTokens, 1812)
    }
  })
}

for (const [label, host, next, regime] of routeChanges) {
  test('R23 a tool window switch binds the new MCP call to the current card, ' + label, t => {
    for (const completed of [false, true]) {
      const f = matrixFixture(t)
      const { input, hook, state } = f
      const tagged = 'gpt-5.4[200k]'
      input.modelName = 'auto[200k]'
      append(input, usage(1, tagged, 200000))
      hook('PreInvocation', { invocationNum: 0, ...host })
      // Release the explicit provider pin before a different provider can take over.
      if (next.provider && next.provider !== host.provider) hook('PreInvocation', { invocationNum: 1 })
      append(input, usage(2, tagged, 200000, next))
      const old = { toolCall: { name: 'mcp_lookup', id: 'previous' } }
      hook('PreToolUse', old)
      if (completed) completeMcp(f, { ...old, cost: host.cost }, 3, 20)
      input.modelName = 'auto[1m]'
      const { provider, cost } = { ...host, ...next }
      const check = regime === 'known_cloud' ? assertInline : assertArchived
      check(f, 4, 1840, input.modelName, { provider })
      if (!completed) completeMcp(f, { ...old, ...host }, 3, 20)
      const s = state()
      assert.equal(s.modelStep, 2)
      assert.equal(s.billingRegime, regime)
      assert.equal(s.thresholdTokens, regime === 'known_cloud' ? 1873 : 1812)
      assert.deepEqual(s.cost, cost)
      assert.deepEqual(s.toolRouteBase.cost, cost)
    }
  })
}

test('R23 a saved pre-switch MCP base cannot override the current transcript card', t => {
  for (const register of [false, true]) {
    const f = matrixFixture(t)
    const { input, hook, state } = f
    input.modelName = 'auto[1m]'
    append(input, usage(1, 'gpt-5.4', 200000, { ...cloud, cost: free }))
    hook('PreInvocation', { invocationNum: 0 })
    const call = { toolCall: { name: 'mcp_lookup', id: 'previous' } }
    hook('PreToolUse', call)
    update(f.root, input.conversationId, s => { s.toolRouteBase = { ...cloud, hostBilling: cloud } })
    if (register) assertArchived(f, 3, 1840, input.modelName, { provider: cloud.provider })
    else assert.match(completeMcp(f, { ...call, provider: cloud.provider }, 2, 1840).overwriteResult, /shadow:ingress:/)
    assert.deepEqual(state().cost, free)
    assert.deepEqual(state().toolRouteBase?.cost, register ? free : undefined)
  }
})

test('R24 a skipped peak cannot restore a lifted ceiling override on replay or append', t => {
  for (const edit of ['dedup', 'usage', 'billing', 'append']) {
    const f = matrixFixture(t)
    const { input, env, hook, state } = f
    const name = input.modelName = 'gpt-5.4[200k]'
    const first = usage(1, name, 8000)
    const peak = usage(2, name, 149000)
    Object.assign(env, ceilingSettings.combined)
    append(input, first, peak, peak)
    hook('PreInvocation', { invocationNum: 0 })
    clearOverrides(env, ceilingSettings.combined)
    hook('PreInvocation', { invocationNum: 1 })
    assert.equal(state().ceiling, 198667)
    const next = usage(3, name, 144000)
    if (edit === 'usage') first.input_tokens--
    if (edit === 'billing') first.cost = paid
    if (edit === 'append') append(input, peak, next)
    else replaceTranscript(input, 'rename', first, peak, ...(edit === 'dedup' ? [] : [peak]), next)
    assert.deepEqual(hook('PreInvocation', { invocationNum: 2 }), {}, edit)
    const s = snapshot(f.root, input.conversationId)
    assert.deepEqual([s.ceiling, s.checkpointWarnTokens], [198667, 174667])
    const marks = s.transcriptSnapshot.rowMarks
    assert.deepEqual(marks[1].slice(3, 5), [null, null])
    assert.equal(marks.filter(mark => mark[2]).length, 3)
    assertInline(f, 4, 1500, name)
  }
})

test('R24 a vetoed transcript provider leaves the accepted route intact through replay', t => {
  for (const [prefix, card] of [['openai', ollama], ['ollama', cloud]]) {
    const f = matrixFixture(t)
    const { input, hook, state } = f
    const bare = 'gpt-5.4'
    const selected = prefix + '/' + bare
    const rows = [usage(1, bare, 8000), usage(2, selected, 200000, card)]
    input.modelName = 'auto'
    append(input, ...rows)
    hook('PreInvocation', { invocationNum: 0 })
    input.modelName = selected
    rows.push(usage(3, bare, 200000, { provider: card.provider }))
    append(input, rows[2])
    hook('PreInvocation', { invocationNum: 1 })
    const before = state()
    assert.equal(before.provider, card.provider)
    assert.deepEqual([before.hostBilling, before.hostBillingStep, before.hostRouteStep], [undefined, undefined, undefined])
    rows[0].input_tokens--
    replaceTranscript(input, 'rewrite', ...rows, usage(4, bare, 200000))
    hook('PreInvocation', { invocationNum: 2 })
    const after = state()
    assert.deepEqual([after.provider, after.baseUrl, after.cost], [card.provider, card.baseUrl, card.cost])
    assert.deepEqual([after.billingRegime, after.thresholdTokens], card === ollama ? ['local', 1812] : ['known_cloud', 1873])
    const check = card === ollama ? assertArchived : assertInline
    check(f, 5, 1840, selected)
  }
})

test('R25 a bare selector releases the historical namespace before qualified reselection', t => {
  const bare = 'gpt-5.4'
  for (const [prefix, card, check] of [['openai', ollama, assertInline], ['ollama', cloud, assertArchived]]) {
    for (const repeat of [true, false]) {
      const f = matrixFixture(t)
      const { input, hook, state } = f
      const selected = prefix + '/' + bare
      const rows = [usage(1, bare, 8000), usage(2, selected, 200000, card)]
      input.modelName = 'auto'
      append(input, ...rows)
      hook('PreInvocation', { invocationNum: 0 })
      input.modelName = selected
      rows.push(usage(3, bare, 200000, repeat ? { provider: card.provider } : {}))
      append(input, rows[2])
      hook('PreInvocation', { invocationNum: 1 })
      input.modelName = bare
      rows[0].input_tokens--
      replaceTranscript(input, 'rewrite', ...rows, usage(4, bare, 200000))
      hook('PreInvocation', { invocationNum: 2 })
      const released = state()
      assert.deepEqual([released.hookModelName, released.latestModel], [bare, bare])
      check(f, 5, 1840, selected)
      const s = state()
      assert.deepEqual([s.billingRegime, s.thresholdTokens], prefix === 'openai' ? ['known_cloud', 1873] : ['local', 1812])
    }
  }
})

test('R25 a price or endpoint alone leaves the selected provider in effect after release', t => {
  const bare = 'gpt-5.4'
  for (const card of [{ cost: paid }, { baseUrl: cloud.baseUrl }]) {
    for (const mode of ['append', 'rewrite', 'rename', 'path change']) {
      const f = matrixFixture(t)
      const { input, hook, state } = f
      input.modelName = 'ollama/' + bare
      hook('SessionStart', card)
      const first = usage(1, bare, 200000, { provider: 'openai' })
      append(input, first)
      hook('PreInvocation', { invocationNum: 0 })
      input.modelName = bare
      const next = usage(2, bare, 200000)
      if (mode === 'append') append(input, next)
      else replaceTranscript(input, mode, first, next)
      hook('PreInvocation', { invocationNum: 1 })
      const s = state()
      assert.deepEqual([s.provider, s.billingRegime, s.thresholdTokens], ['ollama', 'local', 1812], mode)
      assertArchived(f, 3, 1840)
    }
  }
})

for (const [previous, card, prompt, tokens] of [
  ['ollama/qwen3', {}, 200000, 1840],
  ['qwen3', { cost: free }, 200000, 1840],
  ['claude-sonnet-4-6[200k]', {}, 190000, 1500]
]) {
  test(`R26 replay clears billing and window on the automatic switch from ${previous} to GPT`, t => {
    const f = matrixFixture(t)
    const { input, hook, state } = f
    input.modelName = 'auto'
    const first = usage(1, previous, 8000, card)
    const second = usage(2, 'gpt-5.4', prompt)
    append(input, first, second)
    hook('PreInvocation', { invocationNum: 0 })
    input.modelName = second.model
    first.input_tokens--
    replaceTranscript(input, 'rewrite', first, second)
    assert.deepEqual(hook('PreInvocation', { invocationNum: 1 }), {})
    const s = state()
    assert.deepEqual([s.billingRegime, s.checkpointWarnTokens], ['known_cloud', 228000])
    assertInline(f, 3, tokens)
  })

  test(`R28 split rewrite clears historical ${previous} state when restoring the GPT pin`, t => {
    const f = matrixFixture(t)
    const { input, hook, state } = f
    input.modelName = 'auto'
    const first = usage(1, previous, 8000, card)
    const second = usage(2, 'gpt-5.4', prompt)
    append(input, first, second)
    hook('PreInvocation', { invocationNum: 0 })
    input.modelName = second.model
    hook('PreInvocation', { invocationNum: 1 })
    first.input_tokens--
    replaceTranscript(input, 'rewrite', first)
    fs.appendFileSync(input.transcriptPath, JSON.stringify(second).slice(0, -1))
    hook('PreInvocation', { invocationNum: 2 })
    fs.appendFileSync(input.transcriptPath, '}\n')
    append(input, usage(3, 'ollama/qwen3', 10000))
    assert.deepEqual(hook('PreInvocation', { invocationNum: 3 }), {})
    const s = state()
    assert.deepEqual([s.modelStep, s.promptTokens, s.billingRegime, s.checkpointWarnTokens],
      [2, prompt, 'known_cloud', 228000])
    assertInline(f, 4, tokens)
  })
}

for (const [label, billing, regime, threshold] of [
  ['zero price', { cost: free }, 'flat', 1812],
  ['Ollama', { provider: 'ollama' }, 'local', 1812],
  ['local endpoint', { baseUrl: 'http://127.0.0.1:11434' }, 'local', 1812],
  ['paid price', { cost: { ...paid, cacheRead: 1.25 } }, 'known_cloud', 2455]
]) {
  for (const saved of [false, true]) {
    test(`R29 split rewrite preserves ${saved ? 'saved' : 'new'} GPT billing for ${label}`, t => {
      const f = matrixFixture(t)
      const { input, hook, state } = f
      input.modelName = 'auto'
      const first = usage(1, 'qwen3', 8000)
      const second = usage(2, 'gpt-5.4', 200000)
      append(input, first, second)
      hook('PreInvocation', { invocationNum: 0 })
      input.modelName = second.model
      hook('PreInvocation', { invocationNum: 1, ...saved && billing })
      first.input_tokens--
      replaceTranscript(input, 'rewrite', first)
      fs.appendFileSync(input.transcriptPath, JSON.stringify(second).slice(0, -1))
      hook('PreInvocation', { invocationNum: 2, ...!saved && billing })
      assert.deepEqual(state().hostBilling, billing)
      fs.appendFileSync(input.transcriptPath, '}\n')
      hook('PreInvocation', { invocationNum: 3 })
      const s = state()
      assert.deepEqual([s.hostBilling, s.billingRegime, s.thresholdTokens], [billing, regime, threshold])
      if (regime === 'known_cloud') assertInline(f, 3, 2200)
      else assertArchived(f, 3, 1840)
    })
  }

  test(`R30 new GPT ${label} beats replayed billing but yields to step 3`, t => {
    const { input, hook, state } = matrixFixture(t)
    input.modelName = 'auto'
    const first = usage(1, 'qwen3', 8000)
    const historical = regime === 'known_cloud' ? { cost: free } : cloud
    const second = usage(2, 'gpt-5.4', 200000, historical)
    append(input, first, second)
    hook('PreInvocation', { invocationNum: 0 })
    input.modelName = second.model
    hook('PreInvocation', { invocationNum: 1 })
    first.input_tokens--
    replaceTranscript(input, 'rewrite', first)
    fs.appendFileSync(input.transcriptPath, JSON.stringify(second).slice(0, -1))
    hook('PreInvocation', { invocationNum: 2, ...billing })
    fs.appendFileSync(input.transcriptPath, '}\n')
    hook('PreInvocation', { invocationNum: 3 })
    const replayed = state()
    assert.deepEqual([replayed.billingRegime, replayed.thresholdTokens, replayed.hostBillingStep], [regime, threshold, 2])
    append(input, usage(3, second.model, 200000, historical))
    hook('PreInvocation', { invocationNum: 4 })
    const newer = state()
    assert.deepEqual([newer.billingRegime, newer.thresholdTokens],
      historical === cloud ? ['known_cloud', 1873] : ['flat', 1812])
  })

  for (const step of [2, 3]) {
    test(`R31 GPT ${label} survives replay of step ${step} after pinning at ${step - 1}`, t => {
      const { input, hook, state } = matrixFixture(t)
      const prefix = [usage(1, 'qwen3', 8000)]
      if (step === 3) prefix.push(usage(2, 'gpt-5.4', 200000))
      append(input, ...prefix)
      hook('PreInvocation', { invocationNum: 0, modelName: 'auto' })
      input.modelName = 'gpt-5.4'
      hook('PreInvocation', { invocationNum: 1 })
      const historical = regime === 'known_cloud' ? { cost: free } : cloud
      const row = usage(step, input.modelName, 200000, historical)
      append(input, row)
      hook('PreInvocation', { invocationNum: 2 })
      replaceTranscript(input, 'rewrite', ...prefix)
      fs.appendFileSync(input.transcriptPath, JSON.stringify(row).slice(0, -1))
      hook('PreInvocation', { invocationNum: 3, ...billing })
      fs.appendFileSync(input.transcriptPath, '}\n')
      hook('PreInvocation', { invocationNum: 4 })
      const replayed = state()
      assert.deepEqual([replayed.billingRegime, replayed.thresholdTokens, replayed.hostBillingStep], [regime, threshold, step])
      append(input, usage(step + 1, input.modelName, 200000, historical))
      hook('PreInvocation', { invocationNum: 5 })
      const newer = state()
      assert.deepEqual([newer.billingRegime, newer.thresholdTokens],
        historical === cloud ? ['known_cloud', 1873] : ['flat', 1812])
    })

    test(`R32 auto GPT ${label} survives replay of step ${step} but yields to step ${step + 1}`, t => {
      const { input, hook, state } = matrixFixture(t)
      input.modelName = 'auto'
      const historical = regime === 'known_cloud' ? { cost: free } : cloud
      const row = usage(step, 'gpt-5.4', 200000, historical)
      append(input, usage(1, row.model, 8000))
      if (step === 3) append(input, usage(2, row.model, 200000))
      append(input, row)
      hook('PreInvocation', { invocationNum: 0 })
      const text = readFileSync(input.transcriptPath, 'utf8')
      writeFileSync(input.transcriptPath, text.slice(0, -2))
      hook('PreInvocation', { invocationNum: 1, ...billing })
      fs.appendFileSync(input.transcriptPath, text.slice(-2))
      hook('PreInvocation', { invocationNum: 2 })
      const replayed = state()
      assert.deepEqual([replayed.billingRegime, replayed.thresholdTokens, replayed.hostBillingStep], [regime, threshold, step])
      append(input, { ...row, step_index: step + 1 })
      hook('PreInvocation', { invocationNum: 3 })
      const newer = state()
      assert.deepEqual([newer.billingRegime, newer.thresholdTokens],
        historical === cloud ? ['known_cloud', 1873] : ['flat', 1812])
    })
  }
}

for (const [name, prompt, card, tokens] of [
  ['ollama/qwen3', 10000, {}, 1840],
  ['ollama/qwen3', 200000, {}, 1840],
  ['qwen3', 200000, { cost: free }, 1840],
  ['claude-sonnet-4-6[200k]', 190000, {}, 1500]
]) {
  test(`R27 mixed replay rejects ${name} at ${prompt} tokens after pinning GPT`, t => {
    const f = matrixFixture(t)
    const { input, hook, state } = f
    input.modelName = 'auto'
    const first = usage(1, 'qwen3', 8000)
    const second = usage(2, 'gpt-5.4', 200000)
    append(input, first, second)
    hook('PreInvocation', { invocationNum: 0 })
    input.modelName = second.model
    first.input_tokens--
    replaceTranscript(input, 'rewrite', first, second, usage(3, name, prompt, card))
    assert.deepEqual(hook('PreInvocation', { invocationNum: 1 }), {})
    const s = state()
    assert.deepEqual([s.modelStep, s.promptTokens, s.billingRegime, s.checkpointWarnTokens],
      [2, 200000, 'known_cloud', 228000])
    assertInline(f, 4, tokens)
  })
}

function checkPriceChange(f, mode, event, extra, host, next, regime, completion) {
  const { input, hook, state } = f
  const bare = 'gpt-5.4'
  input.modelName = bare
  const first = usage(1, bare, 200000)
  const second = usage(2, bare, 200000, next)
  append(input, first)
  hook('PreInvocation', { invocationNum: 0, ...host })
  assert.deepEqual(state().cost, host.cost)
  append(input, second)
  hook('PreInvocation', { invocationNum: 1 })
  const { provider, baseUrl, cost } = { ...host, ...next }
  input.modelName = provider + '/' + bare
  if (event !== 'PreInvocation') hook(event, extra)
  extendTranscript(input, mode, [first, second], usage(3, bare, 200000))
  hook('PreInvocation', { invocationNum: 2 })
  const check = () => {
    const s = state()
    assert.equal(s.billingRegime, regime)
    assert.equal(s.thresholdTokens, regime === 'known_cloud' ? 1873 : 1812)
    assert.equal(s.provider, provider)
    assert.equal(s.baseUrl, baseUrl)
    assert.deepEqual(s.cost, cost)
  }
  check()
  const offload = regime === 'known_cloud' ? assertInline : assertArchived
  offload(f, 4, 1840, input.modelName, completion)
  check()
  if (next.cost) assert.deepEqual(state().hostBilling?.cost, completion.cost?.output == null ? undefined : cost)
}

for (const [from, to] of [[ollama, cloud], [cloud, ollama]]) {
  for (const [field, other] of [['provider', 'baseUrl'], ['baseUrl', 'provider']]) {
    test(`R22 a change to ${to.provider} via ${field} retires the host's old ${other}`, t => {
      const f = matrixFixture(t)
      const { input, hook, state } = f
      input.modelName = 'gpt-5.4'
      append(input, usage(1, input.modelName, 200000, { [field]: from[field] }))
      hook('PreInvocation', { invocationNum: 0, [other]: from[other], cost: from.cost })
      const route = { [field]: to[field] }
      append(input, usage(2, input.modelName, 200000, { ...route, cost: to.cost }))
      hook('PreInvocation', { invocationNum: 1 })
      const check = to === cloud ? assertInline : assertArchived
      check(f, 3, 1840, input.modelName, route)
      assert.equal(state()[other], undefined)
      assert.deepEqual(state().hostBilling, route)
      assert.deepEqual(state().cost, to.cost)
    })
  }
}

for (const [name, cost] of [['free', free], ['paid', paid]]) {
  test(`R22 a saved MCP registration cannot replace the current ${name} price with an old paid card`, t => {
    const f = matrixFixture(t)
    f.input.modelName = 'gpt-5.4'
    append(f.input, usage(1, f.input.modelName, 200000, { ...cloud, cost }))
    f.hook('PreInvocation', { invocationNum: 0 })
    const call = { toolCall: { name: 'mcp_lookup', id: 'pending' } }
    f.hook('PreToolUse', call)
    update(f.root, f.input.conversationId, s => {
      s.hostBilling = s.toolRouteBase.hostBilling = { ...cloud, cost: premium }
    })
    const reply = completeMcp(f, { ...call, provider: cloud.provider }, 2, 1840)
    if (cost === free) assert.match(reply.overwriteResult, /shadow:ingress:/)
    else assert.deepEqual(reply, {})
    assert.equal(f.state().hostBilling?.cost, undefined)
    assert.deepEqual(f.state().cost, cost)
  })
}

for (const [field, metadata] of [['provider', { provider: cloud.provider }], ['endpoint', { endpoint: cloud.baseUrl }]]) {
  test(`R22 a matching ${field} at MCP registration cannot revive an old session price`, t => {
    const f = matrixFixture(t)
    f.input.modelName = 'gpt-5.4'
    append(f.input, usage(1, f.input.modelName, 200000, { ...cloud, cost: free }))
    f.hook('PreInvocation', { invocationNum: 0 })
    update(f.root, f.input.conversationId, s => { s.hostBilling = cloud })
    const call = { toolCall: { name: 'mcp_lookup', id: 'upgrade' }, ...metadata }
    f.hook('PreToolUse', call)
    assert.deepEqual(f.state().cost, free)
    assert.match(completeMcp(f, call, 2, 1840).overwriteResult, /shadow:ingress:/)
    assert.equal(f.state().hostBilling?.cost, undefined)
    assert.deepEqual(f.state().cost, free)
  })
}

test('R22 a qualified MCP tool cannot reselect a displaced host price', t => {
  const f = matrixFixture(t)
  f.input.modelName = 'gpt-5.4'
  append(f.input, usage(1, f.input.modelName, 200000))
  f.hook('PreInvocation', { invocationNum: 0, ...cloud, cost: premium })
  append(f.input, usage(2, f.input.modelName, 200000, ollama))
  f.hook('PreInvocation', { invocationNum: 1 })
  assert.equal(f.state().billingRegime, 'local')
  assertInline(f, 3, 1840, 'openai/gpt-5.4')
  assert.equal(f.state().cost, undefined)
  assert.equal(f.state().baseUrl, undefined)
})

test('R22 an explicit new MCP price can replace a newer transcript price', t => {
  const f = matrixFixture(t)
  f.input.modelName = 'gpt-5.4'
  append(f.input, usage(1, f.input.modelName, 200000))
  f.hook('PreInvocation', { invocationNum: 0, ...cloud, cost: premium })
  append(f.input, usage(2, f.input.modelName, 200000, { cost: free }))
  f.hook('PreInvocation', { invocationNum: 1 })
  assert.equal(f.state().billingRegime, 'flat')
  assertInline(f, 3, 1840, f.input.modelName, { cost: paid })
  assert.deepEqual(f.state().hostBilling.cost, paid)
  assert.deepEqual(f.state().cost, paid)
})

for (const mode of ['append', 'rewrite', 'rename', 'path change']) {
  for (const [event, extra] of selectorHooks) {
    const via = (extra.toolCall?.name ?? event) + ' via ' + mode
    for (const temporary of [false, true]) {
      const override = temporary ? 'temporary' : 'removed'
      test(`R19 ${override} CLI override preserves calibration at ${via}`, t => {
        checkCeilingOverride(fixture(t), mode, event, extra, temporary)
      })
      if (mode !== 'append') {
        test(`R20 ${override} CLI override survives a tool status edit at ${via}`, t => {
          checkCeilingOverride(fixture(t), mode, event, extra, temporary, 'tool')
        })
        test(`R21 ${override} CLI override survives a cache split at ${via}`, t => {
          checkCeilingOverride(fixture(t), mode, event, extra, temporary, 'split')
        })
      }
    }

    test(`R21 short continuation retains the step 2 peak at ${via}`, t => {
      checkShortContinuation(fixture(t), mode, event, extra)
    })

    for (const [name, overrides] of Object.entries(ceilingSettings)) {
      test(`R22 short continuation after removing ${name} at the peak at ${via}`, t => {
        checkShortContinuation(matrixFixture(t), mode, event, extra, overrides)
      })
      // R21 already covers both directions for CLI alone.
      if (mode === 'append' || name === 'CLI') continue
      for (const temporary of [false, true]) {
        const change = temporary ? 'temporary' : 'removed'
        test(`R22 ${change} ${name} override survives a cache split at ${via}`, t => {
          checkCeilingOverride(matrixFixture(t), mode, event, extra, temporary, 'split', overrides)
        })
      }
    }

    for (const [change, host, next, regime] of routeChanges) {
      const { provider, baseUrl, cost } = { ...host, ...next }
      for (const [field, completion] of Object.entries({
        qualified: {}, provider: { provider }, baseUrl: { baseUrl }, endpoint: { endpoint: baseUrl + '/v1' },
        partial: { provider_id: provider, cost: { input: 1 } }, confirmation: { cost }
      })) {
        test(`R22 MCP ${change} with ${field} at ${via}`, t => {
          checkPriceChange(matrixFixture(t), mode, event, extra, host, next, regime, completion)
        })
      }
    }

    for (const [label, completion, price] of [
      ['provider', { provider: 'openai' }],
      ['endpoint', { baseUrl: 'https://api.openai.com/v1' }],
      ['provider after paid usage', { provider: 'openai' }, paid]
    ]) {
      test(`R21 MCP ${label} cannot revive a retired price at ${via}`, t => {
        checkMcpRoute(t, mode, event, extra, false, true, completion, price)
      })
    }

    for (const local of [false, true]) {
      const route = local ? 'retained local route' : 'retired zero-cost card'
      test(`R19 ${route} at ${via}`, t => {
        checkMcpRoute(t, mode, event, extra, local, false)
      })
      test(`R20 qualified MCP completion with ${route} at ${via}`, t => {
        checkMcpRoute(t, mode, event, extra, local, true)
      })
    }
  }
}

for (const mode of ['append', 'rewrite', 'rename', 'path change']) {
  test('R19 one tail read parses only new rows after a verified ' + mode, t => {
    const { input } = fixture(t)
    const s = { lastCheckpointStep: -1 }
    const rows = [{ source: 'USER', text: 'x'.repeat(2 * 1024 * 1024) },
      usage(1, 'gpt-5.4', 149000), { source: 'USER', text: 'x'.repeat(8192) }]
    append(input, ...rows)
    observeInvocation(s, scanTranscript(s, input.transcriptPath), false)
    const next = usage(2, 'gpt-5.4', 130000)
    extendTranscript(input, mode, rows, next)
    const size = fs.statSync(input.transcriptPath).size
    const read = t.mock.method(fs, 'readSync')
    const parse = t.mock.method(JSON, 'parse')
    const sample = scanTranscript(s, input.transcriptPath)
    observeInvocation(s, sample, false)
    assert.deepEqual(read.mock.calls.map(c => [c.arguments[4], c.arguments[3], c.result]),
      [[size - TAIL, TAIL, TAIL]])
    assert.deepEqual(parse.mock.calls.map(c => c.arguments[0]), [JSON.stringify(next)])
    assert.ok(!sample.replay)
    assert.equal(s.modelStep, 2)
    read.mock.restore()
    parse.mock.restore()

    // Editing the visible row leaves the final 4 KiB before the cursor intact.
    rows[1].input_tokens = 120000
    replaceTranscript(input, mode === 'append' ? 'rewrite' : mode, ...rows, next, usage(3, 'gpt-5.4', 140000))
    assert.equal(scanTranscript(s, input.transcriptPath).replay, true)
  })
}

for (const mode of ['rename', 'path change']) {
  test('R19 short overlap without a surviving MODEL row continues on ' + mode, t => {
    const { input } = fixture(t)
    const s = { lastCheckpointStep: -1 }
    const rows = [usage(1, 'deepseek', 149000), { source: 'USER', text: 'p'.repeat(8192) }]
    append(input, ...rows)
    observeInvocation(s, scanTranscript(s, input.transcriptPath), false)
    const next = usage(2, 'deepseek', 9000)
    const pad = { source: 'USER', text: '' }
    pad.text = 'p'.repeat(TAIL - 1024 - Buffer.byteLength(JSON.stringify(pad) + '\n' + JSON.stringify(next) + '\n'))
    extendTranscript(input, mode, rows, pad, next)
    const sample = scanTranscript(s, input.transcriptPath)
    assert.equal(s.transcriptOffset - sample.tailStart, 1024)
    assert.ok(!sample.replay)
    observeInvocation(s, sample, false)
    assert.equal(s.ratchetedCeiling, 198667)
  })
}

test('R19 a renamed prefix can end in a complete or partial line without a newline', t => {
  const { input } = fixture(t)
  const s = { lastCheckpointStep: -1 }
  const rows = [usage(1, 'gpt-5.4', 149000), usage(2, 'gpt-5.4', 130000), usage(3, 'gpt-5.4', 144000)]
  const text = rows.map(row => JSON.stringify(row)).join('\n')
  const cut = text.lastIndexOf('\n')
  const scan = data => {
    writeFileSync(input.transcriptPath + '.new', data)
    renameSync(input.transcriptPath + '.new', input.transcriptPath)
    const sample = scanTranscript(s, input.transcriptPath)
    assert.ok(!sample.replay)
    observeInvocation(s, sample, false)
    return s.modelStep
  }
  assert.equal(scan(text.slice(0, cut)), 2)
  assert.equal(scan(text.slice(0, -1)), 2)
  assert.equal(scan(text + '\n'), 3)
})

test('R19 an appended checkpoint with an earlier step still rebuilds the interval', t => {
  const { input } = fixture(t)
  const s = { lastCheckpointStep: -1 }
  const rows = [usage(1, 'gpt-5.4', 150000), usage(3, 'gpt-5.4', 8000)]
  append(input, ...rows)
  observeInvocation(s, scanTranscript(s, input.transcriptPath), false)
  replaceTranscript(input, 'rename', ...rows, checkpoint2)
  const sample = scanTranscript(s, input.transcriptPath)
  assert.equal(sample.replay, true)
  observeInvocation(s, sample, false)
  assert.equal(s.observedCeiling, 150000)
  assert.equal(s.occupancyValid, true)
  assert.equal(s.modelStep, 3)
})

test('R19 equal normalized rows cannot hide a changed byte before the cursor', t => {
  const { input } = fixture(t)
  const s = { lastCheckpointStep: -1 }
  const row = usage(1, 'gpt-5.4', 130000)
  append(input, { source: 'USER', text: 'one' }, row)
  observeInvocation(s, scanTranscript(s, input.transcriptPath), false)
  replaceTranscript(input, 'rewrite', { source: 'USER', text: 'two' }, row, usage(2, 'gpt-5.4', 144000))
  const sample = scanTranscript(s, input.transcriptPath)
  assert.equal(sample.prefixUnchanged, false)
  assert.ok(!sample.replay)
  assert.deepEqual(sample.newRows.map(row => row.step), [2])
  // A changed MODEL type still requires replay even with identical counts.
  replaceTranscript(input, 'rewrite', { source: 'USER', text: 'one' }, { ...row, type: 'OTHER' })
  assert.equal(scanTranscript(s, input.transcriptPath).replay, true)
})

test('R20 historical MODEL and CHECKPOINT changes still require replay', t => {
  const { input } = fixture(t)
  const s = { lastCheckpointStep: -1 }
  const first = usage(1, 'gpt-5.4[200k]', 130000, cloud)
  const last = usage(4, 'gpt-5.4', 10000)
  append(input, first, checkpoint2, last)
  observeInvocation(s, scanTranscript(s, input.transcriptPath), false)
  for (const edit of [
    { step_index: 0 }, { type: 'OTHER' }, { model: 'deepseek[200k]' }, { model: 'gpt-5.4[1m]' },
    { input_tokens: 129999 }, { input_tokens: 129999, cache_read_tokens: 2 },
    { provider: 'ollama' }, { baseUrl: ollama.baseUrl }, { cost: free }
  ]) {
    replaceTranscript(input, 'rewrite', { ...first, ...edit }, checkpoint2, last)
    assert.equal(scanTranscript(s, input.transcriptPath).replay, true, JSON.stringify(edit))
  }
  for (const rows of [
    [checkpoint2, last], [first, last], [first, { ...checkpoint2, step_index: 3 }, last],
    [first, checkpoint2, last, usage(3, 'gpt-5.4', 1000)], [first, checkpoint2, last, checkpoint2]
  ]) {
    replaceTranscript(input, 'rename', ...rows)
    assert.equal(scanTranscript(s, input.transcriptPath).replay, true)
  }
})

test('R23 a cache-only prefix edit continues past a checkpoint without replay', t => {
  const { input } = fixture(t)
  const s = { lastCheckpointStep: -1 }
  const first = usage(1, 'gpt-5.4[200k]', 130000, cloud)
  const last = usage(4, 'gpt-5.4', 10000)
  append(input, first, checkpoint2, last)
  observeInvocation(s, scanTranscript(s, input.transcriptPath), false)
  correctHistory([first], 1)
  replaceTranscript(input, 'rewrite', first, checkpoint2, last, usage(5, 'gpt-5.4', 8000))
  const sample = scanTranscript(s, input.transcriptPath)
  assert.ok(!sample.replay)
  assert.equal(sample.verifiedRows, 3)
  assert.deepEqual(sample.newRows.map(row => row.step), [5])
  observeInvocation(s, sample, false)
  assert.equal(s.observedCeiling, 130000)
  assert.equal(s.compactions, 1)
})

for (const prompt of [186499, 186500, 187000, 188000, 199000]) {
  test(`R21 v0.2.5 upgrade during a continuous slide at ${prompt} tokens`, t => {
    const f = fixture(t)
    const { input, hook, env, state } = f
    env.AGY_CLI_AUTO_COMPACT_OVERRIDE = '200K'
    input.modelName = 'gpt-5.4'
    const invoke = legacyHook(f)
    append(input, usage(1, input.modelName, prompt))
    invoke(0)
    const user = { source: 'USER', step_index: 2, content: 'x'.repeat(131072) }
    append(input, user)
    invoke(1)
    const before = state()
    assert.equal(snapshot(f.root, input.conversationId).transcriptSnapshot, undefined)
    assert.equal(before.occupancyValid, true)
    const { size: previous, ino: inode } = fs.statSync(input.transcriptPath)
    assert.equal(previous, before.transcriptOffset)
    append(input, { ...user, step_index: 3 })
    const { size, ino } = fs.statSync(input.transcriptPath)
    assert.equal(ino, inode)
    assert.equal(size - previous, 131118)
    assert.equal(previous - (size - TAIL), 131026)
    hook('PreInvocation', { invocationNum: 2 })
    const s = state()
    assert.equal(s.occupancyValid, true)
    assert.equal(s.modelStep, 1)
    assert.equal(s.promptTokens, prompt)
    assert.equal(s.ceiling, 200000)
    const check = prompt < 186500 ? assertInline : assertArchived
    check(f, 4, 1500)
  })

  test(`R20 continuous tail slide preserves pressure at ${prompt} tokens`, t => {
    const f = fixture(t)
    const { input, hook, env, state } = f
    env.AGY_CLI_AUTO_COMPACT_OVERRIDE = '200K'
    input.modelName = 'gpt-5.4'
    append(input, usage(1, input.modelName, prompt))
    hook('PreInvocation', { invocationNum: 0 })
    for (const step_index of [2, 3]) {
      const previous = state().transcriptOffset
      append(input, { source: 'USER', step_index, content: 'x'.repeat(131072) })
      const size = fs.statSync(input.transcriptPath).size
      assert.equal(size - previous, 131118)
      if (step_index === 3) assert.equal(previous - (size - TAIL), 131026)
      hook('PreInvocation', { invocationNum: step_index - 1 })
      assert.equal(state().occupancyValid, true)
      assert.equal(state().promptTokens, prompt)
    }
    const check = prompt < 186500 ? assertInline : assertArchived
    check(f, 4, 1500)
  })
}

test('R21 legacy slides invalidate pressure on a gap, checkpoint or host switch in one read', t => {
  for (const boundary of ['overlap', 'unchanged', 'gap', 'checkpoint', 'switch']) {
    const f = fixture(t)
    const { input, hook, env, state } = f
    env.AGY_CLI_AUTO_COMPACT_OVERRIDE = '200K'
    input.modelName = 'gpt-5.4'
    append(input, usage(1, input.modelName, 187000), { source: 'USER', content: 'x'.repeat(131072) })
    const legacy = legacyHook(f)
    legacy(0)
    fs.appendFileSync(input.transcriptPath, ' '.repeat(boundary === 'gap' ? TAIL : 131117) + '\n')
    if (boundary === 'unchanged') legacy(1)
    const before = snapshot(f.root, input.conversationId)
    assert.equal(before.occupancyValid, true)
    if (boundary === 'checkpoint') append(input, checkpoint2)
    if (boundary === 'switch') input.modelName = 'claude-sonnet-4-6'
    const size = fs.statSync(input.transcriptPath).size
    const read = t.mock.method(fs, 'readSync')
    scanTranscript(before, input.transcriptPath)
    read.mock.restore()
    assert.deepEqual(read.mock.calls.map(c => [c.arguments[4], c.arguments[3], c.result]),
      [[size - TAIL, TAIL, TAIL]])
    hook('PreInvocation', { invocationNum: boundary === 'unchanged' ? 2 : 1 })
    assert.equal(state().occupancyValid, boundary === 'overlap' || boundary === 'unchanged', boundary)
    assert.equal(state().observedCeiling, undefined)
  }
})

test('R20 a contiguous read keeps pressure up to a checkpoint, an unseen byte invalidates it', t => {
  for (const gap of [0, 1]) {
    const { input } = fixture(t)
    const s = { lastCheckpointStep: -1, hookPolicy: limits }
    const scan = () => observeInvocation(s, scanTranscript(s, input.transcriptPath), false)
    append(input, usage(1, 'gpt-5.4', 187000))
    scan()
    const pad = { source: 'USER', text: '' }
    pad.text = 'x'.repeat(TAIL + gap - Buffer.byteLength(JSON.stringify(pad) + '\n'))
    append(input, pad)
    scan()
    assert.equal(s.occupancyValid, !gap)
    assert.equal(worthOffloading(s, card), !gap)
    append(input, checkpoint2)
    scan()
    assert.equal(s.occupancyValid, false)
    assert.equal(s.observedCeiling, undefined)
    assert.equal(worthOffloading(s, card), false)
  }
})
