import assert from 'node:assert/strict'
import fs from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { dataRoot, load } from '../src/storage.js'

export const node = process.execPath
export const win = process.platform === 'win32'
export function run(cmd, args, options) {
  const p = spawnSync(cmd, args, { encoding: 'utf8', timeout: 15000, maxBuffer: 16 << 20, ...options })
  assert.ifError(p.error)
  assert.equal(p.signal, null)
  return p
}

// In-process policy checks and child hooks must start with the same defaults,
// even when npm test is launched inside a configured Antigravity session.
const isolated = new WeakSet()
export function resetPolicyEnv(t) {
  if (isolated.has(t)) return
  isolated.add(t)
  const keys = () => Object.keys(process.env).filter(k =>
    /^(?:AGY_LIVE_COMPACT_.*|AGY_CLI_AUTO_COMPACT_OVERRIDE|PENRO_PRESET|ANTIGRAVITY_CONVERSATION_ID)$/i.test(k))
  const saved = Object.fromEntries(keys().map(k => [k, process.env[k]]))
  for (const k of Object.keys(saved)) delete process.env[k]
  t.after(() => {
    for (const k of keys()) delete process.env[k]
    Object.assign(process.env, saved)
  })
}

export function fixture(t, conversationId = 'local-session') {
  resetPolicyEnv(t)
  const base = fs.mkdtempSync(join(tmpdir(), 'compact test-'))
  t.after(() => fs.rmSync(base, { recursive: true, force: true }))
  const root = dataRoot(join(base, 'data'))
  const env = { ...process.env, PLUGIN_DATA: root }
  const cwd = join(base, 'work')
  fs.mkdirSync(cwd)
  const input = { conversationId, cwd, modelName: 'gemini-4-carbon-high', workspacePaths: [cwd],
    transcriptPath: join(base, 'transcript.jsonl'), artifactDirectoryPath: join(base, 'artifacts') }
  fs.writeFileSync(input.transcriptPath, '')
  function hook(hookEventName, extra = {}) {
    const inputText = JSON.stringify({ ...input, hookEventName, ...extra })
    const p = run(node, ['src/hook-cli.js'], { env, input: inputText })
    assert.equal(p.status, 0, p.stderr)
    assert.equal(p.stderr, '')
    const out = JSON.parse(p.stdout)
    if (!Object.keys(out).length) { assert.deepEqual(out, {}); return out }
    if (hookEventName === 'PreToolUse') {
      assert.equal(typeof out.overwrite.CommandLine, 'string')
      assert.deepEqual(out, { decision: 'allow', overwrite: { CommandLine: out.overwrite.CommandLine } })
    } else if (hookEventName === 'PostToolUse') {
      assert.equal(typeof out.overwriteResult, 'string')
      assert.deepEqual(out, { overwriteResult: out.overwriteResult })
    } else {
      assert.equal(hookEventName, 'PreInvocation')
      const msg = out.injectSteps[0].systemMessage
      assert.equal(typeof msg.systemMessage, 'string')
      const expected = { systemMessage: msg.systemMessage }
      if (msg.metadata) {
        assert.equal(typeof msg.metadata.user_markdown, 'string')
        expected.metadata = { user_markdown: msg.metadata.user_markdown }
      }
      assert.deepEqual(out, { injectSteps: [{ systemMessage: expected }] })
    }
    return out
  }
  return { base, root, env, hook, input, state: () => load(root, conversationId) }
}
export const tool = (CommandLine, id = 'call/1') => ({ name: 'run_command', id, args: { CommandLine } })
export const model = (step_index, input_tokens = 7731, cache_read_tokens = 443571) =>
  ({ step_index, source: 'MODEL', type: 'PLANNER_RESPONSE', model: 'gemini-4-carbon-high',
    input_tokens, cache_read_tokens, output_tokens: 4922 })
export function append(input, ...steps) {
  fs.appendFileSync(input.transcriptPath, steps.map(row => JSON.stringify(row) + '\n').join(''))
}
