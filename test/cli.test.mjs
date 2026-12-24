import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { join } from 'node:path'
import { run, fixture, node, win } from './support.mjs'
import { paths } from '../src/manager.js'
import { json } from '../src/storage.js'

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

test('pack dry run contains only runtime files and package documentation', () => {
  const pkg = json('package.json')
  assert.deepEqual(pkg.dependencies || {}, {})
  const p = run(win ? 'npm.cmd' : 'npm', ['pack', '--dry-run', '--json'], { shell: win })
  assert.equal(p.status, 0, p.stderr)
  const [pack] = JSON.parse(p.stdout)
  assert.equal(pack.id, 'agy-live-compact@0.2.0')
  assert.deepEqual(pack.files.map(f => f.path).sort(), [...paths, 'package.json', 'CHANGELOG.md', 'README.en.md'].sort())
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
