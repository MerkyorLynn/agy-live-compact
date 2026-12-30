import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { resetPolicyEnv, win } from './support.mjs'

test.beforeEach(resetPolicyEnv)

// Exercise the real storage and stats code with only Windows process calls
// substituted. This test file runs in its own node:test process.
const require = createRequire(import.meta.url)
const childProcess = require('node:child_process')
const user = 'S-1-5-21-101-202-303-1001'
const grant = (rights = 'FA', flags = 'OICI', trustee = user) => `(A;${flags};${rights};;;${trustee})`
const good = 'D:P' + grant()
const readOnly = { readOnly: true }
const attempts = (...actions) => Array(6).fill(actions).flat()

function windows(t, inspect, mutate, { sid = user, whoami, find } = {}) {
  const root = fs.mkdtempSync(join(tmpdir(), "private ' [directory]-"))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const calls = []
  const wait = t.mock.method(Atomics, 'wait', () => {})
  const restores = new Map()
  const denied = () => { throw Error('ERROR_ACCESS_DENIED ' + root + ' ' + user) }
  const exec = t.mock.method(childProcess, 'execFileSync', (exe, args) => {
    const [path, action, file] = args
    if (basename(exe) === 'whoami.exe') {
      calls.push('whoami')
      return whoami ? whoami() : `"host\\user","${sid}"\r\n`
    }
    calls.push(action)
    if (action === '/save') {
      const acl = inspect(path, file)
      if (acl !== undefined) fs.writeFileSync(file, Buffer.isBuffer(acl) ? acl :
        Buffer.from(`\uFEFF${basename(path)}\r\n${acl}\r\n`, 'utf16le'))
      return ''
    }
    if (action === '/findsid') return find(file)
    if (action === '/restore') restores.set(file, fs.readFileSync(file))
    return (mutate ?? denied)(path, action)
  })
  // Check outside the mock so storage's error sanitization can't swallow
  // assertion failures on negative paths.
  t.after(() => {
    const files = new Set()
    let granted
    for (const { arguments: [exe, args, options] } of exec.mock.calls) {
      assert.equal(options.timeout, 15000)
      assert.equal(options.windowsHide, true)
      if (basename(exe) === 'whoami.exe') {
        assert.deepEqual(args, ['/user', '/fo', 'csv', '/nh'])
        continue
      }
      assert.equal(basename(exe), 'icacls.exe')
      const [path, action, file] = args
      if (action === '/restore') {
        assert.equal(path, dirname(granted))
        const sddl = 'D:P' + grant('FA', 'OICI', sid)
        assert.deepEqual(restores.get(file), Buffer.from(`\uFEFF${basename(granted)}\r\n${sddl}\r\n`, 'utf16le'))
      } else assert.ok(path === root || dirname(path) === root)
      if (action === '/save' || action === '/restore') {
        assert.equal(args.length, 3)
        assert.equal(dirname(file), tmpdir())
        assert.match(basename(file), action === '/restore'
          ? /^agy-acl-restore-[\da-f-]{36}\.sddl$/ : /^agy-acl-[\da-f-]{36}\.sddl$/)
        assert.ok(!files.has(file))
        files.add(file)
        assert.ok(!fs.existsSync(file))
      } else if (action === '/findsid') {
        assert.equal(args.length, 3)
        assert.ok(find)
      } else {
        granted = path
        assert.deepEqual(args.slice(1), ['/inheritance:r', '/grant:r', '*' + sid + ':(OI)(CI)F'])
      }
    }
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
    return { root, calls, wait, storage, request, stats: () => report(root, root) }
  } finally { Object.defineProperty(process, 'platform', platform) }
}

const sanitized = error => error.message === 'Cannot verify private Windows permissions' &&
  !/S-1-\d+-|private ' \[directory\]|agy-acl-/.test(error.stack) &&
  !error.path && !error.cause && !error.stdout && !error.stderr

if (win) test('native Windows verifies an icacls grant on creation and on read-only reuse', t => {
  const storage = require('../src/storage')
  const base = fs.mkdtempSync(join(tmpdir(), 'agy native acl-'))
  t.after(() => fs.rmSync(base, { recursive: true, force: true }))
  const root = join(base, "private ' [directory]")
  try {
    assert.equal(storage.dataRoot(root), root)
    assert.equal(storage.privateDirectory(root), true)
    assert.equal(storage.dataRoot(root, readOnly), root)
    assert.deepEqual(fs.readdirSync(root), [])
  } catch (error) {
    const system32 = join(process.env.SystemRoot || 'C:\\Windows', 'System32')
    const file = join(base, 'diagnostic.sddl')
    const diagnose = (label, read) => {
      let detail
      try { detail = read() } catch (e) { detail = e.message }
      t.diagnostic(label + '\n' + detail.replace(/S-1-5-21-\d+-\d+-\d+-/g, 'S-1-5-21-…-'))
    }
    const run = (exe, ...args) => childProcess.execFileSync(join(system32, exe), args,
      { encoding: 'utf8', stdio: 'pipe', windowsHide: true, timeout: 15000 })
    diagnose('whoami /user', () => run('whoami.exe', '/user', '/fo', 'csv', '/nh'))
    diagnose('icacls <root>', () => run('icacls.exe', root))
    diagnose('icacls <root> /save', () => run('icacls.exe', root, '/save', file))
    diagnose('Saved SDDL', () => {
      const data = fs.readFileSync(file)
      return JSON.stringify(data.toString(data.includes(0) ? 'utf16le' : 'utf8'))
    })
    throw error
  }
})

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
  assert.deepEqual(calls, ['whoami', ...Array(6).fill('/save')])
  calls.length = 0
  fs.renameSync(dir, dir + '-retired')
  fs.mkdirSync(dir)
  storage.directory(dir)
  assert.deepEqual(calls, ['/save'])
})

test('Windows checks for new foreign grants on the very next MCP request', t => {
  let changedPath
  const { root, request, calls } = windows(t, path => path === changedPath ? good + grant('FR', '', 'WD') : good)
  const dir = join(root, 'sessions')
  fs.mkdirSync(dir)
  fs.writeFileSync(join(dir, 'one.json'), '{"conversationId":"one","calls":42}')
  for (const path of [root, dir]) {
    changedPath = undefined
    assert.equal(request().structuredContent.activeSession.calls, 42)
    assert.deepEqual(calls.splice(0), path === root ? ['whoami', '/save', '/save'] : ['/save', '/save'])
    changedPath = path
    const denied = request()
    assert.equal(denied.isError, true)
    assert.equal(denied.content[0].text, 'Cannot verify private Windows permissions')
    assert.deepEqual(calls.splice(0), path === root ? ['/save'] : ['/save', '/save'])
  }
})

test('Windows only tightens unsafe ACLs on write and verifies each repair', t => {
  let acl = good
  const { root, calls, storage } = windows(t, () => acl, () => { acl = good })
  assert.equal(storage.dataRoot(root), root)
  assert.deepEqual(calls.splice(0), ['whoami', '/save'])
  for (const unsafe of ['D:' + grant(), 'D:P' + grant('FA', 'OICIID'), good + grant('FR', '', 'BU')]) {
    acl = unsafe
    assert.equal(storage.privateDirectory(root), false)
    assert.throws(() => storage.dataRoot(root, readOnly), sanitized)
    assert.deepEqual(calls.splice(0), ['/save', '/save'])
    assert.equal(storage.dataRoot(root), root)
    assert.deepEqual(calls.splice(0), ['/save', '/inheritance:r', '/save'])
    assert.equal(storage.dataRoot(root), root)
    assert.deepEqual(calls.splice(0), ['/save'])
  }
})

test('Windows replaces surviving explicit ACEs and verifies the restored directory before reuse', t => {
  let acl = good + grant('FA', 'OICI', 'BA') + grant('FA', 'OICIIO', 'CO')
  const { root, calls, storage } = windows(t, () => acl, (path, action) => {
    if (action === '/restore') acl = good
  })
  const child = join(root, "目录 ' [first use]")
  assert.equal(storage.dataRoot(child), child)
  assert.deepEqual(calls.splice(0), ['whoami', '/inheritance:r', '/save', '/restore', '/save'])
  assert.equal(storage.dataRoot(child, readOnly), child)
  assert.deepEqual(calls, ['/save'])
})

test('Windows sanitizes a failed restore and removes its temporary file', t => {
  const { root, calls, storage } = windows(t, () => good + grant('FR', '', 'BU'), (path, action) => {
    if (action === '/restore') throw Error('restore failed ' + path + ' ' + user)
  })
  assert.throws(() => storage.dataRoot(root), sanitized)
  assert.deepEqual(calls, ['whoami', ...attempts('/save', '/inheritance:r', '/save', '/restore')])
})

test('Windows rejects foreign trustees even when they survive a successful grant', t => {
  let acl = good
  const { root, calls, storage } = windows(t, () => acl, () => {})
  assert.equal(storage.dataRoot(root), root)
  assert.deepEqual(calls.splice(0), ['whoami', '/save'])
  for (const trustee of ['BU', 'BA', 'WD', 'S-1-5-32-544', 'S-1-5-32-545', 'S-1-1-0', 'S-1-5-21-1-2-3-4', 'LA']) {
    acl = good + grant('FR', 'OICIIO', trustee)
    assert.throws(() => storage.dataRoot(root, readOnly), sanitized)
    assert.deepEqual(calls.splice(0), ['/save'])
    assert.throws(() => storage.dataRoot(root), sanitized)
    assert.deepEqual(calls.splice(0), attempts('/save', '/inheritance:r', '/save', '/restore', '/save'))
  }
})

test('read-only Windows grants suffice for stats and dashboard inspection but not writes', t => {
  const acl = `D:P(D;;WD;;;${user})` + grant('FR', '') + grant('FR', 'OICIIO')
  const { root, storage, stats, request, calls } = windows(t, () => acl)
  const dir = join(root, 'sessions')
  fs.mkdirSync(dir)
  const file = join(dir, 'one.json')
  const original = '{"conversationId":"one","calls":42}'
  fs.writeFileSync(file, original)
  assert.equal(stats().activeSession.calls, 42)
  assert.equal(request().structuredContent.activeSession.calls, 42)
  assert.equal(request('stats').structuredContent.calls, 42)
  assert.deepEqual(calls, ['whoami', ...Array(6).fill('/save')])
  assert.equal(request('disable').isError, true)
  assert.throws(() => storage.update(root, 'one', s => { s.calls++ }), sanitized)
  assert.equal(fs.readFileSync(file, 'utf8'), original)
})

test('Windows secures a new data root before its first readback and checks it on reuse', t => {
  const { root, storage, calls } = windows(t, () => good, () => {})
  const child = join(root, 'first use')
  storage.dataRoot(child, readOnly)
  assert.ok(!fs.existsSync(child))
  assert.deepEqual(calls, [])
  assert.equal(storage.dataRoot(child), child)
  assert.deepEqual(calls.splice(0), ['whoami', '/inheritance:r', '/save'])
  assert.equal(storage.dataRoot(child), child)
  assert.deepEqual(calls, ['/save'])
})

test('Windows retries a contended first readback without repeating the grant', t => {
  let busy = true
  const { root, storage, calls, wait } = windows(t, () => {
    if (busy) { busy = false; throw Error('sharing violation') }
    return good
  }, () => {})
  const dir = join(root, 'sessions')
  assert.equal(storage.directory(dir), dir)
  assert.deepEqual(calls, ['whoami', '/inheritance:r', '/save', '/save'])
  assert.deepEqual(wait.mock.calls.map(c => c.arguments[3]), [15 + (process.pid % 11)])
})

test('Windows rejects a directory swap during a failed grant without retrying', t => {
  const { root, storage, calls, wait } = windows(t, () => good, path => {
    fs.renameSync(path, path + '-old')
    fs.mkdirSync(path)
    throw Error('sharing violation')
  })
  assert.throws(() => storage.dataRoot(join(root, 'data')), sanitized)
  assert.deepEqual(calls, ['whoami', '/inheritance:r'])
  assert.equal(wait.mock.callCount(), 0)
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

test('Windows decodes UTF-16LE with or without BOM and UTF-8, isolating the protected DACL', t => {
  let data
  const { root, storage, calls } = windows(t, () => data)
  const text = 'D:\\目录\\test\r\nO:SYG:SYD:PAI' + grant('0x1f01ff', 'CIOI') +
    grant('FA', 'OICI', 'SY') + 'S:(AU;SAFA;WDWOSD;;;WD)\r\n'
  for (const encoding of ['utf16le', 'utf8']) {
    for (const bom of ['', '\uFEFF']) {
      data = Buffer.from(bom + text, encoding)
      assert.equal(storage.dataRoot(root), root)
    }
  }
  assert.deepEqual(calls, ['whoami', '/save', '/save', '/save', '/save'])
})

test('Windows combines symbolic and numeric file rights across all three scopes', t => {
  let acl
  const { root, storage } = windows(t, () => acl)
  for (const rights of ['FA', 'GA', '0x001F01FF', 'FRFWFX', 'GRGWGX', 'RCCCDC', '0x20003']) {
    acl = 'D:P' + grant(rights)
    assert.equal(storage.privateDirectory(root), true, rights)
  }
  acl = 'D:P' + grant('RC') + grant('CCDC', '') + grant('0x3', 'OIIO') + grant('CCDC', 'CIIO')
  assert.equal(storage.privateDirectory(root), true)
  for (const rights of ['FR', 'GR', '0x1200a9', 'RCCC']) {
    acl = 'D:P' + grant(rights)
    assert.equal(storage.privateDirectory(root, readOnly), true, rights)
    assert.equal(storage.privateDirectory(root), false, rights)
  }
  for (const entry of [grant('FA', ''), grant('FA', 'OI'), grant('FA', 'CI'), grant('FA', 'OICIIO'),
    grant('FA', 'OICI', 'SY'), grant('FA', 'OICI', 'S-1-5-18'), grant('CCDC'), grant('GW'), grant('FX')]) {
    acl = 'D:P' + entry
    assert.equal(storage.privateDirectory(root, readOnly), false, entry)
  }
})

test('Windows denies required bits even alongside full grants and ignores only unrelated denials', t => {
  let acl
  const { root, storage, calls } = windows(t, () => acl)
  const deny = (rights, trustee = user) => `D:P(D;;${rights};;;${trustee})` + grant()
  for (const rights of ['WD', '0x40000', 'WDWOSDLCSWRPWPDTLOCR']) {
    acl = deny(rights)
    assert.equal(storage.dataRoot(root), root)
  }
  acl = deny('0x40002')
  assert.equal(storage.dataRoot(root, readOnly), root)
  assert.equal(storage.privateDirectory(root), false)
  for (const entry of [deny('RC'), deny('CC'), deny('0x20001'), deny('FR', 'SY'), deny('WD', 'WD')]) {
    acl = entry
    assert.throws(() => storage.dataRoot(root, readOnly), sanitized)
  }
  assert.ok(!calls.includes('/inheritance:r'))
})

test('Windows parses every ACE strictly, including entries following a complete grant', t => {
  let acl
  const { root, storage, calls } = windows(t, () => acl)
  for (const invalid of [
    'trailing', '(', ')', '()', '((A;;FR;;;SY))', '(A;;FR;;SY)', '(A;;FR;;;SY;)', '(A;;FA;;;)',
    '(A;;FR;guid;;SY)', '(A;;FR;;guid;SY)', '(OA;;FR;;;SY)', '(X;;FA;;;SY)', '(XA;;FR;;;SY;(x))',
    ...['OICIID', 'NP', 'SA', 'O', 'OIOI', 'OIXX'].map(flags => grant('FA', flags)),
    ...['', 'KA', 'KR', 'KW', 'KX', 'FAKA', 'FAZ', 'ZZ', '0x', '0x1f01ffz', '0x100000003'].map(mask => grant(mask))
  ]) {
    acl = good + invalid
    assert.equal(storage.privateDirectory(root), false, invalid)
    assert.throws(() => storage.dataRoot(root, readOnly), sanitized, invalid)
  }
  assert.ok(!calls.includes('/inheritance:r'))
})

test('Windows verifies LA by numeric SID on this target, even with a matching administrator RID', t => {
  const sid = 'S-1-5-21-101-202-303-500'
  const local = 'D:P' + grant('FA', 'OICI', 'LA')
  const system = grant('FA', 'OICI', 'SY')
  const found = '已找到\r\n', absent = '未找到\r\n'
  const probes = []
  let acl = local + system, result = found, systemResult = found
  const { root, storage, calls } = windows(t, () => acl, undefined, { sid, find(target) {
    probes.push(target)
    if (target === '*S-1-5-18') return systemResult
    if (target === '*S-1-1-0') return absent
    return result
  } })
  assert.equal(storage.dataRoot(root, readOnly), root)
  assert.deepEqual(probes.splice(0), ['*S-1-5-18', '*S-1-1-0', '*' + sid])
  for (result of [absent, '', 'inconclusive']) {
    assert.throws(() => storage.dataRoot(root, readOnly), sanitized)
  }
  result = found
  systemResult = absent
  assert.throws(() => storage.dataRoot(root, readOnly), sanitized)
  acl = local
  assert.equal(storage.dataRoot(root, readOnly), root)
  result = absent
  assert.throws(() => storage.dataRoot(root, readOnly), sanitized)
  acl = local + grant('FA', 'OICI', sid)
  result = found
  assert.throws(() => storage.dataRoot(root, readOnly), sanitized)
  assert.ok(!calls.includes('/inheritance:r'))
})

test('Windows never uses or caches partial, malformed or missing whoami results', t => {
  let csv
  const { root, calls, storage } = windows(t, () => good, undefined, { whoami: () => csv })
  for (csv of ['', `"${user}","broken"`, `"user","${user}junk"`, '"user","S-1-5"', '"user","BA"']) {
    assert.throws(() => storage.dataRoot(root), sanitized)
    assert.deepEqual(calls.splice(0), attempts('whoami'))
  }
  csv = `"host\\last, first","${user}"\r\n`
  assert.equal(storage.dataRoot(root), root)
  assert.equal(storage.dataRoot(root), root)
  assert.deepEqual(calls, ['whoami', '/save', '/save'])
})

test('Windows cleans up partial saves and sanitizes missing, corrupt and failed DACL readbacks', t => {
  let data
  const { root, calls, storage } = windows(t, (path, file) => {
    if (data === null) {
      fs.writeFileSync(file, 'partial')
      throw Error('save failed ' + path + ' ' + user + ' ' + file)
    }
    return data
  }, () => { data = null })
  for (data of [null, undefined, '', 'not SDDL', good + '\r\n' + good, Buffer.from([0xff, 0xfe, 0x44])]) {
    assert.throws(() => storage.dataRoot(root), sanitized)
    assert.deepEqual(calls.splice(0), data === null ? ['whoami', ...attempts('/save')] : attempts('/save'))
  }
  data = 'D:' + grant()
  assert.throws(() => storage.dataRoot(root), sanitized)
  assert.deepEqual(calls, ['/save', '/inheritance:r', ...attempts('/save')])
})

test('Windows retries verification after a failed grant without caching the insecure directory', t => {
  let acl = 'D:' + grant()
  const { root, calls, storage, wait } = windows(t, () => acl)
  assert.throws(() => storage.dataRoot(root), sanitized)
  assert.deepEqual(calls.splice(0), ['whoami', ...attempts('/save', '/inheritance:r')])
  assert.deepEqual(wait.mock.calls.map(c => c.arguments[3]), [15, 30, 45, 60, 75].map(ms => ms + (process.pid % 11)))
  acl = good
  assert.equal(storage.dataRoot(root), root)
  assert.deepEqual(calls, ['/save'])
})
