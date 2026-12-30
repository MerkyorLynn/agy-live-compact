import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { setTimeout as wait } from 'node:timers/promises'
import { JSDOM, VirtualConsole } from 'jsdom'
const html = fs.readFileSync('src/ui/dashboard.html', 'utf8')
const target = 'ingress:' + '1'.repeat(32)
const overview = {
  activeSession: { conversationId: 'alpha', cacheHitRate: 0.983, archivedOutputs: 2,
    promptTokens: 412000, cacheReadTokens: 404996, savedTokens: 1230, thresholdTokens: 3115,
    preset: 'latest', frozen: false, tau: 13.25, offload_q: 0.125, p90: 9200, brakingMargin: 18800,
    ceiling: 450000, checkpointWarnTokens: 431200, billingRegime: 'known_cloud' },
  archives: [{ target, commandCue: 'cat', lines: 22, savedTokens: 1230 }],
  recentSessions: [{ conversationId: 'beta' }],
  checkpoints: [{ target: 'checkpoint:' + '2'.repeat(32), summary: 'Milestone' }]
}

test('self-contained HTML and restrictive CSP', () => {
  assert.match(html, /default-src 'none'/)
  assert.doesNotMatch(html, /<script[^>]*\bsrc=|<link[^>]*\bhref=|fetch\s*\(/i)
  assert.ok(Buffer.byteLength(html) < 10 << 20)
  assert.equal((html.match(/<script>/g) || []).length, 1)
  const source = fs.readFileSync('src/ui/app.js', 'utf8')
  for (const name of ['ontoolinput', 'ontoolresult', 'onhostcontextchanged']) {
    assert.ok(source.includes('app.' + name))
    assert.ok(source.indexOf('app.' + name) < source.indexOf('await app.connect()'))
  }
})

for (const conversation of [true, false]) {
  test('real SDK ui/initialize, render and inspect with conversation=' + conversation, async t => {
    const requests = [], errors = []
    const console = new VirtualConsole()
    for (const name of ['error', 'jsdomError']) console.on(name, (...e) => errors.push(String(e)))
    const dom = new JSDOM(html, {
      runScripts: 'dangerously', pretendToBeVisual: true, virtualConsole: console,
      beforeParse(w) {
        w.TextEncoder = TextEncoder
        w.TextDecoder = TextDecoder
        w.structuredClone = structuredClone
        w.ResizeObserver = class { observe() {} disconnect() {} }
        w.postMessage = req => requests.push(req)
      }
    })
    t.after(() => dom.window.close())
    const w = dom.window
    const el = key => w.document.getElementById(key)
    const send = async data => {
      w.dispatchEvent(new w.MessageEvent('message', { source: w, data: { jsonrpc: '2.0', ...data } }))
      await wait(20)
    }
    const request = async name => {
      for (let n = 0; n < 50; n++) {
        const index = requests.findIndex(r => r.method === name)
        if (index >= 0) return requests.splice(index, 1)[0]
        await wait(10)
      }
      assert.fail(JSON.stringify({ name, errors, requests, message: el('message').textContent }).slice(0, 1000))
    }
    const init = await request('ui/initialize')
    assert.equal(init.params.appInfo.name, 'Live Compact')
    assert.equal(init.params.appInfo.version, '0.3.0')
    const hostCapabilities = { serverTools: {}, ...(conversation && { updateModelContext: {} }) }
    await send({ id: init.id, result: { protocolVersion: init.params.protocolVersion,
      hostInfo: { name: 'test', version: '1' }, hostCapabilities, hostContext: { theme: 'dark' } } })
    await request('ui/notifications/initialized')
    await send({ method: 'ui/notifications/tool-input', params: { arguments: {} } })
    await send({ method: 'ui/notifications/tool-result', params: { content: [], structuredContent: overview } })
    assert.equal(el('rate').textContent, '98.3%', errors.join('\n'))
    assert.equal(el('prompt').textContent, '412,000')
    assert.equal(el('ceiling').textContent, '/ 450K')
    assert.equal(el('pressure').max, 450000)
    assert.match(el('threshold').textContent, /known cloud/)
    assert.match(el('rows').textContent, /ingress:/)
    await send({ method: 'ui/notifications/host-context-changed',
      params: { theme: 'light', styles: { variables: { '--color-text-primary': '#121212' } } } })
    assert.equal(w.document.documentElement.style.getPropertyValue('--color-text-primary'), '#121212')
    async function inspect(action, data) {
      const call = await request('tools/call')
      assert.equal(call.params.name, 'live_compact_app_inspect')
      assert.equal(call.params.arguments.action, action)
      await send({ id: call.id, result: { content: [], structuredContent: data } })
      return call.params.arguments
    }
    assert.equal(el('tau').textContent, '13.25 steps')
    assert.equal(el('offload_q').textContent, '12.5%')
    assert.equal(el('p90').textContent, '9,200')
    assert.equal(el('margin').textContent, '18,800')
    assert.match(el('watermark').textContent, /431,200/)
    assert.deepEqual(Array.from(el('preset').options, opt => opt.value), ['latest', 'paper-v1', 'experimental'])
    for (const preset of ['paper-v1', 'experimental', 'latest']) {
      el('preset').value = preset
      el('preset').dispatchEvent(new w.Event('change'))
      const config = await inspect('configure', { ...overview.activeSession, preset })
      assert.equal(config.conversationId, 'alpha')
      assert.equal(config.preset, preset)
      assert.equal(el('preset').value, preset)
    }
    for (const frozen of [true, false]) {
      el('freeze').click()
      assert.ok(el('freeze').disabled)
      const config = await inspect('configure', { ...overview.activeSession, frozen })
      assert.equal(config.frozen, frozen)
      assert.equal(el('freeze').textContent, frozen ? 'Resume' : 'Freeze')
      assert.equal(el('freeze').getAttribute('aria-pressed'), String(frozen))
      assert.equal(el('search').disabled, false)
      assert.equal(requests.some(req => req.method === 'ui/update-model-context'), false)
    }
    for (const disabled of [true, false]) {
      el('toggle').click()
      assert.ok(el('toggle').disabled)
      const config = await inspect(disabled ? 'disable' : 'enable', { ...overview.activeSession, disabled })
      assert.equal(config.conversationId, 'alpha')
      assert.equal(el('toggle').disabled, false)
      assert.equal(el('toggle').textContent, disabled ? 'Enable' : 'Disable')
      assert.equal(el('toggle').getAttribute('aria-pressed'), String(disabled))
      assert.equal(el('freeze').disabled, disabled)
      assert.equal(el('preset').disabled, disabled)
      assert.equal(el('search').disabled, false)
      assert.equal(el('status').textContent, disabled ? 'Disabled · Recall available' : 'Active')
      assert.equal(requests.some(req => req.method === 'ui/update-model-context'), false)
    }
    el('refresh').click()
    await inspect('overview', overview)
    el('rows').firstChild.click()
    assert.equal((await inspect('read', { lines: [{ line: 1, text: '<b>raw</b>' }] })).target, target)
    assert.equal(el('lines').textContent, '#L1  <b>raw</b>')
    assert.equal(el('lines').children.length, 0)
    assert.equal(el('attach').hidden, !conversation)
    if (conversation) {
      el('attach').click()
      const req = await request('ui/update-model-context')
      assert.ok(req.params.content[0].text.includes(target))
      await send({ id: req.id, result: {} })
    }
    el('query').value = '/err/i'
    el('search').click()
    await inspect('find', { hits: [
      { target, snippet: 'Error', line: 21, charOffset: 24001, matchLength: 3 },
      { target, snippet: 'Error again', line: 21, charOffset: 53022, matchLength: 3 }
    ] })
    assert.match(el('rows').textContent, /#L21Error/)
    el('rows').lastChild.click()
    const jump = await inspect('read', { lines: [{ line: 21, text: 'Error again' }],
      nextLine: 21, nextCharOffset: 77022 })
    assert.equal(jump.target, target)
    assert.equal(jump.offset, 21)
    assert.equal(jump.charOffset, 53022)
    el('more').click()
    const more = await inspect('read', { lines: [{ line: 21, text: 'tail' }] })
    assert.equal(more.offset, 21)
    assert.equal(more.charOffset, 77022)
    el('anchors').click()
    assert.match(el('rows').textContent, /Milestone/)
    el('session').value = 'beta'
    el('session').dispatchEvent(new w.Event('change'))
    const args = await inspect('overview', { ...overview, activeSession: {
      conversationId: 'beta', promptTokens: 247000, ceiling: 258000, thresholdTokens: 9000, checkpointWarnTokens: 246000 } })
    assert.equal(args.conversationId, 'beta')
    assert.equal(el('ceiling').textContent, '/ 258K')
    assert.equal(el('threshold').textContent, 'Penro · 9,000 tokens')
    assert.equal(el('watermark').textContent, 'Checkpoint warning at 246,000 tokens')
    assert.equal(el('pressure').max, 258000)
    assert.equal(el('pressure').value, 247000)
    assert.ok(el('pressure').classList.contains('high'))
    el('refresh').click()
    await inspect('overview', { ...overview, activeSession: {
      conversationId: 'beta', promptTokens: 247000, ceiling: 1000000, checkpointWarnTokens: 988000 } })
    assert.equal(el('ceiling').textContent, '/ 1M')
    assert.equal(el('pressure').max, 1000000)
    assert.ok(!el('pressure').classList.contains('high'))
    el('refresh').click()
    await inspect('overview', { ...overview, activeSession: {
      conversationId: 'beta', occupancyValid: false, promptTokens: 256000, ceiling: 258000,
      checkpointWarnTokens: 246000 } })
    assert.equal(el('prompt').textContent, '—')
    assert.equal(el('pressure').value, 0)
    assert.ok(!el('pressure').classList.contains('high'))
    assert.match(el('watermark').textContent, /Waiting for post-checkpoint usage/)
    assert.deepEqual(errors, [])
  })
}
