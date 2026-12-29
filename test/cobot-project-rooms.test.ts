import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { Ledger } from '../src/cobot-ledger.ts'
import { CrewStore } from '../src/cobot-crew-store.ts'
import { projects } from '../src/cobot-projects.ts'
import type { Agent, Session } from '../src/host.ts'
import type { ProjectMemory } from '../src/service.ts'
import { directory, State } from '../src/state.ts'
import { tempDirectory } from './temp-directory.ts'

const signal = new AbortController().signal

function fixture(t: TestContext) {
  const state = new State(tempDirectory('task-rooms-'))
  t.after(() => state.close())
  const ledger = new Ledger(state)
  const root = { id: 'root', session: { id: 'root', header: { createdAt: 1 }, snapshotEvents: () => [] } } as unknown as Agent
  const workspace = { id: 'w', path: tempDirectory('task-workspace-'), title: 'Shared', sessionIds: [] as string[] }
  const registry = { get: () => workspace, list: () => [workspace] }
  const history = new Map<string, Session>()
  const trees = new Set<string>()
  const reads: string[] = []
  const memory = {
    state, settings: () => ({ workspaces: ['w'] }),
    ctx: { agents: new Map(), get: (name: string) => name === 'workspaceRegistry' ? registry : undefined },
    history: { session(id: string) { reads.push(id); return history.get(id) }, belongs: () => true },
    projects: { inspect: () => ({ id: 'project' }),
      linkedCheckout: (root: string, cwd: string) => root === workspace.path && trees.has(cwd) },
    files: { observedRanges: () => [] }, hidden: () => false,
  } as unknown as ProjectMemory
  const api = projects(memory, ledger, () => true)
  const bot = new CrewStore(state).saveBot({ name: 'Reviewer', workspaceIds: ['w'] }, ['w'])
  function assign(room: string) {
    const task = ledger.start('user', 1, 'request/' + room, 4, { session: root.session, room,
      ...(room !== 'cobot' && { botId: bot.id }) })
    const tree = { path: tempDirectory('room-checkout-'), baseCommit: 'a'.repeat(40), branch: room }
    const { row } = ledger.reserve(task.id, 'w', workspace.path, 'run', 1, undefined, undefined, tree)
    ledger.saveWorktree(row, tree)
    trees.add(tree.path)
    const { sessionId } = row
    workspace.sessionIds.push(sessionId)
    ledger.delivered(row, 'message', 'work')
    history.set(sessionId, {
      id: sessionId, header: { createdAt: 1, cwd: workspace.path }, inheritedEventCount: 0,
      snapshotEvents: () => [
        { seq: 0, type: 'workspace-root/change', data: { cwd: tree.path } },
        { seq: 1, type: 'user/message', data: { id: 'work',
          source: { kind: 'cobot', taskId: task.id }, content: [{ type: 'text', text: 'Assignment for ' + room }] } },
      ],
    })
    return { task, sessionId }
  }
  const manage = (action: string, args = {}) => api.manage(root, { action, ...args }, () => true, signal)
  return { state, ledger, api, assign, root, reads, manage }
}

test('parallel source assignments track activity across hosts, rooms and workspace aliases until the last stop', t => {
  const { state, ledger, root } = fixture(t)
  const otherState = new State(join(state.directory, '..'))
  t.after(() => otherState.close())
  const other = new Ledger(otherState)
  const path = tempDirectory('shared-source-')
  const task = (room: string) => ledger.start('user', 1, 'owner/' + room, 3, { session: root.session, room })
  const first = task('reviewer'), second = task('team')
  const start = () => ledger.reserve(first.id, 'w', path, 'pricing', 1, undefined, 'first')
  const { row } = start()
  const sibling = other.reserve(second.id, 'alias', path, 'discount', 1, undefined, 'second').row
  assert.notEqual(row.sessionId, sibling.sessionId)
  assert.equal(other.sourceBusy(path, sibling.sessionId), true)
  assert.equal(ledger.sourceBusy(path, row.sessionId), true)
  assert.equal(other.reserve(first.id, 'w', path, 'pricing', 1).row.sessionId, row.sessionId)
  assert.equal(ledger.task(first.id).remaining, 2)
  assert.equal(other.task(second.id).remaining, 2)
  ledger.delivered(row, 'message', 'm1', { owner: -1, language: 'en' })
  other.delivered(sibling, 'message', 'another')
  ledger.update(row, 'uncertain', true)
  assert.equal(start().fresh, false)
  assert.equal(other.sourceBusy(path, sibling.sessionId), true)
  ledger.update(row, 'complete', true)
  const completed = ledger.find(row.sessionId)!
  assert.equal(ledger.sourceBusy(path), true)
  assert.equal(other.sourceBusy(path, sibling.sessionId), false)
  assert.equal(ledger.continueWork(completed, undefined, 'm2', 2), true)
  assert.throws(() => other.continueWork(completed, undefined, 'm3', 2), /task_unavailable/)
  assert.throws(() => other.continueWork(other.find(row.sessionId)!, undefined, 'm3', 2), /still_running/)
  assert.equal(ledger.task(first.id).remaining, 1)
  assert.equal(state.get('cobotDelegations', { count: 0 }).count, 1)
  other.closeTask(second.id, 'cancelled')
  assert.equal(ledger.find(row.sessionId)?.status, 'queued')
  assert.equal(ledger.sourceBusy(path, row.sessionId), true)
  other.stop(sibling, true)
  assert.equal(ledger.sourceBusy(path, row.sessionId), false)

  const isolated = task('cobot')
  const base = { baseCommit: 'a'.repeat(40) }
  const tree = other.reserve(isolated.id, 'w', path, 'tree', 1, undefined, 'second', base).row
  assert.equal(other.sourceBusy(path, row.sessionId), false)
  other.saveWorktree(tree, { ...base, branch: 'review', path: tempDirectory('separate-') })
  other.delivered(tree, 'message', 'isolated')
  assert.equal(other.sourceBusy(path), true)
  ledger.update(row, 'complete')
  assert.equal(other.sourceBusy(path), false)
})

test('each task list is scoped before pagination and only the native workspace sidebar spans rooms', async t => {
  const { api, assign, ledger, reads, manage, root } = fixture(t)
  const bot = assign('reviewer')
  const group = assign('team')
  assert.equal(api.hasFollowUp(), false)
  const main = assign('cobot')
  for (let i = 0; i < 105; i++) ledger.start('user', i, 'private/' + i, 1, { session: root.session, room: 'elsewhere' })
  const ids = [main.sessionId, bot.sessionId, group.sessionId]
  for (const [room, { task, sessionId }] of [['cobot', main], ['reviewer', bot], ['team', group]] as const) {
    assert.deepEqual(api.tasks(true, room).map(row => row.id), [task.id])
    assert.deepEqual(api.activeDispatches(room).map(row => row.sessionId), [sessionId])
    assert.deepEqual(api.assignments(ids, room).sessionIds, [sessionId])
    assert.equal(await api.assignment(sessionId, room), 'Assignment for ' + room)
  }
  const list = await manage('list', { room: 'team' })
  assert.ok(list && 'tasks' in list)
  assert.deepEqual(list.tasks.map(task => task.id), [main.task.id])
  assert.equal(api.visibleTask(bot.task), undefined)
  assert.equal(await api.assignment(bot.sessionId), undefined)
  assert.equal(await api.assignment(group.sessionId, 'reviewer'), undefined)
  assert.deepEqual(reads, ids)
  assert.deepEqual(new Set(api.workspaceAssignments(ids).sessionIds), new Set(ids))
  assert.equal(await api.workspaceAssignment(bot.sessionId), 'Assignment for reviewer')
  assert.equal(ledger.watching().length, 3)
})

test('model task ids, project controls and planned integrations cannot cross a room boundary', async t => {
  const { api, assign, ledger, root, manage, state } = fixture(t)
  const { task, sessionId } = assign('team')
  const sibling = assign('reviewer')
  const request = { taskId: task.id, sessionId, room: 'team' }
  for (const action of ['cancel', 'delegate', 'finish', 'status', 'stop', 'resume', 'continue', 'pause', 'integrate'])
    await assert.rejects(manage(action, request), /task_unavailable/)
  await assert.rejects(api.results(root, task, () => true, signal), /task_unavailable/)
  await assert.rejects(api.cancel(task.id, assert.fail, 'reviewer'), /task_unavailable/)
  await assert.rejects(api.projectAction({ ...request, op: 'stopProject' }, signal), /task_unavailable/)
  await assert.rejects(api.projectAction({ ...request, op: 'review' }, signal, 'reviewer'), /task_unavailable/)
  const input = { sessionIds: [sessionId, sibling.sessionId], heads: ['a', 'b'] }
  await assert.rejects(api.integrate(root, input, () => true, signal, task, 'team'), /task_unavailable/)
  assert.equal(ledger.task(task.id).status, 'active')
  assert.equal(ledger.find(sessionId)?.status, 'queued')
  await assert.rejects(manage('plan', { text: 'Check ' + task.id }), /task_unavailable/)
  await assert.rejects(manage('plan', { ...request, text: '' }), /task_unavailable/)
  const unrelated = 'Review ticket 3d2b6979-c4c9-4f2f-abdf-bcb09f3c398f'
  await manage('plan', { text: unrelated })
  const saved = await manage('list')
  assert.ok(saved && 'plan' in saved && saved.plan === unrelated)
  writeFileSync(join(directory(state.directory, 'chat'), 'PLAN.md'), '- [ ] private ' + sessionId + '\n- [x] done')
  const list = await manage('list')
  assert.ok(list && 'plan' in list)
  assert.equal(list.plan, '- [x] done')
  assert.equal(api.hasFollowUp(), false)
  assert.equal(api.planned(task.id), false)
})
