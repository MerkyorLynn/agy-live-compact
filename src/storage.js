'use strict'
const fs = require('node:fs')
const { dirname, join, resolve, parse } = require('node:path')
const { homedir } = require('node:os')
const { createHash, randomUUID } = require('node:crypto')
const { execFileSync } = require('node:child_process')
const { economics, observeFiles, policyEnv, POLICY_KEYS, hasSessionPreset } = require('./penro-policy')
const CAP = 256 * 1024 ** 2
const digest = data => createHash('sha256').update(data).digest('hex')
const win = process.platform === 'win32'
const valid = s => typeof s === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(s) &&
  !/^(con|prn|aux|nul|com\d|lpt\d)$/i.test(s)
function session(s) {
  if (!valid(s)) throw Error('Invalid session')
  return s
}
let sid
function secure(path, directory) {
  if (!win) return fs.chmodSync(path, directory ? 0o700 : 0o600)
  sid ??= execFileSync(join(process.env.SystemRoot || 'C:\\Windows','System32','whoami.exe'), ['/user', '/fo', 'csv', '/nh'], { encoding: 'utf8' }).match(/S-1-[0-9-]+/i)?.[0]
  if (!sid) throw Error('Windows SID unavailable')
  execFileSync(join(process.env.SystemRoot || 'C:\\Windows','System32','icacls.exe'), [path, '/inheritance:r', '/grant:r',
    '*' + sid + ':' + (directory ? '(OI)(CI)' : '') + 'F'], { stdio: 'pipe' })
}
// Windows files inherit (OI)(CI)F. A replacement directory at the same path
// must earn its own cache entry before we rely on that inheritance.
const securedDirs = new Map()
function securedDirectory(path, stat = fs.lstatSync(path, { bigint: true })) {
  const cached = securedDirs.get(resolve(path))
  return cached && stat.isDirectory() && cached.dev === stat.dev && cached.ino === stat.ino
}
function directory(path, force = false) {
  let created = false
  let s = fs.lstatSync(path, { bigint: win, throwIfNoEntry: false })
  if (!s) {
    try {
      fs.mkdirSync(path, { mode: 0o700 })
      created = true
      if (win) securedDirs.delete(resolve(path))
    } catch (e) { if (e.code !== 'EEXIST') throw e }
    s = fs.lstatSync(path, { bigint: win })
  }
  if (!s.isDirectory() || (!win && s.uid !== process.getuid())) throw Error('Unsafe directory')
  if (win ? !securedDirectory(path, s) : (s.mode & 0o777) !== 0o700) {
    if (!win || created || force) secure(path, true)
    if (win) securedDirs.set(resolve(path), s)
  }
  return path
}
function regular(path, st = fs.lstatSync(path)) {
  if (!st.isFile() || st.isSymbolicLink() || st.nlink !== 1) throw Error('Unsafe file')
  return st
}
function readFile(path, max = 1024 ** 2) {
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
  const tmp = file + '.' + randomUUID() + '.tmp'
  try {
    fs.writeFileSync(tmp, data, { mode: 0o600, flag: 'wx' })
    if (!win || !securedDirectory(dirname(file))) secure(tmp, false)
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
function dataRoot(path) {
  const dir = resolve(path || process.env.PLUGIN_DATA || join(homedir(), '.gemini', 'antigravity', 'plugin_data', 'agy-live-compact'))
  if (dir === homedir() || dir === parse(dir).root) throw Error('Use a dedicated data directory')
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  // Do not change permissions on an existing shared data root.
  if (!win && fs.lstatSync(dir).mode & 0o022) throw Error('Shared data directory')
  return directory(dir, true)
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
  if (!fs.existsSync(dir)) return empty(session(id))
  const file = join(directory(dir), session(id) + '.json')
  const state = fs.existsSync(file) ? json(file) : empty(id)
  if (state.conversationId !== id) throw Error('Session mismatch')
  return state
}

// A policy change also matters when a tool stays inline. Avoid a write for
// unchanged settings and leave unrelated wildcard events on their fast path.
function hookSnapshot(root, id, env) {
  const s = snapshot(root, id)
  if (s.hookPolicy && POLICY_KEYS.every(key => s.hookPolicy[key] === (env[key] ?? null))) return s
  return update(root, id, state => state, env)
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
  if (!writing) delete state.staleWrittenMarkers
  if (state.pendingDelivery) {
    const { claim } = state.pendingDelivery
    const path = writtenMarker(join(root, 'sessions'), claim)
    const marker = fs.lstatSync(path, { throwIfNoEntry: false })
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
}

function sessions(root) {
  const dir = directory(join(root, 'sessions'))
  return fs.readdirSync(dir).filter(name => name.endsWith('.json') && valid(name.slice(0, -5)))
    .map(name => name.slice(0, -5))
}

function active(root) {
  const file = join(root, 'active-session.json')
  return fs.existsSync(file) ? session(json(file).conversationId) : undefined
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
  CAP, digest, session, directory, regular, readFile, atomic, locked, json, save,
  dataRoot, snapshot, hookSnapshot, load, update, editSession, SKIP_SAVE, reserveNonce, recordRead, flushReads, sessions, active, implicitSession, logError
}
