import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { join } from 'node:path'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { fixture, run, tool, model, append, win, node } from './support.mjs'
import { digest, json } from '../src/storage.js'
import { get, archive, RECORD, makeTarget, list } from '../src/shadow.js'
import { context } from '../src/context.js'

function execute(f, command, input = '') {
  const toolCall = tool(command)
  const wrapped = f.hook('PreToolUse', { toolCall }).overwrite.CommandLine
  return run('/bin/sh', ['-c', wrapped], { env: f.env, input })
}

function spawnWrapped(f, command, stdin = 'ignore') {
  const toolCall = tool(command)
  const wrapped = f.hook('PreToolUse', { toolCall }).overwrite.CommandLine
  return { child: spawn('/bin/sh', ['-c', 'exec ' + wrapped], { env: f.env, stdio: [stdin, 'pipe', 'pipe'] }), toolCall }
}

async function waitForFile(path, timeout = 3000) {
  const deadline = Date.now() + timeout
  while (!fs.existsSync(path)) {
    if (Date.now() > deadline) throw new Error('timed out waiting for ' + path)
    await new Promise(r => setTimeout(r, 10))
  }
}

for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGQUIT']) {
  test('forwarded ' + sig + ' flushes buffered output before the child exits', { skip: win }, async t => {
    const f = fixture(t)
    const marker = join(f.input.cwd, 'ready-' + sig)
    const command = "trap '' INT TERM HUP QUIT; echo EARLY; echo ERRLINE >&2; touch ready-" + sig + '; sleep 2.5; echo LATE'
    const { child } = spawnWrapped(f, command)
    t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL') })
    let stdout = '', stderr = ''
    child.stdout.on('data', d => { stdout += d })
    child.stderr.on('data', d => { stderr += d })
    await waitForFile(marker)
    await new Promise(r => setTimeout(r, 250))
    child.kill(sig)
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(sig + ' partial output was not flushed promptly')), 900)
      const check = () => {
        if (stdout.includes('EARLY\n') && stderr.includes('ERRLINE\n')) { clearTimeout(timer); resolve() }
      }
      child.stdout.on('data', check)
      child.stderr.on('data', check)
      check()
    })
    const [code] = await once(child, 'close')
    assert.equal(code, 0)
    assert.equal(stdout, 'EARLY\nLATE\n')
    assert.equal(stderr, 'ERRLINE\n')
  })
}

for (const cause of ['SIGINT', 'SIGTERM', 'SIGHUP', 'overflow']) {
  test(cause + ' preserves both blocked pipes past the background close deadline',
    { skip: win, timeout: 10000 }, async t => {
      const f = fixture(t)
      const overflow = cause === 'overflow'
      const data = Buffer.alloc(overflow ? RECORD / 2 + 1 : 512 * 1024, 0x41)
      fs.writeFileSync(join(f.input.cwd, 'block'), data)
      // Separate writes leave a final suffix in each child pipe while the
      // runner's own stdout/stderr are full and its consumer is still paused.
      const finish = 'echo first; echo second >&2; sleep 0.1; echo mid; echo mid >&2; ' +
        'sleep 0.1; echo tail; echo end >&2; touch finished; exit 23'
      const write = 'cat block; cat block >&2; '
      const command = overflow ? write + finish :
        "trap '" + finish + "' INT TERM HUP; " + write + 'touch ready; for i in 1 2 3 4 5; do sleep 0.2; done'
      const { child } = spawnWrapped(f, command)
      const closed = once(child, 'close')
      t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL') })
      child.stdout.pause()
      child.stderr.pause()
      if (!overflow) {
        await waitForFile(join(f.input.cwd, 'ready'))
        child.kill(cause)
      }
      await waitForFile(join(f.input.cwd, 'finished'))
      await new Promise(resolve => setTimeout(resolve, 400))
      const stdout = [], stderr = []
      child.stdout.on('data', b => stdout.push(b)).resume()
      child.stderr.on('data', b => stderr.push(b)).resume()
      assert.equal((await closed)[0], 23)
      for (const [chunks, suffix] of [[stdout, 'first\nmid\ntail\n'], [stderr, 'second\nmid\nend\n']]) {
        const result = Buffer.concat(chunks)
        assert.equal(result.length, data.length + suffix.length)
        assert.ok(result.subarray(0, data.length).equals(data))
        assert.equal(result.subarray(data.length).toString(), suffix)
      }
    })
}

test('a command cancelled by signal is not shadow-archived even if it exits zero', { skip: win }, async t => {
  const f = fixture(t)
  f.hook('SessionStart')
  append(f.input, model(1))
  f.hook('PreInvocation', { invocationNum: 0 })
  const data = '0123456789abcdefghi\n'.repeat(800)
  fs.writeFileSync(join(f.input.cwd, 'stream'), data)
  const marker = join(f.input.cwd, 'ready')
  const command = "trap '' INT TERM HUP; cat stream; touch ready; sleep 2.5; cat stream; exit 0"
  const { child, toolCall } = spawnWrapped(f, command)
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL') })
  let stdout = '', stderr = ''
  child.stdout.on('data', d => { stdout += d })
  child.stderr.on('data', d => { stderr += d })
  await waitForFile(marker)
  await new Promise(r => setTimeout(r, 250))
  child.kill('SIGTERM')
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('cancelled output was not flushed promptly')), 900)
    const check = () => {
      if (stdout.startsWith(data.slice(0, 80))) { clearTimeout(timer); resolve() }
    }
    child.stdout.on('data', check)
    check()
  })
  const [code] = await once(child, 'close')
  assert.equal(code, 0)
  assert.equal(stdout, data + data)
  assert.equal(stderr, '')
  assert.deepEqual(f.hook('PostToolUse', { toolCall }), {})
})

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

async function slowReader(t, f, command) {
  const { child } = spawnWrapped(f, command)
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL') })
  const stderr = []
  let background = 0
  const start = performance.now()
  child.stderr.on('data', b => stderr.push(b))
  child.stdout.on('data', b => {
    background += b.length
    child.stdout.pause()
    setTimeout(() => child.stdout.resume(), 16)
  })
  const [code] = await once(child, 'close')
  const elapsed = performance.now() - start
  t.diagnostic(`closed in ${elapsed.toFixed(1)} ms after ${background} background bytes`)
  assert.equal(code, 23)
  assert.ok(background > 65536, 'background writer must fill the pipe')
  assert.ok(elapsed < 1000, 'noisy background pipe delayed exit by ' + elapsed + ' ms')
  return Buffer.concat(stderr)
}

test('a delayed background writer cannot fill the capture buffer after a light foreground exits',
  { skip: win, timeout: 6000 }, async t => {
    const f = fixture(t)
    const stderr = await slowReader(t, f, 'echo ready >&2; (sleep 0.06; head -c 12582912 /dev/zero) & exit 23')
    assert.match(stderr.toString(), /^ready\n/) // zsh can also report a denied nice(5) for background jobs.
  })

test('a noisy background writer cannot renew the close deadline under backpressure',
  { skip: win, timeout: 6000 }, async t => {
    const f = fixture(t)
    // Overflow on stderr first so the throttled stdout only carries background data.
    fs.writeFileSync(join(f.input.cwd, 'block'), Buffer.alloc(RECORD + 1))
    const stderr = await slowReader(t, f, "trap '' HUP; cat block >&2; exec 2>/dev/null; cat block & exit 23")
    assert.equal(stderr.length, RECORD + 1)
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

for (const bytes of [16000, 24000, 46000, 128000]) {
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
    assert.deepEqual(f.state().fileReads, [])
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

test('50-line mixed stdout stays inline at 17K while larger useful offloads still work', { skip: win }, t => {
  const f = fixture(t)
  f.env.AGY_CLI_AUTO_COMPACT_OVERRIDE = '258K'
  append(f.input, model(1, 17000, 0))
  f.hook('PreInvocation', { invocationNum: 0 })
  const body = ('x'.repeat(108) + '\n').repeat(50)
  fs.writeFileSync(join(f.input.cwd, 'sample'), body)
  const command = 'cat sample; true'
  assert.equal(execute(f, command).stdout, body)
  assert.equal(f.state().archivedOutputs, 0)
  assert.equal(f.state().retained, 1)
  assert.equal(f.state().ceiling, 258000)
  f.env.AGY_CLI_AUTO_COMPACT_OVERRIDE = '1M'
  fs.writeFileSync(join(f.input.cwd, 'sample'), body.repeat(10))
  assert.match(execute(f, command).stdout, /shadow:ingress:/)
  assert.equal(f.state().ceiling, 1000000)
  assert.equal(f.state().archivedOutputs, 1)
})

test('diagnostic-heavy previews must save at least 250 tokens', { skip: win }, t => {
  const f = fixture(t)
  append(f.input, model(3, 10, 0))
  f.hook('PreInvocation', { invocationNum: 0 })
  const data = ('ERROR ' + '验'.repeat(200) + '\n').repeat(12)
  assert.ok(Buffer.byteLength(data) / 4 > f.state().thresholdTokens)
  fs.writeFileSync(join(f.input.cwd, 'output'), data)
  assert.equal(execute(f, 'cat output; true').stdout, data)
  assert.equal(f.state().retained, 1)
})

test('small outputs survive high context pressure unchanged', { skip: win }, t => {
  const f = fixture(t)
  f.env.AGY_CLI_AUTO_COMPACT_OVERRIDE = '450K'
  append(f.input, model(1))
  f.hook('PreInvocation', { invocationNum: 0 })
  const body = 'z'.repeat(4800)
  fs.writeFileSync(join(f.input.cwd, 'small'), body)
  assert.equal(execute(f, 'cat small').stdout, body)
  assert.equal(f.state().archivedOutputs, 0)
})

test('pure shell reads retain exactly 12,000 UTF-8 bytes and larger reads get a full-page pointer', { skip: win }, t => {
  const f = fixture(t)
  const body = '汉'.repeat(4000)
  const file = join(f.input.cwd, 'text file')
  fs.writeFileSync(file, body)
  for (const command of ['cat "text file"', 'head -c 12000 "text file"', 'cat "text file" | tail -c 12000']) {
    const result = execute(f, command)
    assert.equal(result.status, 0)
    assert.equal(result.stdout, body)
    assert.deepEqual(f.hook('PostToolUse', { toolCall: tool(command) }), {})
  }
  assert.equal(f.state().archivedOutputs, 0)
  assert.equal(fs.existsSync(join(f.root, 'shadow')), false)
  fs.appendFileSync(file, '\n')
  const card = execute(f, 'cat "text file"').stdout
  assert.match(card, /\[shadow:ingress:/)
  assert.match(card, /"action":"read","target":"ingress:[a-f0-9]{32}"/)
  const saved = get(f.root, f.input.conversationId, f.state().recent[0].target, false)
  assert.equal(saved.data.toString(), body + '\n')
})

test('failed readers and mixed commands keep normal offload rules and exit status', { skip: win }, t => {
  const f = fixture(t)
  fs.writeFileSync(join(f.input.cwd, 'text'), 'x'.repeat(9000))
  const failed = execute(f, 'cat text missing')
  assert.notEqual(failed.status, 0)
  assert.match(failed.stdout, /\[shadow:ingress:/)
  assert.match(execute(f, 'cat text; true').stdout, /\[shadow:ingress:/)
  assert.equal(f.state().archivedOutputs, 2)
})

test('shell inbound pressure preempts the price threshold only at the physical boundary', { skip: win }, t => {
  const f = fixture(t)
  f.env.AGY_CLI_AUTO_COMPACT_OVERRIDE = '450K'
  const data = 'entry\n'.repeat(1333) + 'xx'
  fs.writeFileSync(join(f.input.cwd, 'text'), data)
  const step = (n, prompt) => {
    append(f.input, model(n, prompt, 0))
    f.hook('PreInvocation', { invocationNum: n })
    assert.ok(f.state().thresholdTokens > 2000)
    return execute(f, 'cat text').stdout
  }
  assert.equal(step(1, 435999), data)
  f.env.AGY_LIVE_COMPACT_MIN_TOKENS = '5000'
  assert.equal(step(2, 436000), data)
  delete f.env.AGY_LIVE_COMPACT_MIN_TOKENS
  assert.match(step(3, 436000), /\[shadow:ingress:/)
  assert.equal(f.state().archivedOutputs, 1)
  assert.equal(f.state().compactions, 0)
})

test('disable between shell wrap and completion prevents publishing a card or receipt', { skip: win }, t => {
  const f = fixture(t)
  const body = 'record\n'.repeat(3000)
  fs.writeFileSync(join(f.input.cwd, 'large'), body)
  const toolCall = tool('cat large')
  const wrapped = f.hook('PreToolUse', { toolCall }).overwrite.CommandLine
  context(f.root, f.input.conversationId, { action: 'disable' })
  assert.equal(run('/bin/sh', ['-c', wrapped], { env: f.env }).stdout, body)
  assert.deepEqual(f.hook('PostToolUse', { toolCall }), {})
  assert.equal(f.state().archivedOutputs, 0)
  context(f.root, f.input.conversationId, { action: 'enable' })
  assert.match(execute(f, 'cat large').stdout, /\[shadow:ingress:/)
})

test('delayed retained and archived commands cannot roll back newer hook settings', { skip: win }, t => {
  const f = fixture(t)
  Object.assign(f.env, { AGY_LIVE_COMPACT_CEILING: '1M', AGY_LIVE_COMPACT_PRESET: 'experimental' })
  const body = 'record\n'.repeat(3000)
  fs.writeFileSync(join(f.input.cwd, 'large'), body)
  const original = { ...f.env }
  const wrap = cmd => {
    const toolCall = tool(cmd, cmd)
    return { toolCall, cmd: f.hook('PreToolUse', { toolCall }).overwrite.CommandLine }
  }
  const small = wrap('echo retained')
  const large = wrap('cat large')
  assert.equal(f.state().preset, 'experimental')
  assert.equal(f.state().ceiling, 1000000)
  Object.assign(f.env, { AGY_LIVE_COMPACT_CEILING: '258K', AGY_LIVE_COMPACT_PRESET: 'latest',
    AGY_LIVE_COMPACT_MIN_TOKENS: '9000' })
  f.hook('PreInvocation', { invocationNum: 1 })
  const current = f.state()
  assert.equal(current.preset, 'latest')
  assert.equal(current.ceiling, 258000)
  assert.equal(current.thresholdTokens, 9000)
  function checkPolicy() {
    const after = f.state()
    for (const key of ['hookPolicy', 'ceiling', 'preset', 'thresholdTokens', 'checkpointWarnTokens']) {
      assert.deepEqual(after[key], current[key], key)
    }
  }
  for (const [wrapped, expected] of [[small, /^retained\n$/], [large, /shadow:ingress:/]]) {
    const { cmd, toolCall } = wrapped
    const result = run('/bin/sh', ['-c', cmd], { env: f.env })
    assert.equal(result.status, 0)
    assert.match(result.stdout, expected)
    checkPolicy()
    const receipt = join(f.root, 'staging', digest(toolCall.id) + '.json')
    assert.equal(fs.existsSync(receipt), wrapped === large)
    const post = () => {
      const input = JSON.stringify({ ...f.input, hookEventName: 'PostToolUse', toolCall })
      const p = run(node, ['src/hook-cli.js'], { env: original, input })
      assert.equal(p.status, 0, p.stderr)
      return JSON.parse(p.stdout)
    }
    assert.deepEqual(post(), wrapped === large ? { overwriteResult: result.stdout } : {})
    assert.equal(fs.existsSync(receipt), false)
    assert.deepEqual(post(), {})
    checkPolicy()
  }
  const after = f.state()
  assert.equal(after.archivedOutputs, 1)
  assert.equal(after.retained, 1)
  assert.equal(after.pendingOffloads[0].registeredAt, undefined)
})

test('shell re-evaluates context pressure at completion when the prompt grew after wrapping', { skip: win }, t => {
  const f = fixture(t)
  f.env.AGY_LIVE_COMPACT_CEILING = '500K'
  f.env.AGY_CLI_AUTO_COMPACT_OVERRIDE = '200K'
  const body = 'x'.repeat(6000)
  fs.writeFileSync(join(f.input.cwd, 'text'), body)
  append(f.input, model(1, 186499, 0))
  f.hook('PreInvocation', { invocationNum: 0 })
  assert.equal(f.state().ceiling, 200000)
  assert.equal(f.state().checkpointWarnTokens, 188000)
  assert.ok(f.state().thresholdTokens > 1500)
  assert.equal(execute(f, 'cat text').stdout, body)
  const toolCall = tool('cat text', 'crossing')
  const wrapped = f.hook('PreToolUse', { toolCall }).overwrite.CommandLine
  append(f.input, model(2, 186500, 0))
  f.hook('PreInvocation', { invocationNum: 1 })
  const result = run('/bin/sh', ['-c', wrapped], { env: f.env })
  assert.match(result.stdout, /\[shadow:ingress:/)
  assert.deepEqual(f.hook('PostToolUse', { toolCall }), { overwriteResult: result.stdout })
})

test('JSON and NDJSON cards preserve verbatim streams, malformed records stay textual', { skip: win }, t => {
  const f = fixture(t)
  const records = Array.from({ length: 650 }, (_, id) => ({ id, value: '汉字' }))
  const lines = records.map(row => JSON.stringify(row))
  const inputs = [
    [JSON.stringify(records), /JSON array \(650\) keys: id, value\nFirst: .*"id":0.*\nLast: .*"id":649/],
    [JSON.stringify({ schema: 1, records }), /JSON object keys: schema, records/],
    [lines.join('\n') + '\n', /NDJSON \(650 records\) keys: id, value\nFirst: .*\nLast: .*"id":649/],
    ['[9007199254740993,"😀"]\n'.repeat(1200), /NDJSON \(1200 records\).*\nFirst: \[9007199254740993,"😀"\]\nLast: \[9007199254740993,"😀"\]/],
    ['"' + '😀'.repeat(12000) + '"', /JSON string\nSample: "😀+… \[omitted\]/u],
    [lines.toSpliced(250, 1, 'broken record').join('\n'), /#L1 /]
  ]
  for (const [data, expected] of inputs) {
    fs.writeFileSync(join(f.input.cwd, 'records'), data)
    const out = execute(f, 'cat records')
    assert.match(out.stdout, expected)
    assert.ok(!out.stdout.includes('�'))
    const target = f.state().recent[0].target
    assert.equal(get(f.root, f.input.conversationId, target, false).data.toString(), data)
  }
})

test('freeze after wrapping blocks new publication while preserving stdout', { skip: win }, t => {
  const f = fixture(t)
  const data = 'data\n'.repeat(4000)
  fs.writeFileSync(join(f.input.cwd, 'output'), data)
  const toolCall = tool('cat output')
  const wrapped = f.hook('PreToolUse', { toolCall }).overwrite.CommandLine
  const cmd = run(node, ['bin/agy-live-compact.js', 'freeze', '--data-dir', f.root], { env: f.env })
  assert.equal(cmd.status, 0, cmd.stderr)
  assert.equal(run('/bin/sh', ['-c', wrapped], { env: f.env }).stdout, data)
  assert.deepEqual(f.hook('PostToolUse', { toolCall }), {})
  assert.equal(f.state().archivedOutputs, 0)
})

test('wrapped commands honor the caller policy across a different runner environment and stale occupancy', { skip: win }, t => {
  const f = fixture(t)
  const body = ('x'.repeat(108) + '\n').repeat(50)
  fs.writeFileSync(join(f.input.cwd, 'small'), body)
  f.env.AGY_CLI_AUTO_COMPACT_OVERRIDE = '258K'
  append(f.input, model(1, 256000, 0))
  f.hook('PreInvocation', { invocationNum: 0 })
  const invoke = () => {
    const wrapped = f.hook('PreToolUse', { toolCall: tool('cat small; true') }).overwrite.CommandLine
    return run('/bin/sh', ['-c', wrapped], { env: { ...f.env, AGY_CLI_AUTO_COMPACT_OVERRIDE: '1M',
      AGY_LIVE_COMPACT_MIN_TOKENS: '9000', AGY_LIVE_COMPACT_PRESET: 'paper-v1' } }).stdout
  }
  assert.match(invoke(), /shadow:ingress:/)
  assert.equal(f.state().ceiling, 258000)
  append(f.input, { type: 'CHECKPOINT', step_index: 2 })
  f.hook('PreInvocation', { invocationNum: 1 })
  assert.equal(invoke(), body)
  assert.equal(f.state().archivedOutputs, 1)
  assert.equal(f.state().occupancyValid, false)
  assert.equal(f.state().preset, 'latest')
})

test('a signal inside spawn is forwarded once and listeners are removed on success and launch failure', t => {
  const f = fixture(t)
  const script = `
    const assert = require('node:assert/strict')
    const { EventEmitter } = require('node:events')
    const { PassThrough } = require('node:stream')
    const names = ['SIGINT', 'SIGTERM', 'SIGHUP']
    if (process.platform !== 'win32') names.push('SIGQUIT')
    const counts = () => names.map(n => process.listenerCount(n))
    const before = counts()
    let fail = false
    const sent = []
    require('node:child_process').spawn = () => {
      assert.deepEqual(counts(), before.map(n => n + 1))
      if (fail) throw Error('launch failed')
      process.emit('SIGTERM')
      const child = new EventEmitter()
      child.stdout = new PassThrough()
      child.stderr = new PassThrough()
      child.kill = signal => {
        sent.push(signal)
        child.stdout.end('x'.repeat(20000))
        child.stderr.end('err')
        child.emit('exit', 0, null)
        child.emit('close', 0, null)
      }
      return child
    }
    const { run } = require('./src/shell-runner')
    const config = { command: 'echo', conversationId: 'local-session', call: 'test' }
    ;(async () => {
      await run(config)
      assert.deepEqual(sent, ['SIGTERM'])
      assert.deepEqual(counts(), before)
      fail = true
      await assert.rejects(run(config), /launch failed/)
      assert.deepEqual(counts(), before)
    })().catch(error => { console.error(error); process.exitCode = 1 })
  `
  const p = run(node, ['-e', script], { env: f.env })
  assert.equal(p.status, 0, p.stderr)
  assert.equal(p.stdout, 'x'.repeat(20000))
  assert.equal(p.stderr, 'err')
  assert.equal(f.state().archivedOutputs, 0)
})

test('stdin ignore gives read immediate EOF even when the caller keeps stdin open',
  { skip: win, timeout: 4000 }, async t => {
    const f = fixture(t)
    f.env.AGY_LIVE_COMPACT_STDIN_IGNORE = '1'
    const { child } = spawnWrapped(f, 'if read value; then echo input; else echo EOF; fi', 'pipe')
    t.after(() => child.stdin.destroy())
    let text = ''
    child.stdout.on('data', data => { text += data })
    assert.equal((await once(child, 'close'))[0], 0)
    assert.equal(text, 'EOF\n')
  })

test('opt-in streaming shows both channels before host input, with no duplicate output or receipt',
  { skip: win, timeout: 5000 }, async t => {
    const f = fixture(t)
    f.env.AGY_LIVE_COMPACT_STREAM_AFTER_MS = '75'
    const body = 'live\n'.repeat(4000)
    fs.writeFileSync(join(f.input.cwd, 'stream'), body)
    const { child, toolCall } = spawnWrapped(f, 'cat stream; echo ready >&2; read value; echo "$value"; cat stream', 'pipe')
    t.after(() => child.stdin.destroy())
    const closed = once(child, 'close')
    let stdout = '', stderr = ''
    child.stdout.on('data', b => { stdout += b })
    child.stderr.on('data', b => { stderr += b })
    await Promise.all([once(child.stdout, 'data'), once(child.stderr, 'data')])
    assert.equal(child.exitCode, null)
    child.stdin.end('continue\n')
    assert.equal((await closed)[0], 0)
    assert.equal(stdout, body + 'continue\n' + body)
    assert.equal(stderr, 'ready\n')
    assert.deepEqual(f.hook('PostToolUse', { toolCall }), {})
    assert.equal(f.state().archivedOutputs, 0)
    assert.equal(f.state().retained, 1)
    for (const setting of ['0', '-1', 'invalid', '10000']) {
      f.env.AGY_LIVE_COMPACT_STREAM_AFTER_MS = setting
      assert.match(execute(f, 'cat stream').stdout, /shadow:ingress:/)
    }
  })

test('default and configured grace preserve late writes on inherited pipes', { skip: win }, t => {
  const f = fixture(t)
  for (const [grace, delay] of [[undefined, '0.38'], ['1400', '0.9']]) {
    if (grace) f.env.AGY_LIVE_COMPACT_CLOSE_GRACE_MS = grace
    const p = execute(f, "trap '' HUP; echo early; (sleep " + delay + "; echo late; echo final >&2) & exit 23")
    assert.equal(p.status, 23)
    assert.equal(p.stdout, 'early\nlate\n')
    assert.match(p.stderr, /final\n$/)
  }
})

test('an infinite background writer is cut off at the byte bound even with a long grace',
  { skip: win, timeout: 5000 }, async t => {
    const f = fixture(t)
    f.env.AGY_LIVE_COMPACT_CLOSE_GRACE_MS = '3000'
    const { child } = spawnWrapped(f, "trap '' HUP; (sleep 0.08; exec yes) & exit 23")
    const start = performance.now()
    let bytes = 0
    child.stdout.on('data', chunk => { bytes += chunk.length })
    assert.equal((await once(child, 'close'))[0], 23)
    assert.equal(bytes, 256 * 1024)
    assert.ok(performance.now() - start < 1500)
  })

test('the wrapped billing mode governs both shell cost checks across a different runner environment', { skip: win }, t => {
  const f = fixture(t)
  const body = 'x'.repeat(7520)
  fs.writeFileSync(join(f.input.cwd, 'text'), body)
  append(f.input, model(1, 200000, 0))
  f.hook('PreInvocation', { invocationNum: 0 })
  const invoke = (caller, runner) => {
    f.env.AGY_LIVE_COMPACT_BILLING_MODE = caller
    const toolCall = tool('cat text; true', caller)
    const wrapped = f.hook('PreToolUse', { toolCall }).overwrite.CommandLine
    assert.equal(f.state().hookPolicy.AGY_LIVE_COMPACT_BILLING_MODE, caller)
    const result = run('/bin/sh', ['-c', wrapped], { env: { ...f.env, AGY_LIVE_COMPACT_BILLING_MODE: runner } })
    assert.equal(result.status, 0, result.stderr)
    return result.stdout
  }
  assert.equal(invoke('metered', 'local'), body)
  assert.equal(f.state().billingRegime, 'known_cloud')
  assert.ok(f.state().thresholdTokens > body.length / 4)
  assert.match(invoke('flat', 'metered'), /shadow:ingress:/)
  assert.ok(f.state().thresholdTokens < body.length / 4)
  assert.equal(f.state().billingRegime, 'flat')
  assert.equal(f.state().archivedOutputs, 1)
})
