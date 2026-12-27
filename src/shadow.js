'use strict'
const fs = require('node:fs')
const { join } = require('node:path')
const { randomBytes } = require('node:crypto')
const { CAP, digest, directory, regular, atomic, readFile, session, update, sessions, logError } = require('./storage')
const { observeRecall, registerOffload, worthOffloading } = require('./penro-policy')

const RECORD = 8 * 1024 ** 2
const exact = /^ingress:([0-9a-f]{32})$/
const makeTarget = () => 'ingress:' + randomBytes(16).toString('hex')
function vaultRoot(root) {
  return directory(join(directory(join(root, 'shadow')), 'v3'))
}
function folder(root, id) {
  return join(vaultRoot(root), digest(session(id)))
}
function files(dir, target) {
  const id = exact.exec(target)?.[1]
  if (!id) throw Error('Invalid target')
  const base = join(dir, id)
  return { txt: base + '.txt', meta: base + '.meta.json' }
}
function metadata(path, id, target) {
  const m = JSON.parse(readFile(path, 16384))
  if (m.conversationId !== id || m.target !== target || !Number.isSafeInteger(m.bytes) ||
      m.bytes < 0 || m.bytes > RECORD) throw Error('Invalid archive metadata')
  return m
}
function inventory(dir) {
  const pairs = new Map()
  for (const name of fs.readdirSync(dir)) {
    const match = /^([0-9a-f]{32})\.(txt|meta\.json)$/.exec(name)
    if (!match) continue
    const target = 'ingress:' + match[1]
    const stat = regular(join(dir, name))
    const item = pairs.get(target) || { target, size: 0, used: 0 }
    item.size += stat.size
    if (match[2] === 'meta.json') item.used = stat.mtimeMs
    pairs.set(target, item)
  }
  return [...pairs.values()].sort((a, b) => a.used - b.used)
}

// Under the session writer lock. Metadata publishes the record only after
// independently checking that the saved bytes match the original stream.
function archive(root, id, target, body, details, cap = CAP, publish, env) {
  if (body.length > RECORD || cap > CAP || !(cap > 0)) throw Error('Over budget')
  const dir = directory(folder(root, id))
  return update(root, id, s => {
    if (s.disabled || s.frozen) return false
    // A wrapped command's settings may predate the latest hook. Evaluating
    // another preset can mutate the estimator bank and outstanding trials.
    // Use those settings only for this decision, never for the session write.
    if (details.bodyTokens !== undefined && !worthOffloading(env ? structuredClone(s) : s, details, env)) return false
    if (details.sourceKey && s.recent.some(r => r.sourceKey === details.sourceKey)) return false
    const paths = files(dir, target)
    if (fs.existsSync(paths.meta) || fs.existsSync(paths.txt)) throw Error('Duplicate target')
    const row = { ...details, target, createdAt: Date.now(), bytes: body.length, calls: s.calls }
    const sha256 = digest(body)
    const encoded = JSON.stringify({ ...row, conversationId: id, sha256 })
    const cost = Buffer.byteLength(encoded) + body.length
    if (cost > cap) throw Error('Over budget')
    const items = inventory(dir)
    let size = items.reduce((n, item) => n + item.size, cost)
    atomic(paths.txt, body)
    try {
      if (digest(readFile(paths.txt, RECORD)) !== sha256) throw Error('Integrity failure')
      atomic(paths.meta, encoded)
      for (const item of items) {
        if (size <= cap) break
        const old = files(dir, item.target)
        fs.rmSync(old.meta, { force: true })
        fs.rmSync(old.txt, { force: true })
        s.recent = s.recent.filter(r => r.target !== item.target)
        size -= item.size
      }
      publish?.()
    } catch (error) {
      fs.rmSync(paths.meta, { force: true })
      fs.rmSync(paths.txt, { force: true })
      throw error
    }
    s.vaultBytes = size
    s.recent = [row, ...s.recent].slice(0, 100)
    registerOffload(s, target)
    s.archivedOutputs++
    s.savedTokens += row.savedTokens
    s.savedBytes += row.savedBytes
    return true
  })
}

// A fallback requires the complete unguessable ID and a registered owner.
// Never turn an integrity error, prefix query or arbitrary path into a search.
function locate(root, preferred, target) {
  function has(id) {
    const dir = folder(root, id)
    if (!fs.existsSync(dir)) return false
    return fs.existsSync(files(directory(dir), target).meta)
  }
  if (preferred && has(preferred)) return preferred
  for (const id of sessions(root)) if (id !== preferred && has(id)) return id
  throw Error('Archive unavailable or expired')
}
function get(root, id, target, touch = true) {
  const paths = files(directory(folder(root, id)), target)
  const meta = metadata(paths.meta, id, target)
  const data = readFile(paths.txt, RECORD)
  if (data.length !== meta.bytes || digest(data) !== meta.sha256) throw Error('Integrity failure')
  if (touch) hit(root, id, meta)
  return { meta, data }
}
function hit(root, id, records, reader = id) {
  const matches = Array.isArray(records) ? records : [records]
  if (!matches.length) return
  const dir = directory(folder(root, id))
  const feedback = s => {
    for (const meta of matches) observeRecall(s, meta)
  }
  // Settle the offload where it was registered. An explicit cross-session
  // reader also gets turn-local feedback, without nesting session locks.
  update(root, id, s => {
    const now = new Date()
    for (const meta of matches) {
      const path = files(dir, meta.target).meta
      regular(path)
      fs.utimesSync(path, now, now)
    }
    feedback(s)
  })
  if (reader !== id) {
    // The owner has committed. A busy reader must not turn a successful
    // retrieval into an error or encourage a retry of the owner's update.
    try { update(root, reader, feedback, undefined, 0) } catch (error) { logError(root, error) }
  }
}
function list(root, id) {
  const dir = folder(root, id)
  if (!fs.existsSync(dir)) return []
  return fs.readdirSync(directory(dir)).filter(n => /^[a-f0-9]{32}\.meta\.json$/.test(n))
    .map(n => metadata(join(dir, n), id, 'ingress:' + n.slice(0, 32)))
    .sort((a, b) => b.createdAt - a.createdAt)
}

module.exports = { RECORD, exact, makeTarget, archive, locate, get, hit, list, vaultRoot }
