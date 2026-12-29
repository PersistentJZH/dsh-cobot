import assert from 'node:assert/strict'
import { existsSync, linkSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import { test, type TestContext } from 'node:test'
import { cobotCrew } from '../src/cobot-crew.ts'
import { crewProjects } from '../src/cobot-crew-projects.ts'
import { crewSessions } from '../src/cobot-crew-sessions.ts'
import { CrewStore } from '../src/cobot-crew-store.ts'
import { Ledger } from '../src/cobot-ledger.ts'
import { projects } from '../src/cobot-projects.ts'
import type { Host, Session } from '../src/host.ts'
import { ProjectMemory } from '../src/service.ts'
import { tempDirectory } from './temp-directory.ts'

function fixture(t: TestContext) {
  const profile = tempDirectory('delete-bot-')
  const root: Session = { id: 'main', header: { createdAt: 1 }, inheritedEventCount: 0, snapshotEvents: () => [] }
  const rows = new Map<string, any>()
  const edits: string[] = []
  const access = { write: true, online: true }
  const schedule = {
    async view({ id }) {
      if (!access.online) throw Error('offline')
      return rows.get(id) ?? { code: 'schedule_not_found' }
    },
    async edit({ id, action, expectedUpdatedAt }, session) {
      assert.equal(session, root.id)
      assert.equal(expectedUpdatedAt, rows.get(id).updatedAt)
      assert.equal(action, 'delete')
      edits.push(id)
      return { deleted: rows.delete(id) }
    },
  }
  const services = {
    schedule,
    sandboxPolicy: { resolve: () => ({ mode: access.write ? 'workspace-write' : 'read-only' }) },
    workspaceRegistry: { list: () => [] },
  }
  const ctx: Host = {
    agents: new Map(), get: name => services[name], workingDirectory: { get: () => '' },
    systemPrompt: { section() {}, context() {} }, tools: { guard() {}, include() {} },
    logger: { warn() {} }, effect() {}, inject() {}, provide() {}, on() {},
  }
  function host() {
    const memory = new ProjectMemory(ctx, profile, async () => assert.fail('unexpected inference'))
    const { state } = memory
    const ledger = new Ledger(state)
    const open = () => access.write
    const project = crewProjects(memory, ledger, projects(memory, ledger, open), assert.fail, open, assert.fail)
    const service = cobotCrew(memory, project, open, async () => {})
    t.after(async () => { await service.removal.close(); await memory.close() })
    const store = new CrewStore(state)
    const call = (action: string, args = {}) => service.call({ action, ...args }, new AbortController().signal) as Promise<Record<string, any>>
    const list = async (room: string) => (await call('cleanupList')).items.find(row => row.room === room)
    return { state, store, ledger, service, call, list, memory }
  }
  const first = host()
  const { state, store } = first
  state.set('cobotSession', root.id)
  const room = store.saveBot({ name: 'Reviewer' }).id
  const plan = (id: string, owner = room) => {
    const marker = '[CoBot reminder] ' + id
    rows.set(id, { id, prompt: marker, target: { kind: 'session', sessionId: root.id }, updatedAt: 'first' })
    state.set('crewAutomations', { ...state.get('crewAutomations', {}), [id]: { owner, marker, title: 'Private', text: 'Reminder text' } })
  }
  const note = join(state.directory, 'crew', room + '.md')
  return { ...first, room, access, root, host, schedule, edits, rows, plan, note }
}

test('a failed local commit never modifies the note, grant or external schedule', async t => {
  const { state, store, room, call, plan, note, rows, edits } = fixture(t)
  store.saveNote(room, 'Private note', store.note(room).version)
  store.append(room, 'user', 'Private text')
  store.setSkills(room, ['saved'])
  plan('one')
  state.set('cobotConnectors', { github: { rooms: { [room]: 'allowed' } } })
  const { version } = await call('removePreview', { room })
  state.db.exec(`CREATE TRIGGER stop_deletion BEFORE INSERT ON cobot_crew_removals
    BEGIN SELECT RAISE(ABORT, 'test storage failure'); END`)
  await assert.rejects(call('remove', { room, version }), /test storage failure/)
  assert.equal(readFileSync(note, 'utf8'), 'Private note')
  assert.deepEqual(store.skillIds(room), ['saved'])
  assert.equal(store.messages(room, 1)[0].text, 'Private text')
  assert.ok(state.get('cobotConnectors', {}).github.rooms[room])
  assert.ok(state.get('crewAutomations', {}).one)
  assert.equal(rows.size, 1)
  assert.deepEqual(edits, [])
  state.db.exec('DROP TRIGGER stop_deletion')
  linkSync(note, note + '.link')
  await assert.rejects(call('remove', { room }), /unavailable/)
  assert.deepEqual(edits, [])
  assert.equal(store.name(room), 'Reviewer')
})

test('batch preview is read only, changes invalidate consent and busy or grouped bots stay protected', async t => {
  const { state, store, ledger, room, call, root, plan, edits } = fixture(t)
  const other = store.saveBot({ name: 'Other' }).id
  const group = store.saveGroup({ name: 'Team', members: [other, 'cobot'] }).id
  plan('one')
  store.append(room, 'user', 'Private text')
  const { items } = await call('removePreview', { rooms: [room, other, 'cobot'] })
  assert.equal(items[0].messages, 1)
  assert.equal(items[0].schedules, 1)
  assert.equal(items[1].blocked, 'in_group')
  assert.equal(items[2].blocked, 'unavailable')
  assert.doesNotMatch(JSON.stringify(items), /Private|Reminder text/)
  await assert.rejects(call('remove', { room: 'cobot' }), /invalid_input/)
  await assert.rejects(call('remove', { room: other }), /conflict/)
  await assert.rejects(call('remove', { room, projects: true }), /invalid_input/)
  await assert.rejects(call('remove', { room: group, projects: true, version: items[0].version }), /invalid_input/)
  store.append(room, room, 'New message')
  await assert.rejects(call('remove', { room, version: items[0].version }), /conflict/)
  const view = await call('removePreview', { room })
  const task = ledger.start('user', 1, 'crew/ready', 2, { session: root, room, botId: room })
  ledger.reserve(task.id, 'workspace', state.directory, 'work', 1)
  await assert.rejects(call('remove', { room, version: view.version, projects: true }), /conflict/)
  assert.equal((await call('removePreview', { room })).blocked, 'task_in_progress')
  await assert.rejects(call('remove', { room }), /task_in_progress/)
  assert.equal(store.name(room), 'Reviewer')
  assert.equal((await call('cleanupList')).items.length, 0)
  assert.deepEqual(edits, [])
})

test('deletion commits before host work, excludes concurrent retries, and recovers offline schedules after restart', async t => {
  const { state, room, store, host, call, plan, list, edits, schedule, note, rows, access } = fixture(t)
  const other = store.saveBot({ name: 'Other' }).id
  store.append(room, 'user', 'Private text')
  store.saveNote(room, 'Private note', store.note(room).version)
  plan('one')
  plan('two')
  plan('third', other)
  const peer = host()
  const slow = Promise.withResolvers<void>()
  const view = schedule.view
  schedule.view = async input => {
    if (input.id === 'one') await slow.promise
    if (input.id === 'two') throw Error('offline')
    return view(input)
  }
  const operation = call('remove', { room })
  assert.equal(peer.store.name(room), undefined)
  assert.equal(existsSync(note), false)
  assert.deepEqual(Object.keys(state.get('crewAutomations', {})), ['third'])
  assert.doesNotMatch(JSON.stringify(state.db.prepare('SELECT * FROM cobot_crew_removals').all()), /Private|Reviewer|Reminder text/)
  const running = await peer.list(room)
  assert.equal(running.active, true)
  await assert.rejects(peer.call('cleanupRetry', { room, version: running.version }), /conflict/)
  await assert.rejects(peer.call('send', { room, text: 'new prompt' }))
  slow.resolve()
  const result = await operation
  assert.equal(result.status, 'pending')
  assert.equal(result.failed, 1)
  assert.deepEqual(edits, ['one'])
  assert.equal((await list(room)).schedules, 1)
  schedule.view = view
  const restart = host()
  state.db.prepare('UPDATE cobot_crew_removals SET due=0 WHERE room=?').run(room)
  access.write = false
  restart.service.removal.poll()
  assert.ok(rows.has('two'))
  access.write = true
  restart.service.removal.poll()
  peer.service.removal.poll()
  await setImmediate()
  assert.deepEqual(edits, ['one', 'two'])
  assert.ok(rows.has('third'))
  const done = await restart.list(room)
  assert.equal(done.status, 'done')
  assert.equal(done.failed, 0)
  await assert.rejects(call('cleanupRetry', { room, version: done.version }), /conflict/)
})

test('manual retries freeze scope and protect reassigned or edited schedules', async t => {
  const { room, access, plan, call, list, rows, edits } = fixture(t)
  plan('edited')
  plan('reassigned')
  plan('gone')
  access.online = false
  assert.equal((await call('remove', { room })).failed, 3)
  const { version } = await list(room)
  await assert.rejects(call('cleanupRetry', { room, version: 'stale' }), /conflict/)
  await assert.rejects(call('cleanupRetry', { room, version, projects: true }), /conflict/)
  access.online = true
  rows.get('edited').prompt = 'owner took over'
  rows.get('reassigned').target.sessionId = 'somebody-else'
  rows.delete('gone')
  const result = await call('cleanupRetry', { room, version })
  assert.equal(result.retained, 2)
  assert.equal(result.failed, 0)
  assert.equal((await list(room)).status, 'done')
  assert.deepEqual(edits, [])
})

test('legacy scan needs explicit confirmation and cannot affect another room or group', async t => {
  const { state, store, room, root, ledger, list, call, plan, rows } = fixture(t)
  const other = store.saveBot({ name: 'Other' }).id
  const group = store.saveGroup({ name: 'Team', members: [room, other] }).id
  store.append(group, room, 'Earlier group message')
  store.saveGroup({ id: group, name: 'Team', members: [other, 'cobot'] })
  const task = (owner: string) => {
    const item = ledger.start('user', 1, 'crew/old/' + owner, 1, { session: root, room: owner, botId: room })
    ledger.closeTask(item.id, 'ended')
    return item.id
  }
  const old = task(room)
  const shared = task(group)
  plan('old')
  store.remove(room)
  state.set('crewSkills:' + room, ['old-skill'])
  const result = await list(room)
  assert.equal(result.status, 'legacy')
  assert.equal(result.tasks, 1)
  assert.equal(result.canDeep, false)
  assert.ok(rows.has('old'))
  assert.equal(ledger.taskRoom(old), room)
  assert.deepEqual(store.skillIds(room), ['old-skill'])
  await assert.rejects(call('cleanupRetry', { room, version: result.version, projects: true }), /invalid_input/)
  await call('cleanupRetry', { room, version: result.version })
  assert.equal(ledger.taskRoom(old), undefined)
  assert.equal(ledger.taskRoom(shared), group)
  assert.equal(store.messages(group, 1)[0].text, 'Earlier group message')
  assert.equal(store.name(other), 'Other')
  assert.deepEqual(store.skillIds(room), [])
  assert.equal(rows.size, 0)
})

test('a retry never removes a replacement note or a different room with the same name', async t => {
  const { room, store, call, list, note } = fixture(t)
  store.saveNote(room, 'Original', store.note(room).version)
  const unlink = t.mock.method(CrewStore.prototype, 'removeNote', () => { throw Error('retry later') })
  const result = await call('remove', { room })
  assert.equal(result.status, 'pending')
  unlink.mock.restore()
  unlinkSync(note)
  writeFileSync(note, 'Replacement')
  const replacement = store.saveBot({ name: 'Reviewer' }).id
  const { version } = await list(room)
  const retried = await call('cleanupRetry', { room, version })
  assert.equal(retried.retained, 1)
  assert.equal(readFileSync(note, 'utf8'), 'Replacement')
  assert.equal(store.name(replacement), 'Reviewer')
})

test('a newer worker fences an expired deletion before a delayed host response can act', async t => {
  const { room, schedule, plan, call, host, state, edits, list } = fixture(t)
  const peer = host()
  plan('late')
  const delayed = Promise.withResolvers<void>()
  const view = schedule.view
  schedule.view = async input => {
    const stale = await view(input)
    await delayed.promise
    return stale
  }
  const old = call('remove', { room })
  schedule.view = view
  state.db.prepare('UPDATE cobot_crew_removals SET due=0 WHERE room=?').run(room)
  peer.service.removal.poll()
  await setImmediate()
  assert.equal((await list(room)).status, 'done')
  delayed.resolve()
  await old
  assert.deepEqual(edits, ['late'])
  assert.equal((await list(room)).status, 'done')
})

test('a schedule retry never revisits a previously protected session', async t => {
  const { room, root, access, memory, store, state, plan, call, host, list } = fixture(t)
  const session = { ...root, id: 'private' }
  store.setWorkspaces(room, ['docs'], ['docs'])
  crewSessions(memory).created(room, { id: 'docs', path: state.directory }, session)
  const lookup = memory.ctx.get
  let probes = 0
  t.mock.method(memory.ctx, 'get', name => {
    if (name === 'sessionQuery') { probes++; return {} }
    if (name === 'sessionController') return {}
    return lookup(name)
  })
  plan('offline')
  access.online = false
  const first = await call('remove', { room })
  assert.equal(first.retained, 1)
  assert.equal(first.failed, 1)
  assert.ok(probes > 0)
  access.online = true
  const restart = host()
  probes = 0
  state.db.prepare('UPDATE cobot_crew_removals SET due=0 WHERE room=?').run(room)
  restart.service.removal.poll()
  await setImmediate()
  assert.equal(probes, 0)
  const record = await list(room)
  assert.equal(record.status, 'retained')
  assert.equal(record.failed, 0)
  assert.equal(record.native, 1)
  assert.equal(record.retained, 1)
})
