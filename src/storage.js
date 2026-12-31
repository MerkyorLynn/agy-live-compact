'use strict'
const fs = require('node:fs')
const { basename, dirname, join, resolve, parse } = require('node:path')
const { homedir, tmpdir } = require('node:os')
const { createHash, randomUUID } = require('node:crypto')
const { execFileSync } = require('node:child_process')
const { isDeepStrictEqual } = require('node:util')
const { economics, observeFiles, observeHostModel, registerToolRoute, observeBilling,
  policyEnv, POLICY_KEYS, hasSessionPreset } = require('./penro-policy')
const { modelIdentity, modelWindow, toolModelName } = require('./penro-rates')
const CAP = 256 * 1024 ** 2
const digest = data => createHash('sha256').update(data).digest('hex')
const win = process.platform === 'win32'
const valid = s => typeof s === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(s) &&
  !/^(con|prn|aux|nul|com\d|lpt\d)$/i.test(s)
function session(s) {
  if (!valid(s)) throw Error('Invalid session')
  return s
}
const system32 = join(process.env.SystemRoot || 'C:\\Windows', 'System32')
const aclOptions = { stdio: 'pipe', encoding: 'utf8', windowsHide: true, timeout: 15000 }
const aclError = () => Error('Cannot verify private Windows permissions')
const unavailable = 'Local record unavailable'
function errorMessage(error) {
  if (error.code || error.path || error.syscall || error instanceof SyntaxError ||
      /\bS-1-\d+(?:-\d+)+\b|(?:^|[\s'"])(?:[A-Za-z]:[\\/]|\/|\\\\)/i.test(error.message)) return unavailable
  return error.message
}
// Keep errno for callers (especially ENOENT), never the native message,
// file path, destination, or cause that could expose private data.
function storageError(error) {
  if (errorMessage(error) !== unavailable) return error
  const safe = Error(unavailable)
  if (/^E[A-Z0-9_]+$/.test(error.code)) safe.code = error.code
  return safe
}
let sid
function currentSid() {
  if (!sid) {
    const csv = execFileSync(join(system32, 'whoami.exe'), ['/user', '/fo', 'csv', '/nh'], aclOptions)
    const user = csv.trim().match(/^"(?:[^"\r\n]|"")*","([^"\r\n]+)"$/)?.[1]
    if (!user || !/^S-1-\d+(?:-\d+)+$/.test(user)) throw aclError()
    sid = user
  }
  return sid
}

const icacls = (...args) => execFileSync(join(system32, 'icacls.exe'), args, aclOptions)
function savedDacl(path) {
  const verifyFile = join(tmpdir(), 'agy-acl-' + randomUUID() + '.sddl')
  try {
    icacls(path, '/save', verifyFile)
    const data = fs.readFileSync(verifyFile)
    const utf16 = (data[0] === 0xff && data[1] === 0xfe) || data.includes(0)
    const text = new TextDecoder(utf16 ? 'utf-16le' : 'utf-8', { fatal: true }).decode(data)
    // A single target yields a filename and one descriptor. A drive letter
    // in the filename (e.g. D:\data) isn't a DACL.
    const lines = text.trim().split(/\r?\n/)
    const descriptor = /^(?:O:[A-Z0-9-]+)?(?:G:[A-Z0-9-]+)?D:(?![\\/])/
    const line = lines.pop().trim()
    if (!descriptor.test(line) || lines.some(s => descriptor.test(s.trim()))) throw aclError()
    return line.replace(descriptor, '').split('S:', 1)[0].trim()
  } finally {
    fs.rmSync(verifyFile, { force: true })
  }
}

const fileRights = {
  FA: 0x1f01ff, FR: 0x120089, FW: 0x120116, FX: 0x1200a0,
  GA: 0x1f01ff, GR: 0x120089, GW: 0x120116, GX: 0x1200a0,
  RC: 0x20000, WD: 0x40000, WO: 0x80000, SD: 0x10000,
  CC: 1, DC: 2, LC: 4, SW: 8, RP: 0x10, WP: 0x20, DT: 0x40, LO: 0x80, CR: 0x100
}
function accessMask(rights) {
  if (/^0x[0-9a-f]{1,8}$/i.test(rights)) return Number(rights)
  if (!rights || rights.length % 2) return
  let mask = 0
  for (let i = 0; i < rights.length; i += 2) {
    const bits = fileRights[rights.slice(i, i + 2)]
    if (bits === undefined) return
    mask |= bits
  }
  return mask
}

// LA can refer to a different account with the same RID. Compare localized
// /findsid results on this target, using Everyone as a known absent trustee.
function localAdministrator(path, user, hasSystem) {
  const find = trustee => icacls(path, '/findsid', '*' + trustee)
  const system = find('S-1-5-18')
  const absent = find('S-1-1-0')
  if (!system.trim() || !absent.trim() || (system !== absent) !== hasSystem) return false
  const found = find(user)
  return !!found.trim() && found !== absent && (!hasSystem || found === system)
}

function privateDacl(path, dacl, user, required) {
  const flags = /^(?:P|AI|AR)*(?=\(|$)/.exec(dacl)?.[0]
  if (!flags?.includes('P')) return false
  let folder = 0, files = 0, children = 0
  let hasLocal = false, hasSystem = false, hasUser = false
  // Consume every character, including anything after a valid first ACE.
  const ace = /\(([^()]*)\)/y
  ace.lastIndex = flags.length
  while (ace.lastIndex < dacl.length) {
    const fields = ace.exec(dacl)?.[1].split(';')
    if (fields?.length !== 6) return false
    const [type, inheritance, rights, object, inheritedObject, raw] = fields
    if (object || inheritedObject || !/^(?:OI|CI|IO){0,3}$/.test(inheritance)) return false
    const tokens = inheritance.match(/../g) || []
    if (new Set(tokens).size !== tokens.length) return false
    let trustee = raw
    if (raw === 'SY') trustee = 'S-1-5-18'
    if (raw === 'BA') trustee = 'S-1-5-32-544'
    if (raw === 'LA') {
      if (!/^S-1-5-21-\d+-\d+-\d+-500$/.test(user)) return false
      hasLocal = true
      trustee = user
    }
    if (trustee !== user && trustee !== 'S-1-5-18') return false
    if (raw === user) hasUser = true
    if (trustee === 'S-1-5-18') hasSystem = true
    const mask = accessMask(rights)
    if (mask === undefined) return false
    // An explicit denial of unrelated rights (e.g. WRITE_DAC) is harmless.
    if (type === 'D' && !(mask & required)) continue
    if (type !== 'A') return false
    if (trustee !== user) continue
    if (!tokens.includes('IO')) folder |= mask
    if (tokens.includes('OI')) files |= mask
    if (tokens.includes('CI')) children |= mask
  }
  if ((folder & files & children & required) !== required) return false
  // A separate numeric user ACE would make /findsid inconclusive for LA.
  return !hasLocal || (!hasUser && localAdministrator(path, user, hasSystem))
}

function directoryStat(path) {
  try { return fs.lstatSync(path, { bigint: win, throwIfNoEntry: false }) }
  catch (error) { throw win ? aclError() : storageError(error) }
}

function privateDirectory(path, { readOnly = false } = {}) {
  const stat = directoryStat(path)
  if (!stat?.isDirectory()) throw Error('Unsafe directory')
  if (!win) return stat.uid === process.getuid() && (stat.mode & 0o777) === 0o700
  try {
    const user = currentSid()
    // READ_CONTROL and read data, plus write data only for writers.
    return privateDacl(path, savedDacl(path), user, readOnly ? 0x20001 : 0x20003)
  } catch { throw aclError() }
}

function restoreDacl(path, user, isDir) {
  const aceFlags = isDir ? 'OICI' : ''
  const sddl = 'D:P(A;' + aceFlags + ';FA;;;' + user + ')'
  const restoreFile = join(tmpdir(), 'agy-acl-restore-' + randomUUID() + '.sddl')
  try {
    const payload = Buffer.from(`\uFEFF${basename(path)}\r\n${sddl}\r\n`, 'utf16le')
    fs.writeFileSync(restoreFile, payload, { mode: 0o600, flag: 'wx' })
    icacls(dirname(path), '/restore', restoreFile)
  } finally {
    fs.rmSync(restoreFile, { force: true })
  }
}

function secure(path, isDir) {
  if (!win) return fs.chmodSync(path, isDir ? 0o700 : 0o600)
  try {
    const user = currentSid()
    icacls(path, '/inheritance:r', '/grant:r', '*' + user + (isDir ? ':(OI)(CI)F' : ':F'))
    // /grant:r can leave other trustees' explicit ACEs. Replace the entire
    // DACL in one operation and verify it again before allowing access.
    if (isDir && !privateDirectory(path)) {
      restoreDacl(path, user, isDir)
      if (!privateDirectory(path)) throw aclError()
    }
  } catch { throw aclError() }
}
// Share a successful check only within one synchronous CLI or MCP operation.
// The same inode can have a different DACL on the next request.
let checkedDirs
function withDataRoot(path, options, use) {
  const previous = checkedDirs
  if (win) checkedDirs = new Map()
  try { return use(dataRoot(path, options)) }
  finally { checkedDirs = previous }
}
function sameDirectory(stat, prior) {
  return prior && stat.isDirectory() && prior.dev === stat.dev && prior.ino === stat.ino
}
function withAclLock(path, fn) {
  const key = 'agy-acl-' + digest(resolve(path).toLowerCase()) + '.lock'
  try { return locked(tmpdir(), fn, key, 30000) }
  catch (error) { throw error.message === 'Vault busy or inaccessible' ? aclError() : error }
}
function withCheckedDirs(use) {
  if (!win || checkedDirs) return use()
  checkedDirs = new Map()
  try { return use() }
  finally { checkedDirs = undefined }
}
function directory(path, root = false, { readOnly = false } = {}) {
  const s = directoryStat(path)
  if (!win) return ensureDirectory(path, root, readOnly, s)
  if (!s && readOnly) return
  const prior = checkedDirs?.get(path)
  if (s?.isDirectory() && sameDirectory(s, prior) && s.ctimeNs === prior.ctimeNs && (readOnly || prior.writable)) return path
  return withAclLock(path, () => ensureDirectory(path, root, readOnly, directoryStat(path)))
}
function ensureDirectory(path, root, readOnly, s) {
  let created = false
  if (!s) {
    if (win && readOnly) return
    try {
      if (root) fs.mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
      fs.mkdirSync(path, { mode: 0o700 })
      created = true
    } catch (e) { if (e.code !== 'EEXIST') throw win ? aclError() : e }
    s = directoryStat(path)
  }
  if (!s?.isDirectory() || (!win && s.uid !== process.getuid())) throw Error('Unsafe directory')
  // Do not change permissions on an existing shared data root.
  if (!win && root && (s.mode & 0o022)) throw Error('Shared data directory')
  if (win) {
    const checkIdentity = () => {
      const current = directoryStat(path)
      if (!current || !sameDirectory(current, s)) throw aclError()
      return current
    }
    for (let attempt = 0; ; attempt++) {
      try {
        // A sibling may have finished securing this directory before the lock.
        if ((created && attempt === 0) || !privateDirectory(path, { readOnly })) {
          if (readOnly) throw aclError()
          secure(path, true)
        }
        break
      } catch {
        if (readOnly || attempt >= 5) throw aclError()
        checkIdentity()
        Atomics.wait(delay, 0, 0, 15 * (attempt + 1) + (process.pid % 11))
        checkIdentity()
      }
    }
    const after = checkIdentity()
    checkedDirs?.set(path, { dev: s.dev, ino: s.ino, ctimeNs: after.ctimeNs, writable: !readOnly })
  } else if ((s.mode & 0o777) !== 0o700) secure(path, true)
  return path
}
function regular(path, st = fs.lstatSync(path)) {
  if (!st.isFile() || st.isSymbolicLink() || st.nlink !== 1) throw Error('Unsafe file')
  return st
}
function readFile(path, max = 1024 ** 2) {
  try { return readRegularFile(path, max) }
  catch (error) { throw storageError(error) }
}
function readRegularFile(path, max) {
  const st = regular(path)
  if (st.size > max) throw Error('Over budget')
  const fd = fs.openSync(path, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0))
  try {
    const opened = fs.fstatSync(fd)
    if (opened.dev !== st.dev || opened.ino !== st.ino || opened.nlink !== 1) throw Error('File changed')
    if (opened.size > max) throw Error('Over budget')
    const buf = Buffer.alloc(opened.size)
    let n = 0
    while (n < buf.length) {
      const len = fs.readSync(fd, buf, n, buf.length - n)
      if (!len) throw Error('Short read')
      n += len
    }
    return buf
  } finally { fs.closeSync(fd) }
}
function atomic(file, data) {
  if (win) directory(dirname(file))
  const tmp = file + '.' + randomUUID() + '.tmp'
  try {
    fs.writeFileSync(tmp, data, { mode: 0o600, flag: 'wx' })
    if (!win) secure(tmp, false)
    for (let attempt = 0; ; attempt++) {
      try { fs.renameSync(tmp, file); break }
      catch (e) {
        if (!win || !['EPERM', 'EACCES'].includes(e.code) || attempt >= 8) throw e
        Atomics.wait(delay, 0, 0, 5 * (attempt + 1))
      }
    }
  } catch (error) {
    fs.rmSync(tmp, { force: true })
    throw error
  }
}
const delay = new Int32Array(new SharedArrayBuffer(4))
// Only reap the same dead owner's nonce, under a separate exclusive claim.
// A delayed contender cannot unlink the next writer's lock.
function recover(lock) {
  let owner
  try { owner = readFile(lock,128).toString() } catch { return }
  if (!/^[1-9]\d*:[a-f0-9-]{36}$/.test(owner)) return
  try { process.kill(Number(owner.split(':')[0]),0); return }
  catch (e) { if (e.code !== 'ESRCH') return }
  const claim = lock+'.reap'
  try { fs.writeFileSync(claim,'',{flag:'wx',mode:0o600}) } catch { return }
  try {
    if (readFile(lock,128).toString() === owner) fs.rmSync(lock)
  } catch { /* another contender recovered it */ }
  finally { try { fs.rmSync(claim) } catch {} }
}
function locked(base, fn, key = '.lock', waitMs = 10000) {
  const lock = join(base, key)
  const token = process.pid + ':' + randomUUID()
  const until = Date.now() + waitMs
  for (;;) {
    try { fs.writeFileSync(lock, token, { mode: 0o600, flag: 'wx' }); break }
    catch (e) {
      if (!['EEXIST', ...(win ? ['EACCES', 'EPERM'] : [])].includes(e.code) || Date.now() >= until)
        throw Error('Vault busy or inaccessible')
      if (e.code === 'EEXIST') recover(lock)
      Atomics.wait(delay, 0, 0, 5)
    }
  }
  try { return fn() }
  finally {
    try {
      if (!win || readFile(lock, 128).toString() === token) fs.rmSync(lock)
    } catch (e) { if (e.code !== 'ENOENT') throw e }
  }
}
const json = file => JSON.parse(readFile(file))
const save = (file, value) => atomic(file, JSON.stringify(value))
function dataRoot(path, options) {
  const dir = resolve(path || process.env.PLUGIN_DATA || join(homedir(), '.gemini', 'antigravity', 'plugin_data', 'agy-live-compact'))
  if (dir === homedir() || dir === parse(dir).root) throw Error('Use a dedicated data directory')
  directory(dir, true, options)
  return dir
}

function empty(id) {
  return {
    conversationId: id, createdAt: Date.now(), latestModel: 'unknown', calls: 0,
    promptTokens: 0, cacheReadTokens: 0, cacheHitRate: 0, lastCheckpointStep: -1,
    archivedOutputs: 0, retained: 0, savedBytes: 0, savedTokens: 0, recallHits: 0,
    checkpoints: 0, compactions: 0, tau: 10, recentReads: [], anchors: [], recent: []
  }
}

// One append per observed call boundary. Keep command delivery independent of
// read telemetry. Only the session writer rotates and acknowledges a batch.
const READ_BUDGET = 512 * 1024
const queued = new Map()
function recordRead(root, id, key, event) {
  const file = join(root, 'sessions', session(id) + '.reads')
  if (!queued.size) queueMicrotask(flushReads)
  const rows = queued.get(file) || []
  rows.push(JSON.stringify([randomUUID(), digest(String(key)), event]) + '\n')
  queued.set(file, rows)
  if (rows.length === 64) flushReads()
}

// Warm hooks send the reply before writing telemetry. A local read or a cold
// process exit drains the same queue, so subsequent requests see the events.
function flushReads() {
  for (const [file, rows] of queued) appendReads(file, rows.join(''))
  queued.clear()
}
function appendReads(file, data) {
  const flags = fs.constants
  const mode = flags.O_CREAT | flags.O_APPEND | flags.O_WRONLY |
    (flags.O_NOFOLLOW || 0) | (flags.O_NONBLOCK || 0)
  try {
    directory(dirname(file))
    const existing = fs.lstatSync(file, { throwIfNoEntry: false })
    if (existing && (!existing.isFile() || existing.nlink !== 1 || existing.size >= READ_BUDGET)) return
    const fd = fs.openSync(file, mode, 0o600)
    try {
      const st = fs.fstatSync(fd)
      if (!st.isFile() || st.nlink !== 1 || st.size >= READ_BUDGET) return
      fs.writeSync(fd, data)
    } finally { fs.closeSync(fd) }
  } catch { /* A racing rotation can drop a sample. Never block the actual tool. */ }
}

function replayReads(s, file, offset = 0, step = s.calls) {
  if (!fs.existsSync(file)) return
  let data
  try { data = readFile(file, READ_BUDGET * 2).toString() } catch { return }
  const batch = digest(data)
  if (s.readBatch !== batch) {
    s.readBatch = batch
    applyReads(s, data.slice(offset), step)
  }
  return data.length
}

function applyReads(s, data, step) {
  const pending = new Map(s.pendingReads)
  for (const line of data.split('\n')) {
    if (!line) continue
    let row
    try { row = JSON.parse(line) } catch { continue }
    if (!Array.isArray(row) || row.length !== 3) continue
    const [, key, event] = row
    if (Array.isArray(event)) {
      pending.set(key, { targets: event, step })
      if (pending.size > 64) pending.delete(pending.keys().next().value)
    } else {
      const read = pending.get(key)
      if (read && event === true) observeFiles(s, read.targets, read.step)
      pending.delete(key)
    }
  }
  s.pendingReads = [...pending]
  Object.assign(s, economics(s))
}

// Hook guards need only committed settings. Do not create a session or
// replay the read journal just to learn whether hooks are enabled.
function snapshot(root, id) {
  const dir = join(root, 'sessions')
  if (win) directory(root, true, { readOnly: true })
  if (!directoryStat(dir)) return empty(session(id))
  const file = join(directory(dir, false, { readOnly: true }), session(id) + '.json')
  const state = directoryStat(file) ? json(file) : empty(id)
  if (state.conversationId !== id) throw Error('Session mismatch')
  return state
}

function sameBilling({ provider, baseUrl, cost }, billing) {
  const next = observeBilling({ provider, baseUrl, cost }, billing)
  return next.provider === provider && next.baseUrl === baseUrl && isDeepStrictEqual(next.cost, cost)
}

// A policy change also matters when a tool stays inline. Avoid a write for
// unchanged settings and leave unrelated wildcard events on their fast path.
function hookSnapshot(root, id, env, modelName, billing = {}, callKey, transcriptPath) {
  const window = modelWindow(modelName)
  const hasBilling = Object.keys(billing).length > 0
  // An auto selector has no model identity, but changing its window can
  // consume newer transcript billing before this call is registered.
  const sameRoute = s => (!window || window === s.explicitModelWindow) && (!modelIdentity(modelName) ||
    toolModelName(s.latestModel, modelName, billing.provider) === s.latestModel) && sameBilling(s, billing)
  // Even an identical card is new host evidence if only the transcript
  // supplied it before. Persist it before that row can slide out of the tail.
  if (!callKey && !hasBilling) {
    const s = snapshot(root, id)
    if (sameRoute(s) &&
        s.hookPolicy && POLICY_KEYS.every(key => s.hookPolicy[key] === (env[key] ?? null))) return s
  }
  return update(root, id, state => {
    const changed = !sameRoute(state)
    observeHostModel(state, modelName, { tool: true, provider: billing.provider, transcriptPath })
    observeBilling(state, billing)
    registerToolRoute(state, callKey, changed || hasBilling)
    return state
  }, env)
}

const NONCE_TAIL = 32
const NONCE_BUDGET = 1024 ** 2

// The next reservation must be able to retain the oldest identity, newline included.
function archiveFull(bytes, recent) {
  return bytes >= NONCE_BUDGET ||
    (recent.length >= NONCE_TAIL && bytes + Buffer.byteLength(recent[0]) + 1 > NONCE_BUDGET)
}

// Reserve on the private draft only. An unconfirmed notice owner is handled
// separately by the hook, before checking completed request identities.
function reserveNonce(root, s, nonce) {
  const recent = s.invocationNonces ?? (s.lastInvocationNonce ? [s.lastInvocationNonce] : [])
  if (s.nonceOverflow || typeof nonce !== 'string' || nonce.length > 256 || /[\r\n\0]/.test(nonce)) return false
  if (recent.length >= NONCE_TAIL || s.nonceArchiveBytes) {
    const file = join(root, 'sessions', session(s.conversationId) + '.nonces')
    let history = ''
    try {
      history = readFile(file, NONCE_BUDGET).toString()
    } catch (error) {
      if (error.code !== 'ENOENT' || s.nonceArchiveBytes) return false
    }
    const bytes = Buffer.byteLength(history)
    const committed = s.nonceArchiveBytes ?? 0
    const lines = '\n' + history
    if (bytes < committed || !lines.endsWith('\n')) return false
    // A spill can survive a failed session rename. Don't append it twice.
    if (bytes > committed && lines.endsWith('\n' + recent[0] + '\n')) recent.shift()
    s.nonceArchiveBytes = bytes
    if (archiveFull(bytes, recent)) s.nonceOverflow = true
    if (s.nonceOverflow || lines.includes('\n' + nonce + '\n')) return false
  }
  if (recent.includes(nonce)) return false
  s.invocationNonces = [...recent, nonce]
  delete s.lastInvocationNonce
  return true
}

// Append before replacing the JSON. A crash can leave an identity in both
// places but never evict it from both. The session lock serializes writers.
function spillNonces(dir, s) {
  if (!(s.invocationNonces?.length > NONCE_TAIL)) return
  const evicted = s.invocationNonces.slice(0, -NONCE_TAIL)
  const data = evicted.join('\n') + '\n'
  const bytes = s.nonceArchiveBytes + Buffer.byteLength(data)
  if (s.nonceOverflow || bytes > NONCE_BUDGET || evicted.some(n => /[\r\n\0]/.test(n))) {
    s.nonceOverflow = true
    return
  }
  const file = join(dir, session(s.conversationId) + '.nonces')
  const st = fs.lstatSync(file, { throwIfNoEntry: false })
  if (st) regular(file, st)
  const flags = fs.constants
  const fd = fs.openSync(file, flags.O_WRONLY | flags.O_APPEND | (st ? 0 : flags.O_CREAT | flags.O_EXCL) |
    (flags.O_NOFOLLOW || 0) | (flags.O_NONBLOCK || 0), 0o600)
  try {
    const opened = regular(file, fs.fstatSync(fd))
    if (opened.size !== s.nonceArchiveBytes || (st && (opened.ino !== st.ino || opened.dev !== st.dev))) {
      throw Error('Nonce archive changed')
    }
    fs.writeFileSync(fd, data)
    fs.fsyncSync(fd)
    s.invocationNonces.splice(0, evicted.length)
    s.nonceArchiveBytes = bytes
    if (archiveFull(bytes, s.invocationNonces)) s.nonceOverflow = true
  } finally { fs.closeSync(fd) }
}

// Only a cold writer can create this file, after writing to stdout. Keep
// it until a successful session save incorporates the delivery.
function writtenMarker(dir, claim) {
  return join(dir, '.written-' + session(claim))
}

function removeWritten(dir, s, claims) {
  const failed = []
  for (const claim of claims) {
    if (claim === s.pendingDelivery?.claim) continue
    try {
      const path = writtenMarker(dir, claim)
      const owner = readFile(path, 128).toString()
      // Earlier versions wrote an empty file under the unique claim.
      if (!owner || owner === s.conversationId) fs.rmSync(path, { force: true })
    } catch (error) {
      if (error.code !== 'ENOENT') failed.push(claim)
    }
  }
  return failed
}

function applyDelivery(s) {
  if (s.pendingDelivery.kind === 'warning') s.warnedAt = s.pendingDelivery.generation
  delete s.pendingDelivery
}

function load(root, id, { writing, hookEnv, cleanup, warm } = {}) {
  if (!warm) flushReads()
  const state = snapshot(root, id)
  // Retire the old partial-file fingerprint on the next session write.
  delete state.transcriptFingerprint
  if (!writing) {
    delete state.staleWrittenMarkers
    delete state.transcriptSnapshot
    delete state.lastCheckpointNotifiedStep
    delete state.pendingRecovery
  }
  if (state.pendingDelivery) {
    const { claim } = state.pendingDelivery
    const path = writtenMarker(join(root, 'sessions'), claim)
    const marker = directoryStat(path)
    if (marker) {
      const owner = readFile(path, 128).toString()
      if (owner && owner !== id) throw Error('Marker session mismatch')
      applyDelivery(state)
      cleanup?.push(claim)
    }
  }
  if (hookEnv) state.hookPolicy = policyEnv(hookEnv)
  if (!writing) {
    const journal = join(root, 'sessions', id + '.reads')
    replayReads(state, journal + '.batch')
    replayReads(state, journal)
  }
  return state
}

const SKIP_SAVE = Symbol('discard session draft')
function update(root, id, fn, hookEnv, waitMs) {
  return editSession(root, id, fn, { hookEnv, waitMs })
}

function editSession(root, id, fn, { hookEnv, waitMs, warm } = {}) {
  return withCheckedDirs(() => {
    if (win) directory(root, true)
    const dir = directory(join(root, 'sessions'))
    return locked(dir, () => {
      const cleanup = []
      const s = load(root, id, { writing: true, hookEnv, cleanup, warm })
      const journal = join(dir, id + '.reads')
      const batch = journal + '.batch'
      const hasBatch = fs.existsSync(batch)
      const rotate = !hasBatch && fs.existsSync(journal)
      if (rotate && !warm) fs.renameSync(journal, batch)
      // Evaluate the warm request once. Until it commits, even the journal
      // and any queued reads must remain untouched.
      const step = s.calls
      const offset = replayReads(s, rotate && warm ? journal : batch)
      const buffered = warm && !hasBatch && queued.get(journal)
      if (buffered) applyReads(s, buffered.join(''), step)
      const result = fn(s, () => {
        const { claim } = s.pendingDelivery
        const path = writtenMarker(dir, claim)
        try {
          fs.writeFileSync(path, id, { flag: 'wx', mode: 0o600 })
          cleanup.push(claim)
        } catch (error) {
          // If the marker alone failed, still try to persist the confirmation.
          logError(root, error)
        }
        applyDelivery(s)
      })
      if (result === SKIP_SAVE) return result
      if (warm && rotate) {
        fs.renameSync(journal, batch)
        // Fold only concurrent appends, but acknowledge the entire batch.
        replayReads(s, batch, offset, step)
      }
      s.updatedAt = Date.now()
      Object.assign(s, economics(s))
      spillNonces(dir, s)
      // Persist cleanup intent in the same save as confirmation. Only earlier
      // confirmations are safe to unlink before this save succeeds.
      const stale = removeWritten(dir, s, s.staleWrittenMarkers ?? [])
      if (stale.length || cleanup.length) s.staleWrittenMarkers = stale.concat(cleanup)
      else delete s.staleWrittenMarkers
      save(join(dir, id + '.json'), s)
      if (buffered) queued.delete(journal)
      removeWritten(dir, s, cleanup)
      if (fs.existsSync(batch)) fs.rmSync(batch)
      return result
    }, '.' + session(id) + '.lock', waitMs)
  })
}

function sessions(root) {
  if (win) directory(root, true, { readOnly: true })
  const dir = join(root, 'sessions')
  if (!directoryStat(dir)) return []
  directory(dir, false, { readOnly: true })
  try {
    return fs.readdirSync(dir).filter(name => name.endsWith('.json') && valid(name.slice(0, -5)))
      .map(name => name.slice(0, -5))
  } catch (error) { throw storageError(error) }
}

function active(root) {
  if (win) directory(root, true, { readOnly: true })
  const file = join(root, 'active-session.json')
  return directoryStat(file) ? session(json(file).conversationId) : undefined
}

// A global active pointer can change between adjacent calls in different
// windows. Neither inactivity nor a turn's Stop proves a window was closed.
// SessionStart alone has no searchable data. Any other populated session
// makes even an untargeted search unsafe, including from an empty window.
function implicitSession(root, action) {
  const id = active(root)
  if (!id || action === 'stats' || action === 'overview') return id
  for (const key of sessions(root)) {
    if (key === id) continue
    try {
      const s = snapshot(root, key)
      if (!(s.calls || s.archivedOutputs || s.retained || s.anchors.length || s.recent.length ||
          s.frozen || s.disabled || hasSessionPreset(s))) continue
    } catch { /* An unreadable session cannot be ruled out. */ }
    throw Error('Ambiguous session. Pass conversationId from the current hook notice or directory.')
  }
  return id
}

function logError(root, error) {
  try {
    save(join(root, 'last-error.json'), { at: Date.now(), code: error.code || error.name })
  } catch { /* Never contaminate hook stdout. */ }
}

module.exports = {
  CAP, digest, session, directory, privateDirectory, regular, readFile, atomic, locked, json, save, withDataRoot, errorMessage,
  dataRoot, snapshot, hookSnapshot, sameBilling, load, update, editSession, SKIP_SAVE, reserveNonce, recordRead, flushReads, sessions, active, implicitSession, logError
}
