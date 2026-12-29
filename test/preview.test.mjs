import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { join } from 'node:path'
import { structured, preview } from '../src/shell-runner.js'
import { handle } from '../src/hook-cli.js'
import { get } from '../src/shadow.js'
import { fixture } from './support.mjs'

const raw = String.raw`{"d":1,"d":2, "n":9007199254740993,"f":0.123456789012345678901,"x":1e400,"z":-0,"\u006b":"\\\",}]\n\u0041\/😀"}`
const last = '{ "nested" : [' + raw + '] }'
const padding = '{"skip":"' + 'x'.repeat(24000) + '"}'
const cases = [
  ['JSON array', '[ ' + raw + ',\n' + padding + ', ' + last + ' ]', raw, last],
  ['JSON object', '{"body":' + raw + ', "extra":' + padding + '}', raw],
  ['NDJSON', '  ' + raw + '\t\r\n\n' + padding + '\n\t' + last + '  \r\n', '  ' + raw + '\t', '\t' + last + '  ']
]

function externalCard(f, text, stepIdx = 7) {
  const toolCall = { name: 'mcp_lookup', id: 'lookup-' + stepIdx }
  fs.writeFileSync(join(f.base, 'transcript_full.jsonl'),
    JSON.stringify({ step_index: stepIdx, tool_call_id: toolCall.id, result: text }) + '\n')
  return handle(f.root, { ...f.input, hookEventName: 'PostToolUse', stepIdx, toolCall }).overwriteResult
}

for (const [kind, text, first, tail] of cases) {
  test(kind + ' shell and external MCP cards keep exact lexemes and archived bytes', t => {
    const f = fixture(t)
    const overwriteResult = externalCard(f, text)
    const { cardText } = preview('cat rows', Buffer.from(text), 'target', 0)
    for (const card of [cardText, overwriteResult]) {
      assert.ok(card.includes(kind))
      assert.ok(card.includes(tail ? 'First: ' + first + '\nLast: ' + tail : 'Sample: {"body":' + first))
      assert.ok(card.isWellFormed())
    }
    assert.equal(get(f.root, f.input.conversationId, f.state().recent[0].target, false).data.toString(), text)
  })
}

test('array scalars keep numeric spelling, string escapes, delimiters and whitespace', () => {
  for (const scalar of ['9007199254740993', '0.123456789012345678901', '1e400', '-0',
    String.raw`"a\\b\u0061\t\"[{},]"`, '[ "x,]", null, true, false ]']) {
    assert.ok(structured(' [ ' + scalar + ' , ' + raw + ' , ' + scalar + '] ').endsWith(
      'First: ' + scalar + '\nLast: ' + scalar))
  }
})

test('clipping only emits complete tokens even at numeric, escape, key and surrogate boundaries', () => {
  for (const token of ['9007199254740993', '-0.123456789012345678901', '1e400', String.raw`"\u00af"`, '"😀"']) {
    for (const budget of [500, 1000]) {
      const prefix = '{"fill":"' + 'a'.repeat(budget - '{"fill":"","n":'.length - 2) + '","n":'
      const record = prefix + token + '}'
      for (const src of budget === 500 ? ['[' + record + ']', record + '\n' + record] : [record]) {
        const card = structured(src)
        assert.ok(card.includes(prefix + '… [omitted]'), token)
        assert.ok(card.isWellFormed())
        assert.ok(!card.includes('�'))
      }
    }
  }
  const key = 'x'.repeat(499) + '😀'
  assert.ok(structured('{"' + key + '":0}').startsWith('JSON object keys: … [omitted]'))
  assert.ok(structured('[' + '9'.repeat(2000) + ']').endsWith('Last: … [omitted]'))
})

test('malformed and unsampled records stay textual and depth does not consume the JS stack', () => {
  for (const bad of ['{"x":1,}', '{"x":01}', '{"x":1e+}', '{"x":true false}', '{"x":"\\q"}',
    '{"x":"\n"}', '{"x": [0,]}', '{"x": [}', '{"x": "unterminated}']) {
    assert.equal(structured('[' + raw + ',' + bad + ',' + last + ']'), undefined)
    assert.equal(structured(raw + '\n' + bad + '\n' + last), undefined)
  }
  for (const bad of ['[', '[1,', '[1', '[1,]', '[{}] trailing', '{} {}', '{}\n{\n}']) {
    assert.equal(structured(bad), undefined, bad)
  }
  assert.match(structured('['.repeat(20000) + ']'.repeat(20000)), /^JSON array \(1\)/)
})

test('external previews mark omissions before split numbers, escapes and emoji', t => {
  const f = fixture(t)
  let step = 0
  for (const token of ['9007199254740993', String.raw`"\u0041"`, '"😀"']) {
    const prefix = '{"fill":"' + 'a'.repeat(498 - '{"fill":"","n":'.length) + '","n":'
    const row = prefix + token + '}'
    const text = '[' + row + ',' + padding + ',' + row + ']'
    const card = externalCard(f, text, ++step)
    assert.ok(card.includes('First: ' + prefix + '… [omitted]\nLast: ' + prefix + '… [omitted]'))
    assert.ok(!card.includes('�'))
    assert.equal(get(f.root, f.input.conversationId, f.state().recent[0].target, false).data.toString(), text)
  }
})

test('shell and external MCP preview NDJSON arrays without cutting or rounding numbers', t => {
  const f = fixture(t)
  const number = '9007199254740993'
  const first = '  [' + number + ',1e400,-0,"😀"]  '
  const prefix = '["' + 'a'.repeat(493) + '",'
  assert.equal(prefix.length, 497)
  const last = prefix + number + ']'
  const text = first + '\r\n\n[' + padding + ']\n' + last + '\n'
  for (const card of [preview('cat a', Buffer.from(text), 'target', 0).cardText, externalCard(f, text)]) {
    assert.match(card, /NDJSON \(3 records\)/)
    assert.ok(card.includes('First: ' + first + '\nLast: ' + prefix + '… [omitted]'))
    assert.ok(!card.includes(prefix + '900'))
    assert.ok(card.isWellFormed())
  }
  assert.equal(get(f.root, f.input.conversationId, f.state().recent[0].target, false).data.toString(), text)
  assert.match(structured('[]\n' + raw + '\n[1]'), /NDJSON \(3 records\)/)
  assert.equal(structured('[1]\n[1,]\n[2]'), undefined)
  assert.equal(structured('[1] [2]'), undefined)
})

test('shell and external MCP keep top-level JSON strings and scalar previews well-formed', t => {
  const f = fixture(t)
  const string = '"' + '😀'.repeat(12000) + '"'
  const number = '9'.repeat(24000)
  for (const [step, text] of [string, number].entries()) {
    for (const card of [preview('cat a', Buffer.from(text), 'target', 0).cardText, externalCard(f, text, step)]) {
      assert.ok(card.isWellFormed() && !card.includes('�'))
      assert.ok(card.includes('… [omitted]'))
      if (text === string) assert.ok(card.includes('😀'))
      else assert.ok(!card.includes('999'))
    }
    assert.equal(get(f.root, f.input.conversationId, f.state().recent[0].target, false).data.toString(), text)
  }
  for (const scalar of ['9007199254740993', 'null', 'false', '"😀"']) assert.ok(structured(scalar).endsWith(scalar))
})

test('text preview never bisects an emoji in head, diagnostics or tail', () => {
  const row = '😀'.repeat(25) + 'a' + 'error' + '😀'.repeat(150) + 'z'
  const { cardText } = preview('cat a', Buffer.from(row), 'target', 0)
  assert.match(cardText, /Diagnostics/)
  assert.ok(cardText.isWellFormed() && !cardText.includes('�'))
})
