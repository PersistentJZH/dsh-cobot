// Run with node scripts/verify-cobot.mjs --compression. Only the adapter is
// scripted. The live preset, pressure meter, range selection and retries are DSH's.
const assert = require('node:assert/strict')
const { writeFileSync } = require('node:fs')
const { join } = require('node:path')

const budgets = {
  default: [727040, 126812],
  conservative: [256000, 48000],
  balanced: [128000, 32000],
  early: [81920, 23777],
}

module.exports = async ({ ctx, sdk, root, ask, a, compression, usage, actions, sent }) => {
  const [threshold, retain] = budgets[compression]
  const session = root.session
  const meter = ctx.get('tokenMeter')
  const pressure = () => meter.measure(session).totalTokens
  const summaries = () => sent.filter(r => r.purpose === 'compaction')
  const file = join(a.path, 'evidence.txt')
  writeFileSync(file, 'Original finding OLD-487')
  actions.push(() => ['cobot_workspace', { workspace: a.id, path: 'evidence.txt' }])
  await ask('Check the old finding')
  assert.ok(JSON.stringify(sent.at(-1)).includes('OLD-487'))
  writeFileSync(file, 'Revised finding NEW-852')

  // Add long synthetic history directly to the session between real turns.
  // Price four ASCII characters per token plus DSH's own message framing.
  const pad = (label, tokens) => {
    const make = text => sdk.createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] })
    const message = make(label.padEnd((tokens - meter.estimateMessage(make(''))) * 4, '.'))
    assert.equal(meter.estimateMessage(message), tokens)
    session.append('user/message', message, { surfaceOp: 'append' })
  }
  pad('ARCHIVED-BLOCK', threshold - 1 - pressure() - retain - 256)
  const edge = session.seq
  pad('RETAINED-EDGE', 512)
  pad('RETAINED-TAIL', retain - 256)
  assert.equal(pressure(), threshold - 1)
  await ask('Newest correction KEEP-713')
  assert.equal(summaries().length, 0)
  const before = meter.measure(session)
  assert.ok(before.totalTokens >= threshold && before.totalTokens < threshold + 256)
  // This exact message must straddle the retention target. Its predecessor
  // must be in the summary even though both messages remain in the raw log.
  const tail = before.nodes.filter(n => n.seq >= edge).reduce((size, n) => size + n.tokens, 0)
  assert.ok(tail >= retain && tail - 512 < retain)
  await ask('Continue after correction')
  assert.equal(summaries().length, 1)
  const summary = JSON.stringify(summaries()[0])
  const main = JSON.stringify(sent.at(-1))
  assert.ok(summary.includes('OLD-487') && summary.includes('ARCHIVED-BLOCK'))
  assert.ok(!summary.includes('RETAINED-EDGE') && !summary.includes('KEEP-713'))
  assert.ok(!main.includes('ARCHIVED-BLOCK') && !main.includes('OLD-487'))
  for (const marker of ['Synthetic checkpoint.', 'RETAINED-EDGE', 'RETAINED-TAIL', 'KEEP-713'])
    assert.ok(main.includes(marker), marker)
  assert.ok(pressure() < threshold)
  assert.ok(usage.view().diagnostics.some(r => r.kind === 'chat' && r.requested === compression && r.compression === compression &&
    r.references === 'off' && r.prune === 'off'))

  // A provider-reported overflow bypasses normal retention. Recovery must
  // preserve the incoming question and leave the original log searchable.
  actions.push(() => { throw new sdk.LlmError('Synthetic context overflow', sdk.CONTEXT_WINDOW_EXCEEDED_CODE) })
  const start = sent.length
  await ask('Retry this exact question')
  assert.equal(summaries().length, 2)
  assert.deepEqual(sent.slice(start).map(r => r.purpose === 'compaction'), [false, true, false])
  assert.ok(!JSON.stringify(sent.at(-1)).includes('RETAINED-TAIL'))
  actions.push(() => ['conversation_search', { workspace: a.id, query: 'Original finding' }])
  await ask('Verify the earlier evidence')
  const result = sent.at(-1).messages.findLast(m => m.role === 'tool')
  const passages = JSON.parse(result.content[0].text).records.flatMap(r => r.passages)
  assert.ok(passages.some(p => p.role === 'tool-result' && p.text.includes('OLD-487')))
}
