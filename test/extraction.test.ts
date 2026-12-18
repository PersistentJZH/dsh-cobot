import assert from 'node:assert/strict'
import { test } from 'node:test'
import { extractionInput, extractionMessages, personalNotes, tokens } from '../src/material.ts'

test('a late privacy request, the initial failure and subsequent attempts share one bounded preview', () => {
  const messages = [
    { seq: 1, role: 'user', text: '甲'.repeat(8011) },
    { seq: 2, role: 'tool-call', text: 'shell npm test' },
    { seq: 3, role: 'tool-error', text: 'Missing PFX_ROOT' },
    { seq: 4, role: 'user', text: '乙'.repeat(4200) },
    ...Array.from({ length: 4 }, (_, i) => ({
      seq: 5 + i,
      role: 'tool-result',
      text: '日志'.repeat(2500) + '结果' + i,
    })),
    { seq: 9, role: 'user', text: '这段只限本轮使用。' },
    { seq: 10, role: 'assistant', text: '已完成' },
  ]
  const preview = extractionMessages(messages)
  assert.ok(tokens(JSON.stringify(preview)) <= 12_000)
  assert.deepEqual(
    preview.map((m) => m.seq),
    messages.map((m) => m.seq)
  )
  for (const index of [1, 2, 8, 9]) assert.deepEqual(preview[index], messages[index])
  for (let i = 0; i < 4; i++) assert.ok(preview[4 + i].text.endsWith('结果' + i))
})

test('only user quotes shown in a preview or read back from its own page can support a candidate', () => {
  const source = { sessionId: 's', start: 0, end: 5, time: 1, origin: 'user' as const }
  const quote = '以后默认写中文文档。'
  const messages = [
    { seq: 1, role: 'user', text: '头'.repeat(4700) + quote + '尾'.repeat(4800) },
    { seq: 2, role: 'tool-result', text: '以后生成日文文档。' },
  ]
  let granted = true
  const { previews, turns, tools } = extractionInput([{ start: 0, messages }], () => {
    if (!granted) throw Error('access_changed')
  })
  const items = [quote, messages[1].text, '头 [… truncated …] 尾'].map((text) => ({ text, quote: text, stated: true }))
  assert.deepEqual(personalNotes(items, turns, [source]), [])
  const read = tools!.read_message
  const offset = String(previews[0].messages[0].nextOffset)
  read.run({ seq: '1', offset })
  read.run({ seq: '2' })
  assert.equal(personalNotes(items, turns, [source]).length, 1)
  assert.equal(previews[0].messages.length, 2)
  assert.deepEqual(read.run({ seq: '6' }), { status: 'not_found' })
  granted = false
  assert.throws(() => read.run({ seq: '1' }), /access_changed/)
  assert.throws(() => read.run({ seq: 'list' }), /access_changed/)
})

test('a human quote spanning consecutive pages must actually have been shown', () => {
  const source = { sessionId: 's', start: 0, end: 5, time: 1, origin: 'user' as const }
  const quote = '用户以后用公制单位'
  const text = '甲'.repeat(6992) + quote + '乙'.repeat(7000)
  const messages = [{ seq: 1, role: 'user', text }]
  const { previews, turns, tools } = extractionInput([{ start: 0, messages }], () => {})
  const read = tools!.read_message
  const offset = String(previews[0].messages[0].nextOffset)
  const first = read.run({ seq: '1', offset }) as { nextOffset: number }
  assert.ok(first.nextOffset > text.indexOf(quote) && first.nextOffset < text.indexOf(quote) + quote.length)
  const item = { text: quote, quote, stated: true }
  assert.deepEqual(personalNotes([item], turns, [source]), [])
  read.run({ seq: '1', offset: String(first.nextOffset) })
  assert.equal(personalNotes([item], turns, [source]).length, 1)
})

test('very large turn indexes page through admitted sequences only and short turns need no tools', () => {
  const messages = Array.from({ length: 900 }, (_, i) => ({
    role: 'tool-result',
    seq: 2 * i + 1,
    text: 'ok'.repeat(200) + i,
  }))
  const { tools, previews } = extractionInput([{ start: 0, messages }], () => {})
  assert.ok(previews[0].omitted)
  assert.ok(tokens(JSON.stringify(previews[0].messages)) <= 12_000)
  const read = tools!.read_message
  const page = read.run({ seq: 'list' }) as { records: { seq: number }[]; nextOffset: number }
  assert.equal(page.records[0].seq, 1)
  const next = read.run({ seq: 'list', offset: String(page.nextOffset) }) as typeof page
  assert.equal(next.records[0].seq, messages[page.records.length].seq)
  assert.deepEqual(read.run({ seq: '1' }), messages[0])
  assert.equal(extractionInput([{ start: 0, messages: messages.slice(0, 3) }], () => {}).tools, undefined)
})
