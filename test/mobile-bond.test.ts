import { strict as assert } from 'node:assert'
import { randomUUID } from 'node:crypto'
import { readdirSync } from 'node:fs'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { Ledger } from '../src/bond-ledger.ts'
import { registerBond } from '../src/bond.ts'
import { check } from '../src/mobile/contracts.ts'
import { MobileService } from '../src/mobile/service.ts'
import { ProjectMemory } from '../src/service.ts'
import { tempDirectory } from './temp-directory.ts'

function fixture(t: TestContext) {
  const log = []
  const listeners = new Map()
  const readonly = new Set()
  const denied = new Set()
  const agents = new Map()
  const prompts = []
  const workspaces = ['A', 'B'].map(id => ({ id, title: id + ' project', path: tempDirectory(id), sessionIds: [] }))
  const services = {
    agentPresets: { presetForSession: () => 'memory-bond' },
    sessionController: { prompt(input) { prompts.push(input); return { accepted: true } } },
    remoteAccess: { allows: ({ id }) => !denied.has(id) },
    sandboxPolicy: { resolve: ({ session }) => ({ mode: readonly.has(session?.id) ? 'read-only' : 'standard' }) },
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
  memory.state.set('bondSession', root.id)
  const bond = memory.bond = registerBond(ctx, memory)
  const service = new MobileService(bond, memory)
  const ledger = new Ledger(memory.state)
  const device = {}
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
    readonly, denied, agents, workspaces, task, device }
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
  memory.state.set('bondConnectors', { github })
  const connected = service.binding()
  assert.deepEqual(connected.apps, ['github'])
  assert.notEqual(connected.version, initial.version)
  memory.state.set('bondConnectors', { github: { ...github, write: randomUUID() } })
  const expanded = service.binding()
  assert.notEqual(expanded.version, connected.version)
  memory.state.set('erasure:global', 1)
  const forgotten = service.binding()
  assert.notEqual(forgotten.version, expanded.version)
  agents.set(root.id, { ...root, session: { ...root.session } })
  assert.notEqual(service.binding().version, forgotten.version)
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
  event('plugin:memory-bond/notification', { keys: [], workspaces: [], text: 'private-notice' })
  stream()
  delta('reply')
  const first = await view()
  assert.equal(first.messages.length, 24)
  assert.deepEqual(first.messages.at(-1), { role: 'assistant', text: 'password=[REDACTED]' })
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
  await assert.rejects(write(first, {}), { status: 409 })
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
  const { task, view, write, denied, readonly, workspaces, ledger, agents } = fixture(t)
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
  assert.equal((await write(op)).status, 'stopping')
  assert.equal(ledger.task(job.id).status, 'cancelled')
  await assert.rejects(write(op), { status: 409 })
})
