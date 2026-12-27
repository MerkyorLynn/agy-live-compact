'use strict'
const { randomBytes } = require('node:crypto')
const { Script } = require('node:vm')
const { session, update, sessions, load, snapshot, implicitSession } = require('./storage')
const { exact, get, locate, list, hit } = require('./shadow')
const { economics, observeArchiveMiss, configure } = require('./penro-policy')
const { readable } = require('./structure-view')

const exactCheckpoint = /^checkpoint:[a-f0-9]{32}$/
const SCAN = 64 * 1024 ** 2
function positive(n, fallback, min = 1) {
  if (n === undefined) return fallback
  if (!Number.isSafeInteger(n) || n < min) throw Error('Invalid range')
  return n
}

function stats(root, id) {
  const s = id ? load(root, id) : {}
  const { hookPolicy, hookModelName, previousHookModelName, transcriptOffset, transcriptModelStep, modelSwitchStep,
    lastInvocationNonce, invocationNonces, pendingDelivery, retryNotice, presetSource, anchors, recent, recentReads,
    fileReads, pendingReads, readBatch, pendingOffloads,
    estimators, turnBaseline, ...counters } = s
  return { ...counters, ...economics(s), conversationId: id ?? null }
}

function overview(root, id) {
  const recentSessions = sessions(root).map(key => stats(root, key))
    .sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 30)
  id ??= recentSessions[0]?.conversationId
  const activeSession = stats(root, id)
  const s = id ? load(root, id) : {}
  const checkpoints = (s.anchors || []).map(({ target, summary, createdAt }) =>
    ({ target, summary: summary.slice(0, 140), createdAt }))
  return { activeSession, recentSessions, archives: s.recent || [], checkpoints }
}

function checkpoint(root, id, args) {
  if (args.summary === undefined) {
    const target = args.target
    if (exactCheckpoint.test(target)) {
      // Only a complete opaque ID permits a cross-session lookup. Inspect
      // committed anchors without replaying unrelated sessions' journals.
      const owns = key => {
        try { return snapshot(root, key).anchors.some(c => c.target === target) }
        catch { return false } // Verify the selected anchor again under its writer lock.
      }
      if (!id || !owns(id)) id = sessions(root).find(key => key !== id && owns(key))
      if (!id) throw Error('No saved checkpoint')
    } else if (target !== undefined && target !== 'checkpoint') throw Error('Invalid checkpoint target')
    return update(root, session(id), state => {
      const item = !target || target === 'checkpoint' ? state.anchors[0] :
        state.anchors.find(c => c.target === target)
      if (!item) throw Error('No saved checkpoint')
      observeArchiveMiss(state, item.target)
      return item
    })
  }
  if (typeof args.summary !== 'string' || !args.summary.trim()) throw Error('Provide a summary')
  const anchor = { target: 'checkpoint:' + randomBytes(16).toString('hex'),
    createdAt: Date.now(), summary: args.summary }
  for (const key of ['decisions', 'constraints', 'files', 'archives', 'next']) {
    const items = args[key] ?? []
    if (!Array.isArray(items) || items.some(x => typeof x !== 'string' ||
        (key === 'archives' && !exact.test(x)))) throw Error('Invalid checkpoint field')
    anchor[key] = items
  }
  if (Buffer.byteLength(JSON.stringify(anchor)) > 12000) throw Error('Checkpoint exceeds 12000 bytes')
  return update(root, id, s => {
    s.anchors = [anchor, ...s.anchors].slice(0, 20)
    s.checkpoints++
    return { target: anchor.target, saved: true }
  })
}

function read(root, id, args) {
  const match = /^(ingress:[a-f0-9]{32})(?:#L([1-9]\d*)(?:-L?([1-9]\d*))?)?$/.exec(args.target)
  if (!match) throw Error('Invalid target')
  const target = match[1]
  const first = positive(match[2] ? Number(match[2]) : args.offset, 1)
  const last = match[2] ? positive(Number(match[3] || match[2])) : Infinity
  if (last < first) throw Error('Reversed range')
  const limit = Math.min(positive(args.limit, match[2] ? 400 : 120), 400)
  let column = positive(args.charOffset, 0, 0)
  const owner = locate(root, id, target)
  const { data, meta } = get(root, owner, target, false)
  const raw = data.toString()
  const text = args.readable ? readable(raw) : raw
  const out = { target, lines: [], trailingNewline: text.endsWith('\n') }
  if (args.readable) out.readable = true
  let room = 24000
  for (let p = 0, line = 1; p < text.length && line <= last; line++) {
    let end = text.indexOf('\n', p)
    if (end < 0) end = text.length
    if (line >= first) {
      if (!room || out.lines.length === limit) {
        out.nextLine = line
        break
      }
      if (column > end - p) throw Error('Column exceeds line length')
      const start = p + column
      let stop = Math.min(end, start + room)
      // Keep a surrogate pair together, even with one unit left on this page.
      if (stop < end && /[\uDC00-\uDFFF]/.test(text[stop])) stop--
      if (stop === start && stop < end) {
        out.nextLine = line
        break
      }
      const slice = text.slice(start, stop)
      out.lines.push({ line, text: slice })
      room -= slice.length
      if (p + column + slice.length < end) {
        out.nextLine = line
        out.nextCharOffset = column + slice.length
        break
      }
      column = 0
    }
    p = end + 1
  }
  if (out.lines.length) hit(root, owner, meta, id ?? owner)
  return out
}

// Only data crosses into the VM. Never interpolate a query into source.
// Walk lines in place so even millions of blank lines have bounded memory.
const search = new Script(`{
  const pattern = flags === null ? null : new RegExp(query, flags)
  const hits = []
  for (let p = 0, line = 1; p < text.length && hits.length < limit; line++) {
    let end = text.indexOf('\\n', p)
    if (end < 0) end = text.length
    const row = text.slice(p, end)
    const at = pattern ? row.search(pattern) : row.indexOf(query)
    if (at >= 0) {
      if (skip) skip--
      else hits.push({target, line, snippet: row.slice(Math.max(0, at - 80), at + 160)})
    }
    p = end + 1
  }
  ;({hits, skip})
}`)

function find(root, id, args) {
  const { target, query } = args
  if (typeof query !== 'string' || !query.length || query.length > 512) throw Error('Invalid query')
  const regex = /^\/(.*)\/([a-z]*)$/.exec(query)
  if (regex) {
    if (!/^[gimsu]*$/.test(regex[2])) throw Error('Invalid flags')
    try { new RegExp(regex[1], regex[2]) } catch { throw Error('Invalid regex') }
  }
  if (target !== undefined && !exact.test(target)) throw Error('Exact target required')
  const owner = target ? locate(root, id, target) : session(id)
  const reader = id ?? owner
  const rows = target ? [{ target }] : list(root, owner)
  const limit = Math.min(positive(args.limit, 20), 200)
  let skip = positive(args.offset, 1) - 1
  let scannedBytes = 0, truncated = false
  const hits = []
  const matched = []
  const deadline = performance.now() + (regex ? 250 : 4000)
  for (const row of rows) {
    if (scannedBytes + (row.bytes || 0) > SCAN) { truncated = true; break }
    const { meta, data } = get(root, owner, row.target, false)
    scannedBytes += data.length
    const params = { text: data.toString(), query: regex ? regex[1] : query,
      flags: regex ? regex[2] : null, target: row.target, limit: limit - hits.length, skip }
    const timeout = Math.floor(deadline - performance.now())
    if (timeout < 1) throw Error('Search timed out')
    let result
    try { result = search.runInNewContext(params, { timeout }) }
    catch { throw Error('Search timed out or failed') }
    skip = result.skip
    if (result.hits.length) {
      matched.push(meta)
      hits.push(...result.hits)
    }
    if (hits.length >= limit) { truncated = true; break }
  }
  // A later timeout or corrupt record must not train the policy on a failed search.
  const result = { hits, scannedBytes, truncated }
  if (args.limit === undefined && hits.length === 20) {
    try {
      if (economics(load(root, reader)).preset !== 'paper-v1') {
        result.narrowingHint = '20 matches returned. Narrow the query or target, or continue with offset ' +
          ((args.offset ?? 1) + hits.length) + '.'
      }
    } catch { /* A reader's optional hint must not discard verified matches. */ }
  }
  hit(root, owner, matched, reader)
  return result
}

function context(root, id, args) {
  if (id !== undefined) session(id)
  // An exact pointer identifies its own session. The global active file is
  // only a fallback for session-scoped operations (including untargeted find).
  if (args.action === 'read' && !/^checkpoint(?::[a-f0-9]{32})?$/.test(args.target)) {
    return read(root, id, args)
  }
  if (args.action === 'find' && args.target !== undefined) return find(root, id, args)
  if ((args.action === 'read' || (args.action === 'checkpoint' && args.summary === undefined)) &&
      exactCheckpoint.test(args.target)) return checkpoint(root, id, { target: args.target })
  id ??= implicitSession(root, args.action)
  switch (args.action) {
    case 'disable':
    case 'enable':
      update(root, session(id), s => {
        const disabled = args.action === 'disable'
        if (!!s.disabled !== disabled) s.turnBaseline = s.archivedOutputs
        s.disabled = disabled
      })
      return stats(root, id)
    case 'configure':
      update(root, session(id), s => configure(s, args))
      return stats(root, id)
    case 'stats': return stats(root, id)
    case 'overview': return overview(root, id)
    case 'checkpoint': return checkpoint(root, session(id), args)
    case 'read': return checkpoint(root, session(id), { target: args.target })
    case 'find': return find(root, id, args)
    default: throw Error('Unknown action')
  }
}
module.exports = { context, stats, overview }
