import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { sourceRef } from '../src/conversation-search.ts'
import type { Agent, Host, HostEvent } from '../src/host.ts'
import { ProjectMemory } from '../src/service.ts'
import { tempDirectory } from './temp-directory.ts'

const route = { provider: 'test', model: 'fixture' }
function fixture(t: TestContext) {
  const events: HostEvent[] = [], calls: unknown[] = []
  const cwd = tempDirectory('workspace-')
  const session = {
    id: 'writer', header: { cwd, createdAt: Date.now() }, inheritedEventCount: 0,
    snapshotEvents: () => events.slice(),
  }
  const agent: Agent = { id: session.id, session, model: { current: () => route } }
  const ctx = {
    agents: new Map([[agent.id, agent]]), workingDirectory: { get: () => cwd },
    get() {}, logger: { warn() {} },
  } as unknown as Host
  const memory = new ProjectMemory(ctx, tempDirectory('profile-'), async ({ kind, input }) => {
    assert.equal(kind, 'extract')
    calls.push(input)
    return { summary: 'Verified' }
  })
  t.after(() => memory.close())
  const scope = memory.project(cwd)!.id
  const queue = t.mock.method(memory.pipeline, 'schedule', () => {})
  function emit(type: string, data: HostEvent['data'] = {}) {
    const event = { type, data, seq: events.length, time: session.header.createdAt + events.length }
    events.push(event)
    memory.capture(session, event)
  }
  function turn(text: string, work?: () => void, kind = 'error') {
    const turn = events.length + 1
    emit('turn/start', { turn })
    emit('user/message', { source: { kind: 'user' }, content: [{ type: 'text', text }] })
    work?.()
    emit('turn/end', { turn, reason: { kind } })
  }
  const attempt = (...chunks: object[]) => emit('assistant/attempt',
    { stream: chunks.map(chunk => ({ type: 'chunk', chunk })) } as HostEvent['data'])
  return { memory, scope, session, emit, turn, attempt, calls, queue }
}

test('unanswered errors keep the original source without scheduling extraction or replacing the working route', async t => {
  const { memory, scope, turn, emit, attempt, queue } = fixture(t)
  const good = { provider: 'other', model: 'working' }
  memory.rememberRoute(scope, good)
  turn('First unanswered request', () => {
    emit('request/context')
    attempt({ type: 'usage' }, { type: 'finish', reason: { kind: 'error' } })
  })
  turn('Second unanswered request', () => {
    attempt({ type: 'reasoning-delta', text: 'private' }, { type: 'text-delta', text: ' ' })
    emit('assistant/message', { message: { content: [{ type: 'text', text: '\n' }] } })
  })
  assert.equal(queue.mock.callCount(), 0)
  assert.deepEqual(memory.state.get('route:' + scope, undefined), good)
  assert.equal(memory.state.get('provider:' + route.provider, undefined), undefined)
  await memory.history.recover()
  assert.deepEqual(memory.history.list(scope, true), [])
  const segments = memory.history.list(scope)
  assert.equal(segments.length, 2)
  const ref = sourceRef(scope, segments[0].source)
  const raw = await memory.history.search(scope, '', ref)
  assert.equal(raw.records[0].passages[0].text, 'Second unanswered request')
  assert.doesNotMatch(JSON.stringify(raw), /private/)
})

test('partial output, tool work and explicit privacy actions survive an error, and interruptions keep their semantics', t => {
  const { memory, scope, turn, emit, attempt, queue } = fixture(t)
  turn('Durable partial', () => emit('assistant/message', { message: { content: [{ type: 'text', text: 'Progress' }] } }))
  turn('Partial attempt', () => attempt({ type: 'text-delta', text: 'Draft' }))
  turn('Closed block', () => attempt({ type: 'block-end', block: { type: 'text', text: 'Draft' } }))
  turn('Ran a check', () => emit('tool/call', { name: 'check' }))
  turn('Erase', () => emit('tool/call', { name: 'memory_note', arguments: '{"action":"forget"}' }))
  turn('Notice', () => emit('plugin:memory-bond/notification'))
  turn('Interrupted', undefined, 'interrupted')
  turn('Complete', undefined, 'completed')
  assert.equal(queue.mock.callCount(), 8)
  assert.equal(memory.history.list(scope, true).length, 8)
})

test('only a completed reply from the paused model restores automatic attempts', async t => {
  const { memory, scope, session, turn, emit } = fixture(t)
  const { jobs } = memory.pipeline
  const job = { scope, kind: 'extract' as const, session: session.id }
  await assert.rejects(jobs.run(job, false, async () => { throw Error('model_not_configured') }, { route }),
    /model_not_configured/)
  assert.equal(jobs.failure(job)?.paused, true)
  const reply = (source?: typeof route, text = 'Reply') =>
    emit('assistant/message', { message: { source, content: [{ type: 'text', text }] } })
  turn('Unanswered failure')
  turn('Failed after partial output', () => reply(route))
  turn('No model attribution', () => reply(), 'completed')
  turn('No actual reply', () => reply(route, ' '), 'completed')
  turn('Different provider', () => reply({ ...route, provider: 'other' }), 'completed')
  turn('Different model', () => reply({ ...route, model: 'other' }), 'completed')
  assert.equal(jobs.ready(job), false)
  turn('Recovered', () => reply(route), 'completed')
  assert.equal(jobs.ready(job), true)
  assert.equal(jobs.failure(job), undefined)
})

test('legacy queued errors drain without a model call, even between two otherwise mergeable turns', async t => {
  const { memory, scope, session, turn, emit, calls } = fixture(t)
  const extract = () => memory.pipeline.extract(scope, session.id, true)
  const legacy = () => {
    turn('Ignored failure')
    memory.history.done(memory.history.list(scope, false, session.id, 1), false)
  }
  legacy()
  await extract()
  assert.equal(calls.length, 0)
  assert.deepEqual(memory.history.list(scope, true), [])
  const reply = () => emit('assistant/message', { message: { content: [{ type: 'text', text: 'Verified' }] } })
  turn('Before', reply, 'completed')
  legacy()
  turn('After', reply, 'completed')
  await extract()
  await extract()
  assert.equal(calls.length, 2)
  assert.match(JSON.stringify(calls[0]), /Before/)
  assert.match(JSON.stringify(calls[1]), /After/)
  assert.doesNotMatch(JSON.stringify(calls), /Ignored failure/)
  assert.deepEqual(memory.history.list(scope, true), [])
  assert.deepEqual(memory.pipeline.jobs.status(scope), [])
})

test('startup retires only verified empty legacy jobs without resetting other cooldowns or touching history', async t => {
  for (const scenario of ['empty', 'mixed', 'claimed', 'unreadable', 'newer']) {
    const { memory, scope, session, turn, calls } = fixture(t)
    const { pipeline, history, state } = memory
    turn('Previously failed request')
    const pending = history.list(scope)
    history.done(pending, false)
    const job = { scope, kind: 'extract' as const, session: session.id }
    await assert.rejects(pipeline.jobs.run(job, false, async () => { throw Error('incomplete_response') }))
    const original = pipeline.jobs.failure(job)
    if (scenario === 'mixed') turn('Valid', undefined, 'completed')
    if (scenario === 'claimed') state.db.prepare('UPDATE memory_jobs SET busy=?').run(Date.now() + 60_000)
    if (scenario === 'unreadable') t.mock.method(history, 'session', async () => undefined)
    if (scenario === 'newer') t.mock.method(history, 'session', async () => {
      turn('New while opening cold log', undefined, 'completed')
      return session
    })
    await pipeline.start()
    assert.equal(calls.length, 0)
    assert.deepEqual(pipeline.jobs.failure(job), scenario === 'empty' ? undefined : original, scenario)
    assert.equal(history.list(scope, true).length === 0, scenario === 'empty', scenario)
    assert.equal(history.list(scope).at(-1)?.source.start, pending[0].source.start)
    assert.equal(memory.activity.view({ days: 7 }).rows.length, 0)
  }
})
