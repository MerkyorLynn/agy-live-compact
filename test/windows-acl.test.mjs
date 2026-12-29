import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { resetPolicyEnv } from './support.mjs'

test.beforeEach(resetPolicyEnv)

// Exercise the real storage and stats code with only Windows process calls
// substituted. This test file runs in its own node:test process.
const require = createRequire(import.meta.url)
const childProcess = require('node:child_process')
const user = 'S-1-5-21-101-202-303-1001'
const administrators = 'S-1-5-32-544'
const users = 'S-1-5-32-545'
const grant = { sid: user, flags: 3, type: 0, mask: 0x12019f } // no WRITE_DAC
const good = { user, admin: false, owner: user, protected: true, rules: [grant, { ...grant, sid: 'S-1-5-18' }] }

function windows(t, inspect, mutate) {
  const root = fs.mkdtempSync(join(tmpdir(), "private ' [directory]-"))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const calls = []
  const denied = () => { throw Error('ERROR_ACCESS_DENIED ' + root + ' ' + user) }
  t.mock.method(childProcess, 'execFileSync', (exe, args, options) => {
    const command = basename(exe)
    calls.push(command)
    assert.equal(options.timeout, 15000)
    if (command === 'whoami.exe') return '"user","' + user + '"'
    if (command === 'powershell.exe') {
      assert.deepEqual(args.slice(0, -1), ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand'])
      const script = Buffer.from(args.at(-1), 'base64').toString('utf16le')
      assert.ok(script.includes('GetAccessControl($env:AGY_ACL_PATH'))
      assert.match(script, /admin = .*\.IsInRole\(.*::Administrator\)/)
      assert.ok(!script.includes(root))
      return JSON.stringify(inspect(options.env.AGY_ACL_PATH))
    }
    assert.equal(command, 'icacls.exe')
    assert.deepEqual(args.slice(1), ['/inheritance:r', '/grant:r', '*' + user + ':(OI)(CI)F'])
    return (mutate ?? denied)(args[0])
  })
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')
  try {
    Object.defineProperty(process, 'platform', { value: 'win32' })
    for (const mod of ['manager', 'storage', 'context', 'shadow', 'mcp-server']) {
      delete require.cache[require.resolve('../src/' + mod)]
    }
    const storage = require('../src/storage')
    const { report } = require('../src/manager')
    const { reply } = require('../src/mcp-server')
    const request = (action = 'overview') => reply(root, JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: action === 'overview' ? 'live_compact_app_inspect' : 'live_compact_context',
        arguments: { action, conversationId: 'one' } } })).result
    return { root, calls, storage, request, stats: () => report(root, root) }
  } finally { Object.defineProperty(process, 'platform', platform) }
}

const sanitized = error => error.message === 'Cannot verify private Windows permissions' &&
  !error.stack.includes(user) && !error.stack.includes('private \' [directory]')

test('cold stats reads protected Windows data without WRITE_DAC and revalidates later accesses', t => {
  const { root, calls, storage, stats } = windows(t, () => good)
  assert.deepEqual(stats().recentSessions, [])
  assert.deepEqual(fs.readdirSync(root), [])
  const dir = join(root, 'sessions')
  fs.mkdirSync(dir)
  fs.writeFileSync(join(dir, 'one.json'), JSON.stringify({ conversationId: 'one', calls: 42 }))
  assert.equal(stats().activeSession.calls, 42)
  assert.equal(storage.directory(root, true), root)
  assert.equal(storage.directory(dir), dir)
  storage.atomic(join(dir, 'inherited'), 'ok')
  assert.deepEqual(calls, Array(6).fill('powershell.exe'))
  calls.length = 0
  fs.renameSync(dir, dir + '-retired')
  fs.mkdirSync(dir)
  storage.directory(dir)
  assert.deepEqual(calls, ['powershell.exe'])
})

test('Windows checks changed ACLs on the same directory on the very next MCP request', t => {
  let changedPath, changedAcl
  const { root, storage, request, calls } = windows(t, path => path === changedPath ? changedAcl : good)
  const dir = join(root, 'sessions')
  fs.mkdirSync(dir)
  fs.writeFileSync(join(dir, 'one.json'), '{"conversationId":"one","calls":42}')
  for (const path of [root, dir]) {
    for (const change of [{ owner: 'S-1-5-21-1-2-3-4' }, { rules: [...good.rules, { ...grant, sid: 'S-1-1-0' }] }]) {
      changedPath = undefined
      assert.equal(request().structuredContent.activeSession.calls, 42)
      storage.directory(path)
      changedPath = path
      changedAcl = { ...good, ...change }
      const denied = request()
      assert.equal(denied.isError, true)
      assert.equal(denied.content[0].text, 'Cannot verify private Windows permissions')
      assert.ok(calls.splice(0).every(c => c === 'powershell.exe'))
      assert.throws(() => storage.directory(path), sanitized)
      assert.deepEqual(calls.splice(0), change.owner ? ['powershell.exe'] : ['powershell.exe', 'icacls.exe'])
    }
  }
})

test('an elevated admin can tighten an existing Administrators-owned Windows temp directory', t => {
  let acl = { ...good, admin: true, owner: administrators, protected: false,
    rules: [{ ...grant, sid: users, flags: 19 }] }
  const { root, calls, storage } = windows(t, () => acl, path => {
    assert.equal(path, root)
    acl = { ...acl, protected: true, rules: [{ ...grant, mask: 0x1f01ff }] }
  })
  assert.throws(() => storage.dataRoot(root, { readOnly: true }), sanitized)
  assert.deepEqual(calls.splice(0), ['powershell.exe'])
  assert.equal(storage.dataRoot(root), root)
  assert.deepEqual(calls, ['powershell.exe', 'icacls.exe', 'powershell.exe'])
})

test('Windows rejects untrusted owners without attempting to change their permissions', t => {
  let acl
  const { root, calls, storage } = windows(t, () => acl)
  for (const change of [{ owner: administrators, admin: false }, { owner: administrators, admin: 'true' },
    { owner: users, admin: true }, { owner: 'S-1-5-21-1-2-3-4', admin: true }]) {
    acl = { ...good, ...change }
    assert.throws(() => storage.directory(root), sanitized)
    assert.deepEqual(calls.splice(0), ['powershell.exe'])
  }
})

test('Windows rejects explicit group grants on read and when they survive a repair', t => {
  let acl
  const { root, calls, storage } = windows(t, () => acl, () => {})
  for (const sid of [users, administrators]) {
    acl = { ...good, admin: true, rules: [...good.rules, { ...grant, sid }] }
    assert.throws(() => storage.directory(root, false, { readOnly: true }), sanitized)
    assert.deepEqual(calls.splice(0), ['powershell.exe'])
    assert.throws(() => storage.directory(root), sanitized)
    assert.deepEqual(calls.splice(0), ['powershell.exe', 'icacls.exe', 'powershell.exe'])
  }
})

test('read-only Windows grants suffice for stats and dashboard inspection but not writes', t => {
  const readOnly = { ...good, rules: [{ ...grant, type: 1, mask: 0x40002 }, { ...grant, mask: 0x120089 }] }
  const { root, storage, stats, request, calls } = windows(t, () => readOnly)
  const dir = join(root, 'sessions')
  fs.mkdirSync(dir)
  const file = join(dir, 'one.json')
  const original = '{"conversationId":"one","calls":42}'
  fs.writeFileSync(file, original)
  assert.equal(stats().activeSession.calls, 42)
  assert.equal(request().structuredContent.activeSession.calls, 42)
  assert.equal(request('stats').structuredContent.calls, 42)
  assert.deepEqual(calls, Array(6).fill('powershell.exe'))
  assert.equal(request('disable').isError, true)
  assert.throws(() => storage.update(root, 'one', s => { s.calls++ }), sanitized)
  assert.equal(fs.readFileSync(file, 'utf8'), original)
})

test('Windows rejects an insecure directory when WRITE_DAC is denied and never caches that result', t => {
  let acl
  const { root, calls, stats } = windows(t, () => acl)
  for (const change of [{ protected: false }, { owner: 'S-1-5-21-1-2-3-4' }, { rules: [] },
    { rules: [grant, { ...grant, sid: 'S-1-1-0' }] }, { rules: [{ ...grant, flags: 0 }] },
    { rules: [{ ...grant, flags: 19 }] }, { rules: [{ ...grant, type: 1 }] }]) {
    acl = { ...good, ...change }
    assert.throws(stats, sanitized)
    assert.deepEqual(calls.splice(0), ['powershell.exe'])
  }
  acl = good
  assert.deepEqual(stats().recentSessions, [])
  assert.deepEqual(calls, ['powershell.exe'])
})

test('Windows creates and rechecks new directories, including after a failed repair', t => {
  let secure = false
  const { root, calls, storage } = windows(t, () => ({ ...good, protected: secure }), () => {})
  assert.throws(() => storage.dataRoot(root), sanitized)
  assert.deepEqual(calls.splice(0), ['powershell.exe', 'icacls.exe', 'powershell.exe'])
  secure = true
  const child = join(root, 'custom')
  assert.equal(storage.dataRoot(child), child)
  assert.deepEqual(calls.splice(0), ['icacls.exe', 'powershell.exe'])
  storage.dataRoot(child)
  assert.deepEqual(calls, ['powershell.exe'])
})

test('Windows does not trust an unreadable DACL or a failed post-write readback', t => {
  let readable = false
  const { root, calls, storage } = windows(t, path => {
    if (!readable) throw Error('read failure ' + path + user)
    return { ...good, protected: false }
  }, () => { readable = false })
  assert.throws(() => storage.dataRoot(root), sanitized)
  assert.deepEqual(calls.splice(0), ['powershell.exe'])
  readable = true
  assert.throws(() => storage.dataRoot(root), sanitized)
  assert.deepEqual(calls, ['powershell.exe', 'icacls.exe', 'powershell.exe'])
})

test('Windows re-reads the DACL after a successful change and on the next access', t => {
  let acl = { ...good, protected: false }
  const { root, calls, storage } = windows(t, () => acl, () => { acl = good })
  storage.directory(root)
  storage.directory(root)
  assert.deepEqual(calls, ['powershell.exe', 'icacls.exe', 'powershell.exe', 'powershell.exe'])
})

test('a newly created Windows data root must be tightened and verified even on a cold start', t => {
  const { root, storage, calls } = windows(t, () => good, () => {})
  const child = join(root, 'first use')
  storage.dataRoot(child)
  assert.deepEqual(calls, ['whoami.exe', 'icacls.exe', 'powershell.exe'])
})

test('split Windows grants and a WRITE_DAC denial still allow read-only reuse', t => {
  const { root, calls, storage } = windows(t, () => ({ ...good, rules: [
    { ...grant, flags: 0, type: 1, mask: 0x40000 },
    { ...grant, flags: 0 }, { ...grant, flags: 11 }
  ] }))
  assert.equal(storage.dataRoot(root), root)
  assert.deepEqual(calls, ['powershell.exe'])
})

test('Windows metadata access denial does not reveal the directory in stats errors', t => {
  const { root, calls, stats } = windows(t, () => good)
  const original = fs.lstatSync
  t.mock.method(fs, 'lstatSync', (path, opts) => {
    if (path === root) throw Error('Access denied to ' + path + ' for ' + user)
    return original(path, opts)
  })
  assert.throws(stats, sanitized)
  assert.deepEqual(calls, [])
})
