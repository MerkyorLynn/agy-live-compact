'use strict'
const fs = require('node:fs')
const { join } = require('node:path')
const { once } = require('node:events')
const { context } = require('./context')
const { active, dataRoot } = require('./storage')

const uri = 'ui://live-compact/dashboard.html'
const mimeType = 'text/html;profile=mcp-app'
const resource = { uri, name: 'Live Compact Dashboard', mimeType, _meta: { ui: { prefersBorder: false } } }
const text = { type: 'string' }
const texts = { type: 'array', items: text }
const selection = { conversationId: text }
const boolean = { type: 'boolean' }
const ranges = { ...selection, target: text, query: text, readable: boolean, frozen: boolean,
  preset: { type: 'string', enum: ['latest', 'vnext', 'paper-v1', 'experimental'] },
  offset: { type: 'integer', minimum: 1 }, limit: { type: 'integer', minimum: 1, maximum: 200 },
  charOffset: { type: 'integer', minimum: 0 } }
function schema(properties, actions) {
  if (!actions) return { type: 'object', properties, additionalProperties: false }
  return { type: 'object', properties: { ...properties, action: { type: 'string', enum: actions } },
    required: ['action'], additionalProperties: false }
}
const tools = [
  {
    name: 'live_compact_context',
    description: 'Read historical data with ingress:<id>#L10-L50 or one-based offset and zero-based charOffset. Find literal or /regex/i. Checkpoint saves with summary or loads without it. Use readable for reversible JSON layout. Configure changes preset or frozen in this session. Stats returns current counters.',
    inputSchema: schema({ ...ranges, summary: text, decisions: texts, constraints: texts,
      files: texts, next: texts, archives: texts }, ['read', 'find', 'checkpoint', 'stats', 'configure']),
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
    inputSchema: schema(ranges, ['overview', 'read', 'find', 'configure']),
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
    if (!valid) throw Error('Invalid argument')
  }
}
function call(root, params) {
  try {
    const tool = tools.find(t => t.name === params.name)
    if (!tool) throw Error('Unknown tool')
    const args = params.arguments ?? {}
    validate(tool.inputSchema, args)
    const id = args.conversationId || params._meta?.conversationId ||
      process.env.ANTIGRAVITY_CONVERSATION_ID || active(root)
    const dashboard = tool.name === 'live_compact_dashboard'
    const data = context(root, id, dashboard ? { action: 'overview' } : args)
    let summary
    if (dashboard) {
      const s = data.activeSession
      summary = 'KV hit ' + ((s.cacheHitRate || 0) * 100).toFixed(1) + '% · ' +
        (s.promptTokens || 0) + ' / ' + s.ceiling + ' tokens\n' +
        (s.archivedOutputs || 0) + ' archived · ~' + (s.savedTokens || 0) + ' tokens saved'
    } else summary = tool.name === 'live_compact_context' ? JSON.stringify(data) : 'Updated'
    return { content: [{ type: 'text', text: summary }], structuredContent: data }
  } catch (e) {
    const message = e.code || e instanceof SyntaxError ? 'Local record unavailable' : e.message
    return { isError: true, content: [{ type: 'text', text: message.slice(0, 160) }] }
  }
}
function dispatch(root, method, params = {}) {
  switch (method) {
    case 'initialize': {
      const versions = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05']
      return { protocolVersion: versions.includes(params.protocolVersion) ? params.protocolVersion : versions[0],
        capabilities: { tools: {}, resources: {} }, serverInfo: { name: 'live-compact', version: '0.2.0' } }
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
  const root = dataRoot(dir === '$' + '{PLUGIN_DATA}' ? undefined : dir)
  const close = require('./hook-pipe').openLane(root)
  process.once('exit', close)
  serve(root).finally(close)
}
module.exports = { uri, mimeType, tools, resource, reply }
