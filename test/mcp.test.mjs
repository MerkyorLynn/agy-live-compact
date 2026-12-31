import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { join } from 'node:path'
import { fixture, node, run, append, model } from './support.mjs'
import { archive, makeTarget, RECORD } from '../src/shadow.js'
import { active, digest, load } from '../src/storage.js'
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
  assert.equal(init.serverInfo.version, '0.3.2')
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

test('120-line default, 400-line requests and byte-limited continuations count once per turn', t => {
  const f = fixture(t)
  f.hook('SessionStart')
  const target = store(f, 'needle\n'.repeat(501))
  const read = options => call(ctx, { action: 'read', target, ...options })
  const [first, second, range, invalid, find, badFind] = rpc(f,
    read(), read({ offset: 121, limit: 400 }), read({ target: target + '#L2-L501' }),
    read({ limit: 401 }), call(ctx, { action: 'find', target, query: 'needle', offset: 100 }),
    call(ctx, { action: 'find', query: 'needle', limit: 201 }))
  assert.equal(first.structuredContent.lines.length, 120)
  assert.equal(first.structuredContent.nextLine, 121)
  for (const res of [second, range]) {
    const { lines, nextLine } = res.structuredContent
    assert.ok(lines.length > 120 && lines.length < 400)
    assert.equal(nextLine, lines.at(-1).line + 1)
    assert.ok(Buffer.byteLength(res.content[0].text, 'utf8') <= 7500)
  }
  assert.equal(range.structuredContent.lines[0].line, 2)
  const [last] = rpc(f, read({ offset: second.structuredContent.nextLine, limit: 400 }))
  assert.deepEqual([first, second, last].flatMap(r => r.structuredContent.lines),
    Array.from({ length: 501 }, (_, i) => ({ line: i + 1, text: 'needle' })))
  assert.equal(last.structuredContent.nextLine, undefined)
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
  for (const newline of ['', '\n']) {
    // Leave three bytes for the four-byte emoji after the line frame.
    const prefix = 'x'.repeat((newline ? 7323 : 7344) - 3)
    const target = store(f, prefix + newline + '😀end')
    const [page] = rpc(f, call(ctx, { action: 'read', target }))
    const { lines, nextLine, nextCharOffset } = page.structuredContent
    assert.deepEqual(lines, [{ line: 1, text: prefix }])
    assert.equal(nextLine, newline ? 2 : 1)
    assert.equal(nextCharOffset, newline ? undefined : prefix.length)
    const [tail] = rpc(f, call(ctx, { action: 'read', target, offset: nextLine, charOffset: nextCharOffset }))
    assert.equal(tail.structuredContent.lines[0].text, '😀end')
  }
})

test('read limits serialized UTF-8 bytes and keeps the maximal whole-code-point prefix', t => {
  const f = fixture(t)
  for (const unit of ['a', '汉', '😀', '\u001b"\\']) {
    const text = unit.repeat(Math.ceil(8000 / (Buffer.byteLength(JSON.stringify(unit)) - 2)))
    const target = store(f, text)
    const read = cursor => call(ctx, { action: 'read', target, ...cursor })
    const [res] = rpc(f, read())
    const { lines, nextLine, nextCharOffset } = res.structuredContent
    const head = lines[0].text
    assert.ok(Buffer.byteLength(res.content[0].text, 'utf8') <= 7500)
    assert.ok(head.isWellFormed())
    assert.equal(nextLine, 1)
    assert.equal(nextCharOffset, head.length)
    const next = String.fromCodePoint(text.codePointAt(nextCharOffset))
    assert.ok(Buffer.byteLength(JSON.stringify(head + next)) - 2 > 7344)
    const [tail] = rpc(f, read({ offset: nextLine, charOffset: nextCharOffset }))
    assert.ok(Buffer.byteLength(tail.content[0].text, 'utf8') <= 7500)
    assert.equal(head + tail.structuredContent.lines[0].text, text)
  }
})

test('a fully escaped 240-character query hit stays inline without changing the page', t => {
  const f = fixture(t)
  const target = store(f, '\u001b'.repeat(2000))
  const read = { action: 'read', target }
  const [plain, res] = rpc(f, call(ctx, read), call(ctx, { ...read, query: '\u001b' }))
  const { hit, ...page } = res.structuredContent
  assert.equal(hit.text, '\u001b'.repeat(240))
  assert.deepEqual(page, plain.structuredContent)
  assert.ok(Buffer.byteLength(res.content[0].text, 'utf8') <= 9100)
})

test('find with limit 200 resumes at the first excluded match and credits only returned archives', t => {
  const f = fixture(t)
  f.hook('SessionStart')
  const row = 'needle' + '\u001b'.repeat(154) + '\n'
  const older = store(f, row.repeat(2))
  const meta = join(f.root, 'shadow', 'v3', digest(f.input.conversationId), older.slice(8) + '.meta.json')
  fs.writeFileSync(meta, JSON.stringify({ ...JSON.parse(fs.readFileSync(meta)), createdAt: 1 }))
  const newer = store(f, row.repeat(7))
  const find = { action: 'find', query: 'needle', limit: 200 }
  const [res] = rpc(f, call(ctx, find))
  assert.ok(Buffer.byteLength(res.content[0].text, 'utf8') <= 8000)
  const { hits, truncated, narrowingHint } = res.structuredContent
  assert.ok(truncated)
  assert.deepEqual(hits.map(h => h.target), Array(7).fill(newer))
  assert.match(narrowingHint, /^7 matches returned.*offset 8\.$/)
  assert.deepEqual(f.state().recentReads, [newer])
  const [tail, , paper] = rpc(f, call(ctx, { ...find, offset: 8 }),
    call(ctx, { action: 'configure', preset: 'paper-v1' }), call(ctx, find))
  assert.deepEqual(tail.structuredContent.hits.map(h => [h.target, h.line]), [[older, 1], [older, 2]])
  assert.equal(tail.structuredContent.truncated, false)
  assert.deepEqual(paper.structuredContent.hits, hits)
  assert.equal(paper.structuredContent.narrowingHint, undefined)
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
  let page = long.structuredContent
  let body = page.lines[0].text
  assert.ok(page.nextCharOffset < 7500)
  while (page.nextLine) {
    assert.equal(page.nextLine, 4)
    assert.equal(page.nextCharOffset, body.length)
    const [tail] = rpc(f, call(ctx, { action: 'read', target,
      offset: page.nextLine, charOffset: page.nextCharOffset }))
    page = tail.structuredContent
    assert.ok(page.lines[0].text.length > 0)
    body += page.lines[0].text
  }
  assert.equal(body, 'Z'.repeat(28000))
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
  const [fail, failRead, next] = rpc(f, call(ctx, { action: 'find', query: '/^(a+)+$/' }),
    call(ctx, { action: 'read', target: f.state().recent[0].target, query: '/^(a+)+$/' }), call(ctx, { action: 'stats' }))
  assert.match(failRead.content[0].text, /timed out/)
  assert.equal(next.structuredContent.recallHits, 0)
  assert.match(fail.content[0].text, /timed out/)
  assert.equal(next.structuredContent.archivedOutputs, 1)
  assert.ok(performance.now() - start < 2500)
})

test('implicit exact read and find credit only the owner after active session drift', t => {
  const f = fixture(t)
  f.hook('SessionStart')
  const target = store(f, 'old\ndata')
  const another = store(f, 'second')
  const before = f.state()
  f.hook('SessionStart', { conversationId: 'other' })
  const unrelated = load(f.root, 'other')
  const args = { action: 'read', target: target + '#L1' }
  const toolCall = { name: ctx, id: 'read-1', args }
  f.hook('PreToolUse', { toolCall })
  assert.equal(f.state().recallHits, 0)
  const [page, found, empty, scoped] = rpc(f, call(ctx, args),
    call(ctx, { action: 'find', target: another, query: 'second' }),
    call(ctx, { action: 'find', target, query: 'absent' }),
    call(ctx, { action: 'find', query: 'second' }),
    call(app, { action: 'read', target, offset: 2 }), call(ctx, { action: 'find', target, query: 'old' }))
  f.hook('PostToolUse', { toolCall })
  assert.equal(page.structuredContent.lines[0].text, 'old')
  assert.equal(found.structuredContent.hits[0].target, another)
  assert.deepEqual(empty.structuredContent.hits, [])
  assert.ok(scoped.isError)
  assert.match(scoped.content[0].text, /conversationId/)
  const owner = f.state()
  assert.equal(owner.recallHits, 2)
  assert.equal(owner.reused, 2)
  assert.equal(owner.estimators.archiveMisses, 2)
  assert.equal(owner.offloadAlpha, before.offloadAlpha + 2)
  assert.equal(owner.offloadBeta, before.offloadBeta)
  assert.equal(owner.q, 3 / 12)
  assert.ok(owner.thresholdTokens > before.thresholdTokens)
  assert.deepEqual(owner.pendingOffloads, [])
  assert.equal(active(f.root), 'other')
  assert.deepEqual(load(f.root, 'other'), unrelated)
})

test('explicit cross-session reads settle the owner once and follow each reader’s turn', t => {
  const f = fixture(t)
  f.hook('SessionStart')
  const target = store(f, 'old\ndata', 'prior')
  f.env.ANTIGRAVITY_CONVERSATION_ID = 'env'
  const read = { action: 'read', target: target + '#L1' }
  const find = { action: 'find', target, query: 'data' }
  rpc(f, call(ctx, { ...read, conversationId: 'explicit' }, 'meta'),
    call(ctx, find, 'meta'), call(ctx, read), call(ctx, find))
  for (const reader of ['explicit', 'meta', 'env']) {
    const s = load(f.root, reader)
    assert.equal(s.recallHits, 1)
    assert.equal(s.offloadAlpha, 1)
    assert.equal(s.estimators.archiveMisses, 1)
  }
  f.hook('PreInvocation', { conversationId: 'meta', invocationNum: 0 })
  rpc(f, call(ctx, find, 'meta'), call(ctx, read, 'meta'))
  assert.equal(load(f.root, 'meta').recallHits, 2)
  const owner = load(f.root, 'prior')
  assert.equal(owner.recallHits, 1)
  assert.equal(owner.reused, 1)
  assert.equal(owner.offloadAlpha, 2)
  assert.deepEqual(owner.pendingOffloads, [])
  assert.equal(f.state().recallHits, 0)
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

test('exact checkpoint owner survives populated session drift and unbound session actions fail closed', t => {
  const f = fixture(t, 'owner-A')
  f.hook('SessionStart')
  const target = store(f, 'A-only')
  const [saved] = rpc(f, call(ctx, { action: 'checkpoint', summary: 'anchor A' }))
  const anchor = saved.structuredContent.target
  f.hook('SessionStart', { conversationId: 'active-B' })
  store(f, 'B-only', 'active-B')
  const [second] = rpc(f, call(ctx, { action: 'checkpoint', summary: 'anchor B' }, 'active-B'))
  assert.ok(second.structuredContent.saved)
  const before = load(f.root, 'active-B')
  const [read, fetched, missing, partial, ...unsafe] = rpc(f,
    call(ctx, { action: 'read', target: anchor }),
    call(ctx, { action: 'checkpoint', target: anchor }),
    call(ctx, { action: 'read', target: 'checkpoint:' + 'f'.repeat(32) }),
    call(ctx, { action: 'read', target: anchor.slice(0, -1) }),
    call(ctx, { action: 'read', target: 'checkpoint' }), call(ctx, { action: 'checkpoint' }),
    call(ctx, { action: 'checkpoint', target: anchor, summary: 'misdirected' }),
    call(ctx, { action: 'checkpoint', summary: 'new' }),
    call(ctx, { action: 'configure', frozen: true }), call(ctx, { action: 'disable' }),
    call(ctx, { action: 'enable' }), call(ctx, { action: 'find', query: 'B-only' }),
    call(app, { action: 'configure', preset: 'experimental' }), call(app, { action: 'disable' }))
  assert.equal(read.structuredContent.summary, 'anchor A')
  assert.deepEqual(fetched.structuredContent, read.structuredContent)
  assert.ok(missing.isError && partial.isError)
  for (const response of unsafe) {
    assert.ok(response.isError)
    assert.match(response.content[0].text, /conversationId/)
    assert.doesNotMatch(JSON.stringify(response), /owner-A|active-B|B-only|anchor B/)
  }
  assert.equal(f.state().estimators.archiveMisses, 1)
  assert.deepEqual(f.state().recentReads, [anchor])
  assert.deepEqual(load(f.root, 'active-B'), before)
  assert.equal(active(f.root), 'active-B')
  f.env.ANTIGRAVITY_CONVERSATION_ID = 'owner-A'
  const [paused, resumed, found] = rpc(f, call(ctx, { action: 'disable' }),
    call(ctx, { action: 'enable', conversationId: 'owner-A' }, 'active-B'),
    call(ctx, { action: 'find', query: 'A-only' }, 'owner-A'))
  assert.equal(paused.structuredContent.disabled, true)
  assert.equal(resumed.structuredContent.disabled, false)
  assert.equal(found.structuredContent.hits[0].target, target)
  assert.deepEqual(load(f.root, 'active-B'), before)
  append(f.input, model(1), { type: 'CHECKPOINT', step_index: 2 })
  const msg = f.hook('PreInvocation', { invocationNum: 1 }).injectSteps[0].systemMessage.systemMessage
  assert.match(msg, /<penro_directory>.*"conversationId":"owner-A"/s)
  assert.doesNotMatch(msg, /active-B/)
  const [tools] = rpc(f, ['tools/list'])
  assert.match(tools.tools[0].inputSchema.properties.conversationId.description, /live_compact_notice.*penro_directory/)
  assert.match(fs.readFileSync('skills/live-compact/SKILL.md', 'utf8'), /conversationId/)
})

test('stats, overview, dashboard and checkpoint writes preserve the last hook policy across processes', t => {
  const f = fixture(t)
  const plain = { ...f, env: { ...f.env } }
  Object.assign(f.env, { AGY_CLI_AUTO_COMPACT_OVERRIDE: '258K', AGY_LIVE_COMPACT_MIN_TOKENS: '9000',
    AGY_LIVE_COMPACT_WARN_TOKENS: '213000', PENRO_PRESET: 'paper-v1',
    AGY_LIVE_COMPACT_BILLING_MODE: 'flat', AGY_LIVE_COMPACT_SKIP_COMMANDS: 'private-command' })
  append(f.input, model(1, 180000, 0))
  f.hook('PreInvocation', { invocationNum: 0 })
  const prior = f.state()
  const [stats, overview, dashboard, written, after] = rpc(plain,
    call(ctx, { action: 'stats' }), call(app, { action: 'overview' }), call(pane, {}),
    call(ctx, { action: 'checkpoint', summary: 'written' }), call(ctx, { action: 'stats' }))
  assert.ok(written.structuredContent.saved)
  for (const s of [stats.structuredContent, overview.structuredContent.activeSession,
    dashboard.structuredContent.activeSession, dashboard.structuredContent.recentSessions[0], after.structuredContent]) {
    assert.equal(s.ceiling, 258000)
    assert.equal(s.thresholdTokens, 9000)
    assert.equal(s.checkpointWarnTokens, 213000)
    assert.equal(s.preset, 'paper-v1')
    assert.equal(s.billingRegime, 'flat')
    assert.deepEqual(s.priceRates, [10, 1, 25])
    assert.equal(s.hookPolicy, undefined)
  }
  assert.match(dashboard.content[0].text, /180000 \/ 258000/)
  assert.ok(!JSON.stringify(prior).includes('private-command'))
  Object.assign(plain.env, { AGY_LIVE_COMPACT_CEILING: '1M', AGY_LIVE_COMPACT_MIN_TOKENS: '1300' })
  rpc(plain, call(ctx, { action: 'checkpoint', summary: 'other process' }))
  assert.equal(f.state().checkpoints, 2)
  for (const key of ['ceiling', 'checkpointWarnTokens', 'thresholdTokens', 'hookPolicy', 'preset']) {
    assert.deepEqual(f.state()[key], prior[key])
  }
  rpc(plain, call(ctx, { action: 'configure', preset: 'experimental' }))
  f.hook('PreInvocation', { invocationNum: 1 })
  assert.equal(f.state().preset, 'experimental')
  assert.equal(f.state().ceiling, 258000)
})

test('reader lock contention logs secondary feedback failure without losing a successful read or find', t => {
  const f = fixture(t)
  const first = store(f, 'recalled')
  const second = store(f, 'find me')
  const lock = join(f.root, 'sessions', '.reader.lock')
  fs.writeFileSync(lock, 'busy', { flag: 'wx' })
  const [read, find] = rpc(f,
    call(ctx, { action: 'read', target: first }, 'reader'),
    call(ctx, { action: 'find', target: second, query: 'me' }, 'reader'))
  assert.equal(read.structuredContent.lines[0].text, 'recalled')
  assert.equal(find.structuredContent.hits[0].target, second)
  assert.equal(f.state().recallHits, 2)
  assert.equal(f.state().reused, 2)
  assert.equal(load(f.root, 'reader').recallHits, 0)
  assert.equal(fs.readFileSync(lock, 'utf8'), 'busy')
  assert.ok(JSON.parse(fs.readFileSync(join(f.root, 'last-error.json'))).code)
  fs.unlinkSync(lock)
  rpc(f, call(ctx, { action: 'read', target: first }, 'reader'))
  assert.equal(f.state().recallHits, 2)
  assert.equal(load(f.root, 'reader').recallHits, 1)
})

// Serialized with the v0.2.3 storage writer after configuring experimental.
for (const action of ['CLI freeze', 'untargeted search']) {
  test('a legacy session with only a saved preset blocks unbound ' + action, t => {
    const f = fixture(t, 'B')
    f.hook('SessionStart')
    const target = store(f, 'B-only')
    const legacy = join(f.root, 'sessions', 'A.json')
    fs.copyFileSync(new URL('./fixtures/session-v023.json', import.meta.url), legacy)
    const before = ['A', 'B'].map(id => load(f.root, id))
    assert.equal(before[0].preset, 'experimental')
    assert.equal(before[0].presetSource, undefined)
    if (action === 'CLI freeze') {
      const p = run(node, ['bin/agy-live-compact.js', 'freeze', '--data-dir', f.root], { env: f.env })
      assert.equal(p.status, 1)
      assert.match(p.stderr, /Ambiguous session.*conversationId/)
    } else {
      const [result] = rpc(f, call(ctx, { action: 'find', query: 'B-only' }))
      assert.ok(result.isError)
      assert.match(result.content[0].text, /Ambiguous session.*conversationId/)
      assert.ok(!JSON.stringify(result).includes(target))
    }
    assert.deepEqual(['A', 'B'].map(id => load(f.root, id)), before)
  })
}

for (const stale of ['A', 'B']) {
  test('an idle populated ' + stale + ' remains ambiguous regardless of the active pointer', t => {
    const f = fixture(t, 'A')
    f.hook('SessionStart')
    const target = store(f, 'record A')
    f.hook('SessionStart', { conversationId: 'B' })
    store(f, 'record B', 'B')
    const file = join(f.root, 'sessions', stale + '.json')
    const old = load(f.root, stale)
    fs.writeFileSync(file, JSON.stringify({ ...old, updatedAt: Date.now() - 301000 }))
    const before = ['A', 'B'].map(id => load(f.root, id))
    const results = rpc(f, call(ctx, { action: 'find', query: 'record' }),
      call(ctx, { action: 'checkpoint', summary: 'unsafe' }), call(ctx, { action: 'disable' }))
    for (const result of results) {
      assert.ok(result.isError)
      assert.match(result.content[0].text, /conversationId/)
    }
    assert.deepEqual(['A', 'B'].map(id => load(f.root, id)), before)
    const [bound] = rpc(f, call(ctx, { action: 'find', query: 'record' }, 'A'))
    assert.equal(bound.structuredContent.hits[0].target, target)
  })
}

test('an empty active window cannot absorb a search for the only populated session', t => {
  const f = fixture(t, 'A')
  f.hook('SessionStart')
  const target = store(f, 'needle')
  const search = call(ctx, { action: 'find', query: 'needle' })
  assert.equal(rpc(f, search)[0].structuredContent.hits[0].target, target)
  f.hook('SessionStart', { conversationId: 'B' })
  assert.match(rpc(f, search)[0].content[0].text, /conversationId/)
  f.hook('SessionStart')
  assert.equal(rpc(f, search)[0].structuredContent.hits[0].target, target)
})

test('exact checkpoint lookup skips corrupt candidates but unbound writes still fail closed', t => {
  const f = fixture(t, 'z-owner')
  f.hook('SessionStart')
  const [saved] = rpc(f, call(ctx, { action: 'checkpoint', summary: 'verified owner' }))
  const file = join(f.root, 'sessions', 'a-broken.json')
  fs.writeFileSync(file, '{')
  const read = { action: 'read', target: saved.structuredContent.target }
  const [implicit, preferred, missing, unsafe] = rpc(f, call(ctx, read), call(ctx, read, 'a-broken'),
    call(ctx, { ...read, target: 'checkpoint:' + '0'.repeat(32) }), call(ctx, { action: 'disable' }))
  for (const result of [implicit, preferred]) assert.equal(result.structuredContent.summary, 'verified owner')
  assert.ok(missing.isError)
  assert.match(unsafe.content[0].text, /conversationId/)
  assert.equal(f.state().estimators.archiveMisses, 1)
  assert.equal(fs.readFileSync(file, 'utf8'), '{')
})

test('20 targeted matches survive an unreadable reader policy and still settle the owner', t => {
  const f = fixture(t)
  const target = store(f, 'needle\n'.repeat(22))
  const file = join(f.root, 'sessions', 'reader.json')
  fs.writeFileSync(file, '{')
  const [result] = rpc(f, call(ctx, { action: 'find', target, query: 'needle' }, 'reader'))
  assert.equal(result.structuredContent.hits.length, 20)
  assert.equal(result.structuredContent.truncated, true)
  assert.equal(result.structuredContent.narrowingHint, undefined)
  assert.equal(f.state().reused, 1)
  assert.equal(fs.readFileSync(file, 'utf8'), '{')
})

test('long-line search paginates matches, keeps UTF-16 snippets whole and jumps to each column', t => {
  const f = fixture(t)
  const word = 'hit😀'
  const before = 'x'.repeat(30100) + '😀' + 'a'.repeat(79)
  const between = 'b'.repeat(159 - word.length) + '😀' + 'y'.repeat(25000)
  const row = before + word + between + word + ' end'
  const target = store(f, 'header\n' + row + '\n' + word)
  const find = (query, args) => call(ctx, { action: 'find', query, target, ...args })
  const [literal, regex, one, two, lookahead] = rpc(f, find(word), find('/HiT😀/iu'), find(word, { limit: 1 }),
    find('/hit😀/gu', { offset: 2, limit: 1 }), find('/(?=hit)/gu'))
  const columns = [before.length, before.length + word.length + between.length, 0]
  for (const result of [literal, regex, lookahead]) {
    const { hits } = result.structuredContent
    assert.deepEqual(hits.map(m => m.charOffset), columns)
    assert.deepEqual(hits.map(m => m.line), [2, 2, 3])
    for (const hit of hits) {
      assert.equal(hit.matchLength, result === lookahead ? 0 : word.length)
      assert.ok(hit.snippet.includes(word))
      assert.ok(hit.snippet.isWellFormed())
    }
  }
  assert.deepEqual(one.structuredContent.hits, literal.structuredContent.hits.slice(0, 1))
  assert.deepEqual(two.structuredContent.hits, literal.structuredContent.hits.slice(1, 2))
  const [jump] = rpc(f, call(app, { action: 'read', target, offset: 2, charOffset: columns[1], limit: 1 }))
  assert.equal(jump.structuredContent.lines[0].text, word + ' end')
  assert.equal(f.state().recallHits, 1)
})

test('read query returns a bounded, well-formed hit beyond the page without moving the cursor', t => {
  const f = fixture(t)
  const first = 'a'.repeat(7510)
  const rest = 'match' + 'x'.repeat(234) + '😀' + ' match'
  const target = store(f, first + rest + '\nfooter')
  const read = args => call(ctx, { action: 'read', target, ...args })
  const [plain, withHit, next, miss, split, range, invalid] = rpc(f, read(), read({ query: '/MATCH/i' }),
    read({ query: 'match', charOffset: first.length + 5 }), read({ query: 'missing' }),
    read({ charOffset: first.length + 240 }), read({ target: target + '#L1', query: 'footer' }),
    read({ query: '/x/z' }))
  const { hit, ...page } = withHit.structuredContent
  assert.deepEqual(page, plain.structuredContent)
  assert.equal(page.nextCharOffset, page.lines[0].text.length)
  assert.ok(page.nextCharOffset < hit.charOffset)
  assert.deepEqual(hit, { line: 1, charOffset: first.length, matchLength: 5, text: rest.slice(0, 239), more: true })
  assert.ok(hit.text.isWellFormed())
  assert.deepEqual(next.structuredContent.hit, { line: 1, charOffset: first.length + rest.lastIndexOf('match'),
    matchLength: 5, text: 'match', more: false })
  assert.deepEqual(miss.structuredContent, plain.structuredContent)
  assert.equal(split.structuredContent.lines[0].text, '😀 match')
  assert.equal(range.structuredContent.hit, undefined)
  assert.ok(invalid.isError)
})

test('zero-width unicode matches advance across pairs and the end of each line', t => {
  const f = fixture(t)
  const target = store(f, '😀ab\n😀')
  const [page] = rpc(f, call(ctx, { action: 'find', target, query: '/(?:)/gu' }))
  assert.deepEqual(page.structuredContent.hits.map(h => [h.line, h.charOffset, h.matchLength]), [
    [1, 0, 0], [1, 2, 0], [1, 3, 0], [1, 4, 0], [2, 0, 0], [2, 2, 0]
  ])
})

test('literal search can reach a match after millions of empty lines', t => {
  const f = fixture(t)
  const target = store(f, '\n'.repeat(6000000) + 'tail')
  const [found] = rpc(f, call(ctx, { action: 'find', target, query: 'tail' }))
  assert.equal(found.structuredContent.hits[0].line, 6000001)
})

test('non-Unicode regex matches always open at a whole code point in dashboard reads', t => {
  const f = fixture(t)
  const row = '😀A'
  const target = store(f, row)
  const find = (query, more) => call(ctx, { action: 'find', target, query, ...more })
  const [all, next, low, high, zero] = rpc(f, find('/./g'), find('/./g', { offset: 2, limit: 1 }),
    find('/\\uDE00/g'), find('/\\uD83D/g'), find('/(?=.)/g'))
  const { hits } = all.structuredContent
  const offsets = result => result.structuredContent.hits.map(h => [h.charOffset, h.matchLength])
  assert.deepEqual(offsets(all), [[0, 2], [2, 1]])
  assert.deepEqual(offsets(next), [[2, 1]])
  assert.deepEqual(offsets(low), [[0, 2]])
  assert.deepEqual(offsets(high), [[0, 2]])
  assert.deepEqual(offsets(zero), [[0, 0], [2, 0]])
  const reads = rpc(f, ...hits.map(({ line, charOffset }) =>
    call(app, { action: 'read', target, offset: line, charOffset, query: '/./g' })))
  for (const [index, { charOffset, matchLength }] of hits.entries()) {
    const { lines, hit } = reads[index].structuredContent
    assert.equal(lines[0].text, row.slice(charOffset))
    assert.equal(lines[0].text.slice(0, matchLength), [...row][index])
    assert.equal(hit.charOffset, charOffset)
    assert.equal(hit.matchLength, matchLength)
    assert.equal(hit.text, lines[0].text)
  }
})
