// Real DSH, synthetic workspaces and connectors. Compare actual adapter
// inputs rather than the fixture provider's deliberately constant usage.
const assert = require('node:assert/strict')
const { writeFileSync } = require('node:fs')
const { join } = require('node:path')

module.exports = async ({ ctx, root, memory, cobot, experiments, send, sent, actions, answers,
  a, b, tick, marker, assertReplayable }) => {
  const { measure } = await import('../dist/usage-metrics.js')
  const estimate = req => measure(req, undefined, 0).current.parts.reduce((n, part) => n + part.size, 0)
  const body = req => JSON.stringify(req.messages)
  const check = async () => {
    await root.whenIdle()
    const end = root.session.snapshotEvents().findLast(e => e.type === 'turn/end')
    assert.equal(end.data.reason.kind, 'completed', JSON.stringify(end.data.reason))
    assert.equal(answers.filter(a => a.error).length, 0)
  }
  memory.files.append('global', 'note', { sessionId: 'synthetic', origin: 'user', time: 101,
    start: 1, end: 3, provider: 'cobot-offline' }, 'MEMORY-KEEP')
  for (let i = 0; i < 10; i++) {
    const path = 'read-' + i
    writeFileSync(join(a.path, path), '首'.repeat(11000) + 'FILE-MIDDLE-' + i + '尾'.repeat(11000))
    actions.push(() => ['cobot_workspace', { workspace: a.id, path }])
  }
  await send('OWNER-KEEP')
  await check()
  assert.equal(answers.length, 10)
  assert.ok(body(sent.at(-1)).includes('FILE-MIDDLE-0'))
  assert.ok(JSON.stringify(sent[0].tools.find(t => t.name === 'cobot_task')).includes('cobotFollowUpPreview'))
  assert.ok(sent.every(req => JSON.stringify(req.tools) === JSON.stringify(sent[0].tools)))
  writeFileSync(join(a.path, 'read-0'), 'Changed after original read')
  const list = full => () => ['cobot_task', { action: 'list', full }]
  async function run(enabled, expand = false, compact = false) {
    experiments.followUpContext = enabled
    const before = sent.length
    actions.push(list(expand))
    const result = await ctx.schedule.run({ id: tick })
    assert.ok(result.lastDelivery)
    await check()
    const inputs = sent.slice(before)
    assert.equal(inputs.length, 2)
    for (const req of inputs) {
      const text = body(req)
      for (const key of ['OWNER-KEEP', 'FILE-MIDDLE-9', 'MEMORY-KEEP', '[CoBot routine checks'])
        assert.ok(text.includes(key), 'missing ' + key)
      assert.equal(req.messages.filter(m => m.role === 'tool' && body({ messages: [m] }).includes('FILE-MIDDLE-0')).length,
        Number(!enabled || ((expand || compact) && req === inputs[1])), 'original evidence visibility')
      assert.ok(!text.includes('Changed after original read'))
      assert.ok(JSON.stringify(req.tools) === JSON.stringify(sent[0].tools))
    }
    assert.ok(body(inputs[1]).includes('workspaces'))
    const history = JSON.stringify(root.session.deriveMessages())
    assert.ok(history.includes('FILE-MIDDLE-0') && !history.includes('cobotFollowUpPreview'), 'idle history restored')
    await ctx.schedule.edit({ id: tick, action: 'delete' }, root.id)
    await cobot.changed()
    tick = Object.keys(memory.state.get('cobotSchedules', {}))[0]
    return inputs
  }
  const baseline = await run(false)
  const short = await run(true)
  assert.equal(measure(short[1], measure(short[0], undefined, 1).current, 2).change, 'append')
  const restored = await run(true, true)
  const previews = req => req.messages.filter(m => m.role === 'tool' && m.content[0]?.text?.startsWith('{"cobotFollowUpPreview"'))
  assert.equal(previews(short[0]).length, 9)
  assert.deepEqual(previews(short[0]), previews(restored[0]))
  const total = requests => requests.reduce((n, req) => n + estimate(req), 0)
  assert.ok(total(short) < total(baseline) / 2)
  assert.ok(estimate(restored[1]) > estimate(restored[0]) * 2)
  // Force an unexpected summary of a preview during tool continuation.
  // The host must discard that attempt and continue with the originals.
  const engine = ctx.agentPresets.serviceFor(root, 'compaction')
  const original = engine.compactIfNeeded
  let blocked
  engine.compactIfNeeded = async function (agent, reason, signal) {
    const session = agent.session
    if (!cobot.followUpHistory.active(session)) return original.call(this, agent, reason, signal)
    const seq = session.surface.nodes.find(seq => session.eventAt(seq).type === 'tool/result')
    try {
      return await this.compactRegion(session.surface.nodes[1], seq, agent, signal)
    } catch (error) {
      blocked = error.message
      throw error
    }
  }
  try {
    await run(true, false, true)
    assert.match(blocked, /cobot_followup_context_changed/)
  } finally {
    engine.compactIfNeeded = original
  }
  await send('Check the original evidence')
  await check()
  assert.ok(body(sent.at(-1)).includes('FILE-MIDDLE-0'))
  assert.ok(!body(sent.at(-1)).includes('cobotFollowUpPreview'))
  assertReplayable(root.session, 'cobot-heartbeat-retired')
  await memory.update({ workspaces: [b.id] })
  await send('After revocation')
  await check()
  assert.ok(!body(sent.at(-1)).includes('FILE-MIDDLE-'))
  writeFileSync(marker + '.estimates', JSON.stringify({ baseline: total(baseline), short: total(short),
    fullLookup: total(restored) }))
}
