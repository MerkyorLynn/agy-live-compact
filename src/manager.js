'use strict'
const fs = require('node:fs')
const { join, resolve, dirname, relative, sep, isAbsolute } = require('node:path')
const { spawnSync } = require('node:child_process')
const { randomUUID } = require('node:crypto')
const { dataRoot, readFile, locked, json, active } = require('./storage')
const { vaultRoot } = require('./shadow')
const { overview, context } = require('./context')
const { uri, mimeType, tools, resource } = require('./mcp-server')
const { isDeepStrictEqual: same } = require('node:util')

const source = resolve(__dirname, '..')
const name = 'agy-live-compact'
const paths = [
  'plugin.json', 'hooks.json', 'mcp_config.json', 'assets/logo.svg', 'bin/run-node.sh',
  'bin/agy-live-compact.js', 'rules/AGENTS.md', 'skills/live-compact/SKILL.md',
  'LICENSE', 'LICENSE-PENRO', 'NOTICE', 'README.md',
  ...['storage', 'shadow', 'penro-policy', 'penro-estimators', 'penro-rates',
    'penro-read-targets', 'structure-view', 'external-mcp', 'receipts', 'telemetry', 'shell-runner',
    'hook-cli', 'hook-pipe', 'context', 'mcp-server', 'manager'].map(n => 'src/' + n + '.js'),
  ...['app.js', 'dashboard.html', 'theme.css', 'template.html'].map(n => 'src/ui/' + n)
]
const events = ['SessionStart', 'PreToolUse', 'PostToolUse', 'PreInvocation', 'Stop']
const launcher = './bin/run-node.sh ./src/hook-cli.js'
const placeholder = '${PLUGIN_DATA}'
function layout(platform, data) {
  const win = platform === 'win32'
  let command = win ? 'node ./src/hook-cli.js' : launcher
  if (data) command += ' ' + Buffer.from(data).toString('base64url')
  const handler = { type: 'command', command }
  const hooks = { 'live-compact': Object.fromEntries(events.map(event =>
    [event, event.endsWith('ToolUse') ? [{ matcher: '*', hooks: [handler] }] : [handler]])) }
  const args = ['${PLUGIN_ROOT}/src/mcp-server.js', '--data-dir', data || placeholder]
  if (!win) args.unshift('${PLUGIN_ROOT}/bin/run-node.sh')
  const mcp = { mcpServers: { 'live-compact': { command: win ? 'node' : '/bin/sh', args } } }
  return { hooks, mcp }
}

function bundle(data) {
  const entries = new Map(paths.map(path => [path, readFile(join(source, path))]))
  const { hooks, mcp } = layout(process.platform, data)
  for (const [key, spec] of [['hooks.json', hooks], ['mcp_config.json', mcp]]) {
    if (!same(JSON.parse(entries.get(key)), spec)) {
      entries.set(key, Buffer.from(JSON.stringify(spec, null, 2) + '\n'))
    }
  }
  return entries
}

function safeFolder(path) {
  if (!fs.lstatSync(path).isDirectory()) throw Error('Unsafe plugin directory')
}
function verify(dir, entries) {
  safeFolder(dir)
  const walk = (base, prefix) => {
    for (const sub of fs.readdirSync(base, { withFileTypes: true })) {
      const key = prefix + sub.name
      if (sub.isDirectory() && paths.some(p => p.startsWith(key + '/'))) {
        walk(join(base, sub.name), key + '/')
      } else if (!sub.isFile() || !entries.has(key)) throw Error('Unexpected plugin file')
    }
  }
  walk(dir, '')
  for (const [path, bytes] of entries) {
    if (!readFile(join(dir, path)).equals(bytes)) throw Error('Modified plugin file: ' + path)
  }
  if (process.platform !== 'win32') fs.accessSync(join(dir, 'bin/run-node.sh'), fs.constants.X_OK)
}
function installedData(dir) {
  if (!fs.existsSync(dir)) return
  safeFolder(dir)
  const value = json(join(dir, 'mcp_config.json')).mcpServers['live-compact'].args.at(-1)
  if (value === placeholder) return
  if (!isAbsolute(value)) throw Error('Invalid data path')
  return value
}
function manage(config, data, remove = false) {
  const parent = join(config, 'plugins')
  const dest = join(parent, name)
  if (!fs.existsSync(parent) && remove) return { changed: false }
  fs.mkdirSync(parent, { recursive: true, mode: 0o700 })
  safeFolder(parent)
  return locked(parent, () => {
    const present = fs.existsSync(dest)
    if (present) verify(dest, bundle(data ?? installedData(dest)))
    if (remove) {
      if (present) {
        const retired = join(parent, '.' + name + '-' + randomUUID())
        fs.renameSync(dest, retired)
        fs.rmSync(retired, { recursive: true })
      }
      return { changed: present, dataPreserved: true }
    }
    if (present) return { changed: false, plugin: dest }
    if (data && !relative(dest, data).startsWith('..' + sep) && !isAbsolute(relative(dest, data))) {
      throw Error('Keep data outside the plugin')
    }
    if (data || process.env.PLUGIN_DATA) vaultRoot(dataRoot(data))
    const entries = bundle(data)
    const temp = fs.mkdtempSync(join(parent, '.' + name + '-'))
    try {
      for (const [path, bytes] of entries) {
        const target = join(temp, path)
        fs.mkdirSync(dirname(target), { recursive: true })
        fs.writeFileSync(target, bytes, { flag: 'wx', mode: path.startsWith('bin/') ? 0o755 : 0o644 })
      }
      verify(temp, entries)
      fs.renameSync(temp, dest)
    } finally { fs.rmSync(temp, { force: true, recursive: true }) }
    return { changed: true, plugin: dest }
  }, '.' + name + '.lock')
}

function doctor(config, data) {
  const dir = join(config, 'plugins', name)
  const checks = { node: Number(process.versions.node.split('.')[0]) >= 22, hooks: false,
    bundle: false, privateShadow: false, mcp: false, dashboard: false }
  try {
    const override = installedData(dir)
    const spec = layout(process.platform, override)
    checks.hooks = same(json(join(dir, 'hooks.json')), spec.hooks)
    verify(dir, bundle(override))
    checks.bundle = same(json(join(dir, 'mcp_config.json')), spec.mcp)
    if (!checks.bundle || !checks.hooks) throw Error('Invalid configuration')
    if (data && override && data !== override) throw Error('Unexpected data path')
    const root = dataRoot(data || override)
    const vault = join(root, 'shadow', 'v3')
    if (!fs.existsSync(join(root, 'shadow'))) vaultRoot(root)
    checks.privateShadow = [join(root, 'shadow'), vault].every(path => {
      safeFolder(path)
      const stat = fs.lstatSync(path)
      return process.platform === 'win32' ?
        spawnSync('icacls.exe', [path, '/verify'], { timeout: 3000 }).status === 0 :
        stat.uid === process.getuid() && (stat.mode & 0o777) === 0o700
    })
    const server = spec.mcp.mcpServers['live-compact']
    const args = server.args.map(v => v === placeholder ? root : v.replace('${PLUGIN_ROOT}', () => dir))
    const methods = ['initialize', 'notifications/initialized', 'tools/list', 'resources/list', 'resources/read']
    const input = methods.map((method, i) => JSON.stringify({ jsonrpc: '2.0', id: i === 1 ? undefined : i,
      method, params: i === 4 ? { uri } : i === 0 ? { protocolVersion: '2025-06-18',
        clientInfo: { name: 'doctor', version: '1' }, capabilities: {} } : {} })).join('\n') + '\n'
    const proc = spawnSync(server.command, args, { input, timeout: 7000, encoding: 'utf8', maxBuffer: 12 * 1024 ** 2 })
    const responses = proc.stdout.trim().split('\n').map(line => JSON.parse(line))
    const [init, list, resources, read] = responses.map(r => r.result)
    checks.mcp = proc.status === 0 && same(responses.map(r => r.id), [0, 2, 3, 4]) &&
      same(init.capabilities, { tools: {}, resources: {} }) && same(list.tools, tools)
    const html = read.contents[0].text
    checks.dashboard = same(resources.resources, [resource]) && read.contents[0].uri === uri &&
      read.contents[0].mimeType === mimeType && html.includes('ui/initialize') &&
      html.includes("default-src 'none'") && html === readFile(join(source, 'src/ui/dashboard.html')).toString()
  } catch (error) {
    return { ok: false, checks, error: error.code || error.message }
  }
  return { ok: Object.values(checks).every(Boolean), checks }
}
function report(config, data, settings) {
  const dir = join(config, 'plugins', name)
  const root = dataRoot(data || installedData(dir))
  const id = process.env.ANTIGRAVITY_CONVERSATION_ID || active(root)
  if (settings) {
    if (!id) throw Error('No active session')
    return context(root, id, { action: 'configure', ...settings })
  }
  return overview(root, id)
}

module.exports = { manage, doctor, report, layout, paths }
