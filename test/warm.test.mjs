import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { join } from 'node:path'
import { once } from 'node:events'
import { spawn } from 'node:child_process'
import { setTimeout as delay } from 'node:timers/promises'
import { fixture, node, model, append, tool } from './support.mjs'
import { handle } from '../src/hook-cli.js'
import { openLane } from '../src/hook-pipe.js'

test('an abandoned warm reply expires and a late done cannot release the next owner',
  { skip: process.platform !== 'darwin', timeout: 10000 }, async t => {
    const f = fixture(t)
    const close = openLane(f.root)
    t.after(close)
    const lane = join(f.root, '.hook-v2-' + process.pid)
    const lock = join(lane, 'busy')
    const input = join(lane, 'in')
    const launcher = join(process.cwd(), 'bin/run-node.sh')
    // No hook-cli.js in this cwd, so cold fallback cannot mask a wedged FIFO.
    const options = { cwd: f.base, env: f.env, timeout: 3500 }
    const request = JSON.stringify({ ...f.input, hookEventName: 'PreToolUse', toolCall: tool('echo recovered') })
    // Simulate a client timing out after sending the request, before reading
    // the response or writing "done". Leave the stale reply in the FIFO.
    fs.writeFileSync(lock, '', { flag: 'wx' })
    fs.writeFileSync(input, '1-1  ' + request + '\n')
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
    fs.writeFileSync(input, '1-2  ' + request + '\ndone 1-1\n')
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
    const server = spawn(node, ['src/mcp-server.js', '--data-dir', f.root], { env: f.env })
    t.after(() => { if (server.exitCode === null) server.kill() })
    server.stdin.write('{"jsonrpc":"2.0","id":1,"method":"ping"}\n')
    await once(server.stdout, 'data')
    const dir = join(f.root, '.hook-v2-' + server.pid)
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
