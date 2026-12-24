#!/usr/bin/env node
'use strict'
const { parseArgs } = require('node:util')
const { join, resolve } = require('node:path')
const { homedir } = require('node:os')
const { manage, doctor, report } = require('../src/manager')

try {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: {
    'config-dir': { type: 'string' }, 'data-dir': { type: 'string' }, help: { type: 'boolean' }
  } })
  const config = resolve(values['config-dir'] || join(homedir(), '.gemini', 'config'))
  const data = values['data-dir'] && resolve(values['data-dir'])
  const [action] = positionals
  if (values.help || !action) {
    console.log('agy-live-compact install|doctor|stats|uninstall [--config-dir DIR] [--data-dir DIR]')
  } else {
    if (positionals.length !== 1) throw Error('Expected one action')
    let result
    switch (action) {
      case 'install': result = manage(config, data); break
      case 'uninstall': result = manage(config, data, true); break
      case 'doctor': result = doctor(config, data); break
      case 'stats': result = report(config, data); break
      default: throw Error('Unknown action')
    }
    console.log(JSON.stringify(result, null, 2))
    if (result.ok === false) process.exitCode = 1
  }
} catch (error) {
  console.error(error.message)
  process.exitCode = 1
}
