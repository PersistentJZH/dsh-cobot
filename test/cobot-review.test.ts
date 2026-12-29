import { strict as assert } from 'node:assert'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { inspectWorktree, prepareIntegration, reviewWorktree } from '../src/cobot-review.ts'
import { cleanWorktree, worktreeIdentity } from '../src/cobot-worktrees.ts'
import { Ledger, type Worktree } from '../src/cobot-ledger.ts'
import { projects } from '../src/cobot-projects.ts'
import type { Agent, Host, HostEvent } from '../src/host.ts'
import { ProjectMemory } from '../src/service.ts'
import { tempDirectory } from './temp-directory.ts'

function fixture(branch = 'task') {
  const source = tempDirectory('review cobot ')
  const path = join(source, '.agents', 'worktrees', 'task')
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')))
  const git = (cwd: string, ...args: string[]) => execFileSync('git', args, {
    cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  }).trim()
  function commit(root: string, file: string, contents: string) {
    writeFileSync(join(root, file), contents)
    git(root, 'add', '--', file)
    git(root, 'commit', '-m', file)
  }
  git(source, 'init', '-b', 'main')
  git(source, 'config', 'user.name', 'Test')
  git(source, 'config', 'user.email', 'test@example.invalid')
  git(source, 'config', 'commit.gpgsign', 'false')
  git(source, 'config', 'core.hooksPath', '/dev/null')
  commit(source, 'file', 'baseline')
  const pool = join(source, '.agents', 'worktrees')
  mkdirSync(pool, { recursive: true })
  writeFileSync(join(pool, '.gitignore'), '*\n')
  git(source, 'worktree', 'add', '-b', branch, path)
  const tree: Worktree = { path, branch, baseBranch: 'main', baseCommit: git(source, 'rev-parse', 'HEAD') }
  function sibling(sessionId: string, file: string, contents: string) {
    const root = join(pool, sessionId)
    git(source, 'worktree', 'add', '-b', sessionId, root, tree.baseCommit)
    commit(root, file, contents)
    return { sessionId, head: git(root, 'rev-parse', 'HEAD') }
  }
  const agent = { id: 'task', session: {} } as Agent
  const policy = { mode: 'workspace-write', workspaceRoot: path }
  const services = {
    sandboxPolicy: { resolve: ({ session }: any) => { assert.equal(session, agent.session); return policy } },
    sandbox: { confine: (argv: string[], p: any) => ({ argv: [p.workspaceRoot, ...argv] }) },
    subprocess: {
      resolveExecutable: (name: string) => name,
      spawn({ argv: [bound, file, ...args], cwd, env, stdio }: any) {
        assert.equal(bound, cwd)
        assert.equal(file, 'git')
        const { status, stdout } = spawnSync(file, args, { cwd, encoding: 'utf8', env: { ...process.env, ...env },
          input: stdio.stdin?.data })
        const readFrom = () => ({ text: stdout, lossy: stdout.length > stdio.stdout.maxBytes })
        return { done: { exitCode: status }, collected: { stdout: { readFrom } }, terminate() {}, waitForExit() {} }
      },
    },
  }
  const ctx = { get: (key: keyof typeof services) => services[key] } as unknown as Host
  const review = (revision?: string, valid = () => true, ownerView = false) => reviewWorktree(ctx, agent, source, tree,
    new AbortController().signal, revision === undefined ? undefined : { revision, valid }, ownerView)
  const inspect = () => inspectWorktree(ctx, agent, source, tree, new AbortController().signal)
  const prepare = (valid = () => true) =>
    prepareIntegration(ctx, agent, source, tree, new AbortController().signal, valid)
  const clean = (head = tree.baseCommit) =>
    cleanWorktree(ctx, agent, source, tree, head, new AbortController().signal, () => true)
  return { source, path, git, commit, tree, policy, review, inspect, prepare, sibling, clean, services }
}

function managed(t: TestContext, finish: 'ended' | 'cancelled' | 'active' = 'ended') {
  const f = fixture('dsh-12345678-abcd')
  const { tree, path, source, services, policy } = f
  const workspace = { id: 'w', path: source, sessionIds: [] as string[] }
  const registry = { get: () => workspace, list: () => [workspace], archivedSessionIds: [] as string[] }
  const agents = new Map<string, Agent>()
  const host: Record<string, unknown> = { ...services, workspaceRegistry: registry, sandboxPolicy: { resolve: () => policy } }
  const ctx = { agents: { get: id => agents.get(id), list: () => [...agents.values()] },
    workingDirectory: { get: session => session.snapshotEvents().findLast(e => e.type === 'workspace-root/change')?.data.cwd ?? session.header.cwd },
    get: (key: string) => host[key] } as unknown as Host
  const memory = new ProjectMemory(ctx, tempDirectory('managed-memory-'), async () => ({ summary: 'Verified' }))
  t.after(() => memory.close())
  const ledger = new Ledger(memory.state)
  const task = ledger.start('user', 1, 'test', 1)
  const { row } = ledger.reserve(task.id, workspace.id, source, 'check', 1)
  const events: HostEvent[] = [
    { seq: 0, type: 'workspace-root/change', data: { cwd: path } },
    { seq: 1, type: 'plugin:worktree/created', data: { ...tree, repositoryRoot: source } as HostEvent['data'] },
    { seq: 2, type: 'turn/start', data: { turn: 1 } },
    { seq: 3, type: 'user/message', data: { id: 'brief', source: { kind: 'cobot', taskId: task.id } } },
    { seq: 4, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'Checked' }] } } },
    { seq: 5, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
  ]
  const id = row.sessionId
  const session = { id, header: { id, cwd: source, createdAt: 1 }, inheritedEventCount: 0, snapshotEvents: () => events }
  const agent = { id, session, status: 'idle', inbox: { nextStep: [], nextTurn: [] } }
  agents.set(id, agent)
  workspace.sessionIds.push(id)
  const identity = worktreeIdentity(source, tree)
  assert.ok(identity)
  tree.managed = { created: 1, identity }
  ledger.saveWorktree(row, tree)
  ledger.delivered(row, 'message', 'brief')
  ledger.update(row, 'complete')
  if (finish !== 'active') ledger.closeTask(task.id, finish)
  const api = projects(memory, ledger, () => true)
  const signal = new AbortController().signal
  const action = (op: string, revision?: string) => api.projectAction({ sessionId: id, op, revision }, signal)
  const reclaim = (ready?: () => boolean) => api.reclaim(ledger.find(id)!, signal, ready)
  return { ...f, ledger, agent, agents, id, reclaim, events, action, api, registry, row }
}

test('merging waits for both tracked assignments and native sessions in the original checkout', async t => {
  const { ledger, source, path, commit, action, agents, api } = managed(t)
  commit(path, 'file', 'ready')
  const review = await action('review')
  assert.ok('revision' in review && review.canMerge)
  const task = ledger.start('user', 2, 'another assignment', 1)
  const { row } = ledger.reserve(task.id, 'alias', source, 'local edit', 1)
  const blocked = await action('review')
  assert.ok('reason' in blocked && blocked.reason === 'sourceBusy' && !blocked.canMerge && !blocked.revision)
  await assert.rejects(action('merge', review.revision), /review_unavailable/)
  ledger.stop(row, false)
  await assert.rejects(action('merge', review.revision), /review_unavailable/)
  ledger.stop(row, true)
  const direct = { id: 'direct', status: 'running', session: { id: 'direct', header: { cwd: source, createdAt: 2 },
    inheritedEventCount: 0, snapshotEvents: () => [] } }
  agents.set(direct.id, direct)
  assert.equal(ledger.sourceBusy(source), false)
  assert.equal(api.sourceBusy(source, direct.id), false)
  const active = await action('review')
  assert.ok('reason' in active && active.reason === 'sourceBusy' && !active.canMerge)
  await assert.rejects(action('merge', review.revision), /review_unavailable/)
  direct.status = 'idle'
  const unlocked = await action('review')
  assert.ok('canMerge' in unlocked && unlocked.canMerge)
})

test('only the owner panel receives worktree paths and committed diff counts', async t => {
  const { id, path, git, commit, action, api, services } = managed(t)
  const panel = () => api.projectAction({ op: 'treeStatus', sessionId: id }, new AbortController().signal, 'cobot', true)
  commit(path, 'file', 'one\ntwo\n')
  commit(path, '新文件.txt', 'added\n')
  const { spawn } = services.subprocess
  let calls = 0
  services.subprocess.spawn = input => {
    if (input.argv.includes('diff')) calls++
    return spawn(input)
  }
  const result = await panel()
  assert.equal(calls, 1)
  assert.ok('stats' in result)
  assert.equal(result.path, path)
  assert.equal(result.head, git(path, 'rev-parse', 'HEAD'))
  assert.deepEqual(result.stats, { files: 2, additions: 3, deletions: 1, entries: [
    { name: 'file', additions: 2, deletions: 1 },
    { name: '新文件.txt', additions: 1, deletions: 0 },
  ] })
  const internal = await action('treeStatus')
  assert.ok(!('path' in internal || 'stats' in internal))
  writeFileSync(join(path, 'untracked'), 'unfinished')
  const dirty = await panel()
  assert.ok('state' in dirty && dirty.state === 'uncommitted' && !('stats' in dirty))
})

test('worktree summaries count renames and binary files, cap previews and omit partial counts', async t => {
  const { id, path, git, services, api } = managed(t)
  const panel = () => api.projectAction({ op: 'treeStatus', sessionId: id }, new AbortController().signal, 'cobot', true)
  git(path, 'config', 'diff.renames', 'true')
  git(path, 'mv', 'file', 'a new name')
  writeFileSync(join(path, 'binary'), '\0binary')
  for (let i = 0; i < 6; i++) writeFileSync(join(path, 't' + i), 'line\n')
  git(path, 'add', '.')
  git(path, 'commit', '-m', 'rename and add files')
  const result = await panel()
  assert.ok('stats' in result && result.stats)
  assert.equal(result.stats.files, 8)
  assert.equal(result.stats.additions, 6)
  assert.equal(result.stats.deletions, 0)
  assert.equal(result.stats.entries.length, 5)
  assert.deepEqual(result.stats.entries[0], { name: 'a new name', additions: 0, deletions: 0 })
  const { spawn } = services.subprocess
  services.subprocess.spawn = input => {
    if (input.argv.includes('--numstat')) input.stdio.stdout.maxBytes = 5
    return spawn(input)
  }
  const partial = await panel()
  assert.ok('state' in partial && partial.state === 'changes' && !('stats' in partial))
})

test('automatic cleanup removes only the DSH checkout and its exact untouched or reviewed branch', async t => {
  for (const merged of [false, true]) {
    const { ledger, id, api, action, commit, git, tree, path, source, reclaim } = managed(t)
    if (merged) {
      commit(path, 'feature', 'ready')
      const { revision } = await action('review') as { revision: string }
      assert.deepEqual(await action('merge', revision), { decision: 'merged' })
      assert.equal(ledger.worktree(id)?.mergedHead, git(path, 'rev-parse', 'HEAD'))
    }
    const head = git(source, 'rev-parse', 'HEAD')
    assert.deepEqual(await reclaim(), { cleaned: true, branchRemoved: true })
    assert.equal(existsSync(path), false)
    assert.equal(git(source, 'branch', '--list', tree.branch), '')
    assert.equal(git(source, 'rev-parse', 'HEAD'), head)
    assert.equal(api.tasks(true)[0].projects[0].worktree?.branchRemoved, true)
    assert.deepEqual(await reclaim(), { cleaned: false })
  }
})

test('automatic cleanup skips unowned, discarded, failed, occupied, archived and owner-edited worktrees', async t => {
  for (const finish of ['cancelled', 'active'] as const) {
    const { path, reclaim } = managed(t, finish)
    assert.deepEqual(await reclaim(), { cleaned: false })
    assert.ok(existsSync(path))
  }
  const { ledger, agent, agents, events, row, registry, path, tree, reclaim } = managed(t)
  const skip = async () => {
    assert.deepEqual(await reclaim(), { cleaned: false })
    assert.ok(existsSync(path))
  }
  for (const patch of [{ managed: undefined }, { snapshot: true }, { decision: 'discarded' as const },
    { decision: 'merged' as const }, { integration: { inputs: [], outcome: 'failed' as const } }]) {
    ledger.saveWorktree(row, { ...tree, ...patch })
    await skip()
  }
  ledger.saveWorktree(row, tree)
  agent.status = 'running'
  await skip()
  agent.status = 'idle'
  registry.archivedSessionIds.push(agent.id)
  await skip()
  registry.archivedSessionIds.pop()
  agents.set('other', { ...agent, id: 'other' })
  await skip()
  agents.delete('other')
  events.splice(2, 0, { type: 'user/message', seq: 2, data: { source: { kind: 'user' } } })
  await skip()
  events.splice(2, 1)
  events[1].type = 'unknown'
  await skip()
  events[1].type = 'plugin:worktree/created'
  events[3].data.source!.taskId = 'other'
  await skip()
})

test('automatic cleanup rechecks task eligibility and preserves detached commits', async t => {
  const { tree, path, git, commit, reclaim, services } = managed(t)
  let eligible = true
  const spawn = services.subprocess.spawn
  services.subprocess.spawn = input => {
    if (input.argv.includes('ls-files')) eligible = false
    return spawn(input)
  }
  assert.deepEqual(await reclaim(() => eligible), { cleaned: false })
  assert.equal(eligible, false)
  services.subprocess.spawn = spawn
  git(path, 'switch', '--detach')
  commit(path, 'local', 'keep')
  const detached = git(path, 'rev-parse', 'HEAD')
  git(path, 'switch', tree.branch)
  assert.deepEqual(await reclaim(), { cleaned: false })
  assert.ok(git(path, 'reflog', 'show', '--format=%H', 'HEAD').includes(detached))
})

test('automatic cleanup preserves ignored files, an upstream, other checkouts and commits added after merge', async t => {
  const { source, path, git, tree, commit, action, reclaim } = managed(t)
  const keep = async () => {
    assert.deepEqual(await reclaim(), { cleaned: false })
    assert.ok(existsSync(path))
    assert.equal(git(path, 'branch', '--show-current'), tree.branch)
  }
  writeFileSync(join(source, '.git', 'info', 'exclude'), 'ignored-local\n')
  writeFileSync(join(path, 'ignored-local'), 'keep')
  await keep()
  unlinkSync(join(path, 'ignored-local'))
  git(path, 'branch', '--set-upstream-to=main')
  await keep()
  git(path, 'branch', '--unset-upstream')
  const other = join(source, '.agents', 'worktrees', 'other')
  git(source, 'worktree', 'add', '--detach', other, tree.baseCommit)
  git(other, 'symbolic-ref', 'HEAD', 'refs/heads/' + tree.branch)
  await keep()
  git(source, 'worktree', 'remove', other)
  commit(path, 'test', 'change')
  await keep()
  await action('merge', (await action('review') as { revision: string }).revision)
  const approved = git(path, 'rev-parse', 'HEAD')
  commit(path, 'personal', 'keep')
  await keep()
  git(path, 'reset', '--keep', approved)
  await keep()
})

test('a concurrent branch change after checkout removal preserves the new tip and prevents retries', async t => {
  const { source, path, git, tree, commit, ledger, id, reclaim, services } = managed(t)
  commit(source, 'next', 'new tip')
  const next = git(source, 'rev-parse', 'HEAD')
  const spawn = services.subprocess.spawn
  services.subprocess.spawn = input => {
    if (input.argv.includes('update-ref')) git(source, 'update-ref', 'refs/heads/' + tree.branch, next, tree.baseCommit)
    return spawn(input)
  }
  assert.deepEqual(await reclaim(), { cleaned: true, branchRemoved: false })
  assert.equal(existsSync(path), false)
  assert.equal(ledger.worktree(id)?.cleaned, true)
  assert.deepEqual(await reclaim(), { cleaned: false })
  assert.equal(git(source, 'rev-parse', tree.branch), next)
})

test('a target rewind after removal cannot delete the only remaining reference to the merged work', async t => {
  const { source, path, git, tree, action, commit, reclaim, services } = managed(t)
  commit(path, 'feature', 'retain')
  const tip = git(path, 'rev-parse', 'HEAD')
  await action('merge', (await action('review') as { revision: string }).revision)
  const spawn = services.subprocess.spawn
  services.subprocess.spawn = input => {
    if (input.argv.includes('update-ref')) git(source, 'reset', '--keep', tree.baseCommit)
    return spawn(input)
  }
  assert.deepEqual(await reclaim(), { cleaned: true, branchRemoved: false })
  assert.equal(git(source, 'rev-parse', 'HEAD'), tree.baseCommit)
  assert.equal(git(source, 'rev-parse', tree.branch), tip)
})

test('a replacement checkout with the original name and commit needs a new explicit decision', async t => {
  const { source, path, git, tree, reclaim } = managed(t)
  git(source, 'worktree', 'remove', path)
  git(source, 'worktree', 'add', path, tree.branch)
  assert.deepEqual(await reclaim(), { cleaned: false })
  assert.equal(git(path, 'rev-parse', 'HEAD'), tree.baseCommit)
  assert.equal(git(path, 'branch', '--show-current'), tree.branch)
})

test('cleaning a merged checkout preserves authorized history and cold extraction, never live access', async t => {
  const { source, path, tree, git, commit, services, policy } = fixture()
  const agents = new Map<string, Agent>()
  const workspace = { id: 'w', path: source, sessionIds: [] as string[] }
  const registry = { get: () => workspace, list: () => [workspace], archivedSessionIds: [] as string[] }
  const host: Record<string, unknown> = { ...services, workspaceRegistry: registry, sandboxPolicy: { resolve: () => policy } }
  const ctx = { agents, workingDirectory: { get: () => path }, get: (key: string) => host[key] } as unknown as Host
  const m = new ProjectMemory(ctx, tempDirectory('review-memory-'), async () => ({ summary: 'Release verified' }))
  t.after(() => m.close())
  const scope = m.project(source)!.id
  const ledger = new Ledger(m.state)
  const task = ledger.start('user', 1, 'release', 1)
  const { row } = ledger.reserve(task.id, workspace.id, source, 'check', 1, undefined, undefined, tree)
  const id = row.sessionId
  workspace.sessionIds.push(id)
  ledger.saveWorktree(row, tree)
  ledger.delivered(row, 'message', 'brief')
  const api = projects(m, ledger, () => true)
  m.cobot = {
    isCoBot: () => false, allowed: api.allowed, location: api.location, close: async () => {},
    workspace: id => ledger.find(id)?.path, taskId: id => ledger.find(id)?.taskId,
  } as ProjectMemory['cobot']
  const events: HostEvent[] = [
    { seq: 0, type: 'workspace-root/change', data: { cwd: path } },
    { seq: 1, type: 'turn/start', data: { turn: 1 } },
    { seq: 2, type: 'user/message', data: { id: 'brief', source: { kind: 'cobot', taskId: task.id },
      content: [{ type: 'text', text: 'Check release' }] } },
    { seq: 3, type: 'assistant/message', data: { message: { source: { kind: 'model', provider: 'local', model: 'test' },
      content: [{ type: 'text', text: 'Verified' }] } } },
    { seq: 4, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
  ]
  const header = { id, cwd: source, createdAt: 1 }
  const session = { id, header, inheritedEventCount: 0, snapshotEvents: () => events }
  agents.set(id, { id, session, status: 'idle' })
  m.history.capture(session, events[4])
  ledger.update(row, 'complete')
  const [{ sourceRef }] = (await m.history.search(scope, 'release')).records
  const replay = async () => (await m.history.search(scope, '', sourceRef)).records.length
  commit(path, 'release', 'ready')
  const head = git(path, 'rev-parse', 'HEAD')
  git(source, 'merge', '--ff-only', head)
  await api.projectAction({ op: 'cleanTree', sessionId: id, head }, new AbortController().signal)
  assert.equal(await replay(), 1)
  assert.equal(m.scope(agents.get(id)!), undefined)
  assert.equal(m.history.capture(session, events[4]), undefined)
  agents.delete(id)
  host.sessionQuery = { readSession: async () => ({ session: header, events }) }
  registry.archivedSessionIds.push(id)
  assert.equal(await replay(), 0)
  await m.pipeline.extract(scope, id)
  assert.equal(m.history.list(scope, true).length, 1)
  registry.archivedSessionIds.pop()
  await m.pipeline.extract(scope, id)
  assert.equal(m.history.list(scope, true).length, 0)
  assert.equal(m.files.view(scope).entries[0].body, 'Release verified')
  assert.equal(await replay(), 1)
  m.state.db.exec('DELETE FROM segments')
  await m.history.recover()
  assert.equal(await replay(), 1)
  host.remoteAccess = { allows: ({ id: target }: { id?: string }) => target !== workspace.id }
  assert.equal(await replay(), 0)
  delete host.remoteAccess
  events[0].data.cwd = source
  assert.equal(await replay(), 0)
  events[0].data.cwd = path
  workspace.sessionIds.pop()
  assert.equal(await replay(), 0)
})

test('cleanup preserves ignored files, hidden index edits and work added after confirmation', async () => {
  const { path, source, git, clean, tree, commit } = fixture()
  await assert.rejects(clean('a'.repeat(40)))
  git(path, 'update-index', '--assume-unchanged', 'file')
  writeFileSync(join(path, 'file'), 'new local edit')
  await assert.rejects(clean())
  git(path, 'update-index', '--no-assume-unchanged', 'file')
  await assert.rejects(clean())
  assert.equal(readFileSync(join(path, 'file'), 'utf8'), 'new local edit')
  writeFileSync(join(path, 'file'), 'baseline')
  writeFileSync(join(source, '.git', 'info', 'exclude'), 'ignored-local\n')
  writeFileSync(join(path, 'ignored-local'), 'keep me')
  await assert.rejects(clean())
  assert.equal(readFileSync(join(path, 'ignored-local'), 'utf8'), 'keep me')
  commit(path, 'file', 'later commit')
  await assert.rejects(clean(tree.baseCommit))
  assert.equal(git(path, 'branch', '--show-current'), tree.branch)
})

test('inspection separates worktree changes from local edits in the original checkout', async () => {
  const { source, path, git, commit, tree, inspect, review } = fixture()
  writeFileSync(join(source, 'file'), 'in progress')
  assert.deepEqual(await inspect(), {
    state: 'clean', head: tree.baseCommit, originalHead: tree.baseCommit,
    originalBranch: 'main', sourceDirty: true, canClean: true, canFastForward: true,
  })
  assert.equal((await review()).reason, 'noChanges')
  git(path, 'commit', '--allow-empty', '-m', 'history to keep')
  const empty = await inspect()
  assert.equal(empty.state, 'clean')
  assert.equal(empty.canClean, false)
  assert.equal((await review()).reason, 'noChanges')
  commit(path, 'new', 'task')
  const change = await inspect()
  assert.equal(change.state, 'changes')
  assert.equal(change.canClean, false)
  tree.parentHead = change.head
  assert.equal((await inspect()).state, 'clean')
  delete tree.parentHead
  writeFileSync(join(source, 'file'), 'baseline')
  git(source, 'merge', '--ff-only', change.head)
  const included = await inspect()
  assert.equal(included.state, 'included')
  assert.equal(included.canClean, true)
  writeFileSync(join(path, 'untracked'), 'pending')
  const pending = await inspect()
  assert.equal(pending.state, 'uncommitted')
  assert.equal(pending.canClean, false)
})

test('busy, replaced or inaccessible worktrees are never offered for cleanup', async () => {
  const { path, git, tree, inspect, policy } = fixture()
  mkdirSync(join(git(path, 'rev-parse', '--git-dir'), 'rebase-merge'))
  assert.equal((await inspect()).canClean, false)
  tree.path = fixture().path
  assert.equal((await inspect()).state, 'unavailable')
  tree.path = path
  policy.mode = 'read-only'
  assert.equal((await inspect()).state, 'unavailable')
})

test('a snapshot is reviewable but can never be merged back', async () => {
  const { source, path, git, tree, commit, review } = fixture()
  commit(path, 'new', 'snapshot')
  const previous = await review()
  tree.snapshot = true
  const report = await review()
  assert.match(report.diff, /\+snapshot/)
  assert.equal(report.reason, 'snapshot')
  assert.equal(report.canMerge, false)
  await assert.rejects(review(previous.revision), /review_changed/)
  assert.equal(git(source, 'rev-parse', 'HEAD'), tree.baseCommit)
})

test('integration uses pinned inputs, preserves local edits and lands only the tested commit', async () => {
  const { source, path, tree, git, commit, sibling, prepare, review } = fixture()
  const a = sibling('first', 'one', 'selected')
  const b = sibling('second', 'two', 'other')
  commit(join(source, '.agents', 'worktrees', 'first'), 'one', 'changed after selection')
  commit(source, 'baseline2', 'advanced before integration')
  tree.baseCommit = git(source, 'rev-parse', 'HEAD')
  git(path, 'merge', '--ff-only', tree.baseCommit)
  tree.integration = { inputs: [a, b] }
  git(source, 'config', 'user.name', '')
  git(source, 'config', 'user.email', '')
  writeFileSync(join(source, 'file'), 'unsaved')
  const ready = await prepare()
  assert.equal(ready.conflict, false)
  assert.deepEqual(ready.remaining, [])
  assert.equal(git(path, 'rev-parse', 'HEAD'), ready.head)
  assert.equal(git(path, 'log', '-1', '--format=%an <%ae>'), 'CoBot <cobot@localhost>')
  assert.equal(git(source, 'config', 'user.name'), '')
  assert.equal(git(source, 'rev-parse', 'HEAD'), tree.baseCommit)
  assert.equal(git(source, 'status', '--porcelain'), 'M file')
  assert.equal(readFileSync(join(source, 'file'), 'utf8'), 'unsaved')
  assert.equal(readFileSync(join(path, 'file'), 'utf8'), 'baseline')
  assert.equal(readFileSync(join(path, 'one'), 'utf8'), 'selected')
  assert.equal(readFileSync(join(path, 'two'), 'utf8'), 'other')
  assert.equal((await review()).reason, 'retest')
  tree.integration.verifiedHead = ready.head
  tree.integration.outcome = 'failed'
  assert.equal((await review()).reason, 'retest')
  tree.integration.outcome = 'passed'
  const report = await review()
  assert.equal(report.canMerge, true)
  await review(report.revision)
  assert.equal(git(source, 'rev-parse', 'HEAD'), ready.head)
  assert.equal(readFileSync(join(source, 'file'), 'utf8'), 'unsaved')
  assert.equal((await review()).reason, 'noChanges')
})

test('combined Markdown changes can land after review when tests do not apply, only at the reviewed commit', async () => {
  const { source, path, tree, git, commit, sibling, prepare, review } = fixture()
  const inputs = [sibling('zh', 'README.md', '# 安装'), sibling('en', 'README.en.md', '# Install')]
  tree.integration = { inputs }
  const { head } = await prepare()
  assert.equal((await review()).reason, 'retest')
  tree.integration = { inputs, outcome: 'reviewed', verifiedHead: head, requireTests: true }
  assert.equal((await review()).canMerge, false)
  tree.integration.requireTests = false
  const initial = await review()
  assert.equal(initial.canMerge, true)
  assert.equal(git(source, 'rev-parse', 'HEAD'), tree.baseCommit)
  commit(path, 'README.md', '# 安装步骤')
  assert.equal((await review()).reason, 'retest')
  await assert.rejects(review(initial.revision), /review_changed/)
  tree.integration.verifiedHead = git(path, 'rev-parse', 'HEAD')
  const current = await review()
  await review(current.revision)
  assert.equal(git(source, 'rev-parse', 'HEAD'), tree.integration.verifiedHead)
  assert.equal(readFileSync(join(source, 'README.en.md'), 'utf8'), '# Install')
  assert.equal(readFileSync(join(source, 'README.md'), 'utf8'), '# 安装步骤')
})

test('a conflicting input leaves a clean prefix and the exact remaining work for the assignee', async () => {
  const { source, path, tree, git, sibling, prepare, review } = fixture()
  const a = sibling('first', 'file', 'first')
  const b = sibling('second', 'file', 'second')
  const c = sibling('third', 'third', 'last')
  tree.integration = { inputs: [a, b, c] }
  const result = await prepare()
  assert.deepEqual(result, { conflict: true, head: a.head, remaining: [b.head, c.head] })
  assert.equal(git(path, 'rev-parse', 'HEAD'), a.head)
  assert.equal(git(path, 'status', '--porcelain'), '')
  assert.equal(git(source, 'rev-parse', 'HEAD'), tree.baseCommit)
  assert.equal(git(source, 'status', '--porcelain'), '')
  tree.integration.outcome = 'passed'
  tree.integration.verifiedHead = result.head
  const report = await review()
  assert.equal(report.reason, 'incomplete')
  assert.equal(report.canMerge, false)
  await assert.rejects(review(report.revision), /review_changed/)
})

test('only fast-forward updates to the tested integration result are allowed', async () => {
  const { source, path, tree, commit, sibling, prepare, review, inspect, git } = fixture()
  const a = sibling('first', 'one', 'first')
  const b = sibling('second', 'two', 'second')
  tree.integration = { inputs: [a, b] }
  const { head } = await prepare()
  tree.integration.outcome = 'passed'
  tree.integration.verifiedHead = head
  const ready = await review()
  commit(path, 'more', 'post-test change')
  assert.equal((await review()).reason, 'retest')
  await assert.rejects(review(ready.revision), /review_changed/)
  tree.integration.verifiedHead = git(path, 'rev-parse', 'HEAD')
  git(source, 'merge', '--ff-only', a.head)
  assert.equal((await inspect()).canFastForward, true)
  const next = await review()
  assert.equal(next.canMerge, true)
  commit(source, 'extra', 'unrelated source commit')
  assert.equal((await inspect()).canFastForward, false)
  assert.equal((await review()).reason, 'retest')
  await assert.rejects(review(next.revision), /review_changed/)
  assert.equal(git(source, 'status', '--porcelain'), '')
})

test('integration checks grants, commit IDs and checkout state before moving any branch', async () => {
  const { source, path, tree, git, sibling, prepare } = fixture()
  const input = sibling('first', 'one', 'first')
  tree.integration = { inputs: [input] }
  await assert.rejects(prepare(() => false), /revoked/)
  tree.integration.inputs = [{ ...input, head: 'first' }]
  await assert.rejects(prepare())
  tree.integration.inputs = [{ ...input, head: git(source, 'rev-parse', 'HEAD^{tree}') }]
  await assert.rejects(prepare())
  tree.integration.inputs = [input]
  writeFileSync(join(path, 'local'), 'preserve')
  await assert.rejects(prepare())
  assert.equal(git(path, 'rev-parse', 'HEAD'), tree.baseCommit)
  assert.equal(git(source, 'rev-parse', 'HEAD'), tree.baseCommit)
  assert.equal(readFileSync(join(path, 'local'), 'utf8'), 'preserve')
})

test('worktree review pins both heads and merges only the explicitly confirmed local task commit', async () => {
  const { source, path, git, commit, tree, review } = fixture()
  assert.equal((await review()).reason, 'noChanges')
  commit(path, 'file', 'edited')
  const first = await review()
  assert.equal(first.canMerge, true)
  assert.match(first.diff, /\+edited/)
  commit(path, 'new', 'another change')
  await assert.rejects(review(first.revision), /review_changed/)
  const next = await review()
  await assert.rejects(review(next.revision, () => false), /revoked/)
  assert.equal(git(source, 'rev-parse', 'HEAD'), tree.baseCommit)
  await review(next.revision)
  assert.equal(git(source, 'rev-parse', 'HEAD'), git(path, 'rev-parse', 'HEAD'))
  assert.equal((await review()).reason, 'noChanges')
})

test('review and fast-forward preserve unrelated staged, unstaged and untracked work', async () => {
  const { source, path, git, commit, review, tree } = fixture()
  mkdirSync(join(path, 'ui'))
  commit(path, 'ui/avatar.ts', 'new avatar')
  mkdirSync(join(source, 'ui'))
  writeFileSync(join(source, 'ui/preview'), 'private preview')
  writeFileSync(join(source, 'file'), 'staged changes')
  git(source, 'add', 'file')
  writeFileSync(join(source, 'file'), 'local changes')
  const first = await review()
  assert.equal(first.canMerge, true)
  assert.equal(first.changeCount, 1)
  assert.equal(first.sourceChangeCount, 2)
  assert.equal(first.overlapCount, 0)
  assert.equal(first.sourceDiff, undefined)
  assert.doesNotMatch(first.diff, /preview|local changes/)
  const owner = await review(undefined, undefined, true)
  assert.match(owner.sourceDiff!, /\+local changes/)
  assert.match(owner.sourceDiff!, /\? ui\/preview/)
  assert.doesNotMatch(owner.sourceDiff!, /private preview/)
  assert.equal(owner.sourceTruncated, false)
  assert.equal(git(source, 'rev-parse', 'HEAD'), tree.baseCommit)
  assert.equal(git(source, 'show', ':file'), 'staged changes')
  git(source, 'add', 'file')
  await assert.rejects(review(owner.revision), /review_changed/)
  writeFileSync(join(source, 'file'), 'newer changes')
  const before = git(source, 'status', '--porcelain', '-uall')
  const latest = await review(undefined, undefined, true)
  await review(latest.revision)
  assert.equal(git(source, 'rev-parse', 'HEAD'), git(path, 'rev-parse', 'HEAD'))
  assert.equal(git(source, 'status', '--porcelain', '-uall'), before)
  assert.equal(git(source, 'show', ':file'), 'local changes')
  assert.equal(readFileSync(join(source, 'file'), 'utf8'), 'newer changes')
  assert.equal(readFileSync(join(source, 'ui/preview'), 'utf8'), 'private preview')
})

test('preflight blocks staged edits and both ends of renames, even with special path characters', async () => {
  const { source, path, git, review, tree } = fixture()
  // Windows forbids tabs and newlines in filenames. Keep testing a path that Git quotes.
  const destination = process.platform === 'win32' ? 'new name [下一行]' : 'new name\tline\nnext'
  git(path, 'mv', 'file', destination)
  git(path, 'commit', '-m', 'rename')
  const ready = await review()
  writeFileSync(join(source, 'file'), 'do not remove')
  git(source, 'add', 'file')
  writeFileSync(join(source, destination), 'local untracked')
  const blocked = await review()
  assert.equal(blocked.reason, 'dirtySource')
  assert.equal(blocked.overlapCount, 2)
  assert.equal(blocked.revision, '')
  assert.equal(blocked.canMerge, false)
  await assert.rejects(review(ready.revision), /review_changed/)
  assert.equal(git(source, 'rev-parse', 'HEAD'), tree.baseCommit)
  assert.equal(git(source, 'show', ':file'), 'do not remove')
  assert.equal(readFileSync(join(source, destination), 'utf8'), 'local untracked')
})

test('owner-only source previews handle staged-only changes and independent truncation', async t => {
  const { id, api, source, path, git, action, commit, services } = managed(t)
  const panel = () => api.projectAction({ op: 'review', sessionId: id }, new AbortController().signal, 'cobot', true)
  commit(path, 'feature', 'ready')
  writeFileSync(join(source, 'file'), 'keep this staged')
  git(source, 'add', 'file')
  writeFileSync(join(source, 'file'), 'baseline')
  assert.ok(!('sourceDiff' in await action('review')))
  const preview = await panel()
  assert.ok('sourceDiff' in preview && preview.sourceDiff?.includes('keep this staged'))
  const { spawn } = services.subprocess
  services.subprocess.spawn = input => {
    if (input.cwd === source && input.argv.includes('--patch')) input.stdio.stdout.maxBytes = 5
    return spawn(input)
  }
  const limited = await panel()
  assert.ok('sourceTruncated' in limited && limited.sourceTruncated && !limited.truncated && limited.canMerge)
})

test('preflight protects local renames, directory replacements and case aliases', async () => {
  const { source, path, git, commit, review } = fixture()
  git(source, 'mv', 'file', 'renamed')
  mkdirSync(join(source, 'folder'))
  writeFileSync(join(source, 'folder', 'private'), 'mine')
  writeFileSync(join(source, 'BLOCK'), 'mine')
  mkdirSync(join(path, 'block'))
  commit(path, 'block/child', 'task')
  commit(path, 'folder', 'task')
  commit(path, 'file', 'task')
  const blocked = await review()
  assert.equal(blocked.reason, 'dirtySource')
  assert.equal(blocked.overlapCount, 3)
  assert.equal(blocked.canMerge, false)
})

test('parallel work merges independently after the source advances and requires a fresh review', async () => {
  const { source, path, git, commit, review } = fixture()
  commit(path, 'file', 'edited')
  const prior = await review()
  commit(source, 'sibling', 'already merged')
  await assert.rejects(review(prior.revision), /review_changed/)
  writeFileSync(join(source, 'sibling'), 'new edit')
  git(source, 'add', 'sibling')
  const latest = await review()
  assert.equal(latest.canMerge, true)
  assert.doesNotMatch(latest.diff, /sibling/)
  await review(latest.revision)
  assert.equal(git(source, 'rev-parse', 'HEAD^2'), git(path, 'rev-parse', 'HEAD'))
  assert.equal(git(source, 'show', 'HEAD:sibling'), 'already merged')
  assert.equal(git(source, 'show', ':sibling'), 'new edit')
  assert.equal(readFileSync(join(source, 'file'), 'utf8'), 'edited')
})

test('conflict checks leave the original index and working directory untouched', async () => {
  const { source, path, git, commit, review } = fixture()
  commit(source, 'file', 'source')
  commit(path, 'file', 'task')
  const preview = await review()
  assert.equal(preview.reason, 'conflict')
  assert.match(preview.diff, /\+task/)
  await assert.rejects(review(preview.revision))
  assert.equal(git(source, 'status', '--porcelain'), '')
  assert.equal(readFileSync(join(source, 'file'), 'utf8'), 'source')
})

test('an in-progress Git operation blocks integration even when the source looks clean', async () => {
  const { source, path, git, commit, review } = fixture()
  git(source, 'tag', 'main')
  commit(path, 'file', 'from task')
  const ready = await review()
  assert.equal(ready.canMerge, true)
  mkdirSync(join(source, '.git', 'rebase-apply'))
  assert.equal((await review()).canMerge, false)
  await assert.rejects(review(ready.revision))
  assert.equal(readFileSync(join(source, 'file'), 'utf8'), 'baseline')
})

test('ignored user files are preserved, and oversized diffs require manual review', async () => {
  const { source, path, git, commit, review, tree } = fixture()
  commit(path, 'local', 'task')
  writeFileSync(join(source, '.git', 'info', 'exclude'), 'local\n')
  writeFileSync(join(source, 'local'), 'mine')
  const ready = await review()
  assert.equal(ready.canMerge, true)
  await assert.rejects(review(ready.revision))
  assert.equal(readFileSync(join(source, 'local'), 'utf8'), 'mine')
  assert.equal(git(source, 'rev-parse', 'HEAD'), tree.baseCommit)
  commit(path, 'big', 'a'.repeat(300_000))
  const large = await review()
  assert.equal(large.truncated, true)
  assert.equal(large.canMerge, false)
})

test('review allows inspecting partial work but protects unfinished edits and changed branches', async () => {
  const { source, path, git, commit, policy, review, inspect } = fixture()
  writeFileSync(join(source, '.git', 'info', 'attributes'), 'file filter=cobot\n')
  git(source, 'config', 'filter.cobot.clean', 'false')
  git(source, 'config', 'filter.cobot.required', 'true')
  writeFileSync(join(path, 'file'), 'uncommitted')
  writeFileSync(join(path, 'untracked'), 'private')
  const dirty = await review()
  assert.equal(dirty.reason, 'uncommitted')
  assert.match(dirty.diff, /\+uncommitted/)
  assert.match(dirty.diff, /\? untracked/)
  assert.doesNotMatch(dirty.diff, /private/)
  assert.equal(git(source, 'config', 'filter.cobot.required'), 'true')
  git(source, 'config', '--remove-section', 'filter.cobot')
  git(path, 'add', '-A')
  git(path, 'commit', '-m', 'edits')
  const ready = await review()
  writeFileSync(join(source, 'scratch'), 'mine')
  assert.equal((await review()).canMerge, true)
  await assert.rejects(review(ready.revision))
  commit(source, 'scratch', 'mine')
  git(source, 'switch', '-c', 'other')
  assert.equal((await review()).reason, 'wrongBranch')
  assert.equal((await inspect()).state, 'wrongBranch')
  git(source, 'switch', 'main')
  git(path, 'switch', '-c', 'unrelated')
  assert.equal((await review()).diff, '')
  assert.equal((await inspect()).state, 'wrongBranch')
  assert.equal((await inspect()).canClean, false)
  await assert.rejects(review(ready.revision), /review_changed/)
  git(path, 'switch', 'task')
  assert.equal((await inspect()).state, 'changes')
  policy.mode = 'read-only'
  await assert.rejects(review(ready.revision))
})
