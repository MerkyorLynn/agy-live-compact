'use strict'
const fs = require('node:fs')
const { isAbsolute, resolve, posix } = require('node:path')
const { spawn } = require('node:child_process')
const { isUtf8 } = require('node:buffer')
const { constants } = require('node:os')
const { archive, makeTarget, RECORD } = require('./shadow')
const { CAP, dataRoot, load, update, logError, recordRead } = require('./storage')
const { MIN_INGRESS, mayOffload, tokens, policyEnv } = require('./penro-policy')
const { isPureRead } = require('./penro-read-targets')
const { structured } = require('./json-preview')
const { stage, consume } = require('./receipts')

const win = process.platform === 'win32'
const quote = value => "'" + value.replaceAll("'", "'\\''") + "'"
const trivial = /^(?:pwd|true|false|sleep|mkdir|rmdir|touch|chmod|mv|cp|rm|ln)(?:\s|$)/
const PLUGIN_CLI_NAMES = new Set([
  'gh', 'gdrive', 'gdocs', 'gsheets', 'gslides', 'gmail', 'gcalendar', 'gcal',
  'gworkspace', 'gws', 'agy'
])
const PLUGIN_DIR_RE = /(?:^|[\\/])\.gemini[\\/]+(?:config[\\/]+)?plugins[\\/]+[^\\/]/i
const WIN_EXT_RE = /\.(?:exe|cmd|bat|ps1|com)$/i
const assignment = /^[A-Za-z_]\w*\+?=/
const account = /^(?:(?:\$env:)?AGY_ACCOUNT|\$\{env:AGY_ACCOUNT\})\s*\+?=/i
const psType = /^\[[\w.]+(?:\[\])?\]$/
const psVariable = /^(?:\[[\w.]+(?:\[\])?\])?\$(?:(?:\w+:)?\w+|\{[^}]+\})$/
const directoryCommand = /^(?:cd|chdir|pushd|popd|set-location|push-location|pop-location)$/i

function normalizeCommandName(raw) {
  return raw.split(/[\\/]/).pop().toLowerCase().replace(WIN_EXT_RE, '')
}

function skipName(token, extra) {
  const name = normalizeCommandName(token)
  return PLUGIN_CLI_NAMES.has(name) || extra?.has(name)
}

function extraSkipNames(env) {
  const raw = env?.AGY_LIVE_COMPACT_SKIP_COMMANDS
  if (typeof raw !== 'string' || !raw.trim()) return
  return new Set(raw.split(/[\s,;]+/).map(s => normalizeCommandName(s.replace(/^["']|["']$/g, ''))).filter(Boolean))
}

// Keep the original spelling for nested shell commands. Never expand or execute input.
function *splitSegments(line, shell, cwd, outer) {
  const ps = shell === 'ps'
  const cmd = shell === 'cmd'
  let i = 0
  function *scan(end, scope, bodyEnd) {
    // The consumer updates this scope as it sees cd commands. Subshells,
    // substitutions and pipeline stages inherit it without changing it.
    let pipeline = false, fallback
    let cmdOptions = false, cmdPayloadIndex = -1
    let words = [], word = '', start = -1, quote = '', redirect = ''
    // In an unquoted here-document only substitutions are commands.
    const heredocs = []
    if (bodyEnd !== undefined) quote = 'heredoc'
    function finish() {
      if (start < 0) return
      const raw = line.slice(start, i)
      if (!redirect) {
        // cmd /c and /k own their payload's nested quotes and caret escapes.
        // Keep the raw spelling for commandHead to parse with cmd syntax.
        if (cmdOptions && word.startsWith('/')) {
          if (/^\/[ck]$/i.test(word)) cmdPayloadIndex = words.length + 1
        } else {
          cmdOptions = normalizeCommandName(word) === 'cmd'
        }
        words.push({ value: word, raw, start })
      } else if (redirect === '<<' || redirect === '<<-') heredocs.push({
        delimiter: word, tabs: redirect === '<<-', expand: raw === word
      })
      word = redirect = ''
      start = -1
    }
    while (i < (bodyEnd ?? line.length)) {
      const c = line[i], next = line[i + 1]
      if (!quote && c === end) break
      if (quote !== "'") {
        // A braced PowerShell variable cannot close the enclosing script block.
        if (ps && c === '$' && next === '{') {
          const close = line.indexOf('}', i + 2)
          if (close >= 0) {
            if (start < 0) start = i
            word += line.slice(i, close + 1)
            i = close + 1
            continue
          }
        }
        // A backtick is an escape in PowerShell, a command substitution in sh.
        const tick = c === '\x60' && ps
        // Preserve host-escaped separators (echo a\; ...), but a trailing
        // Windows path separator does not escape a PowerShell terminator.
        const slash = c === '\\' && (shell === 'sh'
          ? !quote || /["\\$\x60\n\r]/.test(next)
          : outer && !quote && /[;&|<>]/.test(next) &&
            !(/^[a-z]:|\\/i.test(word) || directoryCommand.test(words[0]?.value)))
        const caret = c === '^' && !quote && (cmd || cmdPayloadIndex >= 0)
        if (next && (tick || slash || caret)) {
          if (next === '\n' || next === '\r') {
            i += next === '\r' && line[i + 2] === '\n' ? 3 : 2
          } else {
            if (start < 0) start = i
            word += next
            i += 2
          }
          continue
        }
        const substitution = c === '\x60' && shell === 'sh' && line.indexOf(c, i + 1) >= 0
        if ((c === '$' && next === '(' && !cmd) || substitution) {
          if (start < 0) start = i
          word += '$()'
          i += c === '$' ? 2 : 1
          yield scan(c === '$' ? ')' : c, { ...scope })
          i++
          continue
        }
      }
      if (quote) {
        // Keep a quoted word inside cmd's outer pair in the same segment,
        // even when it contains parentheses or command separators.
        if (quote === '"' && c === '"' && words.length === cmdPayloadIndex &&
            (i === start + 1 || /[\s=]/.test(line[i - 1]))) {
          const close = line.indexOf('"', i + 1)
          if (close >= 0 && (close + 1 === line.length || /["\s&|<>)]/.test(line[close + 1]))) {
            word += line.slice(i + 1, close)
            i = close + 1
            continue
          }
        }
        if (c !== quote) word += c
        else if (ps && next === quote) { word += c; i++ }
        else quote = ''
        i++
      } else if (ps && ((c === '=' && next !== '=') || ('+-*/%'.includes(c) && next === '=') ||
          (c === '?' && line.startsWith('??=', i))) &&
          psVariable.test(start < 0 ? words.at(-1)?.value : word)) {
        // Normalize assignment operators only after a variable. The RHS
        // begins a new command position even with no surrounding spaces.
        finish()
        const op = c === '=' ? '=' : c === '?' ? '??=' : c + '='
        words.push({ value: '=', raw: op, start: i })
        i += op.length
      } else if (c === '"' || (c === "'" && shell !== 'cmd')) {
        if (cmdOptions && /^\/[ck]$/i.test(word)) finish() // attached /C"..."
        if (start < 0) start = i
        quote = c
        i++
      } else if (c === '#' && start < 0 && shell !== 'cmd') {
        while (i < line.length && !/[\r\n]/.test(line[i])) i++
      } else if ((c === '<' || c === '>') && next === '(') {
        // Process substitution. The group opens at the next character.
        finish()
        i++
      } else if (c === '<' || c === '>' || (c === '&' && next === '>')) {
        if (/^(?:\d+|\*)$/.test(word) && word === line.slice(start, i)) {
          word = ''
          start = -1
        }
        finish()
        redirect = /^(?:&>>?|<<<|<<-?|[<>]&|>>|>\||<>|[<>])/.exec(line.slice(i))[0]
        i += redirect.length
      } else if ('&|\r\n'.includes(c) || (c === ';' && shell !== 'cmd') ||
          (c === '(' && (!cmd || (start < 0 && (!words.length || /^@?(?:if|else)$/i.test(words[0].value))))) ||
          (c === ')' && shell !== 'cmd') ||
          (ps && (c === '{' || c === '}'))) {
        finish()
        const pipe = c === '|' && next !== '|'
        const isolated = pipeline || pipe || (c === '&' && next !== '&' && !ps && !cmd)
        if (words.length) {
          const current = fallback ?? (isolated ? { ...scope } : scope)
          // In "cd dir || exit; run", the fallback sees the old directory
          // while subsequent commands run in dir after a successful cd.
          fallback = c === '|' && next === '|' ? { ...current } : undefined
          yield { words, scope: current }
        }
        pipeline = pipe
        cmdOptions = false
        cmdPayloadIndex = -1
        words = []
        redirect = ''
        i++
        if ((c === '&' || c === '|') && next === c) {
          i++
        } else if (c === '(' || (ps && c === '{')) {
          yield scan(c === '(' ? ')' : '}', { ...scope })
          i++
        } else if (c === '\n' && heredocs.length) {
          for (const { delimiter, tabs, expand } of heredocs) {
            const body = i
            while (i < line.length) {
              const from = i
              while (i < line.length && line[i] !== '\n') i++
              const text = line.slice(from, i++).replace(/\r$/, '')
              if ((tabs ? text.replace(/^\t+/, '') : text) !== delimiter) continue
              if (expand) {
                const resume = i
                i = body
                yield scan('', { ...scope }, from)
                i = resume
              }
              break
            }
          }
          heredocs.length = 0
        }
      } else if (/\s/.test(c)) {
        finish()
        i++
      } else {
        if (start < 0) start = i
        word += c
        i++
      }
    }
    if (bodyEnd !== undefined) return
    finish()
    if (words.length) yield { words, scope: fallback ?? scope }
  }
  // Scan nested groups and substitutions before resuming the enclosing word.
  // A stack of iterators keeps nesting off the JS call stack.
  const scans = [scan('', { cwd })]
  while (scans.length) {
    const { value, done } = scans.at(-1).next()
    if (done) scans.pop()
    else if (value.words) yield value
    else scans.push(value)
  }
}

const prefixes = new Set(['!', '{', 'if', 'then', 'elif', 'else', 'while', 'until', 'do', '.', 'source'])
const wrappers = new Set(['command', 'builtin', 'exec', 'noglob', 'nocorrect', 'xargs', 'nohup', 'time', 'timeout', 'nice', 'sudo', 'call', 'env'])
const optionValues = {
  env: /^(?:-[ua]|--unset|--argv0)$/,
  timeout: /^(?:-[ks]|--kill-after|--signal)$/,
  sudo: /^(?:-[ugphtCrDT]|--user|--group|--prompt|--host|--chdir|--command-timeout)$/,
  nice: /^(?:-n|--adjustment)$/,
  time: /^(?:-[fo]|--format|--output)$/,
  xargs: /^(?:-[0oprtx]*[aEdIJLnPRSs]|--arg-file|--delimiter|--max-args|--max-chars|--max-procs|--process-slot-var)$/,
  exec: /^-a$/
}
const interpreters = /^(?:node(?:js)?|bun|deno|pythonw?(?:\d+(?:\.\d+)?)?|py|ruby|perl|php)$/
const unixShell = /^(?:sh|bash|zsh|dash|ksh)$/
const powershell = /^(?:pwsh|powershell)$/
const psOption = /^-(?:ExecutionPolicy|ep|WindowStyle|InputFormat|OutputFormat|WorkingDirectory)$/i
// These operands are data. In contrast, preload and loader modules below
// execute before the main script and must themselves be checked.
const nodeValues = new Set([
  '-C', '--conditions', '--env-file', '--env-file-if-exists', '--input-type',
  '--experimental-default-type', '--experimental-specifier-resolution',
  '--max-old-space-size', '--max-semi-space-size', '--stack-trace-limit',
  '--max-http-header-size', '--dns-result-order', '--unhandled-rejections',
  '--title', '--icu-data-dir', '--openssl-config', '--inspect-port', '--watch-path',
  '--redirect-warnings', '--diagnostic-dir', '--report-directory', '--report-filename',
  '--test-concurrency', '--test-name-pattern', '--test-skip-pattern', '--test-reporter',
  '--test-reporter-destination', '--test-shard', '--test-timeout'
])
const denoValues = /^(?:-c|--config|--import-map|--conditions|--lock|--cert|--location|--v8-flags)$/

function literalPath(value, cwd) {
  if (!value) return
  const path = value.replaceAll('\\', '/')
  const base = cwd && !/^(?:[a-z]:\/|\/|~\/|\$|%)/i.test(path) ? cwd.replaceAll('\\', '/') + '/' : ''
  return posix.normalize(base + path)
}

function scriptPath(value, cwd) {
  if (!value) return false
  return /(?:^|[\\/])shell-runner\.js$/i.test(value) || PLUGIN_DIR_RE.test(literalPath(value, cwd))
}

function changeDirectory(scope, name, args, i) {
  if (/^(?:--|-[LP]|\/d|-LiteralPath|-Path)$/i.test(args[i])) i++
  if (name === 'pop-location' || name === 'popd') {
    if (!scope.stack) return
    scope.cwd = scope.stack.cwd
    scope.stack = scope.stack.previous
    return
  }
  if (name === 'push-location' || name === 'pushd') {
    scope.stack = { cwd: scope.cwd, previous: scope.stack }
    if (!args[i]) return
  }
  scope.cwd = literalPath(args[i], scope.cwd)
}

// CMD IF consumes a predicate before the executable. Keep both operands
// (including a path named gh.cmd) out of the command position.
function conditionalHead(args, i) {
  if (/^\/i$/i.test(args[i])) i++
  if (/^not$/i.test(args[i])) i++
  if (/^(?:exist|defined|errorlevel|cmdextversion)$/i.test(args[i])) return i + 2
  if (args[i]?.includes('==')) return i + (args[i].endsWith('==') ? 2 : 1)
  if (/^(?:==|equ|neq|lss|leq|gtr|geq)$/i.test(args[i + 1])) return i + 3
  if (args[i + 1]?.startsWith('==')) return i + 2
}

// Inspect only executable positions. A script's arguments and the targets of
// inspection commands such as "command -v" must not disable wrapping.
function commandHead({ words, scope }, line, extra, nested, shell) {
  const args = words.map(w => w.value)
  let i = 0
  while (i < args.length) {
    const token = args[i++].replace(/^@/, '')
    if (/^if$/i.test(token)) {
      const head = conditionalHead(args, i)
      if (head !== undefined) { i = head; continue }
    }
    if (shell === 'ps' && /^return$/i.test(token)) {
      if (/^["']/.test(words[i]?.raw)) return false
      continue
    }
    if (shell === 'ps' && psType.test(token) && psVariable.test(args[i])) continue
    if (prefixes.has(token) || (shell === 'cmd' && /^else$/i.test(token))) continue
    if (account.test(token)) return true
    if (psVariable.test(token) && args[i] === '=') {
      if (/\$(?:env:AGY_ACCOUNT|\{env:AGY_ACCOUNT\})$/i.test(token)) return true
      if (/^["']/.test(words[i + 1]?.raw)) return false
      i++
      continue
    }
    if (assignment.test(token)) continue
    if (skipName(token, extra) || scriptPath(token, /[\\/]/.test(token) ? scope.cwd : undefined)) return true
    // An extensionless relative Windows path (bin\gh) can also look like
    // a POSIX escape. Consider both spellings only at the executable position.
    const raw = words[i - 1].raw
    if (raw.includes('\\') && skipName(raw, extra)) return true
    const name = normalizeCommandName(token)
    if (directoryCommand.test(name)) {
      changeDirectory(scope, name, args, i)
      return false
    }
    if (/^(?:export|local|readonly|typeset|declare)$/.test(name)) {
      return args.slice(i).some(arg => account.test(arg))
    }
    if (name === 'set') {
      if (/^\/[ap]$/i.test(args[i])) i++
      return account.test(args[i]) || (/^AGY_ACCOUNT$/i.test(args[i]) && args[i + 1]?.startsWith('=') === true)
    }
    if (wrappers.has(name)) {
      // env affects only the command it launches, never the next segment.
      if (name === 'env') scope = { ...scope }
      while (args[i]?.startsWith('-')) {
        const flag = args[i++]
        if (flag === '--') break
        if (name === 'command' && /^-[pVv]*[vV]/.test(flag)) return false
        if (name === 'env' && /^(?:-C|--chdir(?:=|$))/.test(flag)) {
          const path = flag === '-C' || flag === '--chdir' ? args[i++] : flag.replace(/^(?:-C|--chdir=)/, '')
          scope.cwd = literalPath(path, scope.cwd)
          continue
        }
        if (name === 'env' && /^(?:-S|--split-string(?:=|$))/.test(flag)) {
          const split = flag.replace(/^(?:-S|--split-string=?)/, '') || args[i++]
          return nested(['env', split, ...words.slice(i).map(w => w.raw)].join(' '), 'sh', scope.cwd)
        }
        if (optionValues[name]?.test(flag)) i++
      }
      if (name === 'timeout') i++ // DURATION precedes the executable.
      continue
    }
    if (name === 'cmd') {
      while (i < args.length && args[i].startsWith('/')) {
        const flag = args[i++]
        if (!/^\/[ck]/i.test(flag)) continue
        // /c and /k take the raw remainder. Only a single payload word can
        // have enclosing quotes. In "exe" ... "arg" the pairs are separate.
        const last = words.at(-1)
        let body = line.slice(words[i - 1].start + 2, last.start + last.raw.length).trim()
        if (body === last.raw && /^["']/.test(body) && body.endsWith(body[0])) {
          // A lone path may need its quotes to keep spaces in directory names.
          const lonePath = /^"[^"\s\\/]*[\\/](?:[^"]*[\\/])?[^"\s\\/]+"$/
          if (!lonePath.test(body)) body = body.slice(1, -1).replaceAll('\x60"', '"')
        }
        return nested(body, 'cmd', scope.cwd)
      }
      return false
    }
    return scriptCommand(name, args, i, nested, scope.cwd)
  }
  return false
}

function scriptCommand(name, args, i, nested, cwd) {
  const ps = powershell.test(name)
  const sh = unixShell.test(name)
  if (!ps && !sh && !interpreters.test(name)) return false
  const node = name === 'node' || name === 'nodejs'
  let denoRun = false
  while (i < args.length) {
    const arg = args[i++]
    if (arg === '--' || (ps && /^-(?:f|file)$/i.test(arg))) return scriptPath(args[i], cwd)
    if (name === 'deno' && !denoRun && arg === 'run') {
      denoRun = true
      continue
    }
    if (!arg.startsWith('-')) return scriptPath(arg, cwd)
    if (ps) {
      if (/^-(?:c|command)$/i.test(arg)) return nested(args.slice(i).join(' '), 'ps', cwd)
      if (psOption.test(arg)) i++
    } else if (sh) {
      if (/^-[a-z]*c[a-z]*$/i.test(arg)) return nested(args[i], 'sh', cwd)
      if (arg === '-o' || arg === '-O') i++
    } else {
      if (name === 'deno' && arg === '--env-file') {
        // A bare --env-file uses the default .env and leaves the script next.
        if (/\.env$/i.test(args[i])) i++
        continue
      }
      if ((node && nodeValues.has(arg)) || (name === 'deno' && denoValues.test(arg))) {
        i++
        continue
      }
      if (/^(?:-e|-c|-m|-p|--print|--eval)(?:=|$)/.test(arg)) return false
      if (/^(?:-r|--require|--import|--loader|--experimental-loader)(?:=|$)/.test(arg)) {
        const file = arg.includes('=') ? arg.slice(arg.indexOf('=') + 1) : args[i++]
        if (scriptPath(file, cwd)) return true
      } else if (arg === '-W' || arg === '-X') i++
    }
  }
  return false
}

function shouldSkipWrap(command, env = process.env, cwd) {
  if (typeof command !== 'string' || !command) return false
  const extra = extraSkipNames(env)
  // Bound re-parsing of nested -c payloads. Leave excessively complex input to the host.
  function inspect(line, shell, dir, depth = 0, budget = { remaining: command.length * 12 }) {
    if (!line) return false
    budget.remaining -= line.length
    if (depth >= 12 || budget.remaining < 0) return true
    const nested = (body, mode, cwd) => inspect(body, mode, cwd, depth + 1, budget)
    for (const segment of splitSegments(line, shell, dir, depth === 0)) {
      if (commandHead(segment, line, extra, nested, shell)) return true
    }
    return false
  }
  // The host does not identify the outer shell. Check both grammars independently.
  // Explicit nested -c payloads still use only the named shell.
  return inspect(command, 'sh', cwd) || inspect(command, 'ps', cwd)
}

function commandPlan(input, env = process.env) {
  const args = input.toolCall?.args
  const command = args?.CommandLine
  // Read tracking needs the bypass decision even when a wrapper cannot fit.
  if (typeof command !== 'string' || !command.trim() || command.includes('\0')) return
  const base = input.cwd || input.workspacePaths?.[0] || process.cwd()
  const dir = args.Cwd || args.WorkingDirectory || '.'
  if (typeof base !== 'string' || !isAbsolute(base) || typeof dir !== 'string') return
  const cwd = resolve(base, dir)
  return { command, cwd, bypass: shouldSkipWrap(command, env, cwd) }
}

function wrap(input, dataDir, env = process.env, plan = commandPlan(input, env)) {
  const { id, name, args } = input.toolCall || {}
  if (!plan || plan.bypass || name !== 'run_command' || !id || args?.IsDaemon === true) return {}
  const { command, cwd } = plan
  if (command.length > (win ? 8000 : 120000)) return {}
  if (trivial.test(command.trim()) && !/[;&|<>\n$()]|\x60|\s-(?:\w*v|[-]verbose)/.test(command)) return {}
  const config = { dataDir, conversationId: input.conversationId, call: id, cwd, modelName: input.modelName,
    hookPolicy: policyEnv(env) }
  // The outer shell must never evaluate substitutions in the original command.
  if (win) config.command = command
  const arg = Buffer.from(JSON.stringify(config)).toString('base64url')
  const CommandLine = win ? 'node "' + __filename + '" ' + arg :
    [process.execPath, __filename, arg, command].map(quote).join(' ')
  if (Buffer.byteLength(CommandLine) > (win ? 8000 : 120000)) return {}
  return { decision: 'allow', overwrite: { CommandLine } }
}

const diagnostic = /\b(?:err(?:ors?)?|fail(?:ed|ures?|ing)?|warn(?:ings?)?|fatal|panic|exception|traceback|not ok|denied|assertion|timeout)\b|[a-z](?:Error|Exception)\b|^\s*at /i

function clip(row, start, end) {
  if (/[\uDC00-\uDFFF]/.test(row[start])) start++
  if (/[\uDC00-\uDFFF]/.test(row[end])) end--
  return row.slice(start, end)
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
    if (lines <= 3) head.push(prefix + clip(row, 0, 128))
    if (notes.length < 12) {
      const pos = row.search(diagnostic)
      if (pos >= 0) notes.push(prefix + clip(row, Math.max(0, pos - 44), pos + 116))
    }
    tail.push(prefix + clip(row, Math.max(0, row.length - 128), row.length))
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
  const stdin = process.env.AGY_LIVE_COMPACT_STDIN_IGNORE === '1' ? 'ignore' : 'inherit'
  const options = { cwd, stdio: [stdin, 'pipe', 'pipe'] }
  if (win) return spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], options)
  const shell = process.platform === 'darwin' && fs.existsSync('/bin/zsh') ? '/bin/zsh' : '/bin/sh'
  return spawn(shell, ['-c', command], options)
}

function milliseconds(value, fallback, max = 0x7fffffff) {
  const ms = Number(value)
  return Number.isSafeInteger(ms) && ms > 0 ? Math.min(ms, max) : fallback
}

async function run(config) {
  const { dataDir, conversationId: id, call, command, cwd } = config
  const grace = milliseconds(process.env.AGY_LIVE_COMPACT_CLOSE_GRACE_MS, 750, 3000)
  const streamAfter = milliseconds(process.env.AGY_LIVE_COMPACT_STREAM_AFTER_MS, 0)
  let child, pendingSignal, streamTimer, result
  let size = 0, chunks = []
  const blocked = new Set()
  const drainThrough = new Map()
  let exited = false, closeTimer
  function withinTail(stream) {
    return stream.bytesRead < drainThrough.get(stream)
  }
  function forward(out, data) {
    if (out.write(data)) return
    const stream = out === process.stdout ? child.stdout : child.stderr
    if (exited || stream.destroyed) return
    // Node can resume child pipes on exit, even during an existing drain.
    stream.pause()
    if (blocked.has(stream)) return
    blocked.add(stream)
    out.once('drain', () => {
      blocked.delete(stream)
      stream.resume()
    })
  }
  function flush() {
    // Once either channel streams, neither may return to capture or be archived.
    if (!chunks) return
    const buffered = chunks
    chunks = null
    for (const [out, data] of buffered) forward(out, data)
  }
  function closePipe(pipe) {
    pipe.unref?.()
    pipe.destroy()
  }
  function capture(stream, out) {
    stream.on('data', data => {
      if (exited && !withinTail(stream)) {
        // Even a fast consumer must not keep a background writer alive.
        // Only this pipe exhausted its allowance. Keep draining its sibling.
        const extra = stream.bytesRead - drainThrough.get(stream)
        flush()
        if (extra < data.length) forward(out, data.subarray(0, data.length - extra))
        closePipe(stream)
        return
      }
      size += data.length
      if (chunks && size <= RECORD) {
        chunks.push([out, data])
        return
      }
      flush()
      forward(out, data)
    })
  }
  const forwards = new Map()
  try {
    const signals = ['SIGINT', 'SIGTERM', 'SIGHUP']
    if (!win) signals.push('SIGQUIT')
    for (const name of signals) {
      const fn = () => {
        flush()
        if (!child) pendingSignal ??= name
        else if (!exited) child.kill(name)
      }
      process.on(name, fn)
      forwards.set(name, fn)
    }
    child = launch(command, cwd)
    capture(child.stdout, process.stdout)
    capture(child.stderr, process.stderr)
    if (streamAfter && chunks) streamTimer = setTimeout(flush, streamAfter)
    result = await new Promise((resolve, reject) => {
      child.once('error', reject)
      child.once('close', (...args) => resolve(args))
      child.once('exit', (status, reason) => {
        exited = true
        clearTimeout(streamTimer)
        if (reason) flush()
        // Drain the foreground tail even under backpressure. The deadline
        // never renews, and each pipe can read at most 256 KiB more.
        for (const pipe of [child.stdout, child.stderr]) {
          drainThrough.set(pipe, pipe.bytesRead + 256 * 1024)
          pipe.resume()
        }
        closeTimer = setTimeout(() => {
          if (!chunks || reason) flush()
          closePipe(child.stdout)
          closePipe(child.stderr)
          resolve([status, reason])
        }, grace)
      })
      if (pendingSignal) child.kill(pendingSignal)
    })
  } finally {
    clearTimeout(streamTimer)
    clearTimeout(closeTimer)
    for (const [name, fn] of forwards) process.off(name, fn)
  }
  const [code, signal] = result
  process.exitCode = code ?? (128 + (constants.signals[signal] || 0))
  let root
  try {
    root = dataRoot(dataDir)
    const env = config.hookPolicy ?? process.env
    if (process.exitCode) recordRead(root, id, call, false)
    if (!signal && chunks && Math.ceil(size / 4) > MIN_INGRESS) {
      const s = load(root, id)
      if (s.latestModel === 'unknown') s.latestModel = config.modelName
      const pureRead = code === 0 && size <= 12000 && isPureRead(command)
      const data = mayOffload(s, { tokens: Math.ceil(size / 4), pureRead, exitCode: code }, env)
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
            }, env)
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
module.exports = { commandPlan, wrap, shouldSkipWrap, structured, preview, run }
