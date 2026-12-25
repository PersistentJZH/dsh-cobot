import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import type { Host } from '../src/host.ts'
import type { searchLibrary } from '../src/library.ts'
import { ProjectMemory } from '../src/service.ts'
import { uiDispatcher } from '../src/ui.ts'
import { tempDirectory } from './temp-directory.ts'

function fixture(t: TestContext) {
  const denied = new Set<string>()
  const archivedSessionIds: string[] = []
  const workspace = { id: 'repo', title: 'Orion', path: tempDirectory('repo-'), sessionIds: ['author-17'] }
  const unbound = { id: 'fresh', title: 'Fresh', path: tempDirectory('fresh-'), sessionIds: [] as string[] }
  const workspaces = [workspace, unbound]
  let readOnly = false
  const services = {
    workspaceRegistry: { list: () => workspaces, archivedSessionIds },
    remoteAccess: { allows: ({ kind, id }: { kind: string; id?: string }) => !denied.has(id ?? kind) },
    sandboxPolicy: { resolve: () => ({ mode: readOnly ? 'read-only' : 'workspace-write' }) },
  }
  const ctx = { agents: new Map(), get: (key: keyof typeof services) => services[key], logger: { warn() {} } } as unknown as Host
  const memory = new ProjectMemory(ctx, tempDirectory('search-'), async () => assert.fail('unexpected model call'))
  t.after(() => memory.close())
  const dispatch = uiDispatcher(ctx, memory, {} as never)
  const search = (query: unknown, args = {}) =>
    dispatch('library', { op: 'search', query, ...args }, new AbortController().signal) as Promise<ReturnType<typeof searchLibrary>>
  const view = (args = {}) =>
    dispatch('activity', { op: 'view', ...args }, new AbortController().signal) as Promise<ReturnType<typeof memory.activity.view>>
  const overview = (preview?: string[]) =>
    dispatch('scope', { op: 'projects', preview }, new AbortController().signal) as Promise<{ id: string; counts?: unknown }[]>
  const scope = memory.project(workspace.path)!.id
  const source = { sessionId: 'author-17', project: scope, time: Date.now(), origin: 'user' as const, start: 1, end: 2 }
  return { memory, workspace, workspaces, unbound, scope, source, search, view, overview, denied, archivedSessionIds,
    lock: () => { readOnly = true } }
}

test('overview only counts visible records for requested, already-bound workspaces', async t => {
  const { memory, workspace, unbound, scope, source, overview, denied } = fixture(t)
  const preview = [workspace.id, unbound.id]
  memory.files.append(scope, 'session', source, 'First session')
  memory.files.append(scope, 'note', source, 'Private note')
  memory.files.append(scope, 'note', { ...source, sessionId: 'another' }, 'Another note')
  assert.equal((await overview())[0].counts, undefined)
  const rows = await overview(preview)
  assert.deepEqual(rows[0].counts, { session: 1, note: 2 })
  assert.equal(rows[1].counts, undefined)
  assert.equal(memory.projects.boundId(unbound.path), undefined)
  assert.doesNotMatch(JSON.stringify(rows), /Private note|First session|author-17/)
  denied.add(source.sessionId)
  assert.deepEqual((await overview(preview))[0].counts, { session: 0, note: 1 })
  denied.add(workspace.id)
  assert.deepEqual((await overview(preview)).map(r => r.id), [unbound.id])
})

test('library search returns safe file destinations from personal and visible bound projects without new bindings or reads', async t => {
  const { memory, workspace, workspaces, unbound, scope, source, search, lock } = fixture(t)
  const { state, files, projects } = memory
  workspaces.push({ ...workspace, id: 'same-checkout' })
  files.publish(files.view('global'), 'Orion preferences\n\npassword=sensitiveValue')
  files.append('global', 'candidate', source, 'Orion guess\n\n> unreviewedQuote', false)
  const session = files.append(scope, 'session', source, '# Orion report token=sensitiveValue\n\nbodyOnly')
  const note = files.append(scope, 'note', source, 'Follow-up\n\nOrion')
  files.publish(files.view(scope), '<!-- cobot-provider:abcde12345abcde1 -->\nProject status')
  const before = memory.settings()
  const projectNames = () => readdirSync(join(state.directory, 'projects')).sort()
  const folders = projectNames()
  lock()
  const hits = await search('   oRIOn  ')
  assert.equal(hits.total, 4)
  assert.deepEqual(hits.rows.map(row => row.entry), [session.path, 'SUMMARY.md', 'SUMMARY.md', note.path])
  assert.equal(hits.rows[0].title, 'Orion report token=[REDACTED]')
  assert.equal(hits.rows[2].scopeId, 'global')
  assert.equal(hits.rows[2].workspaceId, undefined)
  for (const row of hits.rows.filter(row => row.scopeId !== 'global')) {
    assert.equal(row.scopeId, scope)
    assert.equal(row.workspaceId, workspace.id)
    assert.equal(row.workspacePath, workspace.path)
  }
  assert.doesNotMatch(JSON.stringify(hits), /author-17|sensitiveValue|unreviewedQuote|bodyOnly|abcde12345abcde1/)
  for (const needle of ['sensitiveValue', 'unreviewedQuote', 'abcde12345abcde1', 'author-17'])
    assert.equal((await search(needle)).total, 0)
  assert.equal((await search('summary.md')).total, 2)
  assert.equal((await search('bodyOnly')).rows[0].entry, session.path)
  assert.equal((await search(note.path)).rows[0].entry, note.path)
  assert.equal(projects.boundId(unbound.path), undefined)
  assert.deepEqual(projectNames(), folders)
  assert.deepEqual(memory.settings(), before)
  for (const table of ['file_reads', 'memory_jobs', 'activity_log', 'segments'])
    assert.equal(state.db.prepare('SELECT COUNT(*) AS n FROM ' + table).get()!.n, 0)
})

test('search leaves bare bindings alone but recovers an interrupted publication before matching it', async t => {
  const { memory, scope, search } = fixture(t)
  const root = join(memory.state.directory, 'projects', scope)
  assert.deepEqual(readdirSync(root), ['project.json'])
  assert.equal((await search('Orion')).total, 0)
  assert.deepEqual(readdirSync(root), ['project.json'])

  // A journal can be the only remaining trace of a deleted summary.
  const journal = join(root, '.publication.json')
  writeFileSync(journal, JSON.stringify([['SUMMARY.md', 'Recovered text', null]]))
  const result = await search('Recovered')
  assert.equal(result.total, 1)
  assert.equal(result.rows[0].scopeId, scope)
  assert.equal(result.rows[0].entry, 'SUMMARY.md')
  assert.equal(existsSync(journal), false)
  assert.equal(readFileSync(join(root, 'SUMMARY.md'), 'utf8'), 'Recovered text')
})

test('the result cap applies after filtering and ranking, with an exact visible total', async t => {
  const { memory, source, scope, search, denied } = fixture(t)
  for (let i = 0; i < 34; i++)
    memory.files.append(scope, 'note', { ...source, time: i }, 'Note ' + i + '\n\nZephyr')
  memory.files.append(scope, 'session', { ...source, time: 1 }, 'Zephyr session')
  memory.files.append(scope, 'note', { ...source, sessionId: 'hidden' }, 'Zephyr hidden')
  denied.add('hidden')
  const result = await search('zephyr')
  assert.equal(result.total, 35)
  assert.equal(result.rows.length, 30)
  assert.deepEqual(result.rows.slice(0, 3).map(row => row.title), ['Zephyr session', 'Note 33', 'Note 32'])
  assert.equal(result.rows.at(-1)?.title, 'Note 5')
})

test('revocation hides matching notes and the summary they supplied, including from caller-specified searches', async t => {
  const { memory, workspace, scope, source, search, denied } = fixture(t)
  const { files } = memory
  const note = files.append(scope, 'note', source, 'Violet note')
  files.publish(files.view(scope), 'Violet project')
  files.publish(files.view('global'), 'Violet personal')
  assert.equal((await search('violet')).total, 3)
  for (const id of [source.sessionId, workspace.id]) {
    denied.add(id)
    const result = await search('violet', { scope, workspaceId: workspace.id, path: workspace.path, entry: note.path })
    assert.deepEqual(result.rows.map(row => row.scopeId), ['global'])
    assert.equal(result.total, 1)
    denied.clear()
  }
  files.forget(scope, [source])
  assert.deepEqual((await search('violet')).rows.map(row => row.scopeId), ['global'])
  assert.equal(files.pending(scope), true)
  writeFileSync(join(memory.state.directory, 'projects', scope, 'forgotten.jsonl'), '{')
  assert.deepEqual((await search('violet')).rows.map(row => row.scopeId), ['global'])
})

test('activity query, status and attention filters apply before paging and ID lookup respects the same restrictions', async t => {
  const { memory, scope, source, view, workspace, archivedSessionIds, denied, lock } = fixture(t)
  const started = Date.now()
  for (let i = 0; i < 48; i++) {
    const status = i % 2 ? 'complete' as const : i % 4 ? 'partial' as const : 'failed' as const
    memory.activity.record(() => ({ kind: 'extract', scope, started, sources: [source], status, summaries: 1 }))
  }
  memory.activity.record(() => ({ kind: 'clean', scope: 'global', started, status: 'failed' }))
  memory.activity.record(() => ({ kind: 'organize', scope, started: started - 10 * 86400000, status: 'partial' }))
  lock()
  const options = { query: '  ORion ', status: 'attention', source: 'memory' }
  const latest = await view(options)
  assert.equal(latest.readOnly, true)
  assert.deepEqual(latest.counts, { all: 24, memory: 24, cobot: 0 })
  assert.equal(latest.attention, 24)
  assert.equal(latest.rows.length, latest.limit)
  const older = await view({ ...options, offset: latest.limit })
  assert.equal(older.total, 24)
  assert.equal(older.rows.length, 24 - latest.limit)
  const ids = [...latest.rows, ...older.rows].map(row => row.id)
  assert.deepEqual(ids, Array.from({ length: 24 }, (_, i) => 47 - 2 * i))
  const id = older.rows.at(-1)!.id
  assert.deepEqual((await view({ id })).rows, older.rows.slice(-1))
  assert.equal((await view({ id, status: 'complete' })).total, 0)
  assert.equal((await view({ id, query: 'clean' })).total, 0)
  assert.equal((await view({ id, source: 'cobot' })).total, 0)
  assert.equal((await view({ query: '会话摘要', status: 'partial' })).total, 12)
  assert.equal((await view({ query: 'extract', status: 'failed' })).total, 12)
  assert.equal((await view({ status: 'complete' })).total, 24)
  assert.equal((await view()).attention, 25)
  const past = await view({ days: 30, query: 'organize' })
  assert.equal(past.total, 1)
  assert.equal((await view({ id: past.rows[0].id })).total, 0)
  for (const query of [source.sessionId, scope, workspace.path]) assert.equal((await view({ query })).total, 0)
  for (const key of [source.sessionId, workspace.id]) {
    denied.add(key)
    assert.equal((await view({ id })).total, 0)
    assert.equal((await view(options)).attention, 0)
    denied.clear()
  }
  archivedSessionIds.push(source.sessionId)
  assert.equal((await view({ id })).total, 0)
  archivedSessionIds.pop()
  memory.files.forget('global', [source])
  assert.equal((await view({ id })).total, 0)
  assert.equal((await view(options)).attention, 0)
})

test('assistant searches match authorized displayed operations, not raw origins or event identifiers', async t => {
  const { memory, view } = fixture(t)
  const session = 'private-assistant-session'
  let origins = ['connector:private-grant']
  memory.state.set('preferences', { cobotEnabled: true })
  memory.cobot = {
    isCoBot: id => id === session,
    activityAccess: () => ({ origins, notice: () => true }),
    close: async () => {},
  } as typeof memory.cobot
  const started = Date.now()
  memory.activity.record(() => ({
    kind: 'followup', session, start: 1, end: 2, started, origins, status: 'partial',
    reads: [{ app: 'github', operation: 'issues', at: started, status: 'ok' }],
  }))
  const result = await view({ source: 'cobot', query: 'GiTHuB', status: 'attention' })
  assert.deepEqual(result.counts, { all: 1, memory: 0, cobot: 1 })
  const id = result.rows[0].id
  assert.equal((await view({ query: 'issues', id })).total, 1)
  for (const query of [session, origins[0]]) assert.equal((await view({ query })).total, 0)
  origins = []
  assert.equal((await view({ id })).total, 0)
  assert.equal((await view({ query: 'github' })).attention, 0)
})

test('search RPCs reject invalid filters and require live owner access', async t => {
  const { search, view, denied } = fixture(t)
  for (const query of [undefined, null, 1, [], '', '  ', 'x'.repeat(257)])
    await assert.rejects(search(query), /invalid_input/)
  for (const query of [null, 1, [], 'x'.repeat(257)]) await assert.rejects(view({ query }), /invalid_input/)
  for (const status of [null, 'ok', true, ['failed']]) await assert.rejects(view({ status }), /invalid_input/)
  for (const id of ['1', 0, -1, 1.2, Number.MAX_SAFE_INTEGER + 1]) await assert.rejects(view({ id }), /invalid_input/)
  denied.add('global')
  await assert.rejects(search('anything'), /unavailable/)
  await assert.rejects(view({ id: 1 }), /unavailable/)
})
