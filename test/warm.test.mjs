import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { join } from 'node:path'
import { once } from 'node:events'
import { spawn } from 'node:child_process'
import { setTimeout as delay } from 'node:timers/promises'
import { fixture, node, run, model, append, tool } from './support.mjs'
import { context } from '../src/context.js'
import { handle, COLD } from '../src/hook-cli.js'
import { openLane } from '../src/hook-pipe.js'
import { policyEnv } from '../src/penro-policy.js'
import { load, update, recordRead } from '../src/storage.js'

function frame(nonce, request) {
  const env = { ...policyEnv({}), AGY_LIVE_COMPACT_SKIP_COMMANDS: null }
  return nonce + '\t' + JSON.stringify(env) + '\t' + request + '\n'
}

async function launch(f, input, env, cwd = process.cwd()) {
  const child = spawn(join(process.cwd(), 'bin/run-node.sh'), ['./src/hook-cli.js'],
    { cwd, env, timeout: 5000 })
  const exit = once(child, 'close')
  let out = '', err = ''
  child.stdout.on('data', chunk => { out += chunk })
  child.stderr.on('data', chunk => { err += chunk })
  child.stdin.end(JSON.stringify({ ...f.input, ...input }) + '\n')
  assert.equal((await exit)[0], 0, err)
  return JSON.parse(out)
}

test('an abandoned warm reply expires and a late done cannot release the next owner',
  { skip: process.platform !== 'darwin', timeout: 10000 }, async t => {
    const f = fixture(t)
    const close = openLane(f.root)
    t.after(close)
    const lane = join(f.root, '.hook-v5-' + process.pid)
    const lock = join(lane, 'busy')
    const input = join(lane, 'in')
    const launcher = join(process.cwd(), 'bin/run-node.sh')
    // No hook-cli.js in this cwd, so cold fallback cannot mask a wedged FIFO.
    const options = { cwd: f.base, env: f.env, timeout: 3500 }
    const request = JSON.stringify({ ...f.input, hookEventName: 'PreToolUse', toolCall: tool('echo recovered') })
    // Simulate a client timing out after sending the request, before reading
    // the response or writing "done". Leave the stale reply in the FIFO.
    fs.writeFileSync(lock, '', { flag: 'wx' })
    fs.writeFileSync(input, frame('1-1', request))
    await delay(100)
    assert.ok(fs.existsSync(lock))
    async function waitForUnlock() {
      const deadline = Date.now() + 3500
      while (fs.existsSync(lock) && Date.now() < deadline) await delay(20)
      assert.equal(fs.existsSync(lock), false)
    }
    await waitForUnlock()
    const client = spawn(launcher, ['./src/hook-cli.js'], options)
    const exit = once(client, 'close')
    let reply = ''
    client.stdout.on('data', chunk => { reply += chunk })
    client.stdin.end(request)
    assert.equal((await exit)[0], 0)
    assert.match(JSON.parse(reply).overwrite.CommandLine, /echo recovered/)
    await waitForUnlock()

    // A second client reads the reply but exits without acknowledging it.
    // A late acknowledgement from the first client must leave this lock alone.
    fs.writeFileSync(lock, '', { flag: 'wx' })
    fs.writeFileSync(input, frame('1-2', request) + 'done 1-1\n')
    const reader = fs.openSync(join(lane, 'out'), fs.constants.O_RDONLY | fs.constants.O_NONBLOCK)
    try {
      await delay(100)
      const buf = Buffer.alloc(4096)
      const size = fs.readSync(reader, buf)
      assert.match(buf.toString('utf8', 0, size), /^1-2 .*echo recovered/)
      assert.ok(fs.existsSync(lock))
    } finally { fs.closeSync(reader) }
    await waitForUnlock()
    assert.ok(fs.statSync(input).isFIFO())
    assert.equal(fs.existsSync(join(f.root, 'last-error.json')), false)
  })

test('private warm launch, concurrent writers, multiline and long fallback, EOF teardown',
  { skip: process.platform !== 'darwin', timeout: 15000 }, async t => {
    const f = fixture(t)
    append(f.input, model(9015))
    f.env.AGY_CLI_AUTO_COMPACT_OVERRIDE = '258K'
    const server = spawn(node, ['src/mcp-server.js', '--data-dir', f.root], { env: f.env })
    t.after(() => { if (server.exitCode === null) server.kill() })
    server.stdin.write('{"jsonrpc":"2.0","id":1,"method":"ping"}\n')
    await once(server.stdout, 'data')
    const dir = join(f.root, '.hook-v5-' + server.pid)
    assert.equal(fs.statSync(dir).mode & 0o777, 0o700)
    for (const key of ['in', 'out']) {
      const stat = fs.statSync(join(dir, key))
      assert.ok(stat.isFIFO())
      assert.equal(stat.mode & 0o777, 0o600)
    }
    async function invoke(args, pretty, env = f.env) {
      const command = spawn('./bin/run-node.sh', ['./src/hook-cli.js'], { env, timeout: 5000 })
      const exit = once(command, 'close')
      let output = ''
      command.stdout.on('data', data => { output += data })
      command.stdin.end(JSON.stringify({ ...f.input, ...args }, null, pretty) + '\n')
      assert.equal((await exit)[0], 0)
      return JSON.parse(output)
    }
    const input = { hookEventName: 'PreInvocation', invocationNum: 0 }
    const first = await invoke(input, 0, { ...f.env, PATH: '/nonexistent', HOME: f.base })
    assert.match(JSON.stringify(first), /live_compact_notice/)
    const small = { ...input, conversationId: 'small-window', invocationNum: 4 }
    const large = { ...input, conversationId: 'large-window', invocationNum: 4 }
    assert.match(JSON.stringify(await invoke(small)), /live_compact_notice/)
    assert.deepEqual(await invoke(large, 0, { ...f.env, AGY_CLI_AUTO_COMPACT_OVERRIDE: '1M' }), {})
    assert.match(JSON.stringify(await invoke(large, 0, { ...f.env, AGY_LIVE_COMPACT_CEILING: '1M' })),
      /live_compact_notice/)
    assert.equal(f.state().ceiling, 258000)
    const custom = { hookEventName: 'PreToolUse', toolCall: tool('linear issue list') }
    assert.deepEqual(await invoke(custom, 0, { ...f.env, AGY_LIVE_COMPACT_SKIP_COMMANDS: 'glab\n linear.exe' }), {})
    assert.ok((await invoke(custom)).overwrite)
    assert.deepEqual(await invoke(input, 2), {})
    assert.deepEqual(await invoke({ ...input, lastUserInput: 'a'.repeat(16000) }), {})
    await Promise.all(Array.from({ length: 6 }, async (_, i) => {
      const command = 'echo item-' + i
      const result = await invoke({ hookEventName: 'PreToolUse', toolCall: tool(command, 'c-' + i) })
      assert.ok(result.overwrite.CommandLine.includes(command))
    }))
    assert.equal(f.state().calls, 3)
    const closed = once(server, 'close')
    server.stdin.end()
    assert.equal((await closed)[0], 0)
    assert.ok(!fs.existsSync(dir))
    assert.deepEqual(await invoke(input), {})
    assert.equal(f.state().calls, 4)
  })

test('wildcard fast paths do not write state or wait for a transcript flush', t => {
  const f = fixture(t)
  const cases = [
    { hookEventName: 'PreToolUse', toolCall: { name: 'edit_file' } },
    { hookEventName: 'PostToolUse', toolCall: { name: 'write_file' } },
    { hookEventName: 'PostToolUse', stepIdx: 12, toolCall: { name: 'call_mcp_tool' } }
  ]
  for (const args of cases) {
    const input = { ...f.input, ...args }
    assert.deepEqual(handle(f.root, input), {})
    const start = performance.now()
    for (let n = 0; n < 1000; n++) handle(f.root, input)
    assert.ok((performance.now() - start) / 1000 < 1, args.toolCall.name)
  }
  assert.deepEqual(fs.readdirSync(f.root), [])
})

test('same-ceiling FIFO uses caller minimum, warning, badge, preset and unset fields just like cold hooks',
  { skip: process.platform !== 'darwin', timeout: 15000 }, async t => {
    const f = fixture(t)
    const common = { ...f.env, AGY_CLI_AUTO_COMPACT_OVERRIDE: '258K' }
    const worker = { ...common, AGY_LIVE_COMPACT_MIN_TOKENS: '9000', AGY_LIVE_COMPACT_WARN_TOKENS: '190000',
      AGY_LIVE_COMPACT_USER_BADGE: '0', AGY_LIVE_COMPACT_PRESET: 'experimental',
      PENRO_PRESET: 'paper-v1', AGY_LIVE_COMPACT_BILLING_MODE: 'local', AGY_LIVE_COMPACT_SKIP_COMMANDS: 'mycli' }
    const server = spawn(node, ['src/mcp-server.js', '--data-dir', f.root], { env: worker })
    t.after(() => { if (server.exitCode === null) server.kill() })
    server.stdin.write('{"jsonrpc":"2.0","id":1,"method":"ping"}\n')
    await once(server.stdout, 'data')
    const lock = join(f.root, '.hook-v5-' + server.pid, 'busy')
    async function warm(input, extra = {}, cwd = f.base) {
      const until = Date.now() + 3000
      while (fs.existsSync(lock) && Date.now() < until) await delay(10)
      // Only a notice may require the CLI in the working directory.
      return launch(f, input, { ...common, ...extra }, cwd)
    }
    append(f.input, model(1, 215000, 0))
    const invoke = { hookEventName: 'PreInvocation', invocationNum: 0 }
    const id = f.input.conversationId
    for (const [vars, preset, min, warn, message] of [
      [{}, 'latest', 0, 246000, 'archived'],
      [{ AGY_LIVE_COMPACT_MIN_TOKENS: '7000', AGY_LIVE_COMPACT_WARN_TOKENS: '210000',
        AGY_LIVE_COMPACT_USER_BADGE: '1', AGY_LIVE_COMPACT_BILLING_MODE: 'flat', PENRO_PRESET: 'paper-v1' }, 'paper-v1', 7000, 210000, 'live_compact_notice'],
      [{ AGY_LIVE_COMPACT_MIN_TOKENS: '6000', AGY_LIVE_COMPACT_USER_BADGE: '0',
        AGY_LIVE_COMPACT_PRESET: 'experimental', PENRO_PRESET: 'paper-v1' }, 'experimental', 6000, 246000, null],
      [{ AGY_LIVE_COMPACT_MIN_TOKENS: '', AGY_LIVE_COMPACT_PRESET: 'latest' }, 'latest', 0, 246000, 'archived']
    ]) {
      for (const key of [id, 'cold']) update(f.root, key, s => s.archivedOutputs++)
      const output = await warm(invoke, vars, message === 'live_compact_notice' ? process.cwd() : f.base)
      const result = run(node, ['src/hook-cli.js'], { env: { ...common, ...vars },
        input: JSON.stringify({ ...f.input, ...invoke, conversationId: 'cold' }) })
      assert.deepEqual(output, JSON.parse(result.stdout.replaceAll('cold', id)))
      if (message) assert.match(JSON.stringify(output), new RegExp(message))
      else assert.deepEqual(output, {})
      const state = f.state(), baseline = load(f.root, 'cold')
      for (const key of ['hookPolicy', 'preset', 'thresholdTokens', 'ceiling', 'checkpointWarnTokens', 'billingRegime', 'priceRates']) {
        assert.deepEqual(state[key], baseline[key], key)
      }
      assert.equal(state.preset, preset)
      assert.equal(state.billingRegime, vars.AGY_LIVE_COMPACT_BILLING_MODE ?? 'known_cloud')
      assert.equal(state.ceiling, 258000)
      assert.equal(state.checkpointWarnTokens, warn)
      assert.equal(state.hookPolicy.AGY_LIVE_COMPACT_MIN_TOKENS, vars.AGY_LIVE_COMPACT_MIN_TOKENS ?? null)
      if (min) assert.equal(state.thresholdTokens, min)
      else assert.ok(state.thresholdTokens < 6000)
    }
    const pre = { hookEventName: 'PreToolUse', toolCall: tool('mycli list') }
    assert.ok((await warm(pre)).overwrite)
    assert.deepEqual(await warm(pre, { AGY_LIVE_COMPACT_SKIP_COMMANDS: 'other, mycli' }), {})
    const call = { hookEventName: 'PostToolUse', stepIdx: 3, toolCall: { name: 'mcp_lookup', id: 'one' } }
    fs.writeFileSync(join(f.base, 'transcript_full.jsonl'), JSON.stringify({
      type: 'MCP_TOOL', step_index: 3, tool_call_id: 'one', result: 'x'.repeat(20000) }))
    const prior = f.state()
    assert.deepEqual(await warm(call, { AGY_LIVE_COMPACT_MIN_TOKENS: '6000' }), {})
    assert.equal(f.state().thresholdTokens, prior.thresholdTokens)
    assert.deepEqual(f.state().hookPolicy, prior.hookPolicy)
    assert.match((await warm(call)).overwriteResult, /shadow:ingress:/)
    assert.equal(f.state().archivedOutputs, 5)
    assert.equal(f.state().preset, 'latest')
    server.stdin.end()
    await once(server, 'close')
  })

const darwin = { skip: process.platform !== 'darwin', timeout: 10000 }
const invoke = { hookEventName: 'PreInvocation', invocationNum: 0 }

function noticeFixture(t, kind) {
  const f = fixture(t)
  f.env.AGY_CLI_AUTO_COMPACT_OVERRIDE = '450K'
  append(f.input, kind === 'empty' ? model(1, 5000, 0) : model(1))
  if (kind === 'recovery') {
    context(f.root, f.input.conversationId, { action: 'checkpoint', summary: 'original anchor' })
    append(f.input, { type: 'CHECKPOINT', step_index: 2 })
  }
  const input = { ...f.input, ...invoke }
  const dir = join(f.root, 'sessions')
  return { ...f, input, dir, file: join(dir, input.conversationId + '.json'),
    tag: kind === 'warning' ? 'live_compact_notice' : 'penro_directory' }
}

function cold(f, nonce, preload) {
  const env = { ...f.env, AGY_LIVE_COMPACT_HOOK_NONCE: nonce }
  const args = preload ? ['-r', preload] : []
  const p = run(node, [...args, 'src/hook-cli.js'], { env, input: JSON.stringify(f.input) })
  assert.equal(p.status, 0, p.stderr)
  return JSON.parse(p.stdout)
}

function assertClean(f) {
  const raw = JSON.parse(fs.readFileSync(f.file))
  assert.equal(raw.pendingDelivery, undefined)
  assert.equal(raw.retryNotice, undefined)
  assert.deepEqual(fs.readdirSync(f.dir), [f.input.conversationId + '.json'])
}

async function waitForRelease(lock) {
  const deadline = performance.now() + 1200
  while (fs.existsSync(lock) && performance.now() < deadline) await delay(5)
  assert.equal(fs.existsSync(lock), false, 'done must release the lane before the 2 s lease')
}

test('ordinary invocations, tool hooks and Stop use only the warm lane', darwin, async t => {
  const f = noticeFixture(t, 'empty')
  t.after(openLane(f.root))
  const lock = join(f.root, '.hook-v5-' + process.pid, 'busy')
  const toolCall = tool('echo warm')
  async function warm(input) {
    // No CLI in this directory. Any cold fallback fails the test.
    const output = await launch(f, input, f.env, f.base)
    await waitForRelease(lock)
    return output
  }
  assert.deepEqual(await warm(invoke), {})
  assert.match((await warm({ hookEventName: 'PreToolUse', toolCall })).overwrite.CommandLine, /echo warm/)
  assert.deepEqual(await warm({ hookEventName: 'PostToolUse', toolCall }), {})
  assert.deepEqual(await warm({ hookEventName: 'PreToolUse', toolCall: { name: 'edit_file' } }), {})
  assert.deepEqual(await warm({ hookEventName: 'Stop' }), {})
  assert.equal(f.state().calls, 1)
  assert.ok(f.state().lastStoppedAt)
})

for (const kind of ['warning', 'recovery']) {
  test('warm ' + kind + ' discards the entire draft, including queued read telemetry', t => {
    const f = noticeFixture(t, kind)
    f.hook('PreToolUse', { toolCall: { name: 'view_file', id: 'read', args: { AbsolutePath: 'one.txt' } } })
    const snapshot = () => fs.readdirSync(f.dir).sort().map(name => [name, fs.readFileSync(join(f.dir, name))])
    const before = snapshot()
    assert.ok(before.some(([name]) => name.endsWith('.reads')))
    const delivery = { nonce: '100-1', warm: true }
    assert.equal(handle(f.root, f.input, f.env, delivery), COLD)
    assert.deepEqual(delivery, { nonce: '100-1', warm: true })
    assert.deepEqual(snapshot(), before)
    assert.equal(fs.existsSync(join(f.root, 'active-session.json')), false)
    assert.equal(f.state().calls, 0)
    assert.match(JSON.stringify(cold(f, delivery.nonce)), new RegExp(f.tag))
    assert.equal(f.state().calls, 1)
    assertClean(f)
  })
}

// Pause the actual Bash reader inside read -t, after it has sent the request.
// The complete frame reaches the FIFO even though the caller misses it.
async function throughLane(t, f, pause) {
  t.after(openLane(f.root))
  const lock = join(f.root, '.hook-v5-' + process.pid, 'busy')
  const probe = join(f.base, 'probe.cjs')
  const log = join(f.base, 'cold.jsonl')
  fs.writeFileSync(probe, `
    if (process.argv[1]?.endsWith('hook-cli.js')) {
      const fs = require('node:fs')
      fs.appendFileSync(process.env.PROBE, JSON.stringify({
        pid: process.pid, nonce: process.env.AGY_LIVE_COMPACT_PIPE_NONCE,
        inherited: process.env.AGY_LIVE_COMPACT_HOOK_NONCE
      }) + '\\n')
    }
  `)
  const child = spawn('./bin/run-node.sh', ['./src/hook-cli.js'], { timeout: 6500,
    env: { ...f.env, NODE_OPTIONS: '--require="' + probe + '"', PROBE: log,
      AGY_LIVE_COMPACT_HOOK_NONCE: '9-1', AGY_LIVE_COMPACT_PIPE_NONCE: '9-2' } })
  const exit = once(child, 'close')
  let out = '', err = '', frame, resume, size
  child.stdout.on('data', chunk => { out += chunk })
  child.stderr.on('data', chunk => { err += chunk })
  t.after(() => {
    clearTimeout(resume)
    if (child.exitCode === null) { child.kill('SIGCONT'); child.kill('SIGKILL') }
  })
  const write = fs.writeSync
  const wait = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
  t.mock.method(fs, 'writeSync', (fd, bytes, ...args) => {
    if (frame || !Buffer.isBuffer(bytes) || !fs.fstatSync(fd).isFIFO()) return write(fd, bytes, ...args)
    frame = bytes.toString()
    if (pause) {
      wait(60)
      child.kill('SIGSTOP')
      resume = setTimeout(() => child.kill('SIGCONT'), 1300)
      wait(30)
    }
    size = write(fd, bytes, ...args)
    return size
  })
  child.stdin.end(JSON.stringify(f.input) + '\n')
  assert.equal((await exit)[0], 0, err)
  assert.match(frame, /^\d+-\d+ .+\n$/)
  assert.equal(size, Buffer.byteLength(frame))
  const nonce = frame.split(' ')[0]
  // The CLI ran exactly once, in the launcher's original process.
  assert.deepEqual(fs.readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line)),
    [pause ? { pid: child.pid, nonce } : { pid: child.pid }])
  if (!pause) await waitForRelease(lock)
  return { nonce, body: frame.slice(nonce.length + 1), out }
}

for (const kind of ['warning', 'recovery', 'empty']) {
  for (const pause of kind === 'empty' ? [true] : [false, true]) {
    test((pause ? 'paused reader timeout' : 'immediate done and exec') + ' for ' + kind, darwin, async t => {
      const f = noticeFixture(t, kind)
      const { nonce, body, out } = await throughLane(t, f, pause)
      if (kind === 'empty') {
        assert.equal(body, '{}\n')
        assert.equal(out, body)
      } else {
        assert.equal(body, 'cold\n')
        assert.match(JSON.parse(out).injectSteps[0].systemMessage.systemMessage, new RegExp(f.tag))
        if (kind === 'recovery') assert.match(out, /original anchor/)
      }
      if (pause) assert.deepEqual(cold(f, nonce), {})
      else assert.equal(f.state().invocationNonces, undefined)
      assert.equal(f.state().calls, 1)
      assert.deepEqual(f.hook('PreInvocation', invoke), {})
      if (pause) assert.deepEqual(cold(f, nonce), {})
      assert.equal(f.state().calls, 2)
      assert.equal(f.state().compactions, kind === 'recovery' ? 1 : 0)
      assertClean(f)
    })
  }
}

test('paused reader recomputes the exact shell rewrite without a second read event', darwin, async t => {
  const f = noticeFixture(t, 'empty')
  f.input.hookEventName = 'PreToolUse'
  f.input.toolCall = tool('cat example.txt')
  const { body, out } = await throughLane(t, f, true)
  assert.match(JSON.parse(body).overwrite.CommandLine, /cat example.txt/)
  assert.equal(out, body)
  const rows = fs.readFileSync(join(f.dir, f.input.conversationId + '.reads'), 'utf8')
  assert.equal(rows.trim().split('\n').length, 1)
})

function preload(f, source) {
  const path = join(f.base, 'fault.cjs')
  fs.writeFileSync(path, "const fs = require('node:fs')\n" + source)
  return path
}

for (const kind of ['warning', 'recovery']) {
  for (const handoff of [false, true]) {
    test('zero-byte EPIPE releases ' + kind + (handoff ? ' after FIFO handoff' : ' on cold startup'),
      { skip: handoff ? process.platform !== 'darwin' : process.platform === 'win32', timeout: 8000 }, async t => {
        const f = noticeFixture(t, kind)
        if (handoff) t.after(openLane(f.root))
        const pipe = join(f.base, 'closed')
        assert.equal(run('/usr/bin/mkfifo', [pipe]).status, 0)
        const reader = fs.openSync(pipe, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK)
        const writer = fs.openSync(pipe, fs.constants.O_WRONLY | fs.constants.O_NONBLOCK)
        fs.closeSync(reader)
        const fault = preload(f, `
          const write = fs.writeFileSync
          fs.writeFileSync = (path, ...args) => {
            if (String(path).includes('.written-')) write(process.env.PROBE, 'unexpected marker')
            return write(path, ...args)
          }
        `)
        const probe = join(f.base, 'marker-created')
        const env = { ...f.env, NODE_OPTIONS: '--require="' + fault + '"', PROBE: probe,
          AGY_LIVE_COMPACT_HOOK_NONCE: '123-1' }
        try {
          const child = spawn(handoff ? './bin/run-node.sh' : node, ['./src/hook-cli.js'],
            { env, stdio: ['pipe', writer, 'pipe'], timeout: 5500 })
          const exit = once(child, 'close')
          child.stdin.end(JSON.stringify(f.input))
          assert.deepEqual(await exit, [0, null])
        } finally { fs.closeSync(writer) }
        assert.equal(JSON.parse(fs.readFileSync(join(f.root, 'last-error.json'))).code, 'EPIPE')
        assert.equal(fs.existsSync(probe), false)
        const state = JSON.parse(fs.readFileSync(f.file))
        assert.equal(state.pendingDelivery, undefined)
        assert.equal(state.warnedAt, undefined)
        assert.equal(state.retryNotice.kind, kind)
        assert.equal(state.calls, 1)
        const { owner, output } = state.retryNotice
        if (handoff) assert.equal(owner, undefined)
        else assert.equal(owner, '123-1')
        assert.deepEqual(fs.readdirSync(f.dir), [f.input.conversationId + '.json'])
        const retry = handoff ? f.hook('PreInvocation', invoke) : cold(f, owner)
        assert.deepEqual(retry, output)
        assert.match(JSON.stringify(retry), new RegExp(f.tag))
        if (!handoff) assert.deepEqual(cold(f, owner), {})
        assert.equal(f.state().calls, handoff ? 2 : 1)
        assert.deepEqual(f.hook('PreInvocation', invoke), {})
        assertClean(f)
      })
  }

  for (const ms of [1900, 2050]) {
    test('cold ' + kind + ' reconciles post-write rename EIO first at +' + ms + ' ms', t => {
      const f = noticeFixture(t, kind)
      const now = Date.now()
      const fault = preload(f, `
        Date.now = () => ${now}
        const write = fs.writeSync
        const rename = fs.renameSync
        let visible = false
        fs.writeSync = (fd, data, ...args) => {
          const size = write(fd, data, ...args)
          if (fd === 1 && size > 0 && data.includes('${f.tag}')) visible = true
          return size
        }
        fs.renameSync = (from, to) => {
          if (visible && to === ${JSON.stringify(f.file)}) {
            throw Object.assign(Error('post-write failure'), { code: 'EIO' })
          }
          return rename(from, to)
        }
      `)
      const reply = cold(f, '201-1', fault)
      assert.match(JSON.stringify(reply), new RegExp(f.tag))
      assert.equal(JSON.parse(fs.readFileSync(join(f.root, 'last-error.json'))).code, 'EIO')
      const { pendingDelivery: pending } = JSON.parse(fs.readFileSync(f.file))
      assert.equal(pending.expiresAt, now + 2000)
      assert.deepEqual(pending.output, reply)
      const marker = join(f.dir, '.written-' + pending.claim)
      const st = fs.lstatSync(marker)
      assert.ok(st.isFile())
      assert.equal(st.nlink, 1)
      assert.equal(f.state().pendingDelivery, undefined)
      assert.ok(fs.existsSync(marker), 'read-only reconciliation must retain the marker')
      for (const elapsed of [ms, 2050, 86400000]) {
        const clock = preload(f, 'Date.now = () => ' + (now + elapsed))
        assert.deepEqual(cold(f, undefined, clock), {})
        assertClean(f)
      }
      assert.deepEqual(cold(f, '201-1'), {})
      assert.equal(f.state().calls, 4)
      if (kind === 'warning') assert.equal(f.state().warnedAt, -1)
      else assert.equal(f.state().compactions, 1)
    })
  }
}

for (const kind of ['warning', 'recovery']) {
  for (const next of ['same', 'new']) {
    test('pre-write crash leaves a renewable ' + kind + ' claim for the ' + next + ' nonce', t => {
      const f = noticeFixture(t, kind)
      const now = Date.now()
      // Exit after the claim is saved and the first lock is released.
      const child = run(node, ['-e', `
        Date.now = () => ${now}
        const input = JSON.parse(require('node:fs').readFileSync(0))
        const reply = require('./src/hook-cli').handle(process.env.PLUGIN_DATA, input, process.env,
          { confirmWrite: true, nonce: '301-1' })
        process.exit(reply.injectSteps ? 0 : 1)
      `], { env: f.env, input: JSON.stringify(f.input) })
      assert.equal(child.status, 0, child.stderr)
      assert.equal(child.stdout, '')
      const claim = f.state().pendingDelivery
      assert.equal(claim.kind, kind)
      assert.equal(claim.expiresAt, now + 2000)
      assert.deepEqual(fs.readdirSync(f.dir), [f.input.conversationId + '.json'])
      const clock = ms => preload(f, 'Date.now = () => ' + (now + ms))
      assert.deepEqual(cold(f, claim.owner, clock(1900)), {})
      assert.deepEqual(f.state().pendingDelivery, claim)
      const nonce = next === 'same' ? claim.owner : '301-2'
      assert.deepEqual(cold(f, nonce, clock(2050)), claim.output)
      assert.deepEqual(cold(f, claim.owner), {})
      assert.deepEqual(cold(f, nonce), {})
      assert.equal(f.state().calls, next === 'same' ? 1 : 2)
      assert.deepEqual(f.hook('PreInvocation', invoke), {})
      assertClean(f)
    })
  }

  test('concurrent cold processes share one ' + kind + ' delivery', async t => {
    const f = noticeFixture(t, kind)
    const results = await Promise.all(['410-1', '410-1', '410-2', '410-2'].map(async nonce => {
      const child = spawn(node, ['src/hook-cli.js'], {
        env: { ...f.env, AGY_LIVE_COMPACT_HOOK_NONCE: nonce }, timeout: 6000 })
      const exit = once(child, 'close')
      let output = ''
      child.stdout.on('data', data => { output += data })
      child.stdin.end(JSON.stringify(f.input))
      assert.deepEqual(await exit, [0, null])
      return JSON.parse(output)
    }))
    const notices = results.filter(item => item.injectSteps)
    assert.equal(notices.length, 1)
    assert.match(JSON.stringify(notices[0]), new RegExp(f.tag))
    assert.equal(f.state().calls, 2)
    assertClean(f)
  })

  test('a positive stdout write followed by EPIPE does not replay ' + kind, t => {
    const f = noticeFixture(t, kind)
    const fault = preload(f, `
      const write = fs.writeSync
      let started = false
      fs.writeSync = (fd, data, ...args) => {
        if (fd !== 1) return write(fd, data, ...args)
        if (started) throw Object.assign(Error('reader exited'), { code: 'EPIPE' })
        started = true
        return write(fd, data, 0, 1)
      }
    `)
    const child = run(node, ['-r', fault, 'src/hook-cli.js'], { env: f.env, input: JSON.stringify(f.input) })
    assert.equal(child.status, 0, child.stderr)
    assert.equal(child.stdout, '{')
    assert.equal(JSON.parse(fs.readFileSync(join(f.root, 'last-error.json'))).code, 'EPIPE')
    assertClean(f)
    assert.deepEqual(f.hook('PreInvocation', invoke), {})
  })
}

for (const kind of ['warning', 'recovery']) {
  test('a failed initial ' + kind + ' claim save cannot emit or consume the notice', t => {
    const f = noticeFixture(t, kind)
    const fault = preload(f, `
      const rename = fs.renameSync
      fs.renameSync = (from, to) => {
        if (to === ${JSON.stringify(f.file)}) throw Object.assign(Error('claim failed'), { code: 'EIO' })
        return rename(from, to)
      }
    `)
    assert.deepEqual(cold(f, '503-1', fault), {})
    assert.equal(JSON.parse(fs.readFileSync(join(f.root, 'last-error.json'))).code, 'EIO')
    assert.equal(f.state().calls, 0)
    assert.match(JSON.stringify(cold(f, '503-1')), new RegExp(f.tag))
    assert.deepEqual(cold(f, '503-1'), {})
    assert.equal(f.state().calls, 1)
    assertClean(f)
  })
}

test('a late original after two completed nonces cannot consume a new generation', t => {
  const f = noticeFixture(t, 'empty')
  assert.deepEqual(cold(f, '601-1'), {})
  assert.deepEqual(cold(f, '601-2'), {})
  append(f.input, model(2))
  assert.deepEqual(handle(f.root, f.input, f.env, { warm: true, nonce: '601-1' }), {})
  assert.equal(f.state().calls, 2)
  assert.equal(f.state().modelStep, 1)
  assert.match(JSON.stringify(cold(f, '601-3')), /live_compact_notice/)
  assert.equal(f.state().calls, 3)
  assertClean(f)
})

for (const kind of ['warning', 'recovery']) {
  for (const gap of [32, 33, 40]) {
    test('delayed retry after ' + gap + ' intervening nonces preserves a new ' + kind, t => {
      const f = noticeFixture(t, 'empty')
      const id = f.input.conversationId
      const archive = join(f.dir, id + '.nonces')
      const direct = nonce => handle(f.root, f.input, { ...f.env, AGY_LIVE_COMPACT_PIPE_NONCE: nonce })
      assert.deepEqual(cold(f, '701-0'), {})
      for (let n = 1; n <= gap; n++) {
        assert.deepEqual(handle(f.root, f.input, f.env, { warm: true, nonce: '701-' + n }), {})
        if (n === 31) assert.equal(fs.existsSync(archive), false)
      }
      assert.equal(f.state().calls, gap + 1)
      assert.equal(f.state().invocationNonces.length, 32)
      assert.ok(!f.state().invocationNonces.includes('701-0'))
      if (kind === 'warning') append(f.input, model(2))
      else {
        context(f.root, id, { action: 'checkpoint', summary: 'delayed recovery' })
        append(f.input, { type: 'CHECKPOINT', step_index: 2 })
      }
      for (const retry of [() => cold(f, '701-0'), () => direct('701-0'),
        () => handle(f.root, f.input, f.env, { warm: true, nonce: '701-0' })]) {
        assert.deepEqual(retry(), {})
        assert.equal(f.state().calls, gap + 1)
        assert.equal(f.state().lastCheckpointStep, -1)
        assert.equal(f.state().modelStep, 1)
      }
      assert.deepEqual(fs.readFileSync(archive, 'utf8').trimEnd().split('\n'),
        Array.from({ length: gap - 31 }, (_, i) => '701-' + i))
      const reply = gap === 33 ? direct('701-99') : cold(f, '701-99')
      assert.match(JSON.stringify(reply), kind === 'warning' ? /live_compact_notice/ : /delayed recovery/)
      assert.deepEqual(cold(f, '701-99'), {})
      assert.equal(f.state().calls, gap + 2)
    })
  }

  test('warm ' + kind + ' lease expiry cannot rotate reads on a cold handoff', t => {
    const f = noticeFixture(t, kind)
    let now = Date.now()
    t.mock.method(Date, 'now', () => now)
    handle(f.root, f.input, f.env, { nonce: '702-1', confirmWrite: true })
    const pending = f.state().pendingDelivery
    const journal = join(f.dir, f.input.conversationId + '.reads')
    const batch = journal + '.batch'
    const row = key => JSON.stringify([key, key, [key]]) + '\n'
    fs.writeFileSync(journal, row('first'))
    recordRead(f.root, f.input.conversationId, 'buffered', ['buffered'])
    now = pending.expiresAt - 1
    const rename = fs.renameSync
    t.mock.method(fs, 'renameSync', (from, to) => {
      if (from === journal) {
        now = pending.expiresAt
        fs.appendFileSync(journal, row('racing'))
      }
      return rename(from, to)
    })
    // A request that saw a live lease finishes with that decision even if
    // the clock crosses expiry during rotation. Include the concurrent read.
    assert.deepEqual(handle(f.root, f.input, f.env, { warm: true, nonce: '702-2' }), {})
    assert.equal(now, pending.expiresAt)
    assert.deepEqual(f.state().pendingReads.map(([, read]) => [read.targets[0], read.step]),
      [['first', 1], ['buffered', 1], ['racing', 1]])
    fs.writeFileSync(journal, row('next'))
    recordRead(f.root, f.input.conversationId, 'deferred', ['deferred'])
    const before = fs.readFileSync(f.file)
    assert.equal(handle(f.root, f.input, f.env, { warm: true, nonce: '702-3' }), COLD)
    assert.equal(fs.existsSync(batch), false)
    assert.equal(fs.readFileSync(journal, 'utf8'), row('next'))
    assert.deepEqual(fs.readFileSync(f.file), before)
    assert.equal(f.state().pendingReads.at(-1)[1].targets[0], 'deferred')
    assert.deepEqual(cold(f, '702-3', preload(f, 'Date.now = () => ' + now)), pending.output)
    assertClean(f)
  })

  test('a transient ' + kind + ' marker removal failure is retried by the next writer', t => {
    const f = noticeFixture(t, kind)
    const fault = preload(f, `
      const remove = fs.rmSync
      let failed = false
      fs.rmSync = (path, ...args) => {
        if (!failed && String(path).includes('.written-')) {
          failed = true
          throw Object.assign(Error('transient removal failure'), { code: 'EIO' })
        }
        return remove(path, ...args)
      }
    `)
    const reply = cold(f, '703-1', fault)
    assert.match(JSON.stringify(reply), new RegExp(f.tag))
    const markers = () => fs.readdirSync(f.dir).filter(name => name.startsWith('.written-'))
    assert.equal(markers().length, 1)
    const saved = JSON.parse(fs.readFileSync(f.file))
    assert.equal(saved.pendingDelivery, undefined)
    assert.equal(saved.staleWrittenMarkers[0], markers()[0].slice('.written-'.length))
    update(f.root, 'other', () => {})
    assert.equal(markers().length, 1, 'another session must leave the marker alone')
    if (kind === 'warning') assert.deepEqual(f.hook('Stop'), {})
    else assert.deepEqual(cold(f, '703-1'), {})
    assert.deepEqual(markers(), [])
    assert.equal(JSON.parse(fs.readFileSync(f.file)).staleWrittenMarkers, undefined)
    assert.deepEqual(cold(f, '703-1'), {})
    assert.equal(f.state().calls, 1)
    assert.deepEqual(f.hook('PreInvocation', invoke), {})
    assert.equal(f.state().calls, 2)
  })
}

// Each identity occupies 16 bytes including its newline. The shorter archive
// has only 15 bytes free, so even its first eviction would lose an identity.
const cap = 1024 ** 2
const identity = n => '80000-' + (100000000 + n)
const history = Array.from({ length: cap / 16 }, (_, i) => identity(i) + '\n').join('')
function seedArchive(f, bytes, calls, flagged = false) {
  const id = f.input.conversationId
  const archive = join(f.dir, id + '.nonces')
  update(f.root, id, s => {
    s.calls = calls
    s.invocationNonces = Array.from({ length: 32 }, (_, i) => identity(70000 + i))
    s.nonceArchiveBytes = bytes
    if (flagged) s.nonceOverflow = true
  })
  fs.writeFileSync(archive, '1'.repeat(bytes % 16) + history.slice(0, bytes - bytes % 16))
  assert.equal(fs.statSync(archive).size, bytes)
  return archive
}

for (const bytes of [cap, cap - 15]) {
  for (const gap of [32, 33, 40]) {
    test(`delayed warm frame after ${gap} calls at ${bytes} bytes`, darwin, async t => {
      const f = noticeFixture(t, 'empty')
      const archive = seedArchive(f, bytes - 32 * 16, 65600 - gap - 1)
      const nonce = identity(80000)
      assert.deepEqual(cold(f, nonce), {})
      for (let i = 1; i <= gap; i++) {
        const result = handle(f.root, f.input, f.env, { warm: true, nonce: identity(80000 + i) })
        if (i === 31) assert.equal(JSON.parse(fs.readFileSync(f.file)).nonceOverflow, true)
        if (i < 32) assert.deepEqual(result, {})
        else {
          assert.equal(result, COLD)
          assert.deepEqual(handle(f.root, f.input, f.env), {})
        }
      }
      assert.equal(f.state().calls, 65600)
      assert.equal(f.state().invocationNonces[0], nonce)
      assert.equal(fs.statSync(archive).size, bytes)
      const before = fs.readFileSync(f.file)
      const saved = fs.readFileSync(archive)
      t.after(openLane(f.root))
      const lane = join(f.root, '.hook-v5-' + process.pid)
      const lock = join(lane, 'busy')
      const fd = fs.openSync(join(lane, 'out'), fs.constants.O_RDONLY | fs.constants.O_NONBLOCK)
      try {
        fs.writeFileSync(lock, '', { flag: 'wx' })
        fs.writeFileSync(join(lane, 'in'), frame(nonce, JSON.stringify(f.input)) + 'done ' + nonce + '\n')
        await waitForRelease(lock)
        const buf = Buffer.alloc(128)
        assert.equal(buf.toString('utf8', 0, fs.readSync(fd, buf)), nonce + ' cold\n')
      } finally { fs.closeSync(fd) }
      assert.equal(f.state().calls, 65600)
      assert.deepEqual(fs.readFileSync(f.file), before)
      assert.deepEqual(fs.readFileSync(archive), saved)
    })
  }

  for (const kind of ['empty', 'warning', 'recovery']) {
    for (const mode of ['flagged', 'preflight', 'timeout']) {
      test(`saturated FIFO ${bytes} bytes: ${mode} ${kind}`, darwin, async t => {
        const f = noticeFixture(t, kind)
        const archive = seedArchive(f, bytes, 65600, mode === 'flagged')
        const before = fs.readFileSync(archive)
        const tail = f.state().invocationNonces
        const timeout = mode === 'timeout'
        const { body, out, nonce } = await throughLane(t, f, timeout)
        assert.equal(body, 'cold\n')
        if (timeout || kind === 'empty') assert.deepEqual(JSON.parse(out), {})
        else assert.match(JSON.parse(out).injectSteps[0].systemMessage.systemMessage, new RegExp(f.tag))
        if (timeout) {
          assert.equal(f.state().calls, 65600)
          assert.equal(f.state().compactions, 0)
          assert.equal(f.state().warnedAt, undefined)
          const fresh = f.hook('PreInvocation', invoke)
          if (kind === 'empty') assert.deepEqual(fresh, {})
          else assert.match(JSON.stringify(fresh), new RegExp(f.tag))
        }
        assert.deepEqual(cold(f, nonce), {})
        assert.equal(f.state().calls, 65601)
        assert.equal(f.state().compactions, kind === 'recovery' ? 1 : 0)
        assert.equal(f.state().warnedAt, kind === 'warning' ? -1 : undefined)
        assert.deepEqual(f.state().invocationNonces, tail)
        assert.deepEqual(fs.readFileSync(archive), before)
      })
    }
  }
}

test('a full nonce archive fails closed for unknown cold retries but leaves notices available', t => {
  const f = noticeFixture(t, 'empty')
  const id = f.input.conversationId
  const archive = join(f.dir, id + '.nonces')
  const tail = Array.from({ length: 32 }, (_, i) => '704-' + i)
  const bytes = cap - (tail[0].length + 1)
  update(f.root, id, s => {
    s.invocationNonces = tail
    s.nonceArchiveBytes = bytes
  })
  fs.writeFileSync(archive, '1-2\n'.repeat(Math.floor(bytes / 4) - 1) + '700-0\n')
  assert.equal(fs.statSync(archive).size, bytes)
  assert.deepEqual(handle(f.root, f.input, f.env, { warm: true, nonce: '704-32' }), {})
  assert.equal(f.state().nonceOverflow, true)
  assert.equal(fs.statSync(archive).size, cap)
  append(f.input, model(2))
  assert.deepEqual(cold(f, '704-unknown'), {})
  assert.equal(f.state().calls, 1)
  assert.match(JSON.stringify(f.hook('PreInvocation', invoke)), /live_compact_notice/)
  assert.equal(f.state().calls, 2)
})

test('a failed session rename after a spill preserves both nonce history and a retryable request', t => {
  const f = noticeFixture(t, 'empty')
  const archive = join(f.dir, f.input.conversationId + '.nonces')
  for (let i = 0; i < 32; i++) {
    handle(f.root, f.input, { ...f.env, AGY_LIVE_COMPACT_PIPE_NONCE: '705-' + i })
  }
  const fault = preload(f, `
    const rename = fs.renameSync
    fs.renameSync = (from, to) => {
      if (to === ${JSON.stringify(f.file)}) throw Object.assign(Error('rename'), { code: 'EIO' })
      return rename(from, to)
    }
  `)
  append(f.input, model(2))
  assert.deepEqual(cold(f, '705-32', fault), {})
  assert.equal(f.state().calls, 32)
  assert.equal(fs.readFileSync(archive, 'utf8'), '705-0\n')
  assert.deepEqual(cold(f, '705-0'), {})
  assert.match(JSON.stringify(cold(f, '705-32')), /live_compact_notice/)
  assert.equal(fs.readFileSync(archive, 'utf8'), '705-0\n')
  assert.deepEqual(cold(f, '705-0'), {})
  assert.equal(f.state().calls, 33)
})

test('a missing or symlinked nonce archive cannot authorize a replay', { skip: process.platform === 'win32' }, t => {
  const f = noticeFixture(t, 'empty')
  const id = f.input.conversationId
  const archive = join(f.dir, id + '.nonces')
  const target = join(f.base, 'unrelated')
  update(f.root, id, s => {
    s.invocationNonces = Array.from({ length: 32 }, (_, i) => '706-' + i)
    s.nonceArchiveBytes = 6
  })
  fs.writeFileSync(target, 'other\n')
  append(f.input, model(2))
  assert.deepEqual(cold(f, '706-99'), {})
  fs.symlinkSync(target, archive)
  assert.deepEqual(cold(f, '706-99'), {})
  assert.equal(f.state().calls, 0)
  assert.equal(fs.readFileSync(target, 'utf8'), 'other\n')
  assert.match(JSON.stringify(f.hook('PreInvocation', invoke)), /live_compact_notice/)
})
