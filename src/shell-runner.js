'use strict'
const fs = require('node:fs')
const { isAbsolute, resolve } = require('node:path')
const { spawn } = require('node:child_process')
const { isUtf8 } = require('node:buffer')
const { constants } = require('node:os')
const { archive, makeTarget, RECORD } = require('./shadow')
const { CAP, dataRoot, load, update, logError, recordRead } = require('./storage')
const { MIN_INGRESS, mayOffload, tokens } = require('./penro-policy')
const { isPureRead } = require('./penro-read-targets')
const { stage, consume } = require('./receipts')

const win = process.platform === 'win32'
const quote = value => "'" + value.replaceAll("'", "'\\''") + "'"
const trivial = /^(?:pwd|true|false|sleep|mkdir|rmdir|touch|chmod|mv|cp|rm|ln)(?:\s|$)/
function wrap(input, dataDir) {
  const { id, name, args } = input.toolCall || {}
  const command = args?.CommandLine
  if (name !== 'run_command' || !id || args?.IsDaemon === true || typeof command !== 'string' ||
      !command.trim() || /shell-runner\.js|\0/i.test(command)) return {}
  if (trivial.test(command.trim()) && !/[;&|<>\n$()]|\x60|\s-(?:\w*v|[-]verbose)/.test(command)) return {}
  const base = input.cwd || input.workspacePaths?.[0] || process.cwd()
  if (!base || !isAbsolute(base)) return {}
  const cwd = resolve(base, args.Cwd || args.WorkingDirectory || '.')
  const config = { dataDir, conversationId: input.conversationId, call: id, cwd, modelName: input.modelName }
  // The outer shell must never evaluate substitutions in the original command.
  if (win) config.command = command
  const arg = Buffer.from(JSON.stringify(config)).toString('base64url')
  const CommandLine = win ? 'node "' + __filename + '" ' + arg :
    [process.execPath, __filename, arg, command].map(quote).join(' ')
  if (Buffer.byteLength(CommandLine) > (win ? 8000 : 120000)) return {}
  return { decision: 'allow', overwrite: { CommandLine } }
}

const diagnostic = /\b(?:err(?:ors?)?|fail(?:ed|ures?|ing)?|warn(?:ings?)?|fatal|panic|exception|traceback|not ok|denied|assertion|timeout)\b|[a-z](?:Error|Exception)\b|^\s*at /i
// Validate the whole stream, including NDJSON records outside the sample.
function structured(text) {
  if (!/^\s*[[{]/.test(text)) return
  const sample = v => JSON.stringify(v).slice(0, 500)
  const keys = v => v && typeof v === 'object' ? Object.keys(v).slice(0, 32).join(', ').slice(0, 500) : ''
  try {
    const obj = JSON.parse(text)
    if (Array.isArray(obj)) {
      if (!obj.length) return 'JSON array (0)'
      return 'JSON array (' + obj.length + ') keys: ' + keys(obj[0]) +
        '\nFirst: ' + sample(obj[0]) + '\nLast: ' + sample(obj.at(-1))
    }
    return 'JSON object keys: ' + keys(obj) + '\nSample: ' + text.trimStart().slice(0, 1000)
  } catch { /* Try a stream of objects. */ }
  let count = 0, first, last, schema
  for (const [line] of text.matchAll(/[^\n]+/g)) {
    if (!line.trim()) continue
    if (!line.trimStart().startsWith('{')) return
    try {
      const record = JSON.parse(line)
      schema ??= keys(record)
    } catch { return }
    last = line.slice(0, 500)
    first ??= last
    count++
  }
  if (count > 1) return 'NDJSON (' + count + ' records) keys: ' + schema +
    '\nFirst: ' + first + '\nLast: ' + last
}

function preview(command, data, target, exitCode) {
  const text = data.toString()
  const head = [], tail = [], notes = []
  let lines = 0
  for (let p = 0; p < text.length;) {
    let end = text.indexOf('\n', p)
    if (end < 0) end = text.length
    const row = text.slice(p, end)
    const prefix = '#L' + ++lines + ' '
    if (lines <= 3) head.push(prefix + row.slice(0, 128))
    if (notes.length < 12) {
      const pos = row.search(diagnostic)
      if (pos >= 0) notes.push(prefix + row.slice(Math.max(0, pos - 44), pos + 116))
    }
    tail.push(prefix + row.slice(-128))
    if (tail.length > 3) tail.shift()
    p = end + 1
  }
  // Avoid copying command arguments (which can include credentials) into the index.
  const cue = command.trim().match(/^(?:[\w./-]+\/)?([\w.-]+)(?:\s|$)/)?.[1] || 'shell'
  const commandCue = cue.slice(0, 64)
  const total = tokens(data)
  const body = structured(text) || [
    ...head, ...(notes.length ? ['Diagnostics', ...notes] : []), '…', ...tail
  ].join('\n')
  const cardText = [
    '[shadow:' + target + '] ' + commandCue + (exitCode === undefined ? ' · MCP' : ' · exit code ' + exitCode),
    lines + ' lines · ' + data.length + ' bytes · ~' + total + ' tokens',
    body,
    'live_compact_context ' + JSON.stringify({ action: 'read', target }) +
      ' or ' + JSON.stringify({ action: 'find', query: 'error', target })
  ].join('\n').toWellFormed() + '\n'
  return { cardText, details: { commandCue, exitCode, lines, tokens: total, bodyTokens: tokens(body),
    savedTokens: total - tokens(cardText), savedBytes: data.length - Buffer.byteLength(cardText) } }
}

function launch(command, cwd) {
  const options = { cwd, stdio: ['inherit', 'pipe', 'pipe'] }
  if (win) return spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], options)
  const shell = process.platform === 'darwin' && fs.existsSync('/bin/zsh') ? '/bin/zsh' : '/bin/sh'
  return spawn(shell, ['-c', command], options)
}

async function run(config) {
  const { dataDir, conversationId: id, call, command, cwd } = config
  const child = launch(command, cwd)
  let size = 0, chunks = []
  function flush() {
    for (const [out, data] of chunks) out.write(data)
    chunks = []
  }
  let terminated = false
  const forwards = new Map()
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    const fn = () => {
      // Preserve partial output before the cancellation/timeout kills the tool process.
      terminated = true
      flush()
      child.kill(signal)
    }
    process.on(signal, fn)
    forwards.set(signal, fn)
  }
  for (const [stream, out] of [[child.stdout, process.stdout], [child.stderr, process.stderr]]) {
    stream.on('data', data => {
      size += data.length
      if (size <= RECORD) return void chunks.push([out, data])
      if (chunks.length) flush()
      if (!out.write(data)) {
        stream.pause()
        out.once('drain', () => stream.resume())
      }
    })
  }
  let drain
  const [code, signal] = await new Promise((resolve, reject) => {
    child.once('error', reject)
    child.once('close', (...args) => resolve(args))
    // Background children can hold the pipes open after the shell exits.
    child.once('exit', (code, signal) => {
      drain = setTimeout(() => {
        for (const pipe of [child.stdout, child.stderr]) {
          pipe.unref?.()
          pipe.destroy()
        }
        resolve([code, signal])
      }, 200)
    })
  }).finally(() => {
    clearTimeout(drain)
    for (const [signal, fn] of forwards) process.off(signal, fn)
  })
  process.exitCode = code ?? (128 + (constants.signals[signal] || 0))
  let root
  try {
    root = dataRoot(dataDir)
    if (process.exitCode) recordRead(root, id, call, false)
    if (!signal && !terminated && size <= RECORD && Math.ceil(size / 4) > MIN_INGRESS) {
      const s = load(root, id)
      if (s.latestModel === 'unknown') s.latestModel = config.modelName
      const pureRead = code === 0 && size <= 12000 && isPureRead(command)
      const data = mayOffload(s, { tokens: Math.ceil(size / 4), pureRead, exitCode: code })
        ? Buffer.concat(chunks.map(([, b]) => b)) : null
      if (data && isUtf8(data) && !data.includes(0)) {
        const target = makeTarget()
        const { cardText, details } = preview(command, data, target, code)
        if (pureRead) details.pureRead = true
        if (details.savedTokens >= 250) {
          let staged = false
          try {
            archive(root, id, target, data, details, CAP, () => {
              stage(root, id, call, cardText, code)
              staged = true
            })
          } catch (error) {
            if (staged) consume(root, id, call)
            throw error
          }
          if (staged) {
            process.stdout.write(cardText)
            return
          }
        }
      }
    }
  } catch (error) { logError(root, error) }
  flush()
  try {
    if (root) update(root, id, s => s.retained++)
  } catch (error) { logError(root, error) }
}
if (require.main === module) {
  const config = JSON.parse(Buffer.from(process.argv[2], 'base64url'))
  config.command ??= process.argv[3]
  run(config).catch(error => {
    console.error('Cannot start command:', error.code || error.name)
    process.exitCode = 127
  })
}
module.exports = { wrap, structured, preview, run }
