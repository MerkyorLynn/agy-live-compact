'use strict'
// Optional local fast path. A single writer owns the request/reply pair until
// its acknowledgement. Other callers keep their independent Node process.
const fs = require('node:fs')
const { join } = require('node:path')
const { spawnSync } = require('node:child_process')
const { Socket } = require('node:net')
const { logError } = require('./storage')
const { handle, COLD } = require('./hook-cli')
const { POLICY_KEYS } = require('./penro-policy')
const LANE_LEASE_MS = 2000
const fields = [...POLICY_KEYS, 'AGY_LIVE_COMPACT_SKIP_COMMANDS']

function openLane(root) {
  if (process.platform === 'win32' || !fs.existsSync('/usr/bin/mkfifo')) return () => {}
  const lane = join(root, '.hook-v5-' + process.pid)
  const req = join(lane, 'in'), res = join(lane, 'out')
  const lock = join(lane, 'busy')
  let input, owner, lease, created = false
  function close() {
    clearTimeout(lease)
    owner = undefined
    input?.destroy()
    if (created) {
      created = false
      for (const file of [req, res, lock]) {
        try { fs.rmSync(file) } catch { /* no pending request */ }
      }
      try { fs.rmdirSync(lane) } catch { /* never recursively delete */ }
    }
  }
  function release(nonce) {
    if (owner !== nonce) return
    clearTimeout(lease)
    owner = undefined
    try { fs.rmSync(lock) } catch { close() }
  }
  function writeFrame(result) {
    const body = result === COLD ? 'cold' : JSON.stringify(result)
    const reply = Buffer.from(owner + ' ' + body + '\n')
    const fd = fs.openSync(res, fs.constants.O_WRONLY | fs.constants.O_NONBLOCK)
    try {
      if (fs.writeSync(fd, reply) !== reply.length) throw Error('Incomplete FIFO reply')
    } finally {
      // A close error cannot undo bytes already handed to the kernel.
      try { fs.closeSync(fd) } catch (error) { logError(root, error) }
    }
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
        const match = /^(\d+-\d+)\t([^\t]+)\t([\s\S]*)$/.exec(line)
        if (owner || !match) return close()
        owner = match[1]
        let result = {}
        const delivery = { warm: true, nonce: owner }
        try {
          const env = JSON.parse(match[2])
          if (!fields.every(k => Object.hasOwn(env, k) && (env[k] === null || typeof env[k] === 'string'))) {
            throw Error('Incomplete hook policy')
          }
          result = handle(root, JSON.parse(match[3]), env, delivery)
        } catch (error) { logError(root, error) }
        try {
          writeFrame(result)
        } catch (error) {
          if (!['ENXIO', 'EPIPE'].includes(error.code)) logError(root, error)
        }
        lease = setTimeout(release, LANE_LEASE_MS, owner).unref()
      }
    })
  } catch { close() }
  return close
}

module.exports = { openLane }
