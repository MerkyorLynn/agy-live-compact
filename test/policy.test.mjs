import test from 'node:test'
import assert from 'node:assert/strict'
import { SessionEstimators, bank, configure, economics, observeFiles, observeInvocation, observeRecall,
  registerOffload, resolvePriceRates, mayOffload, worthOffloading } from '../src/penro-policy.js'
import { isPureRead } from '../src/penro-read-targets.js'
import { computeBashIngressThreshold, shouldOffloadMeasuredIngress } from '../src/penro-rates.js'
import { resetPolicyEnv } from './support.mjs'

test.beforeEach(resetPolicyEnv)

test('append-only recall charges both first input and subsequent KV carry in both cost gates', () => {
  const rates = [10, 1, 50]
  // One 1K estimated reload costs 231100 up front and 10000 in subsequent calls.
  assert.equal(computeBashIngressThreshold(rates, 1, 200000, 10, 650, 0.1), 1856)
  // 1700 saved tokens * 20 vs q * (58100 up front + 20000 for carrying 2K).
  const measured = q => shouldOffloadMeasuredIngress(rates, 1, 17000, 10, 2000, 300, q, 12000, 180)
  assert.ok(measured(0.43))
  assert.equal(measured(0.44), false)
  // Only the capped part of a large archive is carried on recall.
  assert.ok(shouldOffloadMeasuredIngress(rates, 1, 17000, 10, 15000, 300, 0.85, 12000, 180))
})

test('immediate recalls lift the low-pressure threshold even after 77 expired offloads', () => {
  for (const misses of [0, 77]) {
    let s = { promptTokens: 17000, observedCeiling: 258000, calls: 1, latestModel: 'gemini-4-carbon-high' }
    for (let i = 0; i < misses; i++) bank(s).observeOffload(false)
    const before = economics(s)
    const output = tokens => ({ tokens, savedTokens: tokens - 250, bodyTokens: 140, exitCode: 0 })
    assert.equal(before.q, misses ? 1 / 22 : 0.1)
    assert.equal(worthOffloading(s, output(1370)), false)
    assert.ok(worthOffloading(s, output(1800)))
    for (let i = 0; i < (misses ? 4 : 1); i++) {
      const target = 'ingress:' + String(i).padStart(32, '0')
      const prior = economics(s)
      assert.ok(worthOffloading(s, output(1800)))
      registerOffload(s, target)
      s = JSON.parse(JSON.stringify(s))
      observeRecall(s, { target })
      observeRecall(s, { target })
      assert.equal(s.recallHits, i + 1)
      assert.equal(s.reused, i + 1)
      assert.ok(economics(s).q > prior.q)
      assert.ok(economics(s).thresholdTokens > prior.thresholdTokens)
    }
    assert.equal(worthOffloading(s, output(1800)), false)
    assert.ok(worthOffloading(s, output(16000)))
  }
})

test('ceiling precedence, decimal shorthand and invalid values control all physical limits', () => {
  const host = 'AGY_CLI_AUTO_COMPACT_OVERRIDE'
  const plugin = 'AGY_LIVE_COMPACT_CEILING'
  for (const observedCeiling of [undefined, 31999, -12, 64000.5, '100000', Infinity]) {
    assert.equal(economics({ observedCeiling }).ceiling, 170000)
  }
  const s = { observedCeiling: 40000, observedCeilingStep: 3, lastCheckpointStep: 3,
    observedCeilingModel: 'test', latestModel: 'test' }
  assert.equal(economics(s).ceiling, 170000)
  process.env[plugin] = '32K'
  assert.equal(economics(s).ceiling, 32000)
  assert.equal(economics(s).brakingMargin, 11200)
  assert.equal(economics(s).checkpointWarnTokens, 23040)
  delete process.env[plugin]
  process.env[host] = '258K'
  for (const v of ['', '0', '1', '31.999K', '0M', '1Kjunk', '12.5', '-1', '2e5', '9007199254740992M']) {
    process.env[plugin] = v
    assert.equal(economics(s).ceiling, 258000)
  }
  const details = { tokens: 1500, savedTokens: 1150, bodyTokens: 200 }
  assert.equal(worthOffloading({ promptTokens: 244499 }, details), false)
  assert.equal(worthOffloading({ promptTokens: 244500 }, details), true)
  for (const [v, expected] of [['1M', 1000000], [' 275k ', 275000], ['0.5m', 500000], ['123456', 123456]]) {
    process.env[plugin] = v
    assert.equal(economics(s, { [plugin]: v }).ceiling, expected)
    assert.equal(economics(s).ceiling, Math.min(expected, 258000))
    assert.equal(economics(s).checkpointWarnTokens, Math.min(expected, 258000) - 12000)
  }
  delete process.env[plugin]
  process.env[host] = '1'
  assert.equal(economics(s).ceiling, 170000)
})

test('a larger plugin window cannot lift either warning bound past the native window', () => {
  const env = { AGY_LIVE_COMPACT_CEILING: '1M', AGY_CLI_AUTO_COMPACT_OVERRIDE: '258K' }
  for (const [requested, expected] of [['1', 185760], ['980000', 246000], ['220000', 220000]]) {
    const p = economics({}, { ...env, AGY_LIVE_COMPACT_WARN_TOKENS: requested })
    assert.equal(p.ceiling, 258000)
    assert.equal(p.checkpointWarnTokens, expected)
  }
})

test('latest and experimental reserve the adaptive slice below 65 percent, paper-v1 stays frozen', () => {
  for (const preset of ['latest', 'experimental', 'paper-v1']) {
    const s = { preset, promptTokens: 64999 }
    const env = { AGY_LIVE_COMPACT_CEILING: '100K' }
    assert.equal(economics(s, env).thresholdTokens, preset === 'paper-v1' ? 1300 : 1750)
    assert.equal(mayOffload(s, { tokens: 1400 }, env), preset === 'paper-v1')
    s.promptTokens++
    assert.equal(economics(s, env).thresholdTokens, 1300)
    s.promptTokens = 0
    bank(s).observeOffload(true)
    const p = economics(s, env)
    assert.equal(p.thresholdTokens, preset === 'paper-v1' ? 1300 : 1650 + Math.round(p.q * 1000))
  }
})

test('v0.2.3 saved latest stays session-bound while v0.2.4 inferred defaults follow the hook', () => {
  const env = { AGY_LIVE_COMPACT_PRESET: 'experimental' }
  const legacy = { preset: 'latest' }
  assert.equal(economics(legacy, env).preset, 'latest')
  assert.equal(legacy.presetSource, 'session')
  const fresh = {}
  assert.equal(economics(fresh, {}).preset, 'latest')
  assert.equal(fresh.presetSource, 'environment')
  const restored = JSON.parse(JSON.stringify(fresh))
  assert.equal(economics(restored, env).preset, 'experimental')
  configure(restored, { preset: 'latest' })
  assert.equal(restored.presetSource, 'session')
  assert.equal(economics(restored, env).preset, 'latest')
})

test('one feedback entry per source and turn across serialization, including native reads', () => {
  const target = 'ingress:' + 'a'.repeat(32)
  let s = { preset: 'latest', calls: 1, recent: [{ target, calls: 1 }] }
  registerOffload(s, target)
  observeFiles(s, ['catalog', 'catalog/', 'catalog/index.json', 'catalog/list'], 1)
  assert.equal(bank(s).archiveMisses, 0)
  observeFiles(s, [target, 'history.txt'], 1)
  const before = economics(s)
  assert.equal(before.q, 2 / 11)
  assert.equal(bank(s).archiveMisses, 2)
  s = JSON.parse(JSON.stringify(s))
  observeRecall(s, { target })
  observeFiles(s, [target, 'history.txt'], 2)
  assert.deepEqual(economics(s), before)
  assert.equal(s.recallHits, 1)
  assert.equal(s.reused, 1)
  observeInvocation(s, { promptTokens: 100 }, true)
  observeRecall(s, { target })
  assert.equal(bank(s).archiveMisses, 3)
  assert.equal(s.recallHits, 2)
  assert.equal(s.reused, 1)
})

test('a saturated turn retains the first 256 IDs without replaying evicted feedback', () => {
  const s = { preset: 'latest', calls: 0 }
  for (let i = 0; i < 300; i++) observeRecall(s, { target: String(i) })
  observeRecall(s, { target: '0' })
  assert.equal(s.recentReads.length, 256)
  assert.equal(s.recentReads[0], '0')
  assert.equal(s.recallHits, 256)
  assert.equal(bank(s).archiveMisses, 256)
  observeInvocation(s, {}, true)
  observeRecall(s, { target: '0' })
  assert.equal(s.recallHits, 257)
})

test('only experimental decays archive feedback across user turns', () => {
  for (const preset of ['latest', 'vnext', 'paper-v1', 'experimental']) {
    const est = new SessionEstimators(preset)
    est.observeStep(1000, 12000)
    est.observeReuse(1, true)
    const boosted = est.getTau()
    est.onUserTurn()
    assert.equal(est.getTau(), boosted)
    assert.equal(est.archiveMisses, preset === 'experimental' ? 0.9 : 1)
    est.onUserTurn()
    if (preset === 'experimental') {
      assert.equal(est.archiveMisses, 0.81)
      assert.equal(est.getTau(), 10 + (boosted - 10) * 0.9)
      continue
    }
    assert.equal(est.archiveMisses, 1)
    assert.equal(est.getTau(), boosted)
    est.observeStep(1010, 12000)
    est.onUserTurn()
    assert.equal(est.archiveMisses, 1)
    assert.equal(est.getDoneMissRate(), 1)
    assert.equal(est.getTau(), boosted)
    assert.equal(est.getDonePaybackTau(), 10)
    assert.equal(est.getOffloadPrior(), 0.1)
  }
})

test('replaying the same model step preserves cumulative feedback and counts only new samples', () => {
  let s = { preset: 'latest', calls: 1, modelStep: 1 }
  observeRecall(s, { target: 'a' })
  for (const step of [1, 1, 2]) {
    observeInvocation(s, { modelStep: step, promptTokens: 1234 }, true)
    s.modelStep = step
    assert.equal(bank(s).archiveMisses, 1)
    s = JSON.parse(JSON.stringify(s))
  }
  observeInvocation(s, {}, true)
  assert.equal(bank(s).archiveMisses, 1)
  assert.equal(bank(s).intervalSteps, 1)
})

test('paused turns still collect telemetry and preserve the latest archive brake', () => {
  for (const paused of ['frozen', 'disabled']) {
    const s = { preset: 'latest', calls: 1, [paused]: true }
    observeRecall(s, { target: 'old' })
    observeInvocation(s, { modelStep: 1, promptTokens: 100 }, true)
    assert.equal(bank(s).prevLatest, 100)
    s[paused] = false
    observeInvocation(s, {}, true)
    assert.equal(bank(s).archiveMisses, 1)
  }
})

test('targeted readers accept quoted programs and read pipelines, excluding mixed or mutating commands', () => {
  for (const cmd of ['cat ./input', 'cat <input', 'sed -n "5,20p" file', 'nl -ba file',
    'head -n 80 input', 'tail -c 7000 input', "jq '.items | .[]' data", "awk '{print $1}' file",
    'grep -n -e needle input', 'rg "a|b" "source dir"', 'nl -ba file | sed -n "1,40p"',
    'rg -n needle', 'rg "=>|->" src', "jq '.[] | select(.n > 0)' data", "awk '$1 > 0 { print $2 }' file"]) {
    assert.equal(isPureRead(cmd), true, cmd)
  }
  for (const cmd of ['echo cat input', 'cat', 'cat x && rm x', 'cat x; true', 'cat x | tee other',
    'cat x > dst', 'cat x &> dst', 'cat $(echo x)', 'sed -i.bak "s/one/two/" x', 'sed -n "w dest" x',
    'sed "1,3wout" x', 'awk \'{print > "out"}\' x',
    'awk \'{system("command")}\' x', 'rg --pre run pattern dir', 'rg --files dir']) {
    assert.equal(isPureRead(cmd), false, cmd)
  }
})

test('clean targets are protected through 12,000 bytes strictly below 65 percent', () => {
  const details = { pureRead: true, exitCode: 0, tokens: 3000, savedTokens: 2700, bodyTokens: 190 }
  const low = { latestModel: 'gemini-4-neon', promptTokens: 292499 }
  assert.equal(worthOffloading(low, details), false)
  assert.equal(worthOffloading({ ...low, promptTokens: 292500 }, details), true)
  for (const override of [{ tokens: 3001 }, { pureRead: false }, { exitCode: 1 }, { exitCode: undefined }]) {
    assert.equal(worthOffloading(low, { ...details, ...override }), true)
  }
})

test('physical pressure overrides cost in latest only, with size, savings, freeze and disable guards', () => {
  const card = { tokens: 2000, savedTokens: 1600, bodyTokens: 260 }
  for (const preset of ['latest', 'vnext', 'paper-v1', 'experimental']) {
    const s = { preset, promptTokens: 435999 }
    assert.ok(economics(s).thresholdTokens > card.tokens)
    assert.equal(worthOffloading(s, card), false)
    s.promptTokens++
    const proactive = ['latest', 'vnext'].includes(preset)
    assert.equal(mayOffload(s, card), proactive)
    assert.equal(worthOffloading(s, card), proactive)
  }
  const high = { promptTokens: 449000 }
  for (const flag of ['frozen', 'disabled']) assert.equal(worthOffloading({ ...high, [flag]: true }, card), false)
  assert.equal(worthOffloading(high, { ...card, savedTokens: 249 }), false)
  assert.equal(worthOffloading(high, { ...card, tokens: 1200, savedTokens: 800 }), false)
  const burst = { promptTokens: 424000 }
  bank(burst).observeStep(100, 12000)
  bank(burst).observeStep(12100, 12000)
  assert.equal(economics(burst).brakingMargin, 24000)
  assert.equal(worthOffloading(burst, card), true)
})

test('provider prefixes, model families, specific cards and price overrides retain precedence', () => {
  for (const [name, expected] of [
    ['vendor/Gemini-4-test[1m]', [10, 1, 60]], ['gemini-4-carbon-high', [10, 1, 80]],
    ['gemini-4-neon-xhigh', [10, 1, 40]], ['gemini-pro-orchestrator-neon-preview', [10, 1, 40]],
    ['gemini-helium-high', [10, 1, 60]], ['gpt-6.1-preview', [10, 1, 60]],
    ['deepseek-v4.1-pro-test', [0.66, 0.022, 1.98]], ['deepseek-v4-flash-preview', [0.15, 0.003, 0.6]],
    ['GLM-5.3-flash', [10, 1, 40]], ['unknown', [1, 0.05, 5]]
  ]) assert.deepEqual(resolvePriceRates(name), expected, name)
  const host = { input: 3, cacheRead: 1, output: 9 }
  assert.deepEqual(resolvePriceRates('gemini-helium', undefined, host), [3, 1, 9])
  assert.deepEqual(resolvePriceRates('glm-5', [4, 1, 8], host), [4, 1, 8])
})

test('paper-v1 matches both frozen v0.2.3 cost equations across prices and decision boundaries', () => {
  const paper = 'paper-v1'
  const latestModel = 'claude-test'
  assert.equal(economics({ latestModel, preset: paper, promptTokens: 200000 }).thresholdTokens, 1806)
  for (const preset of ['latest', 'experimental']) {
    assert.equal(economics({ latestModel, preset, promptTokens: 200000 }).thresholdTokens, 1856)
  }
  // Independent reference using the constants from v0.2.3, including the
  // fixed 1K estimated slice and the capped, measured reload.
  for (const rates of [[10, 1, 50], [2.5, 0.25, 15], [0.15, 0.003, 0.6]]) {
    const [input, cached, output] = rates
    const k = input / cached
    for (const prompt of [0, 17000, 200000, 449000]) {
      for (const carry of [4, 10, 40]) {
        const cost = size => Math.round(prompt + (output / cached) * 350 + (k - 1) * 400 + k * size)
        for (const q of [0.1, 0.44, 0.85]) {
          const raw = Math.round(650 + q * cost(1000) / (k + carry))
          assert.equal(computeBashIngressThreshold(rates, 1, prompt, carry, 650, q, 12000, paper),
            Math.min(12000, Math.max(1300, raw)))
          for (const total of [1807, 2000, 15000]) {
            const expected = (total - 300) * (k + carry) > q * cost(Math.min(total, 12000))
            assert.equal(shouldOffloadMeasuredIngress(rates, 1, prompt, carry, total, 300,
              q, 12000, 180, paper), expected)
          }
        }
      }
    }
  }
  // At 200K the old measured cost admits a 1,220-token saving,
  // while carrying the recalled slice would reject it.
  assert.equal(worthOffloading({ latestModel, preset: paper, promptTokens: 200000 },
    { tokens: 1900, savedTokens: 1220, bodyTokens: 500 }), true)
  assert.equal(worthOffloading({ latestModel, preset: 'experimental', promptTokens: 200000 },
    { tokens: 1900, savedTokens: 1220, bodyTokens: 500 }), false)
})

test('environment isolation restores mixed-case keys as they were supplied', () => {
  const keys = ['aGy_Live_Compact_MIN_TOKENS', 'agy_cli_auto_compact_override', 'Penro_Preset',
    'Antigravity_Conversation_Id']
  for (const key of keys) process.env[key] = 'sentinel'
  let restore
  resetPolicyEnv({ after: fn => { restore = fn } })
  try {
    for (const key of keys) assert.equal(process.env[key], undefined)
  } finally { restore() }
  for (const key of keys) assert.equal(process.env[key], 'sentinel')
})
