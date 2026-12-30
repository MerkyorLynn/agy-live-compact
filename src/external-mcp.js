'use strict'
const fs = require('node:fs')
const { dirname, join } = require('node:path')
const { isUtf8 } = require('node:buffer')
const { snapshot, update, digest } = require('./storage')
const { archive, makeTarget, RECORD } = require('./shadow')
const { mayOffload, completeToolBilling, tokens } = require('./penro-policy')
const { modelIdentity, modelProvider, conflictingProviders } = require('./penro-rates')
const { billingMetadata } = require('./telemetry')
const { preview } = require('./shell-runner')

const own = name => typeof name === 'string' && /(?:^|[./:_-])live[_-]compact(?:[./:_-]|$)/i.test(name)
function servers(...objects) {
  return objects.flatMap(obj => [obj?.server_name, obj?.serverName, obj?.mcpServer, obj?.ServerName, obj?.server])
    .filter(value => value != null)
}
function external(call) {
  if (!call || typeof call.name !== 'string' ||
      !(call.name === 'call_mcp_tool' || call.name.startsWith('mcp_'))) return false
  const a = call.args || {}
  return ![call.name, a.name, a.Name, a.tool, a.Tool, a.tool_name, a.toolName, a.ToolName,
    ...servers(call, a)].some(own)
}

const nonzero = code => code != null && code !== 0 && code !== '0'
function failed(obj) {
  if (!obj) return false
  return obj.error || obj.isError || obj.is_error || obj.success === false ||
    nonzero(obj.exitCode) || nonzero(obj.exit_code) ||
    obj.cancelled || obj.canceled ||
    (obj.status && !/^(?:done|completed|complete|success|succeeded|ok)$/i.test(obj.status))
}
// A result can carry metadata on the event, wrappers, or individual blocks.
// Share one exact identity across the event and transcript. Never parse text
// payloads as metadata, or treat tool arguments as completion statuses.
function checkMetadata(envelope, identity) {
  const stack = [[envelope, true]]
  while (stack.length) {
    const [obj, checkStatus] = stack.pop()
    if (checkStatus && failed(obj)) return false
    for (const server of servers(obj)) {
      if (typeof server !== 'string' || own(server)) return false
      identity.server ??= server
      if (server !== identity.server) return false
    }
    for (const [key, child] of Object.entries(obj)) {
      if (child && typeof child === 'object') stack.push([child, checkStatus && key !== 'args'])
    }
  }
  return true
}

function textResult(result) {
  if (typeof result === 'string') return result
  if (!result || result.structuredContent != null) return
  if (Array.isArray(result)) {
    // Separators between multiple blocks are host-defined. Never guess their bytes.
    if (result.length === 1 && result[0]?.type === 'text') return textResult(result[0])
    return
  }
  if (result.content !== undefined) return textResult(result.content)
  if (!result.type || result.type === 'text') return textResult(result.text ?? result.output)
}

function extract(row, input, identity) {
  const call = input.toolCall
  if (!checkMetadata(row, identity) || row.source === 'USER' || row.source === 'MODEL' ||
      (row.type && !/mcp|^tool[_-]?(?:result|output|response)$/i.test(row.type))) return
  const tool = row.mcp_tool ?? row.mcpTool ?? row.mcp_tool_call ?? row.mcpToolCall ?? row
  const id = row.tool_call_id ?? row.toolCallId ?? tool.call_id ?? tool.toolCallId ?? tool.tool_call_id
  if (id != null && id !== call.id) return
  const name = tool.tool_name ?? tool.toolName ?? tool.name
  const result = tool.result ?? tool.output ?? tool.tool_result ?? tool.toolResult ??
    tool.tool_output ?? tool.toolOutput ?? tool.response ?? tool.content ?? row.result ?? row.output
  if ([name, row.tool_name].some(own)) return
  if (call.name !== 'call_mcp_tool' && name?.startsWith('mcp_') && name !== call.name) return
  const expected = call.args?.ToolName ?? call.args?.toolName ?? call.args?.tool_name
  if (expected && name && name !== expected && name !== call.name) return
  return textResult(result)
}

// Probe the newest JSONL rows first. Do not poll the writer or scan session history.
// Grow only for a single long row. Discard a partial prefix at the read boundary.
function transcript(input) {
  const { transcriptPath, stepIdx } = input
  if (!transcriptPath || !Number.isSafeInteger(stepIdx) || stepIdx < 0) return
  const file = join(dirname(transcriptPath), 'transcript_full.jsonl')
  const stat = fs.lstatSync(file, { throwIfNoEntry: false })
  if (stat?.isFile() && stat.nlink === 1 && stat.size) return { file, stat }
}

function completed(input, identity, { file, stat }) {
  const { stepIdx } = input
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) |
    (fs.constants.O_NONBLOCK || 0))
  try {
    const current = fs.fstatSync(fd)
    if (current.dev !== stat.dev || current.ino !== stat.ino || current.nlink !== 1) return
    let stop = current.size
    const max = 2 * RECORD + 65536
    let suffix = Buffer.alloc(0)
    for (let size = 16384; stop > 0 && suffix.length < max; size *= 2) {
      const n = Math.min(stop, size, max - suffix.length)
      const part = Buffer.allocUnsafe(n)
      stop -= n
      if (fs.readSync(fd, part, 0, n, stop) !== n) return
      const buf = suffix.length ? Buffer.concat([part, suffix]) : part
      let end = buf.length
      while (end > 0) {
        const begin = buf.lastIndexOf(10, end - 1) + 1
        if (!begin && stop) break
        const line = buf.subarray(begin, end)
        end = begin - 1
        if (!line.length) continue
        let row
        try { row = JSON.parse(line.toString('utf8')) } catch { continue }
        const step = row?.step_index ?? row?.stepIdx ?? row?.stepIndex ?? row?.step_idx
        if (!Number.isSafeInteger(step)) continue
        if (step < stepIdx) return
        if (step === stepIdx && isUtf8(line)) return extract(row, input, identity)
      }
      if (end <= 0) return
      // A long final fragment without a closing object is still being written.
      if (!suffix.length && buf.subarray(0, end).toString('latin1').trimEnd().at(-1) !== '}') return
      suffix = buf.subarray(0, end)
    }
  } finally { fs.closeSync(fd) }
}

function toolRouteKey({ toolCall, stepIdx }) {
  if (toolCall.id != null) return digest(JSON.stringify([toolCall.name, toolCall.id]))
  if (Number.isSafeInteger(stepIdx)) return digest(JSON.stringify([toolCall.name, null, stepIdx]))
}

function offloadExternal(root, id, input, env = process.env) {
  try {
    const identity = {}
    if (!external(input.toolCall) || !checkMetadata(input, identity)) return {}
    // Missing transcript writes are common. Avoid even opening the vault in
    // that case, but still check session policy before reading the transcript.
    const source = transcript(input)
    if (!source) return {}
    let s = snapshot(root, id)
    if (s.disabled || s.frozen) return {}
    const text = completed(input, identity, source)
    if (!text || !text.isWellFormed() || text.includes('\0') || Buffer.byteLength(text) > RECORD) return {}
    // Both the prefilter and the locked archive check need the same card.
    // A late completion must not restore an older model or hook environment.
    const billing = billingMetadata(input)
    const prefix = modelProvider(input.modelName) ?? modelProvider(input.model)
    if (prefix || Object.keys(billing).length) {
      const key = toolRouteKey(input)
      s = update(root, id, state => {
        const call = state.toolRouteCalls?.findLast(call => call.key === key)
        const active = modelIdentity(state.latestModel)
        const models = [modelIdentity(input.modelName), modelIdentity(input.model)]
        // Echoing the selected namespace supplies no new route evidence.
        // A completion can still introduce a prefix or an explicit card.
        if (prefix && prefix !== modelProvider(state.latestModel)) billing.provider ??= prefix
        if (!Object.keys(billing).length || state.disabled || state.frozen || state.modelStep > input.stepIdx ||
            !call || !state.toolRouteBase ||
            (active && models.some(model => model && model !== active)) ||
            conflictingProviders(state.hostExplicitProvider ?? call.selected ?? call.billing?.provider,
              billing.provider)) return state
        return completeToolBilling(state, call, billing)
      })
    }
    // The request policy applies only to this result, including the locked recheck.
    if (!s.latestModel || s.latestModel === 'unknown') s.latestModel = input.modelName
    if (!mayOffload(s, { tokens: tokens(text) }, env)) return {}
    const target = makeTarget()
    const data = Buffer.from(text)
    const { cardText, details } = preview(input.toolCall.name, data, target)
    details.sourceKey = digest(JSON.stringify([input.stepIdx, input.toolCall.name, input.toolCall.id]))
    if (archive(root, id, target, data, details, undefined, undefined, env)) return { overwriteResult: cardText }
  } catch { /* Missing transcript, concurrent rotation or unavailable vault. Keep the host result. */ }
  return {}
}

module.exports = { offloadExternal, external, toolRouteKey }
