import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import type { Agent, Host, HostEvent } from '../src/host.ts'
import type { Model } from '../src/model.ts'
import { ProjectMemory } from '../src/service.ts'
import { tempDirectory } from './temp-directory.ts'

const route = { provider: 'local', model: 'fixture' }
function fixture(t: TestContext, model: Model) {
  const workspace = { id: 'ws', title: 'Project', path: tempDirectory('ws-'), sessionIds: ['writer', 'other'] }
  const events: HostEvent[] = []
  const agent: Agent = {
    id: 'writer',
    session: {
      id: 'writer', header: { cwd: workspace.path, createdAt: Date.now() },
      inheritedEventCount: 0, snapshotEvents: () => events.slice(),
    },
  }
  const denied = new Set<string>()
  const services: Record<string, unknown> = {
    agentDefaultModel: { currentSelection: () => route },
    remoteAccess: { allows: ({ id }: { id: string }) => !denied.has(id) },
    workspaceRegistry: { list: () => [workspace] },
  }
  const ctx = {
    agents: new Map([[agent.id, agent]]),
    workingDirectory: { get: () => workspace.path },
    get: (name: string) => services[name],
    logger: { warn() {} },
  } as unknown as Host
  const m = new ProjectMemory(ctx, tempDirectory('activity-'), model)
  t.after(() => m.close())
  const scope = m.project(workspace.path)!.id
  function turn(text: string) {
    const turn = events.length / 4 + 1
    const emit = (type: string, data: HostEvent['data']) => {
      events.push({ seq: events.length, time: Date.now(), type, data })
    }
    emit('turn/start', { turn })
    emit('user/message', { source: { kind: 'user' }, content: [{ type: 'text', text }] })
    emit('assistant/message', { turn, message: { source: { kind: 'model', ...route } } })
    emit('turn/end', { turn, reason: { kind: 'completed' } })
    m.capture(agent.session, events.at(-1)!)
  }
  const rows = () => m.activity.view({ days: 7 }).rows
  return { m, scope, turn, rows, denied }
}

test('one extraction entry per committed batch, direct publication and deferred personal evidence', async t => {
  const quote = '这一次先写测试。'
  const { m, scope, turn, rows, denied } = fixture(t, async ({ kind }) => {
    assert.equal(kind, 'extract')
    return { summary: 'PRIVATE summary', personal: [{ quote, text: 'PRIVATE draft', stated: false }] }
  })
  turn(quote)
  turn('Then run the suite')
  await m.pipeline.extract(scope, 'writer')
  await m.pipeline.extract(scope, 'writer')
  const [batch] = rows()
  assert.deepEqual([batch.kind, batch.turns, batch.summaries, batch.candidates], ['extract', 2, 1, 1])
  assert.equal(m.activity.target(batch.id)?.entry, m.files.view(scope).entries[0].path)
  await m.pipeline.organize(scope, true)
  await m.pipeline.organize('global', true)
  await m.pipeline.organize('global', true)
  await m.pipeline.cleanup('global')
  const [personal, project] = rows()
  assert.equal(rows().length, 3)
  assert.deepEqual([project.kind, project.summaries, project.changed], ['organize', 1, true])
  assert.deepEqual([personal.kind, personal.candidates, personal.adopted, personal.changed], ['organize', 1, 0, false])
  assert.doesNotMatch(JSON.stringify(rows()), /PRIVATE|先写测试/)
  denied.add('writer')
  assert.deepEqual(rows(), [])
  assert.equal(m.activity.target(batch.id), undefined)
})

test('a failed extraction has its own retry time, backoff is silent and an empty result saves nothing', async t => {
  let online = false
  const { m, scope, turn, rows } = fixture(t, async () => {
    if (!online) throw Error('offline')
    return { summary: '' }
  })
  turn('A short chat')
  await assert.rejects(m.pipeline.extract(scope, 'writer', true), /offline/)
  await m.pipeline.extract(scope, 'writer', true)
  assert.equal(rows().length, 1)
  const [failure] = rows()
  assert.equal(failure.status, 'failed')
  assert.equal(failure.retry, m.pipeline.jobs.status(scope)[0].retry)
  online = true
  await m.pipeline.extract(scope, 'writer')
  const [success] = rows()
  assert.deepEqual([success.status, success.turns, success.summaries, success.candidates], ['complete', 1, 0, 0])
})

test('pausing the journal and a rejected journal insert cannot affect memory commits', async t => {
  const { m, scope, turn, rows } = fixture(t, async ({ kind }) =>
    ({ summary: kind === 'extract' ? 'Session' : 'Published' }))
  m.state.set('activityEnabled', false)
  turn('Keep the original behavior')
  await m.pipeline.extract(scope, 'writer')
  assert.equal(m.files.view(scope).entries.length, 1)
  assert.deepEqual(rows(), [])
  m.state.set('activityEnabled', true)
  m.state.db.exec(`CREATE TEMP TRIGGER unavailable BEFORE INSERT ON activity_log
    BEGIN SELECT RAISE(ABORT, 'unavailable'); END`)
  await m.organize(scope)
  assert.equal(m.files.view(scope).summary, 'Published')
  assert.deepEqual(m.pipeline.jobs.status(scope), [])
  assert.deepEqual(rows(), [])
})

test('partial publication counts only committed files and keeps one event per attempt', async t => {
  const { m, scope, rows } = fixture(t, async ({ route }) => {
    if (route.provider === 'remote') throw Error('offline')
    return { summary: 'Only the local note' }
  })
  for (const provider of ['remote', 'local']) {
    m.rememberRoute(scope, { ...route, provider })
    m.files.append(scope, 'note', {
      project: scope, provider, sessionId: provider === 'remote' ? 'other' : 'writer',
      start: 0, end: 3, origin: 'user', time: Date.now(),
    }, provider)
  }
  await assert.rejects(m.organize(scope), /offline/)
  await m.pipeline.organize(scope, true)
  const [partial] = rows()
  assert.equal(rows().length, 1)
  assert.deepEqual([partial.status, partial.notes, partial.changed], ['partial', 1, true])
  assert.equal(partial.retry, m.pipeline.jobs.status(scope)[0].retry)
  await assert.rejects(m.organize(scope), /offline/)
  assert.deepEqual(rows().map(row => row.status), ['failed', 'partial'])
})

test('later adoption accounts for earlier evidence, erasure hides both entries and leaves a generic cleanup', async t => {
  const { m, scope, rows } = fixture(t, async ({ kind }) => kind === 'clean'
    ? { complete: true, edits: {}, summary: '' }
    : { summary: 'Surviving note', adopted: [{ ids: [1, 2], text: 'PRIVATE conclusion' }] })
  for (const sessionId of ['writer', 'other']) {
    m.files.append('global', 'candidate', {
      sessionId, project: scope, start: 0, end: 3, time: Date.now(), origin: 'user',
    }, 'PRIVATE observation\n\n> PRIVATE evidence', false)
    await m.organize('global')
  }
  const [adoption] = rows()
  assert.deepEqual([adoption.candidates, adoption.adopted, adoption.changed], [2, 2, true])
  m.files.forget('global', [{ sessionId: 'writer', start: 0, end: 3 }])
  await m.pipeline.cleanup('global')
  const cleanup = rows().filter(row => row.kind === 'clean')
  assert.equal(cleanup.length, 1)
  assert.equal(cleanup[0].status, 'complete')
  assert.doesNotMatch(JSON.stringify(cleanup), /writer|PRIVATE|sources/)
  assert.equal(rows().some(row => row.candidates), false)
})
