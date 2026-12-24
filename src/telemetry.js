'use strict'
const fs = require('node:fs')
const TAIL = 256 * 1024

// Scan backwards. Ignore a partial first record and an unfinished final write.
function telemetry(path, modelName) {
  const sample = { latestModel: modelName || 'unknown' }
  if (!path) return sample
  const fd = fs.openSync(path, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK || 0))
  try {
    const stat = fs.fstatSync(fd)
    if (!stat.isFile()) throw Error('Not a transcript')
    const start = Math.max(0, stat.size - TAIL)
    const buf = Buffer.allocUnsafe(stat.size - start)
    let end = fs.readSync(fd, buf, 0, buf.length, start)
    const hasCheckpoint = buf.subarray(0, end).includes('"CHECKPOINT"')
    const hasModel = buf.subarray(0, end).includes('"MODEL"')
    if (!hasCheckpoint && !hasModel) return sample
    while (end > 0) {
      const begin = buf.lastIndexOf(10, end - 1) + 1
      const stop = end
      end = begin - 1
      if (stop === begin || buf[begin] !== 123 && buf[begin] > 32) continue
      let row
      try { row = JSON.parse(buf.toString('utf8', begin, stop)) } catch { continue }
      if (row?.type === 'CHECKPOINT' && Number.isSafeInteger(row.step_index)) {
        sample.lastCheckpointStep ??= row.step_index
      }
      if (sample.promptTokens === undefined && row?.source === 'MODEL' &&
          (row.input_tokens != null || row.cache_read_tokens != null)) {
        const input = Number(row.input_tokens ?? 0)
        const cached = Number(row.cache_read_tokens ?? 0)
        if (![input, cached, input + cached].every(n => Number.isSafeInteger(n) && n >= 0)) continue
        sample.promptTokens = input + cached
        sample.cacheReadTokens = cached
        sample.cacheHitRate = sample.promptTokens ? cached / sample.promptTokens : 0
        sample.latestModel = row.model || sample.latestModel
        sample.modelStep = row.step_index
      }
      if ((!hasModel || sample.promptTokens !== undefined) && (!hasCheckpoint || sample.lastCheckpointStep !== undefined)) break
    }
    return sample
  } finally { fs.closeSync(fd) }
}
module.exports = { telemetry, TAIL }
