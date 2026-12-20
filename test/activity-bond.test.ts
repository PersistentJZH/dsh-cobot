import { strict as assert } from 'node:assert'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { Ledger } from '../src/bond-ledger.ts'
import { heartbeat } from '../src/bond-schedule.ts'
import { registerBond } from '../src/bond.ts'
import { digest } from '../src/domain.ts'
import type { Host, HostEvent } from '../src/host.ts'
import { ProjectMemory } from '../src/service.ts'
import { tempDirectory } from './temp-directory.ts'

function fixture(t: TestContext) {
  const dir = tempDirectory('activity-bond-')
  const sdk = join(dir, 'node_modules', '@deepseek-ai', 'dsh-session-store')
  mkdirSync(sdk, { recursive: true })
  writeFileSync(join(sdk, 'index.js'), `exports.appendPluginRecord = (session, type, data) => {
    const log = session.snapshotEvents()
    log.push({ type, data, time: Date.now(), seq: log.length })
  }`)
  const log: HostEvent[] = []
  const root = { id: 'bond', session: { id: 'bond', header: { createdAt: Date.now() },
    snapshotEvents: () => log, eventAt: seq => log[seq] } }
  const agents = new Map([['bond', root]])
  const listeners = new Map()
  const tools = []
  const rows = new Map(['tick', 'brief', 'alarm'].map(id => [id, {
    id, target: { kind: 'session', sessionId: 'bond' }, status: 'active', prompt: 'PRIVATE',
  }]))
  const services = {
    profileContext: { installAnchor: join(dir, 'index.js') },
    sessionController: { create: () => assert.fail('unexpected session creation') },
    sessions: { flush: async () => true },
    agentPresets: { presetForSession: () => 'memory-bond', register: () => () => {} },
    schedule: {
      view: async ({ id }) => rows.get(id),
      history: async ({ id }) => ({ records: [rows.get(id).lastDelivery] }),
    },
  }
  const ctx = {
    agents, get: name => services[name], inject() {}, on: (key, handler) => listeners.set(key, handler),
    tools: { include: provider => tools.push(provider), guard() {} }, systemPrompt: { section() {} },
    workingDirectory: { get: session => session.header.cwd }, logger: { warn() {} },
  } as unknown as Host
  const memory = new ProjectMemory(ctx, dir, async () => assert.fail('unexpected model request'))
  t.after(() => memory.close())
  const { state } = memory
  state.set('preferences', { bondEnabled: true, quietStart: '00:00', quietEnd: '00:00', workspaces: ['A'] })
  state.set('bondSession', root.id)
  state.set('bondSchedules', {
    tick: { type: 'heartbeat', workspaces: [] },
    brief: { type: 'briefing', contextBound: true, workspaces: [] },
    alarm: { type: 'reminder', contextBound: true, workspaces: [] },
  })
  const bond = memory.bond = registerBond(ctx, memory)
  const invoke = async (name, args) => {
    const tool = tools.flatMap(provider => provider.getAll(root)).find(tool => tool.name === name)
    return JSON.parse(await tool.execute(args, { agent: root }))
  }
  const emit = (type, data = {}) => {
    const event = { type, seq: log.length, time: Date.now(), data }
    log.push(event)
    listeners.get('session/event')(root.session, event)
  }
  function begin(id = 'tick') {
    emit('turn/start')
    const text = '[SCHEDULE REMINDER]\nHost\nschedule_id_json: ' + JSON.stringify(id) +
      '\noccurrence_at: now\nreminder_prompt_json: ' + JSON.stringify(id === 'tick' ? heartbeat.zh.prompt : 'PRIVATE')
    emit('user/message', { id: 'delivery-' + log.length, source: { kind: 'schedule' }, content: [{ type: 'text', text }] })
  }
  const end = () => emit('turn/end', { reason: { kind: 'completed' } })
  const activity = () => memory.activity.view({ source: 'bond' }).rows
  return { memory, state, dir, root, agents, services, rows, log, bond, invoke, emit, begin, end, activity }
}

test('one follow-up combines actual connector attempts and a flushed notice without retaining text', {
  skip: process.platform === 'win32',
}, async t => {
  const { dir, state, begin, emit, end, invoke, activity, bond, log } = fixture(t)
  const saved = process.env
  process.env = { ...saved, PATH: dir }
  t.after(() => { process.env = saved })
  writeFileSync(join(dir, 'gh'), `#!/bin/sh
case "$1" in
  api) echo 101;;
  search) echo '[{"title":"PRIVATE"}]';;
  run) printf '%13000s' 'PRIVATE';;
  *) exit 1;;
esac
`, { mode: 0o700 })
  const github = { origin: 'connector:GH', identity: digest('github.com/101') }
  const feishu = { origin: 'connector:FS', identity: 'unavailable' }
  state.set('bondConnectors', { github, feishu })
  begin()
  const read = (app, operation, params = {}) => invoke('bond_connector', { app, operation, params })
  assert.deepEqual((await read('github', 'list')).apps, ['github', 'feishu'])
  assert.match((await read('github', 'prs', { query: 'PRIVATE' })).text, /PRIVATE/)
  await read('github', 'logs', { repo: 'example/project', runId: 1 })
  assert.equal((await read('feishu', 'messages')).error, 'connector_unavailable')
  assert.deepEqual(await invoke('bond_notify', { text: 'PRIVATE' }), { published: true })
  await invoke('bond_notify', { text: 'Duplicate' })
  assert.deepEqual(activity(), [])
  end()
  assert.equal(activity().length, 1)
  const [row] = activity()
  assert.equal(row.kind, 'followup')
  assert.equal(row.status, 'partial')
  assert.equal(row.notified, true)
  assert.deepEqual(row.reads.map(r => [r.app, r.operation, r.status]), [
    ['github', 'prs', 'ok'], ['github', 'logs', 'truncated'], ['feishu', 'messages', 'failed'],
  ])
  assert.equal(row.reads[0].to - row.reads[0].from, 3600000)
  assert.equal(row.reads[1].from, undefined)
  const notice = log.find(e => e.type === 'plugin:memory-bond/notification')!
  assert.equal(bond.activityAccess().notice(notice.seq), true)
  assert.doesNotMatch(JSON.stringify(state.db.prepare('SELECT data FROM activity_log').all()),
    /PRIVATE|example\/project|connector:|unavailable/)
  // Even the grant that failed before tracking must remain in the visibility check.
  state.set('bondConnectors', { github, feishu: { ...feishu, origin: 'connector:replacement' } })
  assert.deepEqual(activity(), [])

  // A model response to an empty incremental window isn't a successful read.
  state.set('bondConnectors', { github: { ...github, since: Date.now() + 60000 } })
  begin()
  assert.equal((await read('github', 'prs', { query: 'PRIVATE' })).text, '[]')
  emit('assistant/message', { message: { content: [{ type: 'text', text: 'PRIVATE' }] } })
  end()
  assert.deepEqual(activity(), [])
  state.set('bondConnectors', { github })
  begin()
  await read('github', 'prs', { query: 'PRIVATE' })
  end()
  assert.deepEqual(activity().map(r => [r.kind, r.status, r.notified]), [['followup', 'complete', false]])
})

test('no foreground, idle, unknown schedule or failed read is logged as a successful check', async t => {
  const { begin, emit, end, invoke, activity, state } = fixture(t)
  begin()
  end()
  begin('unknown')
  emit('tool/call', { name: 'bond_task' })
  end()
  begin('brief')
  emit('user/message', { source: { kind: 'user' } })
  emit('tool/call', { name: 'bond_task' })
  end()
  assert.deepEqual(activity(), [])
  state.set('bondConnectors', { feishu: { origin: 'connector:FS', identity: 'unavailable' } })
  begin()
  const result = await invoke('bond_connector', { app: 'feishu', operation: 'messages' })
  assert.equal(result.error, 'connector_unavailable')
  end()
  assert.equal(activity()[0].status, 'failed')
  assert.equal(activity()[0].notified, false)
})

test('disabling activity or failing to persist it does not interrupt publication', async t => {
  const { begin, end, activity, state, log, invoke } = fixture(t)
  for (const enabled of [false, true]) {
    state.set('activityEnabled', enabled)
    if (enabled) state.db.exec(`CREATE TRIGGER reject_activity BEFORE INSERT ON activity_log
      BEGIN SELECT RAISE(ABORT, 'activity unavailable'); END`)
    begin('brief')
    assert.equal((await invoke('bond_notify', { text: 'PRIVATE' })).published, true)
    end()
    assert.deepEqual(activity(), [])
  }
  assert.equal(log.filter(e => e.type === 'plugin:memory-bond/notification').length, 2)
})

test('briefing results require a flushed, visible notification and are hidden after erasure', async t => {
  const { begin, end, activity, services, invoke, memory, agents, log } = fixture(t)
  const observe = t.mock.method(memory.activity, 'record')
  begin('brief')
  services.sessions.flush = async () => false
  assert.equal((await invoke('bond_notify', { text: 'PRIVATE' })).error, 'publication_failed')
  end()
  assert.equal(activity()[0].notified, false)
  assert.equal(activity()[0].status, 'failed')
  begin('brief')
  services.sessions.flush = async () => true
  await invoke('bond_notify', { text: 'PRIVATE' })
  assert.equal(observe.mock.callCount(), 1, 'the notice belongs to the turn and needs no separate recording callback')
  const seq = log.at(-1)!.seq
  end()
  assert.equal(activity().length, 2)
  assert.equal(activity()[0].kind, 'briefing')
  assert.equal(activity()[0].notified, true)
  memory.files.observedRanges = () => [{ sessionId: 'bond', start: seq, end: seq }]
  assert.equal(activity().length, 1)
  memory.files.observedRanges = () => []
  agents.delete('bond')
  assert.equal(activity().length, 1, 'a cold session is not started to read its notifications')
})

test('a reminder retry after failed flush records the original notification only once', async t => {
  const { services, rows, invoke, activity, log } = fixture(t)
  const due = new Date().toISOString()
  rows.get('alarm').lastDelivery = { messageId: 'alarm', scheduledAt: due, targetSessionId: 'bond' }
  const notify = () => invoke('bond_notify', { text: 'PRIVATE', reminders: [{ id: 'alarm', due }] })
  services.sessions.flush = async () => false
  assert.equal((await notify()).error, 'publication_failed')
  assert.deepEqual(activity(), [])
  services.sessions.flush = async () => true
  assert.equal((await notify()).published, true)
  assert.equal((await notify()).published, false)
  assert.equal(log.length, 1)
  assert.deepEqual(activity().map(row => [row.kind, row.notified]), [['reminder', true]])
})

test('task receipts have separate sequences and respect workspace archival', async t => {
  const { agents, services, state, bond, activity } = fixture(t)
  const ledger = new Ledger(state)
  const task = ledger.start('user', 0, 'direct', 2)
  const path = tempDirectory('activity-project-')
  const { row } = ledger.reserve(task.id, 'A', path, 'project', 1)
  const workspace = { id: 'A', path, sessionIds: [row.sessionId] }
  services.workspaceRegistry = { list: () => [workspace], get: () => workspace }
  agents.set(row.sessionId, { id: row.sessionId, session: {
    id: row.sessionId, header: { cwd: path, createdAt: Date.now() }, snapshotEvents: () => [],
  } })
  ledger.delivered(row, 'message', 'dispatch', { owner: 0, language: 'zh' })
  ledger.update(row, 'failed', true)
  await bond.changed()
  await bond.changed()
  assert.deepEqual(activity().map(r => [r.kind, r.report, r.status]), [
    ['task', 'failed', 'failed'], ['task', 'delegated', 'complete'],
  ])
  services.workspaceRegistry.archivedSessionIds = [row.sessionId]
  assert.deepEqual(activity(), [])
})

test('reading project results only uses pre-existing bindings and checks erasures again on each view', t => {
  const { state, services, memory, bond, emit, activity } = fixture(t)
  const ledger = new Ledger(state)
  const path = tempDirectory('activity-read-only-')
  const task = ledger.start('user', 0, 'direct', 2)
  const { row } = ledger.reserve(task.id, 'A', path, 'project', 1)
  const project = { sessionId: row.sessionId, workspace: 'A', status: 'complete' }
  const workspace = { id: 'A', path, sessionIds: [row.sessionId] }
  services.workspaceRegistry = { list: () => [workspace], get: () => workspace }
  // Restore two historical reports before the checkout has any local binding.
  for (const seq of [0, 1]) {
    emit('plugin:memory-bond/notification', {
      project, kind: 'complete', resultSeq: 7 + seq, text: 'PRIVATE', workspaces: [path],
    })
    memory.activity.record(() => ({
      kind: 'task', started: Date.now(), session: 'bond', start: seq, end: seq, task: row.sessionId,
      report: 'complete', notice: seq, origins: [path],
    }))
  }
  assert.deepEqual(activity(), [])
  assert.equal(memory.projects.boundId(path), undefined, 'reading the journal never binds this workspace')
  const scope = memory.project(path)!.id
  memory.projects.resolve = () => assert.fail('a journal lookup must not resolve or update a project')
  memory.files.ranges = memory.files.pending = () => assert.fail('a journal lookup must not recover a publication')
  const bound = t.mock.method(memory.projects, 'boundId')
  const access = bond.activityAccess()
  assert.ok(access.notice(0) && access.notice(1))
  assert.equal(bound.mock.callCount(), 1, 'cache erasure checks only for this synchronous view')
  assert.equal(activity().length, 2)
  writeFileSync(join(state.directory, 'projects', scope, '.publication.json'), '{}')
  assert.deepEqual(activity(), [], 'leave interrupted publication recovery to a normal project read')
  memory.files.observedRanges = id => id === scope ? [{ sessionId: row.sessionId, start: 7, end: 7 }] : []
  assert.equal(activity().length, 1)
  memory.files.observedRanges = id => id === 'global' ? [{ sessionId: row.sessionId, start: 8, end: 8 }] : []
  assert.equal(activity().length, 1)
  memory.files.observedRanges = id => id === 'global' ? null : []
  assert.equal(bond.activityAccess().notice(0), false)
  assert.deepEqual(activity(), [])
})
