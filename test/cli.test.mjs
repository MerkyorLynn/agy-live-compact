import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { join } from 'node:path'
import { run, fixture, node, win } from './support.mjs'
import { manage, paths, layout } from '../src/manager.js'
import { directory, json, load, sessions } from '../src/storage.js'
import { reply } from '../src/mcp-server.js'

const priorPaths = paths.filter(path => path !== 'src/json-preview.js')

const v03Revisions = ['v0.3.0', 'b5aec4671faf58ab77e154f34f1f9726b76fe36b', 'c5b5021703276bcaf59f5c2355c67564373600da',
  'v0.3.1', 'e927abb4284c01fec9b6e9bd7c1e0839e8dfc46d']

function writePriorBundle(plugin, revision) {
  for (const path of revision === 'v0.2.5' || v03Revisions.includes(revision) ? paths : priorPaths) {
    const target = join(plugin, path)
    fs.mkdirSync(join(target, '..'), { recursive: true })
    const bytes = run('git', ['show', revision + ':' + path], { encoding: 'buffer' })
    assert.equal(bytes.status, 0)
    fs.writeFileSync(target, bytes.stdout, { mode: path.startsWith('bin/') ? 0o755 : 0o644 })
  }
}

function setup(t) {
  const { base, env, root } = fixture(t)
  const config = join(base, 'config')
  fs.mkdirSync(config)
  const untouched = join(config, 'config.json')
  fs.writeFileSync(untouched, '{"keep":true}')
  const plugin = join(config, 'plugins', 'agy-live-compact')
  const invoke = (action, ...args) =>
    run(node, ['bin/agy-live-compact.js', action, '--config-dir', config, ...args], { env })
  function cli(...args) {
    const p = invoke(...args)
    assert.equal(p.status, 0, p.stderr + p.stdout)
    return JSON.parse(p.stdout)
  }
  return { env, plugin, untouched, root, invoke, cli }
}

test('isolated lifecycle, installed command, doctor reads bundled MCP resource, preserves data', t => {
  const { env, plugin, untouched, root, cli } = setup(t)
  const data = join(root, 'custom space')
  assert.equal(cli('install', '--data-dir', data).changed, true)
  assert.equal(cli('install', '--data-dir', data).changed, false)
  const files = fs.readdirSync(plugin, { recursive: true, withFileTypes: true })
    .filter(e => !e.isDirectory()).map(e => join(e.parentPath, e.name))
  assert.deepEqual(files.sort(), paths.map(path => join(plugin, path)).sort())
  const command = json(join(plugin, 'hooks.json'))['live-compact'].SessionStart[0].command
  const input = JSON.stringify({ hookEventName: 'SessionStart', conversationId: 'installed' })
  const proc = run(command, [], { cwd: plugin, input, shell: true, env })
  assert.equal(proc.status, 0, proc.stderr)
  assert.deepEqual(JSON.parse(proc.stdout), {})
  assert.equal(cli('stats').activeSession.conversationId, 'installed')
  assert.ok(cli('doctor').ok)
  assert.equal(cli('uninstall').changed, true)
  assert.equal(cli('uninstall').changed, false)
  assert.ok(fs.existsSync(join(data, 'active-session.json')))
  assert.ok(!fs.existsSync(plugin))
  assert.equal(fs.readFileSync(untouched, 'utf8'), '{"keep":true}')
})

test('unmodified native bundle works, unsafe replacement and uninstall rejected', t => {
  const { plugin, cli, invoke, root } = setup(t)
  cli('install')
  if (!win) assert.deepEqual(json(join(plugin, 'hooks.json')), json('hooks.json'))
  assert.ok(cli('doctor').ok)
  if (!win) {
    const path = join(root, 'shadow')
    fs.chmodSync(path, 0o755)
    assert.equal(invoke('doctor').status, 1)
    fs.chmodSync(path, 0o700)
  }
  fs.writeFileSync(join(plugin, 'hooks.json'), '{}')
  assert.equal(invoke('doctor').status, 1)
  assert.equal(invoke('install').status, 1)
  assert.equal(invoke('uninstall').status, 1)
  assert.ok(fs.existsSync(plugin))
})

test('GUI launcher resolves newest NVM Node on a minimal PATH', { skip: win }, t => {
  const { base, env } = fixture(t)
  const folder = join(base, '.nvm', 'versions', 'node', 'v22.0.0', 'bin')
  fs.mkdirSync(folder, { recursive: true })
  fs.symlinkSync(node, join(folder, 'node'))
  const p = run('./bin/run-node.sh', ['-p', 'process.versions.node'], {
    env: { ...env, PATH: '/usr/bin:/bin', HOME: base }
  })
  assert.equal(p.status, 0)
  assert.ok(Number(p.stdout.split('.')[0]) >= 22)
})

test('pack dry run contains only runtime files and package documentation', t => {
  const pkg = json('package.json')
  assert.deepEqual(pkg.dependencies || {}, {})
  const { base, env } = fixture(t)
  env.npm_config_cache = join(base, 'npm-cache')
  const p = run(win ? 'npm.cmd' : 'npm', ['pack', '--dry-run', '--json'], { shell: win, env })
  assert.equal(p.status, 0, p.stderr)
  const [pack] = JSON.parse(p.stdout)
  assert.equal(pack.id, 'agy-live-compact@0.3.2')
  assert.equal(json('plugin.json').version, pkg.version)
  assert.equal(fs.readFileSync('NOTICE', 'utf8').split('\n')[0], pkg.name + ' ' + pkg.version)
  for (const file of ['README.md', 'README.en.md', 'CHANGELOG.md']) {
    const text = fs.readFileSync(file, 'utf8')
    assert.ok(text.includes(file === 'CHANGELOG.md' ? '## [' + pkg.version + ']' : '· v' + pkg.version + ' ·'), file)
    assert.ok(text.includes('AGY_LIVE_COMPACT_SKIP_COMMANDS'), file)
  }
  const lock = json('package-lock.json')
  assert.equal(lock.version, pkg.version)
  assert.equal(lock.packages[''].version, pkg.version)
  assert.deepEqual(pack.files.map(f => f.path).sort(), [...paths, 'package.json', 'CHANGELOG.md', 'README.en.md'].sort())
})

test('v0.3.2 documentation, plugin, package and generated dashboard stay synchronized', () => {
  const version = '0.3.2'
  for (const file of ['package.json', 'package-lock.json', 'plugin.json']) {
    assert.equal(json(file).version, version)
  }
  for (const file of ['README.md', 'README.en.md']) {
    const text = fs.readFileSync(file, 'utf8')
    assert.match(text, /^## (?:Install|安装与检查) v0\.3\.2$/m)
    assert.doesNotMatch(text, /(?:\/(?:Users|home|private|tmp)\/|\b[A-Z]:[\\/]|~\/|file:\/\/|\.gemini\/)/i)
    assert.match(text, /100,000/)
  }
  assert.match(fs.readFileSync('CHANGELOG.md', 'utf8'), /^# Changelog\s+## \[0\.3\.2\]/)
  assert.match(fs.readFileSync('src/ui/dashboard.html', 'utf8'), /"0\.3\.2"/)
})

test('session CLI presets, aliases and freeze survive fresh processes and keep config untouched', t => {
  const { cli, invoke, env, untouched } = setup(t)
  assert.equal(invoke('freeze').status, 1)
  env.ANTIGRAVITY_CONVERSATION_ID = 'alpha'
  env.PENRO_PRESET = 'paper-v1'
  assert.equal(cli('preset').preset, 'paper-v1')
  env.AGY_LIVE_COMPACT_PRESET = 'experimental'
  assert.equal(cli('preset').preset, 'experimental')
  assert.equal(cli('preset', 'vnext').preset, 'latest')
  assert.equal(cli('freeze').frozen, true)
  for (const preset of ['latest', 'paper-v1', 'experimental']) {
    assert.equal(cli('preset', preset).preset, preset)
    assert.equal(cli('stats').activeSession.frozen, true)
  }
  assert.equal(invoke('preset', 'invalid').status, 1)
  assert.equal(cli('unfreeze').frozen, false)
  assert.equal(cli('stats').activeSession.preset, 'experimental')
  env.ANTIGRAVITY_CONVERSATION_ID = 'beta'
  assert.equal(cli('preset').frozen, false)
  assert.equal(fs.readFileSync(untouched, 'utf8'), '{"keep":true}')
})

test('seamless atomic upgrade from unmodified v0.1.0 release preserves custom data dir and rejects tampering', t => {
  const { plugin, cli, invoke, root } = setup(t)
  const data = join(root, 'upgrade-data')
  const v010Paths = priorPaths.filter(p => !['src/external-mcp.js', 'src/penro-estimators.js', 'src/penro-rates.js', 'src/penro-read-targets.js', 'src/structure-view.js'].includes(p))
  for (const rel of v010Paths) {
    const out = run('git', ['show', `v0.1.0:${rel}`])
    if (out.status !== 0) { t.skip('v0.1.0 tag not present in shallow checkout'); return }
  }
  fs.mkdirSync(plugin, { recursive: true })
  for (const rel of v010Paths) {
    const target = join(plugin, rel)
    fs.mkdirSync(join(target, '..'), { recursive: true })
    const raw = run('git', ['show', `v0.1.0:${rel}`], { encoding: 'buffer' }).stdout
    fs.writeFileSync(target, raw, { mode: rel.startsWith('bin/') ? 0o755 : 0o644 })
  }
  const { hooks, mcp } = layout(process.platform, data, 'run_command')
  fs.writeFileSync(join(plugin, 'hooks.json'), JSON.stringify(hooks, null, 2) + '\n')
  fs.writeFileSync(join(plugin, 'mcp_config.json'), JSON.stringify(mcp, null, 2) + '\n')
  const res = cli('install')
  assert.equal(res.changed, true)
  assert.equal(res.upgraded, true)
  assert.equal(json(join(plugin, 'plugin.json')).version, '0.3.2')
  assert.equal(json(join(plugin, 'mcp_config.json')).mcpServers['live-compact'].args.at(-1), data)
  assert.ok(cli('doctor').ok)
  assert.equal(invoke('doctor').status, 0)
})

for (const revision of ['v0.2.1', 'v0.2.2', 'a9b5d4eee128e867f145fdea552a87c7ac360e8c',
  'v0.2.3', 'f16baf92db9546bf3e922677044d2de4f88961f8',
  'v0.2.4', '26ce6b93c351104030d6ed80008a130fdae471b1', '1a90c3f1ee41ff955db9b8d0f3d8d78d3b324841',
  '48c64f01f6ea0f1d5aa5714c8cfd1bb5f0fba6e2', 'v0.2.5', ...v03Revisions]) {
  test('verified upgrade from ' + revision + ' rejects changes and preserves the vault', t => {
    const { plugin, cli, invoke, root } = setup(t)
    const tagged = run('git', ['rev-parse', '--verify', revision + '^{commit}'])
    if (tagged.status !== 0) return t.skip(revision + ' not present in shallow checkout')
    if (revision === 'v0.2.4') assert.equal(tagged.stdout.trim(), 'ae1bea3015f66428da77493cc6d24f752a39a74c')
    if (revision === 'v0.2.5') assert.equal(tagged.stdout.trim(), '1e0dca943f9622bf2118c1b41dda7205ebc67638')
    if (revision === 'v0.3.0') assert.equal(tagged.stdout.trim(), '0bd1c50052ebb66ea6b3c04ae75c1ea853167eb1')
    if (revision === 'v0.3.1') assert.equal(tagged.stdout.trim(), 'e9194ecc9d8756b4baa928a14741efa1fc97631a')
    const data = join(root, 'prior vault')
    const { hooks, mcp } = layout(process.platform, data)
    writePriorBundle(plugin, revision)
    fs.mkdirSync(data)
    fs.writeFileSync(join(data, 'keep'), 'unchanged')
    fs.writeFileSync(join(plugin, 'hooks.json'), JSON.stringify(hooks, null, 2) + '\n')
    fs.writeFileSync(join(plugin, 'mcp_config.json'), JSON.stringify(mcp, null, 2) + '\n')
    for (const rel of ['src/manager.js', 'src/shell-runner.js', 'README.md']) {
      const file = join(plugin, rel)
      const original = fs.readFileSync(file)
      fs.appendFileSync(file, '\n')
      assert.equal(invoke('install').status, 1, rel)
      assert.equal(invoke('uninstall').status, 1, rel)
      assert.equal(fs.statSync(file).size, original.length + 1)
      fs.writeFileSync(file, original)
    }
    // Exercise direct removal of the prior bundle before upgrading an identical copy.
    const prior = join(root, 'prior plugin')
    fs.cpSync(plugin, prior, { recursive: true })
    assert.deepEqual(cli('uninstall'), { changed: true, dataPreserved: true })
    assert.ok(!fs.existsSync(plugin))
    fs.renameSync(prior, plugin)
    if (revision === 'v0.2.2') {
      // Fail only the staged -> live rename. The previous tree must be restored.
      const rename = fs.renameSync
      let failed = false
      const mock = t.mock.method(fs, 'renameSync', (from, to) => {
        if (!failed && to === plugin) {
          failed = true
          throw Error('simulated swap failure')
        }
        return rename(from, to)
      })
      try {
        assert.throws(() => manage(join(plugin, '../..')), /simulated swap failure/)
      } finally { mock.mock.restore() }
      assert.equal(json(join(plugin, 'plugin.json')).version, '0.2.2')
      assert.deepEqual(fs.readdirSync(join(plugin, '..')), ['agy-live-compact'])
    }
    if (revision.startsWith('48c64f0')) {
      // Terminate a separate installer exactly after dest -> retired. Leave
      // the dead lock and the new staging directory as a real crash would.
      const crash = run(node, ['-e', `
        const fs = require('node:fs')
        const rename = fs.renameSync
        fs.renameSync = (from, to) => {
          rename(from, to)
          if (from === process.argv[1]) process.exit(77)
        }
        require('./src/manager').manage(process.argv[2])
      `, plugin, join(plugin, '../..')])
      assert.equal(crash.status, 77, crash.stderr)
      assert.equal(fs.existsSync(plugin), false)
      const parent = join(plugin, '..')
      const retired = join(parent, fs.readdirSync(parent).find(n => /^\.agy-live-compact-[a-f0-9-]{36}$/.test(n)))
      const file = join(retired, 'src/manager.js')
      const original = fs.readFileSync(file)
      fs.appendFileSync(file, 'modified')
      assert.equal(invoke('install').status, 1)
      assert.equal(fs.existsSync(plugin), false)
      assert.equal(fs.existsSync(retired), true)
      fs.writeFileSync(file, original)
    }
    assert.equal(cli('install').upgraded, true)
    assert.equal(json(join(plugin, 'plugin.json')).version, '0.3.2')
    assert.deepEqual(json(join(plugin, 'mcp_config.json')), mcp)
    assert.deepEqual(json(join(plugin, 'hooks.json')), hooks)
    assert.equal(fs.readFileSync(join(data, 'keep'), 'utf8'), 'unchanged')
    assert.equal(cli('install').changed, false)
    assert.ok(cli('doctor').ok)
  })
}

test('ambiguous CLI controls require a binding while inspection remains available', t => {
  const { cli, invoke, env } = setup(t)
  for (const conversationId of ['A', 'B']) {
    const input = JSON.stringify({ hookEventName: 'PreInvocation', invocationNum: 0, conversationId })
    assert.equal(run(node, ['src/hook-cli.js'], { env, input }).status, 0)
  }
  assert.equal(cli('preset').conversationId, 'B')
  for (const args of [['freeze'], ['unfreeze'], ['preset', 'experimental']]) {
    const p = invoke(...args)
    assert.equal(p.status, 1)
    assert.match(p.stderr, /conversationId/)
  }
  env.ANTIGRAVITY_CONVERSATION_ID = 'A'
  assert.equal(cli('freeze').frozen, true)
  env.ANTIGRAVITY_CONVERSATION_ID = 'B'
  assert.equal(cli('preset').frozen, false)
})

test('session disable and enable remain credited to v0.2.2 only', () => {
  const log = fs.readFileSync('CHANGELOG.md', 'utf8')
  const sections = log.split(/^## /m).filter(section => /disable and enable/i.test(section))
  assert.equal(sections.length, 1)
  assert.match(sections[0], /^\[0\.2\.2\]/)
})

function pngEmbeds(text) {
  const images = /<img\b[^>]*?\ssrc\s*=\s*["']([^"']+)["'][^>]*>|!\[[^\]\n]*\]\(\s*([^\s)]+)\s*\)/gi
  return Array.from(text.matchAll(images), ([, html, markdown]) => html ?? markdown)
    .filter(src => /\.png$/i.test(src))
}

test('both upgrade guides describe preset provenance and retain the seven public PNG embeds', () => {
  const pngs = [
    'docs/penro-v121-parity-matrix.png',
    'docs/benchmark-agy-v030-helium-1m.png',
    'docs/benchmark-agy-v022-paper-1m.png',
    'docs/benchmark-agy-v024-275k-longds145.png',
    'docs/benchmark-agy-v022-paper-1m-275k.png',
    'docs/benchmark-agy-v021-fe-be.png',
    'docs/benchmark-agy-v021-paper-swe-longds.png'
  ]
  for (const file of ['README.md', 'README.en.md']) {
    const text = fs.readFileSync(file, 'utf8')
    assert.match(text, /v0\.2\.3.*v0\.2\.4/)
    assert.match(text, /presetSource: "session"/)
    assert.match(text, /presetSource: "environment"/)
    assert.deepEqual(pngEmbeds(text), pngs, file)
    const archive = text.match(/<details>([\s\S]*?)<\/details>/i)
    assert.ok(archive, file + ' benchmark archive')
    const hero = text.slice(0, archive.index)
    assert.doesNotMatch(hero, /275K/i, file)
    assert.deepEqual(pngEmbeds(hero), pngs.slice(0, 2), file + ' Native 1M hero')
    assert.deepEqual(pngEmbeds(archive[1]), pngs.slice(2), file + ' archived charts')
  }
  for (const png of pngs) assert.ok(fs.statSync(png).isFile(), png)
})

test('recovery rejects ambiguous backups and never treats staging as a retired bundle', t => {
  const { plugin, cli, invoke, root } = setup(t)
  const data = join(root, 'bound')
  cli('install', '--data-dir', data)
  const sibling = suffix => join(plugin, '..', '.agy-live-compact-' + suffix)
  const retired = sibling('12345678-0000-4000-8000-123456789abc')
  const other = sibling('98765432-0000-4000-8000-123456789abc')
  const staging = sibling('A1b2C3')
  fs.renameSync(plugin, retired)
  fs.mkdirSync(staging)
  fs.mkdirSync(other)
  assert.equal(invoke('install').status, 1)
  assert.ok(!fs.existsSync(plugin))
  fs.rmdirSync(other)
  assert.equal(cli('install').changed, true)
  assert.ok(!fs.existsSync(retired))
  assert.ok(fs.existsSync(staging))
  assert.equal(json(join(plugin, 'mcp_config.json')).mcpServers['live-compact'].args.at(-1), data)
  assert.equal(cli('install').changed, false)
})

for (const [method, code] of [['readdirSync', 'EACCES'], ['openSync', 'EACCES'], ['openSync', 'EPERM']]) {
  test('session ' + method + ' ' + code + ' hides host paths and SIDs from storage, CLI and MCP', t => {
    const { root, base, env } = fixture(t)
    const dir = directory(join(root, 'sessions'))
    const file = join(dir, 'one.json')
    fs.writeFileSync(file, '{"conversationId":"one"}')
    const path = method === 'readdirSync' ? dir : file
    const sid = 'S-1-5-21-101-202-303-1001'
    const message = code + ': access denied to ' + path + ' for ' + sid
    const original = fs[method]
    const fault = t.mock.method(fs, method, (target, ...args) => {
      if (target === path) throw Object.assign(Error(message), { code, path })
      return original(target, ...args)
    })
    const privateText = text => !text.includes(root) && !text.includes(sid)
    assert.throws(() => method === 'readdirSync' ? sessions(root) : load(root, 'one'),
      error => error.code === code && privateText(error.stack) && !error.path && !error.cause)
    const { result } = reply(root, JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'live_compact_dashboard' } }))
    assert.equal(result.isError, true)
    assert.equal(result.content[0].text, 'Local record unavailable')
    fault.mock.restore()

    const preload = join(base, 'deny.cjs')
    fs.writeFileSync(preload, `
      const fs = require('node:fs')
      const method = ${JSON.stringify(method)}, original = fs[method]
      fs[method] = (target, ...args) => {
        if (target === ${JSON.stringify(path)}) throw Object.assign(Error(${JSON.stringify(message)}),
          { code: ${JSON.stringify(code)}, path: target })
        return original(target, ...args)
      }
    `)
    const proc = run(node, ['--require', preload, 'bin/agy-live-compact.js', 'stats',
      '--config-dir', base, '--data-dir', root], { env })
    assert.equal(proc.status, 1)
    assert.equal(proc.stdout, '')
    assert.equal(proc.stderr.trim(), 'Local record unavailable')
  })
}

test('CLI also sanitizes filesystem errors outside session storage', t => {
  const { base, env } = fixture(t)
  const config = join(base, 'S-1-5-21-101-202-303-1001')
  fs.writeFileSync(config, 'not a directory')
  const proc = run(node, ['bin/agy-live-compact.js', 'install', '--config-dir', config], { env })
  assert.equal(proc.status, 1)
  assert.equal(proc.stderr.trim(), 'Local record unavailable')
})

test('install retry cleans the verified backup left by a crash immediately after promotion', t => {
  const { plugin, cli, root, env } = setup(t)
  const data = join(root, 'custom')
  const parent = join(plugin, '..')
  if (run('git', ['rev-parse', '--verify', 'v0.2.4^{commit}']).status !== 0) return t.skip('v0.2.4 not present')
  writePriorBundle(plugin, 'v0.2.4')
  const { hooks, mcp } = layout(process.platform, data)
  fs.writeFileSync(join(plugin, 'hooks.json'), JSON.stringify(hooks))
  fs.writeFileSync(join(plugin, 'mcp_config.json'), JSON.stringify(mcp))
  const crash = run(node, ['-e', `
    const fs = require('node:fs')
    const rename = fs.renameSync
    fs.renameSync = (from, to) => {
      rename(from, to)
      if (to === process.argv[1]) process.exit(77)
    }
    require('./src/manager').manage(process.argv[2])
  `, plugin, join(plugin, '../..')], { env })
  assert.equal(crash.status, 77, crash.stderr)
  assert.equal(json(join(plugin, 'plugin.json')).version, '0.3.2')
  const retired = join(parent, fs.readdirSync(parent).find(n => /^\.agy-live-compact-[a-f0-9-]{36}$/.test(n)))
  assert.equal(json(join(retired, 'plugin.json')).version, '0.2.4')
  cli('install')
  assert.ok(!fs.existsSync(retired))
  assert.deepEqual(json(join(plugin, 'mcp_config.json')), mcp)
  assert.equal(cli('install').changed, false)
})

test('uninstall removes verified retired bindings and fresh install uses the host default', t => {
  const { plugin, root, cli } = setup(t)
  const data = join(root, 'custom')
  const retired = join(plugin, '..', '.agy-live-compact-12345678-0000-4000-8000-123456789abc')
  cli('install', '--data-dir', data)
  fs.writeFileSync(join(data, 'keep'), 'preserved')
  fs.cpSync(plugin, retired, { recursive: true })
  assert.equal(cli('uninstall').changed, true)
  assert.ok(!fs.existsSync(plugin) && !fs.existsSync(retired))
  cli('install')
  const { hooks, mcp } = layout(process.platform)
  assert.deepEqual(json(join(plugin, 'mcp_config.json')), mcp)
  assert.deepEqual(json(join(plugin, 'hooks.json')), hooks)
  assert.equal(fs.readFileSync(join(data, 'keep'), 'utf8'), 'preserved')
})

test('cleanup verifies a leftover backup independently and never deletes modified contents', t => {
  const { plugin, cli, invoke } = setup(t)
  const retired = join(plugin, '..', '.agy-live-compact-12345678-0000-4000-8000-123456789abc')
  cli('install')
  fs.cpSync(plugin, retired, { recursive: true })
  const keep = join(retired, 'local-file')
  fs.writeFileSync(keep, 'preserved')
  for (const command of ['install', 'uninstall']) {
    assert.equal(invoke(command).status, 1)
    assert.equal(fs.readFileSync(keep, 'utf8'), 'preserved')
    assert.ok(fs.existsSync(plugin))
  }
})

test('uninstall during a pre-promotion crash discards the verified retired tree without restoring it', t => {
  const { plugin, root, cli } = setup(t)
  const retired = join(plugin, '..', '.agy-live-compact-12345678-0000-4000-8000-123456789abc')
  cli('install', '--data-dir', join(root, 'old'))
  fs.renameSync(plugin, retired)
  assert.deepEqual(cli('uninstall'), { changed: true, dataPreserved: true })
  assert.ok(!fs.existsSync(plugin) && !fs.existsSync(retired))
  cli('install')
  assert.deepEqual(json(join(plugin, 'mcp_config.json')), layout(process.platform).mcp)
})

test('a promoted plugin keeps its own binding when the retired backup used a different one', t => {
  const { plugin, root, cli } = setup(t)
  const retired = join(plugin, '..', '.agy-live-compact-12345678-0000-4000-8000-123456789abc')
  const data = join(root, 'live')
  cli('install', '--data-dir', data)
  fs.cpSync(plugin, retired, { recursive: true })
  const old = layout(process.platform, join(root, 'old'))
  fs.writeFileSync(join(retired, 'hooks.json'), JSON.stringify(old.hooks, null, 2) + '\n')
  fs.writeFileSync(join(retired, 'mcp_config.json'), JSON.stringify(old.mcp, null, 2) + '\n')
  cli('install')
  assert.ok(!fs.existsSync(retired))
  assert.deepEqual(json(join(plugin, 'mcp_config.json')), layout(process.platform, data).mcp)
})
