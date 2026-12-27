'use strict'
// Optional local fast path. A single writer owns the request/reply pair until
// its acknowledgement. Other callers keep their independent Node process.
const fs = require('node:fs')
const { join } = require('node:path')
const { spawnSync } = require('node:child_process')
const { Socket } = require('node:net')
const { logError } = require('./storage')
const { handle } = require('./hook-cli')

function openLane(root) {
  if (process.platform === 'win32' || !fs.existsSync('/usr/bin/mkfifo')) return () => {}
  const lane = join(root, '.hook-v2-' + process.pid)
  const req = join(lane, 'in'), res = join(lane, 'out')
  const lock = join(lane, 'busy')
  let input, output, owner, lease, created = false
  function close() {
    clearTimeout(lease)
    owner = undefined
    input?.destroy()
    if (output !== undefined) { fs.closeSync(output); output = undefined }
    if (created) {
      created = false
      for (const file of [req, res, lock]) {
        try { fs.unlinkSync(file) } catch { /* no pending request */ }
      }
      try { fs.rmdirSync(lane) } catch { /* never recursively delete */ }
    }
  }
  function release(nonce) {
    if (owner !== nonce) return
    clearTimeout(lease)
    owner = undefined
    try { fs.unlinkSync(lock) } catch { close() }
  }
  function expire(nonce, reply) {
    if (owner !== nonce) return
    // The server holds the FIFO open. Discard the abandoned reply before
    // unlocking or the next reader will receive the previous client's nonce.
    try {
      let left = reply.length
      while (left > 0) {
        const n = fs.readSync(output, reply, 0, left, null)
        if (!n) break
        left -= n
      }
    } catch (error) {
      if (error.code !== 'EAGAIN') return close()
    }
    release(nonce)
  }
  function pipe(path) {
    const fd = fs.openSync(path, fs.constants.O_RDWR | fs.constants.O_NONBLOCK)
    const socket = new Socket({ fd, readable: true, writable: true })
    socket.on('error', close)
    return socket
  }
  try {
    fs.mkdirSync(lane, { mode: 0o700 })
    created = true
    const mk = spawnSync('/usr/bin/mkfifo', ['-m', '600', req, res], { timeout: 1000 })
    if (mk.status !== 0) throw Error('No named pipes')
    output = fs.openSync(res, fs.constants.O_RDWR | fs.constants.O_NONBLOCK)
    input = pipe(req)
    let pending = ''
    input.setEncoding('utf8').on('data', chunk => {
      pending += chunk
      if (pending.length > 16384) return close()
      while (pending.includes('\n')) {
        const end = pending.indexOf('\n')
        const line = pending.slice(0, end)
        pending = pending.slice(end + 1)
        if (line.startsWith('done ')) {
          release(line.slice(5))
          continue
        }
        const match = /^(\d+-\d+) ([^ ]*) ([\s\S]*)$/.exec(line)
        if (owner || !match) return close()
        owner = match[1]
        let result = {}
        try { result = handle(root, JSON.parse(match[3]), { AGY_LIVE_COMPACT_SKIP_COMMANDS: match[2] }) }
        catch (error) { logError(root, error) }
        // A duplex Socket on the response FIFO can consume its own writes.
        const reply = Buffer.from(owner + ' ' + JSON.stringify(result) + '\n')
        try {
          if (fs.writeSync(output, reply) !== reply.length) return close()
        } catch { return close() }
        // The client only waits one second and may exit without acknowledging.
        lease = setTimeout(expire, 2000, owner, reply).unref()
      }
    })
  } catch { close() }
  return close
}

module.exports = { openLane }
