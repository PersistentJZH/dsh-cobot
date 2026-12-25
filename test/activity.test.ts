import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import type { Host } from '../src/host.ts'
import { ProjectMemory } from '../src/service.ts'
import { uiDispatcher } from '../src/ui.ts'
import { tempDirectory } from './temp-directory.ts'

function fixture(t: TestContext, readOnly = false) {
  const denied = new Set<string>()
  const ws = { id: 'workspace', title: 'Sample', path: tempDirectory('project-'), sessionIds: ['writer'] }
  const services = {
    workspaceRegistry: { list: () => [ws], archivedSessionIds: [] as string[] },
    remoteAccess: { allows: ({ kind, id }: { kind: string; id?: string }) => !denied.has(id ?? kind) },
    sandboxPolicy: { resolve: () => ({ mode: readOnly ? 'read-only' : 'workspace-write' }) },
  }
  const ctx = { agents: new Map(), get: (key: keyof typeof services) => services[key], logger: { warn() {} } } as unknown as Host
  const profile = tempDirectory('activity-')
  const open = () => {
    const memory = new ProjectMemory(ctx, profile, async () => assert.fail('no model calls'))
    t.after(async () => { if (memory.state.db.isOpen) await memory.close() })
    return memory
  }
  const memory = open()
  const dispatch = uiDispatcher(ctx, memory, {} as never)
  const call = (op: string, args = {}) => dispatch('activity', { op, ...args }, new AbortController().signal) as Promise<any>
  return { memory, call, open, denied, ws, services, lock: () => { readOnly = true } }
}

test('expiry uses thirty host-local calendar days, including across New Year, while recording is off', async t => {
  const first = new Date(2025, 11, 16)
  t.mock.timers.enable({ apis: ['Date'], now: first.getTime() })
  const { memory, open, call } = fixture(t)
  const add = () => memory.activity.record(() => ({ kind: 'clean', scope: 'global', started: Date.now() }))
  add()
  t.mock.timers.setTime(new Date(2026, 0, 14, 23, 59).getTime())
  add()
  assert.equal(memory.activity.view({ days: 30 }).total, 2)
  assert.equal(memory.activity.view({ days: 7 }).total, 1)
  await call('set', { enabled: false })
  t.mock.timers.setTime(new Date(2026, 0, 15).getTime())
  memory.activity.maintain()
  const persisted = memory.state.db.prepare('SELECT started FROM activity_log').all()
  assert.deepEqual(persisted.map(r => r.started), [new Date(2026, 0, 14, 23, 59).getTime()])
  assert.equal((await call('view', { days: 1 })).total, 0)
  await memory.close()
  t.mock.timers.setTime(new Date(2026, 1, 13).getTime())
  const second = open()
  assert.equal(second.activity.view().enabled, false)
  assert.equal(second.state.db.prepare('SELECT COUNT(*) AS n FROM activity_log').get()!.n, 0)
})

test('observation never participates in business transactions or changes configuration, retries or model context', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const { memory, call } = fixture(t)
  const { state, activity } = memory
  const before = memory.settings()
  const data = { kind: 'clean' as const, scope: 'global', started: Date.now() }
  let observed = 0
  function record() { activity.record(() => { observed++; return data }) }
  state.write(() => {
    record()
    state.set('completed', true)
  })
  await call('set', { enabled: false })
  record()
  assert.equal(observed, 0)
  await call('set', { enabled: true })
  record()
  activity.record(() => { throw Error('observer broken') })
  state.db.exec("CREATE TRIGGER log_error BEFORE INSERT ON activity_log BEGIN SELECT RAISE(ABORT, 'log full'); END")
  record()
  assert.equal(observed, 2)
  assert.equal((await call('view')).total, 1)
  assert.equal(state.get('completed', false), true)
  assert.deepEqual(memory.settings(), before)
  assert.equal(state.get('cobotSession', ''), '')
  assert.equal(state.db.prepare('SELECT COUNT(*) AS n FROM memory_jobs').get()!.n, 0)
  assert.equal(state.db.prepare('SELECT COUNT(*) AS n FROM segments').get()!.n, 0)
})

test('a run started before resuming cannot be recorded retroactively', async t => {
  const now = Date.now()
  t.mock.timers.enable({ apis: ['Date'], now })
  const { memory, call } = fixture(t)
  await call('set', { enabled: false })
  t.mock.timers.setTime(now + 1000)
  await call('set', { enabled: true })
  for (const started of [now, now + 1000]) memory.activity.record(() => ({ kind: 'clean', scope: 'global', started }))
  assert.deepEqual(memory.activity.view().rows.map(r => r.started), [now + 1000])
})

test('a busy profile drops the observation immediately and restores the business timeout', t => {
  const { memory, open } = fixture(t)
  const other = open()
  const { db } = memory.state
  const timeout = () => db.prepare('PRAGMA busy_timeout').get()?.timeout
  const before = timeout()
  const add = () => memory.activity.record(() => ({ kind: 'clean', scope: 'global', started: Date.now() }))
  other.state.write(() => {
    const start = performance.now()
    add()
    assert.ok(performance.now() - start < 1000)
    assert.equal(timeout(), before)
  })
  assert.equal(memory.activity.view().total, 0)
  add()
  assert.equal(memory.activity.view().total, 1)
  assert.equal(timeout(), before)
})

test('a damaged project ledger or malformed row cannot block unrelated activity', t => {
  const { memory, ws } = fixture(t)
  const scope = memory.project(ws.path)!.id
  const started = Date.now()
  const ref = { sessionId: 'writer', time: started, project: scope, start: 0, end: 2 }
  memory.activity.record(() => ({ kind: 'organize', scope, started, sources: [ref] }))
  memory.activity.record(() => ({ kind: 'clean', scope: 'global', started }))
  memory.state.db.prepare('INSERT INTO activity_log(started,ended,data) VALUES(?,?,?)').run(started, started, '{')
  assert.equal(memory.activity.view().total, 2)
  writeFileSync(join(memory.state.directory, 'projects', scope, 'forgotten.jsonl'), '{')
  assert.deepEqual(memory.activity.view().rows.map(r => r.kind), ['clean'])
})

test('authorized counts, pagination and jumps recheck the original session, workspace and erasure range', async t => {
  const { memory, denied, ws, call, services } = fixture(t)
  const scope = memory.project(ws.path)!.id
  const source = { sessionId: 'writer', project: scope, start: 0, end: 3, time: Date.now(), origin: 'user' as const }
  const saved = memory.files.append(scope, 'session', source, 'PRIVATE evidence')
  const now = Date.now()
  for (let i = 0; i < 23; i++) memory.activity.record(() => ({
    kind: 'extract', scope, started: now, sources: [source], turns: 1, summaries: 1,
  }))
  const page = await call('view', { days: 7, source: 'memory' })
  assert.deepEqual(page.counts, { all: 23, memory: 23, cobot: 0 })
  assert.equal(page.rows.length, page.limit)
  const older = await call('view', { offset: page.limit })
  assert.equal(new Set([...page.rows, ...older.rows].map(row => row.id)).size, 23)
  assert.equal(page.rows[0].project, 'Sample')
  assert.doesNotMatch(JSON.stringify(page.rows), /PRIVATE|writer|workspaceId|sources|\.md/)
  const target = () => call('target', { id: page.rows[0].id })
  assert.equal((await target()).entry, saved.path)
  assert.equal(memory.files.view(scope).entries[0].reads, 0)
  for (const id of [ws.id, source.sessionId]) {
    denied.add(id)
    assert.equal((await call('view')).counts.all, 0)
    await assert.rejects(target(), /unavailable/)
    denied.clear()
  }
  services.workspaceRegistry.archivedSessionIds.push('writer')
  assert.equal((await call('view')).total, 0)
  services.workspaceRegistry.archivedSessionIds.pop()
  memory.files.forget('global', [source])
  assert.equal((await call('view')).total, 0)
  await assert.rejects(target(), /unavailable/)
})

test('room organization uses the current visible room name and rechecks access before opening its memory', async t => {
  const { memory, call } = fixture(t)
  const room = '12345678-1234-1234-1234-123456789012'
  let name: string | undefined = 'Design team'
  memory.state.set('preferences', { cobotEnabled: true })
  memory.cobot = {
    crewName: id => id === room ? name : undefined,
    close: async () => {},
  } as typeof memory.cobot
  const event = { kind: 'organize' as const, scope: 'crew:' + room, started: Date.now(), turns: 3 }
  memory.activity.record(() => ({ ...event, changed: true }))
  memory.activity.record(() => ({ ...event, status: 'failed', code: 'model_unavailable' }))
  const page = await call('view', { source: 'memory', query: 'design' })
  assert.deepEqual(page.counts, { all: 2, memory: 2, cobot: 0 })
  const [failed, saved] = page.rows
  assert.equal(failed.code, 'model_unavailable')
  assert.equal(failed.library, false)
  assert.equal(saved.crew, name)
  assert.equal(saved.turns, 3)
  assert.equal(saved.project, undefined)
  assert.equal(saved.personal, undefined)
  assert.ok(!JSON.stringify(page).includes(room))
  assert.doesNotMatch(JSON.stringify(memory.state.db.prepare('SELECT data FROM activity_log').all()), /Design team/)
  const target = () => call('target', { id: saved.id })
  assert.deepEqual(await target(), { room })
  await assert.rejects(call('target', { id: failed.id }), /unavailable/)
  name = '小研'
  assert.equal((await call('view', { query: '整理记忆 · 小研' })).total, 2)
  for (const query of ['design', room, '总摘要', '项目记忆', '个人记忆'])
    assert.equal((await call('view', { query })).total, 0)
  memory.state.set('preferences', { cobotEnabled: false })
  assert.equal((await call('view')).total, 0)
  await assert.rejects(target(), /unavailable/)
  memory.state.set('preferences', { cobotEnabled: true })
  name = undefined
  assert.equal((await call('view')).total, 0)
  await assert.rejects(target(), /unavailable/)
})

test('external reads retain only known operations, are deduplicated and disappear on grant or notice revocation', async t => {
  const { memory, call, ws } = fixture(t)
  const session = 'assistant'
  const privateOrigin = 'connector:PRIVATE-grant'
  let allowed = true
  let origins = [ws.path, privateOrigin]
  memory.state.set('preferences', { cobotEnabled: true })
  memory.cobot = {
    isCoBot: id => id === session,
    activityAccess: () => ({ origins, notice: seq => allowed && seq === 8 }),
    close: async () => {},
  } as typeof memory.cobot
  const now = Date.now()
  const read = { app: 'feishu' as const, at: now, status: 'ok' as const, operation: 'messages', text: 'PRIVATE response' }
  for (let i = 0; i < 2; i++) memory.activity.record(() => ({
    kind: 'followup', session, start: 1, end: 10, origins, started: now, notice: 8,
    reads: [read, { ...read, operation: 'PRIVATE query' }],
  }))
  const first = await call('view', { source: 'cobot' })
  assert.deepEqual(first.counts, { all: 1, memory: 0, cobot: 1 })
  assert.equal(first.rows[0].reads.length, 1)
  assert.equal(first.rows[0].notified, true)
  const dbRows = JSON.stringify(memory.state.db.prepare('SELECT * FROM activity_log').all())
  assert.doesNotMatch(dbRows, /PRIVATE|Sample/)
  assert.ok(!dbRows.includes(ws.path))
  allowed = false
  assert.equal((await call('view')).total, 0)
  allowed = true
  origins = [ws.path, 'connector:new-grant']
  assert.equal((await call('view')).total, 0)
})

test('search uses localized connector actions and grouped titles after validating current grants', async t => {
  const { memory, call } = fixture(t)
  const session = 'internal-session-name'
  const origins = ['connector:internal-grant']
  memory.state.set('preferences', { cobotEnabled: true })
  memory.cobot = {
    isCoBot: id => id === session,
    activityAccess: () => ({ origins, notice: () => false }),
    close: async () => {},
  } as typeof memory.cobot
  const now = Date.now()
  const add = (start: number, app: 'feishu' | 'github', operations: string[]) =>
    memory.activity.record(() => ({
      kind: 'followup', session, start, end: start + 1, origins, started: now,
      reads: operations.map(operation => ({ app, at: now, status: 'ok' as const, operation })),
    }))
  add(1, 'github', ['prs', 'reviews'])
  add(3, 'github', ['repos', 'pr', 'issues', 'issue', 'diff', 'file', 'runs', 'run', 'logs', 'releases', 'release'])
  add(5, 'feishu', ['messages', 'doc', 'chats', 'message', 'thread', 'wiki'])
  const search = (query: string) => call('view', { query, source: 'cobot' })
  for (const lang of ['zh', 'en']) {
    const { ui } = JSON.parse(readFileSync(new URL('../locale/' + lang + '.json', import.meta.url), 'utf8'))
    for (const [key, label] of Object.entries<string>(ui)) {
      if (!key.startsWith('journal.op.')) continue
      const result = await search(label)
      assert.ok(result.rows.some((row: any) => row.reads.some((read: any) => 'journal.op.' + read.operation === key)), label)
    }
  }
  for (const query of ['查询GitHub的拉取请求和评审意见', 'Check GitHub pull requests and reviews',
    '查询飞书的消息和文档', 'CHECK FEISHU MESSAGES AND DOCUMENTS', '工作流', 'CI results'])
    assert.equal((await search(query)).total, 1, query)
  assert.equal((await search('internal-')).total, 0)
  origins.length = 0
  assert.equal((await search('工作流')).total, 0)
})

test('activity API rejects invalid input and a read-only owner can inspect but cannot record or change the switch', async t => {
  const { call, denied, lock, memory } = fixture(t)
  for (const args of [{ days: 31 }, { days: '7' }, { offset: -1 }, { source: 'system' }])
    await assert.rejects(call('view', args), /invalid_input/)
  await assert.rejects(call('set', { enabled: 'no' }), /invalid_input/)
  await assert.rejects(call('target', { id: -1 }), /invalid_input/)
  await assert.rejects(call('remove'), /invalid_input/)
  memory.activity.record(() => ({ kind: 'clean', scope: 'global', started: Date.now() }))
  lock()
  memory.activity.record(() => ({ kind: 'clean', scope: 'global', started: Date.now() }))
  assert.equal((await call('view')).total, 1)
  await assert.rejects(call('set', { enabled: false }), /read_only/)
  denied.add('global')
  await assert.rejects(call('view'), /unavailable/)
  assert.equal((await fixture(t, true).call('view')).total, 0)
})
