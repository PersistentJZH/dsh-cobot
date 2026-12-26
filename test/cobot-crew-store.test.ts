import { strict as assert } from 'node:assert'
import { existsSync, linkSync, readFileSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { botAllows, CrewStore } from '../src/cobot-crew-store.ts'
import { Ledger } from '../src/cobot-ledger.ts'
import { State } from '../src/state.ts'
import { tempDirectory } from './temp-directory.ts'

function fixture(t: TestContext, profile = tempDirectory('crew-')) {
  const state = new State(profile)
  t.after(() => state.close())
  const store = new CrewStore(state)
  const path = (id: string) => join(state.directory, 'crew', id + '.md')
  return { state, store, profile, path }
}

test('adding session references preserves existing task quotes across restarts', t => {
  const { state, store } = fixture(t)
  const room = store.saveBot({ name: 'Reviewer' }).id
  const start = store.append(room, 'user', 'Review')
  const old = store.append(room, 'user', 'Status?', undefined, undefined, undefined, start.id)
  state.db.exec('ALTER TABLE cobot_crew_references DROP COLUMN sessionId')
  const upgraded = new CrewStore(state)
  const recent = upgraded.append(room, 'user', 'Continue', undefined, undefined, undefined, start.id, 'session-a')
  assert.deepEqual(new CrewStore(state).messages(room, 2), [old, recent])
})

test('reply pointers are local to an owner request and disappear with the request', t => {
  const { store } = fixture(t)
  const room = store.saveBot({ name: 'Reviewer' }).id
  const other = store.saveBot({ name: 'Another reviewer' }).id
  const request = store.append(room, 'user', 'Review the changes')
  const reply = (id: string, target: number) => store.append(id, id, 'Reviewed', undefined, undefined, undefined, target)
  const answer = reply(room, request.id)
  assert.equal(answer.replyTo, request.id)
  assert.throws(() => reply(other, request.id), /conflict/)
  assert.throws(() => reply(room, answer.id), /conflict/)
  assert.equal(store.messages(other, 10).length, 0)
  assert.equal(store.messages(room, 1)[0].replyTo, request.id)
  store.removeMessage(room, request.id)
  assert.equal(store.messages(room, 1)[0].text, 'Reviewed')
  assert.equal(store.messages(room, 1)[0].replyTo, undefined)
})

test('a fresh profile only has CoBot, with no duplicate main conversation', t => {
  const { state, store } = fixture(t)
  assert.deepEqual(store.bots(), [{ id: 'cobot', name: 'CoBot', role: '', instructions: '', avatar: 0, access: 'work' }])
  assert.deepEqual(store.groups(), [])
  assert.deepEqual(store.recent(20), [])
  for (const run of [
    () => store.saveBot({ id: 'cobot', name: 'Edited' }), () => store.remove('cobot'),
    () => store.note('cobot'), () => store.messages('cobot', 10), () => store.append('cobot', 'user', 'test'),
  ]) assert.throws(run, /invalid_input/)
  state.set('petOptions', { nickname: 'Team Lead' })
  assert.equal(store.bots()[0].name, 'Team Lead')
  for (const name of ['cobot', 'TEAM lead', 'ALL', 'everyone', '全员', '所有人', 'user'])
    assert.throws(() => store.saveBot({ name }), /conflict/)
  const bot = store.saveBot({ name: 'Reviewer' })
  const group = store.saveGroup({ name: 'Editors', members: ['cobot', bot.id] })
  for (const nickname of ['reviewer', 'Ｒeviewer', 'Editors', '全员', '所有人', 'bad@name']) {
    state.set('petOptions', { nickname })
    assert.deepEqual(store.bots().map(item => item.name), ['CoBot', 'Reviewer'])
  }
  state.set('petOptions', { nickname: 'reviewer' })
  store.saveBot({ id: bot.id, name: 'Editor' })
  assert.equal(store.bots()[0].name, 'reviewer')
  assert.deepEqual(store.groups(), [group])
})

test('bot names remain unambiguous and partial edits preserve the latest settings', t => {
  const { store, profile } = fixture(t)
  const second = fixture(t, profile).store
  const bot = store.saveBot({ name: '  Release  Reviewer ', instructions: 'Check the sources.' })
  assert.equal(bot.name, 'Release Reviewer')
  assert.equal(bot.access, 'chat')
  assert.equal(bot.avatar, 1)
  assert.throws(() => second.saveBot({ name: 'release REVIEWER' }), /conflict/)
  assert.throws(() => second.saveBot({ name: 'Ｒelease Reviewer' }), /conflict/)
  for (const name of ['', 'a@b', '＠team', 'one\ntwo', 'x\u200b', 'x'.repeat(33)])
    assert.throws(() => second.saveBot({ name }), /invalid_input/)
  for (const edit of [{ avatar: 0 }, { avatar: 16 }, { avatar: 1.5 }, { access: 'admin' }, { role: 3 },
    { instructions: 'x'.repeat(2401) }]) assert.throws(() => second.saveBot({ id: bot.id, ...edit }), /invalid_input/)
  store.saveBot({ id: bot.id, workspaceIds: ['qa'], avatar: 5 }, ['qa'])
  second.saveBot({ id: bot.id, role: '发布审核' })
  assert.deepEqual(store.bots()[1], { ...bot, role: '发布审核', avatar: 5, access: 'work', workspaceIds: ['qa'] })
  assert.equal(fixture(t).store.bots().length, 1)
})

test('desktop pet alerts default on and only an explicit edit changes the bot setting', t => {
  const { store, profile } = fixture(t)
  const bot = store.saveBot({ name: 'Reviewer', workspaceIds: ['qa'] }, ['qa'])
  assert.equal(bot.petMuted, undefined)
  const { id } = bot
  store.saveBot({ id, petMuted: true })
  const peer = fixture(t, profile).store
  assert.deepEqual(peer.saveBot({ id, role: 'QA' }), { ...bot, petMuted: true, role: 'QA' })
  assert.throws(() => store.saveBot({ id, petMuted: 'false' }), /invalid_input/)
  assert.deepEqual(store.saveBot({ id, petMuted: false }), { ...bot, role: 'QA' })
})

test('classic and comic bot portraits round-trip across profile edits', t => {
  const { store, profile } = fixture(t)
  const { id } = store.saveBot({ name: 'Reviewer', avatar: 6 })
  const peer = fixture(t, profile).store
  assert.equal(peer.bots()[1].avatar, 6)
  for (const avatar of [7, 8, 9, 10, 11, 12, 13, 14, 15, 1, 2, 3, 4, 5]) {
    store.saveBot({ id, avatar })
    peer.saveBot({ id, role: 'QA' })
    assert.equal(store.bots()[1].avatar, avatar)
  }
})

test('workspace grants are explicit, limited to available choices and independent of concurrent profile edits', t => {
  const { store, profile } = fixture(t)
  const peer = fixture(t, profile).store
  const available = ['qa', 'dev']
  const bot = store.saveBot({ name: 'Reviewer' }, available)
  const group = store.saveGroup({ name: 'Testing', members: [bot.id, 'cobot'] })
  assert.deepEqual(bot.workspaceIds, [])
  assert.equal(botAllows(store.bots()[0], 'qa'), false)
  assert.equal(botAllows(store.bots(['qa'])[0], 'qa'), true)
  assert.equal(botAllows(bot, 'qa'), false)
  assert.equal(botAllows({ ...bot, access: 'work', workspaceIds: undefined }, 'qa'), false)
  assert.throws(() => store.saveBot({ name: 'Implicit', access: 'work' }, available), /invalid_input/)
  assert.throws(() => store.saveBot({ id: bot.id, access: 'work' }, available), /invalid_input/)
  assert.throws(() => store.saveBot({ id: bot.id, workspaceIds: ['qa'] }), /workspace_unavailable/)
  for (const id of ['cobot', group.id])
    assert.throws(() => store.setWorkspaces(id, ['qa'], available), /invalid_input/)
  for (const workspaceIds of [null, 42, 'qa', [0], [{}], [''], [' qa ']]) {
    assert.throws(() => store.saveBot({ id: bot.id, workspaceIds }, available), /invalid_input/)
    assert.throws(() => store.setWorkspaces(bot.id, workspaceIds, available), /invalid_input/)
  }
  assert.throws(() => store.setWorkspaces(bot.id, undefined, available), /invalid_input/)
  const updated = peer.saveBot({ id: bot.id, role: 'QA', workspaceIds: ['qa', 'qa'] }, available)
  assert.deepEqual(updated.workspaceIds, ['qa'])
  assert.equal(botAllows(updated, 'qa'), true)
  assert.equal(botAllows(updated, 'dev'), false)
  assert.throws(() => store.setWorkspaces(bot.id, ['dev', 'outside'], available), /workspace_unavailable/)
  assert.throws(() => store.saveBot({ id: bot.id, name: 'Stale', workspaceIds: ['qa'] }, ['dev']), /workspace_unavailable/)
  assert.deepEqual(store.bots()[1], updated)
  peer.organize(bot.id, 'pin', true)
  store.setWorkspaces(bot.id, ['dev', 'dev'], available)
  assert.deepEqual(peer.bots()[1], { ...updated, workspaceIds: ['dev'], pinned: true })
  peer.setWorkspaces(bot.id, [], [])
  const revoked = store.saveBot({ id: bot.id, tags: ['QA'] }, available)
  assert.equal(revoked.access, 'chat')
  assert.deepEqual(revoked.workspaceIds, [])
  store.setWorkspaces(bot.id, ['dev'], available)
  assert.deepEqual(peer.saveBot({ id: bot.id, access: 'chat' }).workspaceIds, [])
})

test('editing a workspace in a stale window preserves hidden grants and concurrent changes', t => {
  const { store, profile } = fixture(t)
  const peer = fixture(t, profile).store
  const available = ['qa', 'dev', 'ops']
  const room = store.saveBot({ name: 'Inspector', workspaceIds: ['qa', 'hidden'] }, [...available, 'hidden']).id
  const edit = (add: string[], remove: string[]) => store.setWorkspaces(room, undefined, available, { add, remove })
  const grants = () => peer.bots()[1].workspaceIds
  assert.equal(peer.setWorkspaces(room, undefined, available, { add: ['ops'], remove: ['qa'] }), true)
  assert.equal(edit(['dev'], []), false)
  assert.deepEqual(grants(), ['hidden', 'ops', 'dev'])
  assert.throws(() => edit(['qa'], ['qa']), /invalid_input/)
  assert.throws(() => edit(['missing'], ['dev']), /workspace_unavailable/)
  assert.throws(() => edit([], ['hidden']), /workspace_unavailable/)
  assert.deepEqual(grants(), ['hidden', 'ops', 'dev'])
  assert.equal(edit([], ['dev']), true)
  assert.equal(edit([], ['dev']), false)
  assert.deepEqual(grants(), ['hidden', 'ops'])
})

test('only legacy work-enabled bots snapshot their workspaces, once even when none are available', t => {
  const { store, state, profile } = fixture(t)
  const bot = store.saveBot({ name: 'Legacy', tags: ['test'] })
  const chat = store.saveBot({ name: 'Chat' })
  const scoped = store.saveBot({ name: 'Scoped', workspaceIds: ['qa'] }, ['qa'])
  store.organize(bot.id, 'pin', true)
  const legacy = state.db.prepare(`UPDATE cobot_crew_rooms
    SET data=json_remove(json_set(data, '$.access', ?), '$.workspaceIds') WHERE id=?`)
  legacy.run('work', bot.id)
  legacy.run('chat', chat.id)
  store.migrateWorkspaces(['qa', 'dev', 'qa'])
  const peer = fixture(t, profile).store
  peer.migrateWorkspaces(['future'])
  const [, migrated, privateBot, unchanged] = peer.bots()
  assert.deepEqual(migrated, { ...bot, access: 'work', workspaceIds: ['qa', 'dev'], pinned: true })
  assert.equal(botAllows(migrated, 'future'), false)
  assert.equal(botAllows(privateBot, 'qa'), false)
  assert.deepEqual(unchanged, scoped)
  legacy.run('work', chat.id)
  peer.migrateWorkspaces([])
  store.migrateWorkspaces(['future'])
  assert.deepEqual(store.bots()[2], chat)
})

test('independent grants retain the old allowed intersection, including currently unregistered IDs', t => {
  const { store, state, profile } = fixture(t)
  const peer = fixture(t, profile).store
  const ids = ['qa', 'dev', 'offline']
  const mixed = store.saveBot({ name: 'Tester', workspaceIds: ids, tags: ['QA'] }, ids)
  const hidden = store.saveBot({ name: 'Author', workspaceIds: ['dev'] }, ids)
  const group = store.saveGroup({ name: 'Team', members: [mixed.id, hidden.id] })
  peer.organize(mixed.id, 'pin', true)
  const preferences = { workspaces: ['qa', 'offline'], excludedWorkspaces: ['qa'] }
  state.set('preferences', preferences)
  store.migrateWorkspaces(['qa'])
  assert.deepEqual(peer.bots().slice(1), [
    { ...mixed, workspaceIds: ['qa', 'offline'], pinned: true },
    { ...hidden, access: 'chat', workspaceIds: [] },
  ])
  assert.deepEqual(peer.groups(), [group])
  assert.deepEqual(state.get('preferences', {}), preferences)

  // An already-open second window must not trim independent grants again.
  peer.setWorkspaces(hidden.id, ['dev'], ids)
  state.set('preferences', { workspaces: [] })
  peer.migrateWorkspaces([])
  assert.deepEqual(store.bots()[1].workspaceIds, ['qa', 'offline'])
  assert.deepEqual(store.bots()[2], hidden)
  const reopened = fixture(t, profile).store
  reopened.migrateWorkspaces([])
  assert.deepEqual(reopened.bots(), store.bots())
})

test('excluded IDs are removed before registry startup while older broad grants wait for a snapshot', t => {
  const { store, state, profile } = fixture(t)
  const ids = ['qa', 'dev']
  const scoped = store.saveBot({ name: 'Reviewer', workspaceIds: ids }, ids)
  const broad = store.saveBot({ name: 'Legacy' })
  state.db.prepare(`UPDATE cobot_crew_rooms SET data=json_remove(json_set(data, '$.access', 'work'), '$.workspaceIds')
    WHERE id=?`).run(broad.id)
  state.set('preferences', { excludedWorkspaces: ['dev'] })
  store.migrateWorkspaces()
  assert.deepEqual(store.bots()[1], { ...scoped, workspaceIds: ['qa'] })
  assert.equal(store.bots()[2].workspaceIds, undefined)
  assert.equal(botAllows(store.bots()[2], 'qa'), false)

  const peer = fixture(t, profile).store
  peer.setWorkspaces(scoped.id, ['dev'], ids)
  peer.migrateWorkspaces(['qa'])
  store.migrateWorkspaces(ids)
  assert.deepEqual(store.bots().slice(1), [
    { ...scoped, workspaceIds: ['dev'] },
    { ...broad, access: 'work', workspaceIds: ['qa'] },
  ])
})

test('an empty allowlist revokes old grants and the migration marker rolls back with the grants', t => {
  const { store, state, profile } = fixture(t)
  const bot = store.saveBot({ name: 'Reviewer', workspaceIds: ['qa'] }, ['qa'])
  state.set('preferences', { workspaces: [] })
  assert.throws(() => state.write(() => {
    store.migrateWorkspaces([])
    assert.deepEqual(store.bots()[1].workspaceIds, [])
    throw Error('rollback')
  }), /rollback/)
  assert.deepEqual(store.bots()[1], bot)
  fixture(t, profile).store.migrateWorkspaces([])
  assert.deepEqual(store.bots()[1], { ...bot, access: 'chat', workspaceIds: [] })
  state.set('preferences', { workspaces: ['qa'] })
  store.migrateWorkspaces(['qa'])
  assert.equal(botAllows(store.bots()[1], 'qa'), false)
})

test('room tags normalize, round-trip across windows and stay independent from settings and pins', t => {
  const { store, profile } = fixture(t)
  const peer = fixture(t, profile).store
  const bot = store.saveBot({ name: 'Reviewer', tags: [' ＃ #ＱＡ ', 'qa', '##  API    Team ', '🐟'.repeat(32)] })
  assert.deepEqual(bot.tags, ['QA', 'API Team', '🐟'.repeat(32)])
  const group = peer.saveGroup({ name: 'Launch', members: [bot.id, 'cobot'], tags: ['发布'] })
  peer.organize(bot.id, 'pin', true)
  store.saveBot({ id: bot.id, role: 'Review changes', workspaceIds: ['w'] }, ['w'])
  peer.organize(bot.id, 'tags', [' #测试 ', '测试'])
  assert.deepEqual(store.bots()[1], { ...bot, tags: ['测试'], pinned: true, role: 'Review changes', access: 'work', workspaceIds: ['w'] })
  assert.deepEqual(store.saveGroup({ id: group.id, goal: 'Review' }), { ...group, goal: 'Review' })
  assert.deepEqual(peer.saveGroup({ id: group.id, tags: [] }).tags, [])
  assert.deepEqual(store.recent(1).map(item => item.room), [bot.id])
  peer.organize(bot.id, 'pin', false)
  assert.deepEqual(store.recent().map(item => item.room), [group.id, bot.id])
  const max = Array.from({ length: 24 }, (_, i) => 'Tag ' + i)
  assert.deepEqual(peer.saveGroup({ id: group.id, tags: max }).tags, max)
  store.organize(group.id, 'tags', max.toReversed())
  for (const tags of [null, 1, 'QA', ['  '], ['##'], [1], ['two\nlines'], ['a\u200b'], ['password=example_secret'],
    ['🐟'.repeat(33)], [...max, 'extra']]) {
    assert.throws(() => store.saveBot({ id: bot.id, tags }), /invalid_input/)
    assert.throws(() => store.organize(group.id, 'tags', tags), /invalid_input/)
  }
  assert.deepEqual(store.bots()[1].tags, ['测试'])
  assert.deepEqual(peer.groups()[0].tags, max.toReversed())
})

test('bots accept up to three distinct tags on creation, profile save and sidebar edits', t => {
  const { store } = fixture(t)
  const tags = ['研发', 'QA', 'API Team', 'Release']
  assert.throws(() => store.saveBot({ name: 'Reviewer', tags }), /invalid_input/)
  const bot = store.saveBot({ name: 'Reviewer', tags: [...tags.slice(0, 3), '＃ｑａ'] })
  assert.deepEqual(bot.tags, tags.slice(0, 3))
  assert.throws(() => store.saveBot({ id: bot.id, name: 'Other', tags }), /invalid_input/)
  assert.throws(() => store.organize(bot.id, 'tags', tags), /invalid_input/)
  assert.deepEqual(store.bots()[1], bot)
  store.organize(bot.id, 'tags', [...tags.slice(1), '#API   Team'])
  assert.deepEqual(store.bots()[1].tags, tags.slice(1))
  assert.deepEqual(store.saveBot({ id: bot.id, tags: [] }).tags, [])
})

test('older bot tags survive unrelated edits until explicitly reduced to three', t => {
  const { state, store, profile } = fixture(t)
  const { id } = store.saveBot({ name: 'Legacy' })
  const tags = ['研发', 'QA', 'API Team', 'Release', 'Docs']
  state.db.prepare("UPDATE cobot_crew_rooms SET data=json_set(data, '$.tags', json(?)) WHERE id=?")
    .run(JSON.stringify(tags), id)
  const peer = fixture(t, profile).store
  peer.organize(id, 'pin', true)
  peer.setWorkspaces(id, ['qa'], ['qa'])
  assert.deepEqual(store.saveBot({ id, role: 'Reviewer' }).tags, tags)
  const updated = store.saveBot({ ...store.bots()[1], name: 'Renamed' }, ['qa'])
  assert.deepEqual(updated.tags, tags)
  assert.equal(updated.pinned, true)
  assert.deepEqual(updated.workspaceIds, ['qa'])
  assert.throws(() => peer.organize(id, 'tags', tags.slice(1)), /invalid_input/)
  assert.throws(() => peer.saveBot({ id, tags: tags.toReversed() }), /invalid_input/)
  assert.deepEqual(store.bots()[1].tags, tags)
  peer.organize(id, 'tags', tags.slice(0, 3))
  assert.deepEqual(store.bots()[1].tags, tags.slice(0, 3))
  assert.throws(() => store.saveBot({ id, tags }), /invalid_input/)
})

test('old reply settings disappear without touching group history, notes or membership', t => {
  const { store, state, profile } = fixture(t)
  const bot = store.saveBot({ name: 'Reviewer' })
  const group = store.saveGroup({ name: 'QA', members: ['cobot', bot.id], tags: ['launch'], goal: 'Review' })
  const message = store.append(group.id, bot.id, 'Ready')
  store.saveNote(group.id, 'Group note', store.note(group.id).version)
  store.organize(group.id, 'pin', true)
  const old = state.db.prepare("UPDATE cobot_crew_rooms SET data=json_set(data,'$.lead',?,'$.mode',?) WHERE id=?")
  for (const mode of ['at', 'all', 'lead']) {
    old.run(bot.id, mode, group.id)
    const reopened = fixture(t, profile).store
    assert.deepEqual(reopened.groups(), [{ ...group, pinned: true }])
    assert.deepEqual(reopened.messages(group.id, 10), [message])
    assert.equal(reopened.note(group.id).text, 'Group note')
    assert.deepEqual(reopened.saveGroup({ id: group.id, lead: bot.id, mode }), { ...group, pinned: true })
  }
})

test('groups need distinct existing bots and release a member before deletion', t => {
  const { store } = fixture(t)
  const a = store.saveBot({ name: 'A' }).id
  const b = store.saveBot({ name: 'B' }).id
  const members = [a, b]
  for (const edit of [{ members: [a] }, { members: [a, a] }, { members: [a, 'unknown'] },
    { goal: 1 }, { id: a }])
    assert.throws(() => store.saveGroup({ name: 'Launch', members, ...edit }), /invalid_input/)
  const group = store.saveGroup({ name: 'Launch', members })
  assert.deepEqual(group, { id: group.id, name: 'Launch', members, goal: '' })
  assert.throws(() => store.saveBot({ id: group.id, name: 'Bot' }), /invalid_input/)
  assert.throws(() => store.saveGroup({ name: 'Other', members: [a, group.id] }), /invalid_input/)
  assert.throws(() => store.remove(a), /conflict/)
  const edited = store.saveGroup({ id: group.id, members: ['cobot', b], goal: 'Review' })
  assert.deepEqual(store.groups(), [edited])
  assert.throws(() => store.append(group.id, a, 'no longer in group'), /invalid_input/)
  assert.equal(store.append(group.id, 'cobot', 'ok').sender, 'cobot')
  store.remove(a)
  assert.throws(() => store.saveBot({ id: a, name: 'A' }), /unavailable/)
  assert.deepEqual(store.bots().map(bot => bot.id), ['cobot', b])
})

test('message cursors, latest previews, and individual deletion respect the room boundary', t => {
  const { store, profile } = fixture(t)
  const bot = store.saveBot({ name: 'Writer' }).id
  const group = store.saveGroup({ name: 'Team', members: [bot, 'cobot'] }).id
  assert.deepEqual(store.recent(2).map(item => [item.room, item.id]), [[group, 0], [bot, 0]])
  assert.throws(() => store.append(bot, 'cobot', 'wrong DM'), /invalid_input/)
  assert.throws(() => store.append(group, 'outsider', 'wrong group'), /invalid_input/)
  for (const text of ['  ', '\0', 'x'.repeat(24001)]) assert.throws(() => store.append(bot, 'user', text), /invalid_input/)
  const first = store.append(bot, 'user', 'draft')
  const shared = store.append(group, bot, 'public')
  const second = store.append(bot, bot, 'v1')
  const third = store.append(bot, 'user', 'revise')
  const peer = fixture(t, profile).store
  assert.deepEqual(peer.messages(bot, 2), [second, third])
  assert.deepEqual(peer.messages(bot, 2, second.id), [first])
  assert.deepEqual(peer.recent(2), [third, shared])
  assert.throws(() => peer.messages(bot, -1), /invalid_input/)
  assert.throws(() => peer.messages(bot, 1, 0), /invalid_input/)
  assert.throws(() => peer.removeMessage(group, third.id), /unavailable/)
  peer.removeMessage(bot, third.id)
  assert.deepEqual(store.recent(1), [second])
  store.remove(group)
  assert.deepEqual(peer.messages(bot, 20), [first, second])
  assert.deepEqual(peer.recent(10), [second])
  assert.ok(peer.append(bot, bot, 'v2').id > third.id)
})

test('recent previews keep whole characters and leave the full message in the chat', t => {
  const { store } = fixture(t)
  const bot = store.saveBot({ name: 'Writer' }).id
  const preview = '字'.repeat(119) + '🐟'
  const sent = store.append(bot, 'user', preview + ' more text')
  assert.equal(store.recent()[0].text, preview)
  assert.deepEqual(store.messages(bot, 1), [sent])
})

test('an explicit task reference can become an instruction only for that task', t => {
  const { state, store } = fixture(t)
  const room = store.saveBot({ name: 'Reviewer' }).id
  const session = { id: 'main', header: { createdAt: 1 }, inheritedEventCount: 0, snapshotEvents: () => [] }
  const ledger = new Ledger(state)
  const create = (name: string) => store.append(room, 'user', name,
    ledger.start('user', 1, 'crew/' + name, 2, { session, room }).id)
  const first = create('first')
  const other = create('other')
  const quote = store.append(room, 'user', 'Check both screens', undefined, undefined, undefined, first.id)
  assert.deepEqual(store.supplements(room, first.id), [])
  assert.throws(() => store.bindFollowUp(room, other.id, quote.id), /conflict/)
  store.bindFollowUp(room, first.id, quote.id)
  assert.throws(() => store.bindFollowUp(room, first.id, quote.id), /conflict/)
  assert.deepEqual(store.supplements(room, first.id), [quote.text])
  assert.deepEqual(store.supplements(room, other.id), [])
  assert.equal(store.messages(room, 1)[0].replyTo, first.id)
})

test('a retried project task is recorded once and can never disclose a message to a different room', t => {
  const { state, store, profile } = fixture(t)
  const bot = store.saveBot({ name: 'Dev', workspaceIds: ['w'] }, ['w']).id
  const other = store.saveBot({ name: 'Other' }).id
  assert.throws(() => store.append(bot, 'user', 'test', 'missing'), /unavailable/)
  const session = { id: 'main', header: { createdAt: 1 }, inheritedEventCount: 0, snapshotEvents: () => [] }
  const ledger = new Ledger(state)
  const task = ledger.start('user', 1, 'crew/request', 3, { session, room: bot })
  assert.throws(() => store.append(bot, bot, 'automatic text', task.id), /invalid_input/)
  const entry = store.append(bot, 'user', 'do this', task.id)
  const peer = fixture(t, profile).store
  assert.deepEqual(peer.append(bot, 'user', 'do this', task.id), entry)
  assert.throws(() => peer.append(other, 'user', 'different', task.id), /conflict/)
  assert.deepEqual(peer.messages(bot, 10), [entry])
  peer.removeMessage(bot, entry.id)
  assert.deepEqual(store.messages(bot, 10), [])
  assert.equal(store.recent(2).find(row => row.room === bot)?.id, 0)
  const wrong = peer.append(other, 'user', 'other task')
  assert.throws(() => peer.append(other, 'user', 'new owner', task.id), /conflict/)
  assert.throws(() => peer.attachTask(other, wrong.id, task.id), /conflict/)
  const main = ledger.start('user', 2, 'main', 3, { session })
  assert.throws(() => peer.attachTask(other, wrong.id, main.id), /unavailable/)
  const own = peer.append(bot, 'user', 'dispatch')
  peer.attachTask(bot, own.id, task.id)
  assert.equal(peer.messages(bot, 1)[0].taskId, task.id)
  peer.remove(bot)
  assert.equal(new Ledger(state).taskRoom(task.id), bot)
})

test('a legacy crew request needs an owner message and never defaults to the main assistant', t => {
  const { state, store, profile } = fixture(t)
  const bot = store.saveBot({ name: 'Writer' }).id
  const group = store.saveGroup({ name: 'Team', members: [bot, 'cobot'] }).id
  const ledger = new Ledger(state)
  const plain = ledger.start('user', 1, 'main', 3)
  const orphan = ledger.start('user', 2, 'crew/unlinked', 3)
  const direct = ledger.start('user', 3, 'crew/direct', 3)
  const shared = ledger.start('user', 4, 'crew/shared', 3)
  const attach = state.db.prepare('UPDATE cobot_crew_messages SET taskId=? WHERE id=?')
  attach.run(direct.id, store.append(bot, 'user', 'Private').id)
  attach.run(shared.id, store.append(group, 'user', 'Team').id)
  attach.run(plain.id, store.append(group, 'user', 'Main').id)
  const peer = new Ledger(fixture(t, profile).state)
  assert.equal(peer.taskRoom('unknown'), undefined)
  assert.equal(peer.taskRoom(orphan.id), undefined)
  assert.equal(peer.taskRoom(plain.id), 'cobot')
  assert.equal(peer.taskRoom(direct.id), bot)
  assert.equal(peer.taskRoom(shared.id), group)
  assert.deepEqual(store.messages(group, 2).map(m => m.taskId), [shared.id, undefined])
  assert.equal(store.search(group, 'main')[0].taskId, undefined)
  assert.equal(store.recent().find(m => m.room === group)?.taskId, undefined)
  store.remove(group)
  store.remove(bot)
  const reopened = new Ledger(state)
  assert.equal(reopened.taskRoom(direct.id), bot)
  assert.equal(reopened.taskRoom(shared.id), group)
  assert.equal(reopened.taskRoom(orphan.id), undefined)
})

test('Markdown notes stay private per room and detect concurrent app and external edits', t => {
  const { state, store, profile, path } = fixture(t)
  const bot = store.saveBot({ name: 'Writer' }).id
  const group = store.saveGroup({ name: 'Team', members: [bot, 'cobot'] }).id
  const second = fixture(t, profile).store
  const empty = second.note(bot)
  assert.equal(empty.text, '')
  assert.throws(() => store.saveNote(group, 'wrong room', empty.version), /conflict/)
  const draft = '# 私人偏好\n\n  - 先写提纲\n'
  store.saveNote(bot, draft, empty.version)
  assert.equal(second.note(bot).text, draft)
  assert.equal(second.note(group).text, '')
  assert.equal(readFileSync(path(bot), 'utf8'), draft)
  if (process.platform !== 'win32') assert.equal(statSync(path(bot)).mode & 0o777, 0o600)
  assert.doesNotMatch(JSON.stringify(state.db.prepare('SELECT * FROM cobot_crew_rooms').all()), /私人偏好/)
  assert.throws(() => second.saveNote(bot, 'stale', empty.version), /conflict/)
  const saved = store.note(bot)
  writeFileSync(path(bot), 'external')
  assert.throws(() => second.saveNote(bot, 'stale', saved.version), /conflict/)
  second.saveNote(bot, '', second.note(bot).version)
  assert.equal(store.note(bot).text, '')
  store.saveNote(group, 'public', store.note(group).version)
  store.append(group, 'user', 'public message')
  store.remove(group)
  assert.equal(existsSync(path(group)), false)
  assert.equal(state.db.prepare('SELECT 1 FROM cobot_crew_messages WHERE room=?').get(group), undefined)
  assert.equal(store.note(bot).text, '')
})

test('mask credentials and refuse linked note files without deleting the conversation', t => {
  const { store, profile, path } = fixture(t)
  const secret = 'password=sample-value'
  const bot = store.saveBot({ name: 'A', instructions: secret })
  assert.doesNotMatch(bot.instructions, /sample-value/)
  const msg = store.append(bot.id, 'user', secret)
  assert.doesNotMatch(msg.text, /sample-value/)
  store.saveNote(bot.id, secret, store.note(bot.id).version)
  assert.doesNotMatch(readFileSync(path(bot.id), 'utf8'), /sample-value/)
  assert.throws(() => store.note('../outside'), /invalid_input/)
  assert.throws(() => store.saveNote(bot.id, 'a'.repeat(8001), store.note(bot.id).version), /invalid_input/)
  const outside = join(profile, 'outside.md')
  writeFileSync(outside, 'private')
  unlinkSync(path(bot.id))
  linkSync(outside, path(bot.id))
  assert.throws(() => store.note(bot.id), /unavailable/)
  assert.throws(() => store.saveNote(bot.id, 'replace', ''), /unavailable/)
  assert.throws(() => store.remove(bot.id), /unavailable/)
  assert.deepEqual(store.messages(bot.id, 1), [msg])
  if (process.platform !== 'win32') {
    unlinkSync(path(bot.id))
    symlinkSync(outside, path(bot.id))
    assert.throws(() => store.note(bot.id), /unavailable/)
    assert.throws(() => store.remove(bot.id), /unavailable/)
  }
  assert.equal(readFileSync(outside, 'utf8'), 'private')
})
