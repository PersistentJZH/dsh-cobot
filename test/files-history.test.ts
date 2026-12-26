import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, renameSync } from 'node:fs'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import type { Host, HostEvent, Session } from '../src/host.ts'
import { contextKind, passages, ref } from '../src/conversation-search.ts'
import { registerCoBot } from '../src/cobot.ts'
import { CrewStore } from '../src/cobot-crew-store.ts'
import { Ledger } from '../src/cobot-ledger.ts'
import { invoke } from '../src/memory-tools.ts'
import { ProjectMemory } from '../src/service.ts'
import { tempDirectory } from './temp-directory.ts'

function fixture(t: TestContext) {
  const cwd = tempDirectory('history-')
  const events: HostEvent[] = []
  const session: Session = {
    id: 'log',
    header: { cwd, createdAt: 100 },
    inheritedEventCount: 0,
    snapshotEvents: () => events.slice(),
  }
  let permitted = true
  const service = {
    async readSession(id: string) {
      if (id !== session.id) throw Error('missing')
      return { session: { ...session.header, id }, inheritedEventCount: session.inheritedEventCount, events }
    },
  }
  const host = {
    get(name: string) {
      if (name === 'sessionQuery') return service
      if (name === 'remoteAccess') return { allows: () => permitted }
    },
    agents: { get: () => undefined },
  } as unknown as Host
  const m = new ProjectMemory(host, tempDirectory('history-profile-'), async () => {
    throw Error('unexpected model call')
  })
  const scope = m.project(cwd)!.id
  t.after(() => m.close())
  function emit(type: string, data: HostEvent['data'] = {}) {
    const event = { type, data, time: 100 + events.length, seq: events.length }
    events.push(event)
    return event
  }
  function turn(text: string, extra?: () => void) {
    emit('turn/start')
    emit('user/message', { source: { kind: 'user' }, content: [{ type: 'text', text }] })
    extra?.()
    emit('assistant/message', {
      message: { source: { kind: 'model', provider: 'A', model: 'large' }, content: [{ type: 'text', text: 'done' }] },
    })
    return emit('turn/end')
  }
  return {
    m,
    service,
    cwd,
    session,
    events,
    scope,
    emit,
    turn,
    revoke: () => {
      permitted = false
    },
  }
}

test('history rechecks session identity, turn provider, workspace and grants', async (t) => {
  const { m, scope, session, events, turn, revoke } = fixture(t)
  const segment = m.history.capture(session, turn('ship'))!
  assert.equal(segment.source.provider, 'A')
  assert.equal(m.history.valid(session, segment), true)
  const result = await m.history.search(scope, 'ship')
  assert.equal(result.records[0].sessionRef, ref(scope, session.id))
  assert.equal(result.nextOffset, undefined)
  const changed = { ...session, header: { ...session.header, createdAt: 101 } }
  assert.equal(m.history.valid(changed, segment), false)
  session.header.cwd = tempDirectory('another-')
  assert.equal(m.history.valid(session, segment), false)
  assert.deepEqual((await m.history.search(scope, '', result.records[0].sessionRef)).records, [])
  session.id = 'different-chat'
  events.length = 0
  const moved = m.history.capture(session, turn('another'))!
  assert.equal(m.history.valid(session, moved), true)
  const source = events.find((e) => e.type === 'assistant/message')!.data.message!.source!
  source.provider = 'B'
  assert.equal(m.history.valid(session, moved), false)
  revoke()
  assert.equal(m.history.authorized(moved), false)
})

test('replacing a Git checkout does not transfer the binding, active chat or remote to the new repository', (t) => {
  const { m, session, cwd, turn, emit } = fixture(t)
  function repo(dir: string, name: string) {
    execFileSync('git', ['-C', dir, 'init', '--quiet'])
    execFileSync('git', ['-C', dir, 'config', '--local', 'remote.origin.url', 'https://example.org/' + name])
    return m.project(dir)!.id
  }
  const old = repo(cwd, 'original')
  const end = turn('first project')
  const first = m.history.capture(session, end)!
  assert.equal(first.scope, old)
  renameSync(cwd, join(tempDirectory('backup-'), 'original'))
  mkdirSync(cwd)
  const replacement = repo(cwd, 'replacement')
  assert.notEqual(replacement, old)
  assert.equal(repo(tempDirectory('clone-'), 'replacement'), replacement)
  assert.equal(m.history.valid(session, first), false)
  assert.equal(m.history.belongs(session, replacement), false)
  assert.equal(m.history.capture(session, end), undefined)
  assert.equal(m.history.capture(session, turn('old chat continues')), undefined)
  assert.deepEqual(m.history.list(replacement), [])
  const other = tempDirectory('explicit-switch-')
  emit('workspace-root/change', { cwd: other })
  assert.equal(m.history.capture(session, turn('new work'))?.scope, m.project(other)?.id)
})

test('a permanently deleted host session does not block future privacy searches, transient errors do', async (t) => {
  const { m, scope, session, service, turn } = fixture(t)
  m.history.capture(session, turn('later deleted'))
  service.readSession = async () => {
    throw Error('temporarily unavailable')
  }
  await assert.rejects(m.history.session(session.id), /temporarily unavailable/)
  assert.equal((await m.history.searchRanges(scope, 'deleted', 'A')).partial, true)
  service.readSession = async () => {
    throw Object.assign(Error('deleted'), { code: 'SESSION_QUERY_SESSION_NOT_FOUND' })
  }
  assert.equal(await m.history.session(session.id), undefined)
  assert.equal((await m.history.searchRanges(scope, 'deleted', 'A')).partial, false)
  await m.pipeline.extract(scope, session.id)
  assert.deepEqual(m.history.list(scope, true), [])
})

test('personal cleanup hides its blocked sources without suspending unrelated project history', async (t) => {
  const { m, scope, session, turn } = fixture(t)
  const hidden = m.history.capture(session, turn('private fact'))!
  m.history.capture(session, turn('project update'))
  m.files.forget('global', [hidden.source])
  assert.deepEqual((await m.history.search(scope, 'private')).records, [])
  assert.equal((await m.history.search(scope, 'project update')).records.length, 1)
})

test('userOnly matches only direct human messages and keeps privacy and scope checks', async (t) => {
  const { m, scope, session, emit, turn, revoke } = fixture(t)
  const reader = { id: 'reader', session: { ...session, id: 'reader', snapshotEvents: () => [] } }
  m.ctx.agents.get = (id) => (id === reader.id ? reader : undefined)
  m.ctx.workingDirectory = { get: (s) => s.header.cwd! }
  const search = (args: object) => invoke(m, reader, 'conversation_search', { userOnly: true, ...args })
  const sessionRef = ref(scope, session.id)
  const empty = { records: [], nextOffset: undefined, partial: false }
  const old = m.history.capture(session, turn('Use the old spelling'))!
  const end = turn('请改用新称呼。DB_PASSWORD=opaqueSecret99', () => {
    emit('user/message', { source: { kind: 'goal' }, content: [{ type: 'text', text: 'automated' }] })
    const derived = emit('user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: 'derived' }] })
    derived.sourceEventSeqs = [1]
    emit('tool/call', { name: 'bash', arguments: 'build', callId: 'run' })
    emit('tool/result', { message: { toolCallId: 'run', content: [{ type: 'text', text: 'build output' }] } })
  })
  m.history.capture(session, end)
  const result = await search({ sessionRef })
  assert.ok('records' in result)
  assert.deepEqual(
    result.records.flatMap((r) => 'passages' in r ? r.passages.map((p) => [p.role, p.text]) : []),
    [
      ['user', '请改用新称呼。DB_PASSWORD=[REDACTED]'],
      ['user', 'Use the old spelling'],
    ]
  )
  for (const query of ['done', 'build', 'automated', 'derived', 'opaqueSecret99'])
    assert.deepEqual(await search({ query }), empty)
  assert.deepEqual(await search({ sessionRef, scope: 'global' }), empty)
  await assert.rejects(search({ sessionRef, userOnly: 'true' }), /invalid_input/)
  const full = await invoke(m, reader, 'conversation_search', { sessionRef })
  assert.deepEqual(await search({ sessionRef, userOnly: false }), full)
  assert.match(JSON.stringify(full), /build output/)
  assert.equal((await m.history.searchRanges(scope, 'build output', 'A')).records.length, 1)

  m.files.forget('global', [old.source])
  assert.deepEqual(await search({ query: 'old spelling' }), empty)
  const recent = await search({ sessionRef, query: '新称呼' })
  assert.ok('records' in recent && recent.records.length === 1)
  revoke()
  await assert.rejects(search({ sessionRef }), /unavailable/)
})

test('CoBot listings and project evidence do not leak back into history or extraction', async (t) => {
  const { m, session, scope, events, emit, turn } = fixture(t)
  const end = turn('a personal note', () => {
    emit('tool/call', { name: 'cobot_task', arguments: '{ "action": "list" }', callId: 'list' })
    for (const action of ['status', 'resume', 'list']) {
      const name = action === 'list' ? 'cobot_schedule' : 'cobot_task'
      const callId = name + action
      emit('tool/call', { name, arguments: JSON.stringify({ action }), callId })
      emit('tool/result', { message: { toolCallId: callId, content: [{ type: 'text', text: 'confidential-copy' }] } })
    }
    emit('tool/call', { name: 'bash', callId: 'run' })
    emit('tool/result', { message: { toolCallId: 'run', content: [{ type: 'text', text: 'progress' }] } })
    emit('tool/result', {
      message: { source: { callId: 'list' }, content: [{ type: 'text', text: 'confidential-workspace' }] },
    })
  })
  const source = m.history.capture(session, end)!.source
  for (const record of [passages(events, source), await m.history.search(scope, 'personal')]) {
    assert.doesNotMatch(JSON.stringify(record), /cobot_task|cobot_schedule|confidential/)
    assert.match(JSON.stringify(record), /progress/)
  }
  assert.deepEqual((await m.history.search(scope, 'confidential')).records, [])
})

function cobotFixture(t: TestContext) {
  const { m, session, cwd, scope, emit, events } = fixture(t)
  const b = tempDirectory('workspace-b-')
  const agent = { id: session.id, session }
  const reader = {
    id: 'project-reader',
    session: { ...session, id: 'project-reader', header: { ...session.header, cwd: b }, snapshotEvents: () => [] },
  }
  const registry = [
    { id: 'a', path: cwd },
    { id: 'b', path: b },
  ]
  const host = m.ctx
  const get = host.get
  host.get = (name) =>
    name === 'workspaceRegistry'
      ? { list: () => registry, get: (id: string) => registry.find((w) => w.id === id) }
      : get(name)
  host.agents.get = (id) => (id === session.id ? agent : id === reader.id ? reader : undefined)
  host.workingDirectory = { get: (s) => s.header.cwd! }
  host.on = () => {}
  host.inject = () => {}
  host.tools = { include() {}, guard() {} }
  host.systemPrompt = { section() {}, context() {} }
  m.state.set('cobotSession', session.id)
  m.state.set('preferences', { cobotEnabled: true, workspaces: ['a', 'b'] })
  const cobot = registerCoBot(host, m)
  m.cobot = cobot
  const begin = (text: string) => {
    emit('turn/start')
    emit('user/message', { source: { kind: 'user' }, content: [{ type: 'text', text }] })
  }
  const finish = (text: string) => {
    emit('assistant/message', { message: { content: [{ type: 'text', text }] } })
    return m.history.capture(session, emit('turn/end'))!
  }
  return { m, session, cwd, scope, emit, events, b, agent, reader, cobot, begin, finish }
}

test('CoBot cannot replay or save earlier workspace answers as personal facts or another project after a follow-up', async (t) => {
  const { m, session, cwd, scope, emit, events, b, agent, cobot, begin, finish } = cobotFixture(t)
  const search = (scope: string, query: string) => m.history.search(scope, query, undefined, 0, agent.id)
  const code = 'A-Quasar-477'
  begin('check A')
  cobot.track(agent, cwd)
  const first = finish(code)
  assert.equal(first.scope, scope)
  assert.equal((await search(scope, code)).records.length, 1)
  begin('repeat it and remember my name is Luna')
  const note = { action: 'remember', scope: 'global' }
  await assert.rejects(invoke(m, agent, 'memory_note', { ...note, text: code }), /direct_quote_required/)
  assert.deepEqual(await invoke(m, agent, 'memory_note', { ...note, text: 'my name is Luna' }), { status: 'saved' })
  const second = finish(code)
  assert.equal(second.scope, 'global')
  assert.deepEqual(
    m.history.passages(events, second).map((p) => p.role),
    ['user']
  )
  begin('put that into B and remember to run lint in B')
  await assert.rejects(
    invoke(m, agent, 'memory_note', { action: 'remember', scope: 'project', workspace: 'b', text: code }),
    /direct_quote_required/
  )
  assert.deepEqual(
    await invoke(m, agent, 'memory_note', {
      action: 'remember',
      scope: 'project',
      workspace: 'b',
      text: 'run lint in B',
    }),
    { status: 'saved' }
  )
  const third = finish(code)
  assert.equal(third.scope, m.project(b)?.id)
  assert.deepEqual((await search(third.scope, code)).records, [])
  await m.update({ workspaces: ['b'] })
  assert.deepEqual((await search(scope, code)).records, [])
  assert.deepEqual((await search('global', code)).records, [])
  assert.equal((await search('global', 'Luna')).records.length, 1)
  emit('user/message', { source: { kind: 'cobot-revoked' } })
  begin('fresh personal context')
  const fresh = finish('independent response')
  assert.equal(m.history.passages(events, fresh).length, 2)
  assert.deepEqual((await search('global', code)).records, [])
})

test('only CoBot can replay its own raw turns, including user follow-ups without project tools', async (t) => {
  const { m, agent, reader, cobot, cwd, b, begin, finish } = cobotFixture(t)
  const project = m.project(b)!.id
  begin('Check project A')
  cobot.track(agent, cwd)
  finish('A-Quartz-918')
  begin('A-Quartz-918 ships Friday. My name is Luna.')
  const followup = finish('Noted')
  assert.equal(followup.scope, 'global')
  m.files.append('global', 'session', followup.source, 'Name: Luna')
  m.files.publish(m.files.view('global'), 'Name: Luna')
  begin('Check B')
  cobot.track(agent, b)
  finish('OK')
  const query = { scope: 'global', query: 'A-Quartz-918' }
  const hits = await invoke(m, agent, 'conversation_search', query)
  assert.ok('records' in hits && hits.records.length === 1)
  const empty = { records: [], nextOffset: undefined, partial: false }
  assert.deepEqual(await invoke(m, reader, 'conversation_search', { sessionRef: ref(project, agent.id) }), empty)
  assert.doesNotMatch(m.context(reader), /sessionRef/)
  await m.update({ workspaces: ['b'] })
  assert.deepEqual(await invoke(m, reader, 'conversation_search', query), empty)
  assert.deepEqual(await invoke(m, reader, 'conversation_search', { ...query, userOnly: true }), empty)
  assert.deepEqual(
    await invoke(m, reader, 'conversation_search', { scope: 'global', sessionRef: ref('global', agent.id) }),
    empty
  )
  assert.match(m.context(reader), /Name: Luna/)
  assert.doesNotMatch(m.context(reader), /Quartz/)
  m.rememberRoute('global', { provider: 'A', model: 'fixture' })
  assert.equal((await m.history.searchRanges('global', query.query, 'A')).records.length, 1)
})

test('checking a workspace or missing a lookup never assigns an origin, successful reads do', async (t) => {
  const { m, agent, scope, cobot, cwd, begin, finish } = cobotFixture(t)
  begin('Remember Luna')
  assert.equal(m.scope(agent, 'a'), scope)
  await invoke(m, agent, 'memory_read', { workspace: 'a', path: 'sessions/missing.md' })
  await invoke(m, agent, 'memory_search', { workspace: 'a', query: 'unseen' })
  await invoke(m, agent, 'conversation_search', { workspace: 'a', query: 'unseen' })
  assert.deepEqual(cobot.origins(agent.id, 0, 100), [])
  assert.deepEqual(await invoke(m, agent, 'memory_note', { action: 'remember', scope: 'global', text: 'Name: Luna' }), {
    status: 'saved',
  })
  assert.equal(finish('OK').scope, 'global')
  m.files.publish(m.files.view(scope), 'Workspace facts')
  begin('Look up A')
  await invoke(m, agent, 'memory_read', { workspace: 'a', path: 'SUMMARY.md' })
  assert.deepEqual(cobot.origins(agent.id, 0, 100), [cwd])
  assert.equal(finish('OK').scope, scope)
})

test('context shares ownership checks within one step and rechecks session and workspace grants next step', async (t) => {
  const { m, agent, reader, cobot, cwd, b, begin, finish } = cobotFixture(t)
  const scope = m.project(b)!.id
  const ledger = new Ledger(m.state)
  const task = ledger.start('user', 1, 'sample', 1)
  const delegated = ledger.reserve(task.id, 'b', b, 'work', 1).row
  const source = { start: 0, end: 3, time: 100, origin: 'user' as const }
  m.files.append(scope, 'session', { ...source, sessionId: delegated.sessionId, taskId: task.id }, 'Delegated')
  begin('Review A')
  cobot.track(agent, cwd)
  const first = finish('OK')
  m.files.append('global', 'session', first.source, 'CoBot')
  for (let n = 0; n < 30; n++) m.files.append(scope, 'session', { ...source, sessionId: 'ordinary' + n }, '# Session')
  m.files.publish(m.files.view(scope), 'Project summary')
  m.files.publish(m.files.view('global'), 'Personal summary')
  assert.match(m.context(reader), /Project summary/)
  const workspace = t.mock.method(cobot, 'workspace')
  const isCoBot = t.mock.method(cobot, 'isCoBot')
  assert.match(m.context(reader), /Personal summary/)
  assert.ok(workspace.mock.callCount() <= 1 && isCoBot.mock.callCount() <= 1)
  await m.update({ workspaces: ['b'] })
  assert.doesNotMatch(m.context(reader), /Personal summary/)
  assert.match(m.context(reader), /Project summary/)
  await m.update({ workspaces: ['a'] })
  assert.match(m.context(reader), /Personal summary/)
  assert.doesNotMatch(m.context(reader), /Project summary/)
  await m.update({ workspaces: ['a', 'b'] })
  assert.match(m.context(reader), /Project summary/)
  const get = m.ctx.get
  m.ctx.get = (name) =>
    name === 'remoteAccess' ? { allows: ({ id }: { id?: string }) => id !== 'ordinary1' } : get(name)
  assert.doesNotMatch(m.context(reader), /Project summary/)
})

test('delegated memory and conversation search follow the assigning bot independently of the main assistant', async t => {
  const { m, agent, reader, b } = cobotFixture(t)
  const scope = m.project(b)!.id
  const bots = new CrewStore(m.state)
  const bot = bots.saveBot({ name: 'Reviewer', workspaceIds: ['b'] }, ['b'])
  const ledger = new Ledger(m.state)
  const task = ledger.start('user', 1, 'crew/review', 2, { session: agent.session, room: bot.id, botId: bot.id })
  const { row } = ledger.reserve(task.id, 'b', b, 'review', 1)
  ledger.delivered(row, 'message', 'work')
  const events: HostEvent[] = [
    { seq: 0, type: 'turn/start', data: {} },
    { seq: 1, type: 'user/message', data: { id: 'work', source: { kind: 'cobot', taskId: task.id },
      content: [{ type: 'text', text: 'Review changelog' }] } },
    { seq: 2, type: 'turn/end', data: {} },
  ]
  const session = { ...reader.session, id: row.sessionId, snapshotEvents: () => events }
  const delegated = { id: session.id, session }
  const get = m.ctx.agents.get
  m.ctx.agents.get = id => id === delegated.id ? delegated : get(id)
  m.ctx.get('workspaceRegistry').get('b').sessionIds = [delegated.id]
  m.state.set('preferences', { workspaces: ['a'] })
  assert.equal(m.scope(agent, 'b'), undefined)
  assert.equal(m.scope(delegated), scope)
  const segment = m.history.capture(session, events[2])!
  assert.equal(segment.source.taskId, task.id)
  m.files.append(scope, 'session', segment.source, 'Changelog review')
  m.files.publish(m.files.view(scope), 'Changelog review')
  const search = async () => (await m.history.search(scope, 'changelog')).records.length
  assert.equal(await search(), 1)
  assert.match(m.context(reader), /Changelog review/)

  m.state.set('preferences', { workspaces: ['a', 'b'] })
  bots.setWorkspaces(bot.id, [], ['b'])
  assert.equal(m.scope(agent, 'b'), scope)
  assert.equal(m.scope(delegated), undefined)
  assert.equal(m.sourceAllowed(segment.source), false)
  assert.equal(m.history.valid(session, segment), false)
  assert.equal(await search(), 0)
  assert.doesNotMatch(m.context(reader), /Changelog review/)
  bots.setWorkspaces(bot.id, ['b'], ['b'])
  assert.equal(await search(), 1)
  assert.match(m.context(reader), /Changelog review/)
})

test('pending corrections follow source chronology even when file names sort differently', (t) => {
  const { m, reader } = cobotFixture(t)
  const source = { sessionId: 'personal', start: 0, end: 3, origin: 'user' as const }
  m.files.append('global', 'note', { ...source, time: 1000 }, 'Correction: Luna')
  m.files.append('global', 'note', { ...source, time: 900 }, 'Mina')
  assert.deepEqual(m.contextSections(reader)[0].pendingNotes, ['Mina', 'Correction: Luna'])
})

test('unverified or mixed CoBot deliveries cannot become personal history during capture or replay', async (t) => {
  const { m, session, cwd, emit } = fixture(t)
  let known = false
  let origins: string[] = []
  m.cobot = {
    isCoBot: (id: string) => id === session.id,
    workspace: () => undefined,
    taskId: () => undefined,
    origins: () => origins,
    knownDelivery: () => known,
    allowed: () => true,
    changed: async () => {},
    close: async () => {},
  } as unknown as ProjectMemory['cobot']
  await m.update({ cobotEnabled: true })
  emit('turn/start')
  emit('user/message', { id: 'delivery', source: { kind: 'schedule' }, content: [{ type: 'text', text: 'alarm' }] })
  const end = emit('turn/end')
  assert.equal(m.history.capture(session, end), undefined)
  known = true
  origins = [cwd, tempDirectory('second-')]
  assert.equal(m.history.capture(session, end), undefined)
  assert.deepEqual(m.history.list('global'), [])
  origins = []
  const personal = m.history.capture(session, end)!
  assert.equal(personal.scope, 'global')
  assert.equal((await m.history.search('global', 'alarm', undefined, 0, session.id)).records.length, 1)
  known = false
  assert.deepEqual((await m.history.search('global', 'alarm', undefined, 0, session.id)).records, [])
  assert.equal(m.history.valid(session, personal), false)
})

test('a later human turn in a delegated session has user provenance', async (t) => {
  const { m, session, cwd, scope, emit, turn } = fixture(t)
  m.cobot = {
    isCoBot: () => false,
    allowed: () => true,
    workspace: () => cwd,
    taskId: () => 'work',
    close: async () => {},
  } as unknown as ProjectMemory['cobot']
  emit('turn/start')
  emit('user/message', { source: { kind: 'cobot' } })
  const delegated = m.history.capture(session, emit('turn/end'))!
  const direct = m.history.capture(session, turn('Use pnpm'))!
  assert.equal(delegated.source.origin, 'cobot')
  assert.equal(direct.source.origin, 'user')
  assert.equal(direct.source.taskId, 'work')
  m.files.append(scope, 'session', direct.source, 'delegated work')
  m.files.publish(m.files.view(scope), 'delegated work')
  m.cobot = undefined
  assert.equal(m.files.context(scope).summary, '')
  assert.equal(m.sourceAllowed(direct.source), false)
})

test('history scans a bounded number of logs and resumes even without a match', async (t) => {
  const { m, session, scope, service, turn, events } = fixture(t)
  const end = turn('same text')
  let reads = 0
  service.readSession = async (id) => {
    reads++
    return { session: { ...session.header, id }, inheritedEventCount: 0, events }
  }
  for (let i = 0; i < 12; i++) m.history.capture({ ...session, id: 'session' + i }, end)
  const miss = await m.history.search(scope, 'missing')
  assert.equal(miss.records.length, 0)
  assert.ok(reads <= 8)
  assert.ok(miss.nextOffset)
  const last = await m.history.search(scope, 'missing', undefined, miss.nextOffset)
  assert.equal(last.nextOffset, undefined)
  assert.equal(reads, 12)
  const target = ref(scope, 'session9')
  assert.equal((await m.history.search(scope, '', target)).records[0].sessionRef, target)
  assert.equal(reads, 13)
  let offset: number | undefined = 0
  const found = new Set<string>()
  while (offset !== undefined) {
    const page = await m.history.search(scope, 'same', undefined, offset)
    for (const r of page.records) found.add(r.sessionRef)
    if (page.nextOffset !== undefined) assert.ok(page.nextOffset > offset)
    offset = page.nextOffset
  }
  assert.equal(found.size, 12)
  const ranges = await m.history.searchRanges(scope, 'same', 'A')
  assert.ok(ranges.nextOffset)
  assert.equal(
    ranges.records.length + (await m.history.searchRanges(scope, 'same', 'A', ranges.nextOffset)).records.length,
    12
  )
})

test('one long-running session spans multiple scan pages even when only the oldest turn matches', async (t) => {
  const { m, session, scope, turn } = fixture(t)
  m.history.capture(session, turn('first turn'))
  for (let n = 0; n < 96; n++) m.history.capture(session, turn('later turn'))
  const page = await m.history.search(scope, 'first')
  assert.deepEqual(page.records, [])
  assert.ok(page.nextOffset)
  const next = await m.history.search(scope, 'first', undefined, page.nextOffset)
  assert.equal(next.records.length, 1)
  assert.equal(next.nextOffset, undefined)
})

test('cleanup locates redacted excerpts without exposing credentials, other providers or blocked turns', async (t) => {
  const { m, session, scope, turn, events } = fixture(t)
  const extracted = m.history.capture(session, turn('address omittable'))!
  m.history.done([extracted])
  const pending = m.history.capture(session, turn('address pending'))!
  const hidden = m.history.capture(session, turn('address blocked'))!
  const otherEnd = turn('address foreign')
  events.at(-2)!.data.message!.source!.provider = 'B'
  m.history.capture(session, otherEnd)
  const credential = m.history.capture(session, turn('DB_PASSWORD=opaqueSecret99'))!
  m.files.forget(scope, [hidden.source])
  assert.deepEqual((await m.history.search(scope, 'address')).records, [])
  const ranges = await m.history.searchRanges(scope, 'address', 'A')
  assert.deepEqual(
    ranges.records.map((r) => r.segment.source),
    [pending.source, extracted.source]
  )
  assert.doesNotMatch(JSON.stringify(ranges), /foreign|blocked/)
  for (const query of ['opaqueSecret99', 'DB_PASSWORD=[REDACTED]']) {
    const hit = (await m.history.searchRanges(scope, query, 'A')).records[0]
    assert.equal(hit.segment.source.start, credential.source.start)
    assert.equal(hit.excerpt, 'DB_PASSWORD=[REDACTED]')
  }
  assert.equal((await m.history.searchRanges(scope, 'address', 'B')).records.length, 1)
  m.state.set('preferences', { memory: { provider: 'A', model: 'large' }, allowCrossProvider: true })
  assert.equal((await m.history.searchRanges(scope, 'address', 'A')).records.length, 3)
  assert.equal((await m.history.searchRanges(scope, 'address', 'B')).records.length, 1)
  await assert.rejects(m.history.searchRanges(scope, '', 'A'), /invalid_query/)
})

test('query hits the middle of a long result immediately and a reference still replays the entire turn', async (t) => {
  const { m, session, scope, emit, turn, events } = fixture(t)
  const line = 'a'.repeat(19000) + 'middle_needle' + 'b'.repeat(19000)
  const end = turn('inspect the result', () => {
    emit('user/message', { source: { kind: contextKind }, content: [{ type: 'text', text: 'superseded' }] })
    emit('tool/call', { name: 'memory_read', arguments: '{}', callId: 'memory' })
    emit('tool/result', {
      message: { toolCallId: 'memory', content: [{ type: 'text', text: 'previously_forgotten' }] },
    })
    emit('tool/call', { name: 'bash', arguments: 'pnpm test', callId: 'run' })
    emit('tool/result', { message: { toolCallId: 'run', content: [{ type: 'text', text: line }] } })
  })
  const segment = m.history.capture(session, end)!
  assert.doesNotMatch(JSON.stringify(passages(events, segment.source)), /superseded|previously_forgotten/)
  assert.deepEqual((await m.history.search(scope, 'previously_forgotten')).records, [])
  const hit = await m.history.search(scope, 'MIDDLE_NEEDLE')
  assert.match(JSON.stringify(hit), /middle_needle/)
  assert.ok(JSON.stringify(hit).length < 2000)
  assert.equal(hit.nextOffset, undefined)
  const direct = await m.history.search(scope, '', hit.records[0].sessionRef, 0, undefined, true)
  assert.equal(direct.nextOffset, undefined)
  assert.deepEqual(direct.records[0].passages, [{ seq: 1, role: 'user', text: 'inspect the result' }])
  let offset: number | undefined = 0
  const pieces: string[] = []
  while (offset !== undefined) {
    const page = await m.history.search(scope, '', hit.records[0].sessionRef, offset)
    assert.ok(page.records.length)
    assert.ok(JSON.stringify(page).length <= 24000)
    pieces.push(...page.records.flatMap((r) => r.passages.filter((p) => p.role === 'tool-result').map((p) => p.text)))
    if (page.nextOffset !== undefined) assert.ok(page.nextOffset > offset)
    offset = page.nextOffset
  }
  assert.equal(pieces.join(''), line)
  await assert.rejects(m.history.search(scope, 'needle', undefined, -1), /invalid_query/)
})

test('pending cleanup defers unrelated turns, while skipped scopes and private turns remain absent', async (t) => {
  const { m, session, scope, emit, turn } = fixture(t)
  m.files.forget(scope, [{ sessionId: session.id, start: 0, end: 3 }])
  assert.equal(m.history.capture(session, turn('private')), undefined)
  const other = m.history.capture(session, turn('retain'))!
  assert.equal(m.history.authorized(other), false)
  m.files.clean(m.files.view(scope, true), '', {})
  assert.equal(m.history.authorized(other), true)
  assert.deepEqual((await m.history.search(scope, 'private')).records, [])
  assert.equal((await m.history.search(scope, 'retain')).records.length, 1)
  assert.equal(
    m.history.capture(
      session,
      turn('mixed', () => emit('workspace-root/change', { cwd: tempDirectory('nested-') }))
    ),
    undefined
  )
})

test('recovery retries a transient error reading a covered session', async (t) => {
  const { m, service, session, scope, turn } = fixture(t)
  turn('covered work')
  m.files.append(
    scope,
    'session',
    {
      sessionId: session.id,
      project: scope,
      origin: 'user',
      start: 0,
      end: 3,
      time: 103,
    },
    'Covered work'
  )
  const read = service.readSession
  service.readSession = async () => {
    throw Error('temporarily unavailable')
  }
  await m.history.recover()
  assert.equal(m.history.list(scope).length, 0)
  service.readSession = read
  await m.history.recover()
  assert.equal(m.history.list(scope).length, 1)
  assert.equal(m.history.list(scope, true).length, 0)
})

test('recovery only indexes turns covered by a session file and closes interrupted privacy ranges', async (t) => {
  const { m, session, scope, turn } = fixture(t)
  turn('before activation')
  turn('published')
  turn('earlier')
  turn('ask to suppress earlier too')
  m.enable(scope, false)
  assert.equal(m.history.capture(session, turn('memory disabled')), undefined)
  m.enable(scope, true)
  m.files.append(
    scope,
    'session',
    {
      sessionId: session.id,
      start: 4,
      end: 7,
      project: scope,
      origin: 'user',
      time: 107,
    },
    'Published'
  )
  m.files.forget(scope, [{ sessionId: session.id, start: 8, openAt: 12, end: Number.MAX_SAFE_INTEGER }])
  await m.history.recover()
  assert.deepEqual(m.files.ranges(scope), [{ sessionId: session.id, start: 8, end: 15 }])
  m.files.clean(m.files.view(scope, true), '', {})
  assert.deepEqual(
    m.history.list(scope).map((s) => s.source.start),
    [4]
  )
  assert.deepEqual(m.history.list(scope, true), [])
  assert.deepEqual((await m.history.search(scope, 'before activation')).records, [])
  assert.deepEqual((await m.history.search(scope, 'earlier')).records, [])
  assert.deepEqual((await m.history.search(scope, 'memory disabled')).records, [])
  assert.equal((await m.history.search(scope, 'published')).records.length, 1)
})
