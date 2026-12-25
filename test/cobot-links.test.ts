import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import { inlineSources } from '../src/cobot-links.ts'

test('source footers link matching labels in the prose, independent of order and service', () => {
  const message = '你之前问的 #120 更新了。\n\n#12 仍在等复核，**复测结果**也出来了。#9 暂无消息。' +
    '\n\n#12：https://tasks.example/12\n复测结果：https://docs.example/report?rev=2&lang=zh#notes\n#120：https://other.example/item/120'
  const answer = '你之前问的 [#120](https://other.example/item/120) 更新了。\n\n' +
    '[#12](https://tasks.example/12) 仍在等复核，**[复测结果](https://docs.example/report?rev=2&lang=zh#notes)**也出来了。#9 暂无消息。'
  assert.equal(inlineSources(message), answer)
  assert.equal(inlineSources(answer), answer)
  assert.equal(inlineSources(message.replaceAll('\n', '\r\n')), answer.replaceAll('\n', '\r\n'))
  assert.equal(inlineSources('See Q3 notes and DOC-7.\n\nSources:\n- DOC-7: https://a.example/1 Q3 notes: https://b.example/2'),
    'See [Q3 notes](https://b.example/2) and [DOC-7](https://a.example/1).')
})

test('do not guess ambiguous references or remove information from a partial source list', () => {
  const footer = '\n\n#12: https://docs.example/12'
  for (const text of [
    'Other #123', 'See #12 or #12', 'Only #1', 'From https://other.example/path#12', 'Use `#12`',
    '    #12', '~~~\n#12', '> #12', '![#12](https://images.example/12)', '!#12', '[#12](https://other.example/12)',
  ]) assert.equal(inlineSources(text + footer), text + footer)
  for (const extra of ['\n#12: https://other.example/12', '\n#8: https://other.example/8', '\nMore details']) {
    const text = 'Checked #12' + footer + extra
    assert.equal(inlineSources(text), text)
  }
})

test('only move intact HTTP(S) URLs that can be inserted into Markdown without changing their meaning', () => {
  for (const url of ['file:///tmp/example', 'javascript:noop', 'https://', 'https://name:pass@docs.example/',
    'https://example.org/[REDACTED]', 'https://example.org/foo)bar', 'https://example.org/a\\b',
    'https://example.org/short…', 'https://example.org/\u202efoo', 'https://example.org/)![hidden](https://example.org/']) {
    const text = 'Read the notes.\n\nnotes: ' + url
    assert.equal(inlineSources(text), text)
  }
})
