import assert from 'node:assert/strict'
import { test } from 'node:test'
import { followUpContext } from '../src/cobot-followup-context.ts'
import type { HostEvent, Session, SurfaceEdit } from '../src/host.ts'
import type { ProjectMemory } from '../src/service.ts'

function fixture() {
  const events: HostEvent[] = []
  const nodes: number[] = []
  function add(event: Omit<HostEvent, 'seq'>) {
    const seq = events.length
    events.push({ ...event, seq })
    if (event.surfaceOp === 'append') nodes.push(seq)
    else if (event.surfaceOp) {
      const i = nodes.indexOf(event.surfaceOp.startSeq)
      assert.ok(i >= 0)
      nodes[i] = seq
    }
    return seq
  }
  const session = {
    id: 'cobot', header: { createdAt: 1 }, inheritedEventCount: 0, surface: { nodes },
    requestHeader: () => ({ config: { provider: 'offline', model: 'model' } }),
    snapshotEvents: () => events.slice(), eventAt: (seq: number) => events[seq],
    append(batch: SurfaceEdit[]) {
      assert.ok(batch.length && batch.length % 2 === 0)
      for (const edit of batch) {
        if (edit[0] === 'compaction/prune') {
          assert.equal(edit[1].shadowedTokenCount, 123)
          continue
        }
        assert.equal(edit[0], 'tool/result')
        add({ type: edit[0], data: edit[1], ...edit[2] })
      }
    },
  } as Session
  const meter = { totalTokens: 90_000, estimateMessage: () => 123, measure: () => meter }
  const memory = { ctx: { get: () => meter } } as unknown as ProjectMemory
  const context = followUpContext(memory)
  const large = '甲'.repeat(20_000) + 'EVIDENCE' + '乙'.repeat(20_000)
  function read(id: string, name = 'cobot_workspace', args = {}, text = large) {
    const call = add({ type: 'tool/call', data: { name, callId: id, arguments: JSON.stringify(args) } })
    return add({ type: 'tool/result', surfaceOp: 'append', sourceEventSeqs: [call], data: {
      message: { role: 'tool', source: { callId: id }, toolCallId: id, content: [{ type: 'text', text }] },
    } })
  }
  function start() {
    read('recent', 'web_fetch', {}, '新'.repeat(12_000))
    add({ type: 'turn/start', data: {} })
    context.shorten(session)
    meter.totalTokens = 25_000
  }
  const first = () => events[nodes[0]].data.message!
  const body = () => first().content![0].text
  return { context, session, events, nodes, memory, read, start, first, body, large, meter }
}

test('only historical reads with substantial savings are shortened, preserving explicit and referenced results', () => {
  const { session, events, nodes, read, start, body, large } = fixture()
  read('old')
  read('pinned', 'web_search', { full: true })
  read('task', 'cobot_task')
  read('memory', 'memory_read')
  read('write', 'cobot_connector', { operation: 'propose' })
  read('ref')
  read('ref2', 'cobot_workspace', {}, '{"sameAsCall":"ref"}')
  const error = read('error')
  events[error].data.message!.isError = true
  const before = nodes.slice()
  start()
  assert.equal(JSON.parse(body()!).cobotFollowUpPreview, true)
  assert.ok(!body()!.includes('EVIDENCE'))
  assert.deepEqual(nodes.slice(1, -1), before.slice(1))
  assert.equal(events[before[0]].data.message!.content![0].text, large)
  assert.equal(session.eventAt!(nodes.at(-1)!).data.message!.toolCallId, 'recent')
})

test('short histories and small savings leave no extra audit events', () => {
  for (const small of [false, true]) {
    const { nodes, read, start, large } = fixture()
    read('small', 'web_fetch', {}, '读'.repeat(small ? 3_000 : 32_000))
    if (small) read('task', 'cobot_task', {}, large)
    const original = nodes.slice()
    start()
    assert.deepEqual(nodes.slice(0, -1), original)
  }
})

test('ordinary continuations keep a stable view until a full lookup, steer, model change or pressure', () => {
  for (const reason of ['full', 'steer', 'late', 'route', 'pressure', 'restart']) {
    const { context, session, read, start, body, meter, memory, large } = fixture()
    read('old')
    start()
    const short = body()
    context.before(session, false, [], session.requestHeader!()!.config)
    assert.equal(body(), short)
    assert.ok(context.active(session))
    if (reason === 'restart') {
      followUpContext(memory).before(session, true, [])
    } else if (reason === 'late') {
      context.after(session, [{ source: { kind: 'user' } }])
    } else {
      if (reason === 'full') context.requestFull(session)
      if (reason === 'pressure') meter.totalTokens = 100_000
      context.before(session, false, reason === 'steer' ? [{ source: { kind: 'user' } }] : [],
        reason === 'route' ? { provider: 'other', model: 'model' } : undefined)
    }
    assert.equal(body(), large, reason)
  }
})

test('do not checkpoint a live preview or resurrect a withdrawn or corrupted result', () => {
  const { context, session, nodes, read, start, first, body, large } = fixture()
  read('old')
  start()
  const message = { ...first(), content: first().content! }
  context.checkCompaction(session, [{ ...message, toolCallId: 'unrelated' }])
  assert.throws(() => context.checkCompaction(session, [message]), /cobot_followup_context_changed/)
  context.after(session, [])
  assert.equal(body(), large)
  start()
  first().content![0].text = JSON.stringify({ ...JSON.parse(body()!), version: 'forged' })
  assert.throws(() => context.restore(session), /cobot_followup_context_unavailable/)
  nodes.shift()
  context.restore(session)
  assert.ok(!body()!.includes('EVIDENCE'))
})
