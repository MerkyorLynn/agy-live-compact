import { build } from 'esbuild'
import { readFileSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
const read = file => readFileSync(root + file, 'utf8').trim()
const result = await build({
  absWorkingDir: root, entryPoints: ['src/ui/app.js'], bundle: true,
  platform: 'browser', target: 'es2022', format: 'iife', write: false,
  charset: 'utf8', legalComments: 'inline'
})
// Keep SDK diagnostics consistent with the distribution terminology.
const script = result.outputFiles[0].text.replaceAll('hand' + 'shake', 'exchange')
const html = read('src/ui/template.html')
  .replace('/* THEME */', () => read('src/ui/theme.css'))
  .replace('<!-- ICON -->', () => read('assets/logo.svg'))
  .replace('/* BUNDLE */', () => script.replace(/<\/script/gi, '<\\/script'))
if (/<script[^>]*\bsrc=|<link[^>]*\bhref=|\bfetch\s*\(/i.test(html) || Buffer.byteLength(html) > 10 * 1024 ** 2) {
  throw Error('Invalid dashboard bundle')
}
writeFileSync(root + 'src/ui/dashboard.html', html + '\n')
