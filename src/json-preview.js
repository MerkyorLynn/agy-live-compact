'use strict'

// Keep offsets into the original text. In particular, never materialize a
// number, unescape a string or collapse duplicate object members.
const whitespace = /[ \r\n\t]*/y
const scalar = /(?:-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[Ee][+-]?\d+)?|true|false|null)/y
const stringSpecial = /["\\\x00-\x1f]/g
const escape = /(?:["\\/bfnrt]|u[\da-fA-F]{4})/y
const omitted = '… [omitted]'

function space(text, at) {
  whitespace.lastIndex = at
  whitespace.test(text)
  return whitespace.lastIndex
}

function stringEnd(text, at) {
  stringSpecial.lastIndex = at + 1
  while (stringSpecial.test(text)) {
    const end = stringSpecial.lastIndex
    if (text[end - 1] === '"') return end
    if (text[end - 1] !== '\\') return -1
    escape.lastIndex = end
    if (!escape.test(text)) return -1
    stringSpecial.lastIndex = escape.lastIndex
  }
  return -1
}

// Scan one value, iteratively even for very deep input. Remember the last
// complete token inside the sample budget, but validate all the way to EOF
// or the enclosing delimiter before trusting the preview.
function value(text, start, keys, sampleStart) {
  const stack = []
  let i = start, cut = sampleStart, extended = start, state = 'value'
  while (i < text.length) {
    const c = text[i]
    if (state === 'after') {
      if (c === stack.at(-1)) {
        stack.pop()
        i++
      } else if (c === ',') {
        state = stack.at(-1) === '}' ? 'key' : 'value'
        i++
      } else return
    } else if (state === 'key') {
      if (c !== '"') return
      const end = stringEnd(text, i)
      if (end < 0) return
      if (stack.length === 1 && keys && keys.length < 33) keys.push(text.slice(i + 1, end - 1))
      i = space(text, end)
      if (text[i++] !== ':') return
      state = 'value'
    } else if (c === '{' || c === '[') {
      const close = c === '{' ? '}' : ']'
      i = space(text, i + 1)
      if (text[i] === close) {
        i++
        state = 'after'
      } else {
        stack.push(close)
        state = c === '{' ? 'key' : 'value'
      }
    } else {
      if (c === '"') {
        i = stringEnd(text, i)
        if (i < 0) return
      } else {
        scalar.lastIndex = i
        if (!scalar.test(text)) return
        i = scalar.lastIndex
      }
      state = 'after'
    }
    if (i <= sampleStart + 500) cut = i
    if (i <= start + 1000) extended = i
    if (state === 'after' && !stack.length) return { start, cut, extended, end: i }
    i = space(text, i)
  }
}

function schema(keys) {
  let names = ''
  for (const [index, key] of keys.entries()) {
    if (index === 32 || names.length + key.length + (index ? 2 : 0) > 500) return names + omitted
    names += (index ? ', ' : '') + key
  }
  return names
}

function sample({ start, cut, end }, text) {
  return text.slice(start, cut) + (cut < end ? omitted : '')
}

function summary(text, header, keys, first, last) {
  return header + ' keys: ' + schema(keys) + '\nFirst: ' + sample(first, text) + '\nLast: ' + sample(last, text)
}

// For a single array sample the elements. A second value after the closing
// bracket means the array itself may instead be the first NDJSON record.
function arrayPreview(text, start) {
  let i = space(text, start + 1)
  const keys = []
  let first, last, count = 0
  if (text[i] !== ']') {
    for (;;) {
      last = value(text, i, count ? null : keys, i)
      if (!last) return
      first ??= last
      count++
      i = space(text, last.end)
      if (text[i] === ']') break
      if (text[i] !== ',') return
      i = space(text, i + 1)
    }
  }
  if (space(text, i + 1) !== text.length) return records(text, start)
  return count ? summary(text, 'JSON array (' + count + ')', keys, first, last) : 'JSON array (0)'
}

function single(text, record, keys) {
  const { start, end, extended } = record
  const c = text[start]
  const header = c === '{' ? 'JSON object keys: ' + schema(keys) : c === '"' ? 'JSON string' : 'JSON scalar'
  let cut = extended
  if (c === '"' && cut < end) {
    // The string is already validated. Include a bounded prefix, stopping
    // before a complete escape or code point would exceed the budget.
    cut = start + 1
    while (cut < start + 1000) {
      let next
      if (text[cut] === '\\') {
        escape.lastIndex = cut + 1
        escape.test(text)
        next = escape.lastIndex
      } else next = cut + (text.codePointAt(cut) > 0xffff ? 2 : 1)
      if (next > start + 1000) break
      cut = next
    }
  }
  return header + '\nSample: ' + sample({ start, cut, end }, text)
}

function records(text, i) {
  const keys = []
  let first, last, count = 0
  while (i < text.length) {
    const sampleStart = text.lastIndexOf('\n', i - 1) + 1
    last = value(text, i, count ? null : keys, sampleStart)
    if (!last) return
    first ??= last
    count++
    i = space(text, last.end)
    if (count === 1 && i === text.length) return single(text, first, keys)
    // Each non-blank NDJSON line holds exactly one complete JSON value.
    // Preserve indentation and trailing spaces, excluding the terminator.
    const newline = text.indexOf('\n', last.start)
    const stop = newline < 0 ? text.length : newline
    if (stop < last.end || (i < text.length && stop >= i)) return
    const end = text[stop - 1] === '\r' ? stop - 1 : stop
    if (last.cut === last.end) last.cut = Math.min(end, sampleStart + 500)
    last.start = sampleStart
    last.end = end
  }
  if (count) return summary(text, 'NDJSON (' + count + ' records)', keys, first, last)
}

function structured(text) {
  const i = space(text, 0)
  return text[i] === '[' ? arrayPreview(text, i) : records(text, i)
}

module.exports = { structured }
