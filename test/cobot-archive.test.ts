import { strict as assert } from 'node:assert'
import { test, type TestContext } from 'node:test'
import { join } from 'node:path'
import { writeFileSync } from 'node:fs'
import { createCoBotArchive } from '../src/cobot-archive.ts'
import { actionText, type TaskAction } from '../src/cobot-actions.ts'
import { Ledger, type Worktree } from '../src/cobot-ledger.ts'
import { taskMaintenance } from '../src/cobot-maintenance.ts'
import { CrewStore } from '../src/cobot-crew-store.ts'
import { projects } from '../src/cobot-projects.ts'
import type { ProjectMemory } from '../src/service.ts'
import type { HostEvent, Session } from '../src/host.ts'
import { directory, State } from '../src/state.ts'
import { tempDirectory } from './temp-directory.ts'

const day = 86_400_000
const signal = new AbortController().signal

function fixture(t: TestContext, options: {
  cold?: boolean; goal?: boolean; tree?: boolean; unreported?: boolean; room?: string; botId?: string
} = {}) {
  const state = new State(tempDirectory('archive-profile-'))
  t.after(() => state.close())
  const ledger = new Ledger(state)
  const root = { id: 'root', header: { createdAt: 1 }, inheritedEventCount: 0, snapshotEvents: () => [] }
  state.set('cobotSession', root.id)
  const botId = options.botId && new CrewStore(state).saveBot({ name: options.botId, workspaceIds: ['w'] }, ['w']).id
  const room = options.room === options.botId ? botId : options.room
  const task = ledger.start('user', 2, 'key', 4, { session: root, room, botId })
  const path = tempDirectory('archive-workspace-')
  const { row } = ledger.reserve(task.id, 'w', path, 'delegate', 1)
  const id = row.sessionId
  const workspace = { id: 'w', path, sessionIds: [id] }
  const events: HostEvent[] = []
  const append = (type: string, data: object) => {
    const event = { type, seq: events.length, data }
    events.push(event)
    return event
  }
  const tree: Worktree = { path: join(path, 'task'), baseCommit: 'commit', branch: 'dsh-test',
    managed: { created: 2, identity: 'test' } }
  if (options.tree) {
    ledger.saveWorktree(row, tree)
    append('workspace-root/change', { cwd: tree.path })
  }
  const goal = options.goal ? { id: 'work', phase: 'complete' } : undefined
  if (goal) append('goal/change', { operation: 'create', goal: { ...goal, phase: 'active' } })
  ledger.delivered(row, goal ? 'goal' : 'message', 'work', { owner: 2, language: 'zh' })
  const prompt = { id: 'work', source: goal ? { kind: 'goal', goalId: goal.id } : { kind: 'cobot', taskId: task.id } }
  const splice = { target: 'next-turn', start: 0, inserted: [prompt] }
  append('agent/inbox/spliced', splice)
  append('turn/start', {})
  append('agent/inbox/spliced', { ...splice, removedCount: 1, inserted: [] })
  append('user/message', prompt)
  if (goal) append('goal/change', { operation: 'complete', goal })
  const answer = append('assistant/message', { message: { content: [{ type: 'text', text: 'Complete.' }] } })
  append('turn/end', { reason: { kind: 'completed' } })
  ledger.update(row, 'complete', true)
  const report = ledger.reports()[0]
  if (!options.unreported) ledger.reported(report, report.revision, answer.seq)

  const header = { id, cwd: path, createdAt: 2 }
  const session = { id, header, inheritedEventCount: 0, get seq() { return events.length }, snapshotEvents: () => events }
  const target = { id, session, status: 'idle', inbox: { nextStep: [] as object[], nextTurn: [] as object[] } }
  const records: { header: Session['header'] & { id: string } }[] = [{ header }]
  const agents = new Map(options.cold ? [] : [[id, target]])
  const access = { allowed: true, erased: false, hidden: false, onProbe: () => {}, cwd: options.tree ? tree.path : path }
  const registry = {
    get: () => workspace, list: () => [workspace], pinnedSessionIds: [] as string[], archivedSessionIds: [] as string[],
    archiveSession: t.mock.fn(),
  }
  const status: Record<string, unknown> = {}
  const services = {
    workspaceRegistry: registry, goals: { get: () => goal },
    sessionQuery: { listSessions: async () => records },
    sessionController: {
      resolveAgent: t.mock.fn(),
      state: t.mock.fn(async () => {
        access.onProbe()
        const active = agents.has(id)
        return { active, running: false, queue: active ? [] : null, pendingInput: [], cursor: session.seq - 1, ...status }
      }),
    },
  }
  const memory = {
    state, ctx: { get: name => services[name], waterfall: async () => [],
      agents: { get: key => agents.get(key), list: () => [...agents.values()] },
      workingDirectory: { get: () => access.cwd } },
    settings: () => ({ workspaces: access.hidden ? [] : ['w'] }),
    permits: () => access.allowed, permissions: () => access.allowed, writable: () => access.allowed, hidden: () => access.erased,
    history: { session: t.mock.fn(async () => session) },
  } as unknown as ProjectMemory
  const api = projects(memory, ledger, () => true)
  const archive = createCoBotArchive(memory, ledger, api.permitted)
  const notify = t.mock.fn()
  const maintenance = taskMaintenance(memory, ledger, api, notify)
  t.after(() => maintenance.close())
  const poll = () => maintenance.poll(root, () => true)
  const clean = () => maintenance.clean(root, task.id, () => true)
  return { task, id, root, tree, row, target, ledger, state, services, agents, append, records, workspace, registry,
    access, status, answer, report, goal, archive, maintenance, poll, clean, api, notify, memory, splice }
}

test('cleanup rechecks owner, exact receipt, permissions, idle queues and agent after every async probe', async t => {
  const { id, target, row, workspace, archive, status, registry, access, ledger, report, answer, append } =
    fixture(t, { unreported: true })
  assert.equal(archive.current(id), false)
  assert.equal(await archive.eligible('unknown'), false)
  assert.equal(await archive.eligible(id), false)
  ledger.reported(report, report.revision, answer.seq)
  assert.equal(await archive.eligible(id), true)
  assert.equal(archive.current(id), true)
  archive.reset()
  assert.equal(archive.current(id), false)
  for (const patch of [{ running: true }, { pendingInput: ['approval'] }, { queue: ['prompt'] }, { cursor: 0 }]) {
    Object.assign(status, patch)
    assert.equal(await archive.eligible(id), false)
    delete status[Object.keys(patch)[0]]
  }
  for (const list of [registry.archivedSessionIds, registry.pinnedSessionIds, target.inbox.nextTurn, target.inbox.nextStep]) {
    list.push(id)
    assert.equal(await archive.eligible(id), false)
    list.pop()
  }
  for (const key of ['hidden', 'erased'] as const) {
    access[key] = true
    assert.equal(await archive.eligible(id), false)
    access[key] = false
  }
  workspace.sessionIds = []
  assert.equal(await archive.eligible(id), false)
  workspace.sessionIds.push(id)
  access.onProbe = () => { access.allowed = false }
  assert.equal(await archive.eligible(id), false)
  access.allowed = true
  access.onProbe = () => {}
  ledger.closeTask(row.taskId, 'ended')
  assert.equal(await archive.eligible(id), true)
  append('user/message', { source: { kind: 'user' } })
  assert.equal(archive.current(id), false)
  assert.equal(await archive.eligible(id), false)
})

test('cold assignments are checked without resuming the host, including child sessions and removed manual input', async t => {
  const { id, archive, clean, append, records, registry, services, splice, agents, target } = fixture(t, { cold: true })
  assert.equal(await archive.eligible(id), true)
  records.push({ header: { id: 'fork', parentSession: id, createdAt: 3 } })
  assert.equal(await archive.eligible(id), false)
  assert.deepEqual(await clean(), { archived: false, worktrees: 0, branches: 0, reason: 'child_session' })
  records.pop()
  append('agent/inbox/spliced', splice)
  assert.equal(await archive.eligible(id), false)
  assert.deepEqual(await clean(), { archived: false, worktrees: 0, branches: 0 })
  append('agent/inbox/spliced', { ...splice, removedCount: 1, inserted: [], outcome: 'canceled' })
  assert.equal(await archive.eligible(id), true)
  agents.set(id, target)
  assert.equal(archive.current(id), true)
  append('agent/inbox/spliced', { ...splice, inserted: [{ id: 'owner', source: { kind: 'user' } }] })
  append('agent/inbox/spliced', { ...splice, removedCount: 1, inserted: [], outcome: 'canceled' })
  assert.equal(await archive.eligible(id), false)
  assert.equal(services.sessionController.resolveAgent.mock.callCount(), 0)
  assert.equal(registry.archiveSession.mock.callCount(), 0)
})

test('only completed goals qualify and a task must be free of unfinished plans', async t => {
  const { goal, task, archive, id, api, state, maintenance, ledger, clean, root } = fixture(t, { goal: true })
  assert.equal(await archive.eligible(id), true)
  goal!.phase = 'paused'
  assert.equal(archive.current(id), false)
  goal!.phase = 'complete'
  const plan = join(directory(state.directory, 'chat'), 'PLAN.md')
  for (const text of ['Review results', '- [ ] ' + task.id]) {
    writeFileSync(plan, text)
    assert.equal(maintenance.canCleanup(task.id), false)
    assert.equal((await clean()).archived, false)
    assert.equal(ledger.task(task.id).status, 'active')
  }
  writeFileSync(plan, '- [x] ' + task.id)
  assert.equal(api.planned(task.id), false)
  assert.equal(maintenance.canCleanup(task.id), true)
  assert.equal((await maintenance.clean({ ...root, id: 'other' }, task.id, () => true)).archived, false)
  ledger.closeTask(task.id, 'cancelled')
  assert.equal((await clean()).archived, false)
  assert.equal(ledger.retention(task.id)?.due, null)
})

test('seven days from the final receipt, archive idle assignments but preserve history and stop after restoration', async t => {
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const { ledger, root, id, task, poll, registry, maintenance, state, memory, services } = fixture(t, { cold: true })
  assert.equal(ledger.retention(task.id)?.due, now + 7 * day)
  now += 7 * day - 1
  await poll()
  assert.equal(services.sessionController.state.mock.callCount(), 0)
  now++
  await poll()
  assert.equal(ledger.task(task.id).status, 'ended')
  assert.equal(ledger.retention(task.id)?.archived, now)
  assert.equal(state.get('cobotArchiveRevision', 0), 1)
  assert.deepEqual([...ledger.taskList(false)], [])
  assert.equal([...ledger.archiveList()][0].id, task.id)
  assert.deepEqual(await maintenance.archived([id, 'ordinary'], signal), [id])
  state.set('cobotSession', 'other')
  assert.deepEqual(await maintenance.archived([id], signal), [])
  state.set('cobotSession', root.id)
  assert.equal(memory.history.session.mock.callCount(), 1)
  assert.equal(registry.archiveSession.mock.callCount(), 0)
  assert.equal(ledger.projects(task.id).length, 1)
  assert.deepEqual(maintenance.restore(root, task.id), { restored: true })
  assert.equal(state.get('cobotArchiveRevision', 0), 2)
  now += 31 * day
  await poll()
  assert.equal(ledger.nextCleanup(), undefined)
  assert.deepEqual(await maintenance.archived([id], signal), [])
  assert.equal([...ledger.taskList(false)][0].id, task.id)
})

test('protected assignments remain visible, retry the next day, and return to the sidebar on owner takeover', async t => {
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const { ledger, task, status, poll, append, maintenance, id } = fixture(t)
  now += 7 * day
  status.pendingInput = ['question']
  await poll()
  assert.equal(ledger.retention(task.id)?.retained, 1)
  assert.equal(ledger.retention(task.id)?.due, now + day)
  delete status.pendingInput
  now += day - 1
  await poll()
  assert.deepEqual(await maintenance.archived([id], signal), [])
  now++
  await poll()
  assert.deepEqual(await maintenance.archived([id], signal), [id])
  const input = append('user/message', { source: { kind: 'user' } })
  assert.deepEqual(await maintenance.archived([id], signal), [])
  maintenance.onEvent(ledger.find(id)!, input)
  assert.equal(ledger.retention(task.id)?.archived, null)
  assert.equal(ledger.retention(task.id)?.due, null)
  assert.equal([...ledger.taskList(false)][0].id, task.id)
})

test('cleanup receipts distinguish partial removal from task archival', () => {
  const change: TaskAction = { action: 'cleanup', taskId: 'task', source: 'panel', status: 'retained',
    archived: false, worktrees: 1, branches: 0 }
  assert.match(actionText(change, true), /任务未归档.*已回收 1 个工作树和 0 个临时分支/)
  assert.match(actionText(change, false), /not archived.*Removed 1 worktree and 0 temporary branches/)
  const done = { ...change, archived: true, status: 'archived', branches: 1 }
  assert.match(actionText(done, true), /任务已归档.*已回收 1 个工作树和 1 个临时分支/)
  assert.match(actionText(done, false), /Task archived.*Removed 1 worktree and 1 temporary branch\./)
})

test('worktree cleanup requires an unchanged Git preflight and a successful, separately checked removal', async t => {
  const { id, tree, api, ledger, task, clean, row, maintenance, agents, target } = fixture(t, { tree: true })
  const info = { head: tree.baseCommit, sourceDirty: true, canClean: true }
  const inspect = t.mock.method(api, 'projectAction', async () => info)
  const reclaim = t.mock.method(api, 'reclaim', async (_row, _signal, valid) => {
    assert.ok(valid())
    ledger.saveWorktree(row, { ...tree, cleaned: true, branchRemoved: true })
    return { cleaned: true, branchRemoved: true }
  })
  assert.equal((await clean()).archived, false)
  info.sourceDirty = false
  info.head = 'unreviewed'
  assert.equal((await clean()).archived, false)
  assert.equal(reclaim.mock.callCount(), 0)
  assert.equal(ledger.task(task.id).status, 'active')
  info.head = tree.baseCommit
  const header = { ...target.session.header, id: 'fork', parentSession: id }
  inspect.mock.mockImplementationOnce(async () => {
    agents.set(header.id, { ...target, id: header.id, session: { ...target.session, id: header.id, header } })
    return info
  })
  assert.deepEqual(await clean(), { archived: false, worktrees: 0, branches: 0, reason: 'child_session' })
  assert.equal(reclaim.mock.callCount(), 0)
  agents.delete(header.id)
  assert.equal(ledger.find(id)?.pending, 1)
  assert.deepEqual(await clean(), { archived: true, worktrees: 1, branches: 1 })
  assert.equal(ledger.find(id)?.pending, 0)
  assert.equal(reclaim.mock.callCount(), 1)
  assert.deepEqual(await maintenance.archived([id], signal), [id])
})

test('protected branches stay in place for active schedules and inherited cold checkouts', async t => {
  const { id, archive, records, row, tree, memory, services, task, ledger, clean } = fixture(t, { tree: true })
  const originalDeadline = ledger.retention(task.id)?.due
  const activity = [{ kind: 'schedule' }]
  memory.ctx.waterfall = undefined
  assert.equal(await archive.eligible(id), false)
  memory.ctx.waterfall = async () => activity
  assert.equal((await clean()).archived, false)
  assert.equal(ledger.retention(task.id)?.due, originalDeadline)
  activity.pop()
  records.push({ header: { id: 'other', createdAt: 3, cwd: row.path } })
  assert.equal(await archive.eligible(id), false)
  const release = t.mock.fn()
  const values = { workingDirectory: row.path, worktree: [{ worktree: { path: tree.path } }] }
  services.sessionQuery.observeSession = async () => ({ projections: { values }, [Symbol.dispose]: release })
  assert.deepEqual(await clean(), { archived: false, worktrees: 0, branches: 0 })
  values.worktree.length = 0
  values.workingDirectory = join(tree.path, 'subdir')
  assert.equal(await archive.eligible(id), false)
  values.workingDirectory = row.path
  assert.equal(await archive.eligible(id), true)
  assert.equal(release.mock.callCount(), 3)
})

test('decline cleanup for a pending item, an incomplete sibling, a concurrent claim or a stale owner', async t => {
  const { state, task, ledger, maintenance, clean, row, root, access } = fixture(t)
  const insert = state.db.prepare('INSERT OR REPLACE INTO cobot_items VALUES(?,?,NULL,0,NULL)')
  for (const stage of ['proposed', 'following']) {
    insert.run(task.id, stage)
    assert.equal((await clean()).archived, false)
  }
  insert.run(task.id, 'approved')
  assert.equal(maintenance.canCleanup(task.id), true)
  access.onProbe = () => { access.allowed = false }
  const pending = clean()
  assert.throws(() => maintenance.clean(root, task.id, () => true), /still_running/)
  assert.equal((await pending).archived, false)
  access.allowed = true
  ledger.reserve(task.id, row.workspace, row.path, 'more', 1)
  assert.equal((await clean()).archived, false)
  assert.equal(ledger.task(task.id).status, 'active')
  assert.equal(ledger.retention(task.id)?.archived, null)
})

const privateRoom = { room: 'reviewer', botId: 'reviewer' }

test('delivery hides only the finished session, keeping its task, checkout, branch and history available', async t => {
  const { ledger, task, root, id, row, tree, maintenance, registry, state, notify, api, memory } =
    fixture(t, { ...privateRoom, tree: true, cold: true })
  ledger.saveWorktree(row, { ...tree, integration: { sessionIds: ['first', 'second'], outcome: 'passed' } })
  ledger.closeTask(task.id, 'ended')
  const prior = ledger.retention(task.id)
  const checkout = ledger.worktree(id)
  t.mock.method(api, 'projectAction', () => assert.fail('No Git operations on delivery'))
  t.mock.method(api, 'reclaim', () => assert.fail('No branch or worktree disposal on delivery'))
  assert.deepEqual(await maintenance.archiveSessions(root, task.id, () => true), { archivedSessions: 1 })
  assert.equal(maintenance.archivedSessions(task.id), 1)
  assert.deepEqual(await maintenance.archived([id, 'unrelated'], signal), [id])
  assert.equal(memory.history.session.mock.callCount(), 1)
  assert.equal(registry.archiveSession.mock.callCount(), 0)
  assert.deepEqual(ledger.worktree(id), checkout)
  assert.deepEqual(ledger.retention(task.id), prior)
  assert.deepEqual([...ledger.taskList(false, ledger.taskRoom(task.id)!)].map(t => t.id), [task.id])
  assert.deepEqual([...ledger.archiveList(ledger.taskRoom(task.id)!)], [])
  assert.equal(state.get('cobotArchiveRevision', 0), 1)
  assert.equal(notify.mock.callCount(), 1)
  const reopened = taskMaintenance(memory, ledger, api, notify)
  assert.deepEqual(await reopened.archived([id], signal), [id])
  assert.throws(() => reopened.restoreSessions({ ...root, id: 'other' }, task.id), /task_unavailable/)
  assert.deepEqual(reopened.restoreSessions(root, task.id), { restoredSessions: 1 })
  assert.equal(maintenance.archivedSessions(task.id), 0)
  assert.deepEqual(await maintenance.archived([id], signal), [])
  assert.deepEqual(ledger.retention(task.id), prior)
  assert.equal(state.get('cobotArchiveRevision', 0), 2)
  assert.equal(notify.mock.callCount(), 2)
  await reopened.close()
})

test('a completed subagent is compatible with hiding its parent, unlike a fork, running team or shared checkout', async t => {
  const { task, root, id, target, maintenance, records, ledger, agents, tree, memory, archive, clean } =
    fixture(t, { ...privateRoom, tree: true })
  ledger.closeTask(task.id, 'ended')
  const run = () => maintenance.archiveSessions(root, task.id, () => true)
  const child = { id: 'child', origin: 'subagent', parentSession: id, createdAt: 4, cwd: tree.path }
  const worker = { ...target, id: child.id, session: { ...target.session, id: child.id, header: child }, status: 'running' }
  records.push({ header: child })
  agents.set(child.id, worker)
  assert.deepEqual(await run(), { archivedSessions: 0 })
  worker.status = 'idle'
  memory.ctx.waterfall = async () => [{ kind: 'subagent' }]
  assert.deepEqual(await run(), { archivedSessions: 0 })
  memory.ctx.waterfall = async () => []
  records.push({ header: { id: 'fork', parentSession: id, createdAt: 5 } })
  assert.deepEqual(await run(), { archivedSessions: 0 })
  records.pop()
  records.push({ header: { id: 'outside', cwd: tree.path, createdAt: 6 } })
  assert.deepEqual(await run(), { archivedSessions: 0 })
  records.pop()
  assert.deepEqual(await run(), { archivedSessions: 1 })
  assert.deepEqual(await maintenance.archived([id], signal), [id])
  assert.equal(await archive.eligible(id), false, 'Full resource cleanup still protects child sessions')
  const blocked = { archived: false, worktrees: 0, branches: 0, reason: 'child_session' }
  records.pop()
  assert.deepEqual(await clean(), blocked, 'A loaded child need not be listed on disk yet')
  agents.delete(child.id)
  records.push({ header: child })
  assert.deepEqual(await clean(), blocked, 'A completed subagent still owns a transcript after unloading')
  assert.deepEqual(await maintenance.archived([id], signal), [id])
})

test('session archival requires an owner-bound private room, delivered receipts, idle workers and current grants', async t => {
  for (const opts of [{}, { room: 'group', botId: 'reviewer' }]) {
    const { task, root, ledger, maintenance } = fixture(t, opts)
    ledger.closeTask(task.id, 'ended')
    await assert.rejects(maintenance.archiveSessions(root, task.id, () => true), /task_unavailable/)
  }
  const { root, ledger, task, maintenance, access, target, status, id, registry, row, splice, append, state } =
    fixture(t, privateRoom)
  const run = () => maintenance.archiveSessions(root, task.id, () => true)
  await assert.rejects(run(), /task_unavailable/, 'Receipt is pending')
  ledger.acknowledge(ledger.find(id)!)
  await assert.rejects(maintenance.archiveSessions({ ...root, header: { createdAt: 0 } }, task.id, () => true), /task_unavailable/)
  await assert.rejects(maintenance.archiveSessions(root, task.id, () => true, AbortSignal.abort()), /task_unavailable/)
  access.onProbe = () => { access.allowed = false }
  await assert.rejects(run(), /task_unavailable/)
  access.allowed = true
  access.onProbe = () => {}
  registry.pinnedSessionIds.push(id)
  assert.deepEqual(await run(), { archivedSessions: 0 })
  registry.pinnedSessionIds.pop()
  status.pendingInput = ['approval']
  assert.deepEqual(await run(), { archivedSessions: 0 })
  delete status.pendingInput
  target.status = 'running'
  assert.deepEqual(await run(), { archivedSessions: 0 })
  target.status = 'idle'
  append('agent/inbox/spliced', { ...splice, inserted: [{ id: 'owner', source: { kind: 'user' } }] })
  append('agent/inbox/spliced', { ...splice, removedCount: 1, inserted: [] })
  assert.deepEqual(await run(), { archivedSessions: 0 })
  assert.equal(state.get('cobotArchiveRevision', 0), 0)
  assert.equal(ledger.task(task.id).status, 'active')
  ledger.reserve(task.id, row.workspace, row.path, 'more', 1)
  await assert.rejects(run(), /task_unavailable/)
})

test('a user takeover restores an individually hidden session even after its parent task ended', async t => {
  const { root, ledger, task, maintenance, id, registry, append, status, state, access } = fixture(t, privateRoom)
  ledger.closeTask(task.id, 'ended')
  const op = maintenance.archiveSessions(root, task.id, () => true)
  await assert.rejects(maintenance.archiveSessions(root, task.id, () => true), /still_running/)
  assert.throws(() => maintenance.restoreSessions(root, task.id), /still_running/)
  assert.throws(() => maintenance.clean(root, task.id, () => true), /still_running/)
  assert.deepEqual(await op, { archivedSessions: 1 })
  registry.pinnedSessionIds.push(id)
  assert.deepEqual(await maintenance.archived([id], signal), [])
  registry.pinnedSessionIds.pop()
  access.erased = true
  assert.deepEqual(await maintenance.archived([id], signal), [])
  access.erased = false
  status.pendingInput = ['question']
  assert.deepEqual(await maintenance.archived([id], signal), [])
  delete status.pendingInput
  assert.deepEqual(await maintenance.archived([id], signal), [id])
  const input = append('user/message', { source: { kind: 'user' } })
  assert.deepEqual(await maintenance.archived([id], signal), [])
  maintenance.onEvent(ledger.find(id)!, input)
  assert.equal(maintenance.archivedSessions(task.id), 0)
  assert.equal(ledger.task(task.id).status, 'ended')
  assert.equal(state.get('cobotArchiveRevision', 0), 2)
})

test('a pinned session remains visible while an independently managed sibling is archived and restored', async t => {
  const { root, ledger, task, maintenance, id, row, records, agents, target, registry, workspace, answer } =
    fixture(t, privateRoom)
  const { row: other } = ledger.reserve(task.id, row.workspace, row.path, 'another', 1)
  ledger.delivered(other, 'message', 'second', { owner: 2, language: 'zh' })
  ledger.update(other, 'complete', true)
  const report = ledger.reports().find(r => r.sessionId === other.sessionId)!
  ledger.reported(report, report.revision, answer.seq)
  const header = { ...target.session.header, id: other.sessionId }
  const events = target.session.snapshotEvents().map(e =>
    e.type === 'user/message' ? { ...e, data: { ...e.data, id: 'second' } } : e)
  const session = { ...target.session, header, id: other.sessionId, snapshotEvents: () => events }
  agents.set(other.sessionId, { ...target, id: other.sessionId, session })
  records.push({ header })
  workspace.sessionIds.push(other.sessionId)
  registry.pinnedSessionIds.push(id)
  ledger.closeTask(task.id, 'ended')
  assert.deepEqual(await maintenance.archiveSessions(root, task.id, () => true), { archivedSessions: 1 })
  assert.deepEqual(await maintenance.archived(workspace.sessionIds, signal), [other.sessionId])
  assert.deepEqual(maintenance.restoreSessions(root, task.id), { restoredSessions: 1 })
  assert.deepEqual(await maintenance.archived(workspace.sessionIds, signal), [])
  registry.pinnedSessionIds.pop()
  assert.deepEqual(await maintenance.archiveSessions(root, task.id, () => true), { archivedSessions: 2 })
  maintenance.onEvent(ledger.find(id)!, { type: 'turn/start', data: {}, seq: 9 })
  assert.deepEqual(await maintenance.archived(workspace.sessionIds, signal), [other.sessionId])
})
