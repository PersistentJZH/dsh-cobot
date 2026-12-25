import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import type { Agent, Host, HostEvent } from '../src/host.ts'
import { delays } from '../src/jobs.ts'
import { invoke } from '../src/memory-tools.ts'
import type { Model } from '../src/model.ts'
import { ProjectMemory } from '../src/service.ts'
import { tempDirectory } from './temp-directory.ts'

function fixture(t: TestContext, model: Model = async () => ({ summary: 'Saved' })) {
  const profile = tempDirectory('profile-'), cwd = tempDirectory('project-')
  const events: HostEvent[] = []
  const route = { provider: 'local', model: 'fixture' }
  const session = { id: 'writer', header: { cwd, createdAt: Date.now() },
    inheritedEventCount: 0, snapshotEvents: () => events.slice() }
  const agent: Agent = { id: session.id, session, model: { current: () => route } }
  const ctx = { agents: new Map([[agent.id, agent]]), workingDirectory: { get: () => cwd },
    get: (name: string) => name === 'agentDefaultModel' ? { currentSelection: () => route } : undefined,
    logger: { warn() {} } } as unknown as Host
  const calls: string[] = []
  function open() {
    const m = new ProjectMemory(ctx, profile, request => {
      calls.push(request.kind)
      return model(request)
    })
    t.after(async () => { if (m.state.db.isOpen) await m.close() })
    return m
  }
  const m = open(), scope = m.project(cwd)!.id
  function emit(type: string, data: HostEvent['data'] = {}) {
    const event = { seq: events.length, time: Date.now(), type, data }
    events.push(event)
    m.capture(session, event)
  }
  function turn(text: string, finish = true) {
    const turn = events.length + 1
    emit('turn/start', { turn })
    emit('user/message', { source: { kind: 'user' }, content: [{ type: 'text', text }] })
    if (finish) {
      emit('assistant/message', { turn, message: { source: { kind: 'model', ...route } } })
      emit('turn/end', { turn, reason: { kind: 'completed' } })
    }
  }
  return { m, open, scope, agent, turn, emit, calls }
}

test('pausing keeps captured turns, manual notes and idle timing across a restart', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() })
  const { m, scope, open, agent, turn, calls } = fixture(t)
  assert.deepEqual(m.autoOrganize(), { paused: false, running: false })
  turn('Before pause')
  m.setAutoOrganize(false)
  t.mock.timers.tick(delays.idle)
  await setImmediate()
  turn('During pause')
  turn('Remember this', false)
  await invoke(m, agent, 'memory_note', { action: 'remember', scope: 'global', text: 'manual note' })
  assert.match(m.context(agent), /manual note/)
  await m.close()

  const next = open()
  await next.pipeline.start()
  assert.deepEqual(next.autoOrganize(), { paused: true, running: false })
  await next.pipeline.extract(scope, agent.id, true)
  await next.pipeline.organize('global', true)
  assert.deepEqual(calls, [])
  assert.equal(next.history.list(scope, true).length, 2)
  next.setAutoOrganize(true)
  await setImmediate()
  t.mock.timers.tick(delays.batch)
  await setImmediate()
  assert.deepEqual(calls, ['organize'])
  t.mock.timers.tick(delays.idle - delays.batch)
  await setImmediate()
  assert.deepEqual(calls, ['organize', 'extract'])
  assert.deepEqual(next.history.list(scope, true), [])
  t.mock.timers.tick(delays.batch)
  await setImmediate()
  assert.match(next.files.view(scope).summary, /Saved/)
})

test('another host may pause between batches without interrupting the current publication', async t => {
  const { m, open, agent, scope, turn, emit, calls } = fixture(t, async () => {
    assert.equal(other.autoOrganize().running, true)
    other.setAutoOrganize(false)
    assert.deepEqual(m.autoOrganize(), { paused: true, running: true })
    return { summary: 'First batch' }
  })
  const other = open()
  turn('First')
  emit('unrelated')
  turn('Second')
  await m.pipeline.extract(scope, agent.id, true)
  await m.pipeline.organize(scope, true)
  assert.deepEqual(calls, ['extract'])
  assert.deepEqual(other.autoOrganize(), { paused: true, running: false })
  assert.equal(m.history.list(scope, true).length, 1)
  assert.equal(m.files.view(scope).entries.length, 1)
  assert.equal(m.files.view(scope).summary, '')
})

test('pausing and resuming never resets a failed job’s backoff', async t => {
  const { m, scope, agent, turn, calls } = fixture(t, async () => { throw Error('offline') })
  turn('Retry later')
  await assert.rejects(m.pipeline.extract(scope, agent.id, true), /offline/)
  const failures = m.pipeline.jobs.status(scope)
  m.setAutoOrganize(false)
  m.setAutoOrganize(true)
  await m.pipeline.extract(scope, agent.id, true)
  assert.deepEqual(calls, ['extract'])
  assert.deepEqual(m.pipeline.jobs.status(scope), failures)
})

test('paused startup still applies pending erasures and retires inherited project copies', async t => {
  const { m, scope, agent, calls } = fixture(t)
  const source = { origin: 'user' as const, sessionId: agent.id, project: scope, start: 0, end: 3, time: Date.now() }
  const entry = m.files.append(scope, 'note', source, 'forget this')
  const path = join(m.state.directory, 'projects', scope, entry.path)
  m.setAutoOrganize(false)
  m.files.forget('global', [source])
  assert.equal(existsSync(path), true)
  await m.pipeline.start()
  assert.equal(m.files.pending('global'), false)
  assert.equal(existsSync(path), false)
  assert.deepEqual(calls, [])
})
