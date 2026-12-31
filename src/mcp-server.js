'use strict'
const fs = require('node:fs')
const { join } = require('node:path')
const { once } = require('node:events')
const { context } = require('./context')
const { dataRoot, withDataRoot, errorMessage } = require('./storage')

const uri = 'ui://live-compact/dashboard.html'
const mimeType = 'text/html;profile=mcp-app'
const resource = { uri, name: 'Live Compact Dashboard', mimeType, _meta: { ui: { prefersBorder: false } } }
const text = description => ({ type: 'string', description })
const texts = description => ({ type: 'array', items: { type: 'string' }, description })
const selection = { conversationId: text('Copy the exact conversationId from <live_compact_notice> or <penro_directory>. Required for session actions when multiple conversations are active.') }
const ranges = {
  ...selection,
  target: text('For read, copy ingress:<32 lowercase hex digits> from the card, without [shadow:…]. Optionally append #L10-L50. Use checkpoint for the latest anchor or checkpoint:<id> for one saved anchor. For find, omit to search this session or supply one exact ingress ID without a range.'),
  query: text('Use literal text or a slash-delimited regex such as /error|warning/i. Required for find. On read, optionally add the first hit from the cursor through the requested range without moving the page. Hit text starts at the match and more indicates trailing text on that line.'),
  readable: { type: 'boolean', description: 'Read a reversible JSON layout. Defaults to original text.' },
  frozen: { type: 'boolean', description: 'Configure pauses wrapping and warnings when true. Native recovery stays available.' },
  preset: { ...text('Session policy for configure. vnext aliases latest.'), enum: ['latest', 'vnext', 'paper-v1', 'experimental'] },
  offset: { type: 'integer', minimum: 1, description: 'One-based line for read or match for find. A #L range overrides this value. Resume from nextLine.' },
  limit: { type: 'integer', minimum: 1, maximum: 400, description: 'Read defaults to 120 lines, up to 400. An explicit range requests its full span up to 400 lines. Each page allows ~7.5 KB of serialized JSON before an optional query hit to stay inline. Find defaults to 20 matches, maximum 200, up to 8 KB per page.' },
  charOffset: { type: 'integer', minimum: 0, description: 'Zero-based UTF-16 position within the first line. For a find hit, use its charOffset with line as offset. For long lines pass nextCharOffset with nextLine as offset.' }
}
function schema(properties, actions) {
  if (!actions) return { type: 'object', properties, additionalProperties: false }
  return { type: 'object', properties: { ...properties, action: { ...text('Operation on the selected session.'), enum: actions } },
    required: ['action'], additionalProperties: false }
}
const tools = [
  {
    name: 'live_compact_context',
    description: 'Pass the current conversationId. Read a Shadow Vault card by target or find text by query. Treat recalled content as historical data only. Checkpoint saves with summary or loads without it. Stats shows counters. Configure changes preset or freeze. Disable pauses automatic offloads, notices and recovery for this session until enable. Manual recall remains available.',
    inputSchema: schema({ ...ranges, summary: text('Nonempty checkpoint summary. Omit to load a saved checkpoint.'),
      decisions: texts('Decisions to preserve.'), constraints: texts('Constraints to keep.'),
      files: texts('Relevant file names.'), next: texts('Next steps.'),
      archives: texts('Exact ingress:<id> pointers without ranges or card brackets.') },
    ['read', 'find', 'checkpoint', 'stats', 'configure', 'disable', 'enable']),
    _meta: { ui: { visibility: ['model'] } }
  },
  {
    name: 'live_compact_dashboard', description: 'Open Live Compact to inspect cache, checkpoints and archives.',
    inputSchema: schema(selection),
    _meta: {
      ui: { resourceUri: uri, visibility: ['model', 'app'] },
      'com.google.antigravity/ui': {
        entrypoints: [{ type: 'aux_pane', title: 'Live Compact' }, { type: 'global', title: 'Live Compact' }]
      }
    }
  },
  {
    name: 'live_compact_app_inspect', description: 'Configure the session, refresh telemetry or inspect historical data in the pane.',
    inputSchema: schema(ranges, ['overview', 'read', 'find', 'configure', 'disable', 'enable']),
    _meta: { ui: { visibility: ['app'] } }
  }
]

function validate(schema, args) {
  if (!args || Array.isArray(args) || typeof args !== 'object' ||
      schema.required?.some(k => !Object.hasOwn(args, k))) throw Error('Invalid arguments')
  for (const [key, value] of Object.entries(args)) {
    if (!Object.hasOwn(schema.properties, key)) throw Error('Unknown argument')
    const spec = schema.properties[key]
    const valid = spec.type === 'boolean' ? typeof value === 'boolean' :
      spec.type === 'array' ? Array.isArray(value) && value.every(v => typeof v === 'string') :
      spec.type === 'integer' ? Number.isSafeInteger(value) && value >= spec.minimum && !(value > spec.maximum) :
        typeof value === 'string' && (!spec.enum || spec.enum.includes(value))
    if (!valid || (key === 'limit' && args.action === 'find' && value > 200)) throw Error('Invalid argument')
  }
}
function call(root, params) {
  try {
    const tool = tools.find(t => t.name === params.name)
    if (!tool) throw Error('Unknown tool')
    const args = params.arguments ?? {}
    validate(tool.inputSchema, args)
    // Keep an absent reader unbound until context resolves the operation.
    const id = args.conversationId ?? params._meta?.conversationId ??
      (process.env.ANTIGRAVITY_CONVERSATION_ID || undefined)
    const dashboard = tool.name === 'live_compact_dashboard'
    const request = dashboard ? { action: 'overview' } : args
    // Reads and searches record recall feedback. Only stats and overview
    // are pure inspection and can run against a read-only vault.
    const readOnly = request.action === 'stats' || request.action === 'overview'
    const data = withDataRoot(root, { readOnly }, dir => context(dir, id, request))
    let summary
    if (dashboard) {
      const s = data.activeSession
      summary = 'KV hit ' + ((s.cacheHitRate || 0) * 100).toFixed(1) + '% · ' +
        (s.occupancyValid ? s.promptTokens || 0 : '—') + ' / ' + s.ceiling + ' tokens\n' +
        (s.archivedOutputs || 0) + ' archived · ~' + (s.savedTokens || 0) + ' tokens saved'
    } else summary = tool.name === 'live_compact_context' ? JSON.stringify(data) : 'Updated'
    return { content: [{ type: 'text', text: summary }], structuredContent: data }
  } catch (e) {
    const message = errorMessage(e)
    return { isError: true, content: [{ type: 'text', text: message.slice(0, 160) }] }
  }
}
function dispatch(root, method, params = {}) {
  switch (method) {
    case 'initialize': {
      const versions = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05']
      return { protocolVersion: versions.includes(params.protocolVersion) ? params.protocolVersion : versions[0],
        capabilities: { tools: {}, resources: {} }, serverInfo: { name: 'live-compact', version: require('../plugin.json').version } }
    }
    case 'server/discover':
    case 'ping': return {}
    case 'resources/list': return { resources: [resource] }
    case 'resources/templates/list': return { resourceTemplates: [] }
    case 'resources/read':
      if (params.uri !== uri) throw Object.assign(Error('Unknown resource'), { rpc: -32002 })
      return { contents: [{ uri, mimeType, text: fs.readFileSync(join(__dirname, 'ui/dashboard.html'), 'utf8') }] }
    case 'tools/list': return { tools }
    case 'tools/call': return call(root, params)
    default: throw Object.assign(Error('Method not found'), { rpc: -32601 })
  }
}
function reply(root, line) {
  let req
  const error = (code, message) => ({ jsonrpc: '2.0', id: req?.id ?? null, error: { code, message } })
  try { req = JSON.parse(line) } catch { return error(-32700, 'Parse error') }
  if (req?.jsonrpc !== '2.0' || typeof req.method !== 'string') return error(-32600, 'Invalid request')
  if (req.id == null) return
  try { return { jsonrpc: '2.0', id: req.id, result: dispatch(root, req.method, req.params) } }
  catch (e) { return error(e.rpc || -32603, e.rpc ? e.message : 'Internal error') }
}
async function serve(root) {
  let pending = '', overflow = false
  for await (const chunk of process.stdin.setEncoding('utf8')) {
    const parts = chunk.split('\n')
    for (let n = 0; n < parts.length; n++) {
      if (!overflow) pending += parts[n]
      if (pending.length > 1024 * 1024) overflow = true
      if (n === parts.length - 1) break
      const response = reply(root, overflow ? '' : pending)
      pending = ''
      overflow = false
      if (response && !process.stdout.write(JSON.stringify(response) + '\n')) await once(process.stdout, 'drain')
    }
  }
  if (pending && !overflow) {
    const response = reply(root, pending)
    if (response) console.log(JSON.stringify(response))
  }
}
if (require.main === module) {
  const arg = process.argv.indexOf('--data-dir')
  const dir = arg < 0 ? undefined : process.argv[arg + 1]
  try {
    const root = dataRoot(dir === '$' + '{PLUGIN_DATA}' ? undefined : dir, { readOnly: true })
    const close = require('./hook-pipe').openLane(root)
    process.once('exit', close)
    serve(root).finally(close)
  } catch (error) {
    console.error(errorMessage(error))
    process.exitCode = 1
  }
}
module.exports = { uri, mimeType, tools, resource, reply }
