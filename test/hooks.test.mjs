import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { join } from 'node:path'
import { fixture, run, node, tool, append, model } from './support.mjs'
import { layout } from '../src/manager.js'
import { context } from '../src/context.js'
import { telemetry, TAIL } from '../src/telemetry.js'
import { digest, json, update } from '../src/storage.js'
import { economics, observeRecall } from '../src/penro-policy.js'
import { stage } from '../src/receipts.js'
import { handle } from '../src/hook-cli.js'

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
  assert.match(JSON.stringify(invoke(0)), /live_compact_notice/)
})

test('family priors, online reuse EWMA and pressure govern bounded thresholds', () => {
  const names = ['gemini-4-carbon', 'gemini-4-hydrogen', 'gemini-4-neon', 'claude-x', 'gpt-x', 'other']
  const values = names.map(latestModel => economics({ latestModel }).thresholdTokens)
  assert.ok(new Set(values).size >= 5)
  assert.ok(values.every(v => v >= 1100 && v <= 3200))
  assert.equal(economics({ promptTokens: 450000 }).thresholdTokens, 1100)
  const s = { tau: 10, archivedOutputs: 1, calls: 39, recallHits: 0, recentReads: [] }
  observeRecall(s, { target: 'a', calls: 1 })
  assert.equal(s.tau, 18)
  assert.ok(economics(s).q > 0.1)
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
