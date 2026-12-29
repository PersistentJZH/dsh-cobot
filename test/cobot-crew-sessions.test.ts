import { strict as assert } from 'node:assert'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { crewAgentRuntime } from '../src/cobot-agent-runtime.ts'
import { createCrewSession, crewAgentSource, crewSessions } from '../src/cobot-crew-sessions.ts'
import type { HostEvent } from '../src/host.ts'
import type { ProjectMemory } from '../src/service.ts'
import { State } from '../src/state.ts'
import { tempDirectory } from './temp-directory.ts'

const open = () => true
const signal = new AbortController().signal

function fixture(t: TestContext, cold = false) {
  const state = new State(tempDirectory('crew-sessions-'))
  t.after(() => state.close())
  const id = 'session', room = 'writer'
  const workspace = { id: 'docs', path: tempDirectory('crew-project-'), sessionIds: [id] }
  const header = { id, createdAt: 7, cwd: workspace.path }
  const events: HostEvent[] = [
    { seq: 0, type: 'turn/start', data: {} },
    { seq: 1, type: 'user/message', data: { source: { kind: crewAgentSource } } },
    { seq: 2, type: 'assistant/message', data: {} },
    { seq: 3, type: 'turn/end', data: { reason: { kind: 'completed' } } },
  ]
  const session = { id, header, inheritedEventCount: 0, get seq() { return events.length },
    snapshotEvents: (start = 0) => events.slice(start) }
  const agent = { id, session, status: 'idle', inbox: { nextStep: [] as object[], nextTurn: [] as object[] } }
  const agents = new Map(cold ? [] : [[id, agent]])
  const records: { header: { id: string; createdAt: number; parentSession?: string } }[] = [{ header }]
  const remove = () => {
    agents.delete(id)
    records.length = workspace.sessionIds.length = 0
    return [id]
  }
  const host = { remove, active: false, writable: true, allowed: true, support: true, onState() {} }
  const registry = { get: () => workspace, list: () => [workspace],
    archivedSessionIds: [] as string[], pinnedSessionIds: [] as string[],
    deleteSession: t.mock.fn(async (key: string) => { assert.equal(id, key); return host.remove() }) }
  const services = {
    workspaceRegistry: registry,
    sessionPersistence: { capabilities: () => ({ delete: host.support }) },
    remoteAccess: { allows: () => host.allowed },
    sessionQuery: { listSessions: async () => records },
    sessionController: {
      state: async () => {
        host.onState()
        return { cursor: session.seq - 1, active: agents.has(id), running: false,
          pendingInput: [], queue: agents.has(id) ? [] : null }
      },
    },
  }
  const ctx = { get: name => services[name], agents: { get: id => agents.get(id), list: () => [...agents.values()] },
    workingDirectory: { get: () => workspace.path }, waterfall: async () => host.active ? [{}] : [] }
  const memory = { state, ctx, permits: () => host.allowed, writable: () => host.writable,
    permissions: () => host.allowed, history: { session: async () => session } } as unknown as ProjectMemory
  const sessions = crewSessions(memory)
  const track = () => sessions.created(room, workspace, session)
  const release = t.mock.fn(async () => { agents.delete(id) })
  async function own(attachSession = async (_: string) => {}) {
    const sdk = join(state.directory, 'node_modules', '@deepseek-ai', 'dsh-agent')
    mkdirSync(sdk, { recursive: true })
    writeFileSync(join(sdk, 'index.js'), 'exports.installModelSelection = ctx => ctx.ready = true')
    Object.assign(workspace, { attachSession })
    Object.assign(services, {
      profileContext: { installAnchor: join(state.directory, 'bootstrap.js') },
      agentDefaultModel: { currentSelection: () => ({ provider: 'offline', model: 'test' }) },
      agentPresets: { resolve: async preset => ({ id: preset ?? 'default' }),
        mount: async (ctx, preset) => { assert.ok(ctx.ready); assert.equal(preset, 'default') } },
    })
    Object.assign(ctx.agents, { async create({ meta, setup, agentOptions }) {
      assert.equal(meta.cwd, workspace.path)
      assert.equal(meta.agentPreset, 'default')
      assert.equal(agentOptions.model, 'test')
      await setup({})
      return { agent, dispose: release }
    } })
    return createCrewSession(memory, id, workspace, async () => assert.fail('unexpected fallback'))
  }
  const native = () => crewSessions(memory).removeNative(room, id, open, signal, ['docs'])
  const project = (valid = open) => sessions.removeProject(id, valid, signal, { cursor: 3, created: 7 })
  return { room, id, agent, events, workspace, session, memory, agents, records, host, registry, sessions, own, release,
    services, track, native, project }
}

test('direct execution persists only private sessions and advances their cursor on reuse', async t => {
  const { memory, agents, services, workspace, sessions, room } = fixture(t)
  const sdk = join(memory.state.directory, 'node_modules', '@deepseek-ai', 'dsh-llm')
  mkdirSync(sdk, { recursive: true })
  writeFileSync(join(sdk, 'index.js'), 'let n=0;exports.createUserMessage = m => ({...m,id:String(++n)})')
  const route = { provider: 'local', model: 'test' }
  Object.assign(services, { agentPresets: { presetForSession: () => 'standard' },
    profileContext: { installAnchor: join(memory.state.directory, 'index.js') }, sessions: { flush: async () => true } })
  Object.assign(services.sessionController, {
    create({ sessionId: id }) {
      const events: HostEvent[] = []
      const append = (type: string, data: object) => events.push({ type, data, seq: events.length })
      workspace.sessionIds.push(id)
      agents.set(id, { id, session: { id, header: { id, createdAt: 9, cwd: workspace.path }, inheritedEventCount: 0,
        get seq() { return events.length }, snapshotEvents: (start = 0) => events.slice(start) },
        status: 'idle', inbox: { nextTurn: [], nextStep: [] },
        ctx: { tools: { restrict: () => () => {} } }, model: { select() {}, current: () => route },
        followup(input) { append('turn/start', {}); append('user/message', input) },
        async whenIdle() {
          append('assistant/message', { message: { content: [{ type: 'text', text: 'OK' }] } })
          append('turn/end', { reason: { kind: 'completed' } })
        } })
      return { sessionId: id }
    },
    resolveAgent: (id: string) => ({ agent: agents.get(id) }),
  })
  const runtime = crewAgentRuntime(memory)
  const send = owner => runtime.run({ room: owner, bot: { id: room }, workspace, revision: 'v1', skillIds: [] },
    { signal, route, check() {} }, 'Review', () => {}, () => {})
  await send(room)
  await send(room)
  await send('group')
  assert.deepEqual(sessions.rooms(), [room])
  assert.deepEqual(sessions.native('group'), [])
  assert.equal(sessions.native(room).length, 1)
  assert.equal(memory.state.db.prepare('SELECT cursor FROM cobot_crew_sessions').get()?.cursor, 7)
})

test('native cleanup after restart uses the host once and retires only confirmed mappings', async t => {
  for (const cold of [false, true]) {
    const f = fixture(t, cold)
    if (!cold) await f.own()
    f.track()
    assert.deepEqual(f.sessions.native(f.room), [f.id])
    assert.equal(await f.sessions.removeNative(f.room, f.id, open, signal, []), 'retained')
    assert.equal(await f.native(), 'cleaned')
    assert.deepEqual(f.sessions.rooms(), [])
    assert.equal(f.sessions.gone(f.id), false)
    assert.equal(f.registry.deleteSession.mock.callCount(), 1)
    assert.equal(f.release.mock.callCount(), cold ? 0 : 1)
  }
})

test('native cleanup protects owner changes, work in progress, child sessions and missing host support', async t => {
  const changes: ((f: ReturnType<typeof fixture>) => void)[] = [
    f => { f.events[1].data.source = { kind: 'user' } },
    f => { f.events.push({ type: 'user/message', seq: 4, data: {} }) },
    f => { f.events[2] = { type: 'agent/inbox/spliced', seq: 2,
      data: { target: 'next-turn', start: 0, inserted: [{ source: { kind: crewAgentSource } }] } } },
    f => { f.agent.inbox.nextTurn.push({}) },
    f => { f.host.active = true },
    f => { f.host.support = false },
    f => { f.workspace.path += '-replacement' },
    f => { f.registry.archivedSessionIds.push(f.id) },
    f => { f.records.push({ header: { id: 'child', parentSession: f.id, createdAt: 10 } }) },
    f => { f.host.onState = () => { f.host.allowed = false } },
    f => { f.host.onState = () => { f.host.writable = false } },
    f => { f.host.onState = () => { f.registry.pinnedSessionIds.push(f.id) } },
  ]
  for (const change of changes) {
    const f = fixture(t)
    f.track()
    change(f)
    assert.equal(await f.native(), 'retained', String(change))
    assert.equal(f.registry.deleteSession.mock.callCount(), 0)
    assert.deepEqual(f.sessions.native(f.room), [f.id])
  }
})

test('only an owned, idle writer can be released and a newly attached writer blocks deletion', async t => {
  const f = fixture(t)
  f.track()
  assert.equal(await f.native(), 'failed')
  assert.equal(f.registry.deleteSession.mock.callCount(), 0)
  await f.own()
  f.release.mock.mockImplementation(async () => { f.agents.set(f.id, { ...f.agent }) })
  assert.equal(await f.native(), 'failed')
  assert.equal(f.release.mock.callCount(), 1)
  assert.equal(f.registry.deleteSession.mock.callCount(), 0)
})

test('attachment failure releases the newly created writer without deleting any history', async t => {
  const f = fixture(t)
  await assert.rejects(f.own(async () => { throw Error('attachment failed') }), /attachment failed/)
  assert.equal(f.release.mock.callCount(), 1)
  assert.equal(f.registry.deleteSession.mock.callCount(), 0)
})

test('an interrupted native delete reconciles a confirmed absence without reissuing the deletion', async t => {
  const f = fixture(t, true)
  f.track()
  const remove = f.host.remove
  f.host.remove = () => { remove(); throw Error('connection lost') }
  assert.equal(await f.native(), 'failed')
  assert.deepEqual(f.sessions.native(f.room), [f.id])
  assert.equal(await f.native(), 'cleaned')
  assert.equal(f.registry.deleteSession.mock.callCount(), 1)
  assert.deepEqual(f.sessions.rooms(), [])
})

test('opt-in project deletion rechecks the dispatch, cursor, and deletion intent', async t => {
  const f = fixture(t, true)
  let valid = true
  f.host.onState = () => { valid = false }
  assert.equal(await f.project(() => valid), 'retained')
  assert.equal(await f.sessions.removeProject(f.id, open, signal, { created: 7, cursor: 2 }), 'retained')
  assert.equal(f.registry.deleteSession.mock.callCount(), 0)
  const remove = f.host.remove
  f.host.remove = () => { throw Error('busy') }
  assert.equal(await f.project(), 'failed')
  assert.equal(f.sessions.gone(f.id), false)
  f.events.push({ seq: 4, type: 'session/title', data: {} })
  assert.equal(await f.sessions.removeProject(f.id, open, signal, { created: 7, cursor: 4 }), 'retained')
  f.events.pop()
  f.host.remove = remove
  assert.equal(await f.project(), 'cleaned')
  assert.equal(await f.sessions.recover(f.id, signal), 'cleaned')
  assert.equal(f.sessions.gone(f.id), true)
  f.sessions.forgetProject(f.id)
  assert.equal(f.sessions.gone(f.id), false)
  assert.equal(f.registry.deleteSession.mock.callCount(), 2)
})
