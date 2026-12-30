import { strict as assert } from 'node:assert'
import { randomUUID } from 'node:crypto'
import { readdirSync } from 'node:fs'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { Ledger } from '../src/cobot-ledger.ts'
import { CrewStore } from '../src/cobot-crew-store.ts'
import { registerCoBot } from '../src/cobot.ts'
import { check, parse } from '../src/mobile/contracts.ts'
import { parseScopes, permissions } from '../src/mobile/scopes.ts'
import { MobileService } from '../src/mobile/service.ts'
import { ProjectMemory } from '../src/service.ts'
import { registerUsage } from '../src/usage.ts'
import { tempDirectory } from './temp-directory.ts'

const inspectOnly = { cobot: false, sendCoBot: false, sendSession: false, cancelReply: false, cancelTask: false }
const cobotControl = { role: 'control', scopes: { cobot: true, sendCoBot: true, sendSession: false, cancelReply: true, cancelTask: true } }
const projectAccess = { role: 'control', shareStats: false, shareWorkspaces: true, shareSessions: true }

function fixture(t: TestContext) {
  const log = []
  const listeners = new Map()
  const readonly = new Set()
  const denied = new Set()
  const agents = new Map()
  const prompts = []
  const workspaces = ['A', 'B'].map(id => ({ id, title: id + ' project', path: tempDirectory(id), sessionIds: [] }))
  const services = {
    agentPresets: { presetForSession: session => session.id === 'private-session' ? 'cobot' : 'default' },
    sessionController: { prompt(input) { prompts.push(input); return { accepted: true } } },
    remoteAccess: { allows: ({ id }) => !denied.has(id) },
    sandboxPolicy: { resolve: ({ session }) => ({ mode: readonly.has(session?.id) ? 'read-only' : 'workspace-write' }) },
    workspaceRegistry: { list: () => workspaces, get: id => workspaces.find(w => w.id === id) },
    sessions: { flush: async () => true },
  }
  const ctx = {
    get: name => services[name], agents, on: (name, callback) => listeners.set(name, callback),
    workingDirectory: { get: session => session.header.cwd },
    tools: { guard() {}, include() {} }, logger: { warn() {} }, inject() {}, systemPrompt: { section() {} },
  }
  const memory = new ProjectMemory(ctx, tempDirectory('mobile-'), async () => assert.fail('unexpected model request'))
  t.after(() => memory.close())
  const root = {
    id: 'private-session', status: 'idle', cancelled: 0, cancel() { this.cancelled++; this.status = 'idle' },
    session: {
      id: 'private-session', header: { createdAt: 1 }, get seq() { return log.length },
      eventAt: i => log[i], snapshotEvents: () => log,
    },
  }
  agents.set(root.id, root)
  memory.state.set('cobotSession', root.id)
  const cobot = memory.cobot = registerCoBot(ctx, memory)
  const service = new MobileService(cobot, memory)
  const ledger = new Ledger(memory.state)
  const device = { ...cobotControl }
  const guard = () => {}
  const signal = new AbortController().signal
  const view = (cursor?, who = device, wait = false, current = guard) =>
    service.view({ cursor, wait }, current, signal, who)
  const write = (op, who = device, current = guard) =>
    service.write({ ...op, requestId: randomUUID() }, current, signal, who)
  const event = (type, data = {}) => log.push({ seq: log.length, type, data })
  function user(text: string) {
    root.status = 'running'
    event('turn/start')
    event('user/message', { source: { kind: 'user' }, content: [{ type: 'text', text }] })
  }
  const stream = (chunk?) => listeners.get('agent/assistant-stream')({ agent: root,
    frame: { type: chunk ? 'chunk' : 'start', attemptId: 'attempt', chunk } })
  const delta = text => stream({ type: 'text-delta', index: 0, text })
  function task() {
    const task = ledger.start('user', 1, randomUUID(), 6)
    for (const w of workspaces) {
      const { row } = ledger.reserve(task.id, w.id, w.path, 'request', 1)
      ledger.delivered(row, 'message', 'mail')
      const id = row.sessionId
      agents.set(id, { id, session: { id, header: { cwd: w.path }, snapshotEvents: () => [] }, status: 'idle',
        inbox: { nextTurn: [], nextStep: [] } })
      w.sessionIds.push(id)
    }
    return task
  }
  return { memory, service, ledger, root, event, user, view, stream, delta, write, prompts,
    readonly, denied, agents, workspaces, task, device, services, listeners }
}

test('a mobile binding needs a mounted owner session and tracks grants, privacy and session identity', t => {
  const { memory, service, agents, root, denied, readonly } = fixture(t)
  const initial = service.binding()
  assert.equal(initial.workspaces, 2)
  assert.equal(initial.control, true)
  readonly.add(root.id)
  assert.equal(service.binding().control, false)
  denied.add('A')
  assert.equal(service.binding().workspaces, 1)
  assert.notEqual(service.binding().version, initial.version)
  denied.clear()
  const github = { identity: 'owner', origin: 'connector:grant' }
  memory.state.set('cobotConnectors', { github })
  const connected = service.binding()
  assert.deepEqual(connected.apps, ['github'])
  assert.notEqual(connected.version, initial.version)
  memory.state.set('cobotConnectors', { github: { ...github, write: randomUUID() } })
  const expanded = service.binding()
  assert.notEqual(expanded.version, connected.version)
  memory.state.set('erasure:global', 1)
  const forgotten = service.binding()
  assert.notEqual(forgotten.version, expanded.version)
  assert.notEqual(forgotten.resumeVersion, expanded.resumeVersion)
  agents.set(root.id, { ...root, session: { ...root.session } })
  assert.notEqual(service.binding().version, forgotten.version)
  assert.equal(service.binding().resumeVersion, forgotten.resumeVersion)
  agents.set(root.id, { ...root, session: { ...root.session, header: { createdAt: 2 } } })
  assert.notEqual(service.binding().resumeVersion, forgotten.resumeVersion)
  agents.delete(root.id)
  assert.equal(service.binding(), undefined)
  assert.equal(agents.size, 0)
})

test('polls are read-only and an authorized project’s first empty library preserves the binding', async t => {
  const { memory, service, view, workspaces, task } = fixture(t)
  const first = service.binding()
  workspaces.reverse()
  assert.equal(service.binding().version, first.version)
  const scope = memory.project(workspaces[0].path).id
  const dir = join(memory.state.directory, 'projects', scope)
  const before = readdirSync(dir)
  task()
  const changes = () => memory.state.db.prepare('SELECT total_changes() AS n').get().n
  const initial = changes()
  assert.equal(service.binding().version, first.version)
  await view()
  assert.equal(service.binding().version, first.version)
  assert.deepEqual(readdirSync(dir), before)
  assert.equal(changes(), initial)
  memory.state.set('erasure:' + scope, 1)
  assert.notEqual(service.binding().version, first.version)
})

test('each phone sees only the opted-in workspace count and daily totals on full snapshots', async t => {
  const { memory, view, denied } = fixture(t)
  const approved = { shareStats: true }
  assert.equal('stats' in await view(), false)
  assert.deepEqual((await view(undefined, approved)).stats, { workspaces: 2 })
  registerUsage(memory)
  denied.add('B')
  const changes = () => memory.state.db.prepare('SELECT total_changes() AS n').get().n
  const before = changes()
  const page = await view(undefined, approved)
  assert.deepEqual(Object.keys(page.stats).sort(), ['days', 'workspaces'])
  assert.equal(page.stats.workspaces, 1)
  assert.equal(page.stats.days.length, 7)
  assert.doesNotMatch(JSON.stringify(page.stats), /private|project|workspace-|session|scope|version|apps/)
  assert.equal('stats' in await view(page.cursor, approved), false)
  assert.equal('stats' in await view(undefined, { shareStats: false }), false)
  assert.equal(changes(), before)
})

test('a compact mobile snapshot exposes foreground text only and redacts whole drafts before diffing', async t => {
  const { user, event, stream, delta, view } = fixture(t)
  for (let i = 0; i < 30; i++) {
    user('message ' + i)
    event('turn/end')
  }
  user('test\u202e /private/path')
  event('tool/call', { arguments: 'private-tool' })
  event('assistant/message', { message: { content: [{ type: 'text', text: 'password=private-token' },
    { type: 'thinking', text: 'private-reasoning' }] } })
  event('plugin:cobot/notification', { keys: [], workspaces: [], text: 'private-notice' })
  stream()
  delta('reply')
  const first = await view()
  assert.equal(first.messages.length, 24)
  assert.deepEqual(first.messages.at(-1), { role: 'assistant', text: 'password=[REDACTED]', at: 1 })
  assert.ok(first.replyId)
  assert.equal(first.draft, 'reply')
  assert.doesNotMatch(JSON.stringify(first), /private|\u202e|grants|revision|progress|offset/)
  const waiting = view(first.cursor, undefined, true)
  delta(' sk-12345')
  const next = await waiting
  assert.equal(next.append, ' sk-12345')
  delta('678901234')
  const reset = await view(next.cursor)
  assert.equal(reset.draft, 'reply [REDACTED]')
  assert.equal(reset.replyId, first.replyId)
  assert.ok((await view(reset.cursor, {})).messages)
  stream({ type: 'tool-call-delta', index: 1, text: 'private arguments' })
  const working = await view(reset.cursor)
  assert.equal(working.running, true)
  assert.equal(working.draft, '')
  assert.doesNotMatch(JSON.stringify(working), /private/)
})

test('live and completed CoBot calls use bounded fixed labels and never include arguments, results or native IDs', async t => {
  const { user, event, view, root } = fixture(t)
  user('Inspect the issue')
  for (let i = 0; i < 54; i++) {
    const callId = 'private-call-' + i
    event('tool/call', { callId, name: i === 53 ? 'cobot_task' : i === 52 ? 'private-tool' : 'web_search',
      arguments: '{"action":"list","query":"private-query"}' })
    if (i !== 53) event('tool/result', { callId, error: i === 52, output: 'private-result' })
  }
  const live = await view()
  const [request] = live.messages
  assert.equal(request.stepCount, 54)
  assert.equal(request.steps.length, 50)
  assert.deepEqual(request.steps.at(-2), { name: 'other', status: 'failed' })
  assert.deepEqual(request.steps.at(-1), { name: 'cobot_task', detail: 'list', status: 'running' })
  event('tool/result', { callId: 'private-call-53' })
  event('assistant/message', { message: { content: [{ type: 'text', text: 'Finished' }] } })
  event('turn/end')
  root.status = 'idle'
  const page = await view(live.cursor)
  assert.equal(page.messages[0].steps, undefined)
  assert.equal(page.messages[1].stepCount, 54)
  assert.deepEqual(page.messages[1].steps.at(-1), { name: 'cobot_task', detail: 'list', status: 'complete' })
  assert.doesNotMatch(JSON.stringify([live, page]), /private|arguments|output|callId/)
  assert.deepEqual((await view(undefined, { scopes: inspectOnly })).messages, [])
})

test('authority is rechecked after a wait and immediately before dispatch to the bound session', async t => {
  const { user, stream, delta, view, write, readonly, prompts, root } = fixture(t)
  user('question')
  stream()
  const first = await view()
  let allowed = true
  const waiting = view(first.cursor, undefined, true, () => check(allowed, 401, 'revoked'))
  allowed = false
  delta('response')
  await assert.rejects(waiting, { status: 401 })
  const op = { action: 'send', text: 'from phone @A/private.txt' }
  let count = 0
  await assert.rejects(write(op, undefined, () => check(++count < 2, 401, 'revoked')), { status: 401 })
  readonly.add(root.id)
  await assert.rejects(write(op), { status: 403 })
  assert.equal(prompts.length, 0)
  readonly.clear()
  assert.equal((await write(op)).status, 'accepted')
  assert.equal(prompts[0].mode, 'steer')
  assert.equal(prompts[0].sessionId, root.id)
  assert.deepEqual(prompts[0].content, [{ type: 'text', text: op.text }])
})

test('reply cancellation requires this device’s visible foreground turn, never a heartbeat', async t => {
  const { root, user, view, write, event } = fixture(t)
  user('first')
  const first = { action: 'cancelReply', replyId: (await view()).replyId }
  await assert.rejects(write(first, { ...cobotControl }), { status: 409 })
  event('turn/end')
  user('second')
  await assert.rejects(write(first), { status: 409 })
  assert.equal(root.cancelled, 0)
  const second = { action: 'cancelReply', replyId: (await view()).replyId }
  assert.equal((await write(second)).status, 'stopped')
  assert.equal(root.cancelled, 1)
  event('turn/end')
  event('turn/start')
  event('user/message', { source: { kind: 'schedule' }, content: [{ type: 'text', text: 'heartbeat' }] })
  root.status = 'running'
  await assert.rejects(write(second), { status: 409 })
  assert.equal((await view()).running, false)
  assert.equal(root.cancelled, 1)
})

test('task cancellation checks every project at commit and preserves actual stop status', async t => {
  const { task, view, write, denied, readonly, workspaces, ledger, agents, root } = fixture(t)
  const job = task()
  const [visible] = (await view()).tasks
  const op = { action: 'cancelTask', taskId: visible.id }
  assert.notEqual(visible.id, job.id)
  assert.equal(visible.cancellable, true)
  denied.add('B')
  await assert.rejects(write(op), { status: 409 })
  assert.equal((await view()).tasks[0].cancellable, false)
  denied.clear()
  const target = workspaces[1].sessionIds[0]
  readonly.add(target)
  await assert.rejects(write(op), { status: 409 })
  assert.equal(ledger.task(job.id).status, 'active')
  readonly.clear()
  agents.get(target).session.header.cwd = workspaces[0].path
  await assert.rejects(write(op), { status: 409 })
  agents.get(target).session.header.cwd = workspaces[1].path
  agents.get(target).status = 'running'
  assert.equal(ledger.stopPoint(job.id), undefined)
  assert.equal((await write(op)).status, 'stopping')
  assert.equal(ledger.task(job.id).status, 'cancelled')
  assert.equal(ledger.stopPoint(job.id)?.session, root.id)
  await assert.rejects(write(op), { status: 409 })
})

test('workspace listing, task links and sending require a separate device grant and a current project', async t => {
  const { task, view, write, denied, prompts, workspaces } = fixture(t)
  task()
  const statsOnly = { ...cobotControl, shareStats: true }
  const other = { ...cobotControl, shareWorkspaces: true }
  const phone = { ...cobotControl, shareWorkspaces: true }
  const restricted = await view(undefined, statsOnly)
  assert.equal(restricted.stats.workspaces, 2)
  assert.equal(restricted.workspaces, undefined)
  assert.equal(restricted.tasks[0].workspaceIds, undefined)
  assert.equal(restricted.tasks[0].workspaceStatuses, undefined)
  const first = await view(undefined, phone)
  assert.equal(first.stats, undefined)
  assert.deepEqual(first.workspaces.map(w => w.name), ['A project', 'B project'])
  assert.deepEqual(first.tasks[0].workspaceIds, first.workspaces.map(w => w.id))
  assert.deepEqual(Object.keys(first.tasks[0].workspaceStatuses), first.tasks[0].workspaceIds)
  assert.deepEqual((await view(undefined, phone)).workspaces, first.workspaces)
  assert.notDeepEqual((await view(undefined, other)).workspaces, first.workspaces)
  for (const w of workspaces) assert.ok(!JSON.stringify(first).includes(w.path))
  const context = { workspaceId: first.workspaces[0].id, threadId: randomUUID() }
  const op = { action: 'send', text: 'question', context }
  await assert.rejects(write(op, statsOnly), { status: 403 })
  await assert.rejects(write(op, other), { status: 409 })
  denied.add('A')
  await assert.rejects(write(op, phone), { status: 409 })
  assert.equal(prompts.length, 0)
})

test('only shared workspaces expand the default task window to include previous desktop tasks', async t => {
  const { task, view, ledger } = fixture(t)
  for (let i = 0; i < 31; i++) {
    const job = task()
    for (const row of ledger.projects(job.id)) ledger.update(row, 'complete')
    ledger.closeTask(job.id, 'ended')
  }
  assert.equal((await view()).tasks.length, 30)
  assert.equal((await view(undefined, { shareWorkspaces: true })).tasks.length, 31)
})

test('one global task can show independent progress for each workspace', async t => {
  const { memory, view } = fixture(t)
  const api = memory.cobot.mobile
  const snapshot = api.snapshot
  t.mock.method(api, 'snapshot', share => ({
    ...snapshot(share),
    tasks: [{ id: 'job', status: 'active', title: '同步文档', projects: [
      { workspace: 'A', status: 'complete' }, { workspace: 'A', status: 'running' },
      { workspace: 'B', status: 'waiting' },
    ] }],
  }))
  const page = await view(undefined, { shareWorkspaces: true })
  const [a, b] = page.workspaces
  assert.equal(page.tasks.length, 1)
  assert.equal(page.tasks[0].status, 'waiting')
  assert.deepEqual(page.tasks[0].workspaceIds, [a.id, b.id])
  assert.deepEqual(page.tasks[0].workspaceStatuses, { [a.id]: 'running', [b.id]: 'waiting' })
})

test('mobile references resolve only this device’s visible CoBot task in the selected workspace', async t => {
  const { view, write, root, prompts, event, ledger, workspaces, denied } = fixture(t)
  const phone = { ...cobotControl, shareWorkspaces: true }
  event('turn/start')
  event('user/message', { id: 'private-origin', source: { kind: 'user' }, content: [{ type: 'text', text: 'Review' }] })
  event('turn/end')
  const task = ledger.start('user', 1, 'private-request', 1, { session: root.session, owner: root.session.eventAt(1) })
  const { row } = ledger.reserve(task.id, 'A', workspaces[0].path, 'review', 1)
  ledger.delivered(row, 'message', 'mail')
  const page = await view(undefined, phone)
  const [a, b] = page.workspaces
  const [summary] = page.tasks
  assert.equal(summary.canReference, true)
  assert.equal(page.messages[0].taskId, summary.id)
  const context = { threadId: randomUUID(), workspaceId: a.id }
  const op = { action: 'send', text: 'How is it going?', taskId: summary.id, context }
  const other = { ...phone }
  const copy = await view(undefined, other)
  await assert.rejects(write({ ...op, context: undefined }, other), { status: 409 })
  await assert.rejects(write({ ...op, taskId: task.id }, phone), { status: 409 })
  await assert.rejects(write({ ...op, context: { ...context, workspaceId: b.id } }, phone), { status: 409 })
  const reader = { ...phone, role: 'view' }
  const history = await view(undefined, reader)
  assert.equal(history.tasks[0].canReference, false)
  assert.equal(history.messages[0].taskId, history.tasks[0].id)
  await assert.rejects(write(op, reader), { status: 403 })
  assert.equal(prompts.length, 0)
  assert.equal((await write(op, phone)).status, 'accepted')
  const [{ requestId, content }] = prompts
  assert.ok(content[2].text.endsWith(task.id))
  event('turn/start')
  event('user/message', { source: { kind: 'user', rpcId: requestId }, content })
  event('turn/end')
  const next = await view(page.cursor, phone)
  assert.equal(next.messages.at(-1).referenceTaskId, summary.id)
  assert.equal(next.messages.at(-1).taskId, undefined)
  assert.equal(next.messages.at(-1).workspaceId, a.id)
  assert.equal(next.messages.at(-1).text, op.text)
  for (const hidden of ['private', task.id, row.sessionId, 'CoBot task reference', copy.tasks[0].id])
    assert.ok(!JSON.stringify(next).includes(hidden))
  denied.add('A')
  await assert.rejects(write({ ...op, context: undefined }, phone), { status: 409 })
  assert.equal(prompts.length, 1)
})

test('mobile topic follows the foreground user, streamed response and completed reply in the owner session', async t => {
  const { view, write, root, prompts, event, stream, delta, user } = fixture(t)
  const phone = { ...cobotControl, shareWorkspaces: true }
  const first = await view(undefined, phone)
  const context = { workspaceId: first.workspaces[0].id, threadId: randomUUID() }
  const text = 'Question about this project'
  assert.equal((await write({ action: 'send', text, context }, phone)).status, 'accepted')
  const { requestId, sessionId, content } = prompts[0]
  assert.equal(sessionId, root.id)
  assert.deepEqual(content[0], { type: 'text', text })
  assert.match(content[1].text, /"workspaceId":"A"/)
  root.status = 'running'
  event('turn/start')
  event('user/message', { source: { kind: 'user', rpcId: requestId }, content })
  stream()
  delta('Answer')
  const running = await view(first.cursor, phone)
  assert.equal(running.activeWorkspaceId, context.workspaceId)
  assert.equal(running.activeThreadId, context.threadId)
  assert.equal(running.draft, 'Answer')
  event('assistant/message', { message: { content: [{ type: 'text', text: 'Answer' }] } })
  event('turn/end')
  user('unrelated')
  const page = await view(undefined, phone)
  assert.deepEqual(page.messages, [
    { role: 'user', text, at: 1, ...context },
    { role: 'assistant', text: 'Answer', at: 1, ...context },
    { role: 'user', text: 'unrelated', at: 1 },
  ])
  assert.equal(page.activeThreadId, undefined)
  const limited = await view()
  assert.ok(limited.messages.every(m => !m.workspaceId && !m.threadId))
  for (const snapshot of [page, limited]) assert.doesNotMatch(JSON.stringify(snapshot), /private-session|CoBot mobile topic|cobot\/mobile\//)
})

test('request schema accepts only opaque workspace and thread identifiers', () => {
  const requestId = randomUUID(), threadId = randomUUID()
  const send = context => parse('send', { requestId, text: 'question', context })
  assert.deepEqual(send({ threadId }).context, { threadId })
  for (const context of [{ threadId, path: '/private' }, { workspaceId: 'a', threadId },
    { threadId: 'bad id' }, { threadId, sessionId: randomUUID() }, null]) {
    assert.throws(() => send(context), { status: 400 })
  }
})

test('crew grants are opt-in and accept only new profiles and bounded text messages', () => {
  const scopes = { ...inspectOnly, cobot: true, crew: true }
  assert.throws(() => parseScopes(scopes, { ...projectAccess, shareWorkspaces: false, shareSessions: false }))
  assert.throws(() => parseScopes({ ...scopes, crew: 1 }, projectAccess))
  assert.throws(() => parseScopes({ ...scopes, cobot: false, projects: [] }, projectAccess))
  const requestId = randomUUID(), roomId = randomUUID()
  const bot = { requestId, name: 'Reviewer', avatar: 1 }
  assert.deepEqual(parse('createBot', bot).workspaceIds, [])
  for (const extra of [{ name: '@all' }, { name: '' }, { avatar: 6 }, { role: 'x'.repeat(121) },
    { instructions: 'x'.repeat(2401) }, { workspaceIds: ['A'] }, { workspaceIds: [roomId, roomId] },
    { id: roomId }, { model: {} }, { access: 'work' }])
    assert.throws(() => parse('createBot', { ...bot, ...extra }), { status: 400 })
  for (const members of [[roomId], [roomId, roomId], ['other', 'cobot'], Array.from({ length: 7 }, () => randomUUID())])
    assert.throws(() => parse('createGroup', { requestId, name: 'Group', members }), { status: 400 })
  assert.throws(() => parse('sendRoom', { requestId, roomId, text: 'x', files: [] }), { status: 400 })
  assert.throws(() => parse('sendRoom', { requestId, roomId, text: 'x', saveTask: true }), { status: 400 })
  assert.throws(() => parse('sendRoom', { requestId, roomId, text: 'x', announceOnly: 'true' }), { status: 400 })
  assert.throws(() => parse('sendRoom', { requestId, roomId, text: 'x', announceOnly: true, taskId: roomId }), { status: 400 })
  assert.throws(() => parse('send', { requestId, text: 'x', saveTask: 1 }), { status: 400 })
  assert.equal(parse('send', { requestId, text: 'x', saveTask: true }).saveTask, true)
  assert.equal(parse('send', { requestId, text: 'x', taskId: roomId }).taskId, roomId)
  for (const extra of [{ taskId: 'short' }, { taskId: roomId, saveTask: true }, { referenceTaskId: roomId }])
    assert.throws(() => parse('send', { requestId, text: 'x', ...extra }), { status: 400 })
})

test('a shared crew directory uses phone handles for creation, membership, messages and read-only task links', async t => {
  const { memory, service, ledger, root, workspaces, view, write } = fixture(t)
  const phone = { ...projectAccess, shareSessions: false, scopes: { ...cobotControl.scopes, crew: true } }
  const reader = { ...phone, role: 'view', scopes: { ...inspectOnly, cobot: true, crew: true } }
  const ordinary = { ...projectAccess, scopes: cobotControl.scopes }
  const room = (roomId, who = phone) =>
    service.readSession({ action: 'room', roomId }, () => {}, new AbortController().signal, who)
  const store = new CrewStore(memory.state)
  const first = await view(undefined, phone)
  assert.deepEqual(first.rooms, [])
  const [workspace] = first.workspaces
  const create = parse('createBot', { requestId: randomUUID(), name: 'Reviewer', avatar: 4, role: 'Reviews',
    instructions: 'private instructions', workspaceIds: [workspace.id] })
  await assert.rejects(write(create, ordinary), { status: 403 })
  await assert.rejects(write(create, reader), { status: 403 })
  await assert.rejects(write({ ...create, workspaceIds: [randomUUID()] }, phone), { status: 409 })
  const bot = await write(create, phone)
  assert.equal(bot.status, 'accepted')
  assert.equal((await view(first.cursor, phone)).rooms[0].id, bot.roomId)
  const original = store.bots().find(b => b.name === create.name)
  assert.notEqual(bot.roomId, original.id)
  assert.deepEqual(original.workspaceIds, ['A'])
  await assert.rejects(write(create, phone), { status: 409 })
  const makeGroup = { action: 'createGroup', name: 'Team', members: [bot.roomId, 'cobot'], goal: 'private goal' }
  await assert.rejects(write({ ...makeGroup, members: [original.id, 'cobot'] }, phone), { status: 409 })
  const group = await write(makeGroup, phone)
  const [team] = store.groups()
  assert.deepEqual(team.members, [original.id, 'cobot'])
  const task = ledger.start('user', 0, 'crew-task', 1, { session: root.session, room: team.id, botId: original.id })
  const { row } = ledger.reserve(task.id, 'A', workspaces[0].path, 'review', 1)
  ledger.delivered(row, 'message', 'mail')
  store.append(team.id, 'user', 'Review changes', task.id)
  const report = store.append(team.id, original.id, 'Done /private/file')
  store.append(team.id, original.id, 'Hidden message', undefined, ['/denied'])
  const page = await view(undefined, phone)
  const direct = page.rooms.find(r => r.id === bot.roomId)
  const shared = page.rooms.find(r => r.id === group.roomId)
  assert.equal(direct.avatar, 4)
  assert.deepEqual(direct.workspaceIds, [workspace.id])
  assert.deepEqual(shared.members, makeGroup.members)
  assert.equal(page.tasks.length, 1)
  const [summary] = page.tasks
  assert.equal(summary.roomId, group.roomId)
  assert.equal(summary.cancellable, false)
  assert.equal(summary.canReference, false)
  assert.deepEqual(summary.workspaceIds, [workspace.id])
  const chat = await room(group.roomId)
  assert.equal(chat.messages.length, 2)
  assert.equal(chat.messages[0].taskId, summary.id)
  assert.equal(chat.messages[1].senderId, bot.roomId)
  memory.state.set('cobotCrewReply:' + task.id, report.id)
  const reported = await room(group.roomId)
  assert.deepEqual(reported.messages.map(m => m.taskId), [undefined, summary.id])
  assert.ok(reported.messages.every(m => !m.steps && !m.projectSteps && !m.referenceTaskId))
  for (const hidden of ['Hidden message', '/private/file', 'private instructions', 'private goal',
    original.id, team.id, row.sessionId, task.id]) assert.ok(!JSON.stringify({ page, chat }).includes(hidden))
  const cancel = { action: 'cancelTask', taskId: summary.id }
  await assert.rejects(write(cancel, phone), { status: 409 })
  const reply = { action: 'sendRoom', roomId: bot.roomId, text: 'Which task?', taskId: summary.id }
  await assert.rejects(write(reply, phone), { status: 409 })
  await assert.rejects(write({ ...reply, roomId: group.roomId }, phone), { status: 409 })
  await assert.rejects(write({ action: 'send', text: 'Which task?', taskId: summary.id }, phone), { status: 409 })
  await assert.rejects(write(reply, reader), { status: 403 })
  const limited = await view(undefined, ordinary)
  assert.ok(!limited.rooms && !limited.tasks.length)
  await assert.rejects(room(group.roomId, ordinary), { status: 403 })
  const copy = await view(undefined, reader)
  assert.notEqual(copy.tasks[0].id, summary.id)
  await assert.rejects(room(group.roomId, reader), { status: 409 })
  assert.equal((await room(copy.tasks[0].roomId, reader)).messages.length, 2)
  ledger.update(row, 'complete')
  ledger.closeTask(task.id, 'ended')
  ledger.archive(task.id, true)
  const archived = await view(undefined, phone)
  assert.equal(archived.tasks.length, 1)
  assert.equal(archived.tasks[0].archived, true)
  assert.equal(archived.tasks[0].id, summary.id)
  assert.equal(archived.tasks[0].roomId, group.roomId)
  assert.deepEqual((await view(undefined, ordinary)).tasks, [])
  const notice = parse('sendRoom', { requestId: randomUUID(), roomId: group.roomId, text: 'Friday release', announceOnly: true })
  await assert.rejects(write(notice, reader), { status: 403 })
  await assert.rejects(write({ ...notice, roomId: bot.roomId }, phone), { status: 400 })
  assert.equal((await write(notice, phone)).status, 'accepted')
  const posted = await room(group.roomId)
  assert.equal(posted.running, false)
  assert.equal(posted.messages.at(-1).text, notice.text)
  // A new bot grant outside the shared directory hides both this bot and its group.
  store.setWorkspaces(original.id, ['A', 'other'], ['A', 'other'])
  await assert.rejects(room(group.roomId), { status: 409 })
  await assert.rejects(write({ ...reply, taskId: undefined }, phone), { status: 409 })
  const stale = await view(undefined, phone)
  assert.deepEqual(stale.rooms, [])
  assert.deepEqual(stale.tasks, [])
})

test('private Bot calls and parallel project activity stay scoped to the visible assignment and omit tool payloads', async t => {
  const { memory, service, ledger, root, agents, workspaces, view } = fixture(t)
  const phone = { ...projectAccess, shareSessions: false, scopes: { ...cobotControl.scopes, crew: true } }
  const store = new CrewStore(memory.state)
  const { id: room } = store.saveBot({ name: 'Reviewer', workspaceIds: ['A', 'B'] }, ['A', 'B'])
  const origin = { session: root.session, room, botId: room }
  const task = ledger.start('user', 0, 'crew/mobile/dispatch', 6, origin)
  const request = store.append(room, 'user', 'Review both projects', task.id)
  const interim = store.append(room, room, 'Looking into it', undefined, undefined, undefined, request.id)
  const report = store.append(room, room, 'Report', undefined, undefined, undefined, request.id)
  store.append(room, room, 'Update', undefined, undefined, undefined, request.id)
  memory.state.db.prepare('INSERT INTO cobot_crew_steps VALUES (?,?)').run(request.id, JSON.stringify([
    { name: 'cobot_task', action: 'delegate', state: 'done', detail: { output: 'private-output', brief: 'private-brief' } },
    { name: 'private-tool', action: 'private-action', state: 'failed', tool: 'private-custom', afterId: interim.id },
    { name: 'memory_read', state: 'ended', afterId: interim.id },
  ]))
  const quote = store.append(room, 'user', 'What remains?', undefined, undefined, undefined, request.id)
  const follow = ledger.start('user', 0, 'crew/mobile/second', 1, origin)
  store.attachTask(room, quote.id, follow.id)
  // This second task has a distinct owner even though it quotes the first.
  const row = ledger.reserve(follow.id, 'A', workspaces[0].path, 'second', 1).row
  ledger.delivered(row, 'message', 'second')
  ledger.update(row, 'complete')
  ledger.closeTask(follow.id, 'ended')
  const logs = workspaces.map((workspace, index) => {
    const { row } = ledger.reserve(task.id, workspace.id, workspace.path, 'dispatch', 1)
    const id = row.sessionId
    workspace.sessionIds.push(id)
    ledger.delivered(row, 'message', 'private-input')
    ledger.update(row, index ? 'waiting' : 'running')
    const events = []
    const emit = (type, data = {}) => events.push({ seq: events.length, type, data })
    emit('turn/start')
    emit('user/message', { source: { kind: 'cobot', taskId: task.id }, id: 'private-input' })
    const count = index ? 135 : 70
    for (let i = 0; i < count; i++) {
      const callId = 'private-call-' + i
      const name = ['grep', 'exec_command', 'private-tool'][i] ?? 'read_file'
      emit('tool/call', { name, callId, arguments: '{"path":"/private/file"}' })
      if (i !== count - 1) emit('tool/result', { callId, error: i === 2, output: 'private-result' })
    }
    agents.set(id, { id, session: { id, header: { cwd: workspace.path }, snapshotEvents: () => events }, status: 'running' })
    return events
  })
  const page = await view(undefined, phone)
  const [roomInfo] = page.rooms
  const first = page.tasks.find(t => t.title === 'Review both projects')
  const second = page.tasks.find(t => t.title === 'What remains?')
  assert.equal(first.canReference, true)
  const read = () => service.readSession({ action: 'room', roomId: roomInfo.id }, () => {}, new AbortController().signal, phone)
  const pending = (await read()).messages
  assert.deepEqual(pending.filter(m => m.taskId === first.id).map(m => m.text), ['Update'])
  memory.state.set('cobotCrewReply:' + task.id, report.id)
  const { messages } = await read()
  assert.deepEqual(messages.map(m => m.text), ['Review both projects', 'Looking into it', 'Report', 'Update', 'What remains?'])
  assert.deepEqual(messages.filter(m => m.taskId === first.id).map(m => m.text), ['Report'])
  const [owner, update, answer, , question] = messages
  assert.equal(owner.projectSteps, undefined)
  assert.equal(question.referenceTaskId, first.id)
  assert.equal(question.taskId, second.id)
  assert.equal(question.projectSteps, undefined)
  assert.deepEqual(update.steps, [{ name: 'cobot_task', detail: 'delegate', status: 'complete' }])
  assert.deepEqual(answer.steps, [
    { name: 'other', status: 'failed' }, { name: 'memory_read', status: 'ended' },
  ])
  const [a, b] = answer.projectSteps
  assert.equal(a.title, 'A project')
  assert.equal(a.steps.length, 70)
  assert.deepEqual(a.steps[0], { name: 'grep', detail: 'search', status: 'complete' })
  assert.deepEqual(a.steps[1], { name: 'exec_command', detail: 'shell', status: 'complete' })
  assert.deepEqual(a.steps[2], { name: 'other', detail: 'other', status: 'failed' })
  assert.equal(a.steps.at(-1).status, 'running')
  assert.equal(b.title, 'B project')
  assert.equal(b.steps.length, 128)
  assert.equal(b.stepCount, 135)
  assert.equal(b.steps.at(-1).status, 'waiting')
  for (const hidden of ['private', room, task.id, follow.id, ...workspaces.flatMap(w => w.sessionIds)])
    assert.ok(!JSON.stringify({ messages, page }).includes(hidden))
  // A later unrelated owner turn and a newly hidden input each invalidate
  // the complete project history, even while the task itself remains visible.
  logs[0].push({ seq: logs[0].length, type: 'user/message', data: { source: { kind: 'user' } } })
  const hidden = t.mock.method(memory, 'hidden', (id, seq) => id === workspaces[1].sessionIds[0] && seq === 1)
  assert.ok((await read()).messages.every(m => !m.projectSteps))
  hidden.mock.restore()
  store.setWorkspaces(room, [], ['A', 'B'])
  const revoked = (await read()).messages
  assert.ok(revoked.every(m => !m.taskId && !m.referenceTaskId && !m.projectSteps && !m.steps))
  assert.deepEqual(revoked.map(m => m.text), ['Looking into it', 'Report', 'Update'])
})

test('changing desktop artwork invalidates a phone cursor without changing the binding', async t => {
  const { view, memory, service } = fixture(t)
  const version = service.binding().version
  const first = await view()
  memory.state.set('avatarId', 'inkdot')
  const updated = await view(first.cursor)
  assert.equal(service.binding().version, version)
  assert.ok(updated.avatar?.uri?.startsWith('data:image/png;base64,'))
  assert.ok(updated.avatar.uri !== first.avatar?.uri)
  assert.equal((await view(updated.cursor)).append, '')
})

async function desktopSession(t: TestContext) {
  const f = fixture(t)
  const w = f.workspaces[0], id = 'ordinary-host-id'
  const events = []
  const add = (type, data = {}, extra = {}) => events.push({ type, seq: events.length, time: events.length + 1, data, ...extra })
  const ask = text => {
    add('turn/start')
    add('user/message', { source: { kind: 'user' }, id: randomUUID(), content: [{ type: 'text', text }] })
  }
  const reply = text => {
    add('assistant/message', { message: { content: [{ type: 'thinking', text: 'private-reasoning' }, { type: 'text', text }] } })
    add('turn/end')
  }
  ask('original request')
  add('developer/message', { content: [{ type: 'text', text: 'private-developer' }] })
  add('tool/result', { message: { content: [{ type: 'text', text: 'private-tool' }] } })
  reply('reply /private/path')
  add('session/title', { title: 'Project discussion' })
  const session = { id, header: { id, cwd: w.path, createdAt: 1 }, inheritedEventCount: 0, snapshotEvents: () => events }
  const agent = { id, session, status: 'idle' }
  f.agents.set(id, agent)
  w.sessionIds.push(id)
  const phone = { ...projectAccess, scopes: { ...cobotControl.scopes, sendSession: true } }
  const page = await f.view(undefined, phone)
  assert.equal(page.sessionsEnabled, true)
  const [workspace, other] = page.workspaces
  const read = (input, who = phone) =>
    f.service.readSession({ workspaceId: workspace.id, ...input }, () => {}, new AbortController().signal, who)
  const list = () => read({ action: 'sessions' }).then(result => result.sessions)
  const send = (sessionId, current?) => f.write({ action: 'sendSession', sessionId, workspaceId: workspace.id, text: 'continue' },
    phone, current)
  const frame = (chunk?) => f.listeners.get('agent/assistant-stream')({ agent, frame: {
    type: chunk ? 'chunk' : 'start', chunk, attemptId: 'attempt',
  } })
  const emit = (type, data = {}, extra = {}) => {
    add(type, data, extra)
    f.listeners.get('session/event')(session, events.at(-1))
  }
  return { ...f, phone, other, read, list, send, frame, agent, session, events, add, emit, ask, reply }
}

test('workspace activity follows new visible DSH replies without opening or rescanning any transcript', async t => {
  const { view, list, emit, phone, session, memory, workspaces } = await desktopSession(t)
  const activity = async () => {
    const [first, untouched] = (await view(undefined, phone)).workspaces
    assert.ok(!('activity' in untouched))
    return first.activity
  }
  const ask = kind => {
    emit('turn/start')
    emit('user/message', { source: { kind }, content: [{ type: 'text', text: 'question' }] })
  }
  const reply = (text, extra = {}) =>
    emit('assistant/message', { message: { content: [{ type: 'text', text }] } }, extra)
  workspaces[1].sessionIds.push('unopened-cold-session')
  ask('user')
  reply('before permission')
  assert.equal(await activity(), undefined)
  await list()
  assert.equal(await activity(), undefined)
  const journal = t.mock.method(session, 'snapshotEvents')
  const opens = t.mock.method(memory.history, 'session')
  emit('turn/end')
  ask('schedule')
  reply('private background')
  emit('turn/end')
  ask('user')
  emit('tool/result', { message: { content: [{ type: 'text', text: 'tool output' }] } })
  emit('assistant/message', { message: { content: [{ type: 'thinking', text: 'private thought' }] } })
  reply('   ')
  reply('replacement', { surfaceOp: { op: 'replace', startSeq: 0, endSeq: 0 } })
  reply('restored', { sourceEventSeqs: [1] })
  assert.equal(await activity(), undefined)
  reply('private new answer')
  const first = await activity()
  assert.match(first, /^[a-f0-9-]{36}$/)
  assert.equal(await activity(), first)
  emit('turn/end')
  reply('no foreground owner')
  assert.equal(await activity(), first)
  ask('user')
  reply('private new answer')
  const next = await activity()
  assert.ok(next && next !== first)
  assert.equal(journal.mock.callCount(), 0)
  assert.equal(opens.mock.callCount(), 0)
  assert.doesNotMatch(JSON.stringify(await view(undefined, phone)), /ordinary-host-id|private|unopened|since|revision/)
  await list()
  assert.equal(await activity(), next)
})

test('DSH activity is per device and respects project and session selection, revocation and identity changes', async t => {
  const { view, service, read, list, phone, emit, session, denied } = await desktopSession(t)
  const [project] = (await service.choices()).projects
  const [target] = (await service.choices(project.id)).sessions
  const limited = { ...projectAccess, role: 'view', scopes: { ...inspectOnly, projects: [project.id], sessions: [target.id] } }
  const activity = async device => (await view(undefined, device)).workspaces[0]?.activity
  const subscribe = async device => {
    const [workspace] = (await view(undefined, device)).workspaces
    return (await read({ action: 'sessions', workspaceId: workspace.id }, device)).sessions
  }
  const reply = () => emit('assistant/message', { message: { content: [{ type: 'text', text: 'reply' }] } })
  await list()
  emit('turn/start')
  emit('user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: 'hello' }] })
  reply()
  assert.ok(await activity(phone))
  assert.equal(await activity(limited), undefined)
  assert.equal((await subscribe(limited)).length, 1)
  assert.equal(await activity(limited), undefined)
  const none = { ...limited, scopes: { ...limited.scopes, sessions: [] } }
  assert.deepEqual(await subscribe(none), [])
  reply()
  const marker = await activity(limited)
  assert.ok(marker && marker !== await activity(phone))
  assert.equal(await activity(none), undefined)
  limited.scopes.sessions = []
  assert.equal(await activity(limited), undefined)
  limited.scopes.sessions = [target.id]
  limited.scopes.projects = []
  assert.equal(await activity(limited), undefined)
  phone.shareSessions = false
  assert.equal(await activity(phone), undefined)
  phone.shareSessions = true
  denied.add(session.id)
  assert.equal(await activity(phone), undefined)
  denied.clear()
  session.header.createdAt++
  assert.equal(await activity(phone), undefined)
  session.header.createdAt--
  emit('user/message', { source: { kind: 'user', principal: 'someone else' } })
  reply()
  assert.equal(await activity(phone), undefined)
})

test('ordinary DSH conversation stays in its workspace and original agent, including streamed text', async t => {
  const { read, list, send, frame, agent, prompts, add, ask, reply, view, phone } = await desktopSession(t)
  const [row] = await list()
  assert.equal(row.title, 'Project discussion')
  assert.notEqual(row.id, agent.id)
  const op = { action: 'session', sessionId: row.id }
  const page = await read(op)
  assert.deepEqual(page.messages.map(m => m.role), ['user', 'assistant'])
  assert.equal(page.messages[0].text, 'original request')
  assert.doesNotMatch(JSON.stringify(page), /private|ordinary-host-id/)
  assert.equal(page.writable, true)
  assert.equal((await send(row.id)).status, 'accepted')
  assert.equal(prompts[0].sessionId, agent.id)
  assert.deepEqual(prompts[0].content, [{ type: 'text', text: 'continue' }])
  assert.equal(prompts[0].mode, 'queue')
  agent.status = 'running'
  ask('continue')
  frame()
  frame({ type: 'thinking-delta', index: 0, text: 'private' })
  frame({ type: 'text-delta', index: 1, text: 'draft /private/path' })
  const running = await read(op)
  assert.equal(running.running, true)
  assert.match(running.draft, /^draft/)
  assert.doesNotMatch(running.draft, /private/)
  assert.equal((await view(undefined, phone)).draft, '')
  await send(row.id)
  assert.equal(prompts[1].mode, 'steer')
  frame({ type: 'tool-call-delta', index: 2, text: 'private' })
  assert.equal((await read(op)).draft, '')
  reply('done')
  add('turn/start')
  add('user/message', { source: { kind: 'schedule' }, content: [{ type: 'text', text: 'private' }] })
  reply('private-background')
  agent.status = 'idle'
  const end = await read(op)
  assert.equal(end.messages.at(-1).text, 'done')
  assert.doesNotMatch(JSON.stringify(end), /private/)
  assert.equal((await list())[0].id, row.id)
})

test('ordinary DSH calls stay in visible owner turns and expose only known labels and outcomes', async t => {
  const { read, list, agent, add, ask, reply } = await desktopSession(t)
  const [row] = await list()
  const op = { action: 'session', sessionId: row.id }
  ask('inspect changes')
  agent.status = 'running'
  add('tool/call', { name: 'exec_command', callId: 'private-call', arguments: 'private-args' })
  assert.deepEqual((await read(op)).messages.at(-1).steps, [{ name: 'exec_command', detail: 'shell', status: 'running' }])
  add('tool/result', { callId: 'private-call', error: true, output: 'private-output' })
  add('tool/call', { name: 'private-connector', callId: 'private-id' })
  add('tool/result', { callId: 'private-id' })
  reply('finished')
  add('turn/start')
  add('user/message', { source: { kind: 'schedule' } })
  add('tool/call', { name: 'apply_patch', callId: 'private-background' })
  reply('private response')
  agent.status = 'idle'
  const page = await read(op)
  assert.deepEqual(page.messages.at(-1).steps, [
    { name: 'exec_command', detail: 'shell', status: 'failed' },
    { name: 'other', detail: 'other', status: 'complete' },
  ])
  assert.equal(page.messages.at(-2).steps, undefined)
  assert.doesNotMatch(JSON.stringify(page), /private|apply_patch|callId|arguments|output/)
})

test('ordinary session selection is scoped to the workspace, device, grant and sandbox', async t => {
  const { read, list, send, agent, prompts, phone, readonly, view, other } = await desktopSession(t)
  const [row] = await list()
  const op = { action: 'session', sessionId: row.id }
  await assert.rejects(read({ ...op, workspaceId: other.id }), { status: 409 })
  const device = { ...phone }
  const second = await view(undefined, device)
  await assert.rejects(read({ ...op, workspaceId: second.workspaces[0].id }, device), { status: 409 })
  phone.shareSessions = false
  await assert.rejects(list(), { status: 403 })
  await assert.rejects(send(row.id), { status: 403 })
  phone.shareSessions = true
  phone.role = 'view'
  assert.equal((await read(op)).writable, false)
  await assert.rejects(send(row.id), { status: 403 })
  phone.role = 'control'
  readonly.add(agent.id)
  assert.equal((await read(op)).writable, false)
  await assert.rejects(send(row.id), { status: 403 })
  assert.deepEqual(prompts, [])
})

test('ordinary session reads and writes recheck identity, workspace and privacy', async t => {
  const { read, list, send, agent, session, prompts, denied, services, memory } = await desktopSession(t)
  const [row] = await list()
  const op = { action: 'session', sessionId: row.id }
  for (const id of [agent.id, 'A']) {
    denied.add(id)
    await assert.rejects(read(op), { status: 409 })
    await assert.rejects(send(row.id), { status: 409 })
    denied.clear()
  }
  services.workspaceRegistry.archivedSessionIds = [agent.id]
  await assert.rejects(send(row.id), { status: 409 })
  services.workspaceRegistry.archivedSessionIds = []
  session.header.createdAt++
  await assert.rejects(send(row.id), { status: 409 })
  session.header.createdAt--
  const scope = memory.project(session.header.cwd).id
  const observed = memory.files.observedRanges.bind(memory.files)
  memory.files.observedRanges = key => key === scope ? [{ sessionId: agent.id, start: 1, end: 1 }] : observed(key)
  await assert.rejects(read(op), { status: 409 })
  await assert.rejects(send(row.id), { status: 409 })
  assert.deepEqual(await list(), [])
  assert.deepEqual(prompts, [])
})

test('ordinary session listing rejects inherited, foreign, mixed-directory, assigned and special sessions', async t => {
  const { list, session, add, task, workspaces, agents, root, events } = await desktopSession(t)
  task()
  workspaces[0].sessionIds.push(root.id)
  for (const id of workspaces[0].sessionIds.slice(1, -1)) agents.get(id).session = { ...session, id }
  for (const h of [{ origin: 'subagent' }, { parentSession: 'fork' }, { isSeeded: true },
    { agentPreset: 'cobot' }, { cwd: workspaces[1].path }]) {
    const id = randomUUID()
    agents.set(id, { id, session: { ...session, id, header: { ...session.header, ...h, id } } })
    workspaces[0].sessionIds.push(id)
  }
  session.inheritedEventCount = 1
  assert.deepEqual(await list(), [])
  session.inheritedEventCount = 0
  add('user/message', { source: { kind: 'user', principal: 'another' } })
  assert.deepEqual(await list(), [])
  events.pop()
  add('workspace-root/change', { cwd: workspaces[1].path })
  assert.deepEqual(await list(), [])
})

async function assignedSession(t: TestContext, goal = false) {
  const f = await desktopSession(t)
  const [w] = f.workspaces
  const task = f.ledger.start('user', 1, randomUUID(), 6)
  const { row } = f.ledger.reserve(task.id, w.id, w.path, 'delegated', 1)
  f.ledger.delivered(row, goal ? 'goal' : 'message', 'receipt')
  const id = row.sessionId
  w.sessionIds.push(id)
  const events = []
  const add = (type, data = {}, extra = {}) => events.push({ type, seq: events.length, time: events.length + 1, data, ...extra })
  add('session/title', { title: 'Review changes' })
  add('turn/start')
  add('user/message', { id: 'receipt', source: goal ? { kind: 'goal', goalId: 'receipt' } :
    { kind: 'cobot', taskId: task.id }, content: [{ type: 'text', text: 'private-dispatch-instructions' }] })
  add('user/message', { source: { kind: 'runtime-context' }, content: [{ type: 'text', text: 'private-context' }] })
  add('assistant/message', { message: { content: [{ type: 'thinking', text: 'private-reasoning' }, { type: 'text', text: 'Reviewed' }] } })
  add('turn/end')
  add('turn/start')
  add('user/message', { source: { kind: 'schedule' } })
  add('assistant/message', { message: { content: [{ type: 'text', text: 'private-schedule' }] } })
  add('turn/end')
  const header = { id, cwd: w.path, createdAt: 10 }
  f.services.sessionQuery = { readSession: async key => key === id ? { session: header, events } : undefined }
  f.services.sessionController.resolveAgent = () => assert.fail('must not resume a dispatch')
  return { ...f, w, id, row, assigned: events, header }
}

test('current CoBot deliveries require explicit sharing, redact instructions and cannot receive prompts', async t => {
  const { phone, service, read, list, send, prompts, agents, id, row, assigned } = await assignedSession(t)
  const project = (await service.choices()).projects[0].id
  assert.equal((await service.choices(project)).sessions.length, 1)
  const choices = (await service.choices(project, true)).sessions
  assert.equal(choices.length, 2)
  assert.equal(choices.find(s => s.source === 'cobot').readOnly, true)
  assert.equal((await list()).length, 1)
  phone.scopes.extendedSessions = true
  const rows = await list()
  const target = rows.find(s => s.source === 'cobot')
  assert.equal(target.title, 'Review changes')
  assert.equal(target.readOnly, true)
  assert.equal(rows.length, 2)
  const op = { action: 'session', sessionId: target.id }
  const result = await read(op)
  assert.equal(result.writable, false)
  assert.deepEqual(result.messages.map(m => m.text), ['Reviewed'])
  for (const hidden of ['private-', id, row.taskId, 'receipt']) assert.ok(!JSON.stringify({ rows, result }).includes(hidden))
  await assert.rejects(send(target.id), { status: 403, code: 'read_only' })
  assert.equal(agents.has(id), false)
  assert.deepEqual(prompts, [])
  phone.scopes.extendedSessions = false
  await assert.rejects(read(op), { status: 403 })
  phone.scopes.extendedSessions = true
  assigned[2].data.id = 'different-delivery'
  await assert.rejects(read(op), { status: 409 })
})

test('a selected archived goal stays tied to the chosen project, delivery and current privacy rules', async t => {
  const { service, read, services, view, id, assigned, memory, denied } = await assignedSession(t, true)
  services.workspaceRegistry.archivedSessionIds = [id]
  const project = (await service.choices()).projects[0].id
  const selected = (await service.choices(project, true)).sessions.find(s => s.archived)
  const scopes = { ...inspectOnly, extendedSessions: true, projects: [project], sessions: [selected.id] }
  const limited = { ...projectAccess, role: 'view', scopes }
  const workspaceId = (await view(undefined, limited)).workspaces[0].id
  const rows = (await read({ action: 'sessions', workspaceId }, limited)).sessions
  assert.equal(rows.length, 1)
  assert.ok(rows[0].archived && rows[0].readOnly)
  const op = { action: 'session', workspaceId, sessionId: rows[0].id }
  assert.equal((await read(op, limited)).messages[0].text, 'Reviewed')
  scopes.sessions = []
  await assert.rejects(read(op, limited), { status: 403 })
  scopes.sessions = [selected.id]
  denied.add(id)
  await assert.rejects(read(op, limited), { status: 409 })
  denied.clear()
  assigned[2].data.source.principal = 'foreign'
  await assert.rejects(read(op, limited), { status: 409 })
  delete assigned[2].data.source.principal
  t.mock.method(memory.files, 'observedRanges', () => [{ sessionId: id, start: 1, end: 2 }])
  await assert.rejects(read(op, limited), { status: 409 })
})

test('only a dispatch in its recorded project checkout can expose worktree history', async t => {
  const { ledger, phone, list, read, assigned, row, w, workspaces, header } = await assignedSession(t)
  phone.scopes.extendedSessions = true
  const tree = { path: join(w.path, '.agents', 'worktrees', 'task'), cleaned: true, decision: 'merged',
    managed: { created: header.createdAt, identity: 'identity' } }
  ledger.saveWorktree(row, tree)
  assigned.unshift({ type: 'workspace-root/change', seq: -1, data: { cwd: tree.path } })
  const target = (await list()).find(s => s.worktree)
  const open = () => read({ action: 'session', sessionId: target.id })
  assert.ok(!(await open()).writable)
  assigned[0].data.cwd = workspaces[1].path
  await assert.rejects(open(), { status: 409 })
  assigned[0].data.cwd = tree.path
  assigned.push({ type: 'workspace-root/change', seq: 12, data: { cwd: w.path } })
  await assert.rejects(open(), { status: 409 })
  assigned.pop()
  header.createdAt++
  assert.ok(!(await list()).some(s => s.worktree))
  header.createdAt--
  assigned[3].data.source.taskId = randomUUID()
  assert.ok(!(await list()).some(s => s.worktree))
})

test('sessions beyond the first 48 candidates use device-local cursors and preserve earlier handles', async t => {
  const { read, workspaces, session, agents, other, phone, view } = await desktopSession(t)
  for (let i = 0; i < 50; i++) {
    const id = 'private-host-session-' + i
    workspaces[0].sessionIds.push(id)
    agents.set(id, { id, session: { ...session, id } })
  }
  const first = await read({ action: 'sessions' })
  assert.equal(first.sessions.length, 48)
  assert.ok(first.next && !JSON.stringify(first).includes('private-host'))
  const next = { action: 'sessions', cursor: first.next }
  assert.deepEqual(parse('sessions', { workspaceId: other.id, cursor: first.next }), { ...next, workspaceId: other.id })
  await assert.rejects(read({ ...next, workspaceId: other.id }), { status: 409 })
  const second = { ...phone }
  const workspaceId = (await view(undefined, second)).workspaces[0].id
  await assert.rejects(read({ ...next, workspaceId }, second), { status: 409 })
  const page = await read(next)
  assert.equal(page.sessions.length, 3)
  assert.equal(page.next, undefined)
  assert.equal((await read({ action: 'session', sessionId: first.sessions[0].id })).title, 'Project discussion')
  await assert.rejects(read(next), { status: 409 })
})

test('cold conversation reads stay passive, and a resume cannot retarget the prompt or bypass revocation', async t => {
  const { agents, agent, list, read, events, session, services, send, prompts, denied } = await desktopSession(t)
  agents.delete(agent.id)
  let resumes = 0
  services.sessionQuery = { readSession: () => ({ session: session.header, events }) }
  services.sessionController.resolveAgent = id => {
    assert.equal(id, agent.id)
    agents.set(id, agent)
    if (++resumes === 1) denied.add(id)
    return { agent }
  }
  const [row] = await list()
  const page = await read({ action: 'session', sessionId: row.id })
  assert.equal(page.messages[0].text, 'original request')
  assert.equal(page.writable, true)
  assert.equal(resumes, 0)
  await assert.rejects(send(row.id), { status: 409 })
  assert.equal(prompts.length, 0)
  denied.clear()
  agents.delete(agent.id)
  assert.equal((await send(row.id)).status, 'accepted')
  assert.equal(resumes, 2)
  assert.equal(prompts[0].sessionId, agent.id)
})

test('desktop grants reject invalid, ambiguous or contradictory permission selections', () => {
  const id = 'a'.repeat(64)
  const selected = { ...inspectOnly, projects: [id], sessions: [id] }
  assert.equal(parseScopes(undefined, projectAccess), undefined)
  assert.deepEqual(permissions(projectAccess), { ...inspectOnly, cobot: true, fullAccess: false })
  const parsed = parseScopes(selected, projectAccess)
  selected.projects.length = 0
  assert.deepEqual(parsed.projects, [id])
  assert.deepEqual(parseScopes(selected, projectAccess).projects, [])
  for (const invalid of [null, [], {}, { ...inspectOnly, active: true }, { ...inspectOnly, sendSession: 'true' },
    { ...inspectOnly, projects: null }, { ...inspectOnly, projects: ['private-path'] }, { ...inspectOnly, sessions: [id, id] },
    { ...inspectOnly, projects: [], cobot: true }, { ...inspectOnly, sessions: [], cobot: true },
    { ...inspectOnly, sendCoBot: true }, { ...inspectOnly, cancelReply: true }, { ...inspectOnly, cancelTask: true },
    { ...inspectOnly, fullAccess: true }]) {
    assert.throws(() => parseScopes(invalid, projectAccess), { status: 400 })
  }
  for (const denied of [{ shareWorkspaces: false }, { shareSessions: false }, { shareStats: true }, { role: 'view' }])
    assert.throws(() => parseScopes({ ...selected, sendSession: true }, { ...projectAccess, ...denied }), { status: 400 })
  const scoped = { ...projectAccess, scopes: parseScopes({ ...selected, sendSession: true, fullAccess: true }, projectAccess) }
  assert.equal(permissions(scoped).sendSession, true)
  assert.deepEqual(permissions({ ...scoped, role: 'view' }), { ...inspectOnly, fullAccess: false })
})

test('project-only grant omits global text, streamed replies and cross-project tasks', async t => {
  const { service, user, stream, delta, view, write, task, ledger, workspaces, prompts } = fixture(t)
  const { projects } = await service.choices()
  assert.deepEqual(projects.map(row => row.name), ['A project', 'B project'])
  assert.ok(projects.every(row => /^[a-f0-9]{64}$/.test(row.id)))
  assert.ok(workspaces.every(w => !JSON.stringify(projects).includes(w.path)))
  user('private-cobot-message')
  stream()
  delta('private-draft')
  const job = task()
  ledger.update(ledger.projects(job.id).find(row => row.workspace === 'A')!, 'complete')
  const single = ledger.start('user', 1, randomUUID(), 6)
  const { row } = ledger.reserve(single.id, 'A', workspaces[0].path, 'single', 1)
  ledger.delivered(row, 'message', 'mail')
  const limited = { ...projectAccess, scopes: { ...inspectOnly, projects: [projects[0].id] } }
  const page = await view(undefined, limited)
  assert.deepEqual(page.workspaces.map(row => row.name), ['A project'])
  assert.deepEqual(page.messages, [])
  assert.equal(page.avatar, undefined)
  assert.equal(page.stats, undefined)
  assert.equal(page.replyId, undefined)
  assert.equal(page.running, false)
  assert.equal(page.draft, '')
  assert.equal(page.tasks.length, 1)
  assert.equal(page.tasks[0].title, 'A project')
  assert.equal(page.tasks[0].cancellable, false)
  assert.equal(page.tasks[0].summary, undefined)
  assert.deepEqual(page.tasks[0].workspaceIds, [page.workspaces[0].id])
  assert.doesNotMatch(JSON.stringify(page), /private-|B project/)
  assert.ok(projects.every(row => !JSON.stringify(page).includes(row.id)))
  delta('another private-message')
  assert.equal((await view(page.cursor, limited)).append, '')
  const unrestricted = await view()
  assert.equal(unrestricted.messages[0].text, 'private-cobot-message')
  for (const op of [{ action: 'send', text: 'chat' }, { action: 'cancelReply', replyId: unrestricted.replyId },
    { action: 'cancelTask', taskId: page.tasks[0].id }]) await assert.rejects(write(op, limited), { status: 403 })
  assert.equal(ledger.task(job.id).status, 'active')
  assert.equal(ledger.task(single.id).status, 'active')
  assert.deepEqual(prompts, [])
  const none = await view(undefined, { ...limited, scopes: { ...inspectOnly, projects: [] } })
  assert.deepEqual(none.workspaces, [])
  assert.deepEqual(none.tasks, [])
})

test('per-phone session selection filters enumeration and independently controls ordinary DSH chat', async t => {
  const { service, ask, reply, view, read, write, agent, agents, workspaces, session, prompts } = await desktopSession(t)
  const selected = (await service.choices()).projects[0]
  const { sessions } = await service.choices(selected.id)
  assert.equal(sessions.length, 1)
  assert.equal(sessions[0].title, 'Project discussion')
  assert.notEqual(sessions[0].id, agent.id)
  const other = 'extra-private-session'
  const otherSession = { ...session, id: other, header: { ...session.header, id: other } }
  agents.set(other, { id: other, session: otherSession, status: 'idle' })
  workspaces[0].sessionIds.unshift(other)
  assert.equal((await service.choices(selected.id)).sessions.length, 2)
  const scopes = { ...inspectOnly, projects: [selected.id], sessions: [sessions[0].id] }
  const limited = { ...projectAccess, scopes }
  const writer = { ...projectAccess, scopes: { ...scopes, sendSession: true } }
  const [project] = (await view(undefined, limited)).workspaces
  const list = (workspaceId, device) => read({ action: 'sessions', workspaceId }, device).then(r => r.sessions)
  const rows = await list(project.id, limited)
  assert.equal(rows.length, 1)
  const target = { workspaceId: project.id, sessionId: rows[0].id }
  assert.equal((await read({ action: 'session', ...target }, limited)).writable, false)
  await assert.rejects(write({ action: 'sendSession', ...target, text: 'continue' }, limited), { status: 403 })
  const [otherProject] = (await view(undefined, writer)).workspaces
  const [row] = await list(otherProject.id, writer)
  assert.notEqual(row.id, rows[0].id)
  const own = { workspaceId: otherProject.id, sessionId: row.id }
  assert.equal((await read({ action: 'session', ...own }, writer)).writable, true)
  await assert.rejects(read({ action: 'session', ...target }, writer), { status: 409 })
  await assert.rejects(write({ action: 'send', text: 'message' }, writer), { status: 403 })
  const op = { action: 'sendSession', ...own, text: 'continue' }
  assert.equal((await write(op, writer)).status, 'accepted')
  assert.equal(prompts[0].sessionId, agent.id)
  ask('another message')
  reply('another response')
  assert.equal((await list(otherProject.id, writer))[0].id, row.id)
  session.header.createdAt++
  await assert.rejects(read({ action: 'session', ...own }, writer), { status: 409 })
  await assert.rejects(write(op, writer), { status: 409 })
  assert.deepEqual(await list(otherProject.id, writer), [])
  assert.equal(prompts.length, 1)
})

test('CoBot sending does not grant task or reply cancellation and each cancellation can be approved separately', async t => {
  const { task, user, view, write, root, ledger } = fixture(t)
  const job = task()
  user('request')
  const phone = extra => ({ role: 'control', scopes: { ...inspectOnly, cobot: true, ...extra } })
  const writer = phone({ sendCoBot: true })
  const sending = await view(undefined, writer)
  assert.equal(sending.permissions.sendCoBot, true)
  assert.equal(sending.tasks[0].cancellable, false)
  assert.equal(sending.replyId, undefined)
  assert.equal((await write({ action: 'send', text: 'follow-up' }, writer)).status, 'accepted')
  const stopReply = phone({ cancelReply: true }), stopTask = phone({ cancelTask: true })
  const reply = { action: 'cancelReply', replyId: (await view(undefined, stopReply)).replyId }
  const cancel = { action: 'cancelTask', taskId: (await view(undefined, stopTask)).tasks[0].id }
  await assert.rejects(write(reply, writer), { status: 403 })
  await assert.rejects(write(cancel, writer), { status: 403 })
  await assert.rejects(write(reply, stopTask), { status: 403 })
  await assert.rejects(write(cancel, stopReply), { status: 403 })
  assert.equal((await write(reply, stopReply)).status, 'stopped')
  assert.equal(root.cancelled, 1)
  await write(cancel, stopTask)
  assert.equal(ledger.task(job.id).status, 'cancelled')
})

test('mobile prompts fail closed for unknown sandbox modes and full access requires explicit consent', async t => {
  const { services, prompts, write, view, list, read, send, phone } = await desktopSession(t)
  const [row] = await list()
  const op = { action: 'session', sessionId: row.id }
  const cobot = { action: 'send', text: 'chat' }
  const restricted = { ...inspectOnly, cobot: true, sendSession: true, sendCoBot: true }
  const full = { ...restricted, fullAccess: true }
  for (const mode of ['danger-full-access', 'read-only', 'unrecognized', undefined]) {
    services.sandboxPolicy.resolve = ({ session }) => ({ mode: session ? mode : 'workspace-write' })
    phone.scopes = mode === 'danger-full-access' ? restricted : full
    assert.equal((await read(op)).writable, false)
    assert.equal((await view(undefined, phone)).permissions.sendCoBot, false)
    await assert.rejects(send(row.id), { status: 403 })
    await assert.rejects(write(cobot, phone), { status: 403 })
  }
  services.sandboxPolicy = undefined
  await assert.rejects(write(cobot, phone), { status: 403 })
  await assert.rejects(send(row.id), { status: 403 })
  services.sandboxPolicy = { resolve: ({ session }) => ({ mode: session ? 'workspace-write' : 'danger-full-access' }) }
  phone.scopes = restricted
  await assert.rejects(write(cobot, phone), { status: 403 })
  await assert.rejects(send(row.id), { status: 403 })
  assert.deepEqual(prompts, [])
  phone.scopes = full
  assert.equal((await read(op)).writable, true)
  assert.equal((await view(undefined, phone)).permissions.sendCoBot, true)
  assert.equal((await send(row.id)).status, 'accepted')
  assert.equal((await write(cobot, phone)).status, 'accepted')
  assert.equal(prompts.length, 2)
})

test('a cold DSH prompt checks the saved sandbox before loading and the effective mode after loading', async t => {
  const { agents, agent, list, read, send, events, session, services, prompts, add, phone } = await desktopSession(t)
  agents.delete(agent.id)
  services.sessionQuery = { readSession: () => ({ session: session.header, events }) }
  let loads = 0
  services.sessionController.resolveAgent = id => {
    loads++
    agents.set(id, agent)
    return { agent }
  }
  services.sandboxPolicy.resolve = ({ session }) => ({
    mode: session?.id === agent.id ? 'danger-full-access' : 'workspace-write',
  })
  add('sandbox/mode', { mode: 'danger-full-access' })
  const [row] = await list()
  const op = { action: 'session', sessionId: row.id }
  assert.equal((await read(op)).writable, false)
  await assert.rejects(send(row.id), { status: 403 })
  assert.equal(loads, 0)
  add('sandbox/mode', { mode: 'workspace-write' })
  assert.equal((await read(op)).writable, true)
  await assert.rejects(send(row.id), { status: 403 })
  assert.equal(loads, 1)
  assert.deepEqual(prompts, [])
  assert.equal((await read(op)).writable, false)
  phone.scopes = { ...phone.scopes, fullAccess: true }
  assert.equal((await send(row.id)).status, 'accepted')
})

test('the desktop power policy follows active CoBot work without reading chat content', t => {
  const { service, root, task, ledger, agents } = fixture(t)
  assert.equal(service.running(), false)
  root.status = 'running'
  assert.equal(service.running(), true)
  root.status = 'idle'
  const projectTask = task()
  assert.ok(ledger.activeDispatches().length)
  assert.equal(service.running(), true)
  ledger.closeTask(projectTask.id, 'cancelled')
  assert.equal(service.running(), false)
  agents.delete(root.id)
  assert.equal(service.running(), false)
})
