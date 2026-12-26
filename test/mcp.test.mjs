import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { join } from 'node:path'
import { fixture, node, run } from './support.mjs'
import { archive, makeTarget, RECORD } from '../src/shadow.js'
import { digest } from '../src/storage.js'
import { readable, recoverBody } from '../src/structure-view.js'

const uri = 'ui://live-compact/dashboard.html'
const mimeType = 'text/html;profile=mcp-app'
const ctx = 'live_compact_context', pane = 'live_compact_dashboard', app = 'live_compact_app_inspect'
const call = (name, args, conversationId) => ['tools/call', { name, arguments: args, _meta: { conversationId } }]
function rpc(f, ...requests) {
  const input = requests.map(([method, params], id) => JSON.stringify({ jsonrpc: '2.0', id, method, params })).join('\n')
  const p = run(node, ['src/mcp-server.js', '--data-dir', f.root], { input: input + '\n', env: f.env })
  assert.equal(p.status, 0, p.stderr)
  assert.equal(p.stderr, '')
  const responses = p.stdout.trim().split('\n').map(line => JSON.parse(line))
  assert.equal(responses.length, requests.length)
  return responses.map(({ jsonrpc, id, result, error }, i) => {
    assert.equal(id, i)
    assert.equal(jsonrpc, '2.0')
    assert.ifError(error)
    return result
  })
}
function store(f, body, id = f.input.conversationId) {
  const target = makeTarget()
  archive(f.root, id, target, Buffer.from(body), { lines: 3, commandCue: 'cat', savedTokens: 300, savedBytes: 1200 })
  return target
}

test('stdio discovery, typed resource, exact pane visibility and empty launch', t => {
  const f = fixture(t)
  const [init, resources, read, list, dashboard] = rpc(f,
    ['initialize', { protocolVersion: '2025-06-18' }], ['resources/list'],
    ['resources/read', { uri }], ['tools/list'], call(pane, {}))
  assert.deepEqual(init.capabilities, { tools: {}, resources: {} })
  assert.equal(init.protocolVersion, '2025-06-18')
  assert.equal(init.serverInfo.version, '0.2.3')
  assert.deepEqual(resources.resources, [{ uri, mimeType, name: 'Live Compact Dashboard',
    _meta: { ui: { prefersBorder: false } } }])
  assert.deepEqual(read.contents, [{ uri, mimeType, text: fs.readFileSync('src/ui/dashboard.html', 'utf8') }])
  assert.deepEqual(list.tools.map(x => x.name), [ctx, pane, app])
  const [model, ui, hidden] = list.tools
  assert.deepEqual(model._meta.ui.visibility, ['model'])
  assert.equal(ui.inputSchema.required, undefined)
  assert.deepEqual(ui._meta, { ui: { resourceUri: uri, visibility: ['model', 'app'] },
    'com.google.antigravity/ui': { entrypoints: ['aux_pane', 'global'].map(type => ({ type, title: 'Live Compact' })) } })
  assert.deepEqual(hidden._meta, { ui: { visibility: ['app'] } })
  assert.equal(dashboard.content[0].text.split('\n').length, 2)
  assert.equal(dashboard.structuredContent.activeSession.conversationId, null)
})

test('MCP exposes descriptive fields and accepts exact pointers without schema patterns', t => {
  const f = fixture(t)
  const [listed] = rpc(f, ['tools/list'])
  const schema = listed.tools.find(tool => tool.name === ctx).inputSchema
  assert.ok(Object.values(schema.properties).every(field => field.description))
  assert.ok(!JSON.stringify(schema).includes('"pattern"'))
  assert.match(schema.properties.target.description, /ingress:.*#L10-L50.*checkpoint/)
  assert.match(schema.properties.query.description, /literal.*regex/)
  assert.match(schema.properties.charOffset.description, /nextCharOffset/)
  assert.equal(schema.properties.limit.maximum, 400)
  for (const action of ['disable', 'enable']) assert.ok(schema.properties.action.enum.includes(action))
})

test('120-line default, 400-line ranges, explicit limits and resumed pages count once per turn', t => {
  const f = fixture(t)
  f.hook('SessionStart')
  const target = store(f, 'needle\n'.repeat(501))
  const read = options => call(ctx, { action: 'read', target, ...options })
  const [first, last, range, invalid, find, badFind] = rpc(f,
    read(), read({ offset: 121, limit: 400 }), read({ target: target + '#L2-L501' }),
    read({ limit: 401 }), call(ctx, { action: 'find', target, query: 'needle', offset: 100 }),
    call(ctx, { action: 'find', query: 'needle', limit: 201 }))
  assert.equal(first.structuredContent.lines.length, 120)
  assert.equal(first.structuredContent.nextLine, 121)
  assert.equal(last.structuredContent.lines.length, 381)
  assert.equal(last.structuredContent.nextLine, undefined)
  assert.equal(range.structuredContent.lines.length, 400)
  assert.equal(range.structuredContent.nextLine, 402)
  assert.ok(invalid.isError && badFind.isError)
  assert.equal(find.structuredContent.hits[0].line, 100)
  assert.equal(f.state().recallHits, 1)
  assert.equal(f.state().estimators.archiveMisses, 1)
  const other = store(f, 'needle')
  rpc(f, call(ctx, { action: 'find', query: 'needle', limit: 200 }))
  assert.deepEqual(f.state().recentReads, [target, other])
  f.hook('PreInvocation', { invocationNum: 0 })
  rpc(f, read())
  assert.equal(f.state().recallHits, 3)
  assert.equal(f.state().estimators.archiveMisses, 3)
})

test('checkpoint aliases share feedback while directory views, empty pages and failed lookups are neutral', t => {
  const f = fixture(t)
  f.hook('SessionStart')
  const target = store(f, 'one')
  const [saved, , empty, past, missing, invalid] = rpc(f,
    call(ctx, { action: 'checkpoint', summary: 'keep' }), call(pane),
    call(ctx, { action: 'find', query: 'absent' }), call(ctx, { action: 'read', target, offset: 99 }),
    call(ctx, { action: 'read', target: 'ingress:' + '0'.repeat(32) }),
    call(ctx, { action: 'read', target: 'checkpoint:' + '0'.repeat(32) }))
  assert.deepEqual(empty.structuredContent.hits, [])
  assert.deepEqual(past.structuredContent.lines, [])
  assert.ok(missing.isError && invalid.isError)
  assert.equal(f.state().estimators.archiveMisses, 0)
  assert.equal(f.state().recallHits, 0)
  rpc(f, call(ctx, { action: 'checkpoint' }), call(ctx, { action: 'read', target: 'checkpoint' }),
    call(ctx, { action: 'read', target: saved.structuredContent.target }))
  assert.equal(f.state().estimators.archiveMisses, 1)
  assert.deepEqual(f.state().recentReads, [saved.structuredContent.target])
})

test('long Unicode pages preserve surrogate pairs within and between lines', t => {
  const f = fixture(t)
  f.hook('SessionStart')
  const prefix = 'x'.repeat(23999)
  for (const newline of ['', '\n']) {
    const target = store(f, prefix + newline + '😀end')
    const [page] = rpc(f, call(ctx, { action: 'read', target }))
    const { lines, nextLine, nextCharOffset } = page.structuredContent
    assert.deepEqual(lines, [{ line: 1, text: prefix }])
    assert.equal(nextLine, newline ? 2 : 1)
    assert.equal(nextCharOffset, newline ? undefined : 23999)
    const [tail] = rpc(f, call(ctx, { action: 'read', target, offset: nextLine, charOffset: nextCharOffset }))
    assert.equal(tail.structuredContent.lines[0].text, '😀end')
  }
})

test('a failed multi-archive search commits no feedback even after a match', t => {
  const f = fixture(t)
  f.hook('SessionStart')
  const broken = store(f, 'old')
  const dir = join(f.root, 'shadow', 'v3', digest(f.input.conversationId))
  const meta = join(dir, broken.slice(8) + '.meta.json')
  fs.writeFileSync(meta, JSON.stringify({ ...JSON.parse(fs.readFileSync(meta)), createdAt: 1 }))
  fs.writeFileSync(join(dir, broken.slice(8) + '.txt'), 'bad')
  store(f, 'needle')
  const [failed] = rpc(f, call(ctx, { action: 'find', query: 'needle' }))
  assert.ok(failed.isError)
  assert.equal(f.state().recallHits, 0)
  assert.equal(f.state().estimators.archiveMisses, 0)
})

test('active session, ranged and continued reads, structured save, isolated app actions', t => {
  const f = fixture(t)
  f.hook('SessionStart')
  const target = store(f, 'one\ntwo\nthree\n' + 'Z'.repeat(28000))
  const checkpoint = { action: 'checkpoint', summary: 'Verified', files: ['a'], next: ['b'],
    constraints: ['stay offline'], decisions: ['yes'], archives: [target] }
  const [range, slice, long, saved, anchor, find, regex, overview, denied, dash] = rpc(f,
    call(ctx, { action: 'read', target: target + '#L2-L3' }),
    call(app, { action: 'read', target, offset: 2, limit: 1, charOffset: 1 }),
    call(ctx, { action: 'read', target, offset: 4 }), call(ctx, checkpoint), call(ctx, { action: 'checkpoint' }),
    call(ctx, { action: 'find', query: 'three' }), call(app, { action: 'find', query: '/TWO/i' }),
    call(app, { action: 'overview' }), call(app, checkpoint), call(pane))
  assert.deepEqual(range.structuredContent.lines, [{ line: 2, text: 'two' }, { line: 3, text: 'three' }])
  assert.equal(slice.structuredContent.lines[0].text, 'wo')
  assert.equal(long.structuredContent.nextCharOffset, 24000)
  const [tail] = rpc(f, call(ctx, { action: 'read', target,
    offset: long.structuredContent.nextLine, charOffset: long.structuredContent.nextCharOffset }))
  assert.equal(tail.structuredContent.lines[0].text, 'Z'.repeat(4000))
  assert.equal(saved.structuredContent.target, anchor.structuredContent.target)
  assert.deepEqual(anchor.structuredContent.archives, [target])
  assert.equal(find.structuredContent.hits[0].line, 3)
  assert.equal(regex.structuredContent.hits[0].line, 2)
  assert.equal(overview.structuredContent.activeSession.recallHits, 1)
  assert.equal(overview.structuredContent.archives[0].target, target)
  assert.ok(denied.isError)
  assert.deepEqual(dash.structuredContent, overview.structuredContent)
  assert.ok(!dash.content[0].text.includes(target))
})

test('explicit > metadata > environment > active, only exact pointers cross sessions', t => {
  const f = fixture(t)
  f.hook('SessionStart')
  f.env.ANTIGRAVITY_CONVERSATION_ID = 'env'
  const target = store(f, 'only-there\n', 'prior')
  const [explicit, meta, env, cross, other, invalid, traversal, partial] = rpc(f,
    call(ctx, { action: 'stats', conversationId: 'prior' }, 'meta'),
    call(ctx, { action: 'stats' }, 'meta'), call(ctx, { action: 'stats' }),
    call(ctx, { action: 'read', target }), call(ctx, { action: 'find', query: 'only-there' }),
    call(ctx, { action: 'read', target: '../../outside' }),
    call(ctx, { action: 'stats', conversationId: '../bad' }),
    call(ctx, { action: 'find', target: target.slice(0, 20), query: 'only' }))
  assert.deepEqual([explicit, meta, env].map(r => r.structuredContent.conversationId), ['prior', 'meta', 'env'])
  assert.equal(cross.structuredContent.lines[0].text, 'only-there')
  assert.deepEqual(other.structuredContent.hits, [])
  for (const err of [invalid, traversal, partial]) assert.ok(err.isError)
  const file = join(f.root, 'shadow', 'v3', digest('prior'), target.slice(8) + '.txt')
  fs.writeFileSync(file, 'tampered!!\n')
  assert.match(rpc(f, call(ctx, { action: 'read', target }))[0].content[0].text, /Integrity/)
  fs.unlinkSync(file)
  fs.linkSync(join(f.root, 'active-session.json'), file)
  assert.ok(rpc(f, call(ctx, { action: 'read', target }))[0].isError)
})

test('pathological regex times out at 250 ms and server remains usable', t => {
  const f = fixture(t)
  f.hook('SessionStart')
  store(f, 'a'.repeat(30000) + '!')
  const start = performance.now()
  const [fail, next] = rpc(f, call(ctx, { action: 'find', query: '/^(a+)+$/' }), call(ctx, { action: 'stats' }))
  assert.match(fail.content[0].text, /timed out/)
  assert.equal(next.structuredContent.archivedOutputs, 1)
  assert.ok(performance.now() - start < 2500)
})

test('exact cross-session pointers follow the reader’s turn without training the archive owner', t => {
  const f = fixture(t)
  f.hook('SessionStart')
  const target = store(f, 'old\ndata', 'prior')
  const read = call(ctx, { action: 'read', target: target + '#L1' })
  const find = call(ctx, { action: 'find', target, query: 'data' })
  rpc(f, read, find)
  assert.equal(f.state().recallHits, 1)
  f.hook('PreInvocation', { invocationNum: 0 })
  const [, , owner] = rpc(f, find, read, call(ctx, { action: 'stats' }, 'prior'))
  assert.equal(f.state().recallHits, 2)
  assert.equal(owner.structuredContent.recallHits, 0)
})

test('scan cap at 64 MiB and single entry cap at 8 MiB', t => {
  const f = fixture(t)
  f.hook('SessionStart')
  assert.throws(() => store(f, Buffer.alloc(RECORD + 1)), /budget/)
  store(f, 'oldest')
  for (let i = 0; i < 8; i++) store(f, Buffer.alloc(RECORD, 97))
  const [result] = rpc(f, call(ctx, { action: 'find', query: 'oldest' }))
  assert.deepEqual(result.structuredContent, { hits: [], truncated: true, scannedBytes: 64 << 20 })
})

test('reversible layout and continuation with lossless numbers, Unicode and original spacing', t => {
  const f = fixture(t)
  f.hook('SessionStart')
  const body = ' {"number": 99071992547409931,"v":["' + '😀'.repeat(1250) + '",2e+8]}\n'
  for (const text of [body, '@@json-layout []\n{"x":3}', '@@continued 2\nabc', '汉'.repeat(5000), '[false,null,{},[]]']) {
    assert.equal(recoverBody(readable(text)), text)
  }
  const target = store(f, body)
  const [view, raw] = rpc(f, call(ctx, { action: 'read', target, readable: true }),
    call(ctx, { action: 'read', target, readable: false }))
  const joinLines = result => result.structuredContent.lines.map(x => x.text).join('\n') +
    (result.structuredContent.trailingNewline ? '\n' : '')
  assert.match(joinLines(view), /^@@json-layout .*\n[\s\S]+@@continued /)
  assert.equal(recoverBody(joinLines(view)), body)
  assert.equal(joinLines(raw), body)
})

test('MCP configuration, frozen recall, narrowing defaults and strict input validation', t => {
  const f = fixture(t)
  f.hook('SessionStart')
  const target = store(f, 'entry\n'.repeat(28))
  const find = { action: 'find', target, query: 'entry' }
  const configure = options => ({ action: 'configure', ...options })
  const results = rpc(f, call(ctx, { action: 'checkpoint', summary: 'retained' }),
    call(ctx, configure({ frozen: true, preset: 'vnext' })), call(ctx, find), call(ctx, { ...find, limit: 20 }),
    call(app, configure({ preset: 'paper-v1' })), call(app, find), call(ctx, { action: 'checkpoint' }),
    call(app, configure({ preset: 'experimental' })), call(ctx, find),
    call(app, { action: 'read', target, limit: 1 }), call(ctx, configure({ frozen: false })),
    call(ctx, configure({ frozen: 'false' })), call(app, configure({ preset: 'other' })), call(ctx, configure({})))
  const [, frozen, latest, explicit, paper, noHint, checkpoint, exp, withHint, raw, resumed] =
    results.map(r => r.structuredContent)
  assert.equal(frozen.preset, 'latest')
  assert.equal(frozen.frozen, true)
  assert.equal(latest.hits.length, 20)
  assert.match(latest.narrowingHint, /offset 21/)
  assert.equal(explicit.narrowingHint, undefined)
  assert.equal(paper.preset, 'paper-v1')
  assert.equal(noHint.narrowingHint, undefined)
  assert.equal(checkpoint.summary, 'retained')
  assert.equal(exp.frozen, true)
  assert.match(withHint.narrowingHint, /Narrow/)
  assert.equal(raw.lines[0].text, 'entry')
  assert.equal(resumed.frozen, false)
  assert.ok(results.slice(-3).every(r => r.isError))
})

test('session disable persists across MCP processes, preserves recall, and is independent of freeze', t => {
  const f = fixture(t)
  const [unbound] = rpc(f, call(ctx, { action: 'disable' }))
  assert.ok(unbound.isError)
  f.hook('SessionStart')
  const target = store(f, 'readable')
  const [paused, repeated] = rpc(f, call(ctx, { action: 'disable' }), call(app, { action: 'disable' }))
  assert.ok(paused.structuredContent.disabled && repeated.structuredContent.disabled)
  assert.equal(archive(f.root, f.input.conversationId, makeTarget(), Buffer.from('skip'), {}), false)
  const [stats, other, read, find, enabled] = rpc(f,
    call(ctx, { action: 'stats' }), call(ctx, { action: 'stats' }, 'other'),
    call(ctx, { action: 'read', target }), call(ctx, { action: 'find', query: 'readable' }),
    call(app, { action: 'enable' }))
  assert.equal(stats.structuredContent.disabled, true)
  assert.equal(other.structuredContent.disabled, false)
  assert.equal(read.structuredContent.lines[0].text, 'readable')
  assert.equal(find.structuredContent.hits[0].target, target)
  assert.equal(enabled.structuredContent.disabled, false)
  const [, , resumed] = rpc(f, call(ctx, { action: 'configure', frozen: true, preset: 'experimental' }),
    call(app, { action: 'disable' }), call(ctx, { action: 'enable' }))
  assert.equal(resumed.structuredContent.frozen, true)
  assert.equal(resumed.structuredContent.disabled, false)
  assert.equal(resumed.structuredContent.preset, 'experimental')
})
