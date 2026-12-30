import { App, applyDocumentTheme, applyHostStyleVariables } from '@modelcontextprotocol/ext-apps'
import { version } from '../../plugin.json'

const app = new App({ name: 'Live Compact', version }, {})
const $ = id => document.getElementById(id)
const put = (id, value) => { $(id).textContent = value }
const number = value => (value || 0).toLocaleString('en-US')
const time = stamp => new Date(stamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
const percent = rate => ((rate || 0) * 100).toFixed(1) + '%'
let payload, selected, current, next, tab = 'outputs', generation = 0

function theme(ctx) {
  if (ctx?.theme) applyDocumentTheme(ctx.theme)
  if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables)
}

function message(text = '', error = false) {
  $('message').classList.toggle('error', error)
  put('message', text)
}
function close() {
  generation++
  current = next = null
  $('inspector').hidden = true
  $('attach').hidden = true
  put('lines', '')
}

function label(parent, tag, value, className = '') {
  const el = document.createElement(tag)
  el.className = className
  el.textContent = value
  parent.append(el)
  return el
}

function renderRows(items, search = false) {
  const list = $('rows')
  list.replaceChildren()
  if (!items.length) message(search ? 'No matches.' : tab === 'outputs'
    ? 'No archived output in this session yet.' : 'No saved checkpoints yet.')
  for (const row of items) {
    const button = label(list, 'button', '', 'row')
    const top = label(button, 'span', '', 'strip')
    label(top, 'b', row.commandCue || row.summary || '#L' + row.line)
    if (row.createdAt) label(top, 'span', time(row.createdAt))
    if (row.snippet) label(button, 'span', row.snippet, 'line')
    label(button, 'code', row.target)
    if (row.lines) label(button, 'span', number(row.lines) + ' lines · ~' + number(row.savedTokens) +
      ' saved · ' + (row.exitCode == null ? 'MCP' : 'exit ' + row.exitCode), row.exitCode ? 'fail' : 'unit')
    button.onclick = () => read(row.target, row.line || 1, row.charOffset ?? 0)
  }
}

function switchTab(name) {
  tab = name
  close()
  message()
  for (const key of ['outputs', 'anchors']) $(key).setAttribute('aria-pressed', String(key === name))
  $('searchBar').hidden = name !== 'outputs'
  $('query').value = ''
  renderRows((name === 'outputs' ? payload?.archives : payload?.checkpoints) || [])
}

function renderPolicy(s) {
  const unavailable = !selected || !app.getHostCapabilities()?.serverTools
  $('toggle').disabled = unavailable
  $('toggle').setAttribute('aria-pressed', String(!!s.disabled))
  put('toggle', s.disabled ? 'Enable' : 'Disable')
  $('preset').disabled = $('freeze').disabled = unavailable || !!s.disabled
  $('preset').value = s.preset || 'latest'
  $('freeze').setAttribute('aria-pressed', String(!!s.frozen))
  put('freeze', s.frozen ? 'Resume' : 'Freeze')
  $('status').classList.toggle('frozen', !!s.frozen || !!s.disabled)
  put('status', !selected ? 'Waiting for session' : s.disabled ? 'Disabled · Recall available' :
    s.frozen ? 'Frozen · Recall available' : 'Active')
  put('tau', (s.tau ?? 10).toFixed(2) + ' steps')
  put('offload_q', percent(s.offload_q ?? s.q ?? 0.1))
  put('p90', number(s.p90))
  put('margin', number(s.brakingMargin))
  const current = s.occupancyValid !== false
  put('prompt', current ? number(s.promptTokens) : '—')
  const limit = s.ceiling
  put('ceiling', '/ ' + (!limit ? '—' : limit % 1000000 === 0 ? limit / 1000000 + 'M' :
    limit % 1000 === 0 ? limit / 1000 + 'K' : number(limit)))
  $('pressure').max = limit || 1
  $('pressure').value = current ? s.promptTokens || 0 : 0
  $('pressure').classList.toggle('high', current && s.promptTokens >= s.checkpointWarnTokens)
  put('watermark', s.disabled ? 'Automatic offloads, notices and recovery paused' :
    s.frozen ? 'Archiving and warnings paused' :
    !current ? 'Waiting for post-checkpoint usage' :
    'Checkpoint warning at ' + number(s.checkpointWarnTokens) + ' tokens')
  const billing = s.billingRegime?.replaceAll('_', ' ')
  put('threshold', 'Penro · ' + number(s.thresholdTokens) + ' tokens' + (billing ? ' · ' + billing : ''))
}

async function configure(settings) {
  const id = selected
  $('toggle').disabled = $('preset').disabled = $('freeze').disabled = true
  try {
    const result = await app.callServerTool({ name: 'live_compact_app_inspect',
      arguments: { action: 'configure', conversationId: id, ...settings } })
    if (selected !== id) return
    if (result.isError || result.structuredContent?.conversationId !== id) {
      throw Error(result.content?.[0]?.text || 'Could not change policy')
    }
    Object.assign(payload.activeSession, result.structuredContent)
    message()
  } catch (error) {
    if (selected === id) message(error.message, true)
  } finally {
    if (selected === id) renderPolicy(payload.activeSession)
  }
}

$('preset').onchange = () => configure({ preset: $('preset').value })
$('freeze').onclick = () => configure({ frozen: !payload.activeSession.frozen })
$('toggle').onclick = () => configure({ action: payload.activeSession.disabled ? 'enable' : 'disable' })

function render(data) {
  if (!data?.activeSession) return message('No telemetry returned. Try Refresh.', true)
  payload = data
  const s = data.activeSession
  selected = s.conversationId
  renderPolicy(s)
  const sessions = new Set([selected, ...(data.recentSessions || []).map(x => x.conversationId)])
  $('session').replaceChildren()
  for (const id of sessions) {
    const opt = label($('session'), 'option', id ? 'Session  ·  ' + id : 'No active session')
    opt.value = id || ''
  }
  $('session').value = selected || ''
  put('model', s.latestModel || '—')
  put('updated', 'Updated ' + time(Date.now()))
  put('rate', percent(s.cacheHitRate))
  $('ring').style.setProperty('--hit', percent(s.cacheHitRate))
  put('cached', number(s.cacheReadTokens) + ' cached tokens')
  put('saved', number(s.savedTokens))
  put('bytes', number(s.savedBytes) + ' bytes total')
  const last = data.archives?.[0]
  put('latest', last ? 'Last · ' + number(last.savedTokens) + ' tokens / ' +
    number(last.savedBytes) + ' B' : 'No offloads yet')
  put('count', number(s.archivedOutputs))
  put('recalls', number(s.recallHits) + ' recall hits')
  put('checkpoints', number(s.checkpoints) + ' checkpoints')
  $('search').disabled = !selected || !app.getHostCapabilities()?.serverTools
  switchTab(tab)
}

async function inspect(args, done) {
  const request = ++generation
  message('Loading…')
  try {
    if (!app.getHostCapabilities()?.serverTools) throw Error('Inspection unavailable on this surface.')
    const result = await app.callServerTool({ name: 'live_compact_app_inspect', arguments: args })
    if (request !== generation) return
    if (result.isError || !result.structuredContent) throw Error(result.content?.[0]?.text || 'Request failed')
    message()
    done(result.structuredContent)
  } catch (error) {
    if (request !== generation) return
    $('session').value = selected || ''
    message(error.message, true)
  }
}

function read(target, offset, charOffset = 0) {
  close()
  return inspect({ action: 'read', conversationId: selected, target, offset, charOffset }, data => {
    $('inspector').hidden = false
    current = target
    put('target', target)
    put('lines', data.lines ? data.lines.map(row => '#L' + row.line + '  ' + row.text).join('\n') :
      JSON.stringify(data, null, 2))
    $('lines').scrollTop = 0
    next = data.nextLine && (() => read(target, data.nextLine, data.nextCharOffset))
    $('more').hidden = !next
    $('attach').hidden = !app.getHostCapabilities()?.updateModelContext
    $('inspector').scrollIntoView?.({ block: 'nearest' })
  })
}

function search() {
  const query = $('query').value
  if (!query) return switchTab('outputs')
  close()
  $('rows').replaceChildren()
  inspect({ action: 'find', conversationId: selected, query }, data => {
    renderRows(data.hits, true)
    if (data.truncated) message(data.narrowingHint || 'Result or scan limit reached. Refine your search.')
  })
}

$('outputs').onclick = () => switchTab('outputs')
$('anchors').onclick = () => switchTab('anchors')
$('close').onclick = close
$('more').onclick = () => next?.()
$('search').onclick = search
$('query').onkeydown = e => { if (e.key === 'Enter' && !$('search').disabled) search() }
$('refresh').onclick = () => inspect({ action: 'overview', ...(selected && { conversationId: selected }) }, render)
$('session').onchange = () => {
  close()
  inspect({ action: 'overview', conversationId: $('session').value }, render)
}
$('attach').onclick = async () => {
  if (!current || !app.getHostCapabilities()?.updateModelContext) return
  try {
    await app.updateModelContext({ content: [{ type: 'text',
      text: 'Historical Live Compact pointer ' + current + ' in session ' + selected }] })
    message('Pointer attached to the next message.')
  } catch (error) { message(error.message, true) }
}

app.ontoolinput = () => message('Loading telemetry…')
app.ontoolresult = result => {
  if (result.isError) return message(result.content?.[0]?.text || 'Tool failed', true)
  render(result.structuredContent)
}
app.onhostcontextchanged = theme
async function connect() {
  await app.connect()
  theme(app.getHostContext())
  $('refresh').disabled = !app.getHostCapabilities()?.serverTools
}
connect().catch(error => message(error.message, true))
