'use strict'
const fs = require('node:fs')
const { join } = require('node:path')
const { directory, digest, regular, json, save } = require('./storage')
const hour = 3600000
const staging = root => directory(join(root, 'staging'))
function receipt(root, call) {
  if (typeof call !== 'string' || !call) throw Error('Missing call ID')
  return join(staging(root), digest(call) + '.json')
}
function stage(root, id, call, cardText, exitCode) {
  save(receipt(root, call), { conversationId: id, cardText, exitCode })
}
function consume(root, id, call) {
  const file = receipt(root, call)
  if (!fs.existsSync(file)) return {}
  const item = json(file)
  if (item.conversationId !== id) return {}
  const expired = Date.now() - regular(file).mtimeMs > hour
  fs.unlinkSync(file)
  return expired || typeof item.cardText !== 'string' ? {} : { overwriteResult: item.cardText }
}
function cleanup(root) {
  const dir = staging(root)
  for (const name of fs.readdirSync(dir)) {
    if (!/^[a-f0-9]{64}\.json$/.test(name)) continue
    const file = join(dir, name)
    try {
      if (Date.now() - regular(file).mtimeMs > hour) fs.unlinkSync(file)
    } catch { /* Concurrent delivery or unrelated file. */ }
  }
}
module.exports = { stage, consume, cleanup }
