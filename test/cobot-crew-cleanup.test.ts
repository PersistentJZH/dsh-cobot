import { strict as assert } from 'node:assert'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { crewProjectCleanup } from '../src/cobot-crew-cleanup.ts'
import { crewSessions } from '../src/cobot-crew-sessions.ts'
import { CrewStore } from '../src/cobot-crew-store.ts'
import { Ledger } from '../src/cobot-ledger.ts'
import { projects } from '../src/cobot-projects.ts'
import { worktreeIdentity } from '../src/cobot-worktrees.ts'
import type { Agent, Host, HostEvent } from '../src/host.ts'
import { ProjectMemory } from '../src/service.ts'
import { tempDirectory } from './temp-directory.ts'

function fixture(t: TestContext, checkout = false) {
  const source = tempDirectory('crew-source-')
  const workspace = { id: 'workspace', path: source, sessionIds: [] as string[] }
  const agents = new Map<string, Agent>()
  const records: {header: { id: string; createdAt: number; cwd: string; parentSession?: string }}[] = []
  const root = { id: 'root', header: { createdAt: 1 }, inheritedEventCount: 0, snapshotEvents: () => [] }
  agents.set(root.id, { id: root.id, session: root })
  const access = { workspace: true, leased: true }
  const registry = {
    list: () => [workspace], get: () => workspace, pinnedSessionIds: [] as string[], archivedSessionIds: [],
    deleteSession: t.mock.fn(async (id: string) => [id]),
  }
  const services = {
    workspaceRegistry: registry,
    sessionQuery: { listSessions: async () => records,
      readSession: async sid => sid === id ? { session: header, events } : undefined },
    sessionController: { state: async ({ sessionId }) => ({ active: agents.has(sessionId), running: false,
      queue: agents.has(sessionId) ? [] : null, pendingInput: [], cursor: events.length - 1 }) },
    sessionPersistence: { capabilities: () => ({ delete: true }) },
    remoteAccess: { allows: ({ kind }) => kind !== 'workspace' || access.workspace },
    sandboxPolicy: { resolve: () => ({ mode: 'danger-full-access' }) },
    subprocess: {
      resolveExecutable: (name: string) => name,
      spawn({ argv: [cmd, ...args], cwd, env, stdio }) {
        assert.equal(cmd, 'git')
        const { status, stdout } = spawnSync(cmd, args, { cwd, encoding: 'utf8', env: { ...process.env, ...env },
          input: stdio.stdin?.data })
        return { done: { exitCode: status }, collected: { stdout: { readFrom: () => ({ text: stdout, lossy: false }) } },
          terminate() {}, waitForExit() {} }
      },
    },
  }
  const ctx = { agents: { get: id => agents.get(id), list: () => [...agents.values()] },
    get: key => services[key], waterfall: async () => [],
    workingDirectory: { get: session => session.snapshotEvents().find(e => e.type === 'workspace-root/change')?.data.cwd ??
      session.header.cwd ?? source } } as unknown as Host
  const memory = new ProjectMemory(ctx, tempDirectory('cleanup-'), async () => ({ text: 'ok' }))
  t.after(() => memory.close())
  const { state } = memory
  state.set('cobotSession', root.id)
  const store = new CrewStore(state)
  const room = store.saveBot({ name: 'Developer', workspaceIds: [workspace.id] }, [workspace.id]).id
  const ledger = new Ledger(state)
  const task = ledger.start('user', 1, 'crew/work', 1, { session: root, room, botId: room })
  const { row } = ledger.reserve(task.id, workspace.id, source, 'work', 1)
  const id = row.sessionId
  const events: HostEvent[] = []
  function add(type: string, data: object) { events.push({ type, seq: events.length, data }) }
  const path = join(source, '.agents', 'worktrees', 'dev')
  const git = (...args: string[]) => execFileSync('git', args, { cwd: source, encoding: 'utf8',
    env: Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_'))),
    stdio: ['ignore', 'pipe', 'pipe'] }).trim()
  const branch = 'dsh-temporary'
  if (checkout) {
    git('init', '-b', 'main')
    git('config', 'core.hooksPath', '/dev/null')
    writeFileSync(join(source, 'content'), 'baseline')
    git('add', '--', 'content')
    git('-c', 'user.email=test@example.invalid', '-c', 'user.name=Test', 'commit', '--no-gpg-sign', '-m', 'init')
    const parent = join(source, '.agents', 'worktrees')
    mkdirSync(parent, { recursive: true })
    writeFileSync(join(parent, '.gitignore'), '*\n')
    git('worktree', 'add', '-b', branch, path)
    const tree = { path, branch, baseCommit: git('rev-parse', 'HEAD'), baseBranch: 'main' }
    const identity = worktreeIdentity(source, tree)
    assert.ok(identity)
    ledger.saveWorktree(row, { ...tree, managed: { created: 2, identity } })
    add('workspace-root/change', { cwd: path })
    add('plugin:worktree/created', { ...tree, repositoryRoot: source })
  }
  add('turn/start', {})
  add('user/message', { id: 'request', source: { kind: 'cobot', taskId: task.id } })
  const resultSeq = events.length
  add('assistant/message', { message: { content: [{ type: 'text', text: 'Done' }] } })
  add('turn/end', { reason: { kind: 'completed' } })
  const header = { id, createdAt: 2, cwd: source }
  const session = { id, header, inheritedEventCount: 0, snapshotEvents: () => events }
  const agent = { id, session, status: 'idle', inbox: { nextStep: [], nextTurn: [] } }
  if (checkout) agents.set(id, agent)
  workspace.sessionIds.push(id)
  records.push({ header })
  ledger.delivered(row, 'message', 'request', { language: 'zh', owner: 1 })
  ledger.update(row, 'complete', true)
  const report = ledger.reports()[0]
  ledger.reported(report, report.revision, resultSeq)
  ledger.closeTask(task.id, 'ended')
  const api = projects(memory, ledger, () => true)
  const cleanup = crewProjectCleanup(memory, ledger, api)
  const signal = new AbortController().signal
  const sessions = crewSessions(memory)
  const run = (deep = false, grants = [workspace.id], held?: Set<string>) => cleanup.run(room, grants, deep ?
    (sid, valid, expected, recheck) => sessions.removeProject(sid, valid, signal, expected, recheck) : undefined,
    () => access.leased, signal, held)
  return { store, task, ledger, room, row, root, id, state, access, cleanup, run, registry, records, add, api, agent,
    git, branch, path, services, agents }
}

test('purge only the deleted private ledger and auxiliary settings, without deleting retained sessions', async t => {
  const { store, task, ledger, room, root, id, state, cleanup, run, registry } = fixture(t)
  const other = store.saveBot({ name: 'Other' }).id
  const group = store.saveGroup({ name: 'Group', members: ['cobot', other] }).id
  const shared = ledger.start('user', 2, 'crew/group', 1, { session: root, room: group, botId: room })
  const main = ledger.start('user', 3, 'main', 1, { session: root })
  state.set('cobotCrewReply:' + task.id, 42)
  state.set('cobotExecution:' + id, { model: 'test' })
  state.set('cobotArchivedCursor:' + id, { task: task.id, owner: root.id })
  const revision = state.get('cobotArchiveRevision', 0)
  assert.equal(cleanup.preview(room).tasks, 1)
  assert.equal(cleanup.preview(group).tasks, 0)
  await assert.rejects(run(), /conflict/)
  store.remove(room)
  assert.deepEqual(await run(false, []), { cleaned: 1, retained: 1, failed: 0 })
  assert.equal(ledger.taskRoom(shared.id), group)
  assert.equal(ledger.taskRoom(main.id), 'cobot')
  assert.equal(ledger.taskRoom(task.id), undefined)
  assert.equal(ledger.find(id), undefined)
  assert.equal(ledger.handedOff(id), false)
  assert.equal(ledger.retention(task.id), undefined)
  assert.equal(state.get('cobotTaskOrigin:' + task.id, null), null)
  assert.equal(state.get('cobotCrewReply:' + task.id, null), null)
  assert.equal(state.get('cobotExecution:' + id, null), null)
  assert.equal(state.get('cobotArchivedCursor:' + id, null), null)
  assert.equal(state.get('cobotArchiveRevision', 0), revision + 1)
  assert.equal(registry.deleteSession.mock.callCount(), 0)
  assert.deepEqual(await run(), { cleaned: 0, retained: 0, failed: 0 })
})

test('deep deletion rechecks ownership and preserves protected sessions', async t => {
  for (const cause of ['pinned', 'child', 'owner', 'access', 'takenOver', 'legacy', 'pending']) {
    const { store, ledger, room, root, id, access, run, registry, records, add, state } = fixture(t)
    store.remove(room)
    if (cause === 'pinned') registry.pinnedSessionIds.push(id)
    if (cause === 'child') records.push({ header: { id: 'child', cwd: '', createdAt: 3, parentSession: id } })
    if (cause === 'owner') root.header.createdAt++
    if (cause === 'access') access.workspace = false
    if (cause === 'takenOver') add('user/message', { source: { kind: 'user' } })
    if (cause === 'pending') state.db.prepare('UPDATE cobot_dispatch SET pending=1 WHERE sessionId=?').run(id)
    const result = await run(true, cause === 'legacy' ? [] : undefined)
    assert.ok(result.retained, cause)
    assert.equal(registry.deleteSession.mock.callCount(), 0, cause)
    assert.ok(ledger.find(id), cause)
  }
})

test('a failed host probe retains project ownership and retries the exact completed assignment', async t => {
  const { store, room, id, run, registry, ledger, services } = fixture(t)
  store.remove(room)
  const query = t.mock.method(services.sessionQuery, 'listSessions')
  query.mock.mockImplementationOnce(async () => { throw Error('offline') })
  assert.equal((await run(true)).failed, 1)
  assert.equal(registry.deleteSession.mock.callCount(), 0)
  assert.ok(ledger.find(id))
  assert.equal((await run(true)).cleaned, 2)
  assert.deepEqual(registry.deleteSession.mock.calls[0].arguments, [id])
})

test('automatic retries keep protected sessions on hold until the owner reviews them again', async t => {
  const { store, room, id, run, registry, ledger } = fixture(t)
  const held = new Set<string>()
  store.remove(room)
  registry.pinnedSessionIds.push(id)
  await run(true, undefined, held)
  assert.deepEqual([...held], [id])
  registry.pinnedSessionIds.length = 0
  await run(true, undefined, held)
  assert.ok(ledger.find(id))
  assert.equal(registry.deleteSession.mock.callCount(), 0)
  assert.equal((await run(true)).cleaned, 2)
  assert.equal(registry.deleteSession.mock.callCount(), 1)
})

test('an interrupted deep deletion resumes without a second host call', async t => {
  const { store, room, id, run, registry, state, records, ledger } = fixture(t)
  store.remove(room)
  registry.deleteSession.mock.mockImplementation(async () => { throw Error('connection_lost') })
  assert.equal((await run(true)).failed, 1)
  assert.ok(ledger.find(id))
  records.length = 0
  // The workspace registry is still pointing at this session.
  assert.equal((await run(true)).failed, 1)
  assert.equal(registry.deleteSession.mock.callCount(), 1)
  registry.list()[0].sessionIds.length = 0
  assert.equal((await run(true)).cleaned, 2)
  assert.equal(ledger.find(id), undefined)
  assert.equal(state.get('crewDeletingSession:' + id, null), null)
  assert.equal(registry.deleteSession.mock.callCount(), 1)
})

test('losing the job lease before session disposal protects the session and ledger', async t => {
  const { store, room, id, run, registry, ledger, services, access } = fixture(t)
  store.remove(room)
  const original = services.sessionController.state
  services.sessionController.state = async input => {
    access.leased = false
    return original(input)
  }
  await assert.rejects(run(true), /conflict/)
  assert.equal(registry.deleteSession.mock.callCount(), 0)
  assert.ok(ledger.find(id))
})

test('default cleanup reclaims an untouched managed Git checkout and branch after Bot removal', async t => {
  const { store, room, row, ledger, id, git, branch, path, registry, run, cleanup, api } = fixture(t, true)
  assert.equal(cleanup.preview(room).worktrees, 1)
  store.remove(room)
  assert.equal(api.permitted(row), false)
  assert.deepEqual(await run(), { cleaned: 2, retained: 1, failed: 0 })
  assert.equal(existsSync(path), false)
  assert.equal(git('branch', '--list', branch), '')
  assert.equal(ledger.find(id), undefined)
  assert.equal(registry.deleteSession.mock.callCount(), 0)
})

test('a changed, unverified or revoked checkout retains its branch, session and ownership for a manual retry', async t => {
  const { store, room, ledger, id, git, branch, path, registry, run } = fixture(t, true)
  store.remove(room)
  assert.ok((await run(true, [])).retained)
  writeFileSync(join(path, 'content'), 'owner edit')
  assert.ok((await run(true)).retained)
  assert.equal(existsSync(path), true)
  assert.match(git('branch', '--list', branch), /dsh-temporary/)
  assert.equal(registry.deleteSession.mock.callCount(), 0)
  assert.ok(ledger.find(id))
  git('-C', path, 'restore', 'content')
  assert.deepEqual(await run(), { cleaned: 2, retained: 1, failed: 0 })
  assert.equal(ledger.find(id), undefined)
  assert.equal(registry.deleteSession.mock.callCount(), 0)
})
