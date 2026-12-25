import assert from 'node:assert/strict'
import { existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { CoBotSchedules, heartbeat } from '../src/cobot-schedule.ts'
import { Ledger } from '../src/cobot-ledger.ts'
import type { Agent, Host, HostEvent } from '../src/host.ts'
import { invoke } from '../src/memory-tools.ts'
import type { Model } from '../src/model.ts'
import { ProjectMemory } from '../src/service.ts'
import { uiDispatcher } from '../src/ui.ts'
import { tempDirectory } from './temp-directory.ts'

const personal = { scope: 'global' }
const source = { sessionId: 'writer', time: 10, start: 1, end: 5, origin: 'user' as const }

function setup(t: TestContext) {
  const ws = { id: 'w', path: tempDirectory('workspace-'), title: 'Example' }
  const workspace = { workspaceId: ws.id, path: ws.path }
  const agents = new Map<string, Agent>()
  const agent: Agent = {
    id: 'reader',
    session: {
      id: 'reader',
      header: { cwd: ws.path, createdAt: 1 },
      inheritedEventCount: 0,
      snapshotEvents: () => [],
    },
  }
  agents.set(agent.id, agent)
  const denied = new Set<string>()
  const services: Record<string, unknown> = {
    workspaceRegistry: { list: () => [ws], get: (id: string) => (id === ws.id ? ws : undefined) },
    remoteAccess: { allows: (target: { kind: string; id?: string }) => !denied.has(target.id ?? target.kind) },
    agentDefaultModel: { currentSelection: () => ({ model: 'fixture', provider: 'local' }) },
  }
  const ctx = {
    agents,
    workingDirectory: { get: (session: Agent['session']) => session.header.cwd },
    get: (key: string) => services[key],
    logger: { warn() {} },
  } as unknown as Host
  const fixture: { model: Model } = { model: async () => assert.fail('unexpected model call') }
  const m = new ProjectMemory(ctx, tempDirectory('profile-'), (request) => fixture.model(request))
  t.after(() => m.close())
  const dispatch = uiDispatcher(ctx, m, {} as never)
  const call = (op: string, args: object) =>
    dispatch('library', { op, ...args }, new AbortController().signal) as Promise<any>
  return { m, workspace, project: m.project(ws.path)!.id, call, fixture, agent, denied, services, dispatch }
}

test('the initial memory tree can only select a visible workspace for a live authorized session', async (t) => {
  const { dispatch, workspace, agent, denied } = setup(t)
  const current = async (sessionId: string) => {
    const result = await dispatch('settings', { sessionId }, new AbortController().signal) as { currentWorkspace?: string }
    return result.currentWorkspace
  }
  assert.equal(await current(agent.id), workspace.workspaceId)
  assert.equal(await current('closed'), undefined)
  denied.add(agent.id)
  assert.equal(await current(agent.id), undefined)
  denied.clear()
  denied.add(workspace.workspaceId)
  assert.equal(await current(agent.id), undefined)
})

test('the owner can search and page newest visible sessions without changing model read counts', async (t) => {
  const { m, workspace, project, call, denied } = setup(t)
  denied.add('hidden')
  const hidden = m.files.append(project, 'session', { ...source, sessionId: 'hidden' }, 'hidden source')
  for (let i = 0; i < 32; i++)
    m.files.append(project, 'session', { ...source, time: i }, '# Session ' + i + '\n\nBuild result, password=private')
  const overview = await call('overview', workspace)
  assert.deepEqual(overview.counts, { session: 32, archive: 0, note: 0, candidate: 0 })
  const list = { ...workspace, kind: 'session' }
  const page = await call('list', list)
  assert.equal(page.total, 32)
  assert.equal(page.entries.length, 30)
  assert.equal(page.entries[0].title, 'Session 31')
  assert.equal(page.entries[0].excerpt, 'Build result, password=[REDACTED]')
  assert.equal((await call('list', { ...list, offset: 30 })).entries.length, 2)
  assert.equal((await call('list', { ...list, query: 'SESSION 3' })).total, 3)
  assert.equal((await call('list', { ...list, query: 'private' })).total, 0)
  await assert.rejects(call('list', { ...list, offset: -1 }), /invalid_input/)
  await assert.rejects(call('list', { ...list, query: 'x'.repeat(513) }), /invalid_input/)
  const entry = page.entries[0].path
  const detail = await call('entry', { ...workspace, entry })
  assert.equal(detail.sessionId, source.sessionId)
  assert.doesNotMatch(JSON.stringify(detail), /private/)
  assert.ok(m.files.view(project).entries.every((e) => e.reads === 0))
  await assert.rejects(call('entry', { ...workspace, entry: hidden.path }), /unavailable/)
  await assert.rejects(call('entry', { ...personal, entry }), /unavailable/)
  await assert.rejects(call('entry', { ...workspace, entry: '../SUMMARY.md' }), /unavailable/)
})

test('one organizer call can archive reviewed history without losing search or accepting unseen paths', async t => {
  const { m, call, fixture, denied, agent, services } = setup(t)
  const old = m.files.append('global', 'session', source, 'Completed release')
  const active = m.files.append('global', 'session', source, 'Still needed')
  const partial = m.files.append('global', 'session', source, '资料'.repeat(2500))
  const note = m.files.append('global', 'note', source, 'Standing rule')
  m.files.publish(m.files.view('global'), 'Standing rule')
  const duplicate = m.files.append('global', 'session', source, 'Duplicate release')
  const locked = m.files.append('global', 'session', { ...source, sessionId: agent.id }, 'Read-only history')
  let calls = 0
  fixture.model = async ({ kind, tools, input }) => {
    calls++
    assert.equal(kind, 'organize')
    assert.equal((input as any).changed.length, 2)
    assert.equal((tools!.read_session.run({ path: old.path }) as any).body, old.body)
    assert.ok((tools!.read_session.run({ path: partial.path }) as any).nextOffset)
    tools!.search_files.run({ query: 'Still needed' })
    services.sandboxPolicy = { resolve: ({ session }) => ({ mode: session === agent.session ? 'read-only' : 'writable' }) }
    return { summary: 'Standing rule ' + old.path,
      archive: [duplicate.path, old.path, active.path, partial.path, note.path, locked.path, 'invented', null] }
  }
  await m.organize('global')
  await m.organize('global')
  assert.equal(calls, 1)
  const overview = await call('overview', personal)
  assert.deepEqual(overview.counts, { session: 3, archive: 2, note: 1, candidate: 0 })
  assert.equal(overview.references[0].path, old.path)
  const archive = { ...personal, kind: 'archive' }
  assert.deepEqual(new Set((await call('list', archive)).entries.map((e: any) => e.path)), new Set([duplicate.path, old.path]))
  assert.equal((await call('records', { ...personal, query: 'Completed release' })).entries[0].archived, 'history')
  assert.equal(m.files.search('global', 'Completed release', 0)[0].path, old.path)
  assert.equal(m.files.read('global', old.path, true)?.body, old.body)
  assert.equal(m.files.view('global').entries.find(e => e.path === locked.path)?.archived, undefined)
  assert.deepEqual(m.files.view('global').publishedSources?.[duplicate.path], duplicate.source)
  denied.add(source.sessionId)
  assert.equal((await call('list', archive)).total, 0)
  assert.equal(m.files.search('global', 'Completed release', 0).length, 0)
  assert.equal(m.files.context('global').summary, '')
})

async function heartbeatArchive(t: TestContext) {
  const { m, call, agent, fixture, denied } = setup(t)
  await m.update({ cobotEnabled: true })
  m.state.set('cobotSession', agent.id)
  m.state.set('cobotSchedules', { tick: { type: 'heartbeat', workspaces: [] } })
  const schedules = new CoBotSchedules(m, new Ledger(m.state), () => true, () => true, async () => {})
  m.cobot = {
    isCoBot: id => id === agent.id, workspace: () => undefined, origins: () => [], close: async () => {},
    heartbeatOnly: (events, archive) => schedules.heartbeatOnly(events, archive),
  } as ProjectMemory['cobot']
  const events: HostEvent[] = []
  agent.session.snapshotEvents = () => events
  function oldCheck(prompt: string, extra: Pick<HostEvent, 'type' | 'data'>[] = [], provider?: string) {
    const start = events.length
    const text = '[SCHEDULE REMINDER BATCH]\nHost\nreminders_json: ' +
      JSON.stringify([{ schedule_id: 'tick', reminder_prompt: prompt }])
    const add = (type: string, data: HostEvent['data']) => events.push({ seq: events.length, type, data, time: 100 + start })
    add('turn/start', { turn: start })
    add('user/message', { source: { kind: 'schedule' }, id: 'old-' + start, content: [{ type: 'text', text }] })
    for (const event of extra) add(event.type, event.data)
    add('turn/end', { turn: start, reason: { kind: 'completed' } })
    return m.files.append('global', 'session', { sessionId: agent.id, time: 100 + start, start,
      end: events.length - 1, origin: 'schedule', provider }, 'Same title ' + start)
  }
  return { m, call, agent, fixture, denied, oldCheck }
}

test('archiving verified quiet checks cleans only the summary, keeps provenance and is atomic on failure', async t => {
  const { m, call, agent, fixture, denied, oldCheck } = await heartbeatArchive(t)
  const quiet = oldCheck(heartbeat.zh.prompt)
  oldCheck('Custom instructions')
  oldCheck(heartbeat.en.prompt, [{ type: 'plugin:cobot/notification', data: {} }])
  oldCheck(heartbeat.en.prompt, [{ type: 'tool/call', data: { name: 'cobot_task', arguments: '{"action":"plan"}' } }])
  oldCheck(heartbeat.en.prompt, [{ type: 'user/message', data: { source: { kind: 'user' } } }])
  const summary = 'Manually saved fact\nNo changes ' + quiet.path
  m.files.publish(m.files.view('global'), summary)
  const archive = { ...personal, kind: 'archive' }
  fixture.model = async () => { throw Error('offline') }
  await assert.rejects(m.organize('global'), /offline/)
  assert.equal((await call('list', archive)).total, 0)
  assert.equal(m.files.view('global').summary, summary)
  let calls = 0
  fixture.model = async ({ kind, input, tools }) => {
    calls++
    assert.equal(kind, 'organize')
    assert.equal((input as any).summary, summary)
    assert.deepEqual((input as any).changed, [])
    assert.deepEqual((input as any).deleted, [quiet.path])
    assert.deepEqual(tools!.read_session.run({ path: quiet.path }), { status: 'not_found' })
    return { summary: 'Manually saved fact' }
  }
  await m.organize('global')
  await m.organize('global')
  assert.equal(calls, 1)
  const current = await call('overview', personal)
  assert.equal(current.summary, 'Manually saved fact')
  assert.equal(current.counts.session, 4)
  assert.equal(current.counts.archive, 1)
  assert.equal(m.files.snapshotSummary('global', current.snapshots[0]), summary)
  assert.equal((await call('records', { ...archive, query: 'same' })).entries[0].path, quiet.path)
  assert.equal((await call('entry', { ...personal, entry: quiet.path })).body, quiet.body)
  assert.equal(m.files.read('global', quiet.path, true), undefined)
  assert.equal(m.files.search('global', 'Same title', 0).length, 4)
  const result = await invoke(m, agent, 'memory_read', { path: 'SUMMARY.md' })
  assert.equal(result.sources.length, 4)
  assert.ok(result.sources.every(s => s.at !== quiet.source.time))
  denied.add(agent.id)
  assert.equal((await call('list', archive)).total, 0)
  assert.equal(m.files.context('global').summary, '')
  denied.clear()
  m.files.forget('global', [quiet.source], [], quiet.path)
  m.files.clean(m.files.view('global', true), null, {})
  assert.equal((await call('list', archive)).total, 0)
  assert.equal(m.files.read('global', quiet.path), undefined)
})

test('a heartbeat migration honors provider backoff without rerunning a successful section', async t => {
  const { m, fixture, oldCheck } = await heartbeatArchive(t)
  m.rememberRoute('global', { provider: 'old', model: 'fixture' })
  const old = oldCheck(heartbeat.zh.prompt, [], 'old')
  m.files.publish(m.files.view('global'), 'Old summary')
  m.rememberRoute('global', { provider: 'local', model: 'fixture' })
  const latest = m.files.append('global', 'session', { ...source, provider: 'local' }, 'Useful update')
  const calls: string[] = []
  fixture.model = async ({ route, input }) => {
    calls.push(route.provider)
    if (route.provider === 'old') throw Error('offline')
    assert.doesNotMatch(JSON.stringify(input), /Old summary|Same title/)
    return { summary: 'Updated section', archive: [old.path, latest.path] }
  }
  await assert.rejects(m.pipeline.organize('global', true), /offline/)
  await m.pipeline.organize('global', true)
  assert.deepEqual(calls.sort(), ['local', 'old'])
  assert.match(m.files.view('global').summary, /Updated section/)
  assert.equal(m.files.read('global', old.path)?.archived, undefined)
  assert.equal(m.files.read('global', latest.path)?.archived, 'history')
  fixture.model = async ({ route }) => {
    assert.equal(route.provider, 'old')
    return { summary: 'Cleaned' }
  }
  await m.organize('global')
  assert.equal(m.files.read('global', old.path)?.archived, 'heartbeat')
  assert.match(m.files.view('global').summary, /Updated section/)
})

test('records page through sessions and notes together while keeping candidates and hidden sources out', async (t) => {
  const { m, project, call, denied } = setup(t)
  denied.add('hidden')
  const hidden = m.files.append('global', 'session', { ...source, sessionId: 'hidden', time: 40 }, 'Hidden')
  m.files.append('global', 'candidate', { ...source, project, time: 42 }, 'Observation\n\n> Original', false)
  for (let time = 0; time < 31; time++) m.files.append('global', 'session', { ...source, time }, '# Session ' + time)
  m.files.publish(m.files.view('global'), 'Previous', { deferred: new Set([hidden.path]) })
  const note = m.files.append('global', 'note', { ...source, project, time: 31 }, 'Correction\n\npassword=private')
  const page = await call('records', personal)
  assert.equal(page.total, 32)
  assert.equal(page.entries.length, 30)
  assert.equal(page.entries[0].path, note.path)
  assert.equal(page.entries[0].project, 'Example')
  assert.equal(page.entries[0].pending, true)
  assert.equal(page.entries[0].excerpt, 'password=[REDACTED]')
  assert.equal(page.entries[1].title, 'Session 30')
  assert.equal(page.entries[1].pending, false)
  assert.deepEqual((await call('overview', personal)).recent, page.entries.slice(0, 3))
  assert.equal((await call('records', { ...personal, kind: 'all', offset: 30 })).entries.length, 2)
  assert.equal((await call('records', { ...personal, kind: 'note' })).total, 1)
  assert.equal((await call('records', { ...personal, kind: 'session' })).total, 31)
  assert.equal((await call('records', { ...personal, query: 'CORRECTION' })).total, 1)
  assert.equal((await call('records', { ...personal, query: 'private' })).total, 0)
  await assert.rejects(call('records', { ...personal, kind: 'candidate' }), /invalid_input/)
  await assert.rejects(call('records', { ...personal, kind: 'notes' }), /invalid_input/)
  await assert.rejects(call('records', { ...personal, offset: -1 }), /invalid_input/)
  await assert.rejects(call('list', { ...personal, kind: 'all' }), /invalid_input/)
  assert.equal((await call('list', { ...personal, kind: 'candidate' })).total, 1)
  const folder = await call('list', { ...personal, kind: 'notes' })
  assert.deepEqual(
    folder.entries.map((e: { kind: string }) => e.kind),
    ['candidate', 'note']
  )
  assert.ok(m.files.view('global').entries.every((e) => e.reads === 0))
})

test('overview links exact visible session references and counts unprocessed or skipped files separately', async (t) => {
  const { m, project, call, denied } = setup(t)
  const visible = m.files.append('global', 'session', source, '# Build password=private\n\nOutput')
  const hidden = m.files.append('global', 'session', { ...source, sessionId: 'hidden' }, 'Hidden')
  const similar = m.files.append('global', 'session', source, 'Unrelated')
  const note = m.files.append('global', 'note', source, 'Initial note')
  const summary = ['`' + visible.path + '`', visible.path, hidden.path, similar.path + '.bak', note.path].join('\n')
  m.files.publish(m.files.view('global'), summary)
  assert.deepEqual(
    (await call('overview', personal)).references.map((e: { path: string }) => e.path).sort(),
    [visible.path, hidden.path].sort()
  )
  m.files.edit('global', m.files.view('global').version, note.path, 'Changed')
  m.files.append('global', 'session', source, 'Pending session')
  m.files.append('global', 'note', { ...source, sessionId: 'hidden' }, 'Hidden note')
  m.files.append('global', 'candidate', { ...source, project }, 'Proposed', false)
  for (let i = 0; i < 9; i++) writeFileSync(join(m.state.directory, 'global/notes', i + '.md'), 'Invalid')
  denied.add('hidden')
  const data = await call('overview', personal)
  assert.deepEqual(data.counts, { session: 3, archive: 0, note: 1, candidate: 1 })
  assert.deepEqual(data.pendingCounts, { session: 1, note: 1 })
  assert.equal(data.skippedCount, 9)
  assert.equal(data.skipped.length, 8)
  assert.deepEqual(data.references, [])
  assert.equal(data.summary, '')
  denied.clear()
  const restored = await call('overview', personal)
  assert.deepEqual(
    restored.references.find((item: { path: string }) => item.path === visible.path),
    { path: visible.path, title: 'Build password=[REDACTED]', kind: 'session', time: 10, sessionId: source.sessionId }
  )
  denied.add('hidden')
  assert.equal((await call('entry', { ...personal, entry: note.path })).pending, true)
  assert.ok(m.files.view('global').entries.every((e) => e.reads === 0))
})

test('summary edits and restores require a current version, workspace and writable host', async (t) => {
  const { m, workspace, project, call, services, denied } = setup(t)
  m.files.publish(m.files.view(project), 'Before')
  const target = async () => {
    const { scope, cwd, version } = await call('overview', workspace)
    return { ...workspace, scope, cwd, version }
  }
  const edit = { ...(await target()), entry: 'SUMMARY.md', body: 'After' }
  await assert.rejects(call('edit', { ...edit, path: '/other' }), /project_unavailable/)
  await assert.rejects(call('edit', { ...edit, cwd: '/other' }), /project_unavailable/)
  await assert.rejects(call('edit', { ...edit, scope: 'global' }), /project_unavailable/)
  await assert.rejects(call('overview', { scope: project }), /invalid_input/)
  denied.add(workspace.workspaceId)
  await assert.rejects(call('edit', edit), /project_unavailable/)
  denied.clear()
  services.sandboxPolicy = { resolve: () => ({ mode: 'read-only' }) }
  assert.equal((await call('overview', workspace)).readOnly, true)
  await assert.rejects(call('edit', edit), /read_only/)
  delete services.sandboxPolicy
  await call('edit', edit)
  const updated = await call('overview', workspace)
  assert.equal(updated.summary, 'After')
  assert.ok(updated.updatedAt > 0)
  const snapshot = updated.snapshots[0]
  assert.deepEqual(await call('snapshot', { ...workspace, snapshot }), { summary: 'Before' })
  await assert.rejects(call('snapshot', { ...workspace, snapshot: '../old' }), /snapshot_unavailable/)
  await assert.rejects(call('restore', { ...edit, snapshot }), /conflict/)
  await assert.rejects(call('edit', edit), /conflict/)
  await call('restore', { ...(await target()), snapshot })
  assert.equal((await call('overview', workspace)).summary, 'Before')
  denied.add('global')
  await assert.rejects(call('overview', personal), /unavailable/)
})

test('context preview shares foreground logic, evidence stays local and candidate discard is not erasure', async (t) => {
  const { m, workspace, project, call, denied, agent } = setup(t)
  const origin = { ...source, project }
  m.files.publish(m.files.view('global'), '<!-- cobot-provider:0011223344556677 -->\nDefault')
  const note = m.files.append('global', 'candidate', origin, 'Draft\n\n> Human quote', true)
  m.files.publish(m.files.view('global'), m.files.view('global').summary, { decisions: [[note.path, 'Old']] })
  const pending = m.files.append('global', 'candidate', origin, 'Observation\n\n> Original', false)
  m.files.append(project, 'session', origin, '# Progress')
  const data = await call('overview', personal)
  assert.equal(data.summaryReadOnly, true)
  assert.doesNotMatch(data.summary, /cobot-provider/)
  const item = { ...personal, entry: note.path }
  const detail = await call('entry', item)
  assert.equal(detail.body, 'Old')
  assert.equal(detail.evidence, 'Human quote')
  assert.equal(detail.project, 'Example')
  await call('edit', { ...item, version: detail.version, body: 'Updated' })
  const session = { sessionId: agent.id }
  const preview = await call('context', session)
  assert.deepEqual(preview.sections, JSON.parse(m.context(agent).split('\n')[1]))
  assert.equal(preview.project, project)
  assert.equal(preview.workspaceId, workspace.workspaceId)
  assert.deepEqual(preview.sections[0].pendingNotes, ['Updated'])
  assert.equal(preview.sections[1].recent[0].title, '# Progress')
  assert.doesNotMatch(JSON.stringify(preview), /quote|Observation|Original|cobot-provider/)
  const candidate = { ...personal, entry: pending.path }
  denied.add(workspace.workspaceId)
  assert.equal((await call('context', session)).workspaceId, undefined)
  const original = await call('entry', candidate)
  assert.equal(original.project, '')
  assert.equal(original.evidence, 'Original')
  assert.equal(original.stated, false)
  await assert.rejects(call('discard', { ...item, version: original.version }), /invalid_input/)
  await assert.rejects(call('edit', { ...candidate, version: original.version, body: 'Made up' }), /invalid_input/)
  await call('discard', { ...candidate, version: original.version })
  assert.equal((await call('overview', personal)).counts.candidate, 0)
  assert.equal((await call('entry', item)).evidence, 'Human quote')
  assert.deepEqual(m.files.ranges('global'), [])
  denied.add(agent.id)
  await assert.rejects(call('context', session), /unavailable/)
})

test('forget blocks immediately, cleans both scopes and removes the named file despite a model rewrite', async (t) => {
  const { m, workspace, project, call, fixture } = setup(t)
  const origin = { ...source, project }
  const note = m.files.append('global', 'note', origin, 'Personal copy')
  m.files.append(project, 'session', origin, 'Project copy')
  for (const id of [project, 'global']) m.files.publish(m.files.view(id), 'Private')
  const hold = Promise.withResolvers<void>()
  fixture.model = async (request) => {
    assert.equal(request.kind, 'clean')
    await hold.promise
    const { files, eraseFiles } = request.input as { files: { path: string }[]; eraseFiles?: string[] }
    const personal = files.some((e) => e.path === note.path)
    assert.deepEqual(eraseFiles, personal ? [note.path] : undefined)
    const edits = personal ? { [note.path]: 'Must still be erased' } : {}
    return { complete: true, edits, summary: '' }
  }
  const version = (await call('overview', personal)).version
  try {
    await call('forget', { ...personal, version, entry: note.path })
    for (const target of [workspace, personal]) {
      const data = await call('overview', target)
      assert.equal(data.pending, true)
      assert.equal(data.summary, '')
      assert.deepEqual(data.snapshots, [])
      assert.deepEqual(data.references, [])
      assert.deepEqual(data.recent, [])
      assert.deepEqual(data.pendingCounts, { session: 0, note: 0 })
      await assert.rejects(call('records', target), /cleanup_pending/)
      await assert.rejects(call('list', { ...target, kind: 'note' }), /cleanup_pending/)
    }
  } finally {
    hold.resolve()
  }
  await m.pipeline.cleanup(project)
  await m.pipeline.cleanup('global')
  for (const id of [project, 'global']) {
    assert.equal(m.files.view(id).summary, '')
    assert.deepEqual(m.files.view(id).entries, [])
    assert.deepEqual(m.files.snapshots(id), [])
    assert.throws(() => m.files.append(id, 'note', origin, 'Revived'), /source_blocked/)
  }
})

test('an offline session erasure stays blocked for retry and the model sees the exact record', async (t) => {
  const { m, workspace, project, call, fixture } = setup(t)
  const entry = m.files.append(project, 'session', source, 'Remove this')
  m.files.publish(m.files.view(project), 'Published')
  let offline = true
  fixture.model = async ({ input }) => {
    const { files, eraseFiles } = input as { files: { path: string; body: string }[]; eraseFiles: string[] }
    assert.deepEqual(eraseFiles, [entry.path])
    assert.equal(files[0].body, 'Remove this')
    if (offline) throw Error('offline')
    return { complete: true, edits: {}, summary: '' }
  }
  const { scope, cwd, version } = await call('overview', workspace)
  await call('forget', { ...workspace, scope, cwd, version, entry: entry.path })
  await assert.rejects(m.pipeline.cleanup(scope), /offline/)
  const status = await call('overview', workspace)
  assert.equal(status.errors[0].code, 'offline')
  assert.equal(status.pending, true)
  assert.equal(status.summary, '')
  offline = false
  await m.pipeline.cleanup(scope)
  assert.equal((await call('overview', workspace)).pending, false)
  assert.deepEqual(m.files.view(project).entries, [])
})

test('the page distinguishes CoBot sources and suppresses them when CoBot is disabled', async (t) => {
  const { m, call, denied } = setup(t)
  await m.update({ cobotEnabled: true })
  m.cobot = {
    workspace: () => undefined,
    isCoBot: (id: string) => id === source.sessionId,
    origins: () => [],
    close() {},
    changed() {},
  } as never
  const entry = m.files.append('global', 'session', source, 'CoBot context')
  const item = { ...personal, entry: entry.path }
  assert.equal((await call('entry', item)).isCoBot, true)
  const cobot = { ...personal, origin: 'cobot' }
  const chat = { ...personal, origin: 'chat' }
  const ordinary = { ...source, sessionId: 'regular' }
  m.files.append('global', 'note', ordinary, 'CoBot context')
  m.files.append('global', 'note', source, 'Context update')
  for (let i = 1; i <= 30; i++) {
    const time = source.time + i
    m.files.append('global', 'note', { ...source, time }, 'Report ' + i)
    m.files.append('global', 'note', { ...ordinary, time }, 'Report ' + i)
  }
  const page = await call('records', cobot)
  assert.equal(page.total, 32)
  assert.equal(page.entries.length, 30)
  assert.ok(page.entries.every((e: { isCoBot: boolean }) => e.isCoBot))
  assert.equal((await call('records', { ...cobot, offset: 30 })).entries.length, 2)
  assert.equal((await call('records', { ...cobot, kind: 'note', query: 'CONTEXT' })).total, 1)
  assert.equal((await call('records', { ...chat, kind: 'session' })).total, 0)
  assert.equal((await call('records', chat)).total, 31)
  assert.equal((await call('records', { ...personal, origin: 'all' })).total, 63)
  await assert.rejects(call('records', { ...personal, origin: 'unrecognized' }), /invalid_input/)
  await assert.rejects(call('list', { ...cobot, kind: 'session' }), /invalid_input/)
  denied.add(source.sessionId)
  assert.equal((await call('records', cobot)).total, 0)
  denied.clear()
  await m.update({ cobotEnabled: false })
  await assert.rejects(call('entry', item), /unavailable/)
  assert.equal((await call('overview', personal)).counts.session, 0)
  assert.equal((await call('records', cobot)).total, 0)
  assert.equal((await call('records', personal)).total, 31)
})

test('interruption after deleting the last source cannot revive its summary or unmask personal copies', async (t) => {
  const { m, project, fixture } = setup(t)
  const origin = { ...source, project }
  const selected = m.files.append(project, 'session', origin, 'Project source')
  const copy = m.files.append('global', 'note', origin, 'Personal copy')
  for (const id of [project, 'global']) m.files.publish(m.files.view(id), 'Private')
  m.files.read(project, selected.path)
  m.files.forget(project, [origin], undefined, selected.path)
  fixture.model = async () => ({ complete: true, edits: {}, summary: '' })
  // File deletion survives a crash even though the accompanying SQLite
  // transaction rolls back. Fail on the first SQL statement after unlink.
  m.state.db.exec(`CREATE TRIGGER interrupt_cleanup BEFORE DELETE ON file_reads
    BEGIN SELECT RAISE(ABORT, 'interrupted'); END`)
  await assert.rejects(m.pipeline.cleanup(project), /interrupted/)
  m.state.db.exec('DROP TRIGGER interrupt_cleanup')
  assert.equal(m.files.pending(project), true)
  assert.equal(m.files.pending('global'), true)
  assert.deepEqual(m.files.view(project, true).entries, [])
  assert.deepEqual(m.files.view('global', true).entries, [copy])
  await m.pipeline.cleanup(project)
  await m.pipeline.cleanup('global')
  for (const id of [project, 'global']) {
    assert.equal(m.files.view(id).summary, '')
    assert.deepEqual(m.files.view(id).entries, [])
    assert.deepEqual(m.files.snapshots(id), [])
  }
})

test('forget propagates failures to record the privacy block', async (t) => {
  const { m, workspace, project, call } = setup(t)
  const entry = m.files.append(project, 'session', source, 'Session')
  const { scope, cwd, version } = await call('overview', workspace)
  m.files.forget = () => {
    throw Error('unsafe_file')
  }
  await assert.rejects(call('forget', { ...workspace, scope, cwd, version, entry: entry.path }), /unsafe_file/)
})

test('preview shows failed personal cleanup alongside available project context', async t => {
  const { m, agent, project, call } = setup(t)
  m.files.append(project, 'note', source, 'independent file')
  const lost = { ...source, sessionId: 'missing' }
  m.files.append('global', 'note', lost, 'personal alias')
  await assert.rejects(m.pipeline.forget('other', [lost], [lost]), /cleanup_pending/)
  const data = await call('context', { sessionId: agent.id })
  assert.deepEqual(data.blocked, [{ scope: 'global', missing: true }])
  assert.deepEqual(data.sections, JSON.parse(m.context(agent).split('\n')[1]))
  assert.deepEqual(data.sections[0].pendingNotes, ['independent file'])
  assert.doesNotMatch(JSON.stringify(data), /personal alias/)
})

test('a denied workspace masks a personal erasure immediately and defers disk changes until authorized', async t => {
  const { m, workspace, project, denied } = setup(t)
  const entry = m.files.append(project, 'note', { ...source, project }, 'alias')
  const file = join(m.state.directory, 'projects', project, entry.path)
  m.files.publish(m.files.view(project), 'alias')
  denied.add(workspace.workspaceId)
  m.files.forget('global', [source])
  m.files.clean(m.files.view('global', true), '', {})
  await m.organize(project)
  assert.equal(existsSync(file), true)
  assert.equal(m.files.view(project).summary, '')
  assert.deepEqual(m.files.search(project, 'alias', 0), [])
  denied.clear()
  await m.organize(project)
  assert.equal(existsSync(file), false)
  assert.deepEqual(m.snapshots(project), [])
})
