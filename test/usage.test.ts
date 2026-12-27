import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import type { Agent, Host, HostEvent, Message } from '../src/host.ts'
import type { Experiments } from '../src/cobot-context.ts'
import { digest } from '../src/domain.ts'
import { hostModel, memoryJobs, type Sdk } from '../src/model.ts'
import { ProjectMemory } from '../src/service.ts'
import { instructions } from '../src/prompts.ts'
import { tokens } from '../src/material.ts'
import { mobileUsage, recordConnector, recordIdle, registerUsage } from '../src/usage.ts'
import { traceView } from '../src/usage-trace.ts'
import { measure, policyOf, report, type StreamRequest } from '../src/usage-metrics.ts'
import { tempDirectory } from './temp-directory.ts'

const route = { provider: 'offline', model: 'tiny' }
const text = (value: string) => [{ type: 'text', text: value }]
const input = (kind: string, value = 'PRIVATE-CONTENT') => ({ role: 'user', source: { kind }, content: text(value) })
const usage = { inputTokens: 37, cacheReadTokens: 101, cacheWriteTokens: 7, outputTokens: 20, reasoningTokens: 9 }
const finish = { type: 'finish', reason: { kind: 'stop' } }
const chunks = [{ type: 'usage', usage }, finish]

function fixture(t: TestContext, experiments: Experiments = {}, profile = tempDirectory('usage-')) {
  const workspace = { id: 'ws', title: 'Visible', path: tempDirectory('ws-'), sessionIds: ['ordinary', 'delegate'] }
  const denied = new Set<string>()
  const listeners = new Map()
  const agents = new Map(['ordinary', 'delegate', 'cobot'].map(id => [id, {
    id, session: { id, header: { cwd: workspace.path }, snapshotEvents: () => [] },
  }]))
  const services: Record<string, unknown> = {
    remoteAccess: { allows: ({ id, kind }) => !denied.has(id || kind) },
    workspaceRegistry: { list: () => [workspace] },
  }
  const ctx = {
    get: (key: string) => services[key],
    agents,
    on: (key: string, fn: Function) => listeners.set(key, fn),
    workingDirectory: { get: session => session.header.cwd },
    logger: { warn() {} },
  } as unknown as Host
  const memory = new ProjectMemory(ctx, profile, () => assert.fail('unexpected model call'))
  t.after(() => memory.close())
  const scope = memory.project(workspace.path)!.id
  memory.state.set('cobotSession', 'cobot')
  memory.cobot = {
    isCoBot: id => id === 'cobot',
    taskId: id => id === 'delegate' ? 'task' : undefined,
    workspace: id => id === 'delegate' ? workspace.path : undefined,
    allowed: path => path === workspace.path && !denied.has('grant'),
    close: async () => {},
  } as typeof memory.cobot
  const store = registerUsage(memory, experiments)
  const stream = (req: unknown, next: () => AsyncIterable<unknown>) =>
    listeners.get('llm/stream')({ ...route, ...req }, next)
  async function send(req: unknown, results: unknown[] = chunks) {
    const response = stream(req, async function* () { yield* results })
    const output = []
    for await (const item of response) output.push(item)
    assert.deepEqual(output, results)
  }
  const row = (kind: string) => store.view().rows.find(r => r.kind === kind)!
  return { memory, workspace, listeners, agents, scope, store, send, stream, row, denied, services }
}

test('one count per stream, final valid usage, failed retries, missing usage and idle no-op', async t => {
  const { memory, store, send, row, stream } = fixture(t)
  const request = { sessionId: 'cobot', messages: [input('user')] }
  assert.deepEqual(store.view().rows, [])
  await send(request, [
    { type: 'text-delta', text: 'PRIVATE-REPLY' },
    { type: 'usage', usage: { inputTokens: 1, outputTokens: 1 } },
    { type: 'usage', usage },
    { type: 'usage', usage: { ...usage, totalTokens: 3 } },
    { type: 'finish', reason: { kind: 'error' } },
  ])
  await send(request)
  await send(request, [finish])
  await assert.rejects(async () => {
    for await (const _ of stream(request, async function* () { throw Error('adapter') })) assert.fail()
  }, /adapter/)
  const a = row('chat')
  assert.deepEqual([a.calls, a.reports, a.cacheReports, a.failed, a.firstSamples], [4, 2, 2, 2, 1])
  assert.deepEqual([a.input, a.output, a.hit, a.miss], [290, 40, 202, 88])
  assert.equal(store.view().diagnostics.find(r => r.change === 'unchanged')?.calls, 3)
  recordIdle(memory)
  assert.equal(row('followup').skipped, 1)
  assert.equal(row('followup').calls, 0)
  assert.equal(row('followup').reports, 0)
  assert.doesNotMatch(JSON.stringify(memory.state.db.prepare('SELECT * FROM cobot_usage').all()),
    /PRIVATE|Visible|ordinary|delegate|ws-|tiny|offline/)
})

test('memory share includes only the plugin fragments actually present in ordinary project requests', async t => {
  const { send, row, scope, store } = fixture(t)
  const tool = { name: 'memory_search', description: 'schema' }
  const request = {
    sessionId: 'ordinary',
    tools: [tool, { name: 'unrelated' }],
    messages: [
      { role: 'system', content: text('unrelated\n' + instructions) }, input('cobot-memory-context', '张三'),
      input('user'), { role: 'assistant', content: [
        { type: 'tool-call', name: 'memory_search', id: 'a' },
        { type: 'tool-call', name: 'other', id: 'b' },
      ] },
      { role: 'tool', toolCallId: 'a', content: text('retrieved') },
      { role: 'tool', toolCallId: 'b', content: text('irrelevant') },
    ],
  }
  await send(request)
  await send(request, [finish])
  const r = row('project')
  assert.equal(r.calls, 2)
  assert.equal(r.input, 145)
  assert.equal(r.scope, scope)
  assert.equal(r.prompt, 2 * (tokens(instructions) + tokens(JSON.stringify(tool))))
  assert.equal(r.context, 4)
  assert.equal(r.retrieval, 2 * tokens('retrieved'))
  assert.equal(r.estimateReported, (r.prompt + r.context + r.retrieval) / 2)
  assert.deepEqual(store.view().scopes, [{ id: scope, title: 'Visible' }])
})

test('skill inputs count only published rows and native loads, without inflating memory or reported totals', async t => {
  const { send, row, memory, denied } = fixture(t)
  const name = 'cobot-learned-release'
  const line = '- `' + name + '`: 检查版本'
  const catalog = {
    role: 'user', source: { kind: 'skill-catalog', entries: [{ name, description: '检查版本' }] },
    content: text(['<available_skills>', line, '- `cobot-learned-missing`: skip',
      '- `cobot-avatar-creator`: skip', '</available_skills>'].join('\n')),
  }
  const body = ['<skill_content name="' + name + '">', '<skill_resources>',
    'Resources for this skill are managed by provider "dsh-cobot-learned".',
    'Load referenced resources only as needed.', '</skill_resources>', '',
    '<skill_instructions>', 'PRIVATE-STEP', '</skill_instructions>', '</skill_content>'].join('\n')
  const tool = { name: 'memory_skill', description: 'Manage skills' }
  const result = (id: string, value: string) => ({ role: 'tool', toolCallId: id, content: text(value) })
  const messages = [
    input('user', body), catalog, { role: 'assistant', content: [
      { type: 'tool-call', name: 'skill', id: 'a' }, { type: 'tool-call', name: 'other', id: 'b' },
      { type: 'tool-call', name: 'skill', id: 'c' }, { type: 'tool-call', name: 'skill', id: 'd' },
      { type: 'tool-call', name: tool.name, id: 'e' },
    ] },
    result('a', body), result('b', body), result('c', body.replace('dsh-cobot-learned', 'other')),
    { ...result('d', body), isError: true }, result('e', 'draft saved'), result('a', body),
  ]
  for (let n = 0; n < 2; n++) await send({ sessionId: 'ordinary', messages, tools: [tool] })
  const r = row('project')
  assert.equal(r.skillCatalog, 2 * tokens(line + '\n'))
  assert.equal(r.skillBody, 2 * tokens(body))
  assert.equal(r.skillTools, 2 * (tokens(JSON.stringify(tool)) + tokens('draft saved')))
  assert.deepEqual([r.estimateReported, r.retrieval, r.prompt, r.context], [0, 0, 0, 0])
  assert.deepEqual([r.input, r.output], [290, 40])
  await send({ sessionId: 'delegate', messages: [input('cobot'),
    { ...input('skill-invocation', body), source: { kind: 'skill-invocation', name } }] })
  assert.equal(row('delegated').skillBody, tokens(body))
  assert.doesNotMatch(JSON.stringify(memory.state.db.prepare('SELECT * FROM cobot_usage').all()), /PRIVATE|release|检查版本/)
  denied.add('grant')
  assert.equal(row('delegated'), undefined)
})

test('usage rounds retain the original turn through retries, steers and connector reads without duplicating totals', async t => {
  const { agents, memory, send, store, row, denied } = fixture(t)
  const agent = agents.get('cobot') as Agent
  const at = Date.now() - 1000
  const events: HostEvent[] = [
    { type: 'turn/start', seq: 0, time: at, data: {} },
    { type: 'user/message', seq: 1, data: input('schedule') },
  ]
  agent.session.snapshotEvents = () => events
  const request = { sessionId: 'cobot', messages: [input('schedule')] }
  await send(request)
  recordConnector(memory, agent, 0)
  recordConnector(memory, agent, 0)
  events.push({ type: 'assistant/message', seq: 2, data: {} },
    { type: 'user/message', seq: 3, data: input('user') })
  await send({ ...request, messages: [] }, [{ type: 'finish', reason: { kind: 'error' } }])
  await send({ ...request, messages: [input('user')], model: 'fallback' })
  await send({ ...request, purpose: 'compaction' })
  recordIdle(memory)
  events.push({ type: 'turn/end', seq: 4, data: {} }, { type: 'turn/start', seq: 5, time: at + 100, data: {} },
    { type: 'user/message', seq: 6, data: input('user') })
  await send({ ...request, messages: [input('user')] })
  recordConnector(memory, agent, 0) // delayed result cannot move to the new turn
  const { rounds } = store.view()
  assert.equal(rounds.length, 3)
  assert.equal(rounds[0].kind, 'compaction')
  assert.equal(rounds[0].connectorCalls, null)
  assert.equal(rounds[1].kind, 'chat')
  assert.equal(rounds[1].connectorCalls, 0)
  assert.deepEqual(rounds[2], {
    kind: 'followup', date: store.view().today, at, calls: 3, reports: 2, failed: 1,
    cacheReports: 2, input: 290, output: 40, hit: 202, miss: 88, connectorCalls: 2,
  })
  assert.equal(row('followup').input, 290)
  assert.equal(row('followup').skipped, 1)
  assert.equal(row('chat').calls, 1)
  assert.equal(store.view().diagnostics.reduce((n, r) => n + r.calls, 0), 5)
  assert.doesNotMatch(JSON.stringify(rounds), /PRIVATE|fallback|session|turn|cobot/)
  denied.add('cobot')
  assert.deepEqual(store.view().rounds, [])
})

test('one origin per request, distinguishing delegation, owner takeover, scheduled tasks and compaction', async t => {
  const { agents, listeners, send, row, store, denied } = fixture(t)
  await send({ sessionId: 'delegate', messages: [input('cobot')] })
  await send({ sessionId: 'delegate', messages: [input('cobot'), input('user')] })
  await send({ sessionId: 'delegate', messages: [input('user'), input('goal')] })
  const compact = { sessionId: 'delegate', messages: [input('user')], purpose: 'compaction' }
  await listeners.get('agent/pre-step')({ agent: agents.get('delegate'), messages: [input('goal')] }, () => send(compact))
  await send(compact)
  await send({ sessionId: 'cobot', messages: [input('schedule')] })
  await send({ sessionId: 'cobot', messages: [input('schedule'), input('user')] })
  await send({ sessionId: 'cobot', messages: [], purpose: 'compaction' })
  await send({ sessionId: 'cobot', messages: [], purpose: 'title' })
  assert.deepEqual([row('delegated').calls, row('project').calls], [3, 2])
  assert.deepEqual([row('delegated').compressions, row('project').compressions], [1, 1])
  assert.equal(row('followup').calls, 1)
  assert.equal(row('chat').calls, 1)
  assert.equal(row('compaction').calls, 1)
  assert.equal(row('unknown').calls, 1)
  assert.equal(store.view().rows.reduce((n, r) => n + r.calls, 0), 9)
  denied.add('grant')
  assert.equal(row('delegated'), undefined)
  denied.add('delegate')
  assert.equal(row('project'), undefined)
  denied.add('cobot')
  assert.deepEqual(store.view().rows, [])
})

test('delegated usage follows the assigning bot for each visible session in a shared workspace', async t => {
  const { memory, workspace, send, row, denied, store } = fixture(t)
  const allowed = new Set(['delegate'])
  memory.cobot!.taskId = id => 'task-' + id
  memory.cobot!.workspace = () => workspace.path
  memory.cobot!.allowed = (path, sessionId) => path === workspace.path && allowed.has(sessionId ?? 'main')
  const submit = (sessionId: string) => send({ sessionId, messages: [input('cobot')] })
  await submit('delegate')
  await submit('ordinary')
  assert.equal(row('delegated').calls, 1)
  allowed.add('ordinary')
  assert.equal(row('delegated').calls, 1, 'the previously denied request was not counted')
  await submit('ordinary')
  assert.equal(row('delegated').calls, 2)

  // The stored digest resolves only to a still-visible host session, even if
  // both assignments belong to the same project and the main assistant has access.
  allowed.add('main')
  allowed.delete('delegate')
  assert.equal(row('delegated').calls, 1)
  denied.add('ordinary')
  assert.deepEqual(store.view({ compact: true }).rows, [])
  denied.clear()
  allowed.delete('ordinary')
  assert.deepEqual(store.view().rows, [])
  assert.deepEqual(store.view().diagnostics, [])
  assert.deepEqual(store.view().scopes, [])
  allowed.add('delegate')
  assert.equal(row('delegated').calls, 1)
  memory.state.db.prepare("UPDATE cobot_usage SET session = '' WHERE session = ?").run(digest('delegate'))
  assert.deepEqual(store.view().rows, [])
})

test('concurrent memory jobs retain private local attribution over complete streams', async t => {
  const { memory, scope, services, stream, row, denied, store } = fixture(t)
  const sdk = {
    createUserMessage: (m: Message) => ({ role: 'user', ...m }),
    BlockAssembler: class {
      push() {}
      blocks() { return text('{}') }
    },
  } as unknown as Sdk
  services.llm = {
    stream(request: StreamRequest) {
      assert(!JSON.stringify(request).includes(scope), 'storage id is not included in the provider payload')
      return stream(request, async function* () { yield* chunks })
    },
  }
  const model = hostModel(memory.ctx, sdk)
  await Promise.all((['extract', 'organize', 'clean'] as const).map(kind =>
    model({ signal: new AbortController().signal, route, system: '', check() {}, kind, input: {}, scope: kind === 'clean' ? 'global' : scope })
  ))
  assert.equal(row('extract').scope, scope)
  assert.equal(row('organize').scope, scope)
  assert.equal(row('clean').scope, 'global')
  denied.add('ws')
  assert.deepEqual(store.view().rows.map(r => r.kind), ['clean'])
  assert.deepEqual(store.view().scopes, [{ id: 'global', title: '' }])
  denied.add('global')
  assert.throws(() => store.view(), /unavailable/)
})

test('mobile accounting reports only the current CoBot session by local date and rechecks access on cache hits', async t => {
  const { memory, store, send, denied, services } = fixture(t)
  memory.state.set('usageSince', '2000-01-01')
  const { dates } = store.view({ days: 30 })
  const request = { sessionId: 'cobot', messages: [input('user')] }
  const move = memory.state.db.prepare('UPDATE cobot_usage SET date = ? WHERE date = ?')
  await send(request)
  move.run(dates[22], dates[29]) // just outside the window
  await send(request)
  move.run(dates[23], dates[29])
  await send(request)
  memory.state.db.prepare("UPDATE cobot_usage SET session = 'previous-session' WHERE date = ?").run(dates[29])
  await send({ sessionId: 'ordinary', messages: [input('user')] })
  await send({ sessionId: 'delegate', messages: [input('cobot')] })
  await send({ ...request, purpose: 'title' })
  await send(request, [finish])
  await send({ ...request, messages: [input('schedule')] })
  await send({ ...request, purpose: 'compaction' })
  const read = () => mobileUsage(memory, 'cobot')
  const days = dates.slice(-7).map((date, i) => {
    const reports = i === 6 ? 2 : i === 0 ? 1 : 0
    return { date, input: reports * 145, output: reports * 20, reports }
  })
  assert.deepEqual(read(), days)
  assert.equal(mobileUsage(memory, 'ordinary'), undefined)
  denied.add('cobot')
  assert.equal(read(), undefined)
  denied.clear()
  const registry = services.workspaceRegistry as { archivedSessionIds?: string[] }
  registry.archivedSessionIds = ['cobot']
  assert.equal(read(), undefined)
  registry.archivedSessionIds = []
  await send(request)
  assert.deepEqual(read()?.at(-1), { date: dates[29], input: 435, output: 60, reports: 3 })
  await send(request)
  memory.state.db.exec('DROP TABLE cobot_usage')
  assert.equal(read(), undefined)
})

test('usage history is local-day bounded and statistics failures cannot break the stream', async t => {
  const { memory, send, store } = fixture(t)
  assert.equal(store.view().dates.length, 1)
  assert.throws(() => store.view({ days: -1 }), /invalid_input/)
  memory.state.set('usageSince', '2000-01-01')
  const request = { sessionId: 'ordinary', messages: [input('user')] }
  await send(request)
  const days = store.view({ days: 30 }).dates
  assert.equal(days.length, 30)
  memory.state.db.prepare('UPDATE cobot_usage SET date=?').run(days[23])
  assert.equal(store.view({ days: 7 }).rows.length, 1)
  assert.equal(store.view({ days: 1 }).rows.length, 0)
  memory.state.db.exec('DROP TABLE cobot_usage')
  await send(request)
  recordIdle(memory)
})

test('unreported cache stays unknown and malformed totals are never counted', () => {
  assert.deepEqual(report({ inputTokens: 42, outputTokens: 10 }),
    { input: 42, output: 10, reports: 1, cacheReports: 0, hit: 0, miss: 0 })
  assert.deepEqual(report({ inputTokens: 1, outputTokens: 2, cacheReadTokens: 0, totalTokens: 3 }),
    { input: 1, output: 2, reports: 1, cacheReports: 1, hit: 0, miss: 1 })
  assert.equal(report({ ...usage, cacheWriteTokens: -3 }), undefined)
  assert.equal(report({ ...usage, totalTokens: 1 }), undefined)
  assert.equal(report({ inputTokens: 0, outputTokens: 0 }), undefined)
})

test('prefix comparisons use only adjacent same-session blocks and avoid recording their contents', () => {
  const request = { ...route, messages: [input('user', 'keep'), input('cobot-memory-context', 'PRIVATE')] }
  const first = measure(request, undefined, 500)
  const next = measure({ ...request, messages: [input('user', 'keep'), input('cobot-memory-context', 'changed')] }, first.current, 603)
  assert.equal(next.prefixTokens, 1)
  assert.equal(next.change, 'memory')
  assert.equal(next.intervalMs, 103)
  assert.equal(measure({ ...request, model: 'other' }, first.current, 700).change, 'route')
  assert.equal(measure({ ...request, tools: [{ name: 'memory_read' }] }, first.current, 800).change, 'tools')
  assert(!JSON.stringify(first.current).includes('PRIVATE'))
})

test('configured experiments never substitute for actual live route and final payload observations', async t => {
  const { agents, send, store } = fixture(t, { compression: 'early', references: true, prune: true })
  const req = { sessionId: 'cobot', messages: [input('user')] }
  await send(req)
  const first = store.view().diagnostics[0]
  assert.equal(first.requested, 'early')
  assert.equal(first.compression, 'unconfirmed')
  assert.equal(first.references, 'enabled')
  assert.equal(first.prune, 'enabled')

  const active = { auto: true, thresholdRatio: 0.8, retainRatio: 0.16, headroomTokens: 65536, modelPolicies: [
    { ...route, thresholdRatio: 128000 / 1048576, retainTokens: 32000 },
  ] }
  Object.assign(agents.get('cobot')!, { ctx: { compaction: { config: active } } })
  const projection = (id: string, data: object) => ({
    role: 'tool', toolCallId: id, content: text(JSON.stringify({ ...data, version: 'a'.repeat(64) })),
  })
  await send({ ...req, messages: [...req.messages, projection('b', { sameAsCall: 'a' }),
    projection('c', { omitted: true, conversation_search: { sessionRef: 'opaque', eventSeq: 33 } })] })
  await send({ ...req, model: 'not-tiny' })
  await send({ ...req, provider: 'other', purpose: 'compaction' })
  await send({ ...req, messages: [...req.messages, projection('x', { omitted: true }),
    input('user', JSON.stringify({ sameAsCall: 'a', version: 'b'.repeat(64) }))] })
  const rows = store.view().diagnostics
  assert.ok(rows.some(r => r.compression === 'balanced' && r.requested === 'early' &&
    r.references === 'visible' && r.prune === 'visible'))
  assert.equal(rows.filter(r => r.compression === 'default').length, 2)
  assert.equal(rows.filter(r => r.prune === 'visible' || r.references === 'visible').length, 1)
  assert.equal(store.view().rows.reduce((n, r) => n + r.calls, 0), 5)
  assert.doesNotMatch(JSON.stringify(store.view()), /opaque|PRIVATE|offline|tiny/)
})

test('compression diagnostics match each DSH default as a complete policy after route overrides', t => {
  const { memory, agents, services } = fixture(t)
  const agent = agents.get('cobot') as Agent
  const legacy = { thresholdRatio: 0.8, headroomTokens: 65536 }
  const current = { thresholdRatio: 0.9, headroomTokens: 32768, retainTail: false }
  function observed(defaults: object, override?: object) {
    const modelPolicies = override ? [{ ...route, ...override }] : []
    const config = { auto: true, retainRatio: 0.16, ...defaults, modelPolicies }
    services.agentPresets = { serviceFor: () => ({ config }) }
    return policyOf(memory.ctx, agent, { ...route, messages: [] }, {}).compression
  }
  assert.equal(observed(legacy), 'default')
  assert.equal(observed(current), 'default')
  assert.equal(observed(current, { headroomTokens: 65536 }), 'unconfirmed')
  assert.equal(observed(current, { thresholdRatio: 0.8 }), 'unconfirmed')
  assert.equal(observed(current, { retainTail: true }), 'unconfirmed')
  assert.equal(observed(current, { retainTokens: 32000 }), 'unconfirmed')
  assert.equal(observed(current, { retainRatio: 0.03 }), 'unconfirmed')
})

test('an isolated preset revision takes precedence over other engines and tolerates unavailable services', async t => {
  const { agents, services, send, store, row } = fixture(t, { compression: 'balanced' })
  const agent = agents.get('cobot')
  Object.assign(agent!, { ctx: { compaction: { config: { auto: false } } } })
  const req = { sessionId: 'cobot', messages: [input('user')] }
  const isolated = { config: {
    auto: true, thresholdRatio: 0.8, retainRatio: 0.16, headroomTokens: 65536,
    modelPolicies: [{ ...route, thresholdRatio: 5 / 64, retainRatio: 0.03 }],
  } }
  services.agentPresets = { serviceFor: (target: unknown, name: string) =>
    target === agent && name === 'compaction' ? isolated : undefined }
  await send(req)
  assert.equal(store.view().diagnostics[0].compression, 'early')
  services.agentPresets = { serviceFor: () => undefined }
  await send(req)
  services.agentPresets = { serviceFor: () => { throw Error('no injection') } }
  await send(req)
  assert.equal(store.view().diagnostics.find(r => r.compression === 'unconfirmed')?.calls, 2)
  delete services.agentPresets
  await send(req)
  assert.equal(store.view().diagnostics.find(r => r.compression === 'disabled')?.calls, 1)
  assert.equal(row('chat').calls, 4)
})

test('pre-experiment daily rows survive migration and retain unknown strategy metadata', async t => {
  const profile = tempDirectory('usage-migrate-')
  const previous = fixture(t, {}, profile)
  await previous.send({ sessionId: 'cobot', messages: [input('user')] })
  const db = previous.memory.state.db
  const old = db.prepare('PRAGMA table_info(cobot_usage)').all()
    .map(c => c.name).filter(key => !['requested', 'compression', 'references', 'prune', 'skillCatalog', 'skillBody', 'skillTools'].includes(key))
  db.exec(`CREATE TABLE old_usage AS SELECT ${old.join(',')} FROM cobot_usage;
    DROP TABLE cobot_usage; ALTER TABLE old_usage RENAME TO cobot_usage;`)
  const restored = fixture(t, { compression: 'balanced' }, profile)
  assert.equal(restored.store.view().diagnostics[0].requested, 'unknown')
  assert.equal(restored.row('chat').input, 145)
  assert.equal(restored.row('chat').skillBody, 0)
  await restored.send({ sessionId: 'cobot', messages: [input('user')] })
  assert.equal(restored.store.view().diagnostics.length, 2)
  assert.equal(restored.row('chat').input, 290)
})

test('daily usage recorded before turn tracking keeps its policy and counts but has no invented rounds', async t => {
  const profile = tempDirectory('usage-turn-migrate-')
  const previous = fixture(t, { compression: 'balanced' }, profile)
  await previous.send({ sessionId: 'cobot', messages: [input('user')] })
  const db = previous.memory.state.db
  const columns = db.prepare('PRAGMA table_info(cobot_usage)').all()
    .map(c => c.name).filter(k => !['turn', 'at', 'connectorCalls'].includes(k)).map(k => '"' + k + '"')
  db.exec(`CREATE TABLE old_usage AS SELECT ${columns.join(',')} FROM cobot_usage;
    DROP TABLE cobot_usage; ALTER TABLE old_usage RENAME TO cobot_usage;`)
  const restored = fixture(t, { compression: 'balanced' }, profile)
  assert.deepEqual(restored.store.view().rounds, [])
  assert.equal(restored.store.view().diagnostics[0].requested, 'balanced')
  assert.equal(restored.row('chat').input, 145)
  const agent = restored.agents.get('cobot') as Agent
  agent.session.snapshotEvents = () => [{ type: 'turn/start', seq: 7, data: {}, time: Date.now() }]
  await restored.send({ sessionId: 'cobot', messages: [input('user')] })
  const { rounds } = restored.store.view()
  assert.equal(rounds.length, 1)
  assert.equal(rounds[0].input, 145)
  assert.equal(restored.row('chat').input, 290)
})

test('zero cache hits and incomplete splits keep the provider total without inventing cache coverage', () => {
  const base = { inputTokens: 50, outputTokens: 6 }
  assert.deepEqual(report({ ...base, totalTokens: 56 }),
    { input: 50, output: 6, hit: 0, miss: 50, reports: 1, cacheReports: 1 })
  assert.deepEqual(report({ ...base, totalTokens: 80 }),
    { input: 74, output: 6, hit: 0, miss: 0, reports: 1, cacheReports: 0 })
  for (const cache of [{ cacheReadTokens: 20 }, { cacheWriteTokens: 4 }])
    assert.deepEqual(report({ ...base, ...cache, totalTokens: 80 }),
      { input: 74, output: 6, hit: 20, miss: 54, reports: 1, cacheReports: 1 })
  for (const totalTokens of [55, 56.2, '56', Number.MAX_SAFE_INTEGER + 1])
    assert.equal(report({ ...base, totalTokens }), undefined)
  assert.equal(report({ ...base, cacheReadTokens: 3, cacheWriteTokens: 0, totalTokens: 60 }), undefined)
})

test('group coordination, speakers, memory and assignment share one run with private identities and live access', async t => {
  const { memory, send, store, denied } = fixture(t)
  const bot = 'PRIVATE-bot', room = 'PRIVATE-room', run = 'PRIVATE-run', task = 'PRIVATE-task'
  const catalog = { bots: [{ id: bot, name: 'Reviewer', avatar: 3 }],
    rooms: [{ id: room, name: 'Visible team', type: 'group' as const }] }
  memory.cobot!.usageCatalog = () => catalog
  memory.cobot!.usageAssignment = () => ({ bot, room, run, task })
  for (const purpose of ['coord', undefined, 'followup', 'organize'] as const) {
    const signal = new AbortController().signal
    const kind = purpose === 'organize' ? 'organize' : 'chat'
    memoryJobs.set(signal, { kind, usageOrigin: {
      bot: purpose === 'coord' || kind === 'organize' ? 'system' : bot, room, run,
      purpose: purpose === 'organize' ? undefined : purpose,
    } })
    await send({ signal, messages: [input('cobot-' + kind)] })
  }
  await send({ sessionId: 'delegate', messages: [input('cobot')] })
  await send({ sessionId: 'ordinary', messages: [input('user')] })
  await send({ messages: [input('user')] })
  const view = store.view()
  const entries = view.entries!
  assert.deepEqual(entries.map(row => row.kind).sort(), ['chat', 'coord', 'delegated', 'followup', 'organize'])
  assert.deepEqual([...new Set(entries.map(row => row.run))], [digest(run)])
  assert.equal(entries.filter(r => r.bot === digest(bot)).length, 3)
  assert.equal(entries.filter(r => r.roomType === 'group').length, 4)
  assert.equal(entries.find(r => r.kind === 'delegated')?.task, digest(task))
  assert.equal(entries.reduce((n, r) => n + r.input + r.output, 0), 825)
  assert.ok(entries.every(r => !r.legacy && r.journal && r.chatTarget === digest(room)))
  assert.equal(traceView(memory).target(digest(room)), room)
  assert.doesNotMatch(JSON.stringify(view), /PRIVATE/)
  assert.doesNotMatch(JSON.stringify(memory.state.db.prepare('SELECT * FROM cobot_usage').all()), /PRIVATE|Reviewer|Visible/)
  const compact = store.view({ compact: true })
  assert.deepEqual(compact.rows, view.rows)
  assert(!compact.entries)
  denied.add('grant')
  assert.equal(store.view().entries!.length, 4)
  catalog.rooms.length = 0
  assert.deepEqual(store.view().entries, [])
  assert.equal(traceView(memory).target(digest(room)), undefined)
  assert.deepEqual(store.view({ compact: true }).rows.map(r => r.kind).sort(), ['project', 'unknown'])
})

test('disabled activity does not backfill on re-enable, cancellation preserves actual reported usage', async t => {
  const { memory, store, send, stream } = fixture(t)
  const req = { sessionId: 'cobot', messages: [input('user')] }
  await send(req, [chunks[0], { type: 'finish', reason: { kind: 'aborted' } }])
  memory.activity.setEnabled(false)
  await send(req)
  const response = stream(req, async function* () {
    memory.activity.setEnabled(true)
    yield* chunks
  })
  for await (const _ of response) { /* drain */ }
  await send(req, [finish])
  const entries = store.view().entries!
  assert.equal(entries.length, 4)
  assert.equal(entries.filter(r => r.journal).length, 2)
  const cancelled = entries.find(r => r.cancelled)!
  assert.deepEqual([cancelled.failed, cancelled.reports, cancelled.input], [1, 1, 145])
  assert.equal(entries.reduce((n, r) => n + r.reports, 0), 3)
  assert.equal(new Set(entries.map(r => r.id)).size, 4)
})

test('prior turn ledger migrates in place, without inferring historical speakers or journal steps', async t => {
  const profile = tempDirectory('usage-trace-migrate-')
  const { memory, send } = fixture(t, {}, profile)
  await send({ sessionId: 'cobot', messages: [input('user')] })
  const db = memory.state.db
  db.exec("ALTER TABLE cobot_usage DROP COLUMN trace; UPDATE cobot_usage SET session = '', turn = '', calls = 3")
  const restored = fixture(t, {}, profile)
  const original = restored.store.view().entries![0]
  assert.deepEqual([original.calls, original.input, original.legacy, original.bot, original.journal, original.run],
    [3, 145, true, 'unassigned', false, ''])
  await restored.send({ sessionId: 'cobot', messages: [input('user')] })
  assert.equal(restored.store.view().entries!.length, 2)
  assert.equal(restored.row('chat').input, 290)
  assert.deepEqual(restored.store.view().rounds, [])
})

test('delegation survives history compaction, and worktree takeover remains a project request', async t => {
  const { memory, workspace, agents, send, row, store } = fixture(t)
  const agent = agents.get('delegate') as Agent
  const tree = tempDirectory('checked-out-')
  agent.session.header.cwd = tree
  memory.cobot!.location = (session, source, cwd) => session === agent.id && source === workspace.path && cwd === tree
  const events: HostEvent[] = [{ type: 'turn/start', seq: 0, data: {} }, { type: 'user/message', seq: 1, data: input('goal') }]
  agent.session.snapshotEvents = () => events
  await send({ sessionId: agent.id, messages: [] })
  events.push({ type: 'user/message', seq: 2, data: input('user') })
  await send({ sessionId: agent.id, messages: [input('goal')] })
  assert.equal(row('delegated').calls, 1)
  assert.equal(row('project').calls, 1)
  assert.equal(store.view().entries!.length, 1)
})

test('validated native drafts count as delegation while new goals in the same session do not', async t => {
  const { memory, send, row, store, agents } = fixture(t)
  memory.cobot!.usageActor = (_, message) => message.id === 'accepted' || message.source?.goalId === 'owned'
  const agent = agents.get('delegate') as Agent
  agent.session.snapshotEvents = () => [{ type: 'turn/start', seq: 1, data: {} },
    { type: 'user/message', seq: 2, data: { id: 'accepted', source: { kind: 'user' } } },
    { type: 'user/message', seq: 3, data: { source: { kind: 'cobot-memory-context' } } }]
  await send({ sessionId: 'delegate', messages: [] })
  agent.session.snapshotEvents = () => []
  for (const goalId of ['owned', 'later'])
    await send({ sessionId: 'delegate', messages: [{ ...input('goal'), source: { kind: 'goal', goalId } }] })
  assert.equal(row('delegated').calls, 2)
  assert.equal(row('project').calls, 1)
  assert.equal(store.view().entries!.length, 2)
})
