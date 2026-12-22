import { strict as assert } from 'node:assert'
import { test, type TestContext } from 'node:test'
import { join } from 'node:path'
import { writeFileSync } from 'node:fs'
import { createBondArchive } from '../src/bond-archive.ts'
import { Ledger, type Worktree } from '../src/bond-ledger.ts'
import { taskMaintenance } from '../src/bond-maintenance.ts'
import { projects } from '../src/bond-projects.ts'
import type { ProjectMemory } from '../src/service.ts'
import type { HostEvent, Session } from '../src/host.ts'
import { directory, State } from '../src/state.ts'
import { tempDirectory } from './temp-directory.ts'

const day = 86_400_000
const signal = new AbortController().signal

function fixture(t: TestContext, options: { cold?: boolean; goal?: boolean; tree?: boolean; unreported?: boolean } = {}) {
  const state = new State(tempDirectory('archive-profile-'))
  t.after(() => state.close())
  const ledger = new Ledger(state)
  const root = { id: 'root', header: { createdAt: 1 }, inheritedEventCount: 0, snapshotEvents: () => [] }
  state.set('bondSession', root.id)
  const task = ledger.start('user', 2, 'key', 4, { session: root })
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
  const prompt = { id: 'work', source: goal ? { kind: 'goal', goalId: goal.id } : { kind: 'bond', taskId: task.id } }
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
    permits: () => access.allowed, permissions: () => access.allowed, hidden: () => access.erased,
    history: { session: t.mock.fn(async () => session) },
  } as unknown as ProjectMemory
  const api = projects(memory, ledger, () => true)
  const archive = createBondArchive(memory, ledger, api.permitted)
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
  const { id, archive, append, records, registry, services, splice, agents, target } = fixture(t, { cold: true })
  assert.equal(await archive.eligible(id), true)
  records.push({ header: { id: 'fork', parentSession: id, createdAt: 3 } })
  assert.equal(await archive.eligible(id), false)
  records.pop()
  append('agent/inbox/spliced', splice)
  assert.equal(await archive.eligible(id), false)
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
  assert.equal(state.get('bondArchiveRevision', 0), 1)
  assert.deepEqual([...ledger.taskList(false)], [])
  assert.equal([...ledger.archiveList()][0].id, task.id)
  assert.deepEqual(await maintenance.archived([id, 'ordinary'], signal), [id])
  state.set('bondSession', 'other')
  assert.deepEqual(await maintenance.archived([id], signal), [])
  state.set('bondSession', root.id)
  assert.equal(memory.history.session.mock.callCount(), 1)
  assert.equal(registry.archiveSession.mock.callCount(), 0)
  assert.equal(ledger.projects(task.id).length, 1)
  assert.deepEqual(maintenance.restore(root, task.id), { restored: true })
  assert.equal(state.get('bondArchiveRevision', 0), 2)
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

test('worktree cleanup requires an unchanged Git preflight and a successful, separately checked removal', async t => {
  const { id, tree, api, ledger, task, clean, row, maintenance } = fixture(t, { tree: true })
  const info = { head: tree.baseCommit, sourceDirty: true, canClean: true }
  t.mock.method(api, 'projectAction', async () => info)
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
  assert.equal(await archive.eligible(id), false)
  values.worktree.length = 0
  values.workingDirectory = join(tree.path, 'subdir')
  assert.equal(await archive.eligible(id), false)
  values.workingDirectory = row.path
  assert.equal(await archive.eligible(id), true)
  assert.equal(release.mock.callCount(), 3)
})

test('decline cleanup for a pending item, an incomplete sibling, a concurrent claim or a stale owner', async t => {
  const { state, task, ledger, maintenance, clean, row, root, access } = fixture(t)
  const insert = state.db.prepare('INSERT OR REPLACE INTO bond_items VALUES(?,?,NULL,0,NULL)')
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
