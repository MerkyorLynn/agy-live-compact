'use strict'
const { randomBytes } = require('node:crypto')
const { Script } = require('node:vm')
const { session, update, sessions, load, snapshot, implicitSession } = require('./storage')
const { exact, get, locate, list, hit } = require('./shadow')
const { economics, observeArchiveMiss, configure } = require('./penro-policy')
const { readable } = require('./structure-view')

const exactCheckpoint = /^checkpoint:[a-f0-9]{32}$/
const SCAN = 64 * 1024 ** 2
const READ_PAGE_BYTES = 7500
const FIND_PAGE_BYTES = 8000
function positive(n, fallback, min = 1) {
  if (n === undefined) return fallback
  if (!Number.isSafeInteger(n) || n < min) throw Error('Invalid range')
  return n
}

function stats(root, id) {
  const s = id ? load(root, id) : {}
  const { hookPolicy, hookModelName, hostExplicitProvider, previousHookModelName,
    transcriptOffset, transcriptModelStep, modelSwitchStep, explicitModelSwitchStep, windowSwitchStep, lastUsageTagged,
    lastInvocationNonce, invocationNonces, pendingDelivery, retryNotice, presetSource, anchors, recent, recentReads,
    fileReads, pendingReads, readBatch, pendingOffloads, toolRouteCalls, toolRouteBase, mcpCallSeq, billingSeq,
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
  let firstColumn = positive(args.charOffset, 0, 0)
  const owner = locate(root, id, target)
  const { data, meta } = get(root, owner, target, false)
  const raw = data.toString()
  const text = args.readable ? readable(raw) : raw
  const out = { target, lines: [], trailingNewline: text.endsWith('\n') }
  if (args.readable) out.readable = true
  // Reserve both cursors. The optional query hit has separate inline headroom.
  const envelope = Buffer.byteLength(JSON.stringify({ target, lines: [], trailingNewline: out.trailingNewline,
    ...(args.readable && { readable: true }), nextLine: 999999999, nextCharOffset: 999999999 }))
  let room = READ_PAGE_BYTES - envelope
  for (let p = 0, line = 1; p < text.length && line <= last; line++) {
    let end = text.indexOf('\n', p)
    if (end < 0) end = text.length
    if (line >= first) {
      if (room <= 0 || out.lines.length === limit) {
        out.nextLine = line
        break
      }
      if (line === first && firstColumn > end - p) throw Error('Column exceeds line length')
      // A caller-supplied cursor may land on the second half of a pair.
      if (line === first && /[\uDC00-\uDFFF]/.test(text[p + firstColumn])) firstColumn--
      const column = line === first ? firstColumn : 0
      const start = p + column
      const full = text.slice(start, end)
      const comma = out.lines.length ? 1 : 0
      const fullCost = comma + Buffer.byteLength(JSON.stringify({ line, text: full }))
      if (fullCost <= room) {
        out.lines.push({ line, text: full })
        room -= fullCost
      } else {
        const frameCost = comma + Buffer.byteLength('{"line":' + line + ',"text":""}')
        const textBudget = room - frameCost
        const fits = stop => Buffer.byteLength(JSON.stringify(text.slice(start, stop))) - 2 <= textBudget
        let lo = start, hi = Math.min(end, start + Math.max(0, textBudget))
        while (lo < hi) {
          let mid = Math.ceil((lo + hi) / 2)
          if (/[\uDC00-\uDFFF]/.test(text[mid])) mid--
          if (mid === lo) break
          if (fits(mid)) lo = mid
          else hi = mid - 1
        }
        // The last midpoint may have backed up over a pair that still fits.
        if (lo + 2 <= end && /[\uD800-\uDBFF]/.test(text[lo]) && fits(lo + 2)) lo += 2
        const stop = lo
        out.nextLine = line
        if (stop === start) {
          if (column) out.nextCharOffset = column
          break
        }
        out.lines.push({ line, text: text.slice(start, stop) })
        out.nextCharOffset = column + (stop - start)
        break
      }
    }
    p = end + 1
  }
  if (args.query !== undefined) {
    // A query adds a bounded jump target, without changing the page or cursor.
    const spec = searchQuery(args.query)
    const [match] = scan(spec, { text, first, last, column: firstColumn, limit: 1, skip: 0, reading: true }).hits
    if (match) out.hit = match
  }
  if (out.lines.length) hit(root, owner, meta, id ?? owner)
  return out
}

// Only data crosses into the VM. Never interpolate a query into source.
// Walk lines in place so even millions of blank lines have bounded memory.
const search = new Script(String.raw`{
  const { text, first, last, query, flags, limit, column, reading, target } = input
  let { skip } = input
  const pattern = flags === null ? null : new RegExp(query, flags.includes('g') ? flags : flags + 'g')
  const hits = []
  const low = /[\uDC00-\uDFFF]/
  for (let p = 0, line = 1; p < text.length && line <= last && hits.length < limit; line++) {
    let end = text.indexOf('\n', p)
    if (end < 0) end = text.length
    const row = text.slice(p, end)
    p = end + 1
    if (line < first) continue
    let from = line === first ? column : 0
    while (from <= row.length && hits.length < limit) {
      if (pattern) pattern.lastIndex = from
      const match = pattern && pattern.exec(row)
      let at = pattern ? (match?.index ?? -1) : row.indexOf(query, from)
      if (at < 0) break
      // A non-u regex can match either half of a pair. Expand the range
      // before advancing or counting hits so read() can open it verbatim.
      const width = pattern ? match[0].length : query.length
      let stop = at + width
      if (low.test(row[at])) at--
      if (low.test(row[stop])) stop++
      const matchLength = width ? stop - at : 0
      // Zero-width regexes must make progress even at the end of a line.
      from = at + (matchLength || (row.codePointAt(at) > 0xffff ? 2 : 1))
      if (skip) { skip--; continue }
      let left = reading ? at : Math.max(0, at - 80)
      if (low.test(row[left])) left++
      let right = Math.min(row.length, reading ? left + 240 : at + 160)
      if (low.test(row[right])) right--
      const snippet = row.slice(left, right)
      hits.push(reading ? { line, charOffset: at, matchLength, text: snippet, more: right < row.length } :
        { target, line, charOffset: at, matchLength, snippet })
    }
  }
  ;({hits, skip})
}`)

function searchQuery(query) {
  if (typeof query !== 'string' || !query.length || query.length > 512) throw Error('Invalid query')
  const regex = /^\/(.*)\/([a-z]*)$/.exec(query)
  if (regex) {
    if (!/^[gimsu]*$/.test(regex[2])) throw Error('Invalid flags')
    try { new RegExp(regex[1], regex[2]) } catch { throw Error('Invalid regex') }
  }
  return { query: regex ? regex[1] : query, flags: regex ? regex[2] : null, budget: regex ? 250 : 4000 }
}

function scan(spec, params, deadline = performance.now() + spec.budget) {
  const timeout = Math.floor(deadline - performance.now())
  if (timeout < 1) throw Error('Search timed out')
  try {
    const input = { ...spec, first: 1, last: Infinity, column: 0, reading: false, ...params }
    return search.runInNewContext({ input }, { timeout })
  } catch { throw Error('Search timed out or failed') }
}

function find(root, id, args) {
  const { target } = args
  const spec = searchQuery(args.query)
  if (target !== undefined && !exact.test(target)) throw Error('Exact target required')
  const owner = target ? locate(root, id, target) : session(id)
  const reader = id ?? owner
  const rows = target ? [{ target }] : list(root, owner)
  const limit = Math.min(positive(args.limit, 20), 200)
  let skip = positive(args.offset, 1) - 1
  let scannedBytes = 0, truncated = false
  let hitBudget = FIND_PAGE_BYTES - 220 // Envelope and optional narrowing hint.
  let byteTruncated = false
  const hits = []
  const matched = []
  const deadline = performance.now() + spec.budget
  for (const row of rows) {
    if (scannedBytes + (row.bytes || 0) > SCAN) { truncated = true; break }
    const { meta, data } = get(root, owner, row.target, false)
    scannedBytes += data.length
    const result = scan(spec, { text: data.toString(), target: row.target, limit: limit - hits.length, skip }, deadline)
    skip = result.skip
    const before = hits.length
    for (const h of result.hits) {
      const cost = (hits.length ? 1 : 0) + Buffer.byteLength(JSON.stringify(h))
      if (hits.length > 0 && cost > hitBudget) {
        truncated = byteTruncated = true
        break
      }
      hits.push(h)
      hitBudget -= cost
    }
    if (hits.length > before) matched.push(meta)
    if (byteTruncated || hits.length >= limit) { truncated = true; break }
  }
  // A later timeout or corrupt record must not train the policy on a failed search.
  const result = { hits, scannedBytes, truncated }
  if ((args.limit === undefined && hits.length === 20) || byteTruncated) {
    try {
      if (economics(load(root, reader)).preset !== 'paper-v1') {
        result.narrowingHint = hits.length + ' matches returned. Narrow the query or target, or continue with offset ' +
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
