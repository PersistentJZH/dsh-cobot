import { strict as assert } from 'node:assert'
import { mkdirSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { cobotCrew } from '../src/cobot-crew.ts'
import { crewReply } from '../src/cobot-crew-chat.ts'
import { crewProjects } from '../src/cobot-crew-projects.ts'
import { toolDetail, toolOutput } from '../src/cobot-crew-details.ts'
import { CrewStore } from '../src/cobot-crew-store.ts'
import { crewTools } from '../src/cobot-crew-tools.ts'
import { setDispatchPolicy, type DispatchPolicy } from '../src/cobot-dispatch-policy.ts'
import { taskItems } from '../src/cobot-items.ts'
import { Ledger } from '../src/cobot-ledger.ts'
import { projects, type Live } from '../src/cobot-projects.ts'
import { projectAnswer, taskReport } from '../src/cobot-reports.ts'
import { digest } from '../src/domain.ts'
import { messageText, type HostEvent, type Message } from '../src/host.ts'
import { Jobs } from '../src/jobs.ts'
import { chatReply } from '../src/model.ts'
import type { ProjectMemory } from '../src/service.ts'
import { State } from '../src/state.ts'
import { tempDirectory } from './temp-directory.ts'

function fixture(t: TestContext) {
  const state = new State(tempDirectory('crew-'))
  t.after(() => state.close())
  const ledger = new Ledger(state)
  const sdk = join(state.directory, 'node_modules', '@deepseek-ai', 'dsh-llm')
  mkdirSync(sdk, { recursive: true })
  writeFileSync(join(sdk, 'index.js'), 'exports.createUserMessage = m => ({ id: require("node:crypto").randomUUID(), ...m })')
  const path = tempDirectory('source-')
  const checkout = tempDirectory('tree-')
  const base = { baseCommit: 'a'.repeat(40), baseBranch: 'main' }
  const workspace = { id: 'demo', title: 'Demo', path, status: async () => 'ok', sessionIds: [] as string[] }
  const agents = new Map<string, Live>()
  const teams = new Set<string>()
  const access = { open: true, member: true, writable: true, denied: '', erased: false }
  const config = { workspaces: [workspace.id], taskBudget: 3, dailyBudget: 8 }
  function agent(id: string, cwd: string) {
    const events: HostEvent[] = []
    const nextTurn: Message[] = []
    const a: Live = {
      id, status: 'idle', session: {
        id, header: { cwd, createdAt: 1 }, inheritedEventCount: 0, snapshotEvents: () => events,
      },
      followup: msg => nextTurn.push(msg),
      cancel() { a.status = 'idle' },
      inbox: { nextTurn, nextStep: [], remove(id) {
        const i = nextTurn.findIndex(m => m.id === id)
        return i !== -1 && !!nextTurn.splice(i, 1).length
      } },
    }
    agents.set(id, a)
    return a
  }
  const owner = agent('owner', state.directory)
  state.set('cobotSession', owner.id)
  const services = {
    profileContext: { installAnchor: join(state.directory, 'index.js') },
    workspaceRegistry: { list: () => [workspace], get: id => id === workspace.id ? workspace : undefined,
      archivedSessionIds: [] as string[] },
    remoteAccess: { allows: ({ id }) => id !== access.denied },
    sessions: { flush: async () => true },
    sessionTitle: { get: () => ({ title: 'private later session title' }) },
    sessionController: {
      async create({ sessionId, workspaceId }) {
        assert.equal(workspaceId, workspace.id)
        workspace.sessionIds.push(sessionId)
        agent(sessionId, path)
        return { sessionId }
      },
      state: async () => ({ pendingInput: [] as string[] }),
    },
    agentTeams: {
      async setEnabled(a: Live, enabled: boolean) {
        assert.equal(enabled, true)
        assert.equal(a.inbox!.nextTurn.length, 0)
        teams.add(a.id)
      },
      isEnabled: (a: Live) => teams.has(a.id),
    },
    worktrees: {
      async create(target: Live, { from }: { from: string }) {
        assert.equal(target.inbox!.nextTurn.length, 0)
        assert.equal(from, base.baseCommit)
        target.session.header.cwd = checkout
        target.session.snapshotEvents().push({ seq: 0, type: 'workspace-root/change', data: { cwd: checkout } })
        return { repositoryRoot: path, path: checkout, branch: 'test-branch', baseCommit: from }
      },
    },
  }
  const memory = {
    ctx: { agents, workingDirectory: { get: s => s.header.cwd }, get: name => services[name] },
    stop: new AbortController(),
    state, settings: () => config,
    personalContext: () => undefined,
    warn: t.mock.fn(),
    route: () => ({ provider: 'offline', model: 'test' }),
    permissions: a => agents.get(a.id) === a && a.id !== access.denied,
    writable: () => access.writable,
    hidden: () => access.erased,
    projects: { checkoutBase: () => base, linkedCheckout: (root, cwd) => root === path && cwd === checkout },
  } as unknown as ProjectMemory
  const open = () => access.open
  const api = projects(memory, ledger, open)
  const items = taskItems(state, ledger, api.allowed, () => false)
  const crew = crewProjects(memory, ledger, api, async () => owner, open, items.undoDispatch)
  const input = {
    room: 'secret-room', workspaceId: workspace.id, requestId: 'private-key', text: '核对交付项',
    bot: new CrewStore(state).saveBot({ name: '小禾', role: '审核', avatar: 1, instructions: 'Private instructions',
      workspaceIds: [workspace.id] }, config.workspaces),
    worktree: true, team: true,
  }
  const controller = new AbortController()
  const send = (overrides = {}) => crew.dispatch({ ...input, ...overrides }, controller.signal, () => access.member)
  return { state, ledger, api, crew, input, send, owner, workspace, agents, teams, access, config, services, memory, controller }
}

function planner(t: TestContext, text = 'Deliver both features and run the combined checks', group = false, policy?: DispatchPolicy) {
  const f = fixture(t)
  const store = new CrewStore(f.state)
  const bot = store.saveBot({ name: 'Cafe', workspaceIds: ['demo'] }, f.config.workspaces)
  if (policy) setDispatchPolicy(f.state, bot.id, policy)
  const room = group ? store.saveGroup({ name: 'Release', members: [bot.id, 'cobot'] }).id : bot.id
  const request = store.append(room, 'user', text)
  const { tools } = crewTools(f.memory, store, { bot, room, groupDelegate: group, direct: true, request, projects: f.crew,
    signal: f.controller.signal, validate() {}, report: async () => {},
    access: { enabled: () => [], origins: () => [] } as any, automations: {} as any })
  const run = (args: any) => tools.cobot_task.run({ workspace: 'demo', ...args })
  const delegate = (key: string, overrides = {}) => run({ action: 'delegate', key, title: key, brief: 'Implement ' + key,
    worktree: true, team: key === 'pricing', ...overrides })
  return { ...f, store, room, bot, request, delegate, run, taskTool: tools.cobot_task }
}

function finish(f: ReturnType<typeof planner>, sessionId: string, text: string) {
  const target = f.agents.get(sessionId)!
  const events = target.session.snapshotEvents()
  const seq = events.length
  const start = { type: 'turn/start', seq, data: {} }
  const end = { type: 'turn/end', seq: seq + 3, data: { reason: { kind: 'completed' } } }
  events.push(start, { type: 'user/message', seq: seq + 1, data: target.inbox!.nextTurn.shift()! })
  f.api.onEvent(target, start)
  events.push({ type: 'assistant/message', seq: seq + 2, data: { message: { content: [{ type: 'text', text }] } } }, end)
  f.api.onEvent(target, end)
  const report = f.ledger.reports().find(r => r.sessionId === sessionId)!
  f.ledger.reported(report, report.revision, seq + 2)
}

async function waitForMore(f: ReturnType<typeof planner>, taskId: string) {
  const next = () => f.crew.followUp(f.store, f.room, taskId)
  const count = f.store.messages(f.room, 10).length
  const remaining = f.ledger.task(taskId).remaining
  const original = f.memory.model
  let actions, results, response
  f.memory.model = async ({ input, tools }) => {
    results = input.results
    actions = tools!.cobot_task.properties!.action.enum
    response = await tools!.cobot_task.run({ action: 'wait' })
    return { text: response[chatReply] }
  }
  await next()!.run(f.controller.signal, () => true)
  f.memory.model = original
  assert.equal(response[chatReply], '')
  assert.ok(actions.includes('wait') && !actions.includes('finish'))
  assert.equal(results.filter(p => p.updated).length, 1)
  assert.equal(next(), undefined)
  assert.equal(f.store.messages(f.room, 10).length, count)
  assert.equal(f.ledger.task(taskId).remaining, remaining)
  return actions
}

function failQuota(f: ReturnType<typeof planner>, id: string, provider: string) {
  const target = f.agents.get(id)!
  const events = target.session.snapshotEvents()
  const seq = events.length
  const start = { type: 'turn/start', seq, data: {} }
  const header = { type: 'request/header', seq: seq + 2, data: { header: { config: { provider, model: 'test' } } } }
  const error = { code: 'PI_AI_ERROR', message: 'You have no credits remaining. Add credits at private-billing' }
  const end = { type: 'turn/end', seq: seq + 3, data: { reason: { kind: 'error', error } } }
  events.push(start, { type: 'user/message', seq: seq + 1, data: target.inbox!.nextTurn.shift()! })
  f.api.onEvent(target, start)
  events.push(header)
  f.api.onEvent(target, header)
  events.push(end)
  f.api.onEvent(target, end)
  const report = f.ledger.reports().find(r => r.sessionId === id)!
  f.ledger.reported(report, report.revision)
}

test('private task phases follow dispatch, owner input, integration and the final summary receipt', async t => {
  const f = planner(t)
  await f.delegate('pricing')
  await f.delegate('ticket')
  const [task] = f.ledger.activeTasks()
  const [first, second] = f.ledger.projects(task.id)
  const card = () => f.crew.tasks(f.room, [task.id], f.bot)[0]
  const phase = (expected: string, cancellable = true) => {
    const item = card()
    assert.equal(item.phase, expected)
    assert.equal(item.canCancel, cancellable ? true : undefined)
    assert.equal(item.requestId, f.request.id)
  }
  phase('dispatching')
  const pet = () => f.crew.petTasks(f.store).tasks.map(item => item.kind)
  assert.deepEqual(pet(), ['working'])
  f.ledger.update(first, 'running')
  phase('executing')
  for (const status of ['waiting', 'blocked', 'paused', 'resume_required', 'uncertain']) {
    f.ledger.update(second, status, true)
    phase('waiting')
    assert.deepEqual(pet(), ['attention'])
  }
  f.access.writable = false
  phase('waiting', false)
  f.access.writable = true
  f.access.denied = second.sessionId
  phase('executing', false)
  assert.deepEqual(pet(), [])
  f.access.denied = ''
  finish(f, first.sessionId, 'First result')
  finish(f, second.sessionId, 'Second result')
  phase('summarizing', false)
  assert.deepEqual(pet(), ['working'])
  f.memory.model = async ({ tools }) => {
    phase('summarizing', false)
    return { text: (await tools!.cobot_task.run({ action: 'await_user', reply: 'Which should we test?' }))[chatReply] }
  }
  await f.crew.followUp(f.store, f.room, task.id)!.run(f.controller.signal, () => true)
  assert.equal(f.ledger.task(task.id).status, 'active')
  phase('awaiting_user')
  assert.deepEqual(pet(), ['attention'])
  assert.equal(card().question, 'Which should we test?')
  f.store.removeMessage(f.room, card().replyId!)
  assert.equal(card().question, undefined)
  assert.equal(f.crew.tasks(f.room, [], f.bot, true)[0].id, task.id)
})

test('an undelivered receipt or an unverified integration cannot count as a completed private task', async t => {
  const f = planner(t)
  await f.delegate('integration')
  const [task] = f.ledger.activeTasks()
  const [row] = f.ledger.projects(task.id)
  const phase = () => f.crew.tasks(f.room, [task.id], f.bot)[0].phase
  const tree = f.ledger.worktree(row.sessionId)!
  f.ledger.saveWorktree(row, { ...tree, integration: { inputs: [], requireTests: true } })
  f.ledger.update(row, 'running')
  assert.equal(phase(), 'integrating')
  f.ledger.update(row, 'complete')
  assert.equal(phase(), 'summarizing')
  const [report] = f.ledger.reports()
  f.ledger.reported(report, report.revision, -1)
  assert.equal(phase(), 'failed')
})

test('a private page includes outstanding work once, respects cancellation and never borrows another room', async t => {
  const f = planner(t)
  await f.delegate('pricing')
  const [task] = f.ledger.activeTasks()
  const extra = () => f.crew.tasks(f.room, [], f.bot, true)
  assert.deepEqual(f.crew.tasks(f.room, [], f.bot), [])
  assert.deepEqual(f.crew.tasks('other', [], f.bot, true), [])
  assert.equal(extra()[0].requestId, f.request.id)
  assert.equal(f.crew.tasks(f.room, [task.id, task.id], f.bot, true).length, 1)
  f.store.removeMessage(f.room, f.request.id)
  assert.equal(extra()[0].requestId, undefined)
  f.ledger.closeTask(task.id, 'cancelled')
  assert.equal(extra()[0].phase, 'stopping')
  assert.equal(extra()[0].canCancel, undefined)
  await f.api.cancel(task.id, undefined, f.room)
  assert.deepEqual(extra(), [])
  const [cancelled] = f.crew.tasks(f.room, [task.id], f.bot)
  assert.equal(cancelled.phase, 'cancelled')
  assert.equal(cancelled.canCancel, undefined)
})

test('private activity keeps tool names in order and loads redacted details only for the delivered turn', async t => {
  const f = planner(t)
  await f.delegate('pricing', { worktree: false })
  const [task] = f.ledger.activeTasks()
  const [id] = f.workspace.sessionIds
  const agent = f.agents.get(id)!
  const events = agent.session.snapshotEvents()
  const emit = (type: string, data: HostEvent['data'] = {}) => {
    const event = { seq: events.length, type, data }
    events.push(event)
    return event
  }
  const project = () => f.crew.tasks(f.room, [task.id], f.bot)[0].projects[0]
  const call = (name: string) => emit('tool/call', { name, callId: 'private-' + name,
    arguments: '{"command":"npm test /private/path","token":"secret-value"}' })
  const result = (name: string, isError = false) => emit('tool/result', {
    message: { toolCallId: 'private-' + name, isError, content: [
      { type: 'text', text: 'private result token=secret-value' }, { type: 'reasoning', text: 'not public' },
    ] } })
  agent.status = 'running'
  f.api.onEvent(agent, emit('turn/start'))
  const input = emit('user/message', agent.inbox!.nextTurn.shift()!)
  for (const tool of ['read_file', 'team_task_create', 'grep', 'edit_file', 'private-tool', 'run_tests']) {
    call(tool)
    result(tool, tool === 'run_tests')
  }
  const shell = call('bash')
  assert.equal(project().activity, 'shell')
  const steps = [
    { kind: 'read', state: 'done' }, { kind: 'team', state: 'done' }, { kind: 'search', state: 'done' }, { kind: 'edit', state: 'done' },
    { kind: 'other', state: 'done' }, { kind: 'test', state: 'failed' }, { kind: 'shell', state: 'running' },
  ]
  const states = () => project().steps?.map(({ kind, state }) => ({ kind, state }))
  assert.deepEqual(states(), steps)
  const row = f.ledger.find(id)!
  f.ledger.update(row, 'waiting')
  assert.equal(states()?.at(-1)?.state, 'waiting')
  f.ledger.update(row, 'running')
  assert.deepEqual(states(), steps)
  assert.deepEqual(project().steps?.map(s => s.tool),
    ['read_file', 'team_task_create', 'grep', 'edit_file', 'private-tool', 'run_tests', 'bash'])
  assert.doesNotMatch(JSON.stringify(project()), /private-bash|private result|npm|secret-value|not public/)
  const detail = (seq: number) => f.crew.projectDetail(f.store, f.bot, id, seq)
  const first = project().steps![0]
  assert.deepEqual(JSON.parse(detail(first.seq).parameters!), { command: 'npm test /private/path', token: '[REDACTED]' })
  assert.equal(detail(first.seq).output, 'private result token=[REDACTED]')
  assert.equal(detail(shell.seq).output, undefined)
  assert.throws(() => detail(input.seq), /unavailable/)
  assert.throws(() => f.crew.projectDetail(f.store, { ...f.bot, id: 'other' }, id, first.seq), /unavailable/)
  assert.throws(() => f.crew.projectDetail(f.store, f.bot, 'other', first.seq), /unavailable/)
  f.access.denied = id
  assert.throws(() => detail(first.seq), /unavailable/)
  f.access.denied = ''
  f.store.setWorkspaces(f.bot.id, [], f.config.workspaces)
  assert.throws(() => detail(first.seq), /unavailable/)
  f.store.setWorkspaces(f.bot.id, [f.workspace.id], f.config.workspaces)
  assert.equal(f.crew.tasks(f.room, [task.id])[0].projects[0].steps, undefined)
  const listing = await f.run({ action: 'list' })
  assert.deepEqual(listing.tasks[0].projects, [{ workspaceTitle: 'Demo', title: 'pricing', status: 'running' }])
  const hidden = t.mock.method(f.memory, 'hidden', (_session, seq) => seq === shell.seq)
  assert.equal(project().activity, undefined)
  assert.equal(project().steps?.[0].kind, 'read')
  assert.throws(() => detail(shell.seq), /unavailable/)
  hidden.mock.mockImplementation((_session, seq) => seq === first.seq + 1)
  assert.throws(() => detail(first.seq), /unavailable/)
  hidden.mock.mockImplementation((_session, seq) => seq === input.seq)
  assert.throws(() => detail(first.seq), /unavailable/)
  assert.equal(project().steps, undefined)
  hidden.mock.restore()
  call('read')
  assert.equal(project().activity, 'read')
  result('read')
  assert.equal(project().activity, 'shell')
  const answer = emit('assistant/message', { message: { content: [{ type: 'text', text: 'Ready' }] } })
  agent.status = 'idle'
  f.api.onEvent(agent, emit('turn/end', { reason: { kind: 'completed' } }))
  const [report] = f.ledger.reports()
  f.ledger.reported(report, report.revision, answer.seq)
  emit('turn/start')
  emit('user/message', { source: { kind: 'user' } })
  const unrelated = call('web_search')
  assert.throws(() => detail(unrelated.seq), /unavailable/)
  assert.equal(detail(first.seq).output, 'private result token=[REDACTED]')
  assert.equal(project().activity, undefined)
  assert.deepEqual(states()?.slice(-2), [{ kind: 'shell', state: 'ended' }, { kind: 'read', state: 'done' }])
})

test('private tool previews fail closed on foreign input, mismatched deliveries and long unbound turns', async t => {
  const f = planner(t)
  await f.delegate('pricing', { worktree: false })
  const [task] = f.ledger.activeTasks()
  const agent = f.agents.get(f.workspace.sessionIds[0])!
  const message = agent.inbox!.nextTurn.shift()!
  const events = agent.session.snapshotEvents()
  const start = { type: 'turn/start', seq: 0, data: {} }
  events.push(start, { type: 'user/message', seq: 1, data: message },
    { type: 'tool/call', seq: 2, data: { name: 'bash', callId: 'a' } })
  agent.status = 'running'
  f.api.onEvent(agent, start)
  const preview = () => f.crew.tasks(f.room, [task.id], f.bot)[0].projects[0].steps
  const at = t.mock.fn((i: number) => events[i])
  Object.defineProperty(agent.session, 'seq', { get: () => events.length })
  agent.session.eventAt = at
  agent.session.snapshotEvents = assert.fail
  assert.deepEqual(preview(), [{ seq: 2, tool: 'bash', kind: 'shell', state: 'running' }])
  events[2].data.arguments = '{"credential":"do-not-echo"'
  assert.equal(f.crew.projectDetail(f.store, f.bot, agent.id, 2).parameters, undefined)
  for (const data of [{ ...message, id: 'different' }, { ...message, source: { kind: 'cobot', taskId: 'different' } },
    { ...message, source: { ...message.source, principal: 'other' } }]) {
    events[1].data = data
    assert.equal(preview(), undefined)
  }
  events[1].data = message
  events.push({ type: 'user/message', seq: 3, data: { source: { kind: 'user' } } })
  assert.equal(preview(), undefined)
  for (let i = 0; i < 2000; i++) events.push({ type: 'step/start', seq: events.length, data: {} })
  at.mock.resetCalls()
  assert.equal(preview(), undefined)
  assert.ok(at.mock.callCount() <= 1024)
})

const screenshot = { type: 'image' as const, attachment: {
  attachmentId: 'admitted', mediaType: 'image/png', bytes: 12, width: 3, height: 4,
} }

function ownerTurn(f: ReturnType<typeof planner>, text: string, images?: typeof screenshot[],
  files?: { workspace: string; path: string }[]) {
  const { store, room, bot, crew: projects } = f
  const request = { ...store.append(room, 'user', text, undefined, undefined, images), images }
  const capabilities = crewTools(f.memory, store, { bot, room, groupDelegate: room !== bot.id, direct: true, request, files, projects,
    signal: f.controller.signal, validate() {}, report: async () => {},
    access: { enabled: () => [], origins: () => [] } as any, automations: {} as any })
  const run = (args: any) => capabilities.tools.cobot_task.run(args)
  return { request, capabilities, run, add: (ref = 't1') => run({ action: 'supplement', ref }) }
}

test('a private handoff can use its sole available workspace and current model without listing either catalog', async t => {
  const f = planner(t)
  const route = { provider: 'local', model: 'writer' }
  f.bot.model = route
  const lookups = []
  Object.assign(f.services, { llm: {
    listProviders: assert.fail, listModels: assert.fail,
    resolveModelInfo(provider, model) {
      lookups.push([provider, model])
      return { reasoning: { efforts: [{ id: 'quick', private: true }] }, inputModalities: ['image'] }
    },
  } })
  const turn = ownerTurn(f, 'Keep the original wording.', [screenshot])
  assert.deepEqual(await turn.capabilities.currentModel, { ...route, reasoningEfforts: ['quick'], supportsImages: true })
  assert.deepEqual(lookups, [['local', 'writer']])
  assert.equal(turn.capabilities.origins.size, 0)
  assert.deepEqual(await turn.run({ action: 'delegate' }), { dispatched: true })
  const [id] = f.workspace.sessionIds
  const message = f.agents.get(id)!.inbox!.nextTurn[0]
  assert.ok(messageText(message).endsWith(turn.request.text))
  assert.deepEqual(message.content!.slice(1), [screenshot])
  assert.equal(f.ledger.worktree(id), undefined)
  const next = ownerTurn(f, 'Update README')
  assert.deepEqual(await next.run({ action: 'delegate' }), { dispatched: true })
  const [, second] = f.workspace.sessionIds
  assert.notEqual(f.ledger.find(second)!.taskId, f.ledger.find(id)!.taskId)
  assert.equal(f.ledger.worktree(second), undefined)
  assert.equal(f.ledger.find(id)!.status, 'queued')
  const update = f.agents.get(second)!.inbox!.nextTurn[0]
  assert.ok(messageText(update).endsWith(next.request.text))
  assert.deepEqual(update.content!.slice(1), [])
})

test('a self-contained screenshot task delivers its full answer once without another model call or wakeup', async t => {
  const f = deliveryFixture(t)
  const turn = ownerTurn(f, '手机连接时显示图标', [screenshot])
  await turn.run({ action: 'delegate', title: '手机图标' })
  const [task] = f.ledger.activeTasks()
  const [id] = f.workspace.sessionIds
  const target = f.agents.get(id)!
  assert.match(messageText(target.inbox!.nextTurn[0]), /COBOT_FINAL/)
  const answer = '已添加图标。\n\n' + '截图验证。'.repeat(500) + '\npassword=private-value'
  finish(f, id, 'COBOT_FINAL\r\n' + answer)
  const model = t.mock.fn()
  const spend = t.mock.fn(() => false)
  f.memory.model = model
  await f.crew.followUp(f.store, f.room, task.id)!.run(f.controller.signal, spend)
  const reply = f.store.messages(f.room, 1)[0]
  assert.equal(reply.text, answer.replace('private-value', '[REDACTED]'))
  assert.equal(reply.replyTo, turn.request.id)
  assert.deepEqual(f.store.origins(reply.id), [f.workspace.path])
  assert.equal(f.crew.tasks(f.room)[0].phase, 'delivered')
  assert.deepEqual(f.delivered, [task.id])
  assert.equal(model.mock.callCount(), 0)
  assert.equal(spend.mock.callCount(), 0)
  assert.equal(f.crew.followUp(f.store, f.room, task.id), undefined)
  assert.equal((await f.crew.readResult(f.store, f.bot, f.ledger.projects(task.id)[0])).text, reply.text)
})

test('a supplement keeps the coordinator in charge of a project marked ready for delivery', async t => {
  const f = planner(t, 'Fix the icon')
  await f.run({ action: 'delegate' })
  const [task] = f.ledger.activeTasks()
  const [id] = f.workspace.sessionIds
  await ownerTurn(f, 'Also check the tooltip').add()
  finish(f, id, 'COBOT_FINAL\nFixed the icon.')
  let input
  f.memory.model = async request => {
    input = request.input
    await request.tools!.cobot_task.run({ action: 'continue', ref: 'p1', brief: 'Check the tooltip' })
    return { text: '' }
  }
  await f.crew.followUp(f.store, f.room, task.id)!.run(f.controller.signal, () => true)
  assert.deepEqual(input.supplements, ['Also check the tooltip'])
  assert.equal(input.results[0].answer, 'Fixed the icon.')
  assert.equal(f.ledger.find(id)?.status, 'queued')
  assert.equal(f.agents.get(id)!.inbox!.nextTurn.length, 1)
})

test('a scoped project cannot opt itself into delivering the whole task', async t => {
  const f = deliveryFixture(t)
  await f.delegate('pricing', { worktree: false })
  const [task] = f.ledger.activeTasks()
  const [id] = f.workspace.sessionIds
  assert.doesNotMatch(messageText(f.agents.get(id)!.inbox!.nextTurn[0]), /COBOT_FINAL/)
  finish(f, id, 'COBOT_FINAL\nOne part only.')
  f.memory.model = async ({ tools }) => ({
    text: (await tools!.cobot_task.run({ action: 'await_user', reply: 'Which branch?' }))[chatReply],
  })
  await f.report(task.id)
  assert.equal(f.crew.tasks(f.room)[0].phase, 'awaiting_user')
  assert.equal(f.store.messages(f.room, 1)[0].text, 'Which branch?')
})

test('a sidebar request can go straight to the project and continue after one approach fails', async t => {
  const f = planner(t)
  const turn = ownerTurn(f, '加一个能力，把这个区域折叠起来', [screenshot])
  const direct = { action: 'delegate', title: '折叠快捷入口' }
  assert.deepEqual(await turn.run(direct), { dispatched: true })
  assert.deepEqual(await turn.run(direct), { dispatched: true })
  const [task] = f.ledger.activeTasks()
  const [id] = f.workspace.sessionIds
  const inbox = f.agents.get(id)!.inbox!
  const first = messageText(inbox.nextTurn[0])
  assert.ok(first.endsWith(turn.request.text))
  assert.doesNotMatch(first, /CoBot context/)
  assert.deepEqual(inbox.nextTurn[0].content!.slice(1), [screenshot])
  assert.equal(f.ledger.projects(task.id)[0].sessionId, id)
  assert.equal(f.ledger.crewPart(id)?.title, direct.title)

  finish(f, id, '菜单由宿主渲染。修改宿主需要另一个工作区。')
  const next = () => f.crew.followUp(f.store, f.room, task.id)!
  const check = '请核实当前工作区内是否能通过插件实现并验证。'
  let response
  f.memory.model = async ({ input, system, tools }) => {
    const [result] = input.results
    response = { owner: input.owner, system, answer: result.answer,
      action: await tools!.cobot_task.run({ action: 'continue', ref: result.ref, brief: check }) }
    return { text: '' }
  }
  await next().run(f.controller.signal, () => true)
  assert.equal(response.owner, turn.request.text)
  assert.match(response.system, /drop assumptions you introduced/)
  assert.match(response.answer, /宿主渲染/)
  assert.equal(response.action.dispatched, true)
  assert.deepEqual(f.workspace.sessionIds, [id])
  assert.equal(inbox.nextTurn.length, 1)
  assert.ok(messageText(inbox.nextTurn[0]).endsWith(check))
  assert.equal(f.ledger.task(task.id).remaining, task.remaining - 1)
  assert.equal(f.crew.tasks(f.room, [task.id], f.bot)[0].phase, 'dispatching')
  finish(f, id, '已验证插件可以折叠和展开入口。')
  f.memory.model = async ({ tools }) => ({
    text: (await tools!.cobot_task.run({ action: 'finish', reply: '侧栏折叠已验证。' }))[chatReply],
  })
  await next().run(f.controller.signal, () => true)
  assert.equal(f.ledger.task(task.id).status, 'ended')
  assert.equal(f.store.messages(f.room, 1)[0].text, '侧栏折叠已验证。')
})

test('additional CoBot context keeps the owner’s constraints separate from suggested implementation choices', async t => {
  const f = planner(t)
  const turn = ownerTurn(f, '只改插件，让这组入口可折叠。', [screenshot])
  const brief = '建议修改宿主侧栏，先询问宿主源码路径。'
  const result = await turn.run({ action: 'delegate', key: 'panels', includeRequest: true, includeImages: true, brief })
  assert.equal(result.dispatched, true)
  const message = f.agents.get(f.workspace.sessionIds[0])!.inbox!.nextTurn[0]
  const text = messageText(message)
  assert.ok(text.includes('Owner request:\n' + turn.request.text))
  assert.match(text, /CoBot context .*implementation suggestions as optional/)
  assert.ok(text.endsWith(brief))
  assert.deepEqual(message.content!.slice(1), [screenshot])
})

test('a brief repeating the owner request is sent only once', async t => {
  const f = planner(t)
  await f.run({ action: 'delegate', key: 'solo', includeRequest: true, brief: f.request.text })
  const message = f.agents.get(f.workspace.sessionIds[0])!.inbox!.nextTurn[0]
  assert.equal(messageText(message).split(f.request.text).length, 2)
  assert.doesNotMatch(messageText(message), /CoBot context/)
})

test('an implicit workspace cannot cross a grant change, an ambiguous grant or a group boundary', async t => {
  const f = planner(t)
  const send = turn => turn.run({ action: 'delegate' })
  const before = ownerTurn(f, 'Check')
  f.access.denied = f.workspace.id
  assert.deepEqual(await send(before), { error: 'workspace_unavailable' })
  f.access.denied = ''
  const other = { ...f.workspace, id: 'other', path: tempDirectory('other-') }
  f.services.workspaceRegistry.list = () => [f.workspace, other]
  f.bot.workspaceIds = [f.workspace.id, other.id]
  f.store.setWorkspaces(f.bot.id, f.bot.workspaceIds, f.bot.workspaceIds)
  assert.deepEqual(await send(ownerTurn(f, 'Check')), { error: 'workspace_unavailable' })
  assert.deepEqual(await send(ownerTurn(planner(t, 'Shared', true), 'Check')), { error: 'workspace_unavailable' })
  assert.equal(f.workspace.sessionIds.length, 0)
})

test('a direct assignment preserves this request and screenshot, independently of Team and worktree selection', async t => {
  const f = planner(t, 'Private prior conversation')
  const turn = ownerTurn(f, '先让我看看字号效果。api_key=private-value', [screenshot])
  const args = { action: 'delegate', workspace: 'demo', key: 'preview', title: 'Preview', worktree: true, team: true,
    images: [{ type: 'image', attachment: { attachmentId: 'forged' } }] }
  const sent = await turn.run(args)
  assert.equal(sent.dispatched, true)
  assert.deepEqual(await turn.run(args), sent)
  const [id] = f.workspace.sessionIds
  assert.equal(f.workspace.sessionIds.length, 1)
  assert.ok(f.teams.has(id))
  const message = f.agents.get(id)!.inbox!.nextTurn[0]
  assert.match(messageText(message), /先让我看看字号效果。api_key=\[REDACTED\]/)
  assert.match(messageText(message), /test-branch/)
  assert.doesNotMatch(JSON.stringify(message), /Private prior|forged|private-value/)
  assert.deepEqual(message.content!.slice(1), [screenshot])
  assert.doesNotMatch(JSON.stringify(sent), /admitted/)
})

test('the same owner message can supply text, images or a brief with images to separate projects', async t => {
  const f = planner(t)
  const turn = ownerTurn(f, 'Original wording', [screenshot])
  const send = (key: string, options: object) => turn.run({
    action: 'delegate', workspace: 'demo', key, title: key, worktree: true, ...options,
  })
  const text = await send('text', { includeRequest: true })
  assert.equal(text.dispatched, true)
  assert.deepEqual(await send('text', { includeRequest: true, includeImages: false }), text)
  assert.deepEqual(await send('text', { includeImages: true }), { error: 'conflict' })
  assert.equal((await send('image', { includeImages: true })).dispatched, true)
  assert.equal((await send('both', { brief: 'Compare sizes', includeImages: true })).dispatched, true)

  const messages = f.workspace.sessionIds.map(id => f.agents.get(id)!.inbox!.nextTurn[0])
  assert.equal(messages.length, 3)
  assert.match(messageText(messages[0]), /Original wording/)
  assert.equal(messages[0].content!.length, 1)
  for (const message of messages.slice(1)) {
    assert.doesNotMatch(messageText(message), /Original wording|Owner request:/)
    assert.deepEqual(message.content!.slice(1), [screenshot])
  }
  assert.match(messageText(messages[2]), /Compare sizes/)
})

test('a scoped brief does not copy owner images, and a continuation can add context to a fresh request', async t => {
  const f = planner(t)
  const turn = ownerTurn(f, 'Private context', [screenshot])
  const result = await turn.run({ action: 'delegate', workspace: 'demo', key: 'one', title: 'One', brief: 'Check layout' })
  assert.equal(result.dispatched, true)
  const [id] = f.workspace.sessionIds
  const inbox = f.agents.get(id)!.inbox!
  assert.doesNotMatch(JSON.stringify(inbox.nextTurn), /Private context|admitted/)
  finish(f, id, 'Layout ready')
  f.ledger.acknowledge(f.ledger.find(id)!)
  const second = { ...screenshot, attachment: { ...screenshot.attachment, attachmentId: 'second' } }
  const follow = ownerTurn(f, '用这张图对比', [second])
  const { results } = await follow.run({ action: 'results' })
  const next = await follow.run({ action: 'continue', ref: results[0].ref, includeRequest: true,
    includeImages: true, brief: 'Compare layout' })
  assert.equal(next.dispatched, true, JSON.stringify({ results, next }))
  assert.match(messageText(inbox.nextTurn[0]), /用这张图对比[\s\S]*Compare layout/)
  assert.deepEqual(inbox.nextTurn[0].content!.slice(1), [second])
})

test('another workspace’s selected file requires a scoped brief, including on a keyless delegate', async t => {
  const f = planner(t)
  const turn = ownerTurn(f, 'Check @PrivateWorkspace/private.md', [screenshot], [{ workspace: 'other', path: 'private.md' }])
  const args = { action: 'delegate', workspace: 'demo' }
  for (const includeRequest of [undefined, true, false]) {
    assert.deepEqual(await turn.run({ ...args, includeRequest }), { error: 'scoped_brief_required' })
  }
  assert.equal(f.workspace.sessionIds.length, 0)
  const scoped = await turn.run({ ...args, key: 'demo', brief: 'Review the demo' })
  assert.equal(scoped.dispatched, true)
  const inbox = f.agents.get(f.workspace.sessionIds[0])!.inbox!
  assert.doesNotMatch(JSON.stringify(inbox.nextTurn), /PrivateWorkspace|private\.md|admitted/)
})

test('image-only requests can retry with a vision model without creating a text-only session', async t => {
  const f = planner(t)
  const turn = ownerTurn(f, '', [screenshot])
  let modalities = ['text']
  Object.assign(f.services, {
    agentDefaultModel: { currentSelection: () => ({ provider: 'offline', model: 'current' }) },
    llm: { resolveModelInfo: () => ({ inputModalities: modalities }) },
  })
  const args = { action: 'delegate', workspace: 'demo', key: 'compare', title: 'Compare', worktree: true }
  assert.deepEqual(await turn.run(args), { error: 'model_image_unsupported' })
  assert.equal(f.workspace.sessionIds.length, 0)
  modalities = ['text', 'image']
  assert.equal((await turn.run(args)).dispatched, true)
  const [id] = f.workspace.sessionIds
  assert.deepEqual(f.agents.get(id)!.inbox!.nextTurn[0].content!.slice(1), [screenshot])
  const scoped = await turn.run({ ...args, key: 'other', brief: 'Check the layout' })
  assert.equal(scoped.dispatched, true)
  assert.equal(f.agents.get(f.workspace.sessionIds[1])!.inbox!.nextTurn[0].content!.length, 1)
})

test('the chat model sees separate in-flight goals and can answer, start independent work or adjust just one', async t => {
  const f = planner(t, 'Pricing changes')
  await f.delegate('pricing', { worktree: false })
  const second = ownerTurn(f, 'Add receipt numbers')
  assert.equal(second.capabilities.activeTasks.length, 1)
  assert.deepEqual(await second.run({ action: 'list', scope: 'workspaces' }), {
    workspaces: [{ id: 'demo', title: 'Demo', sourceBusy: true }],
  })
  assert.deepEqual(await second.run({ action: 'delegate', key: 'ticket', title: 'Ticket', brief: 'Print ticket numbers',
    workspace: 'demo', worktree: true }), { dispatched: true, key: 'ticket', status: 'queued' })
  assert.deepEqual(await second.add(), { error: 'task_unavailable' })
  const bot = f.store.saveBot({ name: 'Another', workspaceIds: ['demo'] }, f.config.workspaces)
  const unrelated = ownerTurn({ ...f, bot, room: bot.id }, 'What is in flight?')
  assert.deepEqual(unrelated.capabilities.activeTasks, [])
  assert.deepEqual(await unrelated.add(), { error: 'task_unavailable' })
  const question = ownerTurn(f, 'What is a worktree?')
  await crewReply(f.store, {
    room: f.room, members: [{ ...f.bot, model: { provider: 'offline', model: 'test' } }], targets: [f.bot.id],
    signal: f.controller.signal, check() {}, draft() {}, taskStatus: () => undefined, capabilities: () => question.capabilities,
    model: async ({ input, system }) => {
      assert.match(system, /ambiguous/)
      assert.deepEqual(input.activeTasks, [
        { ref: 't1', goal: second.request.text, phase: 'dispatching',
          projects: [{ workspaceTitle: 'Demo', title: 'Ticket', status: 'queued', checkout: 'worktree' }] },
        { ref: 't2', goal: f.request.text, phase: 'dispatching',
          projects: [{ workspaceTitle: 'Demo', title: 'pricing', status: 'queued' }] },
      ])
      return { text: 'A worktree is a separate checkout.' }
    },
  }, question.request)
  const turn = ownerTurn(f, 'Change the pricing threshold')
  assert.deepEqual(await turn.add('p1'), { error: 'task_unavailable' })
  assert.deepEqual(await turn.run({ action: 'supplement', ref: 't2', text: 'Model rewrite', reply: 'Will check.' }),
    { supplemented: true, [chatReply]: 'Will check.' })
  assert.deepEqual(await turn.add('t1'), { error: 'task_unavailable' })
  assert.deepEqual(await turn.run({ action: 'delegate', workspace: 'demo' }), { error: 'direct_request_required' })
  assert.deepEqual(f.store.supplements(f.room, second.request.id), [])
  assert.deepEqual(f.store.supplements(f.room, f.request.id), [turn.request.text])
  assert.equal(f.store.messages(f.room, 10).filter(m => m.text === turn.request.text).length, 1)
  const [task] = f.ledger.activeTasks()
  turn.capabilities.linkReply(999)
  assert.equal(f.state.get('cobotCrewReply:' + task.id, 0), 0)
})

test('only model-bound private supplements reach the coordinator in order, leaving the native inbox untouched', async t => {
  const f = planner(t)
  await f.delegate('pricing', { worktree: false })
  const [task] = f.ledger.activeTasks()
  const [id] = f.workspace.sessionIds
  const inbox = f.agents.get(id)!.inbox!
  const original = structuredClone(inbox.nextTurn)
  const add = async (text: string) => {
    const turn = ownerTurn(f, text)
    assert.deepEqual(await turn.add(), { supplemented: true })
    return f.store.messages(f.room, 1)[0]
  }
  const first = await add('Check refunds')
  assert.equal(first.replyTo, f.request.id)
  assert.equal(first.sender, 'user')
  assert.equal(first.taskId, undefined)
  const removed = await add('Superseded detail')
  f.store.removeMessage(f.room, removed.id)
  const other = f.store.append(f.room, 'user', 'Separate request')
  f.store.append(f.room, 'user', 'Unrelated addition', undefined, undefined, undefined, other.id)
  f.store.append(f.room, f.bot.id, 'Earlier update', undefined, undefined, undefined, f.request.id)
  await add('Include receipts')
  assert.deepEqual(inbox.nextTurn, original)
  assert.deepEqual(inbox.nextStep, [])
  assert.equal(f.ledger.task(task.id).remaining, task.remaining)
  finish(f, id, 'Ready')
  await add('Also check discounts before delivery')
  const next = f.crew.followUp(f.store, f.room, task.id)!
  assert.equal(next.requestId, f.request.id)
  let input
  Object.assign(f.memory, { model: async args => {
    input = args.input
    args.update('Checking results')
    return { text: 'Both checks passed.' }
  } })
  await next.run(f.controller.signal, () => true)
  assert.equal(input.owner, f.request.text)
  assert.deepEqual(input.supplements, ['Check refunds', 'Include receipts', 'Also check discounts before delivery'])
  assert.doesNotMatch(JSON.stringify(input), /Superseded|Separate|Unrelated|Earlier update/)
  assert.deepEqual(f.store.messages(f.room, 2).map(m => [m.replyTo, m.text]),
    [[f.request.id, 'Also check discounts before delivery'], [f.request.id, 'Both checks passed.']])
})

test('supplements require an active private assignment and current grants, with bounded count and length', async t => {
  const f = planner(t)
  await f.delegate('pricing')
  const [task] = f.ledger.activeTasks()
  const [row] = f.ledger.projects(task.id)
  const add = (text = 'Check') => ownerTurn(f, text).add()
  const stale = ownerTurn(f, 'Check after access changes')
  f.access.denied = row.sessionId
  assert.deepEqual(await stale.add(), { error: 'task_unavailable' })
  assert.deepEqual(ownerTurn(f, 'Check again').capabilities.activeTasks, [])
  f.access.denied = ''
  f.ledger.update(row, 'running')
  assert.deepEqual(f.store.supplements(f.room, f.request.id), [])
  await add('a'.repeat(16001))
  await add('b'.repeat(7999))
  assert.deepEqual(await add(), { error: 'invalid_input' })
  for (const message of f.store.messages(f.room, 3)) f.store.removeMessage(f.room, message.id)
  for (let i = 0; i < 12; i++) await add('Check ' + i)
  assert.deepEqual(await add(), { error: 'invalid_input' })
  assert.equal(f.store.supplements(f.room, f.request.id).length, 12)
  f.ledger.update(row, 'stopping')
  assert.deepEqual(await add(), { error: 'task_unavailable' })
  f.ledger.closeTask(task.id, 'cancelled')
  assert.deepEqual(await add(), { error: 'task_unavailable' })
})

test('group receipts expose their phase without accepting private supplements', async t => {
  const f = planner(t, 'Group request', true)
  await f.delegate('pricing')
  const [task] = f.ledger.activeTasks()
  const turn = ownerTurn(f, 'Change plan')
  assert.deepEqual(turn.capabilities.activeTasks, [])
  assert.deepEqual(await turn.add(), { error: 'direct_request_required' })
  assert.deepEqual(f.crew.tasks(f.room, [task.id], f.bot, true), f.crew.tasks(f.room, [task.id]))
  assert.equal(f.crew.tasks(f.room, [], f.bot, true)[0].phase, 'dispatching')
})

test('exhausted execution credits produce one actionable reply and no automatic retries or failed integration noise', async t => {
  const f = planner(t, '实现两项改动并集成')
  await f.delegate('pricing')
  await f.delegate('ticket')
  const [task] = f.ledger.activeTasks()
  const next = () => f.crew.followUp(f.store, f.room, task.id)
  for (const id of f.workspace.sessionIds) failQuota(f, id, 'offline')
  let calls = 0
  await next()!.run(f.controller.signal, () => { calls++; return true })
  assert.equal(calls, 0)
  assert.equal(next(), undefined)
  assert.equal(f.ledger.task(task.id).remaining, task.remaining)
  const messages = f.store.messages(f.room, 10)
  assert.equal(messages.length, 2)
  assert.match(messages[1].text, /offline.*额度不足.*停止自动重试/)
  assert.doesNotMatch(messages[1].text, /private-billing|PI_AI_ERROR/)
  assert.equal(f.crew.tasks(f.room)[0].replyId, messages[1].id)
})

test('the bot can explain a different provider’s quota failure but only the owner can retry it', async t => {
  const f = planner(t)
  await f.delegate('pricing', { worktree: false })
  const [task] = f.ledger.activeTasks()
  const [id] = f.workspace.sessionIds
  failQuota(f, id, 'other')
  let request
  Object.assign(f.memory, { model: async args => {
    request = args
    return { text: 'The other provider ran out of credits.' }
  } })
  await f.crew.followUp(f.store, f.room, task.id)!.run(f.controller.signal, () => true)
  assert.equal(request.input.results[0].issue, 'model_quota')
  assert.equal(request.input.results[0].provider, 'other')
  assert.equal(request.input.self.provider, 'offline')
  assert.doesNotMatch(JSON.stringify(request.input), /private-billing|PI_AI_ERROR/)
  assert.deepEqual(request.tools, {})
  assert.equal(f.store.messages(f.room, 10).at(-1)?.text, 'The other provider ran out of credits.')
  const row = f.ledger.find(id)!
  await assert.rejects(f.api.continueProject(row, 'Retry', () => true), /model_quota/)
  assert.equal(f.agents.get(id)!.inbox!.nextTurn.length, 0)
  await f.api.continueProject(row, 'Credits restored, try again', () => true, 2)
  assert.equal(f.agents.get(id)!.inbox!.nextTurn.length, 1)
})

test('an exhausted session does not prevent follow-up on a different assignment', async t => {
  const f = planner(t)
  await f.delegate('pricing')
  await f.delegate('ticket')
  const [task] = f.ledger.activeTasks()
  const [pricing, ticket] = f.workspace.sessionIds
  failQuota(f, pricing, 'other')
  finish(f, ticket, 'Receipt ready')
  f.memory.projects.checkoutBase = () => ({ baseCommit: 'b'.repeat(40), baseBranch: 'test-branch' })
  const results: any[] = []
  Object.assign(f.memory, { model: async ({ input, tools, update }) => {
    update('I’ll check the receipt separately.')
    for (const title of ['pricing', 'ticket']) {
      const { ref } = input.results.find(r => r.title === title)
      results.push(await tools.cobot_task.run({ action: 'continue', ref, brief: 'Run tests' }))
    }
    return { text: 'Pricing is blocked. I’m testing the receipt.' }
  } })
  await f.crew.followUp(f.store, f.room, task.id)!.run(f.controller.signal, () => true)
  assert.deepEqual(results, [{ error: 'model_quota' }, { dispatched: true, remaining: 0, [chatReply]: '' }])
  const messages = f.store.messages(f.room, 10)
  assert.equal(messages.length, 2)
  assert.equal(messages[1].text, 'Pricing is blocked. I’m testing the receipt.')
  assert.equal(f.crew.tasks(f.room)[0].replyId, messages[1].id)
})

for (const group of [false, true]) test('the pet sees one authorized task after final delivery, group=' + group, async t => {
  const f = planner(t, 'Private request', group)
  const { crew, store, room, bot, ledger } = f
  await f.delegate('pricing')
  await f.delegate('ticket')
  const [task] = ledger.activeTasks()
  const pet = () => crew.petTasks(store)
  finish(f, f.workspace.sessionIds[0], 'first private result')
  await waitForMore(f, task.id)
  assert.equal(pet().revision, 0)
  assert.deepEqual(pet().tasks.map(t => t.kind), ['working'])
  finish(f, f.workspace.sessionIds[1], 'second private result')
  f.memory.model = async ({ tools }) => {
    assert.equal(pet().revision, 0)
    const reply = 'Private summary'
    return { text: group ? reply : (await tools!.cobot_task.run({ action: 'finish', reply }))[chatReply] }
  }
  await crew.followUp(store, room, task.id)!.run(f.controller.signal, () => true)
  assert.deepEqual(pet(), { revision: 1, tasks: [{ taskId: task.id, room, name: bot.name, revision: 1, kind: 'complete' }] })
  store.saveBot({ id: bot.id, petMuted: true })
  assert.deepEqual(pet().tasks, [])
  store.saveBot({ id: bot.id, petMuted: false })
  assert.equal(pet().tasks[0].revision, 1)
  f.access.erased = true
  assert.deepEqual(pet().tasks, [])
  f.access.erased = false
  store.setWorkspaces(bot.id, [], ['demo'])
  assert.deepEqual(pet().tasks, [])
})

for (const group of [false, true]) test('independent documents get one summary in the original ' +
  (group ? 'group' : 'private chat') + ' without integration', async t => {
  const f = planner(t, 'Write separate guides for readers and editors and summarize both here.', group)
  const { crew, bot, room, store, workspace, ledger } = f
  await f.delegate('readers')
  await f.delegate('editors')
  const [task] = ledger.activeTasks()
  const next = () => crew.followUp(store, room, task.id)
  const integration = t.mock.method(f.api, 'integrate', assert.fail)
  const summary = 'Both guides are ready. Reviewed the examples for consistency.'
  let evidence
  let usage
  Object.assign(f.memory, { model: async ({ input, usageOrigin }) => {
    evidence = input
    usage = usageOrigin
    return { text: summary }
  } })
  finish(f, workspace.sessionIds[0], 'Readers guide complete')
  await waitForMore(f, task.id)
  finish(f, workspace.sessionIds[1], 'Editors guide complete')
  await next()!.run(f.controller.signal, () => true)
  assert.equal(next(), undefined)
  assert.equal(evidence.owner, f.request.text)
  assert.deepEqual(usage, { bot: bot.id, room, run: 'crew:' + room + ':' + f.request.id, task: task.id, purpose: 'followup' })
  assert.deepEqual(evidence.results.map(r => r.answer).sort(), ['Editors guide complete', 'Readers guide complete'])
  assert.equal(integration.mock.callCount(), 0)
  assert.equal(ledger.task(task.id).remaining, 1)
  const [request, reply] = store.messages(room, 10)
  assert.equal(request.id, f.request.id)
  assert.equal(reply.sender, bot.id)
  assert.equal(reply.text, summary)
  assert.equal(crew.tasks(room)[0].replyId, reply.id)
  if (group) assert.deepEqual(store.messages(bot.id, 10), [])
})

test('routine follow-up can stay quiet without losing the final report', async t => {
  const f = planner(t)
  // No split, title or explicit dispatch key. The model still owns the goal.
  assert.deepEqual(await f.run({ action: 'delegate' }), { dispatched: true })
  const [task] = f.ledger.activeTasks()
  const [session] = f.workspace.sessionIds
  const next = () => f.crew.followUp(f.store, f.bot.id, task.id)
  finish(f, session, 'Implementation ready')
  Object.assign(f.memory, { model: async ({ input, tools }) => {
    if (input.results[0].answer === 'Tests passed') return { text: 'Ready for review.' }
    const queued = await tools.cobot_task.run({ action: 'continue', ref: input.results[0].ref, brief: 'Run tests' })
    assert.equal(queued.dispatched, true)
    return { text: queued[chatReply] }
  } })
  await next()!.run(f.controller.signal, () => true)
  assert.equal(next(), undefined)
  assert.deepEqual(f.store.messages(f.bot.id, 10).map(m => m.text), [f.request.text])
  finish(f, session, 'Tests passed')
  await next()!.run(f.controller.signal, () => true)
  assert.deepEqual(f.store.messages(f.bot.id, 10).map(m => m.text), [f.request.text, 'Ready for review.'])
})

for (const required of [true, false]) test('a bot can ' + (required ? 'keep' : 'add') +
  ' required tests when continuing a failed check and receives the new result once', async t => {
  const f = planner(t)
  const { bot, store, ledger, crew, memory, workspace, agents, state, request } = f
  await f.delegate('pricing')
  await f.delegate('ticket')
  const [task] = ledger.activeTasks()
  const [first, second] = workspace.sessionIds
  const next = () => crew.followUp(store, bot.id, task.id)
  finish(f, first, 'Price tests passed')
  await waitForMore(f, task.id)
  finish(f, second, 'Ticket check failed')
  const tree = ledger.worktree(second)!
  ledger.saveWorktree(ledger.find(second)!, { ...tree, integration: { inputs: [], requireTests: required, outcome: 'failed' } })
  t.mock.method(f.api, 'projectAction', async () => ({ retest: false }))
  memory.projects.checkoutBase = () => ({ baseCommit: 'b'.repeat(40), baseBranch: tree.branch })
  agents.get(first)!.session.snapshotEvents().push(
    { type: 'user/message', seq: 5, data: { source: { kind: 'user' } } },
    { type: 'assistant/message', seq: 6, data: { message: { content: [{ type: 'text', text: 'private owner turn' }] } } })
  const inputs: any[] = [], calls: any[] = [], previews: string[] = []
  Object.assign(memory, { model: async ({ input, tools, draft }) => {
    inputs.push(input)
    if (input.remaining) {
      const ref = title => input.results.find(p => p.title === title).ref
      for (const id of ['wrong', ref('pricing'), ref('ticket'), ref('ticket')])
        calls.push(await tools.cobot_task.run({ action: 'continue', ref: id, brief: 'Fix ticket check and retest',
          requireTests: !required }))
      draft?.('Retest')
      return { text: 'Retest queued.' }
    }
    return { text: 'Checks passed. Ready for review.' }
  } })
  const signal = f.controller.signal
  await next()!.run(signal, () => true, text => previews.push(text))
  assert.deepEqual(previews, ['Retest'])
  assert.equal(next(), undefined)
  assert.equal(inputs[0].owner, request.text)
  assert.equal(inputs[0].self.name, bot.name)
  assert.equal(inputs[0].results.find(p => p.title === 'ticket').integration.requireTests, required)
  assert.match(JSON.stringify(inputs[0]), /Price tests passed/)
  assert.doesNotMatch(JSON.stringify(inputs[0]), /private|secret|sessionId/)
  assert.deepEqual(calls, [{ error: 'task_unavailable' }, { error: 'open_project_session' },
    { dispatched: true, remaining: 0, [chatReply]: '' }, { error: 'still_running' }])
  assert.equal(ledger.projects(task.id).length, 2)
  assert.equal(ledger.worktree(second)!.integration!.outcome, undefined)
  assert.equal(ledger.worktree(second)!.integration!.requireTests, true)
  const followUp = messageText(agents.get(second)!.inbox!.nextTurn[0])
  assert.match(followUp, /Fix ticket check and retest[\s\S]*COBOT_TEST/)
  assert.doesNotMatch(followUp, /COBOT_TEST reviewed/)
  assert.equal(state.get('cobotDelegations', { count: 0 }).count, 1)
  finish(f, second, 'Retest succeeded')
  ledger.saveWorktree(ledger.find(second)!, { ...tree,
    integration: { inputs: [], requireTests: true, outcome: 'passed', verifiedHead: 'b'.repeat(40) } })
  await next()!.run(signal, () => true)
  assert.equal(inputs.length, 2)
  assert.match(JSON.stringify(inputs[1]), /Retest succeeded/)
  assert.doesNotMatch(JSON.stringify(inputs[1]), /Ticket check failed/)
  assert.equal(next(), undefined)
  const messages = store.messages(bot.id, 10)
  assert.deepEqual(messages.map(m => m.text), [request.text, 'Retest queued.', 'Checks passed. Ready for review.'])
  assert.equal(crew.tasks(bot.id)[0].replyId, messages[2].id)
  assert.deepEqual(store.origins(messages[2].id), [workspace.path])
})

for (const outcome of ['passed', 'reviewed'] as const) test('receipt lookup rejects stale ' + outcome + ' results', async t => {
  const f = planner(t)
  const { ledger, store, state, bot, crew, workspace, memory } = f
  await f.delegate('pricing')
  const [id] = workspace.sessionIds
  const [task] = ledger.activeTasks()
  const head = 'a'.repeat(40)
  const tree = ledger.worktree(id)!
  memory.projects.checkoutBase = () => ({ baseBranch: tree.branch, baseCommit: head })
  let retest = false
  const inspect = t.mock.method(f.api, 'projectAction', async () => ({ retest }))
  const body = outcome === 'passed' ? 'Verified the API.' : 'Reviewed translations. No code changed.'
  finish(f, id, 'COBOT_TEST ' + outcome + ' ' + head + '\n' + body)
  ledger.saveWorktree(ledger.find(id)!, { ...tree, integration: { inputs: [], outcome, verifiedHead: head } })
  ledger.acknowledge(ledger.find(id)!)
  const read = () => f.run({ action: 'results' }) as Promise<any>
  const { results } = await read()
  assert.equal(results[0].answer, body)
  assert.equal(results[0].status, 'complete')
  assert.equal(results[0].integration.outcome, outcome)
  assert.equal(results[0].head, head)
  assert.deepEqual(inspect.mock.calls[0].arguments[0], { op: 'treeStatus', sessionId: id })
  assert.equal(inspect.mock.calls[0].arguments[2], bot.id)
  retest = true
  const changedInputs = (await read()).results[0]
  assert.equal(changedInputs.integration.outcome, 'unknown')
  assert.equal(changedInputs.answer, undefined)
  retest = false
  memory.projects.checkoutBase = () => ({ baseBranch: tree.branch, baseCommit: 'c'.repeat(40) })
  const stale = (await read()).results[0]
  assert.equal(stale.integration.outcome, 'unknown')
  assert.equal(stale.answer, undefined)
  assert.equal(workspace.sessionIds.length, 1)
  assert.equal(ledger.task(task.id).remaining, 2)
  assert.equal(store.messages(bot.id, 10).length, 1)
  f.access.erased = true
  assert.deepEqual(await read(), { error: 'task_unavailable' })
})

test('a later private recheck replaces the verdict without repeating either answer', async t => {
  const f = planner(t)
  await f.delegate('pricing')
  const [id] = f.workspace.sessionIds
  const tree = f.ledger.worktree(id)!
  const head = 'a'.repeat(40)
  f.memory.projects.checkoutBase = () => ({ baseBranch: tree.branch, baseCommit: head })
  finish(f, id, 'COBOT_TEST passed ' + head + '\nOriginal tests passed.')
  f.ledger.saveWorktree(f.ledger.find(id)!, { ...tree, integration: { inputs: [], outcome: 'passed', verifiedHead: head } })
  const target = f.agents.get(id)!
  const events = target.session.snapshotEvents()
  events.push({ seq: 5, type: 'turn/start', data: {} },
    { seq: 6, type: 'user/message', data: { source: { kind: 'user' } } },
    { seq: 7, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'COBOT_TEST failed\nPrivate reason' }] } } },
    { seq: 8, type: 'turn/end', data: { reason: { kind: 'completed' } } })
  f.api.onEvent(target, events.at(-1)!)
  const { results } = await f.run({ action: 'results' }) as any
  assert.equal(results[0].integration.outcome, 'failed')
  assert.equal(results[0].answer, undefined)
})

test('source activity excludes the current session and allows parallel assignments alongside a worktree', async t => {
  const f = planner(t)
  await f.delegate('owner', { worktree: false })
  await f.delegate('sibling')
  const [task] = f.ledger.activeTasks()
  const [owner] = f.ledger.projects(task.id)
  for (const status of ['running', 'waiting']) {
    f.ledger.update(owner, status, status === 'waiting')
    const { results } = await f.run({ action: 'results' }) as any
    assert.equal(results[0].status, status)
    assert.equal(results[0].sourceBusy, undefined)
    assert.equal(results[1].sourceBusy, true)
    assert.equal(f.ledger.sourceBusy(f.workspace.path), true)
  }
  assert.equal((await f.delegate('docs', { worktree: false })).dispatched, true)
  const { results } = await f.run({ action: 'results' }) as any
  assert.deepEqual(results.map(r => r.checkout), ['original', 'worktree', 'original'])
  assert.deepEqual(results.map(r => r.sourceBusy), [true, true, true])
  assert.equal(f.ledger.task(task.id).remaining, 0)
})

for (const group of [false, true]) test('confirmed approvals update the live card without a model turn, group=' + group, async t => {
  const f = planner(t, 'Check the project', group)
  await f.delegate('check', { worktree: false })
  const [task] = f.ledger.activeTasks()
  const [row] = f.ledger.projects(task.id)
  const next = () => f.crew.followUp(f.store, f.room, task.id)
  const card = () => f.crew.tasks(f.room, [task.id], f.bot)[0]
  const pet = () => f.crew.petTasks(f.store)
  let revision = 0
  for (const through of [2, 5]) {
    const approval = { digest: digest('sensitive-' + through), through }
    f.ledger.update(row, 'waiting', true, approval)
    const [report] = f.ledger.reports()
    assert.ok(report.revision > revision)
    revision = report.revision
    f.ledger.reported(report, revision)
    assert.equal(next(), undefined)
    assert.equal(f.ledger.approvalReported(row, approval), true)
    assert.equal(card().phase, 'waiting')
    assert.equal(card().projects[0].approval, true)
    assert.ok(!JSON.stringify(card()).includes(approval.digest))
    assert.equal(pet().tasks[0].kind, 'attention')
    assert.equal(pet().revision, 0)
    f.ledger.update(row, 'waiting', true, approval)
    assert.deepEqual(f.ledger.reports(), [])
    assert.equal(next(), undefined)
  }
  assert.equal(f.store.messages(f.room, 10).length, 1)
  f.ledger.update(row, 'running')
  assert.equal(card().projects[0].approval, undefined)
  assert.equal(pet().tasks[0].kind, 'working')
  finish(f, row.sessionId, 'Verified')
  f.memory.model = async ({ tools }) => ({ text: group ? 'Verified'
    : (await tools!.cobot_task.run({ action: 'finish', reply: 'Verified' }))[chatReply] })
  await next()!.run(f.controller.signal, () => true)
  assert.deepEqual(f.store.messages(f.room, 10).map(m => m.text), [f.request.text, 'Verified'])
  assert.equal(pet().tasks[0].kind, 'complete')
  assert.equal(pet().revision, 1)
})

test('a deployment follow-up keeps the latest request and partial result through an approval', async t => {
  const f = deliveryFixture(t)
  await f.delegate('pricing', { worktree: false })
  const [task] = f.ledger.activeTasks()
  const [session] = f.workspace.sessionIds
  finish(f, session, 'Build passed')
  f.memory.model = async ({ tools }) => ({
    text: (await tools!.cobot_task.run({ action: 'finish', reply: 'Build passed' }))[chatReply],
  })
  await f.report(task.id)
  const turn = ownerTurn(f, 'Install the build locally so I can try it')
  const ref = turn.capabilities.continueRef!(task.id)
  assert.equal((await turn.run({ action: 'continue', ref })).dispatched, true)
  const assignment = messageText(f.agents.get(session)!.inbox!.nextTurn[0])
  assert.ok(assignment.endsWith(turn.request.text))
  const [row] = f.ledger.projects(task.id)
  f.ledger.update(row, 'waiting', true, { digest: 'approval', through: 7 })
  assert.equal(f.crew.followUp(f.store, f.room, task.id), undefined)
  const partial = 'Package installation failed due to a missing dependency. Only the client preview was updated.'
  finish(f, session, partial)
  let report
  f.memory.model = async ({ input, tools }) => {
    report = input
    return { text: (await tools!.cobot_task.run({ action: 'await_user', reply: 'Use the alternate package source?' }))[chatReply] }
  }
  await f.report(task.id)
  assert.deepEqual(report.supplements, [turn.request.text])
  assert.equal(report.results[0].answer, partial)
  assert.equal(report.results[0].approval, undefined)
  assert.equal(f.ledger.task(task.id).status, 'active')
  assert.equal(f.store.messages(f.room, 1)[0].text, 'Use the alternate package source?')
})

test('a sibling finishing during wait gets one fresh report as soon as the room is free', async t => {
  const f = planner(t)
  for (const key of ['first', 'second']) await f.delegate(key, { worktree: false })
  const [task] = f.ledger.activeTasks()
  const [first, second] = f.workspace.sessionIds
  finish(f, first, 'One')
  Object.assign(f.memory, { active: () => false, pipeline: { jobs: new Jobs(f.state) } })
  const spend = t.mock.fn(() => true)
  const service = cobotCrew(f.memory, f.crew, () => true, async () => {}, undefined, spend)
  const wake = () => service.followUp(f.room, task.id)
  const updates = []
  f.memory.model = async ({ input, tools }) => {
    updates.push(input.results.filter(row => row.updated).map(row => row.answer))
    if (updates.length === 1) {
      finish(f, second, 'Two')
      wake()
      wake()
      return { text: (await tools!.cobot_task.run({ action: 'wait' }))[chatReply] }
    }
    return { text: (await tools!.cobot_task.run({ action: 'finish', reply: 'Both checked.' }))[chatReply] }
  }
  wake()
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(updates, [['One'], ['Two']])
  assert.equal(spend.mock.callCount(), 2)
  assert.equal(f.ledger.task(task.id).status, 'ended')
  assert.deepEqual(f.store.messages(f.room, 10).map(m => m.text), [f.request.text, 'Both checked.'])
  assert.equal(wake(), undefined)
})

test('an approval card leaves a sibling result actionable and a replacement request intact', async t => {
  const f = planner(t)
  await f.delegate('first')
  await f.delegate('second', { worktree: false })
  const [task] = f.ledger.activeTasks()
  const [first, second] = f.ledger.projects(task.id)
  finish(f, first.sessionId, 'First result')
  f.ledger.update(second, 'waiting', true, { digest: 'first-request', through: 2 })
  const next = () => f.crew.followUp(f.store, f.room, task.id)
  let results
  f.memory.model = async ({ input, tools }) => {
    results = input.results
    f.ledger.update(second, 'waiting', true, { digest: 'second-request', through: 4 })
    return { text: (await tools!.cobot_task.run({ action: 'wait' }))[chatReply] }
  }
  await next()!.run(f.controller.signal, () => true)
  assert.equal(results[0].updated, true)
  assert.equal(results[0].answer, 'First result')
  assert.equal(results[1].approval, true)
  assert.equal(results[1].updated, undefined)
  assert.doesNotMatch(JSON.stringify(results), /first-request|second-request/)
  assert.equal(f.ledger.find(first.sessionId)?.pending, 0)
  assert.equal(f.ledger.find(second.sessionId)?.pending, 1)
  assert.equal(next(), undefined)
  assert.equal(f.ledger.find(second.sessionId)?.pending, 0)
  assert.equal(f.store.messages(f.room, 10).length, 1)
})

test('a wait confirmed as an approval before the model turn skips only that reminder', async t => {
  const f = planner(t)
  await f.delegate('first')
  await f.delegate('second')
  const [task] = f.ledger.activeTasks()
  const [first, second] = f.ledger.projects(task.id)
  finish(f, first.sessionId, 'Ready')
  f.ledger.update(second, 'waiting', true)
  const stale = f.crew.followUp(f.store, f.room, task.id)!
  f.ledger.update(second, 'waiting', true, { digest: 'confirmed', through: 3 })
  let spent = false
  await stale.run(f.controller.signal, () => (spent = true))
  assert.equal(spent, false)
  assert.equal(stale.valid(), false)
  assert.equal(f.ledger.find(first.sessionId)?.pending, 1)
  await waitForMore(f, task.id)
  assert.equal(f.ledger.find(second.sessionId)?.pending, 0)
  assert.equal(f.store.messages(f.room, 10).length, 1)
})

for (const status of ['running', 'complete']) test('an old question is dropped after the project becomes ' + status, async t => {
  const f = planner(t)
  await f.delegate('first')
  const [task] = f.ledger.activeTasks()
  const [row] = f.ledger.projects(task.id)
  f.ledger.update(row, 'waiting', true)
  const next = () => f.crew.followUp(f.store, f.room, task.id)
  const stale = next()!
  f.memory.model = async () => {
    if (status === 'complete') finish(f, row.sessionId, 'Finished')
    else f.ledger.update(row, 'running')
    return { text: 'Obsolete question' }
  }
  await stale.run(f.controller.signal, () => true)
  assert.equal(stale.valid(), false)
  assert.equal(f.store.messages(f.room, 10).length, 1)
  if (status === 'running') {
    assert.equal(next(), undefined)
    assert.equal(f.ledger.find(row.sessionId)?.pending, 0)
    finish(f, row.sessionId, 'Finished')
  }
  f.memory.model = async ({ tools }) => ({
    text: (await tools!.cobot_task.run({ action: 'finish', reply: 'Finished' }))[chatReply],
  })
  await next()!.run(f.controller.signal, () => true)
  assert.deepEqual(f.store.messages(f.room, 10).map(m => m.text), [f.request.text, 'Finished'])
})

test('overnight, a session needs input while a sibling runs and both report completion', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date(2026, 11, 24, 1).getTime() })
  const f = planner(t)
  await f.delegate('pricing')
  await f.delegate('ticket')
  const [task] = f.ledger.activeTasks()
  const [row] = f.ledger.projects(task.id)
  f.ledger.update(row, 'waiting', true)
  let tools
  Object.assign(f.memory, { model: async req => { tools = req.tools; return { text: 'Check the project question.' } } })
  const next = () => f.crew.followUp(f.store, f.bot.id, task.id)
  await next()!.run(f.controller.signal, () => true)
  assert.deepEqual(tools, {})
  assert.equal(next(), undefined)
  assert.equal(f.store.messages(f.bot.id, 1)[0].text, 'Check the project question.')
  for (const id of f.workspace.sessionIds) finish(f, id, 'Complete')
  Object.assign(f.memory, { model: async () => ({ text: 'Both projects finished.' }) })
  await next()!.run(f.controller.signal, () => true)
  assert.equal(f.store.messages(f.bot.id, 1)[0].text, 'Both projects finished.')
  assert.equal(next(), undefined)
})

for (const cause of ['erased', 'deleted', 'revoked', 'cancelled', 'aborted', 'budget']) {
  test('automatic task reply respects ' + cause, async t => {
    const f = planner(t)
    await f.delegate('pricing')
    const [task] = f.ledger.activeTasks()
    finish(f, f.workspace.sessionIds[0], 'Private result')
    let calls = 0
    Object.assign(f.memory, { model: async () => {
      calls++
      if (cause === 'revoked') f.store.setWorkspaces(f.bot.id, [], ['demo'])
      if (cause === 'cancelled') await f.api.cancel(task.id, undefined, f.bot.id)
      if (cause === 'aborted') f.controller.abort()
      return { text: 'Private result' }
    } })
    if (cause === 'erased') f.access.erased = true
    if (cause === 'deleted') f.store.removeMessage(f.bot.id, f.request.id)
    const next = () => f.crew.followUp(f.store, f.bot.id, task.id)
    await next()?.run(f.controller.signal, () => cause !== 'budget')
    assert.equal(calls, ['revoked', 'cancelled', 'aborted'].includes(cause) ? 1 : 0)
    const replies = f.store.messages(f.bot.id, 10).filter(m => m.sender === f.bot.id)
    assert.equal(replies.length, cause === 'budget' ? 1 : 0)
    if (cause === 'budget') assert.match(replies[0].text, /wakeup limit[\s\S]*Private result/)
    else assert.doesNotMatch(JSON.stringify(replies), /Private result/)
    assert.equal(next(), undefined)
  })
}

test('one bot message splits into scoped worktrees, retries by key and keeps successful siblings', async t => {
  const { delegate, store, bot, ledger, workspace, crew, request, agents, teams, api, services } = planner(t)
  const first = await delegate('pricing')
  assert.deepEqual(first, { dispatched: true, key: 'pricing', status: 'queued' })
  assert.deepEqual(await delegate('pricing'), first)
  assert.deepEqual(await delegate('pricing', { brief: 'Change target' }), { error: 'conflict' })
  assert.deepEqual(await delegate('pricing', { team: false }), { error: 'conflict' })
  assert.deepEqual(await delegate('ticket', { workspace: 'other' }), { error: 'workspace_unavailable' })
  const create = services.worktrees.create
  services.worktrees.create = async () => { throw Error('unavailable') }
  assert.deepEqual(await delegate('ticket'), { error: 'worktree_not_sent' })
  services.worktrees.create = create
  assert.equal(ledger.activeTasks().length, 1)
  const [task] = ledger.activeTasks()
  assert.equal(task.remaining, 2)
  assert.deepEqual(await delegate('ticket'), { dispatched: true, key: 'ticket', status: 'queued' })
  const [message] = store.messages(bot.id, 1)
  assert.equal(message.id, request.id)
  assert.equal(message.taskId, task.id)
  assert.equal(ledger.task(task.id).remaining, 1)
  const rows = ledger.projects(task.id)
  assert.equal(rows.length, 2)
  assert.deepEqual([...teams], [workspace.sessionIds[0]])
  assert.equal(workspace.sessionIds.length, 3) // One empty session from failed worktree creation.
  const briefs = [workspace.sessionIds[0], workspace.sessionIds[2]].map(id => messageText(agents.get(id)!.inbox!.nextTurn[0]))
  assert.match(briefs[0], /Implement pricing/)
  assert.match(briefs[1], /Implement ticket/)
  assert.doesNotMatch(briefs[0], /Implement ticket|Deliver both/)
  assert.doesNotMatch(briefs[1], /Implement pricing|Deliver both/)
  const [card] = crew.tasks(bot.id, [task.id], bot)
  assert.deepEqual(card.projects.map(p => p.title).sort(), ['pricing', 'ticket'])
  assert.doesNotMatch(JSON.stringify(card), /private later session title/)
  assert.deepEqual(api.tasks(), [])
  assert.deepEqual(crew.tasks('other', [task.id]), [])
  await api.cancel(task.id, undefined, bot.id)
  assert.deepEqual(ledger.projects(task.id).map(row => row.status), ['stopped', 'stopped'])
  assert.deepEqual(await delegate('extra'), { error: 'task_unavailable' })
})

test('integration waits for both receipts and preserves mandatory tests from the original assignment', async t => {
  const f = planner(t)
  await f.delegate('pricing', { requireTests: true })
  await f.delegate('ticket')
  const [task] = f.ledger.activeTasks()
  const rows = f.ledger.projects(task.id)
  const next = () => f.crew.followUp(f.store, f.room, task.id)
  const integrate = t.mock.method(f.api, 'integrate', async () => ({ status: 'complete' }))
  assert.deepEqual(await f.run({ action: 'integrate', keys: ['pricing', 'ticket'] }), { error: 'direct_request_required' })
  finish(f, rows[0].sessionId, 'Committed')
  assert.equal((await waitForMore(f, task.id)).includes('integrate'), false)
  finish(f, rows[1].sessionId, 'Committed')
  const errors = []
  f.memory.model = async ({ tools }) => {
    const send = refs => tools!.cobot_task.run({ action: 'integrate', refs, brief: 'Test both', requireTests: false })
    errors.push(await send(['p2', 'missing']), await send(['p2', 'p2']))
    await send(['p1', 'p2'])
    return { text: 'Combined checks' }
  }
  await next()!.run(f.controller.signal, () => true)
  assert.deepEqual(errors, [{ error: 'task_unavailable' }, { error: 'invalid_input' }])
  assert.equal(integrate.mock.callCount(), 1)
  const [owner, args, , , source, room, speaker] = integrate.mock.calls[0].arguments
  assert.equal(owner, f.owner)
  assert.equal(source.id, task.id)
  assert.equal(room, f.room)
  assert.equal(speaker.automatic, true)
  assert.equal(args.requireTests, true)
  assert.deepEqual(args.sessionIds, rows.map(r => r.sessionId))
  assert.equal(next(), undefined)
})

test('a bot can decide after reading both results whether to integrate and require tests', async t => {
  const f = planner(t)
  await f.delegate('pricing')
  await f.delegate('ticket')
  const [task] = f.ledger.activeTasks()
  for (const id of f.workspace.sessionIds) finish(f, id, 'Committed')
  const calls = []
  f.api.integrate = async (_owner, args) => { calls.push(args); return { sessionId: 'existing', status: 'complete' } }
  assert.deepEqual(calls, [])
  let reply
  Object.assign(f.memory, { model: async ({ input, tools }) => {
    const refs = input.results.map(row => row.ref)
    reply = await tools.cobot_task.run({ action: 'integrate', refs, brief: 'Run the combined checks', requireTests: true })
    return { text: 'Already integrated' }
  } })
  await f.crew.followUp(f.store, f.bot.id, task.id)!.run(f.controller.signal, () => true)
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0].sessionIds, f.ledger.projects(task.id).map(row => row.sessionId))
  assert.equal(calls[0].requireTests, true)
  assert.deepEqual(reply, { dispatched: false, existing: true, status: 'complete' })
})

for (const cause of ['cancel', 'revoke', 'failure']) test('integration is not offered after ' + cause, async t => {
  const f = planner(t)
  await f.delegate('pricing')
  await f.delegate('ticket')
  const [task] = f.ledger.activeTasks()
  const [first, second] = f.workspace.sessionIds
  if (cause === 'failure') failQuota(f, first, 'other')
  else finish(f, first, 'Ready')
  finish(f, second, 'Ready')
  const integrate = t.mock.method(f.api, 'integrate', assert.fail)
  if (cause === 'cancel') await f.api.cancel(task.id, undefined, f.room)
  if (cause === 'revoke') f.store.setWorkspaces(f.bot.id, [], ['demo'])
  let actions
  f.memory.model = async ({ tools }) => {
    actions = tools?.cobot_task?.properties?.action?.enum
    return { text: 'Some changes unavailable.' }
  }
  await f.crew.followUp(f.store, f.room, task.id)?.run(f.controller.signal, () => true)
  assert.equal(integrate.mock.callCount(), 0)
  assert.equal(actions?.includes('integrate') ?? false, false)
  assert.equal(f.store.messages(f.room, 10).length, cause === 'failure' ? 2 : 1)
})

test('Bot grants and live DSH access both gate workspace reads, assignments and task cards', async t => {
  const { crew, send, workspace, input, config, services, access, ledger } = fixture(t)
  const { bot, room } = input
  const extra = { ...workspace, id: 'extra', title: 'Extra', path: tempDirectory('other-') }
  config.workspaces.push(extra.id)
  services.workspaceRegistry.list = () => [workspace, extra]
  const restricted = { ...bot, workspaceIds: [extra.id] }
  assert.deepEqual(crew.workspaces().map(w => w.id), ['demo', 'extra'])
  assert.deepEqual(crew.workspaces(bot).map(w => w.id), ['demo'])
  assert.deepEqual(crew.workspaces({ ...bot, workspaceIds: undefined }), [])
  assert.deepEqual(crew.workspaces({ ...bot, id: 'cobot', workspaceIds: config.workspaces }).map(w => w.id), ['demo', 'extra'])
  writeFileSync(join(workspace.path, 'sample.txt'), 'demo file')
  const sources: string[] = []
  const read = caller => crew.read({ workspace: workspace.id, path: 'sample.txt' }, p => sources.push(p), caller)
  assert.throws(() => read(restricted), /workspace_unavailable/)
  await assert.rejects(send({ bot: restricted }), /workspace_unavailable/)
  assert.deepEqual(workspace.sessionIds, [])
  assert.deepEqual(ledger.activeTasks(), [])
  assert.deepEqual(sources, [])
  assert.equal(read(bot).text, 'demo file')
  assert.deepEqual(sources, [workspace.path])
  const { taskId } = await send()
  assert.equal(crew.tasks(room, [taskId], bot)[0].id, taskId)
  assert.deepEqual(crew.tasks(room, [taskId], restricted), [])
  assert.deepEqual(crew.tasks(room, undefined, restricted), [])
  config.workspaces = []
  assert.equal(read(bot).text, 'demo file')
  assert.deepEqual(crew.workspaces(bot).map(w => w.id), ['demo'])
  assert.deepEqual(crew.workspaces(bot, true), [])
  assert.throws(() => read({ ...bot, id: 'cobot' }), /workspace_unavailable/)
  access.denied = workspace.id
  assert.throws(() => read(bot), /workspace_unavailable/)
  assert.deepEqual(crew.workspaces(bot), [])
  assert.deepEqual(crew.tasks(room, undefined, bot), [])
})

test('a Bot can start work outside the main scope and a sibling cannot inherit that grant', async t => {
  const { api, crew, send, workspace, input, config, state, ledger, agents } = fixture(t)
  const store = new CrewStore(state)
  const sibling = store.saveBot({ name: 'Writer' })
  config.workspaces = []
  assert.deepEqual(api.roots(), [])
  assert.deepEqual(crew.workspaces(sibling), [])
  assert.throws(() => api.readWorkspace({ workspace: workspace.id, path: '.' }, assert.fail), /workspace_unavailable/)
  const { taskId, sessionId } = await send({ worktree: false, team: false })
  const row = ledger.find(sessionId)!
  assert.equal(api.current(row, agents.get(sessionId)!), true)
  assert.equal(api.visibleTask(ledger.task(taskId)), undefined)
  assert.equal(api.tasks(true, input.room)[0].id, taskId)
  store.setWorkspaces(sibling.id, [workspace.id], [workspace.id])
  store.setWorkspaces(input.bot.id, [], [workspace.id])
  assert.equal(api.permitted(row), false)
  assert.deepEqual(api.tasks(true, input.room), [])
  await api.reconcile()
  assert.equal(ledger.find(sessionId)!.status, 'stopped')
  assert.deepEqual(api.roots(), [])
})

test('ordinary lookups skip model discovery and execution options resolve only one matching page', async t => {
  const f = planner(t)
  let catalogs = 0
  const details: string[] = []
  Object.assign(f.services, { llm: {
    listProviders: () => [{ id: 'offline' }],
    listModels: () => {
      catalogs++
      return Array.from({ length: 100 }, (_, i) => ({ id: 'model' + i, name: i < 75 ? 'Regular' : 'Special' }))
    },
    resolveModelInfo(_provider: string, id: string) {
      details.push(id)
      return { reasoning: { efforts: [{ id: 'medium' }] } }
    },
  } })
  const list = (args = {}) => f.run({ action: 'list', ...args })
  assert.deepEqual((await list()).tasks, [])
  assert.deepEqual(await list({ scope: 'tasks', query: 'missing' }), { tasks: [] })
  assert.deepEqual(await list({ scope: 'workspaces' }), { workspaces: [{ id: 'demo', title: 'Demo' }] })
  assert.equal(catalogs, 0)
  const first = await list({ scope: 'models', query: 'special' })
  assert.equal(first.nextOffset, 1)
  assert.equal(first.executionModels.length, 24)
  assert.deepEqual(details, Array.from({ length: 24 }, (_, i) => 'model' + (75 + i)))
  const last = await list({ scope: 'models', query: 'special', offset: first.nextOffset })
  assert.deepEqual(last.executionModels, [{ provider: 'offline', model: 'model99', name: 'Special', reasoningEfforts: ['medium'] }])
  assert.equal(last.nextOffset, undefined)
  assert.equal(details.length, 25)
  assert.equal(catalogs, 1)
})

test('model tools expose only the speaker’s workspaces, including consultations and scheduled turns', async t => {
  const { crew, workspace, input, config, services, memory, state, controller } = fixture(t)
  const store = new CrewStore(state)
  const bot = input.bot
  const other = { ...workspace, id: 'other', title: 'Other', path: tempDirectory('other-') }
  config.workspaces.push(other.id)
  services.workspaceRegistry.list = () => [workspace, other]
  const request = store.append(bot.id, 'user', 'Check demo')
  const turn = (room = bot.id, direct = false) => crewTools(memory, store, {
    bot, room, direct, request, projects: crew, signal: controller.signal,
    validate() {}, report: async () => {}, access: { enabled: () => [], origins: () => [] } as any, automations: {} as any,
  })
  for (const args of [[bot.id, true], [bot.id, false], ['cobot', false]] as const) {
    const { tools, allowed, origins } = turn(args[0], args[1])
    assert.deepEqual(allowed, [workspace.path])
    assert.deepEqual(await tools.cobot_workspace.run({ workspace: other.id, path: '.' }), { error: 'workspace_unavailable' })
    assert.deepEqual(await tools.cobot_task.run({ action: 'delegate', workspace: other.id }),
      { error: args[1] ? 'workspace_unavailable' : 'direct_request_required' })
    assert.equal(origins.size, 0)
    assert.deepEqual(await tools.cobot_task.run({ action: 'list' }), {
      workspaces: [{ id: workspace.id, title: workspace.title }], ...(args[0] === bot.id && { tasks: [] }),
    })
    assert.deepEqual(await tools.cobot_task.run({ action: 'list', scope: 'models' }), args[1]
      ? { worktreeAvailable: true, teamAvailable: true, executionModels: [] } : { error: 'invalid_input' })
    assert.deepEqual([...origins], [workspace.path])
  }
  assert.equal(turn('group').tools.cobot_workspace, undefined)
  config.workspaces = [other.id]
  assert.deepEqual(turn().allowed, [workspace.path])
  assert.ok(turn().tools.cobot_task)
  assert.equal(turn('cobot').tools.cobot_workspace, undefined)
})

function modelCatalog(f: ReturnType<typeof planner>) {
  Object.assign(f.services, { llm: {
    listProviders: () => [{ id: 'owner' }, { id: 'speaker' }],
    listModels: () => [{ id: 'shared' }],
    isModelInCatalog: () => true,
    resolveCallConfig: choice => choice,
  } })
  const { create } = f.services.sessionController
  f.services.sessionController.create = async input => {
    const result = await create(input)
    let selected
    f.agents.get(input.sessionId)!.model = { current: () => selected, select: route => { selected = route } }
    return result
  }
}

test('a group uses the accepting bot’s choices, even when the owner has a different fixed model', async t => {
  const allowed = { provider: 'speaker', model: 'shared' }
  const outside = { provider: 'owner', model: 'shared' }
  const f = planner(t, 'Group request', true, { mode: 'auto', models: [allowed], preference: 'economy' })
  modelCatalog(f)
  setDispatchPolicy(f.state, 'cobot', { mode: 'fixed', models: [outside], preference: 'balanced' })
  assert.match(f.taskTool.description, /Favor lower cost/)
  assert.doesNotMatch(f.taskTool.description, /before upgrading|stronger model/i)
  const list = await f.run({ action: 'list', scope: 'models' })
  assert.deepEqual(list.executionModels.map(m => m.provider), ['speaker'])
  assert.deepEqual(await f.delegate('outside', outside), { error: 'model_unavailable' })
  assert.equal(f.workspace.sessionIds.length, 0)
  await f.delegate('inside', allowed)
  assert.deepEqual(f.workspace.sessionIds.map(id => f.agents.get(id)!.model!.current()), [allowed])
})

test('the default smart planner can select models across providers without a saved policy', async t => {
  const f = planner(t)
  modelCatalog(f)
  assert.match(f.taskTool.description, /fit each new assignment from all available models/)
  assert.doesNotMatch(f.taskTool.description, /before upgrading|stronger model/i)
  const list = await f.run({ action: 'list', scope: 'models' })
  assert.deepEqual(list.executionModels.map(m => m.provider).sort(), ['owner', 'speaker'])
})

test('neutral dispatch leaves the choice of model and optional reasoning effort to the planner', async t => {
  const a = { provider: 'owner', model: 'shared' }
  const b = { provider: 'speaker', model: 'shared' }
  const f = planner(t, 'Private request', false, { mode: 'auto', models: [a, b], preference: 'balanced' })
  modelCatalog(f)
  assert.match(f.taskTool.description, /fit each new assignment/)
  assert.doesNotMatch(f.taskTool.description, /\bcost\b|\bquality\b/i)
  await f.delegate('first', b)
  await f.delegate('second', { ...a, reasoningEffort: 'high' })
  assert.deepEqual(f.workspace.sessionIds.map(id => f.agents.get(id)!.model!.current()), [
    b, { ...a, reasoningEffort: 'high' },
  ])
})

test('a pinned model still accepts a supported effort without requiring one', async t => {
  const route = { provider: 'speaker', model: 'shared' }
  const f = planner(t, 'Private request', false, { mode: 'fixed', models: [route], preference: 'balanced' })
  modelCatalog(f)
  await f.delegate('first', { reasoningEffort: 'low' })
  await f.delegate('second')
  assert.deepEqual(f.workspace.sessionIds.map(id => f.agents.get(id)!.model!.current()), [
    { ...route, reasoningEffort: 'low' }, route,
  ])
})

test('a pinned route ignores incompatible tool choices and never falls back when it disappears', async t => {
  const route = { provider: 'speaker', model: 'shared' }
  const f = planner(t, 'Private request', false, { mode: 'fixed', models: [route], preference: 'balanced' })
  modelCatalog(f)
  await f.delegate('first', { provider: 'owner', model: 'shared', reasoningEffort: 'high' })
  assert.deepEqual(f.workspace.sessionIds.map(id => f.agents.get(id)!.model!.current()), [route])
  f.memory.ctx.get('llm').isModelInCatalog = provider => provider === 'owner'
  assert.deepEqual(await f.delegate('second'), { error: 'model_unavailable' })
  assert.equal(f.workspace.sessionIds.length, 1)
})

test('bot assignments and receipt-based integration prefer the speaker’s provider even when the owner uses another', async t => {
  const f = planner(t)
  f.bot.model = { provider: 'speaker', model: 'planner' }
  f.owner.model = { current: () => ({ provider: 'owner', model: 'planner' }) }
  modelCatalog(f)
  const list = await f.run({ action: 'list', scope: 'models' })
  assert.equal(list.preferredProvider, 'speaker')
  assert.deepEqual(list.executionModels.map(m => m.provider), ['speaker', 'owner'])
  await f.delegate('pricing', { model: 'shared', reasoningEffort: 'high' })
  await f.delegate('ticket', { model: 'shared', provider: 'owner' })
  assert.deepEqual(f.workspace.sessionIds.map(id => f.agents.get(id)!.model!.current()), [
    { provider: 'speaker', model: 'shared', reasoningEffort: 'high' }, { provider: 'owner', model: 'shared' },
  ])
  for (const id of f.workspace.sessionIds) finish(f, id, 'Committed')
  f.store.saveBot({ ...f.bot, model: f.bot.model }, f.config.workspaces)
  const integrate = t.mock.method(f.api, 'integrate', async () => ({}))
  f.memory.model = async ({ tools }) => {
    await tools!.cobot_task.run({ action: 'integrate', refs: ['p1', 'p2'], brief: 'Check both', model: 'shared' })
    return { text: 'Checking' }
  }
  await f.crew.followUp(f.store, f.room, f.ledger.activeTasks()[0].id)!.run(f.controller.signal, () => true)
  assert.equal(integrate.mock.calls[0].arguments[1].provider, 'speaker')
})

test('private bot can select session settings on a direct assignment without changing the owner', async t => {
  const { crew, workspace, input, config, services, memory, state, controller, agents, owner, teams } = fixture(t)
  const store = new CrewStore(state)
  const bot = input.bot
  const request = store.append(bot.id, 'user', 'Check demo')
  const { tools } = crewTools(memory, store, { bot, room: bot.id, direct: true, request, projects: crew,
    signal: controller.signal, validate() {}, report: async () => {},
    access: { enabled: () => [], origins: () => [] } as any, automations: {} as any })
  const route = { provider: 'local', model: 'small', reasoningEffort: 'low' }
  const { create } = services.sessionController
  let selected
  services.sessionController.create = async args => {
    const result = await create(args)
    const worker = agents.get(result.sessionId)!
    worker.model = { current: () => selected, select: choice => {
      assert.equal(worker.inbox!.nextTurn.length, 0)
      selected = choice
    } }
    return result
  }
  Object.assign(services, { llm: { isModelInCatalog: (p, m) => p === 'local' && ['small', 'changed'].includes(m),
    resolveCallConfig: choice => choice } })
  const delegate = (model: string) => tools.cobot_task.run({ action: 'delegate', workspace: workspace.id, ...route, model, team: true })
  assert.deepEqual(await delegate('missing'), { error: 'model_unavailable' })
  assert.equal(workspace.sessionIds.length, 0)
  assert.deepEqual(await delegate('small'), { dispatched: true })
  assert.deepEqual(selected, route)
  assert.equal(owner.model, undefined)
  assert.deepEqual([...teams], workspace.sessionIds)
  assert.equal(workspace.sessionIds.length, 1)
  assert.deepEqual(await delegate('changed'), { error: 'conflict' })
  assert.equal(workspace.sessionIds.length, 1)
})

test('revoking a bot grant during native session creation leaves the new session without a prompt', async t => {
  const { input, send, services, workspace, agents, ledger } = fixture(t)
  const create = services.sessionController.create
  services.sessionController.create = args => {
    input.bot.workspaceIds = []
    return create(args)
  }
  await assert.rejects(send(), /worktree_not_sent/)
  assert.equal(workspace.sessionIds.length, 1)
  assert.deepEqual(agents.get(workspace.sessionIds[0])!.inbox!.nextTurn, [])
  assert.deepEqual(ledger.activeTasks(), [])
})

test('confirmed crew work uses a fresh DSH root, Team board, checkout and owner ledger without forwarding private chat', async t => {
  const { api, crew, agents, teams, ledger, state, send, owner, workspace, memory, services, access, input } = fixture(t)
  owner.session.snapshotEvents().push({ type: 'turn/start', seq: 0, data: {} },
    { type: 'user/message', seq: 1, data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Unrelated chat' }] } })
  const { taskId } = await send()
  const [sessionId] = workspace.sessionIds
  const target = agents.get(sessionId)!
  assert.deepEqual([...teams], [sessionId])
  assert.ok(ledger.taskOrigin(taskId, owner.session))
  assert.deepEqual(ledger.origins(owner.id, 0, 2), [])
  assert.equal(ledger.task(taskId).remaining, 2)
  assert.equal(ledger.taskRoom(taskId), input.room)
  assert.deepEqual(api.tasks(true), [])
  assert.equal(api.tasks(true, input.room)[0].id, taskId)
  const [receipt] = ledger.reports()
  assert.equal(receipt.owner, -1)
  assert.equal(taskReport(receipt, api.project(receipt), true)?.report.fromPanel, true)
  const [message] = target.inbox!.nextTurn.splice(0)
  assert.deepEqual(message.source, { kind: 'cobot', taskId })
  const brief = messageText(message)
  for (const field of ['小禾', '审核', '核对交付项', 'test-branch', 'team_task_create']) assert.ok(brief.includes(field))
  assert.doesNotMatch(brief, /Private instructions|Unrelated chat|secret-room|secret-bot|private-key/)
  assert.doesNotMatch(JSON.stringify(state.db.prepare('SELECT * FROM cobot_tasks').all()), /核对|小禾|private-key|secret-room/)
  const card = status => [{ id: taskId,
    phase: ({ queued: 'dispatching', running: 'executing', waiting: 'waiting', complete: 'summarizing' })[status], projects: [{ status, workspaceTitle: 'Demo', sessionId, worktree: { branch: 'test-branch' } }] }]
  const rows = () => crew.tasks(input.room, [taskId, 'unknown', taskId])
  assert.deepEqual(rows(), card('queued'))
  const events = target.session.snapshotEvents()
  const start = { type: 'turn/start', seq: 1, data: {} }
  events.push(start, { type: 'user/message', seq: 2, data: message })
  target.status = 'running'
  api.onEvent(target, start)
  assert.deepEqual(rows(), card('running'))
  services.sessionController.state = async () => ({ pendingInput: ['approval'] })
  await api.reconcile()
  assert.deepEqual(rows(), card('waiting'))
  const end = { type: 'turn/end', seq: 4, data: { reason: { kind: 'completed' } } }
  events.push({ type: 'assistant/message', seq: 3, data: { message: { content: [{ type: 'text', text: 'private answer' }] } } }, end)
  target.status = 'idle'
  api.onEvent(target, end)
  const [report] = ledger.reports()
  assert.equal(projectAnswer(memory, report, target)?.text, 'private answer')
  ledger.reported(report, report.revision, 3)
  assert.deepEqual(rows(), card('complete'))
  access.erased = true
  assert.deepEqual(rows(), [])
})

test('a retried crew click never duplicates or changes the assignment, including after an uncertain flush', async t => {
  const { ledger, crew, send, services, input, workspace, owner, state } = fixture(t)
  services.sessions.flush = async () => false
  await assert.rejects(send({ worktree: false, team: false }), /delivery_uncertain/)
  const { taskId } = await send({ worktree: false, team: false })
  assert.equal(crew.tasks(input.room, [taskId])[0].projects[0].status, 'uncertain')
  assert.equal(ledger.task(taskId).remaining, 2)
  const other = new CrewStore(state).saveBot({ name: 'Another', workspaceIds: [workspace.id] }, [workspace.id])
  for (const changes of [{ team: true }, { bot: other },
    { room: 'other' }, { text: 'Different' }, { worktree: true }])
    await assert.rejects(send({ team: false, worktree: false, ...changes }), /conflict/)
  const unrelated = ledger.start('user', 1, 'panel', 3, { session: owner.session })
  assert.deepEqual(crew.tasks(input.room, [unrelated.id]), [])
  assert.equal(workspace.sessionIds.length, 1)
})

test('room task lists use durable ownership even before a message is attached or after it leaves history', async t => {
  const { api, state, crew, ledger, send, input, services } = fixture(t)
  const store = new CrewStore(state)
  const bot = input.bot
  const group = store.saveGroup({ name: 'Release', members: [bot.id, 'cobot'] }).id
  const submit = (room: string, requestId: string) => send({ room, bot, requestId, team: false, worktree: false })
  const create = services.sessionController.create
  const owners: (string | undefined)[] = []
  services.sessionController.create = args => {
    owners.push(ledger.taskRoom(ledger.find(args.sessionId)!.taskId))
    return create(args)
  }
  const first = await submit(bot.id, 'one')
  ledger.update(ledger.find(first.sessionId)!, 'complete')
  const shared = await submit(group, 'two')
  ledger.update(ledger.find(shared.sessionId)!, 'complete')
  const last = await submit(bot.id, 'three')
  assert.deepEqual(owners, [bot.id, group, bot.id])
  const card = store.append(bot.id, 'user', 'private', first.taskId)
  for (let i = 0; i < 105; i++) store.append(bot.id, bot.id, 'later')
  assert.ok(!store.messages(bot.id, 100).some(m => m.taskId))
  const ids = (room: string, selected?: string[]) => crew.tasks(room, selected).map(task => task.id)
  assert.deepEqual(ids(bot.id), [last.taskId, first.taskId])
  assert.deepEqual(ids(group), [shared.taskId])
  assert.deepEqual(ids(group, [last.taskId]), [])
  assert.deepEqual(ids(bot.id, [shared.taskId, first.taskId, last.taskId]), [first.taskId, last.taskId])
  assert.deepEqual(ids('cobot'), [])
  assert.deepEqual(api.tasks(true), [])
  store.removeMessage(bot.id, card.id)
  assert.deepEqual(ids(bot.id), [last.taskId, first.taskId])
  ledger.archive(first.taskId, true)
  assert.deepEqual(ids(bot.id), [last.taskId])
})

test('request retries cannot reassign a task and private tasks never wake the main assistant', async t => {
  const { ledger, owner, input, workspace, services, crew } = fixture(t)
  const chat = { session: owner.session, room: input.room, botId: input.bot.id }
  const integrated = ledger.start('user', 1, 'integration', 3, chat)
  assert.equal(ledger.taskRoom(integrated.id), input.room)
  assert.equal(ledger.start('user', 1, 'integration', 3, chat).id, integrated.id)
  assert.throws(() => ledger.start('user', 1, 'integration', 3, { ...chat, room: 'other' }), /conflict/)
  assert.throws(() => ledger.start('user', 1, 'integration', 3), /conflict/)
  const orphan = ledger.start('user', 1, 'crew/old', 3)
  assert.throws(() => ledger.start('user', 1, 'crew/old', 3, chat), /conflict/)
  assert.equal(ledger.taskRoom(orphan.id), undefined)
  assert.equal(ledger.hasUndelegatedTask(), false)
  const { row } = ledger.reserve(integrated.id, workspace.id, workspace.path, digest('integration'), 1)
  await services.sessionController.create({ workspaceId: workspace.id, sessionId: row.sessionId })
  ledger.delivered(row, 'message', 'integrate', { owner: -1, language: 'zh' })
  assert.deepEqual(crew.tasks(input.room).map(task => task.id), [integrated.id])
  assert.deepEqual(crew.tasks('other', [integrated.id]), [])
  const main = ledger.start('user', 1, 'plain', 3)
  assert.equal(ledger.taskRoom(main.id), 'cobot')
  assert.equal(ledger.hasUndelegatedTask(), true)
})

test('crew never falls back to a plain assignment, and rechecks permission during native creation', async t => {
  const { access, api, crew, ledger, input, send, controller, services, workspace, agents, teams } = fixture(t)
  await assert.rejects(send({ team: 'true' }), /invalid_input/)
  await assert.rejects(send({ bot: { ...input.bot, access: 'chat' } }), /task_unavailable/)
  access.writable = false
  await assert.rejects(send(), /task_unavailable/)
  access.writable = true
  access.denied = workspace.id
  assert.deepEqual(crew.workspaces(), [])
  await assert.rejects(send(), /workspace_unavailable/)
  access.denied = ''
  assert.equal(crew.workspaces()[0].path, workspace.path)
  const { worktrees, agentTeams } = services
  Object.assign(services, { worktrees: undefined })
  await assert.rejects(send(), /worktree_unavailable/)
  Object.assign(services, { worktrees, agentTeams: undefined })
  await assert.rejects(send(), /team_unavailable/)
  assert.deepEqual(api.tasks(), [])
  assert.equal(workspace.sessionIds.length, 0)
  const create = services.sessionController.create
  services.sessionController.create = async args => { access.member = false; return create(args) }
  Object.assign(services, { agentTeams })
  await assert.rejects(send(), /worktree_not_sent/)
  assert.equal(teams.size, 0)
  assert.equal(agents.get(workspace.sessionIds[0])!.inbox!.nextTurn.length, 0)
  assert.deepEqual(ledger.activeTasks(), [])
  access.member = true
  services.sessionController.create = create
  await send()
  assert.equal(ledger.activeTasks().length, 1)
  controller.abort()
  await assert.rejects(send({ requestId: 'another' }), /task_unavailable/)
})

test('crew links obey workspace and session revocation, and cancellation reaches the native queue', async t => {
  const { api, crew, send, agents, workspace, services, access, config, input, state } = fixture(t)
  const { taskId } = await send({ team: false, worktree: false })
  const [id] = workspace.sessionIds
  const rows = () => crew.tasks(input.room, [taskId])
  assert.equal(rows()[0].projects[0].sessionId, id)
  access.denied = id
  assert.deepEqual(rows(), [])
  access.denied = ''
  services.workspaceRegistry.archivedSessionIds.push(id)
  assert.deepEqual(rows(), [])
  services.workspaceRegistry.archivedSessionIds.length = 0
  config.workspaces = []
  assert.deepEqual(api.workspaces(), [])
  assert.equal(rows()[0].projects[0].sessionId, id)
  const store = new CrewStore(state)
  store.setWorkspaces(input.bot.id, [], [workspace.id])
  assert.deepEqual(crew.workspaces(input.bot), [])
  assert.throws(() => crew.read({ workspace: workspace.id, path: '.' }, assert.fail, input.bot), /workspace_unavailable/)
  assert.deepEqual(rows(), [])
  config.workspaces = [workspace.id]
  assert.deepEqual(rows(), [])
  store.setWorkspaces(input.bot.id, [workspace.id], [workspace.id])
  await assert.rejects(api.cancel(taskId), /task_unavailable/)
  await api.cancel(taskId, undefined, input.room)
  assert.deepEqual(agents.get(id)!.inbox!.nextTurn, [])
  assert.equal(rows()[0].projects[0].status, 'stopped')
})

function deliveryFixture(t: TestContext, group = false) {
  const f = planner(t, 'Check the pricing change and leave it for review.', group)
  const delivered: string[] = []
  const crew = crewProjects(f.memory, f.ledger, f.api, async () => f.owner, () => f.access.open,
    () => assert.fail('unexpected rollback'), async (room, task) => {
      assert.equal(f.ledger.task(task).status, 'ended')
      assert.equal(f.store.messages(room, 1)[0].sender, f.bot.id)
      assert.equal(f.ledger.projects(task).some(row => row.pending), false)
      delivered.push(task)
    })
  const tools = (text: string) => {
    const request = f.store.append(f.room, 'user', text)
    return crewTools(f.memory, f.store, { bot: f.bot, room: f.room, direct: true, request, projects: crew,
      signal: f.controller.signal, validate() {}, report: async () => {},
      access: { enabled: () => [], origins: () => [] } as any, automations: {} as any })
  }
  const report = (id: string) => crew.followUp(f.store, f.room, id)!.run(f.controller.signal, () => true)
  return { ...f, crew, delivered, tools, report }
}

test('a paginated private report only resolves files from its own authorized worktree', async t => {
  const f = deliveryFixture(t)
  const root = f.workspace.path
  const logs = join(root, '.git', 'logs', 'refs', 'heads')
  mkdirSync(logs, { recursive: true })
  const checkouts = new Set<string>()
  f.memory.projects.linkedCheckout = (source, path) => source === root && checkouts.has(path)
  f.services.worktrees.create = async (target, { from }) => {
    const branch = 'dsh-' + checkouts.size
    const path = join(root, '.agents', 'worktrees', branch)
    mkdirSync(path, { recursive: true })
    writeFileSync(join(path, '.git'), 'gitdir: ' + join(root, '.git', 'worktrees', branch))
    writeFileSync(join(logs, branch), from)
    checkouts.add(path)
    target.session.header.cwd = path
    return { repositoryRoot: root, path, branch, baseCommit: from }
  }
  await f.delegate('pricing')
  const [task] = f.ledger.activeTasks()
  await ownerTurn(f, 'Print a ticket').run({ action: 'delegate', key: 'ticket', title: 'Ticket',
    brief: 'Print the ticket', workspace: 'demo', worktree: true })
  const [session, other] = f.workspace.sessionIds
  const tree = f.ledger.worktree(session)!
  assert.ok(tree.managed)
  const html = join(tree.path, 'prototype.html')
  const image = join(tree.path, 'preview.png')
  const unrelated = join(f.ledger.worktree(other)!.path, 'preview.png')
  for (const file of [html, image, unrelated]) writeFileSync(file, 'preview')
  const reply = `[Open](<${html}>) ![Preview](<${image}>) ![Other](<${unrelated}>)`
  finish(f, session, 'Pricing ready')
  f.memory.model = async ({ tools }) => ({
    text: (await tools!.cobot_task.run({ action: 'finish', reply }))[chatReply],
  })
  await f.report(task.id)

  Object.assign(f.memory, { pipeline: { jobs: new Jobs(f.state) } })
  const service = cobotCrew(f.memory, f.crew, () => true, async () => {})
  async function files() {
    const page = await service.call({ action: 'chat', room: f.room, limit: 1 }, f.controller.signal)
    const [message] = page.messages as any[]
    assert.equal(page.more, true)
    assert.equal(message.replyTo, f.request.id)
    assert.equal(message.text, reply)
    return message.replyFiles
  }
  const allowed = { paths: [[html, html], [image, image]], unavailable: true }
  const unavailable = { paths: [], unavailable: true }
  assert.deepEqual(await files(), allowed)
  f.store.setWorkspaces(f.bot.id, [], ['demo'])
  assert.deepEqual(await files(), unavailable)
  f.store.setWorkspaces(f.bot.id, ['demo'], ['demo'])
  // After a restart no live session can vouch for the checkout.
  f.agents.delete(session)
  assert.deepEqual(await files(), allowed)
  checkouts.delete(tree.path)
  assert.deepEqual(await files(), unavailable)
  checkouts.add(tree.path)
  assert.deepEqual(await files(), allowed)
  const row = f.ledger.find(session)!
  f.ledger.saveWorktree(row, { ...tree, cleaned: true })
  assert.deepEqual(await files(), unavailable)
  f.ledger.saveWorktree(row, tree)
  assert.deepEqual(await files(), allowed)
  writeFileSync(join(tree.path, '.git.replacement'), 'new checkout')
  renameSync(join(tree.path, '.git.replacement'), join(tree.path, '.git'))
  assert.deepEqual(await files(), unavailable)
})

test('finish commits the private report first and never schedules the checkout for automatic removal', async t => {
  const f = deliveryFixture(t)
  f.config.taskBudget = 1
  await f.delegate('pricing')
  const [task] = f.ledger.activeTasks()
  const [session] = f.workspace.sessionIds
  const tree = f.ledger.worktree(session)
  assert.equal(task.remaining, 0)
  assert.equal(f.crew.canArchiveSessions(f.store, f.room, task.id), false)
  finish(f, session, 'Pricing checks passed')
  assert.equal(f.crew.canArchiveSessions(f.store, f.room, task.id), false)
  assert.equal(f.ledger.retention(task.id)?.due, null)
  let finishResult
  Object.assign(f.memory, { model: async ({ tools }) => {
    finishResult = await tools.cobot_task.run({ action: 'finish', reply: 'Ready for review.' })
    return { text: finishResult[chatReply] }
  } })
  await f.report(task.id)
  assert.equal(finishResult.finished, true)
  assert.deepEqual(f.delivered, [task.id])
  assert.equal(f.crew.canArchiveSessions(f.store, f.room, task.id), true)
  assert.equal(f.crew.canArchiveSessions(f.store, 'another-room', task.id), false)
  const [card] = f.crew.tasks(f.room, [task.id], f.bot)
  assert.equal(card.phase, 'delivered')
  assert.equal(card.canCancel, undefined)
  assert.equal(card.replyId, f.store.messages(f.room, 1)[0].id)
  assert.equal(f.crew.followUp(f.store, f.room, task.id), undefined)
  assert.deepEqual(f.ledger.worktree(session), tree)
  assert.equal(f.ledger.retention(task.id)?.archived, null)
  f.state.db.prepare('UPDATE cobot_retention SET due=0 WHERE taskId=?').run(task.id)
  assert.equal(f.ledger.nextCleanup(), undefined)
  f.access.writable = false
  assert.equal(f.crew.canArchiveSessions(f.store, f.room, task.id), false)
})

for (const cause of ['abort', 'model error', 'continued', 'group']) {
  test('finish does not close an interrupted, superseded or ineligible delivery · ' + cause, async t => {
    const f = deliveryFixture(t, cause === 'group')
    await f.delegate('pricing', { worktree: false })
    const [task] = f.ledger.activeTasks()
    finish(f, f.workspace.sessionIds[0], 'Ready')
    let result
    Object.assign(f.memory, { model: async ({ tools, input }) => {
      if (cause === 'continued')
        await tools.cobot_task.run({ action: 'continue', ref: input.results[0].ref, brief: 'Run one more check' })
      result = await tools.cobot_task.run({ action: 'finish' })
      if (cause === 'abort') f.controller.abort()
      if (cause === 'model error') throw Error('incomplete_response')
      return { text: 'Done' }
    } })
    await f.report(task.id)
    assert.equal(result?.finished, cause === 'continued' || cause === 'group' ? undefined : true)
    assert.deepEqual(f.delivered, [])
    assert.equal(f.ledger.task(task.id).status, 'active')
  })
}

test('a session reference scopes results and continuation to one checkout even outside recent history', async t => {
  const f = deliveryFixture(t)
  await f.delegate('pricing')
  await f.delegate('ticket')
  const [task] = f.ledger.activeTasks()
  const [a, b] = f.workspace.sessionIds
  finish(f, a, 'Pricing done')
  finish(f, b, 'Ticket ready')
  const tree = f.ledger.worktree(b)!
  f.memory.projects.checkoutBase = () => ({ baseBranch: tree.branch, baseCommit: tree.baseCommit })
  f.memory.model = async ({ tools }) => {
    await tools!.cobot_task.run({ action: 'finish' })
    return { text: 'Both ready' }
  }
  await f.report(task.id)
  for (let i = 0; i < 26; i++) f.store.append(f.room, f.bot.id, 'Later conversation')
  assert.equal(f.crew.reference(f.store, f.bot, task.id, 'unrelated'), undefined)
  const choose = (text: string) => {
    const request = f.store.append(f.room, 'user', text, undefined, undefined, undefined, f.request.id, b)
    const c = crewTools(f.memory, f.store, { bot: f.bot, room: f.room, direct: true, projects: f.crew,
      request: { ...request, taskId: task.id }, signal: f.controller.signal, validate() {}, report: async () => {},
      access: { enabled: () => [], origins: () => [] } as any, automations: {} as any })
    const [selected] = c.activeTasks
    assert.equal(selected.selected, true)
    assert.deepEqual(selected.projects.map(p => p.title), ['ticket'])
    assert.ok(selected.continueRef)
    assert.equal(JSON.stringify(selected).includes(b), false)
    return { run: c.tools.cobot_task.run, ref: selected.continueRef }
  }
  const question = choose('What did this one deliver?')
  const { results } = await question.run({ action: 'results' })
  assert.deepEqual(results.map(r => r.answer), ['Ticket ready'])
  assert.deepEqual(f.store.supplements(f.room, f.request.id), [])
  const change = choose('Update this one again')
  const resumed = await change.run({ action: 'continue', ref: change.ref })
  assert.equal(resumed.dispatched, true, JSON.stringify(resumed))
  assert.equal(f.ledger.find(a)?.status, 'complete')
  assert.equal(f.ledger.find(b)?.status, 'queued')
  assert.equal(f.workspace.sessionIds.length, 2)
  assert.deepEqual(f.store.supplements(f.room, f.request.id, new Map([[b, 'p2']])), ['[p2] Update this one again'])
})

test('a history reference resumes the delivered session directly while an independent task keeps running', async t => {
  const f = deliveryFixture(t)
  await f.delegate('pricing', { worktree: false })
  const [task] = f.ledger.activeTasks()
  const [session] = f.workspace.sessionIds
  await ownerTurn(f, 'Print a ticket').run({ action: 'delegate', workspace: 'demo', worktree: true })
  const other = f.workspace.sessionIds[1]
  finish(f, session, 'Pricing ready')
  const log = f.agents.get(session)!.session.snapshotEvents()
  log[0].time = 1000
  log[2].data.step = 8
  log[3].time = 34000
  let receipt
  f.memory.model = async ({ input, tools }) => {
    receipt = input.results[0]
    return { text: (await tools!.cobot_task.run({ action: 'finish', reply: 'Delivered' }))[chatReply] }
  }
  await f.report(task.id)
  assert.deepEqual(receipt.lastTurn, { steps: 8, seconds: 33 })
  const turn = ownerTurn(f, 'Adjust pricing only')
  assert.equal(turn.capabilities.continueRef!(f.ledger.find(other)!.taskId), undefined)
  const ref = turn.capabilities.continueRef!(task.id)
  assert.match(ref, /^p\d+$/)
  const stale = ownerTurn(f, 'Another change')
  const old = stale.capabilities.continueRef!(task.id)
  assert.equal((await turn.run({ action: 'continue', ref })).dispatched, true)
  assert.deepEqual(await stale.run({ action: 'continue', ref: old }), { error: 'task_unavailable' })
  assert.deepEqual(f.workspace.sessionIds, [session, other])
  assert.ok(messageText(f.agents.get(session)!.inbox!.nextTurn[0]).endsWith(turn.request.text))
  assert.equal(f.ledger.find(other)?.status, 'queued')
})

for (const flush of [true, false]) test('the latest delivery stays distinct from a newer active task · flush ' + flush, async t => {
  const f = deliveryFixture(t)
  await f.delegate('pricing')
  const [task] = f.ledger.activeTasks()
  const second = ownerTurn(f, 'Print a ticket')
  await second.run({ action: 'delegate', key: 'ticket', title: 'Ticket', brief: 'Print the ticket',
    workspace: 'demo', worktree: true })
  finish(f, f.workspace.sessionIds[0], 'Pricing ready')
  const tree = f.ledger.worktree(f.workspace.sessionIds[0])!
  f.memory.projects.checkoutBase = () => ({ baseBranch: tree.branch, baseCommit: tree.baseCommit })
  Object.assign(f.memory, { model: async ({ tools }) => {
    await tools.cobot_task.run({ action: 'finish' })
    return { text: 'Pricing report' }
  } })
  await f.report(task.id)
  const turn = ownerTurn(f, 'Check the pricing boundaries too')
  assert.deepEqual(turn.capabilities.activeTasks.map(t => t.goal), [second.request.text])
  const { results } = await turn.run({ action: 'results' }) as any
  assert.equal(results[0].answer, 'Pricing ready')
  assert.equal(results[0].ref, 'p1')
  f.services.sessions.flush = async () => flush
  const response = await turn.run({ action: 'continue', ref: results[0].ref, brief: turn.request.text }) as any
  if (flush) assert.equal(response.dispatched, true, response.error)
  else assert.equal(response.error, 'delivery_uncertain')
  assert.deepEqual(await turn.add(), { error: 'task_unavailable' })
  assert.deepEqual(await turn.run({ action: 'delegate', workspace: 'demo' }), { error: 'direct_request_required' })
  assert.deepEqual(f.store.supplements(f.room, f.request.id), [turn.request.text])
  assert.deepEqual(f.store.supplements(f.room, second.request.id), [])
})

for (const cause of ['owner follow-up', 'human takeover', 'revoked', 'automatic budget exhausted']) {
  test('a fresh direct request can reuse a delivered project only after checking its current scope · ' + cause, async t => {
    const f = deliveryFixture(t)
    if (cause === 'automatic budget exhausted') f.config.taskBudget = 1
    await f.delegate('pricing', { worktree: false })
    const [task] = f.ledger.activeTasks()
    const [session] = f.workspace.sessionIds
    finish(f, session, 'Ready')
    Object.assign(f.memory, { model: async ({ tools }) => {
      await tools.cobot_task.run({ action: 'finish' })
      return { text: 'First report' }
    } })
    await f.report(task.id)
    const text = 'Please check the boundary values too.'
    const { tools } = f.tools(text)
    const run = args => tools.cobot_task.run(args)
    const params = { action: 'continue', brief: 'Test the boundaries', ref: 'p1', reply: 'Testing boundaries' }
    assert.equal((await run(params)).error, 'task_unavailable')
    const { results } = await run({ action: 'results' })
    assert.equal(results[0].ref, params.ref)
    const agent = f.agents.get(session)!
    if (cause === 'human takeover') agent.session.snapshotEvents().push({
      type: 'user/message', seq: 4, data: { source: { kind: 'user' } },
    })
    if (cause === 'revoked') f.access.denied = session
    f.config.taskBudget = 10
    if (cause === 'automatic budget exhausted') f.config.dailyBudget = 0
    const response = await run(params)
    if (cause === 'human takeover' || cause === 'revoked') {
      assert.ok(response.error)
      assert.equal(f.ledger.task(task.id).status, 'ended')
      assert.equal(agent.inbox!.nextTurn.length, 0)
      assert.deepEqual(f.store.supplements(f.room, f.request.id), [])
      return
    }
    assert.equal(response.dispatched, true, response.error)
    assert.equal(response[chatReply], params.reply)
    assert.deepEqual(f.workspace.sessionIds, [session])
    assert.equal(f.ledger.task(task.id).status, 'active')
    assert.equal(f.ledger.task(task.id).remaining, task.remaining)
    assert.equal(f.state.get('cobotDelegations', undefined), undefined)
    assert.equal(f.ledger.find(session)?.status, 'queued')
    assert.deepEqual(f.store.supplements(f.room, f.request.id), [text])
    finish(f, session, 'Boundary checks passed')
    let additions
    Object.assign(f.memory, { model: async ({ input, tools }) => {
      additions = input.supplements
      return { text: (await tools.cobot_task.run({ action: 'finish', reply: 'Second report' }))[chatReply] }
    } })
    await f.report(task.id)
    assert.deepEqual(additions, [text])
    assert.deepEqual(f.delivered, [task.id, task.id])
  })
}

test('a long owner request can delegate a short scoped brief without sending the rest to the project', async t => {
  const f = planner(t, 'private detail ' + '字'.repeat(23985))
  assert.equal(f.request.text.length, 24000)
  const result = await f.delegate('login', { worktree: false })
  assert.equal(result.dispatched, true)
  const [session] = f.workspace.sessionIds
  const prompt = messageText(f.agents.get(session)!.inbox!.nextTurn[0])
  assert.match(prompt, /Implement login/)
  assert.doesNotMatch(prompt, /private detail/)
  assert.equal(f.store.taskRequest(f.room, f.ledger.activeTasks()[0].id)!.text, f.request.text)
})

test('history pages preserve task references across search and keep earlier project receipts addressable', async t => {
  const f = planner(t, 'Validate the sign-in form')
  await f.delegate('Login', { worktree: false })
  const first = f.ledger.activeTasks()[0]
  const [login] = f.workspace.sessionIds
  finish(f, login, 'Login checked')
  f.ledger.closeTask(first.id, 'ended')
  for (let i = 0; i < 11; i++) {
    const turn = ownerTurn(f, 'Verify report ' + i)
    const result = await turn.run({ action: 'delegate', workspace: 'demo', title: 'Report ' + i, key: 'report', brief: 'Check' })
    assert.equal(result.dispatched, true)
    finish(f, f.workspace.sessionIds.at(-1)!, 'Report ready')
    f.ledger.closeTask(f.ledger.activeTasks()[0].id, 'ended')
  }
  const turn = ownerTurn(f, 'Please continue the sign-in check')
  const page = await turn.run({ action: 'list' })
  assert.equal(page.tasks.length, 10)
  const older = await turn.run({ action: 'list', offset: page.nextOffset })
  assert.equal(older.tasks.length, 2)
  assert.equal(older.nextOffset, undefined)
  const matches = await turn.run({ action: 'list', query: 'login' })
  assert.equal(matches.tasks.length, 1)
  const [match] = matches.tasks
  assert.deepEqual(match, older.tasks.at(-1))
  for (const value of [first.id, login, f.workspace.path]) assert.ok(!JSON.stringify(matches).includes(JSON.stringify(value)))
  assert.deepEqual(await turn.run({ action: 'results', ref: first.id }), { error: 'task_unavailable' })
  const chosen = (await turn.run({ action: 'results', ref: match.ref })).results[0]
  const later = (await turn.run({ action: 'results', ref: page.tasks[0].ref })).results[0]
  assert.equal(chosen.answer, 'Login checked')
  assert.equal(chosen.canContinue, true)
  assert.notEqual(chosen.ref, later.ref)
  const receipt = await turn.run({ action: 'read', ref: chosen.ref })
  assert.deepEqual(receipt, { text: 'Login checked' })
  const detail = toolDetail('cobot_task', { ref: chosen.ref }, f.crew.workspaces(f.bot))!
  toolOutput(detail, 'cobot_task', 'read', receipt)
  assert.equal(detail.output, 'Login checked')
  assert.equal(detail.receipt?.version, f.crew.receiptVersion(first.id))
  assert.equal((await turn.run({ action: 'continue', ref: chosen.ref, brief: 'Check a boundary case' })).dispatched, true)
  assert.equal(f.ledger.find(login)?.status, 'queued')
  assert.notEqual(detail.receipt?.version, f.crew.receiptVersion(first.id))
  assert.equal(f.ledger.find(f.workspace.sessionIds.at(-1)!)?.status, 'complete')
  assert.deepEqual(f.store.supplements(f.room, f.request.id), [turn.request.text])
  assert.deepEqual(await turn.run({ action: 'read', ref: chosen.ref }), { error: 'task_unavailable' })
})

test('a private read retrieves only the full reported turn and rechecks grants for every page', async t => {
  const f = planner(t)
  await f.delegate('release', { worktree: false })
  const [session] = f.workspace.sessionIds
  const answer = 'First result. ' + '证'.repeat(2300) + 'Important middle evidence. ' + '据'.repeat(2200) + 'Do not release.'
  finish(f, session, answer)
  const turn = ownerTurn(f, 'Show the evidence')
  const [task] = turn.capabilities.activeTasks
  const [summary] = (await turn.run({ action: 'results', ref: task.ref })).results
  assert.equal(summary.truncated, true)
  assert.match(summary.answer, /First result.*Do not release/s)
  assert.doesNotMatch(summary.answer, /middle evidence/)
  assert.equal(summary.canContinue, false)
  const { ref } = summary
  assert.deepEqual(await turn.run({ action: 'continue', ref, brief: 'Check again' }), { error: 'task_unavailable' })
  assert.deepEqual(await turn.run({ action: 'read', ref: session }), { error: 'task_unavailable' })
  const first = await turn.run({ action: 'read', ref })
  assert.match(first.text, /middle evidence/)
  const next = { action: 'read', ref, offset: first.nextOffset }
  const second = await turn.run(next)
  assert.equal(first.text + second.text, answer)
  assert.equal(second.nextOffset, undefined)
  assert.deepEqual(await turn.run({ ...next, offset: -1 }), { error: 'invalid_input' })
  f.store.setWorkspaces(f.bot.id, [], ['demo'])
  assert.deepEqual(await turn.run(next), { error: 'task_unavailable' })
})

test('a follow-up can page through a truncated result and finish without dispatching again', async t => {
  const f = deliveryFixture(t)
  await f.delegate('release', { worktree: false })
  const [task] = f.ledger.activeTasks()
  const answer = '证'.repeat(2300) + 'Important middle evidence.' + '据'.repeat(2200)
  finish(f, f.workspace.sessionIds[0], answer)
  let excerpt, first, second, paging
  f.memory.model = async ({ input, tools }) => {
    const tool = tools!.cobot_task
    const [result] = input.results
    excerpt = result.answer
    paging = tool.page && tool.properties!.action.enum.includes('read')
    first = await tool.run({ action: 'read', ref: result.ref })
    second = await tool.run({ action: 'read', ref: result.ref, offset: first.nextOffset })
    return { text: (await tool.run({ action: 'finish', reply: 'Evidence verified.' }))[chatReply] }
  }
  await f.report(task.id)
  assert.equal(paging, true)
  assert.doesNotMatch(excerpt, /middle evidence/)
  assert.ok(first.nextOffset)
  assert.equal(second.nextOffset, undefined)
  assert.equal(first.text + second.text, answer)
  assert.deepEqual(f.delivered, [task.id])
  assert.equal(f.workspace.sessionIds.length, 1)
})

test('a task selected by the owner takes precedence and cannot be replaced by an unrelated active task', async t => {
  const f = planner(t, 'Check login')
  await f.delegate('login')
  const [login] = f.ledger.activeTasks()
  const other = ownerTurn(f, 'Check pricing')
  await other.run({ action: 'delegate', workspace: 'demo', key: 'pricing', title: 'Pricing', worktree: true, brief: 'Review' })
  const request = f.store.append(f.room, 'user', 'Check the edge cases too')
  const selected = crewTools(f.memory, f.store, { bot: f.bot, room: f.room, direct: true, projects: f.crew,
    request: { ...request, taskId: login.id }, signal: f.controller.signal, validate() {}, report: async () => {},
    access: { enabled: () => [], origins: () => [] } as any, automations: {} as any })
  assert.equal(selected.activeTasks.length, 1)
  assert.equal(selected.activeTasks[0].selected, true)
  const run = args => selected.tools.cobot_task.run(args)
  assert.equal((await run({ action: 'results' })).results[0].title, 'login')
  assert.deepEqual(await run({ action: 'list', query: 'Pricing' }), { workspaces: [] })
  assert.deepEqual(await run({ action: 'supplement', ref: 't2' }), { error: 'task_unavailable' })
  assert.deepEqual(await run({ action: 'supplement' }), { supplemented: true })
  assert.deepEqual(await run({ action: 'delegate', workspace: 'demo' }), { error: 'direct_request_required' })
  assert.deepEqual(f.store.supplements(f.room, f.request.id), [request.text])
  assert.deepEqual(f.store.supplements(f.room, other.request.id), [])
})

test('an owner can use a reference as context for a separate assignment without changing the original', async t => {
  const f = planner(t, 'Design a price label')
  await f.delegate('pricing')
  const [original] = f.ledger.activeTasks()
  const [session] = f.workspace.sessionIds
  const request = f.store.append(f.room, 'user', 'Use this style for a separate ticket', undefined, undefined,
    undefined, f.request.id, session)
  const selected = crewTools(f.memory, f.store, { bot: f.bot, room: f.room, direct: true, projects: f.crew,
    request: { ...request, taskId: original.id }, signal: f.controller.signal, validate() {}, report: async () => {},
    access: { enabled: () => [], origins: () => [] } as any, automations: {} as any })
  const run = selected.tools.cobot_task.run
  assert.equal((await run({ action: 'delegate', workspace: 'demo', key: 'ticket', title: 'Ticket',
    brief: 'Design a ticket', worktree: true })).dispatched, true)
  const [latest] = f.store.messages(f.room, 1)
  assert.equal(latest.replyTo, f.request.id)
  assert.equal(latest.referenceSessionId, session)
  assert.equal(latest.taskId, f.ledger.find(f.workspace.sessionIds[1])!.taskId)
  assert.notEqual(latest.taskId, original.id)
  assert.deepEqual(await run({ action: 'supplement' }), { error: 'task_unavailable' })
  assert.deepEqual(f.store.supplements(f.room, f.request.id), [])
})

test('a short decision follows the quoted question across two tasks and resumes immediately after the chat turn', async t => {
  const f = planner(t, '调整新建助手的头像')
  await f.delegate('portrait')
  const [portrait] = f.ledger.activeTasks()
  const other = ownerTurn(f, '调整设置页')
  await other.run({ action: 'delegate', workspace: 'demo', key: 'settings', title: 'Settings', worktree: true })
  const settings = f.ledger.activeTasks().find(task => task.id !== portrait.id)!
  for (const [i, task] of [portrait, settings].entries()) {
    finish(f, f.workspace.sessionIds[i], 'Done')
    f.memory.model = async ({ tools }) => ({ text: (await tools!.cobot_task.run({
      action: 'await_user', reply: i ? '需要预览吗？' : '要验证头像吗？',
    }))[chatReply] })
    await f.crew.followUp(f.store, f.room, task.id)!.run(f.controller.signal, () => true)
  }
  const quote = f.store.append(f.room, 'user', '头像的进度呢？', undefined, undefined, undefined, f.request.id)
  f.store.append(f.room, f.room, '已修改。继续验证头像吗？', undefined, undefined, undefined, quote.id)
  Object.assign(f.memory, { active: () => false, pipeline: { jobs: new Jobs(f.state) } })
  const service = cobotCrew(f.memory, f.crew, () => true, async () => {}, undefined, () => true)
  const turns = []
  f.memory.model = async ({ input, tools }) => {
    turns.push(input)
    if (input.results) {
      const answer = await tools!.cobot_task.run({ action: 'finish', reply: '已验证' })
      return { text: answer[chatReply] }
    }
    const ref = input.history.at(-1)[2].split('=')[1]
    const saved = await tools!.cobot_task.run({ action: 'supplement', ref, reply: '继续验证' })
    return { text: saved[chatReply] }
  }
  await service.call({ action: 'send', room: f.room, text: '可以' }, f.controller.signal)
  await new Promise(resolve => setImmediate(resolve))
  const [chat, follow] = turns
  assert.equal(turns.length, 2)
  assert.equal(chat.activeTasks.length, 2)
  const target = chat.activeTasks.find(task => task.goal === f.request.text)
  assert.ok(target.continueRef)
  assert.deepEqual(chat.history.slice(-2).map(row => row[2]), Array(2).fill('taskRef=' + target.ref))
  assert.doesNotMatch(JSON.stringify(chat), new RegExp(portrait.id + '|' + settings.id))
  assert.equal(follow.owner, f.request.text)
  assert.deepEqual(follow.supplements, ['可以'])
  assert.equal(f.ledger.task(portrait.id).status, 'ended')
  assert.deepEqual(f.store.supplements(f.room, other.request.id), [])
  assert.equal(f.crew.roomProgress(f.store).get(f.room)?.attentionCount, 1)
})

test('an owner decision preserves the exact task and session', async t => {
  const f = planner(t, 'Choose A or B, then continue the same checkout.')
  await f.delegate('pricing', { worktree: false })
  const [task] = f.ledger.activeTasks()
  const [id] = f.workspace.sessionIds
  finish(f, id, 'A or B')
  f.memory.model = async ({ tools }) => {
    const question = 'Pick A or B?'
    const answer = (await tools!.cobot_task.run({ action: 'await_user', reply: question }))[chatReply]
    return { text: answer }
  }
  await f.crew.followUp(f.store, f.room, task.id)!.run(f.controller.signal, () => true)
  assert.equal(f.store.messages(f.room, 1)[0].text, 'Pick A or B?')
  const cards = () => f.crew.tasks(f.room, [], f.bot, true)
  assert.equal(cards()[0].phase, 'awaiting_user')
  assert.equal(cards()[0].canReference, true)
  assert.equal(f.crew.roomProgress(f.store).get(f.room)?.taskState, 'waiting')
  assert.equal(f.crew.followUp(f.store, f.room, task.id), undefined)
  assert.throws(() => f.crew.checkRemoval(f.room), /task_in_progress/)
  const turn = ownerTurn(f, 'Choose B and finish the acceptance check')
  assert.equal(turn.capabilities.activeTasks[0].phase, 'awaiting_user')
  assert.equal(turn.capabilities.activeTasks[0].question, 'Pick A or B?')
  const { results } = await turn.run({ action: 'results', ref: 't1' })
  assert.equal(results[0].canContinue, true)
  const issued = await turn.run({ action: 'continue', ref: results[0].ref, brief: turn.request.text })
  assert.equal(issued.dispatched, true, issued.error)
  assert.deepEqual(f.workspace.sessionIds, [id])
  assert.equal(cards()[0].phase, 'dispatching')
  assert.equal(f.crew.roomProgress(f.store).get(f.room)?.taskState, 'resuming')
  finish(f, id, 'B verified')
  f.memory.model = async ({ tools }) => ({ text: (await tools!.cobot_task.run({ action: 'finish', reply: 'B done' }))[chatReply] })
  await f.crew.followUp(f.store, f.room, task.id)!.run(f.controller.signal, () => true)
  assert.equal(f.ledger.task(task.id).status, 'ended')
  assert.equal(f.crew.tasks(f.room, [task.id], f.bot)[0].phase, 'delivered')
  f.crew.checkRemoval(f.room)
})

test('an owner reply can requeue a paused summary without rewriting or duplicating native work', async t => {
  const f = planner(t)
  await f.delegate('pricing', { worktree: false })
  const [task] = f.ledger.activeTasks()
  const [id] = f.workspace.sessionIds
  finish(f, id, 'A or B')
  f.memory.model = async () => ({ text: 'Which?' })
  await f.crew.followUp(f.store, f.room, task.id)!.run(f.controller.signal, () => true)
  assert.deepEqual(await ownerTurn(f, 'B').add(), { supplemented: true })
  assert.equal(f.crew.tasks(f.room, [], f.bot, true)[0].phase, 'summarizing')
  f.memory.model = async ({ input, tools }) => {
    assert.deepEqual(input.supplements, ['B'])
    assert.equal(input.previousReply, 'Which?')
    return { text: (await tools!.cobot_task.run({ action: 'finish', reply: 'B confirmed' }))[chatReply] }
  }
  await f.crew.followUp(f.store, f.room, task.id)!.run(f.controller.signal, () => true)
  assert.equal(f.ledger.task(task.id).status, 'ended')
  assert.equal(f.agents.get(id)!.inbox!.nextTurn.length, 0)
})

test('a transient report failure retries automatically with the same tools and only one wakeup', async t => {
  const f = deliveryFixture(t)
  await f.delegate('pricing', { worktree: false })
  const [task] = f.ledger.activeTasks()
  finish(f, f.workspace.sessionIds[0], 'Pricing ready.')
  const calls = []
  const spend = t.mock.fn(() => true)
  f.memory.model = async ({ tools, input }) => {
    const tool = tools!.cobot_task
    calls.push([input.results[0].answer, ...tool.properties!.action.enum])
    if (calls.length === 1) throw Error('model_timeout')
    return { text: (await tool.run({ action: 'finish', reply: 'Verified.' }))[chatReply] }
  }
  await f.crew.followUp(f.store, f.room, task.id)!.run(f.controller.signal, spend)
  assert.equal(calls.length, 2)
  assert.equal(calls[0][0], 'Pricing ready.')
  assert.ok(calls[1].includes('continue') && calls[1].includes('await_user'))
  assert.deepEqual(calls[0], calls[1])
  assert.equal(spend.mock.callCount(), 1)
  assert.deepEqual(f.delivered, [task.id])
  assert.deepEqual(f.store.messages(f.room, 10).map(m => m.text), [f.request.text, 'Verified.'])
  assert.equal(f.memory.warn.mock.calls[0].arguments[0].code, 'model_timeout')
})

test('retry exhaustion shows only authorized project answers and logs safe error codes', async t => {
  const f = planner(t, '整理合同和定价')
  for (const key of ['pricing', 'contract']) await f.delegate(key, { worktree: false })
  const [task] = f.ledger.activeTasks()
  for (const [i, id] of f.workspace.sessionIds.entries()) {
    finish(f, id, '结果' + i + ' password=secret-value')
    f.agents.get(id)!.session.snapshotEvents().push(
      { type: 'assistant/message', seq: 4, data: { message: { content: [{ type: 'text', text: 'later private turn' }] } } })
  }
  const error = Object.assign(Error('provider-private'), { status: 503 })
  let calls = 0
  f.memory.model = async () => { calls++; throw error }
  await f.crew.followUp(f.store, f.room, task.id)!.run(f.controller.signal, () => true)
  const [card] = f.crew.tasks(f.room)
  assert.equal(calls, 2)
  assert.equal(card.phase, 'report_failed')
  const reply = f.store.messages(f.room, 1)[0]
  assert.equal(card.replyId, reply.id)
  assert.match(reply.text, /汇总失败.*模型服务暂时不可用/)
  for (const expected of ['pricing', 'contract', '结果0', '结果1', '[REDACTED]']) assert.ok(reply.text.includes(expected))
  const warnings = f.memory.warn.mock.calls.map(call => call.arguments)
  assert.deepEqual(warnings.map(([error]) => error.code), ['model_server', 'model_server'])
  assert.doesNotMatch(JSON.stringify({ reply, warnings }), /private|secret-value/)
  assert.equal(f.crew.followUp(f.store, f.room, task.id), undefined)
})

test('a successfully queued continuation is never repeated on a later stream failure', async t => {
  const f = planner(t)
  await f.delegate('pricing', { worktree: false })
  const [task] = f.ledger.activeTasks()
  const [id] = f.workspace.sessionIds
  finish(f, id, 'Partial result')
  let calls = 0
  f.memory.model = async ({ tools }) => {
    calls++
    await tools!.cobot_task.run({ action: 'continue', ref: 'p1', brief: 'Run tests' })
    throw Error('model_network')
  }
  await f.crew.followUp(f.store, f.room, task.id)!.run(f.controller.signal, () => true)
  assert.equal(calls, 1)
  assert.equal(f.agents.get(id)!.inbox!.nextTurn.length, 1)
  assert.equal(f.crew.tasks(f.room)[0].phase, 'dispatching')
  assert.deepEqual(f.store.messages(f.room, 10).map(m => m.text), [f.request.text])
})

for (const reason of ['group', 'revoked', 'queued', 'cancelled']) test('a report failure protects project content on ' + reason, async t => {
  const f = planner(t, 'Check pricing', reason === 'group')
  await f.delegate('pricing', { worktree: false })
  const [task] = f.ledger.activeTasks()
  const [id] = f.workspace.sessionIds
  finish(f, id, 'Personal project details')
  let calls = 0
  f.memory.model = async () => {
    calls++
    if (reason === 'revoked') f.access.denied = id
    if (reason === 'cancelled') f.controller.abort()
    throw Error('model_network')
  }
  await f.crew.followUp(f.store, f.room, task.id, () => reason === 'queued' && calls > 0)!.run(f.controller.signal, () => true)
  assert.equal(calls, reason === 'group' ? 2 : 1)
  assert.doesNotMatch(JSON.stringify(f.store.messages(f.room, 10)), /Personal project details/)
  if (reason === 'queued') assert.ok(f.ledger.find(id)?.pending)
})

for (const reason of ['budget', 'error', 'aborted']) test('a chat request can resume a failed report from existing results after ' + reason, async t => {
  const f = planner(t)
  await f.delegate('pricing', { worktree: false })
  const [task] = f.ledger.activeTasks()
  const [id] = f.workspace.sessionIds
  finish(f, id, 'Receipt')
  f.memory.model = async () => {
    if (reason === 'aborted') f.controller.abort()
    throw Error('private model failure')
  }
  await f.crew.followUp(f.store, f.room, task.id)!.run(f.controller.signal, () => reason !== 'budget')
  const card = f.crew.tasks(f.room, [], f.bot, true)[0]
  assert.equal(card.phase, 'report_failed')
  const code = reason === 'budget' ? 'daily_budget' : reason === 'aborted' ? 'model_cancelled' : 'model_error'
  assert.deepEqual(f.memory.warn.mock.calls[0].arguments, [{ code }, 'crew:' + f.room + ':' + task.id, 'followup'])
  const reply = f.store.messages(f.room, 1)[0]
  if (reason === 'aborted') assert.equal(reply.sender, 'user')
  else {
    assert.match(reply.text, /Receipt/)
    assert.doesNotMatch(reply.text, /private model failure/)
  }
  assert.deepEqual(f.crew.petTasks(f.store).tasks.map(t => t.kind), reason === 'aborted' ? [] : ['failed'])
  assert.equal(f.crew.petTasks(f.store).revision, reason === 'aborted' ? 0 : 1)
  assert.equal(f.crew.followUp(f.store, f.room, task.id), undefined)
  f.controller = new AbortController()
  const again = ownerTurn(f, 'Summarize the existing results again')
  assert.equal(again.capabilities.activeTasks[0].phase, 'report_failed')
  assert.deepEqual(await again.add(), { supplemented: true })
  let evidence
  f.memory.model = async ({ tools, input }) => {
    const tool = tools!.cobot_task
    evidence = [input.results[0].answer, ...input.supplements]
    return { text: (await tool.run({ action: 'finish', reply: 'Reported' }))[chatReply] }
  }
  const retry = f.crew.followUp(f.store, f.room, task.id)!
  await retry.run(f.controller.signal, () => true)
  assert.deepEqual(evidence, ['Receipt', again.request.text])
  assert.equal(f.ledger.task(task.id).status, 'ended')
  assert.equal(f.agents.get(id)!.inbox!.nextTurn.length, 0)
  assert.equal(f.crew.followUp(f.store, f.room, task.id), undefined)
})

test('a change supersedes planned integration before the next native dispatch', async t => {
  const f = planner(t)
  await f.delegate('pricing')
  await f.delegate('ticket')
  const [task] = f.ledger.activeTasks()
  const calls = t.mock.method(f.api, 'integrate', async () => ({}))
  for (const id of f.workspace.sessionIds) finish(f, id, 'Ready')
  const turn = ownerTurn(f, 'Do not integrate. Report individually.')
  assert.deepEqual(await turn.add(), { supplemented: true })
  let supplements
  f.memory.model = async ({ tools, input }) => {
    supplements = input.supplements
    return { text: (await tools!.cobot_task.run({ action: 'finish', reply: 'Results separately.' }))[chatReply] }
  }
  await f.crew.followUp(f.store, f.room, task.id)!.run(f.controller.signal, () => true)
  assert.deepEqual(supplements, ['Do not integrate. Report individually.'])
  assert.equal(calls.mock.callCount(), 0)
  assert.equal(f.ledger.task(task.id).status, 'ended')
})

test('uncertain first flush still binds its sole receipt, confirmed unsent leaves no phantom request', async t => {
  const f = planner(t)
  f.services.sessions.flush = async () => false
  const result = await f.delegate('pricing', { worktree: false })
  assert.equal(result.error, 'delivery_uncertain')
  const [task] = f.ledger.activeTasks()
  assert.equal(f.store.taskRequest(f.room, task.id)?.id, f.request.id)
  assert.throws(() => f.crew.checkRemoval(f.room, task.id), /task_in_progress/)
  finish(f, f.workspace.sessionIds[0], 'Executed')
  assert.ok(f.crew.followUp(f.store, f.room, task.id))
  f.services.sessionController.create = async () => { throw Error('offline') }
  const turn = ownerTurn(f, 'New work')
  assert.equal((await turn.run({ action: 'delegate', key: 'b', brief: 'Another', workspace: 'demo' })).error, 'not_sent')
  assert.equal(f.store.messages(f.room, 1)[0].taskId, undefined)
  assert.equal(f.ledger.activeTasks().length, 1)
})

test('in-flight group requests and their rooms are protected even outside the chat page', async t => {
  const f = planner(t, 'Review in this room', true)
  await f.delegate('pricing')
  const [task] = f.ledger.activeTasks()
  assert.throws(() => f.crew.checkRemoval(f.room), /task_in_progress/)
  assert.throws(() => f.crew.checkRemoval(f.room, task.id), /task_in_progress/)
  f.crew.checkRemoval(f.bot.id)
  await f.api.cancel(task.id, undefined, f.room)
  f.crew.checkRemoval(f.room)
})

test('a large task previews matching parts and resolves only the requested page of receipts', async t => {
  const f = planner(t, 'Compare all modules')
  f.config.taskBudget = 16
  for (let i = 0; i < 13; i++) {
    const title = 'Module ' + String(i).padStart(2, '0')
    assert.equal((await f.delegate(title)).dispatched, true)
    finish(f, f.workspace.sessionIds.at(-1)!, 'Checked ' + title)
  }
  const turn = ownerTurn(f, 'Which modules passed?')
  const [task] = turn.capabilities.activeTasks
  assert.equal(task.projects.length, 4)
  assert.equal(task.moreProjects, 9)
  const missing = f.crew.tasks(f.room, undefined, f.bot)[0].projects.find(p =>
    !task.projects.some(item => item.title === p.title))!
  const [match] = (await turn.run({ action: 'list', query: missing.title })).tasks
  assert.equal(match.ref, task.ref)
  assert.ok(match.projects.some(p => p.title === missing.title))
  const resolve = t.mock.method(f.api, 'resolve')
  const page = await turn.run({ action: 'results', ref: task.ref })
  assert.equal(page.results.length, 12)
  assert.equal(resolve.mock.callCount(), 12)
  const end = await turn.run({ action: 'results', ref: task.ref, offset: page.nextOffset })
  assert.equal(end.nextOffset, undefined)
  assert.equal(end.results.length, 1)
  assert.equal(resolve.mock.callCount(), 13)
  assert.equal(new Set([...page.results, ...end.results].map(p => p.ref)).size, 13)
})

test('a later failed delivery takes precedence over an older success when the user explicitly resumes', async t => {
  const f = planner(t)
  await f.delegate('pricing', { worktree: false })
  const [a] = f.ledger.activeTasks()
  finish(f, f.workspace.sessionIds[0], 'Price verified')
  f.memory.model = async ({ tools }) => ({ text: (await tools!.cobot_task.run({ action: 'finish', reply: 'Done' }))[chatReply] })
  await f.crew.followUp(f.store, f.room, a.id)!.run(f.controller.signal, () => true)
  const second = ownerTurn(f, 'Check taxes')
  await second.run({ action: 'delegate', key: 'tax', title: 'Tax', workspace: 'demo', brief: 'Verify tax' })
  const [b] = f.ledger.activeTasks()
  const id = f.workspace.sessionIds[1]
  failQuota(f, id, 'offline')
  await f.crew.followUp(f.store, f.room, b.id)!.run(f.controller.signal, () => true)
  const retry = ownerTurn(f, 'Quota restored. Resume the last project.')
  const { results } = await retry.run({ action: 'results' })
  assert.equal(results[0].title, 'Tax')
  assert.equal(results[0].canContinue, true)
  const issued = await retry.run({ action: 'continue', ref: results[0].ref, brief: 'Resume' })
  assert.equal(issued.dispatched, true, issued.error)
  assert.equal(f.ledger.task(a.id).status, 'ended')
  assert.equal(f.agents.get(id)!.inbox!.nextTurn.length, 1)
})

test('an owner message arriving during integration preflight pauses it until that turn is resolved', async t => {
  const f = planner(t)
  await f.delegate('pricing')
  await f.delegate('ticket')
  const [task] = f.ledger.activeTasks()
  for (const id of f.workspace.sessionIds) finish(f, id, 'Ready')
  let busy = false
  const step = t.mock.method(f.api, 'integrate', async (_, _args, valid) => {
    assert.equal(valid(), true)
    busy = true
    if (!valid()) throw Error('revoked')
    assert.fail('must not dispatch')
  })
  f.memory.model = async ({ tools }) => {
    await tools!.cobot_task.run({ action: 'integrate', refs: ['p1', 'p2'], brief: 'Run combined test' })
    return { text: 'Obsolete update.' }
  }
  await f.crew.followUp(f.store, f.room, task.id, () => busy)!.run(f.controller.signal, () => true)
  assert.equal(step.mock.callCount(), 1)
  assert.equal(f.store.messages(f.room, 10).length, 1)
  assert.deepEqual(await ownerTurn(f, 'No integration').add(), { supplemented: true })
  busy = false
  assert.ok(f.crew.followUp(f.store, f.room, task.id))
  assert.equal(f.crew.tasks(f.room, [task.id], f.bot)[0].phase, 'summarizing')
})

test('a revoked file reference in a supplement never reaches automatic follow-up or an owner lookup', async t => {
  const f = planner(t)
  await f.delegate('pricing')
  const [task] = f.ledger.activeTasks()
  const turn = ownerTurn(f, 'See referenced file')
  assert.deepEqual(await turn.add(), { supplemented: true })
  f.state.db.prepare('INSERT INTO cobot_crew_sources VALUES (?,?)').run(turn.request.id, '["/revoked"]')
  finish(f, f.workspace.sessionIds[0], 'Ready')
  assert.equal(f.crew.followUp(f.store, f.room, task.id), undefined)
  assert.equal(f.crew.reference(f.store, f.bot, task.id), undefined)
})

test('a stale integration cannot be delivered during a slow final reply', async t => {
  const f = planner(t)
  await f.delegate('pricing')
  const [task] = f.ledger.activeTasks()
  const [id] = f.workspace.sessionIds
  const tree = f.ledger.worktree(id)!
  const head = 'a'.repeat(40)
  f.memory.projects.checkoutBase = () => ({ baseBranch: tree.branch, baseCommit: head })
  let retest = false
  t.mock.method(f.api, 'projectAction', async () => ({ retest }))
  finish(f, id, 'COBOT_TEST passed ' + head + '\nVerified.')
  f.ledger.saveWorktree(f.ledger.find(id)!, { ...tree, integration: { inputs: [], outcome: 'passed', verifiedHead: head } })
  f.memory.model = async ({ tools }) => {
    const r = await tools!.cobot_task.run({ action: 'finish', reply: 'Verified' })
    retest = true
    return { text: r[chatReply] }
  }
  await f.crew.followUp(f.store, f.room, task.id)!.run(f.controller.signal, () => true)
  assert.equal(f.ledger.task(task.id).status, 'active')
  assert.equal(f.crew.tasks(f.room, [], f.bot, true)[0].phase, 'report_failed')
  assert.equal(f.crew.canArchiveSessions(f.store, f.room, task.id), false)
  assert.doesNotMatch(f.store.messages(f.room, 1)[0].text, /Verified/)
})

test('an exhausted private task accepts just one round per new owner message without refilling automatic budgets', async t => {
  const f = deliveryFixture(t)
  f.config.taskBudget = 1
  await f.delegate('pricing', { worktree: false })
  const [task] = f.ledger.activeTasks()
  const [id] = f.workspace.sessionIds
  finish(f, id, 'Choose A or B')
  f.memory.model = async () => ({ text: 'Which option?' })
  await f.report(task.id)
  const automatic = () => f.api.continueProject(f.ledger.projects(task.id)[0], 'Try again', () => true)
  await assert.rejects(automatic(), /task_budget_exhausted/)
  assert.equal(f.state.get('cobotDelegations', undefined), undefined)
  f.config.dailyBudget = 0
  await assert.rejects(automatic(), /daily_delegation_budget/)
  const turn = ownerTurn(f, 'Use option A')
  const { results } = await turn.run({ action: 'results' })
  assert.equal(results[0].canContinue, true)
  const issue = () => turn.run({ action: 'continue', ref: results[0].ref, brief: turn.request.text })
  const attempts = await Promise.all([issue(), issue()])
  assert.equal(attempts.filter(r => r.dispatched).length, 1)
  const inbox = f.agents.get(id)!.inbox!
  assert.equal(inbox.nextTurn.length, 1)
  finish(f, id, 'A ready')
  await f.report(task.id)
  // Try the same owner message on a fresh native receipt, bypassing the
  // in-memory tool guard to exercise the persistent one-use binding.
  const repeat = () => f.crew.continueDelivery(f.store, f.bot, turn.request.id, f.ledger.projects(task.id)[0],
    turn.request.text, () => true)
  await assert.rejects(repeat(), /conflict/)
  assert.equal(inbox.nextTurn.length, 0)
  assert.deepEqual(f.store.supplements(f.room, f.request.id), [turn.request.text])
  assert.equal(f.ledger.task(task.id).remaining, 0)
  assert.equal(f.state.get('cobotDelegations', undefined), undefined)
})

test('automatic extra assignments consume the task and daily budgets exactly once', async t => {
  const f = planner(t)
  f.config.dailyBudget = 1
  await f.delegate('pricing', { worktree: false })
  const [task] = f.ledger.activeTasks()
  finish(f, f.workspace.sessionIds[0], 'Initial result')
  const dispatch = (key: string) => f.api.dispatch(f.owner, task, { workspace: 'demo', brief: key, key, language: 'en' },
    () => true, f.controller.signal, { ...f.bot, room: f.room, automatic: true, worktree: false, part: { key, title: key } })
  const first = await dispatch('review')
  assert.equal((await dispatch('review')).sessionId, first.sessionId)
  finish(f, first.sessionId, 'Reviewed')
  await assert.rejects(dispatch('check'), /daily_delegation_budget/)
  assert.equal(f.ledger.task(task.id).remaining, task.remaining - 1)
  assert.equal(f.state.get('cobotDelegations', { count: 0 }).count, 1)
  assert.equal(f.workspace.sessionIds.length, 2)
})

test('the owner can finish one waiting private task without sending a report or changing its resources', async t => {
  const f = deliveryFixture(t)
  Object.assign(f.memory, { pipeline: { jobs: new Jobs(f.state) } })
  const service = cobotCrew(f.memory, f.crew, () => true, async () => {})
  const { room, ledger } = f
  const run = (taskId: string) => service.call({ action: 'finishTask', room, taskId }, f.controller.signal)
  await f.delegate('pricing')
  const [task] = ledger.activeTasks()
  const [id] = f.workspace.sessionIds
  const card = () => service.taskLinks(room, [task.id])[0]
  assert.equal(card().canFinish, undefined)
  await assert.rejects(run(task.id), /task_unavailable/)
  finish(f, id, 'Pricing ready')
  await assert.rejects(run(task.id), /task_unavailable/)
  f.memory.model = async ({ tools }) => ({
    text: (await tools!.cobot_task.run({ action: 'await_user', reply: 'Apply this change?' }))[chatReply],
  })
  await f.report(task.id)
  assert.equal(card().canFinish, true)
  const { tasks } = await service.call({ action: 'chat', room }, f.controller.signal)
  assert.equal(tasks[0].canFinish, true)
  const other = ownerTurn(f, 'Check the invoice separately')
  await other.run({ action: 'delegate', workspace: 'demo', key: 'invoice', title: 'Invoice', brief: 'Verify' })
  const sibling = ledger.activeTasks().find(entry => entry.id !== task.id)!
  finish(f, f.workspace.sessionIds[1], 'Invoice ready')
  f.memory.model = async () => { throw Error('offline') }
  await f.report(sibling.id)
  const messages = f.store.messages(room, 20)
  const tree = ledger.worktree(id)
  assert.equal(f.crew.roomProgress(f.store).get(room)?.attentionCount, 2)
  assert.deepEqual(await run(task.id), { status: 'ended' })
  assert.equal(card().phase, 'delivered')
  assert.equal(card().canFinish, undefined)
  assert.equal(ledger.task(task.id).status, 'ended')
  assert.equal(ledger.retention(task.id)?.due, null)
  assert.deepEqual(ledger.worktree(id), tree)
  assert.equal(ledger.find(id)?.status, 'complete')
  assert.equal(f.crew.petTasks(f.store).tasks.some(item => item.taskId === task.id), false)
  assert.equal(f.crew.roomProgress(f.store).get(room)?.attentionCount, 1)
  await assert.rejects(run(task.id), /task_unavailable/)
  const [failed] = service.taskLinks(room, [sibling.id])
  assert.equal(failed.phase, 'report_failed')
  assert.equal(failed.canFinish, true)
  await run(sibling.id)
  assert.equal(f.crew.roomProgress(f.store).size, 0)
  assert.deepEqual(f.state.db.prepare('SELECT * FROM cobot_crew_outcomes').all(), [])
  assert.deepEqual(f.store.messages(room, 20), messages)
  assert.deepEqual(f.delivered, [])
})

test('manual finish rechecks ownership, grants, queued input and pending worktree decisions', async t => {
  const f = deliveryFixture(t)
  await f.delegate('pricing')
  const [task] = f.ledger.activeTasks()
  const [id] = f.workspace.sessionIds
  finish(f, id, 'Ready')
  f.memory.model = async () => { throw Error('offline') }
  await f.report(task.id)
  const service = cobotCrew(f.memory, f.crew, () => true, async () => {})
  const run = (room = f.room) => service.call({ action: 'finishTask', room, taskId: task.id }, f.controller.signal)
  const available = () => service.taskLinks(f.room, [task.id])[0]?.canFinish
  assert.equal(available(), true)
  await assert.rejects(run(f.input.bot.id), /task_unavailable/)
  const group = f.store.saveGroup({ name: 'Group', members: [f.room, 'cobot'] })
  await assert.rejects(run(group.id), /task_unavailable/)
  f.access.writable = false
  assert.equal(available(), undefined)
  await assert.rejects(run(), /read_only/)
  f.access.writable = true
  f.access.denied = id
  assert.equal(available(), undefined)
  await assert.rejects(run(), /task_unavailable/)
  f.access.denied = ''
  const agent = f.agents.get(id)!
  agent.status = 'running'
  assert.equal(available(), undefined)
  await assert.rejects(run(), /task_unavailable/)
  agent.status = 'idle'
  f.state.db.prepare("INSERT INTO cobot_crew_outbox(room,text,payload) VALUES(?, 'More work', '{}')").run(f.room)
  assert.equal(available(), undefined)
  await assert.rejects(run(), /conflict/)
  f.state.db.prepare('DELETE FROM cobot_crew_outbox WHERE room=?').run(f.room)
  assert.equal(available(), true)
  f.state.db.prepare('UPDATE cobot_handoffs SET revision=revision+1 WHERE sessionId=?').run(id)
  assert.equal(available(), undefined)
  await assert.rejects(run(), /task_unavailable/)
  const [report] = f.ledger.reports()
  f.ledger.reported(report, report.revision, f.ledger.projects(task.id)[0].resultSeq!)
  assert.equal(available(), true)
  f.ledger.decideWorktree(f.ledger.find(id)!, { ...f.ledger.worktree(id)!, decision: 'merged' })
  assert.equal(available(), undefined)
  await assert.rejects(run(), /task_unavailable/)
  assert.equal(f.ledger.task(task.id).status, 'active')
  assert.equal(f.ledger.find(id)?.pending, 1)
})

for (const phase of ['awaiting_user', 'report_failed']) {
  test('room removal can settle a Bot-revoked ' + phase + ' only after the last receipt is safe', async t => {
    const f = deliveryFixture(t)
    await f.delegate('pricing', { worktree: false })
    const [task] = f.ledger.activeTasks()
    const [id] = f.workspace.sessionIds
    finish(f, id, 'Ready')
    f.memory.model = async ({ tools }) => {
      if (phase === 'report_failed') throw Error('offline')
      return { text: (await tools!.cobot_task.run({ action: 'await_user', reply: 'Which option?' }))[chatReply] }
    }
    await f.report(task.id)
    assert.equal(f.crew.tasks(f.room, [], f.bot, true)[0].phase, phase)
    const check = () => f.crew.checkRemoval(f.room)
    f.access.denied = id
    assert.throws(check, /task_in_progress/)
    f.config.workspaces = []
    assert.throws(check, /task_in_progress/)
    f.store.setWorkspaces(f.bot.id, [], ['demo'])
    check()
    assert.equal(f.ledger.task(task.id).status, 'active')
    assert.throws(() => f.state.write(() => {
      check()
      throw Error('remove failed')
    }), /remove failed/)
    assert.equal(f.ledger.task(task.id).status, 'active')
    f.state.write(() => {
      check()
      f.store.remove(f.room)
    })
    assert.equal(f.ledger.task(task.id).status, 'cancelled')
    assert.equal(f.state.db.prepare('SELECT 1 FROM cobot_crew_outcomes WHERE taskId=?').get(task.id), undefined)
    assert.equal(f.ledger.find(id)?.status, 'complete')
    assert.equal(f.agents.get(id)!.inbox!.nextTurn.length, 0)
  })
}

test('Bot revocation never abandons a live assignment, unreported receipt or retained checkout', async t => {
  const f = deliveryFixture(t)
  await f.delegate('pricing')
  const [task] = f.ledger.activeTasks()
  const [id] = f.workspace.sessionIds
  const remove = () => f.state.write(() => f.crew.checkRemoval(f.room, task.id))
  f.store.setWorkspaces(f.bot.id, [], ['demo'])
  assert.throws(remove, /task_in_progress/)
  f.store.setWorkspaces(f.bot.id, ['demo'], ['demo'])
  finish(f, id, 'Ready')
  f.store.setWorkspaces(f.bot.id, [], ['demo'])
  assert.throws(remove, /task_in_progress/)
  f.store.setWorkspaces(f.bot.id, ['demo'], ['demo'])
  f.memory.model = async () => ({ text: 'Which option?' })
  await f.report(task.id)
  f.store.setWorkspaces(f.bot.id, [], ['demo'])
  const tree = f.ledger.worktree(id)!
  assert.throws(remove, /task_in_progress/)
  f.ledger.saveWorktree(f.ledger.find(id)!, { ...tree, cleaned: true, branchRemoved: false })
  assert.throws(remove, /task_in_progress/)
  assert.equal(f.ledger.task(task.id).status, 'active')
})

function conditionalTask(t: TestContext) {
  const f = planner(t, 'Check ownership. If it belongs to Billing, verify the refund terms there.')
  const { services, workspace, config, agents } = f
  const billing = { ...workspace, id: 'billing', title: 'Billing', path: tempDirectory('billing-'), sessionIds: [] as string[] }
  config.workspaces.push(billing.id)
  services.workspaceRegistry.list = () => [workspace, billing]
  services.workspaceRegistry.get = id => [workspace, billing].find(w => w.id === id)
  const { create } = services.sessionController
  services.sessionController.create = async input => {
    if (input.workspaceId === workspace.id) return create(input)
    assert.equal(input.workspaceId, billing.id)
    const created = await create({ ...input, workspaceId: workspace.id })
    billing.sessionIds.push(workspace.sessionIds.pop()!)
    agents.get(created.sessionId)!.session.header.cwd = billing.path
    return created
  }
  f.store.setWorkspaces(f.bot.id, config.workspaces, config.workspaces)
  f.bot.workspaceIds = config.workspaces.slice()
  const action = { action: 'delegate', workspace: billing.id, key: 'terms', title: 'Refund terms', brief: 'Check rules.txt' }
  const start = async (relatedWorkspaces?: string[]) => {
    const step = await f.delegate('owner', { worktree: false, relatedWorkspaces })
    assert.equal(step.dispatched, true, JSON.stringify(step))
    const [task] = f.ledger.activeTasks()
    const report = () => f.crew.followUp(f.store, f.room, task.id)
    assert.equal(report(), undefined)
    assert.equal(billing.sessionIds.length, 0)
    finish(f, workspace.sessionIds[0], 'Billing owns this.')
    return { task, report }
  }
  return { ...f, billing, start, action }
}

test('a named second workspace survives the first receipt without a second owner message', async t => {
  const f = conditionalTask(t)
  const turn = ownerTurn(f, 'Align Demo and Billing. Fix both and check the result.')
  await turn.run({ action: 'list', scope: 'workspaces' })
  const initial = await turn.run({ action: 'delegate', workspace: 'demo', brief: 'Check the Demo contract' })
  assert.equal(initial.dispatched, true)
  const [task] = f.ledger.activeTasks()
  finish(f, f.workspace.sessionIds[0], 'Demo verified. Billing must also use cents.')
  let related, queued, actions
  f.memory.model = async ({ tools, input, update }) => {
    related = input.relatedWorkspaces
    const tool = tools!.cobot_task
    actions = tool.properties!.action.enum
    update?.('About to start Billing.')
    queued = await tool.run({ action: 'delegate', workspace: 'billing', brief: 'Use cents and verify' })
    return { text: queued[chatReply] }
  }
  await f.crew.followUp(f.store, f.room, task.id)!.run(f.controller.signal, () => true)
  assert.deepEqual(related, [{ id: 'billing', title: 'Billing' }])
  assert.ok(!actions.includes('read'), 'the complete report is already in context')
  assert.equal(queued[chatReply], '')
  assert.equal(f.store.messages(f.room, 1)[0].text, turn.request.text)
  assert.equal(f.billing.sessionIds.length, 1)
  finish(f, f.billing.sessionIds[0], 'Both checked, tests passed.')
  f.memory.model = async ({ tools }) => ({
    text: (await tools!.cobot_task.run({ action: 'finish', reply: 'Both verified.' }))[chatReply],
  })
  await f.crew.followUp(f.store, f.room, task.id)!.run(f.controller.signal, () => true)
  assert.equal(f.ledger.task(task.id).status, 'ended')
  assert.equal(f.store.messages(f.room, 1)[0].text, 'Both verified.')
})

test('a failed approach and a plain reply reminder still allow a different authorized approach', async t => {
  const f = conditionalTask(t)
  const { task, report } = await f.start()
  let repeated, reminder, continued
  f.memory.model = async ({ tools, onPlainReply }) => {
    const tool = tools!.cobot_task
    await tool.run(f.action)
    repeated = await tool.run(f.action)
    reminder = onPlainReply?.()
    continued = await tool.run({ action: 'continue', ref: 'p1', brief: 'Check the local contract instead' })
    return { text: '' }
  }
  await report()!.run(f.controller.signal, () => true)
  assert.equal(repeated.error, 'workspace_unavailable')
  assert.match(reminder, /finish/)
  assert.equal(continued.dispatched, true)
  assert.equal(f.ledger.task(task.id).remaining, task.remaining - 1)
  assert.equal(f.crew.tasks(f.room)[0].phase, 'dispatching')
})

test('starting a related assignment silently preserves a simultaneous input request without guessing its kind', async t => {
  const f = conditionalTask(t)
  f.config.taskBudget = 5
  await f.delegate('lookup', { relatedWorkspaces: ['billing'], worktree: false })
  await f.delegate('independent')
  const [task] = f.ledger.activeTasks()
  const [first, second] = f.workspace.sessionIds
  finish(f, first, 'Billing owns this.')
  f.ledger.update(f.ledger.find(second)!, 'waiting', true)
  let stop
  f.memory.model = async ({ tools, stopAfterTools }) => {
    const queued = await tools!.cobot_task.run(f.action)
    stop = stopAfterTools?.()
    return { text: queued[chatReply] }
  }
  await f.crew.followUp(f.store, f.room, task.id)!.run(f.controller.signal, () => true)
  assert.equal(f.billing.sessionIds.length, 1)
  assert.equal(stop, true)
  assert.match(f.store.messages(f.room, 1)[0].text, /independent.*needs your input/)
  assert.doesNotMatch(f.store.messages(f.room, 1)[0].text, /approval|\bp2\b/)
  assert.equal(f.ledger.find(second)?.pending, 0)
})

test('a ready result unlocks new work without waiting for unrelated projects or claiming their receipts', async t => {
  const f = conditionalTask(t)
  f.config.taskBudget = 5
  await f.delegate('lookup', { relatedWorkspaces: ['billing'], worktree: false })
  await f.delegate('independent')
  const [task] = f.ledger.activeTasks()
  const [first, second] = f.workspace.sessionIds
  finish(f, first, 'Billing owns this.')
  const next = () => f.crew.followUp(f.store, f.room, task.id)
  const calls = []
  f.memory.model = async ({ tools, input }) => {
    const run = tools!.cobot_task.run
    calls.push(await run({ action: 'finish', reply: 'Premature' }))
    calls.push(await run({ action: 'continue', ref: input.results.find(r => !r.updated).ref, brief: 'Duplicate' }))
    calls.push(await run(f.action))
    // A second completion races the first follow-up, before acknowledgement.
    finish(f, second, 'Independent result')
    return { text: '' }
  }
  await next()!.run(f.controller.signal, () => true)
  assert.deepEqual(calls, [{ error: 'task_unavailable' }, { error: 'task_unavailable' },
    { dispatched: true, remaining: 2, [chatReply]: '' }])
  assert.equal(f.ledger.find(first)?.pending, 0)
  assert.ok(f.ledger.find(second)?.pending)
  assert.equal(f.billing.sessionIds.length, 1)
  await waitForMore(f, task.id)
  finish(f, f.billing.sessionIds[0], 'Terms checked')
  let last
  f.memory.model = async ({ input, tools }) => {
    last = input.results
    return { text: (await tools!.cobot_task.run({ action: 'finish', reply: 'Summary' }))[chatReply] }
  }
  await next()!.run(f.controller.signal, () => true)
  const lookup = last.find(r => r.title === 'lookup')
  assert.deepEqual(last.find(r => r.updated).dispatchedAfterReceipts, [lookup.ref])
  assert.deepEqual(f.store.messages(f.room, 10).map(m => m.text), [f.request.text, 'Summary'])
  assert.equal(f.ledger.task(task.id).status, 'ended')
})

test('a private chat can reopen a delivered task without redirecting the adjustment to a newer active task', async t => {
  const f = planner(t, 'Check the sign-in form')
  await f.delegate('Login', { worktree: false })
  const [first] = f.ledger.activeTasks()
  const next = ownerTurn(f, 'Review billing')
  assert.ok((await next.run({ action: 'delegate', workspace: 'demo', key: 'billing', title: 'Billing', worktree: true })).dispatched)
  const [login, billing] = f.workspace.sessionIds
  const original = f.ledger.find(billing)
  finish(f, login, 'Sign-in checked')
  f.memory.model = async ({ tools }) => ({
    text: (await tools!.cobot_task.run({ action: 'finish', reply: 'Login is ready' }))[chatReply],
  })
  await f.crew.followUp(f.store, f.room, first.id)!.run(f.controller.signal, () => true)
  assert.equal(f.ledger.task(first.id).status, 'ended')
  const turn = ownerTurn(f, 'Add a keyboard check for sign-in')
  assert.deepEqual(turn.capabilities.activeTasks.map(t => t.goal), [next.request.text])
  const { tasks } = await turn.run({ action: 'list', scope: 'tasks' })
  const { results } = await turn.run({ action: 'results', ref: tasks.find(t => t.goal === f.request.text).ref })
  assert.equal(results[0].branch, 'main')
  assert.ok((await turn.run({ action: 'continue', ref: results[0].ref })).dispatched)
  assert.equal(f.ledger.task(first.id).status, 'active')
  assert.match(messageText(f.agents.get(login)!.inbox!.nextTurn[0]), /keyboard check/)
  assert.deepEqual(f.ledger.find(billing), original)
  assert.deepEqual(f.workspace.sessionIds, [login, billing])
})

test('an idle project can resume while a sibling still runs in the original directory', async t => {
  const f = planner(t)
  await f.delegate('one', { worktree: false })
  await f.delegate('two', { worktree: false })
  const [first, second] = f.workspace.sessionIds
  const [task] = f.ledger.activeTasks()
  finish(f, first, 'Initial result')
  await waitForMore(f, task.id)
  const turn = ownerTurn(f, 'Adjust the earlier result.')
  const { results } = await turn.run({ action: 'results', ref: turn.capabilities.activeTasks[0].ref })
  const target = results.find(p => p.title === 'one')
  assert.equal(target.sourceBusy, true)
  assert.equal(target.canContinue, true)
  assert.equal(results.find(p => p.title === 'two').canContinue, false)
  const original = f.ledger.find(second)
  assert.equal((await turn.run({ action: 'continue', ref: target.ref, brief: 'Adjust it' })).dispatched, true)
  assert.deepEqual(f.ledger.find(second), original)
  assert.equal(f.workspace.sessionIds.length, 2)
  assert.match(messageText(f.agents.get(first)!.inbox!.nextTurn[0]), /Adjust it/)
})

test('a new requirement wakes an idle coordinator and can use a committed result while a sibling runs', async t => {
  const f = planner(t)
  await f.delegate('base')
  await f.delegate('other')
  const [task] = f.ledger.activeTasks()
  const [base, other] = f.workspace.sessionIds
  finish(f, base, 'Implementation committed')
  await waitForMore(f, task.id)
  const turn = ownerTurn(f, 'Also verify the implementation separately.')
  assert.deepEqual(await turn.add(), { supplemented: true })
  const dispatch = t.mock.method(f.api, 'dispatch', async () => ({ mode: 'message', status: 'queued', sessionId: 'child' }))
  let reply
  f.memory.model = async ({ tools, input }) => {
    assert.deepEqual(input.supplements, [turn.request.text])
    const result = input.results.find(r => r.updated)
    assert.equal(result.title, 'base')
    assert.doesNotMatch(JSON.stringify(input), new RegExp(base + '|' + other))
    reply = await tools!.cobot_task.run({ action: 'delegate', key: 'verify', title: 'Check', brief: 'Verify',
      workspace: result.workspaceId, worktree: true, dependsOn: result.ref, reply: '' })
    return { text: reply[chatReply] }
  }
  const next = () => f.crew.followUp(f.store, f.room, task.id)
  await next()!.run(f.controller.signal, () => true)
  assert.equal(reply.dispatched, true)
  assert.equal(dispatch.mock.calls[0].arguments[5].dependsOn, base)
  assert.equal(f.ledger.find(other)?.status, 'queued')
  assert.equal(next(), undefined)
})

test('follow-up can delegate again in a previously used workspace without granting another workspace', async t => {
  const f = conditionalTask(t)
  const { report, task } = await f.start()
  const calls = []
  f.memory.model = async ({ tools, input }) => {
    const run = tools!.cobot_task.run
    const grant = { ...f.action, workspace: input.results[0].workspaceId, key: 'another' }
    calls.push(await run(f.action), await run({ ...grant, dependsOn: 'missing', worktree: true }),
      await run(grant), await run(grant))
    return { text: '' }
  }
  await report()!.run(f.controller.signal, () => true)
  assert.deepEqual(calls, [{ error: 'workspace_unavailable' }, { error: 'dependency_not_ready' },
    { dispatched: true, remaining: 1, [chatReply]: '' }, { dispatched: false, existing: true, status: 'queued' }])
  assert.equal(f.ledger.projects(task.id).length, 2)
  assert.equal(f.billing.sessionIds.length, 0)
})

test('a failed attempt can be replaced and the coordinator can deliver from the new evidence', async t => {
  const f = planner(t, 'Verify compatibility')
  await f.delegate('first', { worktree: false })
  const [task] = f.ledger.activeTasks()
  const [row] = f.ledger.projects(task.id)
  f.ledger.update(row, 'failed', true)
  const run = () => f.crew.followUp(f.store, f.room, task.id)!.run(f.controller.signal, () => true)
  f.memory.model = async ({ tools, input }) => {
    const tool = tools!.cobot_task
    assert.ok(!tool.properties.action.enum.includes('finish'))
    await tool.run({ action: 'delegate', key: 'replacement', workspace: input.results[0].workspaceId,
      title: 'Replacement check', brief: 'Verify with the alternative test runner', reply: '' })
    return { text: '' }
  }
  await run()
  assert.equal(f.workspace.sessionIds.length, 2)
  finish(f, f.workspace.sessionIds[1], 'Compatibility verified')
  f.memory.model = async ({ tools, input }) => {
    assert.equal(input.results.find(r => r.updated).answer, 'Compatibility verified')
    return { text: (await tools!.cobot_task.run({ action: 'finish', reply: 'Verified with the alternative runner.' }))[chatReply] }
  }
  await run()
  assert.equal(f.ledger.task(task.id).status, 'ended')
  assert.equal(f.ledger.find(row.sessionId)?.status, 'failed')
})

test('a clean but divergent branch exposes the conflict to the model, sidebar and pet without merging', async t => {
  const f = deliveryFixture(t)
  await f.delegate('change')
  const [task] = f.ledger.activeTasks()
  const [id] = f.workspace.sessionIds
  finish(f, id, 'Committed in the worktree')
  f.memory.projects.checkoutBase = () => ({ baseBranch: f.ledger.worktree(id)!.branch, baseCommit: 'b'.repeat(40) })
  const actions = t.mock.method(f.api, 'projectAction', async ({ op }) => op === 'treeStatus'
    ? { state: 'changes', sourceDirty: false }
    : { canMerge: false, reason: 'conflict', diff: 'private patch', revision: 'owner-only' })
  let preview
  f.memory.model = async ({ input, tools }) => {
    preview = input.results[0].review
    return { text: (await tools!.cobot_task.run({ action: 'await_user', reply: 'Which behaviour should win?' }))[chatReply] }
  }
  await f.report(task.id)
  assert.equal(preview.reason, 'conflict')
  const progress = () => f.crew.roomProgress(f.store).get(f.room)
  assert.deepEqual(progress(), { taskState: 'blocked', attentionCount: 1, reviewReason: 'conflict' })
  const pet = f.crew.petTasks(f.store).tasks[0]
  assert.equal(pet.kind, 'attention')
  assert.equal(pet.reviewReason, 'conflict')
  assert.doesNotMatch(JSON.stringify([pet, preview]), /Which behaviour|private patch|owner-only/)
  const answer = ownerTurn(f, 'Keep both options and test them')
  const active = answer.capabilities.activeTasks[0]
  assert.equal(active.reviewReason, 'conflict')
  const resumed = await answer.run({ action: 'continue', ref: active.continueRef, brief: answer.request.text })
  assert.equal(resumed.dispatched, true, resumed.error)
  assert.deepEqual(progress(), { taskState: 'resuming' })
  assert.equal(f.crew.petTasks(f.store).tasks[0].kind, 'working')
  assert.deepEqual(f.workspace.sessionIds, [id])
  assert.ok(actions.mock.calls.every(call => ['treeStatus', 'review'].includes(call.arguments[0].op)))
})

test('an owner review only exposes readiness, and a confirmed decision wakes the same task for verification', async t => {
  const f = planner(t, 'Apply the changes and verify in the original checkout')
  await f.delegate('change')
  const [task] = f.ledger.activeTasks()
  const [id] = f.workspace.sessionIds
  const tree = f.ledger.worktree(id)!
  finish(f, id, 'Committed in isolation')
  const review = t.mock.method(f.api, 'projectAction', async ({ op }) => op === 'treeStatus'
    ? { state: 'changes', sourceDirty: true, retest: false }
    : { canMerge: true, diff: 'private-diff', sourceDiff: 'private-local', revision: 'owner-only',
      sourceChangeCount: 16, changeCount: 4, overlapCount: 0 })
  const next = () => f.crew.followUp(f.store, f.room, task.id)
  const inputs = []
  f.memory.model = async ({ input, tools }) => {
    inputs.push(input)
    const run = tools!.cobot_task.run
    const result = input.results.find(r => r.updated)
    const output = !result.decision && result.checkout === 'worktree'
      ? await run({ action: 'await_user', reply: 'Apply the change?' })
      : result.decision === 'merged' ? await run({ action: 'delegate', workspace: result.workspaceId,
        key: 'checks', title: 'Verify', brief: 'Verify the combined result', reply: '' })
        : await run({ action: 'finish', reply: 'Applied and verified.' })
    return { text: output[chatReply] }
  }
  await next()!.run(f.controller.signal, () => true)
  assert.equal(inputs[0].results[0].baseBranch, 'main')
  assert.equal(inputs[0].results[0].treeState, 'changes')
  assert.equal(inputs[0].results[0].sourceDirty, true)
  assert.deepEqual(inputs[0].results[0].review, { confirmation: 'pending', canMerge: true, reason: undefined,
    sourceChangeCount: 16, changeCount: 4, overlapCount: 0 })
  assert.doesNotMatch(JSON.stringify(inputs[0]), /owner-only|private-diff|private-local/)
  assert.equal(f.crew.tasks(f.room)[0].phase, 'awaiting_user')
  const turn = ownerTurn(f, 'Please merge.')
  const { results } = await turn.run({ action: 'results' })
  assert.deepEqual(await turn.run({ action: 'review', ref: id }), { error: 'task_unavailable' })
  const request = await turn.run({ action: 'review', ref: results[0].ref })
  assert.deepEqual(request, { confirmation: 'pending', canMerge: true, reason: undefined, sourceChangeCount: 16,
    changeCount: 4, overlapCount: 0 })
  const text = 'Review the change and confirm the merge there. Your local edits are separate.'
  const reply = f.store.append(f.room, f.bot.id, text, undefined, [f.workspace.path], undefined, turn.request.id)
  turn.capabilities.linkReply(reply.id)
  const [card] = f.crew.tasks(f.room, [task.id], f.bot)
  assert.equal(card.phase, 'awaiting_user')
  assert.equal(card.requestId, f.request.id)
  assert.equal(card.replyId, reply.id)
  assert.equal(card.question, text)
  assert.deepEqual(f.store.supplements(f.room, f.request.id), [])
  assert.equal(review.mock.calls.some(c => c.arguments[0].op === 'merge'), false)
  assert.equal(next(), undefined)
  const row = f.ledger.find(id)!
  f.ledger.decideWorktree(row, { ...tree, decision: 'merged', mergedHead: 'b'.repeat(40) })
  assert.equal(f.crew.tasks(f.room, [task.id], f.bot)[0].projects[0].worktree?.decision, 'merged')
  await next()!.run(f.controller.signal, () => true)
  assert.equal(inputs[1].results[0].decision, 'merged')
  assert.equal(f.workspace.sessionIds.length, 2)
  assert.equal(f.ledger.worktree(f.workspace.sessionIds[1]), undefined)
  assert.equal(f.ledger.task(task.id).status, 'active')
  finish(f, f.workspace.sessionIds[1], 'Verified')
  await next()!.run(f.controller.signal, () => true)
  assert.equal(f.ledger.task(task.id).status, 'ended')
  assert.equal(next(), undefined)
})

test('a blocked review stays linked across private chat pages and a restart but honors live grants', async t => {
  const f = planner(t)
  await f.delegate('first')
  const [id] = f.workspace.sessionIds
  const [task] = f.ledger.activeTasks()
  finish(f, id, 'Ready')
  t.mock.method(f.api, 'projectAction', async () => ({ canMerge: false, reason: 'dirtySource',
    changeCount: 4, sourceChangeCount: 3, overlapCount: 1, revision: 'owner-only', sourceDiff: 'private' }))
  f.memory.model = async ({ tools }) => ({
    text: (await tools!.cobot_task.run({ action: 'await_user', reply: 'Apply it?' }))[chatReply],
  })
  await f.crew.followUp(f.store, f.room, task.id)!.run(f.controller.signal, () => true)
  const request = f.store.append(f.room, 'user', 'Apply to the original branch', undefined, undefined, undefined, f.request.id)
  const question = 'One path overlaps. How should we preserve your edit?'
  const bot = { ...f.bot, model: { provider: 'offline', model: 'test' } }
  const turn = crewTools(f.memory, f.store, { bot, room: f.room, direct: true, projects: f.crew,
    request: { ...request, taskId: task.id }, signal: f.controller.signal, validate() {}, report: async () => {},
    access: { enabled: () => [], origins: () => [] } as any, automations: {} as any })
  assert.equal(turn.activeTasks[0].question, 'Apply it?')
  const run = turn.tools.cobot_task.run
  const { results } = await run({ action: 'results' })
  const review = () => run({ action: 'review', ref: results[0].ref })
  await crewReply(f.store, {
    room: f.room, members: [bot], targets: [bot.id], signal: f.controller.signal, check() {}, draft() {},
    taskStatus: () => 'complete', capabilities: () => turn, model: async () => {
      assert.deepEqual(await review(), { canMerge: false, confirmation: 'blocked', reason: 'dirtySource',
        changeCount: 4, sourceChangeCount: 3, overlapCount: 1 })
      return { text: question }
    },
  }, request)
  const later = f.store.append(f.room, 'user', 'Unrelated question')
  Object.assign(f.memory, { pipeline: { jobs: new Jobs(f.state) } })
  const projectsAfterRestart = crewProjects(f.memory, f.ledger, f.api, async () => f.owner, () => true, assert.fail)
  const service = cobotCrew(f.memory, projectsAfterRestart, () => true, async () => {})
  service.sidebar()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(service.sidebar().recent[0].taskState, 'blocked')
  const page = async () => service.call({ action: 'chat', room: f.room, limit: 1, before: later.id }, f.controller.signal)
  const { tasks: [card], messages: [reply] } = await page()
  assert.equal(card.reviewReason, 'dirtySource')
  assert.equal(card.question, question)
  assert.equal(card.replyId, reply.id)
  assert.equal(card.requestId, f.request.id)
  assert.equal(reply.referenceTaskId, task.id)
  assert.equal(reply.referenceSessionId, id)
  assert.equal(reply.replyTo, request.id)
  assert.deepEqual(f.store.supplements(f.room, f.request.id), [])
  assert.equal(ownerTurn(f, 'Yes').capabilities.activeTasks[0].question, question)
  f.store.setWorkspaces(f.room, [], ['demo'])
  const hidden = await page()
  assert.deepEqual(hidden.tasks, [])
  assert.equal(service.sidebar().recent[0].reviewReason, undefined)
  assert.equal(hidden.messages[0].referenceTaskId, undefined)
  assert.equal(hidden.messages[0].referenceSessionId, undefined)
  assert.deepEqual(await review(), { error: 'task_unavailable' })
  assert.deepEqual(ownerTurn(f, 'Yes').capabilities.activeTasks, [])
})

test('an older quoted review supersedes the first question without adopting later status replies', async t => {
  const f = planner(t)
  await f.delegate('first')
  const [task] = f.ledger.activeTasks()
  finish(f, f.workspace.sessionIds[0], 'Ready')
  f.memory.model = async ({ tools }) => ({
    text: (await tools!.cobot_task.run({ action: 'await_user', reply: 'Apply it?' }))[chatReply],
  })
  await f.crew.followUp(f.store, f.room, task.id)!.run(f.controller.signal, () => true)
  const original = f.store.messages(f.room, 1)[0]
  Object.assign(f.memory, { pipeline: { jobs: new Jobs(f.state) } })
  const service = cobotCrew(f.memory, f.crew, () => true, async () => {})
  const quoted = (action: string, state: string, text: string) => {
    const user = f.store.append(f.room, 'user', action, undefined, undefined, undefined, f.request.id)
    f.state.db.prepare('INSERT INTO cobot_crew_steps VALUES (?,?)')
      .run(user.id, JSON.stringify([{ name: 'cobot_task', action, state }]))
    return f.store.append(f.room, f.bot.id, text, undefined, [f.workspace.path], undefined, user.id)
  }
  const review = quoted('review', 'done', 'Evidence. '.repeat(150) + 'password=private-value\nInspect the overlap?')
  quoted('results', 'done', 'Still open.')
  quoted('review', 'failed', 'Review unavailable.')
  const page = await service.call({ action: 'chat', room: f.room }, f.controller.signal)
  assert.equal(page.tasks[0].replyId, review.id)
  const { question } = page.tasks[0]
  assert.ok(question.length <= 960)
  assert.match(question, /password=\[REDACTED\]\nInspect the overlap\?$/)
  const answer = ownerTurn(f, '可以')
  assert.equal(answer.capabilities.activeTasks[0].question, question)
  assert.equal(page.messages.find(m => m.id === review.id).referenceTaskId, task.id)
  assert.equal(page.messages.at(-1).referenceTaskId, undefined)
  assert.equal(f.state.get('cobotCrewReply:' + task.id, 0), original.id)
  assert.deepEqual(await answer.add(), { supplemented: true })
  assert.equal(f.crew.tasks(f.room, [task.id], f.bot)[0].replyId, review.id)
})

test('a direct assignment can expand to a conditional workspace only after the first receipt, on the same task', async t => {
  const f = conditionalTask(t)
  const { task, report } = await f.start(['billing'])
  let added, repeated, input
  f.memory.model = async ({ tools, input: data }) => {
    input = data
    added = await tools!.cobot_task.run(f.action)
    repeated = await tools!.cobot_task.run(f.action)
    return { text: 'Checking the terms.' }
  }
  await report()!.run(f.controller.signal, () => true)
  assert.equal(input.results[0].answer, 'Billing owns this.')
  assert.deepEqual(input.relatedWorkspaces, [{ id: 'billing', title: 'Billing' }])
  assert.deepEqual(added, { dispatched: true, remaining: 1, [chatReply]: '' })
  assert.deepEqual(repeated, { dispatched: false, existing: true, status: 'queued' })
  assert.equal(f.ledger.activeTasks().length, 1)
  assert.equal(f.ledger.projects(task.id).length, 2)
  assert.equal(f.billing.sessionIds.length, 1)
  const [id] = f.billing.sessionIds
  const text = messageText(f.agents.get(id)!.inbox!.nextTurn[0])
  assert.match(text, /Check rules.txt/)
  assert.doesNotMatch(text, /Check ownership|Billing owns this/)
  assert.equal(report(), undefined)
  finish(f, id, '14 days.')
  let answers, order
  f.memory.model = async ({ tools, input }) => {
    answers = input.results.map(r => r.answer)
    order = input.results.find(r => r.answer === '14 days.').dispatchedAfterReceipts
    return { text: (await tools!.cobot_task.run({ action: 'finish', reply: 'Billing, 14 days.' }))[chatReply] }
  }
  await report()!.run(f.controller.signal, () => true)
  assert.deepEqual(answers.sort(), ['14 days.', 'Billing owns this.'])
  assert.deepEqual(order, ['p1'])
  assert.equal(f.ledger.task(task.id).status, 'ended')
  assert.equal(f.store.taskRequest(f.room, task.id)!.id, f.request.id)
})

for (const reason of ['not named', 'scope changed', 'bot revoked', 'budget']) {
  test('conditional work is blocked on ' + reason, async t => {
    const f = conditionalTask(t)
    const { task, report } = await f.start(reason === 'not named' ? undefined : ['billing'])
    if (reason === 'scope changed') f.billing.path = tempDirectory('remapped-')
    if (reason === 'budget') f.config.dailyBudget = 0
    let attempt
    f.memory.model = async ({ tools }) => {
      if (reason === 'bot revoked') f.store.setWorkspaces(f.room, ['demo'], f.config.workspaces)
      attempt = await tools!.cobot_task.run(f.action)
      return { text: 'No additional work started.' }
    }
    await report()!.run(f.controller.signal, () => true)
    assert.ok(attempt?.error)
    assert.equal(f.billing.sessionIds.length, 0)
    assert.equal(f.ledger.task(task.id).remaining, task.remaining)
    assert.equal(f.ledger.projects(task.id).length, 1)
    const [card] = f.crew.tasks(f.room, [task.id], f.bot)
    assert.equal(card.phase, 'report_failed')
    assert.equal(card.question, undefined)
    assert.equal(card.canReference, true)
  })
}
