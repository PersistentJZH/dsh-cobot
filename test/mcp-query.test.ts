import assert from 'node:assert/strict'
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import type { Host } from '../src/host.ts'
import { queryMemory } from '../src/mcp-query.ts'
import { ProjectMemory } from '../src/service.ts'
import { tempDirectory } from './temp-directory.ts'

const source = { sessionId: 'private-source-id', time: 12, start: 0, end: 5, origin: 'user' as const }
function setup(t: TestContext) {
  const denied = new Set<string>()
  const ctx = {
    agents: new Map(),
    get: (key: string) => key === 'remoteAccess' && {
      allows: ({ id, kind }: { id?: string; kind: string }) => !denied.has(id ?? kind),
    } || undefined,
    logger: { warn() {} },
  } as unknown as Host
  const memory = new ProjectMemory(ctx, tempDirectory('mcp-query-'), async () => assert.fail('unexpected model call'))
  t.after(() => memory.close())
  const { files, state } = memory
  const query = (tool: string, args: Record<string, unknown> = {}, scope = 'global') =>
    queryMemory(memory, scope, tool, args) as any
  return { memory, files, state, query, denied }
}

test('MCP projects public Markdown only, excluding source coordinates, candidate evidence, credentials and heartbeat archives', t => {
  const { files, state, query } = setup(t)
  const writer = { ...source, project: 'project' }
  const draft = files.append('global', 'candidate', writer, 'Pending needle\n\n> secret quotation', false)
  const approved = files.append('global', 'candidate', writer, 'Save\n\n> hidden quotation', true)
  const tick = files.append('global', 'session', { ...source, origin: 'schedule' }, 'Heartbeat needle')
  const session = files.append('global', 'session', source, 'Earlier Needle password=private-value')
  files.append('project', 'session', writer, 'Separate project needle')
  files.publish(files.view('global'), '<!-- cobot-provider:0123456789abcdef -->\nSummary needle', {
    decisions: [[approved.path, 'Approved needle']],
    archive: new Map([[tick.path, 'heartbeat'], [session.path, 'history']]),
  })
  const changes = () => state.db.prepare('SELECT total_changes() AS n').get()!.n
  const before = changes()
  const summary = query('memory_summary')
  assert.equal(summary.content.trim(), 'Summary needle')
  assert.equal(summary.kind, 'summary')
  assert.deepEqual(summary, query('memory_read', { path: 'SUMMARY.md' }))
  const read = query('memory_read', { path: approved.path })
  assert.deepEqual(read, { path: approved.path, kind: 'note', time: source.time, content: 'Approved needle' })
  assert.equal(query('memory_read', { path: session.path }).content, 'Earlier Needle password=[REDACTED]')
  const hits = query('memory_search', { query: ' NEEdle ' })
  assert.deepEqual(new Set(hits.records.map((r: any) => r.path)), new Set(['SUMMARY.md', approved.path, session.path]))
  assert.doesNotMatch(JSON.stringify(hits), /private-|quotation|Pending|provider|Heartbeat|Separate|sessionId|sourceRef/)
  for (const value of ['private-value', 'quotation', 'cobot-provider', 'private-source-id'])
    assert.deepEqual(query('memory_search', { query: value }), { records: [] })
  for (const path of [draft.path, tick.path, '../state.sqlite', 'notes/', 'snapshots/1.json', 'skills/x/SKILL.md',
    session.path.toUpperCase(), session.path + ' ', 'sessions/../' + session.path])
    assert.throws(() => query('memory_read', { path }), /^Error: not_found$/)
  assert.equal(changes(), before)
  assert.equal(state.db.prepare('SELECT count(*) AS n FROM file_reads').get()!.n, 0)
})

test('MCP observes permission changes, inherited erasure masks and pending publication without recovery', t => {
  const { memory, files, state, denied, query } = setup(t)
  const entry = files.append('p', 'note', { ...source, project: 'p' }, 'Secret text')
  files.publish(files.view('p'), 'Secret summary')
  const search = () => query('memory_search', { query: 'Secret' }, 'p')
  const read = () => query('memory_read', { path: entry.path }, 'p')
  assert.equal(search().records.length, 2)
  denied.add(source.sessionId)
  assert.deepEqual(search(), { records: [] })
  assert.throws(read, /not_found/)
  denied.clear()
  memory.enable('p', false)
  assert.throws(read, /unavailable/)
  memory.enable('p', true)
  assert.equal(read().content, 'Secret text')
  files.forget('global', [source])
  assert.throws(search, /unavailable/)
  files.clean(files.view('global', true), null, {})
  assert.deepEqual(search(), { records: [] })
  assert.throws(read, /not_found/)
  const journal = join(state.directory, 'projects', 'p', '.publication.json')
  writeFileSync(journal, '[]')
  assert.throws(search, /^Error: unavailable$/)
  assert.equal(readFileSync(journal, 'utf8'), '[]')
})

test('MCP never creates a scope, library folders or binding to serve a read', t => {
  const { state, query, memory } = setup(t)
  const project = memory.project(tempDirectory('mcp-bound-'))!.id
  const dir = join(state.directory, 'projects', project)
  const before = readdirSync(dir)
  assert.equal(query('memory_summary', {}, project).content, '')
  assert.deepEqual(query('memory_search', { query: 'x' }, project), { records: [] })
  assert.deepEqual(readdirSync(dir), before)
  assert.throws(() => query('memory_summary', {}, 'unbound'), /unavailable/)
  assert.equal(existsSync(join(state.directory, 'projects', 'unbound')), false)
  assert.equal(state.db.prepare('SELECT count(*) AS n FROM project_bindings').get()!.n, 1)
})

test('MCP pages redacted Unicode content and visible matches with stable offsets', t => {
  const { files, query } = setup(t)
  const body = 'x'.repeat(7999) + '🌱 password=hidden'
  const { path } = files.append('global', 'note', source, body)
  const first = query('memory_read', { path })
  assert.equal(first.nextOffset, 7999)
  const next = query('memory_read', { path, offset: first.nextOffset })
  assert.equal(next.content, '🌱 password=[REDACTED]')
  assert.equal(next.nextOffset, undefined)
  for (let time = 0; time < 14; time++) files.append('global', 'note', { ...source, time }, '你好 ' + time)
  const page = query('memory_search', { query: '你好' })
  assert.equal(page.records.length, 12)
  const tail = query('memory_search', { query: '你好', offset: page.nextOffset })
  assert.deepEqual(tail.records.map((r: any) => r.time), [1, 0])
  assert.equal(tail.nextOffset, undefined)
})

test('MCP rejects unknown tools, unexpected parameters and out-of-range inputs', t => {
  const { query } = setup(t)
  for (const tool of ['memory_note', 'conversation_search', 'memory_list', 'memory_read', 'memory_search'])
    assert.throws(() => query(tool), /invalid_input/)
  for (const args of [{ scope: 'p' }, { path: 'SUMMARY.md' }, { query: 'x' }, { offset: -1 }, { offset: 1.2 },
    { offset: null }, { offset: '0' }, { offset: Number.MAX_SAFE_INTEGER + 1 }])
    assert.throws(() => query('memory_summary', args), /invalid_input/)
  for (const value of [false, {}, ' ', 'x'.repeat(513)]) {
    assert.throws(() => query('memory_search', { query: value }), /invalid_input/)
    assert.throws(() => query('memory_read', { path: value }), /invalid_input/)
  }
  assert.throws(() => query('memory_search', { query: 'x'.repeat(257) }), /invalid_input/)
})
