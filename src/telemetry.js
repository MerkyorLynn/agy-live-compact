'use strict'
const fs = require('node:fs')
const { createHash } = require('node:crypto')
const { modelProvider } = require('./penro-rates')
const TAIL = 256 * 1024
const ANCHOR = 4096
const MIN_RECORD = Buffer.byteLength('{"step_index":0,"source":"MODEL"}')
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')

// Session stats are visible to MCP callers. Keep only the pricing fields and
// endpoint origin needed by policy, never a full card or URL credentials.
function billingMetadata(source) {
  const fields = {}
  const { cost } = source
  if (cost && typeof cost === 'object') {
    const { input, output } = cost
    const cacheRead = cost.cacheRead ?? cost.cache_read
    if ([input, output, cacheRead ?? 0].every(n => Number.isFinite(n) && n >= 0) && (cacheRead ?? 0) <= input) {
      fields.cost = { input, output }
      if (cacheRead != null) fields.cost.cacheRead = cacheRead
    }
  }
  const provider = source.provider ?? source.model_provider ?? source.provider_id
  if (typeof provider === 'string' && provider.trim()) fields.provider = provider.trim()
  const endpoint = source.baseUrl ?? source.base_url ?? source.endpoint ?? source.api_base
  if (typeof endpoint === 'string') {
    try {
      const url = new URL(endpoint)
      if (url.protocol === 'http:' || url.protocol === 'https:') fields.baseUrl = url.origin
    } catch { /* Ignore an unusable optional endpoint. */ }
  }
  return fields
}

function tokenCount(value) {
  if (value == null) return 0
  if (typeof value === 'string' && /^\d+$/.test(value)) return Number(value)
  return typeof value === 'number' ? value : NaN
}

// A MODEL with unusable counts still separates an earlier observation
// from a checkpoint. Never retain arbitrary transcript fields in the batch.
function modelRow(row, step) {
  const input = tokenCount(row.input_tokens)
  const cached = tokenCount(row.cache_read_tokens)
  const prompt = input + cached
  if ((row.input_tokens == null && row.cache_read_tokens == null) ||
      ![input, cached, prompt].every(n => Number.isSafeInteger(n) && n >= 0)) return { step }
  const billing = billingMetadata(row)
  billing.provider ??= modelProvider(row.model)
  return { step, model: row.model, promptTokens: prompt, cacheReadTokens: cached, billing }
}

function collectRows(tail, offset) {
  const entries = []
  let start = 0
  while (start < tail.length) {
    const begin = start
    const newline = tail.indexOf(10, begin)
    const end = newline < 0 ? tail.length : newline
    start = end + 1
    if (end === begin || tail[begin] !== 123 && tail[begin] > 32) continue
    let row
    try { row = JSON.parse(tail.toString('utf8', begin, end)) } catch { continue }
    const step = row?.step_index
    if (!Number.isSafeInteger(step) || step < 0) continue
    const checkpoint = row.type === 'CHECKPOINT'
    if (!checkpoint && row.source !== 'MODEL') continue
    const record = checkpoint ? { step, checkpoint: true } : modelRow(row, step)
    // Policy depends on total occupancy. A corrected cache split changes
    // diagnostics only, unlike a change of model, window, checkpoint or card.
    const hash = sha256(JSON.stringify([step, row.type, row.model, record.promptTokens,
      record.billing ?? billingMetadata(row)])).slice(0, 32)
    entries.push({ mark: [offset + begin, hash], row: record })
  }
  entries.sort((a, b) => a.row.step - b.row.step)
  return { rows: entries.map(entry => entry.row), rowMarks: entries.map(entry => entry.mark) }
}

// The 4 KiB boundary can itself slide out. Keep smaller anchors too, down
// to a one-byte overlap. Never save transcript text in the session.
function boundaryHashes(tail) {
  const hashes = []
  for (let n = 1; n <= ANCHOR && n <= tail.length; n *= 2) {
    hashes.push(sha256(tail.subarray(-n)))
  }
  return hashes
}

// The boundary alone cannot detect an earlier visible edit or insertion.
// Index complete lines by absolute position without decoding them. Tiny
// fragments cannot contain a MODEL or CHECKPOINT and must not inflate state.
function lineMarks(tail, offset) {
  const marks = []
  for (let begin = 0; begin < tail.length;) {
    const newline = tail.indexOf(10, begin)
    const end = newline < 0 ? tail.length : newline
    if (end - begin >= MIN_RECORD) marks.push([offset + begin, sha256(tail.subarray(begin, end))])
    begin = end + 1
  }
  return marks
}

function matchesPrefix(tail, start, previous, prior) {
  const overlap = previous - start
  if (!prior || !Number.isSafeInteger(previous) || overlap < 0 || overlap > tail.length) return false
  if (start <= (prior.tailStart ?? Math.max(0, previous - TAIL))) {
    return sha256(tail.subarray(0, overlap)) === prior.tailHash
  }
  if (!overlap || !prior.boundaryHashes || !prior.lineMarks) return false
  const power = Math.floor(Math.log2(Math.min(ANCHOR, overlap)))
  if (sha256(tail.subarray(overlap - 2 ** power, overlap)) !== prior.boundaryHashes[power]) return false
  const visible = prior.lineMarks.filter(([pos]) => pos >= start)
  // The first line can start outside the read. Only compare whole records.
  const first = visible[0]?.[0] === start ? 0 : tail.indexOf(10) + 1
  const marks = lineMarks(tail.subarray(first, overlap), start + first)
  return marks.length === visible.length &&
    marks.every(([pos, hash], i) => pos === visible[i][0] && hash === visible[i][1])
}

// The complete snapshot is one read, even on replacement or upgrade. A
// concurrent truncate must not turn an incomplete read into a valid snapshot.
function telemetry(path, { transcriptOffset: previous, transcriptSnapshot: prior } = {}) {
  if (!path) return { rows: [] }
  const fd = fs.openSync(path, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK || 0))
  try {
    const stat = fs.fstatSync(fd)
    if (!stat.isFile()) throw Error('Not a transcript')
    const start = Math.max(0, stat.size - TAIL)
    const tail = Buffer.allocUnsafe(stat.size - start)
    if (fs.readSync(fd, tail, 0, tail.length, start) !== tail.length) throw Error('Short transcript read')
    const size = stat.size
    let continued = matchesPrefix(tail, start, previous, prior)
    // Old snapshots can prove byte continuity but lack the current row digest.
    const marks = prior?.rowMarks ?? prior?.rowStarts?.map(pos => [pos]) ?? prior?.marks ?? []
    let offset = continued ? previous : start
    // An unfinished last line has not been processed yet. Resume at that
    // line, unless the new bytes invalidate an already accepted record.
    const boundary = previous - start
    if (continued && previous < size && boundary > 0 && tail[boundary - 1] !== 10 && tail[boundary] !== 10) {
      offset = start + tail.lastIndexOf(10, boundary - 1) + 1
      if (marks.some(([pos]) => pos === offset)) {
        continued = false
        offset = start
      }
    }
    const bytes = tail.subarray(offset - start)
    const batch = collectRows(bytes, offset)
    const verified = continued ? marks.filter(([pos]) => pos >= start) : []
    const lines = continued && prior.lineMarks
      ? prior.lineMarks.filter(([pos]) => pos >= start && pos < offset).concat(lineMarks(bytes, offset))
      : lineMarks(tail, start)
    const tailHash = sha256(tail)
    // Policy consumes only the delta. Keep the full view available on demand
    // for diagnostics and historical lookups, without reading the file again.
    let full = verified.length ? undefined : batch
    const history = () => full ??= collectRows(tail, start)
    return { get rows() { return history().rows }, get rowStarts() { return history().rowMarks.map(([pos]) => pos) },
      get rowMarks() { return history().rowMarks },
      newRows: batch.rows, verifiedRows: verified.length, prefixUnchanged: continued,
      snapshot: { rowMarks: verified.concat(batch.rowMarks), lineMarks: lines,
        tailHash, boundaryHashes: boundaryHashes(tail), tailStart: start },
      tailHash, tailStart: start, transcriptOffset: size,
      dev: stat.dev, ino: stat.ino }
  } finally { fs.closeSync(fd) }
}
module.exports = { telemetry, billingMetadata, TAIL }
