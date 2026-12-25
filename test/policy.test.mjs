import test from 'node:test'
import assert from 'node:assert/strict'
import { SessionEstimators, bank, economics, observeFiles, observeInvocation, observeRecall,
  registerOffload, resolvePriceRates, mayOffload, worthOffloading } from '../src/penro-policy.js'
import { isPureRead } from '../src/penro-read-targets.js'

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
  observeInvocation(s, { promptTokens: 100 }, true, false)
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
  observeInvocation(s, {}, true, false)
  observeRecall(s, { target: '0' })
  assert.equal(s.recallHits, 257)
})

test('latest decays only after an evaluated turn without a miss and leaves baseline evidence intact', () => {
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
    const decay = preset === 'paper-v1' ? 1 : 0.9
    assert.equal(est.archiveMisses, decay)
    assert.equal(est.getTau(), 10 + (boosted - 10) * decay)
    assert.equal(est.getDonePaybackTau(), 10)
    assert.equal(est.getOffloadPrior(), 0.1)
  }
})

test('replaying the same model step does not manufacture working turns', () => {
  let s = { preset: 'latest', calls: 1, modelStep: 1 }
  observeRecall(s, { target: 'a' })
  for (const step of [1, 1, 2]) {
    observeInvocation(s, { modelStep: step, promptTokens: 1234 }, true, false)
    s.modelStep = step
    assert.equal(bank(s).archiveMisses, 1)
    s = JSON.parse(JSON.stringify(s))
  }
  observeInvocation(s, {}, true, false)
  assert.equal(bank(s).archiveMisses, 0.9)
})

test('paused turns still collect telemetry without training latest quiet-turn decay', () => {
  for (const paused of ['frozen', 'disabled']) {
    const s = { preset: 'latest', calls: 1, [paused]: true }
    observeRecall(s, { target: 'old' })
    observeInvocation(s, { modelStep: 1, promptTokens: 100 }, true, false)
    assert.equal(bank(s).prevLatest, 100)
    s[paused] = false
    observeInvocation(s, {}, true, false)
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
  const low = { promptTokens: 292499 }
  assert.equal(worthOffloading(low, details), false)
  assert.equal(worthOffloading({ promptTokens: 292500 }, details), true)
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
    ['GLM-5.3-flash', [10, 1, 40]], ['unknown', [10, 1, 50]]
  ]) assert.deepEqual(resolvePriceRates(name), expected, name)
  const host = { input: 3, cacheRead: 1, output: 9 }
  assert.deepEqual(resolvePriceRates('gemini-helium', undefined, host), [3, 1, 9])
  assert.deepEqual(resolvePriceRates('glm-5', [4, 1, 8], host), [4, 1, 8])
})
