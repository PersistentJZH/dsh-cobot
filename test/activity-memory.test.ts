import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import type { Agent, Host, HostEvent } from '../src/host.ts'
import { Jobs } from '../src/jobs.ts'
import { hostModel, type Model, type Sdk } from '../src/model.ts'
import { ProjectMemory } from '../src/service.ts'
import { State } from '../src/state.ts'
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

test('an unconfigured model pauses one batch, preserves evidence and resumes after a memory model change', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const calls: string[] = []
  const llm = {
    async *stream({ model }: typeof route) {
      calls.push(model)
      if (model === route.model) yield { type: 'finish', reason: { kind: 'error',
        failure: { code: 'ADAPTER_ERROR', message: 'Provider is not configured: PRIVATE account' } } }
      else yield { type: 'finish', reason: { kind: 'stop' } }
    },
  }
  const sdk = {
    createUserMessage: m => m,
    BlockAssembler: class {
      push() {}
      blocks() { return [{ type: 'text', text: '{"summary":"Recovered"}' }] }
    },
  } as Sdk
  const { m, scope, turn, rows, denied } = fixture(t, hostModel({ get: () => llm } as unknown as Host, sdk))
  // Neither the chat selection nor a disallowed cross-provider preference was dispatched.
  await m.update({ cobot: { ...route, model: 'PRIVATE-chat' },
    memory: { provider: 'other', model: 'PRIVATE-preference' }, allowCrossProvider: false })
  turn('PRIVATE conversation')
  const extract = () => m.pipeline.extract(scope, 'writer', true)
  await assert.rejects(extract(), /model_not_configured/)
  t.mock.timers.tick(24 * 60 * 60_000)
  await extract()
  assert.deepEqual(calls, [route.model])
  assert.equal(m.history.list(scope, true).length, 1)
  assert.equal(rows().length, 1)
  const [failed] = rows()
  assert.deepEqual([failed.status, failed.code, failed.route, failed.paused, failed.retry],
    ['failed', 'model_not_configured', route, true, undefined])
  assert.deepEqual(m.pipeline.jobs.status(scope),
    [{ kind: 'extract', failures: 1, code: failed.code, route, paused: true }])
  const records = m.state.db.prepare('SELECT data FROM activity_log').all()
  assert.doesNotMatch(JSON.stringify([rows(), records]), /PRIVATE|ADAPTER_ERROR/)
  await m.update({ memory: { ...route, model: 'replacement' } })
  await extract()
  assert.deepEqual(calls, [route.model, 'replacement'])
  assert.deepEqual(m.pipeline.jobs.status(scope), [])
  assert.deepEqual(m.history.list(scope, true), [])
  assert.deepEqual(rows().map(r => r.status), ['complete', 'failed'])
  assert.equal(rows()[0].summaries, 1)
  assert.deepEqual(rows()[1], failed)
  denied.add('writer')
  assert.deepEqual(rows(), [])
})

test('temporary model failures back off and output limits avoid immediate repeat calls', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const cases = [['model_network', 60_000], ['model_rate_limit', 120_000], ['model_output_limit', 6 * 60 * 60_000]] as const
  let calls = 0
  const { m, scope, turn, rows } = fixture(t, async () => {
    const failure = cases[calls++]
    if (failure) throw Error(failure[0])
    return { summary: 'Recovered' }
  })
  turn('Check again later')
  const extract = () => m.pipeline.extract(scope, 'writer', true)
  for (const [index, [code, delay]] of cases.entries()) {
    await assert.rejects(extract(), { message: code })
    const [event] = rows()
    assert.deepEqual([event.code, event.route, event.retry, event.paused], [code, route, Date.now() + delay, undefined])
    t.mock.timers.tick(delay - 1)
    await extract()
    assert.equal(calls, index + 1)
    assert.equal(rows().length, calls)
    t.mock.timers.tick(1)
  }
  await extract()
  assert.equal(rows()[0].status, 'complete')
  assert.deepEqual(m.pipeline.jobs.status(scope), [])
})

test('job and activity records omit unsafe model identifiers and unknown adapter codes', async t => {
  const { m, scope, turn, rows } = fixture(t, async () => {
    throw Object.assign(Error('PRIVATE raw failure'), { code: 'PRIVATE_DIAGNOSTIC' })
  })
  await m.update({ memory: { ...route, model: 'https://PRIVATE.example/endpoint' } })
  turn('PRIVATE prompt')
  await assert.rejects(m.pipeline.extract(scope, 'writer', true), /PRIVATE raw failure/)
  const [event] = rows(), [job] = m.pipeline.jobs.status(scope)
  assert.deepEqual([event.code, job.code], ['operation_failed', 'operation_failed'])
  assert.equal(event.route, undefined)
  assert.equal(job.route, undefined)
  const raw = m.state.db.prepare('SELECT code,route FROM memory_jobs').all()
  const activity = m.state.db.prepare('SELECT data FROM activity_log').all()
  assert.doesNotMatch(JSON.stringify([event, job, raw, activity]), /PRIVATE/)
})

test('a dedicated memory model can recover paused jobs without a chat using that model', async t => {
  const dedicated = { ...route, model: 'background' }
  const { m, scope, turn } = fixture(t, async request => {
    assert.deepEqual(request.route, dedicated)
    return { summary: 'Recovered' }
  })
  await m.update({ memory: dedicated })
  const { jobs } = m.pipeline
  jobs.providerResult('global', route.provider, Error('model_auth'), dedicated)
  jobs.providerResult(scope, route.provider, Error('model_auth'), route)
  turn('Trigger another independent job')
  assert.equal(jobs.status('global').length, 1)
  await m.pipeline.extract(scope, 'writer', true)
  assert.deepEqual(jobs.status('global'), [])
  assert.deepEqual(jobs.status(scope)[0].route, route)
})

test('upgrading preserves cooldowns and a configuration pause survives restart and cancellation', async t => {
  const directory = tempDirectory('old-profile-')
  const old = new State(directory)
  old.db.exec(`CREATE TABLE memory_jobs (
    scope TEXT, kind TEXT, session TEXT, failures INTEGER DEFAULT 0, retry INTEGER DEFAULT 0,
    code TEXT DEFAULT '', busy INTEGER DEFAULT 0, PRIMARY KEY(scope,kind,session))`)
  const retry = Date.now() + 60_000
  old.db.prepare('INSERT INTO memory_jobs VALUES (?,?,?,?,?,?,?)')
    .run('global', 'extract', 'prior', 2, retry, 'offline', 0)
  const jobs = new Jobs(old)
  const job = { scope: 'global', kind: 'clean', session: '' } as const
  await assert.rejects(jobs.run(job, false, async () => { throw Error('model_forbidden') }, { route }))
  old.close()
  const current = new State(directory)
  t.after(() => current.close())
  const reopened = new Jobs(current)
  assert.deepEqual(reopened.failure({ ...job, kind: 'extract', session: 'prior' }), { code: 'offline', retry })
  await reopened.run(job, true, async () => assert.fail('automatic cleanup should still be paused'))
  await assert.rejects(reopened.run(job, false, async () => { throw Error('model_cancelled') }))
  assert.deepEqual(reopened.failure(job), { code: 'model_forbidden', route, paused: true })
  await reopened.run(job, false, async () => {})
  assert.equal(reopened.ready(job), true)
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
  assert.equal(partial.code, 'offline')
  assert.deepEqual(partial.route, { ...route, provider: 'remote' })
  assert.equal(partial.retry, m.pipeline.jobs.status(scope)[0].retry)
  await assert.rejects(m.organize(scope), /offline/)
  assert.deepEqual(rows().map(row => row.status), ['failed', 'partial'])
})

test('mixed organizer failures retain separate schedules without attributing the batch to one model', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const calls: string[] = []
  let restored = false
  const { m, scope, rows } = fixture(t, async ({ route: { provider } }) => {
    calls.push(provider)
    if (provider === 'blocked') throw Error('model_auth')
    if (provider === 'busy' && !restored) throw Error('model_server')
    return { summary: provider }
  })
  for (const provider of ['blocked', 'busy', 'local']) {
    m.rememberRoute(scope, { ...route, provider })
    m.files.append(scope, 'note', {
      project: scope, provider, sessionId: provider === 'local' ? 'writer' : 'other',
      start: 0, end: 3, origin: 'user', time: Date.now(),
    }, provider)
  }
  const organize = () => m.pipeline.organize(scope, true)
  await assert.rejects(organize(), /model_auth|model_server/)
  const [partial] = rows()
  assert.deepEqual([partial.status, partial.notes, partial.code, partial.route, partial.paused, partial.retry],
    ['partial', 1, undefined, undefined, undefined, Date.now() + 60_000])
  assert.deepEqual(partial.issues?.toSorted((a, b) => a.code!.localeCompare(b.code!)), [
    { code: 'model_auth', route: { ...route, provider: 'blocked' }, paused: true },
    { code: 'model_server', route: { ...route, provider: 'busy' }, retry: Date.now() + 60_000 },
  ])
  for (const query of ['blocked', 'busy', '身份验证失败', 'model_server'])
    assert.equal(m.activity.view({ days: 7, query }).rows[0]?.id, partial.id)
  assert.deepEqual(calls.sort(), ['blocked', 'busy', 'local'])
  calls.length = 0
  await organize()
  assert.equal(rows().length, 1)
  restored = true
  t.mock.timers.tick(60_000)
  await organize()
  assert.deepEqual(calls, ['busy'])
  assert.deepEqual(m.pipeline.jobs.status(scope), [{
    kind: 'organize', failures: 1, code: 'model_auth', route: { ...route, provider: 'blocked' }, paused: true,
  }])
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
