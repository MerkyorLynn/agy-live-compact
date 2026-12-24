import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { join } from 'node:path'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { fixture, run, tool, model, append, win, node } from './support.mjs'
import { digest, json } from '../src/storage.js'
import { get, archive, RECORD, makeTarget, list } from '../src/shadow.js'

function execute(f, command, input = '') {
  const toolCall = tool(command)
  const wrapped = f.hook('PreToolUse', { toolCall }).overwrite.CommandLine
  return run('/bin/sh', ['-c', wrapped], { env: f.env, input })
}

test('raw channels preserve cwd, stdin, environment, quotes and status', { skip: win }, t => {
  const f = fixture(t)
  f.env.SAMPLE = 'keep this'
  const p = execute(f, "read value; echo \"$SAMPLE $value 'ok'\"; echo err >&2; echo x > marker; exit 31", 'yes\n')
  assert.equal(p.status, 31)
  assert.equal(p.stdout, "keep this yes 'ok'\n")
  assert.equal(p.stderr, 'err\n')
  assert.ok(fs.existsSync(join(f.input.cwd, 'marker')))
  assert.equal(f.state().retained, 1)
})

test('background pipes do not delay the foreground shell result', { skip: win }, t => {
  const f = fixture(t)
  const start = performance.now()
  const p = execute(f, 'sleep 5 & echo ready; exit 23')
  const elapsed = performance.now() - start
  assert.ok(elapsed < 1500, `runner took ${elapsed} ms`)
  assert.equal(p.status, 23)
  assert.equal(p.stdout, 'ready\n')
})

test('without a workspace the runner uses the hook working directory', { skip: win }, t => {
  const f = fixture(t)
  const { overwrite } = f.hook('PreToolUse', {
    cwd: undefined, workspacePaths: [], toolCall: tool('echo "$PWD"')
  })
  const p = run('/bin/sh', ['-c', overwrite.CommandLine], { cwd: f.input.cwd, env: f.env })
  assert.equal(p.status, 0)
  assert.equal(p.stdout, process.cwd() + '\n')
})

for (const bytes of [4800, 24000, 46000, 128000]) {
  test('private byte-exact round trip and clean post replacement at ' + bytes + ' bytes', { skip: win }, t => {
    const f = fixture(t)
    f.hook('SessionStart')
    append(f.input, model(1))
    f.hook('PreInvocation', { invocationNum: 0 })
    const data = '0123456789abcdefghi\n'.repeat(bytes / 20)
    const text = data.slice(0, 2200) + 'Warning: middle failure\n' + data.slice(2200)
    fs.writeFileSync(join(f.input.cwd, 'stream'), text)
    const command = 'cat stream; exit 13'
    const p = execute(f, command)
    assert.equal(p.status, 13)
    const target = p.stdout.match(/\[shadow:(ingress:[0-9a-f]{32})\]/)?.[1]
    assert.ok(target)
    assert.match(p.stdout, /#L111 Warning: middle failure/)
    assert.match(p.stdout, /exit code 13/)
    const call = { toolCall: tool(command) }
    assert.deepEqual(f.hook('PostToolUse', call), { overwriteResult: p.stdout })
    assert.deepEqual(f.hook('PostToolUse', call), {})
    assert.ok(f.state().savedTokens >= 250)
    const id = f.input.conversationId
    const dir = join(f.root, 'shadow', 'v3', digest(id))
    const file = join(dir, target.slice(8))
    assert.equal(json(file + '.meta.json').sha256, digest(text))
    assert.equal(fs.readFileSync(file + '.txt', 'utf8'), text)
    for (const path of [dir, file + '.txt', file + '.meta.json']) {
      assert.equal(fs.statSync(path).mode & 0o777, path === dir ? 0o700 : 0o600)
    }
    append(f.input, { step_index: 12, type: 'CHECKPOINT' })
    const bridge = f.hook('PreInvocation', { invocationNum: 4 }).injectSteps[0].systemMessage.systemMessage
    assert.ok(bridge.includes(target) && bridge.includes('cat'))
    fs.appendFileSync(file + '.txt', 'bad')
    assert.throws(() => get(f.root, id, target), /Integrity/)
  })
}

test('storage fault never reruns the command, over-cap streams and floor override retain output', { skip: win }, t => {
  const f = fixture(t)
  const file = join(f.input.cwd, 'stream')
  fs.writeFileSync(file, 'x'.repeat(12000))
  fs.writeFileSync(join(f.root, 'shadow'), 'blocked')
  const p = execute(f, 'echo once >> marker; cat stream; exit 9')
  assert.equal(p.status, 9)
  assert.equal(p.stdout, 'x'.repeat(12000))
  assert.equal(fs.readFileSync(join(f.input.cwd, 'marker'), 'utf8'), 'once\n')
  fs.unlinkSync(join(f.root, 'shadow'))
  f.env.AGY_LIVE_COMPACT_MIN_TOKENS = '5000'
  assert.equal(execute(f, 'cat stream').stdout, 'x'.repeat(12000))
  fs.writeFileSync(file, 'z'.repeat(RECORD + 10))
  assert.equal(execute(f, 'cat stream').stdout, 'z'.repeat(RECORD + 10))
  assert.equal(f.state().retained, 3)
})

test('LRU evicts least recently read pair within one session', t => {
  const { root, input } = fixture(t)
  const id = input.conversationId
  const put = () => {
    const target = makeTarget()
    archive(root, id, target, Buffer.alloc(1200), { savedTokens: 251, savedBytes: 1004 }, 3500)
    return target
  }
  const a = put(), b = put()
  const meta = join(root, 'shadow', 'v3', digest(id), b.slice(8) + '.meta.json')
  fs.utimesSync(meta, 1, 1)
  get(root, id, a)
  const c = put()
  assert.deepEqual(list(root, id).map(m => m.target).sort(), [a, c].sort())
  assert.ok(!fs.existsSync(meta))
})

test('concurrent session increments are serialized', async t => {
  const f = fixture(t)
  const script = "const s=require('./src/storage');for(let i=0;i<10;i++)s.update(process.env.PLUGIN_DATA,'local-session',v=>v.retained++)"
  await Promise.all(Array.from({ length: 6 }, async () => {
    const proc = spawn(node, ['-e', script], { env: f.env, stdio: 'inherit' })
    const [code] = await once(proc, 'close')
    assert.equal(code, 0)
  }))
  assert.equal(f.state().retained, 60)
})

test('unwritable receipt keeps verbatim data and no phantom savings', { skip: win }, t => {
  const f = fixture(t)
  fs.writeFileSync(join(f.root, 'staging'), 'blocked')
  const data = 'data\n'.repeat(4000)
  fs.writeFileSync(join(f.input.cwd, 'output'), data)
  const p = execute(f, 'cat output')
  assert.equal(p.stdout, data)
  assert.equal(f.state().retained, 1)
  assert.equal(f.state().savedTokens, 0)
  assert.deepEqual(list(f.root, f.input.conversationId), [])
})

test('diagnostic-heavy previews must save at least 250 tokens', { skip: win }, t => {
  const f = fixture(t)
  append(f.input, model(3))
  f.hook('PreInvocation', { invocationNum: 0 })
  const data = ('ERROR ' + '验'.repeat(125) + '\n').repeat(12)
  assert.ok(Buffer.byteLength(data) / 4 > f.state().thresholdTokens)
  fs.writeFileSync(join(f.input.cwd, 'output'), data)
  assert.equal(execute(f, 'cat output').stdout, data)
  assert.equal(f.state().retained, 1)
})
