import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { join } from 'node:path'
import { fixture, run, node, tool, append, model } from './support.mjs'
import { layout } from '../src/manager.js'
import { context } from '../src/context.js'
import { telemetry, TAIL } from '../src/telemetry.js'
import { digest, json, update } from '../src/storage.js'
import { economics, SessionEstimators, resolvePriceRates, resolvePricingCliff, registerOffload, observeRecall, observeInvocation, configure, worthOffloading } from '../src/penro-policy.js'
import { stage } from '../src/receipts.js'
import { handle } from '../src/hook-cli.js'
import { failedCalls, readTargets, fileTargets } from '../src/penro-read-targets.js'
import { get } from '../src/shadow.js'

test('root manifest, flat vs grouped hooks and Windows layout', () => {
  const unix = layout('darwin')
  assert.deepEqual(json('hooks.json'), unix.hooks)
  assert.deepEqual(json('mcp_config.json'), unix.mcp)
  const windows = layout('win32')
  assert.equal(windows.mcp.mcpServers['live-compact'].command, 'node')
  assert.equal(windows.hooks['live-compact'].PreToolUse[0].hooks[0].command, 'node ./src/hook-cli.js')
  assert.deepEqual(Object.keys(json('plugin.json')).sort(),
    'author description displayName homepage logo name repository suggestedPrompts version'.split(' '))
  assert.ok(fs.readFileSync('rules/AGENTS.md', 'utf8').trim().split('\n').length < 18)
})

test('lifecycle, strict output, error fallback, receipt expiry and cleanup', t => {
  const { root, input, env, hook, state } = fixture(t)
  assert.deepEqual(hook('SessionStart'), {})
  assert.equal(json(join(root, 'active-session.json')).conversationId, input.conversationId)
  assert.equal(state().latestModel, input.modelName)
  const bad = run(node, ['src/hook-cli.js'], { input: '{', env })
  assert.deepEqual(JSON.parse(bad.stdout), {})
  assert.equal(json(join(root, 'last-error.json')).code, 'SyntaxError')
  assert.deepEqual(hook('PreToolUse', { conversationId: '../escape', toolCall: tool('ls') }), {})
  assert.deepEqual(hook('PostToolUse', { toolCall: tool('ls') }), {})
  stage(root, input.conversationId, 'call/1', 'old', 0)
  stage(root, input.conversationId, 'new', 'new', 0)
  const receipt = id => join(root, 'staging', digest(id) + '.json')
  fs.utimesSync(receipt('call/1'), 1, 1)
  assert.deepEqual(hook('Stop'), {})
  assert.ok(state().lastStoppedAt)
  assert.ok(!fs.existsSync(receipt('call/1')))
  assert.ok(fs.existsSync(receipt('new')))
  assert.deepEqual(hook('PostToolUse', { conversationId: 'other', toolCall: tool('ls', 'new') }), {})
  assert.deepEqual(hook('PostToolUse', { toolCall: tool('ls', 'new') }), { overwriteResult: 'new' })
})

test('skip trivial commands, daemon, wrong tool, missing command and recursion', t => {
  const { root, input } = fixture(t)
  const pre = toolCall => handle(root, { ...input, hookEventName: 'PreToolUse', toolCall })
  for (const cmd of 'pwd true false sleep mkdir rmdir touch chmod mv cp rm ln'.split(' ')) {
    assert.deepEqual(pre(tool(cmd + ' x')), {})
  }
  for (const call of [tool('./shell-runner.js'), { ...tool('ls'), name: 'other' },
    tool(1), tool(''), { ...tool('ls'), args: { IsDaemon: true, CommandLine: 'seq 10' } }]) {
    assert.deepEqual(pre(call), {})
  }
  assert.match(pre(tool('pwd && seq 10000')).overwrite.CommandLine, /shell-runner/)
})

test('tail reads at most 256 KiB from 50 MiB and tolerates fragments', t => {
  const { input } = fixture(t)
  append(input, { type: 'CHECKPOINT', step_index: 100 })
  fs.truncateSync(input.transcriptPath, 50 << 20)
  fs.appendFileSync(input.transcriptPath, '\n')
  append(input, model(9014, 1, 2), model(9015))
  fs.appendFileSync(input.transcriptPath, '{"partial":')
  const original = fs.readSync
  const reads = []
  t.mock.method(fs, 'readSync', (...args) => { reads.push(args.slice(3)); return original(...args) })
  const sample = telemetry(input.transcriptPath)
  assert.deepEqual(reads, [[TAIL, fs.statSync(input.transcriptPath).size - TAIL]])
  assert.equal(sample.lastCheckpointStep, undefined)
  assert.equal(sample.promptTokens, 451302)
  assert.equal(sample.cacheReadTokens, 443571)
  assert.equal(sample.cacheHitRate, 443571 / 451302)
})

test('watermark once per generation, checkpoint bridge once even mid-turn', t => {
  const { root, input, hook, state } = fixture(t)
  hook('SessionStart')
  const invoke = invocationNum => hook('PreInvocation', { invocationNum })
  append(input, model(9015))
  assert.deepEqual(invoke(1), {})
  const first = invoke(0).injectSteps[0].systemMessage
  assert.match(first.systemMessage, /live_compact_notice/)
  assert.match(first.metadata.user_markdown, /98.3%/)
  assert.deepEqual(invoke(0), {})
  context(root, input.conversationId, { action: 'checkpoint', summary: 'done </penro_directory>',
    decisions: ['Keep logs'], files: ['a.js'], next: ['Test'] })
  append(input, { type: 'CHECKPOINT', step_index: 9041 })
  const recovery = invoke(3).injectSteps[0].systemMessage.systemMessage
  assert.match(recovery, /<penro_directory>.*Keep logs.*a\.js/s)
  assert.equal(recovery.match(/<\/penro_directory>/g).length, 1)
  assert.deepEqual(invoke(0), {})
  assert.equal(state().lastCheckpointStep, 9041)
  append(input, model(9042))
  assert.match(JSON.stringify(invoke(0)), /live_compact_notice/)
})

test('badge is one user-only step per turn, honors opt-out and warning override', t => {
  const { root, env, input, hook } = fixture(t)
  const invoke = invocationNum => hook('PreInvocation', { invocationNum })
  const add = () => update(root, input.conversationId, s => s.archivedOutputs++)
  append(input, model(1, 100, 100))
  add()
  assert.deepEqual(invoke(2), {})
  const badge = invoke(0).injectSteps[0].systemMessage
  assert.equal(badge.systemMessage, '')
  assert.match(badge.metadata.user_markdown, /1 archived/)
  assert.deepEqual(invoke(0), {})
  add()
  env.AGY_LIVE_COMPACT_USER_BADGE = '0'
  assert.deepEqual(invoke(0), {})
  env.AGY_LIVE_COMPACT_WARN_TOKENS = '200'
  assert.deepEqual(invoke(0), {})
  append(input, model(2, 323999, 0))
  assert.deepEqual(invoke(0), {})
  append(input, model(3, 324000, 0))
  assert.match(JSON.stringify(invoke(0)), /live_compact_notice/)
  assert.deepEqual(invoke(0), {})
})

test('empty telemetry and checkpoint-only generation do not invent warnings', t => {
  const { input, hook, state } = fixture(t)
  assert.deepEqual(hook('PreInvocation', { invocationNum: 0 }), {})
  append(input, { type: 'CHECKPOINT', step_index: 0 })
  assert.deepEqual(hook('PreInvocation', { invocationNum: 0 }), {})
  assert.equal(state().lastCheckpointStep, 0)
  append(input, { ...model(1, 0, 0), model: '' })
  assert.deepEqual(hook('PreInvocation', { invocationNum: 0 }), {})
  assert.equal(state().cacheHitRate, 0)
  assert.equal(state().latestModel, input.modelName)
})

test('exact cards, model aliases, cliffs, threshold and measured preview cost', () => {
  assert.deepEqual(resolvePriceRates('vendor/GPT-5.4-2026-12-01[1m]'), [2.5, 0.25, 15])
  assert.deepEqual(resolvePriceRates('claude-opus-4-7'), [5, 0.5, 25])
  assert.deepEqual(resolvePriceRates('deepseek-v4.1-flash'), [0.15, 0.003, 0.6])
  assert.equal(resolvePricingCliff('gpt-5.4'), 272000)
  assert.equal(resolvePricingCliff('gemini-2.5-pro'), 200000)
  assert.equal(resolvePricingCliff('gpt-5.4-mini'), undefined)
  assert.deepEqual(resolvePriceRates('unknown', [3, 1, 6]), [3, 1, 6])
  assert.throws(() => resolvePriceRates('unknown', [1, 0, 6]))
  const names = ['gemini-4-carbon-high', 'gemini-4-neon', 'gemini-4-hydrogen', 'claude-x', 'gpt-x']
  assert.deepEqual(names.map(latestModel => economics({ latestModel, promptTokens: 200000 }).thresholdTokens),
    [1858, 1788, 1823, 1806, 2097])
  assert.equal(economics().thresholdTokens, 1300)
  assert.equal(economics({ promptTokens: 9000000 }).thresholdTokens, 12000)
  const cost = savedTokens => worthOffloading({}, { tokens: 2000, savedTokens, bodyTokens: 150 })
  assert.equal(cost(249), false)
  assert.equal(cost(999), false)
  assert.equal(cost(1700), true)
})

test('preset-specific fold ratio, adaptive beta bank, late success, miss decay and quiet turns', () => {
  for (const mode of ['latest', 'vnext', 'paper-v1', 'experimental']) {
    const est = new SessionEstimators(mode)
    assert.equal(est.getOffloadPrior(), 0.1)
    est.observeReuse(10000)
    assert.equal(est.getTau(), 18)
    for (let i = 0; i < 100; i++) est.observeReuse(1)
    assert.equal(est.getTau(), 4)
    est.observeCompaction({ kind: 'fold', removedTokens: 5000, summaryTokens: 4300 })
    assert.equal(est.getCompactOut(), mode === 'paper-v1' ? 1990 : 1000)
    for (let i = 0; i < 200; i++) est.observeOffload(false)
    assert.ok(Math.abs(est.getOffloadPrior() - 1 / 22) < Number.EPSILON)
    for (let i = 0; i < 200; i++) est.observeOffload(true)
    assert.equal(est.getOffloadPrior(), 0.85)
  }
  const e = new SessionEstimators('experimental')
  const at = e.registerOffload()
  for (let i = 0; i < 10; i++) e.registerOffload()
  const prior = e.offloadAlpha
  e.registerReread(at)
  assert.equal(e.offloadAlpha, prior + 0.95)
  assert.equal(e.offloadAlpha + e.offloadBeta, 20)
  e.observeReuse(10, true)
  assert.equal(e.observeReuse(10, true), false)
  e.onUserTurn()
  const boosted = e.getTau()
  e.onUserTurn()
  assert.equal(e.getTau(), 10 + (boosted - 10) * 0.9)
  assert.equal(e.getDoneMissRate(), 0.81)
  for (let i = 0; i < 50; i++) e.observeStep(i * 100000, 12000)
  assert.equal(e.deltas.length, 20)
  assert.equal(e.getBrakingMargin(450000, 12000), 24000)
  assert.equal(e.getBrakingMargin(10000, 12000), 3500)
  e.observeCompaction({ kind: 'delete', removedTokens: 200, summaryTokens: 0 })
  assert.equal(e.getCarrySteps(), 22)
})

test('256 tracked offloads survive serialization, credit once and settle by preset', () => {
  let s = { preset: 'experimental', calls: 1, recallHits: 0, recentReads: [] }
  for (let i = 0; i < 300; i++) registerOffload(s, String(i))
  assert.equal(s.pendingOffloads.length, 256)
  assert.equal(s.pendingOffloads[0].target, '44')
  s = JSON.parse(JSON.stringify(s))
  observeInvocation(s, {}, true, true)
  assert.equal(s.pendingOffloads.length, 256)
  observeRecall(s, { target: '299', calls: 1 })
  const q = economics(s).q
  assert.ok(q > 1 / 22)
  observeRecall(s, { target: '299', calls: 1 })
  assert.equal(economics(s).q, q)
  assert.equal(s.reused, 1)
  configure(s, { preset: 'latest' })
  registerOffload(s, 'new')
  observeInvocation(s, {}, true, false)
  assert.ok(!s.pendingOffloads.some(t => t.target === 'new'))
  const switched = { calls: 1, preset: 'experimental', recentReads: [], recallHits: 0 }
  registerOffload(switched, 'late')
  configure(switched, { preset: 'latest' })
  observeRecall(switched, { target: 'late', calls: 1 })
  assert.equal(economics(switched).q, 2 / 11)
  const normal = { calls: 0 }
  registerOffload(normal, 'a')
  normal.calls = 10
  observeInvocation(normal, {}, false, false)
  assert.equal(economics(normal).q, 1 / 11)
})

test('real model deltas advance physical watermark once per sample and freeze suppresses warnings', t => {
  const f = fixture(t)
  const call = () => f.hook('PreInvocation', { invocationNum: 0 })
  const config = settings => context(f.root, f.input.conversationId, { action: 'configure', ...settings })
  append(f.input, model(1, 421000, 0))
  assert.deepEqual(call(), {})
  assert.equal(f.state().checkpointWarnTokens, 438000)
  config({ frozen: true, preset: 'experimental' })
  append(f.input, model(2, 431000, 0))
  assert.deepEqual(call(), {})
  assert.equal(f.state().p90, 10000)
  assert.equal(f.state().brakingMargin, 20400)
  assert.equal(f.state().checkpointWarnTokens, 429600)
  assert.deepEqual(f.hook('PreToolUse', { toolCall: tool('cat file') }), {})
  config({ frozen: false })
  assert.match(JSON.stringify(call()), /live_compact_notice/)
  assert.equal(f.state().estimators.deltas.length, 5)
  assert.ok(f.hook('PreToolUse', { toolCall: tool('cat file') }).overwrite)
})

test('literal shell operands, program arguments, redirections and Windows roots', () => {
  const parse = (command, root) => readTargets('run_command', JSON.stringify({ CommandLine: command }), root)
  const out = 'tool-out/t01.txt'
  for (const command of [
    'grep -A 2 token ' + out, 'rg -g "*.txt" pattern ' + out, 'sed -n "1,3p" ' + out,
    'awk -F : "{print}" ' + out, 'jq --arg k name . ' + out,
    'env KEY=value command cat <' + out, 'cat ' + out + ' 2>tool-out/log',
    String.raw`cat C:\work\.penro\own\tool-out\t01.txt`,
    String.raw`cat "\\server\share\tool-out\t01.txt"`
  ]) assert.deepEqual(parse(command), [out], command)
  for (const command of ['rg ' + out + ' src', 'sed -i x ' + out, 'echo ' + out,
    'false && cat ' + out, 'cat x > ' + out, 'jq --arg key ' + out + ' .', 'rm ' + out]) {
    assert.deepEqual(parse(command), [], command)
  }
  assert.deepEqual(parse(String.raw`cat \\server\share\tool-out\t01.txt`, String.raw`\\server\share`), [out])
  assert.deepEqual(parse('cat /work/.penro/else/tool-out/t01.txt', '/work/.penro/own'), [])
  assert.deepEqual(fileTargets('run_command', { CommandLine: "grep -e token 'sub/a file.txt'" }, '/work'),
    ['/work/sub/a file.txt'])
  assert.deepEqual(readTargets('grep_search', { Query: out, SearchPath: 'src' }), [])
  assert.deepEqual([...failedCalls([{ isError: true, resultFor: 'a' }, { resultErrors: { b: true, c: false } }])], ['a', 'b'])
})

test('wildcard native reads count successful completions across tools, never failed calls or queries', t => {
  for (const name of ['PreToolUse', 'PostToolUse']) assert.equal(layout('win32').hooks['live-compact'][name][0].matcher, '*')
  const f = fixture(t)
  const id = f.input.conversationId
  function pair(name, args, step, error) {
    update(f.root, id, s => { s.calls = step })
    const input = { ...f.input, toolCall: { name, args, id: 'step-' + step } }
    const response = handle(f.root, { ...input, hookEventName: 'PreToolUse' })
    assert.equal(!!response.overwrite, name === 'run_command')
    handle(f.root, { ...input, hookEventName: 'PostToolUse', error })
  }
  pair('read_file', { path: 'private-name.txt' }, 1)
  pair('view_file', { AbsolutePath: join(f.input.cwd, 'private-name.txt') }, 2, 'failed')
  pair('grep_search', { Query: 'private-name.txt', SearchPath: 'src' }, 3)
  const bare = { ...f.input, toolCall: { name: 'view_file', args: { path: 'private-name.txt' } } }
  handle(f.root, { ...bare, hookEventName: 'PreToolUse' })
  handle(f.root, { ...bare, hookEventName: 'PostToolUse', error: true })
  assert.equal(f.state().tau, 10)
  pair('run_command', { CommandLine: 'cat private-name.txt' }, 5)
  assert.equal(f.state().tau, 7.5 + 1 / Math.LN2)
  assert.ok(!JSON.stringify(f.state()).includes('private-name'))
  assert.deepEqual(f.state().pendingReads, [])
})

test('external MCP uses only flushed, matching, successful text and preserves exact bytes', t => {
  const f = fixture(t)
  const full = join(f.base, 'transcript_full.jsonl')
  const toolCall = { name: 'call_mcp_tool', id: 'c', args: { ToolName: 'lookup' } }
  const post = extra => handle(f.root, { ...f.input, hookEventName: 'PostToolUse', stepIdx: 7, toolCall, ...extra })
  const output = JSON.stringify([{ id: 7, text: 'Ω\n'.repeat(18000) }]) + '\r\n'
  const row = { type: 'MCP_TOOL', step_index: 7, tool_call_id: 'c', result: output }
  const write = r => fs.writeFileSync(full, JSON.stringify(r) + '\n')
  assert.deepEqual(post(), {})
  fs.writeFileSync(full, '{"step_index":7,"result":"partial')
  assert.deepEqual(post(), {})
  for (const variant of [{ step_index: 6 }, { step_index: 8 }, { error: true }, { source: 'MODEL' },
    { tool_call_id: 'other' }, { result: 'abc' }, { status: 'RUNNING' },
    { result: { content: [{ type: 'image', data: output }] } }]) {
    write({ ...row, ...variant })
    assert.deepEqual(post(), {})
  }
  write(row)
  for (const name of ['live_compact_context', 'mcp_live_compact_context', 'mcp__live-compact__live_compact_app_inspect',
    'view_file', 'write_file']) assert.deepEqual(post({ toolCall: { ...toolCall, name } }), {})
  assert.deepEqual(post({ toolCall: { ...toolCall, args: { ToolName: 'live_compact_dashboard' } } }), {})
  assert.deepEqual(post({ error: 'failed' }), {})
  assert.equal(f.state().archivedOutputs, 0)
  const card = post()
  assert.deepEqual(post(), {})
  assert.match(card.overwriteResult, /JSON array \(1\) keys: id, text/)
  assert.equal(get(f.root, f.input.conversationId, f.state().recent[0].target, false).data.toString(), output)
  write({ step_index: 7, mcp_tool: { result: { content: [{ type: 'text', text: output }] } } })
  assert.match(post({ toolCall: { ...toolCall, name: 'mcp_data_query' } }).overwriteResult, /shadow:ingress:/)
  context(f.root, f.input.conversationId, { action: 'configure', frozen: true })
  assert.deepEqual(post(), {})
  assert.equal(f.state().archivedOutputs, 2)
})

test('read observations survive a writer interruption, are folded once and stay private', t => {
  const f = fixture(t)
  const id = f.input.conversationId
  const args = { toolCall: { name: 'view_file', id: 'observe-a', args: { AbsolutePath: 'sensitive.txt' } } }
  for (const calls of [1, 5]) {
    update(f.root, id, s => { s.calls = calls })
    f.hook('PreToolUse', args)
    f.hook('PostToolUse', args)
  }
  const path = join(f.root, 'sessions', id + '.reads')
  const saved = fs.readFileSync(path)
  assert.ok(!saved.includes('sensitive.txt'))
  assert.throws(() => update(f.root, id, () => { throw Error('interrupted') }))
  const tau = 7.5 + 1 / Math.LN2
  assert.equal(f.state().tau, tau)
  update(f.root, id, s => { s.calls++ })
  fs.writeFileSync(path + '.batch', saved)
  update(f.root, id, () => {})
  assert.equal(f.state().tau, tau)
  assert.ok(!fs.existsSync(path + '.batch'))
  assert.ok(!JSON.stringify(context(f.root, id, { action: 'stats' })).includes('pendingReads'))
})

test('external MCP honors physical pressure, preset, session disable and duplicate protection', t => {
  const f = fixture(t)
  const id = f.input.conversationId
  const full = join(f.base, 'transcript_full.jsonl')
  const body = 'x'.repeat(8000)
  const toolCall = { name: 'mcp_data_lookup', id: 'lookup' }
  const post = () => handle(f.root, { ...f.input, hookEventName: 'PostToolUse', stepIdx: 11, toolCall })
  const change = (action, preset) => context(f.root, id, { action, preset })
  fs.writeFileSync(full, JSON.stringify({ type: 'MCP_TOOL', step_index: 11, tool_call_id: 'lookup', result: body }))
  update(f.root, id, s => { s.promptTokens = 435999 })
  assert.deepEqual(post(), {})
  update(f.root, id, s => { s.promptTokens++ })
  for (const preset of ['paper-v1', 'experimental']) {
    change('configure', preset)
    assert.deepEqual(post(), {})
  }
  change('configure', 'latest')
  change('disable')
  const open = fs.openSync
  const probe = t.mock.method(fs, 'openSync', (...args) => open(...args))
  assert.deepEqual(post(), {})
  assert.ok(!probe.mock.calls.some(({ arguments: args }) => args[0] === full))
  probe.mock.restore()
  assert.equal(f.state().archivedOutputs, 0)
  change('enable')
  assert.match(post().overwriteResult, /shadow:ingress:/)
  assert.deepEqual(post(), {})
  assert.equal(f.state().archivedOutputs, 1)
  assert.equal(get(f.root, id, f.state().recent[0].target, false).data.toString(), body)
})

test('disabled hooks keep telemetry but suppress wrapping, badges, notices and automatic recovery', t => {
  const f = fixture(t)
  const id = f.input.conversationId
  const ctx = (action, extra) => context(f.root, id, { action, ...extra })
  const invoke = () => f.hook('PreInvocation', { invocationNum: 0 })
  const toolCall = tool('cat text')
  f.hook('SessionStart')
  ctx('checkpoint', { summary: 'kept' })
  ctx('disable')
  assert.deepEqual(f.hook('PreToolUse', { toolCall }), {})
  assert.ok(f.hook('PreToolUse', { toolCall, conversationId: 'another' }).overwrite)
  stage(f.root, id, toolCall.id, 'stale', 0)
  assert.deepEqual(f.hook('PostToolUse', { toolCall }), {})
  update(f.root, id, s => { s.archivedOutputs++ })
  append(f.input, model(1, 4000, 0))
  assert.deepEqual(invoke(), {})
  append(f.input, model(2))
  assert.deepEqual(invoke(), {})
  append(f.input, { type: 'CHECKPOINT', step_index: 3 })
  assert.deepEqual(invoke(), {})
  assert.equal(ctx('stats').compactions, 1)
  assert.equal(ctx('stats').promptTokens, 451302)
  ctx('enable')
  assert.deepEqual(f.hook('PostToolUse', { toolCall }), {})
  assert.deepEqual(invoke(), {})
  assert.ok(f.hook('PreToolUse', { toolCall }).overwrite)
  append(f.input, model(4))
  assert.match(JSON.stringify(invoke()), /live_compact_notice/)
  append(f.input, { type: 'CHECKPOINT', step_index: 5 })
  assert.match(JSON.stringify(invoke()), /penro_directory.*kept/)
})

test('native catalog views and failed archive reads never earn miss or reuse credit', t => {
  const f = fixture(t)
  const target = 'ingress:' + 'b'.repeat(32)
  update(f.root, f.input.conversationId, s => { s.recent = [{ target, calls: 0 }] })
  function pair(path, result) {
    const toolCall = { name: 'view_file', id: 'view', args: { path } }
    const event = { ...f.input, toolCall }
    handle(f.root, { ...event, hookEventName: 'PreToolUse' })
    handle(f.root, { ...event, hookEventName: 'PostToolUse', toolResult: result })
  }
  for (const path of ['.penro/catalog', '.penro/own/catalog/index.json']) pair(path, {})
  for (const result of [{ isError: true }, { error: 'unavailable' }, { status: 'FAILED' },
    { success: false }, { exitCode: 2 }]) pair(target, result)
  assert.equal(f.state().estimators.archiveMisses, 0)
  assert.equal(f.state().recallHits, 0)
  assert.equal(f.state().tau, 10)
  pair(target, { exitCode: 0 })
  pair(target + '#L2-L5', { exitCode: 0 })
  assert.equal(f.state().estimators.archiveMisses, 1)
  assert.equal(f.state().recallHits, 1)
})
