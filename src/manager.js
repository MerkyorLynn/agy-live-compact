'use strict'
const fs = require('node:fs')
const { join, resolve, dirname, relative, sep, isAbsolute } = require('node:path')
const { spawnSync } = require('node:child_process')
const { createHash, randomUUID } = require('node:crypto')
const { dataRoot, withDataRoot, privateDirectory, readFile, locked, json, implicitSession, errorMessage } = require('./storage')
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
    'penro-read-targets', 'structure-view', 'json-preview', 'external-mcp', 'receipts', 'telemetry', 'shell-runner',
    'hook-cli', 'hook-pipe', 'context', 'mcp-server', 'manager'].map(n => 'src/' + n + '.js'),
  ...['app.js', 'dashboard.html', 'theme.css', 'template.html'].map(n => 'src/ui/' + n)
]
const events = ['SessionStart', 'PreToolUse', 'PostToolUse', 'PreInvocation', 'Stop']
const launcher = './bin/run-node.sh ./src/hook-cli.js'
const placeholder = '${PLUGIN_DATA}'
function layout(platform, data, matcher = '*') {
  const win = platform === 'win32'
  let command = win ? 'node ./src/hook-cli.js' : launcher
  if (data) command += ' ' + Buffer.from(data).toString('base64url')
  const handler = { type: 'command', command }
  const hooks = { 'live-compact': Object.fromEntries(events.map(event =>
    [event, event.endsWith('ToolUse') ? [{ matcher, hooks: [handler] }] : [handler]])) }
  const args = ['${PLUGIN_ROOT}/src/mcp-server.js', '--data-dir', data || placeholder]
  if (!win) args.unshift('${PLUGIN_ROOT}/bin/run-node.sh')
  const mcp = { mcpServers: { 'live-compact': { command: win ? 'node' : '/bin/sh', args } } }
  return { hooks, mcp }
}

const priorReleases = [
  {
    matcher: 'run_command',
    digests: {
      'LICENSE': '99ac8ebcc4f41a90', 'LICENSE-PENRO': 'eaaa06edd7de98ea', 'NOTICE': '133bc371b6331a14',
      'README.md': '83c16ba8b9fb6b86', 'assets/logo.svg': '1456f5396ec38f15',
      'bin/agy-live-compact.js': '26c96ff54b6d089f', 'bin/run-node.sh': '0ed4a0714d4f1145',
      'plugin.json': '2afc39c3c3a78d51', 'rules/AGENTS.md': '14fed1b5d75760f8',
      'skills/live-compact/SKILL.md': '4f358ab026eec941', 'src/context.js': '89fbb9a8a5d4cc65',
      'src/hook-cli.js': '157651089c624426', 'src/hook-pipe.js': 'd9d3d1fb5a73d044',
      'src/manager.js': '3d2f508a812f28bc', 'src/mcp-server.js': '6f9edcf29d4ff299',
      'src/penro-policy.js': 'ec1dd20df7f75e60', 'src/receipts.js': '8bdfd67c74de77ae',
      'src/shadow.js': '7a1690eaf65fc9ac', 'src/shell-runner.js': 'f89311668e4a9b7f',
      'src/storage.js': '068b8c3d81aabd3c', 'src/telemetry.js': 'cdd560697d9cac15',
      'src/ui/app.js': '53c2c54deae0e7c0', 'src/ui/dashboard.html': '10cd59e0c75d5f1a',
      'src/ui/template.html': '770ce51f92d65511', 'src/ui/theme.css': '2e179c3cfda8d34c'
    }
  },
  {
    matcher: '*',
    digests: {
      'LICENSE': '99ac8ebcc4f41a90', 'LICENSE-PENRO': 'eaaa06edd7de98ea', 'NOTICE': '78035cbec001ff04',
      'README.md': '6d15e09001bf30b7', 'assets/logo.svg': '1456f5396ec38f15',
      'bin/agy-live-compact.js': 'cb95a40a9d761951', 'bin/run-node.sh': '0ed4a0714d4f1145',
      'plugin.json': 'bf328c4e9882f627', 'rules/AGENTS.md': '14fed1b5d75760f8',
      'skills/live-compact/SKILL.md': '4f358ab026eec941', 'src/context.js': '556b2259f14a45f6',
      'src/external-mcp.js': 'e31f159a2a43861c', 'src/hook-cli.js': 'c3ff6c5c56eec7dd',
      'src/hook-pipe.js': 'd9d3d1fb5a73d044', 'src/manager.js': '71b1ce3de1dc8c4f',
      'src/mcp-server.js': 'ff2257830d3dd04a', 'src/penro-estimators.js': 'd505309cc52c3b7f',
      'src/penro-policy.js': 'd3f6bb0eda0bbff8', 'src/penro-rates.js': '1e8bd008160135df',
      'src/penro-read-targets.js': '20f235309f6137b9', 'src/receipts.js': '8bdfd67c74de77ae',
      'src/shadow.js': '1c0f8452f2e80fca', 'src/shell-runner.js': 'd3eddf0d3d41c3f8',
      'src/storage.js': '3392b6b384c54237', 'src/structure-view.js': '305d70eca1691905',
      'src/telemetry.js': 'cdd560697d9cac15', 'src/ui/app.js': '7d811c31115bd76d',
      'src/ui/dashboard.html': '8ff85a07a898aae5', 'src/ui/template.html': '9b5404e332f8ac60',
      'src/ui/theme.css': '03afb9e2ba81d2b3'
    }
  }
]

// v0.2.1 changed just the manifest and installer in the installed tree.
// Accept the release tag and the subsequent benchmark README from main.
for (const readme of ['6d15e09001bf30b7', 'd6980a6076f3b3b2']) {
  priorReleases.push({
    matcher: '*',
    digests: { ...priorReleases[1].digests, 'plugin.json': 'a0c123e21715dfa8',
      'src/manager.js': '5231a12322cea993', 'README.md': readme }
  })
}

// v0.2.2 (f313fdc) and the benchmark README on main (b802957 through a9b5d4e).
const v022Digests = {
  'LICENSE': '99ac8ebcc4f41a90', 'LICENSE-PENRO': 'eaaa06edd7de98ea', 'NOTICE': '74a5a9033900eef2',
  'assets/logo.svg': '1456f5396ec38f15',
  'bin/agy-live-compact.js': 'cb95a40a9d761951', 'bin/run-node.sh': '0ed4a0714d4f1145',
  'plugin.json': '35586a1d4ca0ee69', 'rules/AGENTS.md': '14fed1b5d75760f8',
  'skills/live-compact/SKILL.md': '4f358ab026eec941', 'src/context.js': '435c1b6ac8244f66',
  'src/external-mcp.js': 'f043ca9d9345601e', 'src/hook-cli.js': '04a14477c651e4c6',
  'src/hook-pipe.js': 'd9d3d1fb5a73d044', 'src/manager.js': 'df021655cd879f32',
  'src/mcp-server.js': '32ce1c1c5a2f54ec', 'src/penro-estimators.js': 'fde42bfe75f28f48',
  'src/penro-policy.js': '2ebb299bb6f49c71', 'src/penro-rates.js': '727aac2156daee37',
  'src/penro-read-targets.js': 'cedb2234a4722c8e', 'src/receipts.js': '8bdfd67c74de77ae',
  'src/shadow.js': 'f1174a9c4a3e25ac', 'src/shell-runner.js': '5b9086f726f09203',
  'src/storage.js': '163fa818ab335859', 'src/structure-view.js': '305d70eca1691905',
  'src/telemetry.js': 'cdd560697d9cac15', 'src/ui/app.js': '5c4909f7860861aa',
  'src/ui/dashboard.html': 'e8cd4f3617c64dc6', 'src/ui/template.html': '177ba1cfecc6e13a',
  'src/ui/theme.css': '727e5fae840af326'
}
for (const readme of ['35d2c4d328e11f9e', '219e0f183e0ef8d2']) {
  priorReleases.push({ matcher: '*', digests: { ...v022Digests, 'README.md': readme } })
}

// v0.2.3 (e677487) and its benchmark README on main (f16baf9).
for (const readme of ['128ce15ae3d2d7ff', '514f2889e4da3f22']) {
  priorReleases.push({
    matcher: '*',
    digests: { ...v022Digests, 'README.md': readme, 'NOTICE': 'c7d8ff831c00bff1',
      'plugin.json': '1c4c2b31a78eb905', 'bin/run-node.sh': '7affa7e2dfcd3c0b',
      'src/shell-runner.js': 'e03051f7e88580f9', 'src/hook-cli.js': '198e615a84f525d9',
      'src/hook-pipe.js': '2fdeaf2d940cc173', 'src/manager.js': '3e843442b01ea120',
      'src/ui/dashboard.html': 'b6e2de06e5d27e3c' }
  })
}

// v0.2.4 (ae1bea3) and the benchmark READMEs on main (26ce6b9 and 1a90c3f).
const v024Digests = {
  'LICENSE': '99ac8ebcc4f41a90', 'LICENSE-PENRO': 'eaaa06edd7de98ea', 'NOTICE': '06fe967c6d57668c',
  'assets/logo.svg': '1456f5396ec38f15',
  'bin/agy-live-compact.js': 'cb95a40a9d761951', 'bin/run-node.sh': 'ac6357c025daf519',
  'plugin.json': '498663248191d8eb', 'rules/AGENTS.md': '936e623201c5c2cd',
  'skills/live-compact/SKILL.md': 'bc7cfcec49757023', 'src/context.js': 'da609c5964dec8ef',
  'src/external-mcp.js': '3c7a8729b15b153a', 'src/hook-cli.js': 'cdf05c5e62cb770a',
  'src/hook-pipe.js': '85daef9787284d69', 'src/manager.js': '8c1a3e94405968e7',
  'src/mcp-server.js': '646b8bb0e211f474', 'src/penro-estimators.js': 'de50a2614c3dc806',
  'src/penro-policy.js': '307868ba9df88be4', 'src/penro-rates.js': 'a7bd4c715a846dd7',
  'src/penro-read-targets.js': 'cedb2234a4722c8e', 'src/receipts.js': '1bf44c9802d217f0',
  'src/shadow.js': '4a67c48156388a60', 'src/shell-runner.js': 'f7cb08fd4b4865af',
  'src/storage.js': '2ad23e4c1f80506d', 'src/structure-view.js': '305d70eca1691905',
  'src/telemetry.js': '05902b11dc97a080', 'src/ui/app.js': 'be9cb1f309946229',
  'src/ui/dashboard.html': 'b423cc1bc096d3ed', 'src/ui/template.html': 'b21cff4bc39c1594',
  'src/ui/theme.css': '727e5fae840af326'
}
for (const readme of ['459eff57c94b76ae', 'ffab28af3a93d439', 'beba823a3e88eadf']) {
  priorReleases.push({ matcher: '*', digests: { ...v024Digests, 'README.md': readme } })
}

// The Native 1M README on main (48c64f0) also shipped a new installer.
priorReleases.push({
  matcher: '*',
  digests: { ...v024Digests, 'README.md': 'fcaaa6a910f321d1', 'src/manager.js': '9a7c063d91f5fe8b' }
})

// v0.2.5 (1e0dca9) added the verbatim JSON preview module.
const v025 = {
  matcher: '*',
  digests: { ...v024Digests, 'README.md': 'ae24ed299000d229', 'NOTICE': 'e026a59f26504f74',
    'plugin.json': 'd674d357ba2b0b97', 'bin/agy-live-compact.js': '5d9aa1dd8bbce7b6',
    'src/context.js': '96c795f896dd257b', 'src/external-mcp.js': '9d283b39134bc752',
    'src/hook-cli.js': '6ddf3a216a0035ae', 'src/json-preview.js': '3cf58fa9573fb061',
    'src/manager.js': '464dbc6fc292b7da', 'src/mcp-server.js': '39954d90cd7448d6',
    'src/shell-runner.js': 'eb396cf60fc10c0e', 'src/storage.js': '0a9e973284440cfa',
    'src/ui/app.js': '251ee8b14b5f07bd', 'src/ui/dashboard.html': 'e6227a7aeb42cb1f' }
}
priorReleases.push(v025)

// v0.3.0 (0bd1c50) and the benchmark READMEs on main (b5aec46 and c5b5021).
for (const readme of ['df4f7143f12116bc', 'cdec2be4b0bd5416', '07fac8f77dcd5b87']) {
  priorReleases.push({
    matcher: '*',
    digests: { ...v025.digests, 'README.md': readme, 'NOTICE': 'bf59cd6f0a984677',
      'plugin.json': '7d3ff5a743559df8', 'bin/run-node.sh': '5be747df0abb786d',
      'src/context.js': '151a808f2ff2f7ea', 'src/external-mcp.js': 'e7a071082ffb4724',
      'src/hook-cli.js': 'e827b9274fb69b9d', 'src/hook-pipe.js': '33fb50390facd561',
      'src/manager.js': '1c41b24ef00d4f0e', 'src/penro-estimators.js': 'e50ab7c5f7df634a',
      'src/penro-policy.js': '1cc81f6de4e918d2', 'src/penro-rates.js': 'c0c9c5297151a5dd',
      'src/storage.js': '42d5d217de0ba721', 'src/telemetry.js': 'bcd6a66e52ea19a5',
      'src/ui/app.js': '5c840d34ca0afed4', 'src/ui/dashboard.html': '077c9c90ba80a6fb' }
  })
}

// v0.3.1 (e9194ec) and the reordered README on main (e927abb).
const v030 = priorReleases.at(-1)
for (const readme of ['e4a0254adb83e764', 'ca5d4a4a5b71fa1c']) {
  priorReleases.push({
    matcher: '*',
    digests: { ...v030.digests, 'README.md': readme, 'NOTICE': '1dcb145b1347ead0',
      'plugin.json': '6ede0a03a45bd668', 'src/manager.js': '2e9988563fdad60d',
      'src/storage.js': '2b0865b5a4dfdc97', 'src/ui/dashboard.html': '6b7f11bcdcf5e0fa' }
  })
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
      if (sub.isDirectory() && [...entries.keys()].some(p => p.startsWith(key + '/'))) {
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
function verifyPrior(dir, data) {
  safeFolder(dir)
  for (const rel of priorReleases) {
    const keys = new Set(['hooks.json', 'mcp_config.json', ...Object.keys(rel.digests)])
    try {
      const seen = []
      const walk = (base, prefix) => {
        for (const sub of fs.readdirSync(base, { withFileTypes: true })) {
          const key = prefix + sub.name
          if (sub.isDirectory() && [...keys].some(p => p.startsWith(key + '/'))) {
            walk(join(base, sub.name), key + '/')
          } else if (!sub.isFile() || !keys.has(key)) throw Error('Unexpected plugin file')
          else seen.push(key)
        }
      }
      walk(dir, '')
      if (seen.length !== keys.size) continue
      const spec = layout(process.platform, data, rel.matcher)
      if (!same(json(join(dir, 'hooks.json')), spec.hooks)) continue
      if (!same(json(join(dir, 'mcp_config.json')), spec.mcp)) continue
      let ok = true
      for (const [path, prefix] of Object.entries(rel.digests)) {
        const digest = createHash('sha256').update(readFile(join(dir, path))).digest('hex').slice(0, 16)
        if (digest !== prefix) { ok = false; break }
      }
      if (ok) {
        if (process.platform !== 'win32') fs.accessSync(join(dir, 'bin/run-node.sh'), fs.constants.X_OK)
        return true
      }
    } catch {}
  }
  return false
}
function installedData(dir) {
  if (!fs.existsSync(dir)) return
  safeFolder(dir)
  const value = json(join(dir, 'mcp_config.json')).mcpServers['live-compact'].args.at(-1)
  if (value === placeholder) return
  if (!isAbsolute(value)) throw Error('Invalid data path')
  return value
}
// Prior installers used a UUID for the retired tree and a six-character
// mkdtemp suffix for staging. Never promote an unverified staged copy.
function interruptedUpgrade(parent) {
  const prefix = '.' + name + '-'
  const retired = fs.readdirSync(parent).filter(entry => entry.startsWith(prefix) &&
    /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(entry.slice(prefix.length)))
  if (retired.length > 1) throw Error('Ambiguous retired plugin directories')
  if (retired.length) return join(parent, retired[0])
}

// Return true for the current bundle, false for a verified prior release.
function verifyInstallation(dir, data, entries = bundle(data)) {
  try {
    verify(dir, entries)
    return true
  } catch (error) {
    if (!verifyPrior(dir, data)) throw error
    return false
  }
}

function discardInstallation(dir) {
  // A crash during recursive removal must not leave a recoverable name.
  const removed = join(dirname(dir), '.' + name + '-removed-' + randomUUID())
  fs.renameSync(dir, removed)
  fs.rmSync(removed, { recursive: true })
}

function manage(config, data, remove = false) {
  const parent = join(config, 'plugins')
  const dest = join(parent, name)
  if (!fs.existsSync(parent) && remove) return { changed: false }
  fs.mkdirSync(parent, { recursive: true, mode: 0o700 })
  safeFolder(parent)
  return locked(parent, () => {
    const live = fs.lstatSync(dest, { throwIfNoEntry: false })
    const retired = interruptedUpgrade(parent)
    const prior = live ? dest : retired
    const effectiveData = data ?? (prior ? installedData(prior) : undefined)
    if (!remove && effectiveData) {
      const rel = relative(dest, effectiveData)
      if (!rel.startsWith('..' + sep) && !isAbsolute(rel)) throw Error('Keep data outside the plugin')
    }
    const entries = bundle(effectiveData)
    const currentMatch = prior && verifyInstallation(prior, effectiveData, entries)
    // After promotion the live binding wins. Validate the old tree against
    // its own binding before removing it, even on a no-op retry or uninstall.
    if (live && retired) {
      verifyInstallation(retired, installedData(retired))
      discardInstallation(retired)
    }
    if (remove) {
      if (prior) discardInstallation(prior)
      return { changed: !!prior, dataPreserved: true }
    }
    // Before promotion, restore the verified prior tree under the same lock.
    if (!live && retired) fs.renameSync(retired, dest)
    if (currentMatch) return { changed: !!retired, plugin: dest }
    if (effectiveData || process.env.PLUGIN_DATA) vaultRoot(dataRoot(effectiveData))
    const temp = fs.mkdtempSync(join(parent, '.' + name + '-'))
    try {
      for (const [path, bytes] of entries) {
        const target = join(temp, path)
        fs.mkdirSync(dirname(target), { recursive: true })
        fs.writeFileSync(target, bytes, { flag: 'wx', mode: path.startsWith('bin/') ? 0o755 : 0o644 })
      }
      verify(temp, entries)
      if (prior) {
        const backup = join(parent, '.' + name + '-' + randomUUID())
        fs.renameSync(dest, backup)
        try {
          fs.renameSync(temp, dest)
        } catch (error) {
          fs.renameSync(backup, dest)
          throw error
        }
        discardInstallation(backup)
        return { changed: true, upgraded: true, plugin: dest }
      }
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
    checks.privateShadow = [join(root, 'shadow'), vault].every(path => privateDirectory(path))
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
    return { ok: false, checks, error: errorMessage(error) }
  }
  return { ok: Object.values(checks).every(Boolean), checks }
}
function report(config, data, settings) {
  const dir = join(config, 'plugins', name)
  return withDataRoot(data || installedData(dir), { readOnly: !settings }, root => {
    const id = process.env.ANTIGRAVITY_CONVERSATION_ID || implicitSession(root, settings ? 'configure' : 'overview')
    if (settings) {
      if (!id) throw Error('No active session')
      return context(root, id, { action: 'configure', ...settings })
    }
    return overview(root, id)
  })
}

module.exports = { manage, doctor, report, layout, paths }
