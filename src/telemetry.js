'use strict'
const fs = require('node:fs')
const { modelIdentity } = require('./penro-rates')
const TAIL = 256 * 1024

function tokenCount(value) {
  if (value == null) return 0
  if (typeof value === 'string' && /^\d+$/.test(value)) return Number(value)
  return typeof value === 'number' ? value : NaN
}

// Read one bounded snapshot. The first record may be partial and the last
// write unfinished. Only the newest generation can contradict its calibration.
function telemetry(path, modelName, afterStep = -1, session) {
  // In a session only an explicit host pins the model. Standalone callers
  // can pass the host directly, with no previously learned model.
  const { hookModelName, modelSwitchStep = -1 } = session ?? { hookModelName: modelName }
  const host = modelIdentity(hookModelName)
  const sample = { latestModel: modelName || 'unknown' }
  let active = host
  if (!path) return sample
  const fd = fs.openSync(path, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK || 0))
  try {
    const stat = fs.fstatSync(fd)
    if (!stat.isFile()) throw Error('Not a transcript')
    const start = Math.max(0, stat.size - TAIL)
    const buf = Buffer.allocUnsafe(stat.size - start)
    let end = fs.readSync(fd, buf, 0, buf.length, start)
    sample.tailStart = start
    sample.transcriptOffset = start + end
    const tail = buf.subarray(0, end)
    const hasCheckpoint = tail.includes('"CHECKPOINT"')
    if (!hasCheckpoint && !tail.includes('"MODEL"')) return sample
    while (end > 0) {
      const begin = buf.lastIndexOf(10, end - 1) + 1
      const stop = end
      end = begin - 1
      if (stop === begin || buf[begin] !== 123 && buf[begin] > 32) continue
      let row
      try { row = JSON.parse(buf.toString('utf8', begin, stop)) } catch { continue }
      if (row?.type === 'CHECKPOINT' && Number.isSafeInteger(row.step_index)) {
        if (sample.lastCheckpointStep !== undefined) break
        sample.lastCheckpointStep = row.step_index
        continue
      }
      if (row?.source !== 'MODEL') continue
      const input = tokenCount(row.input_tokens)
      const cached = tokenCount(row.cache_read_tokens)
      const prompt = input + cached
      const valid = Number.isSafeInteger(row.step_index) &&
        (row.input_tokens != null || row.cache_read_tokens != null) &&
        [input, cached, prompt].every(n => Number.isSafeInteger(n) && n >= 0)
      const before = sample.lastCheckpointStep !== undefined
      // Filter before picking either the newest usage or an intermediate peak.
      // Remember the boundary even for rows rejected under the previous host.
      if (Number.isSafeInteger(row.step_index)) sample.transcriptModelStep ??= row.step_index
      const identity = modelIdentity(row.model)
      // Keep the raw checkpoint evidence, even when its model is anonymous.
      // Policy must verify preCheckpointModel before using this count.
      if (valid && before && row.step_index > modelSwitchStep && row.step_index < sample.lastCheckpointStep) {
        sample.preCheckpointPromptTokens = prompt
        sample.preCheckpointModel = row.model
      }
      if (valid && identity && row.step_index > modelSwitchStep && (!active || identity === active)) {
        if (sample.promptTokens === undefined) {
          active ??= identity
          sample.promptTokens = prompt
          sample.cacheReadTokens = cached
          sample.cacheHitRate = prompt ? cached / prompt : 0
          sample.usageModel = row.model
          if (!host) sample.latestModel = row.model
          sample.modelStep = row.step_index
        }
        if (!before && row.step_index > afterStep) {
          sample.maxPromptTokensObserved = Math.max(sample.maxPromptTokensObserved ?? 0, prompt)
        }
      }
      // The very first MODEL before CHECKPOINT is decisive, even if unusable.
      // Never borrow an older row's usage or the current hook's model name.
      if (before || (!hasCheckpoint && row.step_index <= afterStep)) break
    }
    return sample
  } finally { fs.closeSync(fd) }
}
module.exports = { telemetry, TAIL }
