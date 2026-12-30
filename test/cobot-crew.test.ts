import { strict as assert } from 'node:assert'
import { existsSync, linkSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import { test, type TestContext } from 'node:test'
import { registerCoBot } from '../src/cobot.ts'
import { cobotCrew } from '../src/cobot-crew.ts'
import { CrewStore } from '../src/cobot-crew-store.ts'
import { Ledger } from '../src/cobot-ledger.ts'
import { contextSafety } from '../src/context-safety.ts'
import { registerLearnedSkills } from '../src/learned-skills.ts'
import type { Agent, Host, HostEvent } from '../src/host.ts'
import { tokens } from '../src/material.ts'
import type { Model, Request } from '../src/model.ts'
import { ProjectMemory } from '../src/service.ts'
import { uiDispatcher } from '../src/ui.ts'
import { tempDirectory } from './temp-directory.ts'

function fixture(t: TestContext, model: Model = async () => ({ text: 'Reviewed.' })) {
  const prompts = new Map()
  const agents = new Map()
  const access = { owner: true, readOnly: false, workspace: true }
  const project = { id: 'sample', title: 'Sample', path: tempDirectory('crew-project-') }
  const services = {
    remoteAccess: { allows: ({ kind }: { kind: string }) => kind === 'workspace' ? access.workspace : access.owner },
    sandboxPolicy: { resolve: () => ({ mode: access.readOnly ? 'read-only' : 'workspace-write' }) },
    agentDefaultModel: { currentSelection: () => ({ provider: 'test', model: 'default' }) },
    workspaceRegistry: { list: () => [project] },
  }
  const ctx: Host = {
    get: name => services[name as keyof typeof services],
    agents,
    workingDirectory: { get: session => session.header.cwd || '' },
    systemPrompt: { section({ name, text }: { name: string; text: Function }) { prompts.set(name, text) }, context() {} },
    tools: { guard() {}, include() {} },
    logger: { warn() {} },
    effect() {}, inject() {}, provide() {}, on() {},
  }
  const memory = new ProjectMemory(ctx, tempDirectory('crew-rpc-'), model)
  const cobot = memory.cobot = registerCoBot(ctx, memory)
  t.after(() => memory.close())
  const ui = uiDispatcher(ctx, memory, cobot)
  const request = (args: Record<string, unknown>, signal = new AbortController().signal) =>
    ui('cobot', args, signal) as Promise<Record<string, any>>
  const crew = (action: string, args = {}, signal?: AbortSignal) => request({ op: 'crew', action, ...args }, signal)
  const sidebar = () => request({ op: 'status', crew: true })
  const add = async (name: string) => (await crew('saveBot', { bot: { name } })).id
  return { crew, sidebar, add, access, memory, request, project, services, ui, prompts, agents }
}

// Explicitly drive the asynchronous model independently of the HTTP request.
function deferred() {
  const pending: Request[] = []
  const result = Promise.withResolvers<{ text: string }>()
  const model: Model = async request => {
    pending.push(request)
    request.signal.addEventListener('abort', () => result.reject(request.signal.reason), { once: true })
    return result.promise
  }
  return { pending, result, model }
}

test('model setup reuses members atomically and cannot grant work access or list private instructions', async t => {
  const { memory, add, crew } = fixture(t)
  const { setup } = cobotCrew(memory, {
    workspaces: () => [], tasks: () => [], read: () => assert.fail('unexpected read'), dispatch: async () => assert.fail('unexpected dispatch'),
  }, () => true, async () => {})
  const existing = await add('Writer')
  const input = { action: 'create', group: 'Launch', goal: 'private goal',
    bots: [{ name: 'Editor', role: 'Review', instructions: 'private instruction', access: 'work', workspaceIds: ['sample'], tags: ['ignored'], personalMemory: true },
      { name: 'Reader' }] }
  assert.throws(() => setup({ ...input, members: ['Editor', 'Missing'] }), /invalid_input/)
  assert.deepEqual((await crew('list')).bots.map(b => b.name), ['CoBot', 'Writer'])
  assert.deepEqual(setup({ ...input, members: ['CoBot', 'Writer', 'Editor'] }),
    { created: ['Editor', 'Reader'], group: 'Launch' })
  const { groups, bots } = await crew('list')
  const editor = bots.find(b => b.name === 'Editor')
  assert.equal(editor.access, 'chat')
  assert.equal(editor.personalMemory, undefined)
  assert.deepEqual(editor.workspaceIds, [])
  assert.equal(bots.find(b => b.name === 'Reader').access, 'chat')
  assert.equal(editor.instructions, 'private instruction')
  assert.deepEqual(groups[0].members, ['cobot', existing, editor.id])
  assert.deepEqual(setup({ action: 'list' }), {
    bots: [{ name: 'CoBot', role: '' }, { name: 'Writer', role: '' }, { name: 'Editor', role: 'Review' },
      { name: 'Reader', role: '' }],
    groups: ['Launch'],
  })
  await crew('tags', { room: groups[0].id, tags: ['QA', 'Launch'] })
  await crew('tags', { room: editor.id, tags: ['QA', 'Review'] })
  await crew('pin', { room: editor.id, pinned: true })
  assert.deepEqual(setup({ action: 'list', tag: ' ＃ｑａ ' }), {
    bots: [{ name: 'Editor', role: 'Review', tags: ['QA', 'Review'] }],
    groups: ['Launch'], groupTags: { Launch: ['QA', 'Launch'] },
  })
  assert.deepEqual(setup({ action: 'list', tag: 'q' }), { bots: [], groups: [] })
  assert.throws(() => setup({ action: 'list', tag: '' }), /invalid_input/)
  assert.throws(() => setup({ action: 'tags', room: editor.id, tags: [] }), /invalid_input/)
})

test('crew RPC honors workspace grants, read-only mode, global access and the CoBot switch', async t => {
  const { crew, sidebar, add, access, memory, project, request } = fixture(t)
  const room = await add('Writer')
  assert.deepEqual((await crew('list')).workspaces, [project])
  access.workspace = false
  assert.deepEqual((await crew('list')).workspaces, [])
  assert.equal((await request({ op: 'status' })).crew, undefined)
  access.readOnly = true
  const reads = ['list', 'chat', 'memories', 'memory', 'connectors', 'skills']
  for (const action of reads) assert.equal((await crew(action, { room })).readOnly, true)
  assert.equal((await sidebar()).crew.count, 2)
  for (const action of ['send', 'cancel', 'saveBot', 'saveGroup', 'saveNote', 'remove', 'removeMessage', 'dispatch', 'finishTask',
    'setConnector', 'setSkills', 'tags', 'pin', 'petAlerts', 'workspaces'])
    await assert.rejects(crew(action, { room }), { code: 'read_only' })
  access.owner = false
  for (const action of reads) await assert.rejects(crew(action, { room }), { code: 'unavailable' })
  await assert.rejects(sidebar(), { code: 'unavailable' })
  access.owner = true
  access.readOnly = false
  await memory.update({ cobotEnabled: false })
  assert.equal((await sidebar()).crew, undefined)
  for (const action of reads) await assert.rejects(crew(action, { room }), /unavailable/)
  await assert.rejects(crew('send', { room, text: 'ignored' }), /unavailable/)
  await memory.update({ cobotEnabled: true })
  assert.equal((await crew('chat', { room })).messages.length, 0)
})

test('DMs, open groups, @all and single mentions follow DSH web readiness without extra settings', async t => {
  const seen: Record<string, string[]> = {}
  let search = true
  const { crew, add, services } = fixture(t, async ({ input, tools }) => {
    seen[(input as any).self.name] = Object.keys(tools!).filter(n => n.startsWith('web_')).sort()
    if (!tools?.web_fetch) return { text: 'No reader' }
    const page = await tools.web_fetch.run({ url: 'https://example.org/test' }) as any
    return { text: page.content }
  })
  Object.assign(services, { web: {
    searchReady: () => search,
    search: async () => ({ sources: [] }),
    fetch: async ({ url }) => ({ url, statusCode: 200, body: { kind: 'text', content: 'Article content' } }),
  } })
  const writer = await add('Writer'), reviewer = await add('Reviewer')
  const { id: room } = await crew('saveGroup', { group: { name: 'News', members: [writer, reviewer] } })
  async function send(room: string, text: string) {
    for (const name of Object.keys(seen)) delete seen[name]
    await crew('send', { room, text })
    await setImmediate()
    const page = await crew('chat', { room })
    assert.equal(page.error, undefined)
    return page.messages.at(-1).text
  }
  assert.equal(await send(writer, 'Read this page'), 'Article content')
  assert.deepEqual(seen.Writer, ['web_fetch', 'web_search'])
  for (const text of ['Read this page', '@all Read this page']) {
    await send(room, text)
    assert.deepEqual(seen, { Writer: ['web_fetch', 'web_search'], Reviewer: ['web_fetch', 'web_search'] })
  }
  search = false
  assert.equal(await send(room, '@Reviewer read this page'), 'Article content')
  assert.deepEqual(seen, { Reviewer: ['web_fetch'] })
  assert.equal(await send(writer, 'Try again'), 'Article content')
  assert.deepEqual(seen.Writer, ['web_fetch'])
})

test('workspace execution follows existing grants and requires one speaker and one shared destination', async t => {
  const offered: boolean[] = []
  const { crew, add, project, services } = fixture(t, async ({ tools }) => {
    offered.push(!!tools?.cobot_execute)
    return { text: 'Ready' }
  })
  const writer = await add('Writer'), peer = await add('Peer')
  const { id: room } = await crew('saveGroup', { group: { name: 'Team', members: [writer, peer] } })
  const extra = { id: 'extra', title: 'Extra', path: tempDirectory('crew-extra-') }
  services.workspaceRegistry.list = () => [project, extra]
  const grant = (room: string, ...workspaceIds: string[]) => crew('workspaces', { room, workspaceIds })
  async function send(room: string, text: string, expected: boolean[], options = {}) {
    offered.length = 0
    await crew('send', { room, text, ...options })
    await setImmediate()
    assert.deepEqual(offered, expected)
  }
  await send(writer, 'Hello', [false])
  await grant(writer, project.id)
  await send(writer, 'Hello', [true])
  await send(writer, 'Forwarded', [false], { forwarded: true })
  await send(room, '@Writer hello', [false])
  await grant(peer, project.id)
  await send(room, '@Writer hello', [true])
  await send(room, '@all hello', [false, false])
  await grant(writer, project.id, extra.id)
  await send(writer, 'Hello', [false])
  await send(room, '@Writer hello', [true])
  await grant(peer, project.id, extra.id)
  await send(room, '@Writer hello', [false])
  writeFileSync(join(project.path, 'guide.md'), 'Guide')
  Object.assign(services, { workspaceFiles: { search: async () => ({ matches: [{ type: 'file', path: 'guide.md' }] }) } })
  const { files } = await crew('files', { room, query: 'guide' })
  await send(room, '@Writer edit ' + files[0].token, [true], { files: [files[0]] })
})

test('private web history keeps the failure category while groups omit calls entirely', async t => {
  const { crew, add, services } = fixture(t, async ({ tools, progress }) => {
    const args = { query: 'private query' }
    progress?.({ name: 'web_search' }, args)
    const output = await tools!.web_search.run(args)
    progress?.({ result: 'failed' }, output)
    return { text: 'Could not search.' }
  })
  Object.assign(services, { web: { search() {
    throw Object.assign(Error('DeepSeek API error (HTTP 402): private information'), { code: 'WEB_PROVIDER_ERROR' })
  } } })
  const bot = await add('Reviewer')
  const group = await crew('saveGroup', { group: { name: 'News', members: [bot, await add('Writer')] } })
  for (const room of [bot, group.id]) {
    await crew('send', { room, text: '@Reviewer search' })
    await setImmediate()
    const { messages } = await crew('chat', { room })
    if (room === bot) assert.equal(messages[0].steps[0].webProblem, 'balance')
    else assert.equal(messages[0].steps, undefined)
    assert.doesNotMatch(JSON.stringify(messages), /private|DeepSeek|hint/)
  }
})

test('usage labels only expose the current visible crew, excluding role, model and permission details', async t => {
  const { memory, crew, access } = fixture(t)
  const { id } = await crew('saveBot', { bot: { name: 'Editor', avatar: 4, role: 'internal role', instructions: 'secret' } })
  const group = await crew('saveGroup', { group: { name: 'Review', goal: 'internal goal', members: ['cobot', id] } })
  const catalog = () => memory.cobot!.usageCatalog()
  const empty = { bots: [], rooms: [] }
  assert.deepEqual(catalog(), { bots: [{ id, name: 'Editor', avatar: 4 }],
    rooms: [{ id, name: 'Editor', type: 'direct' }, { id: group.id, name: 'Review', type: 'group' }] })
  access.owner = false
  assert.deepEqual(catalog(), empty)
  access.owner = true
  await memory.update({ cobotEnabled: false })
  assert.deepEqual(catalog(), empty)
  await memory.update({ cobotEnabled: true })
  await crew('remove', { room: group.id })
  await crew('saveBot', { bot: { id, name: 'Copy editor' } })
  assert.deepEqual(catalog().rooms, [{ id, name: 'Copy editor', type: 'direct' }])
  await crew('remove', { room: id })
  assert.deepEqual(catalog(), empty)
})

async function assignmentSidebar(t: TestContext) {
  const { crew, memory, request, services, project, access } = fixture(t)
  const { id: bot } = await crew('saveBot', { bot: { name: 'Reviewer', workspaceIds: [project.id] } })
  const { id: group } = await crew('saveGroup', { group: { name: 'Launch', members: ['cobot', bot] } })
  const ledger = new Ledger(memory.state)
  const session = { id: 'main', header: { createdAt: 1 }, inheritedEventCount: 0, snapshotEvents: () => [] }
  memory.state.set('cobotSession', session.id)
  const sessionIds: string[] = []
  const archivedSessionIds: string[] = []
  Object.assign(services.workspaceRegistry, { get: () => ({ ...project, sessionIds }), archivedSessionIds, pinnedSessionIds: [] })
  function reserve(room: string) {
    const task = ledger.start('user', 1, 'request/' + sessionIds.length, 1, { session, room,
      ...(room !== 'cobot' && { botId: bot }) })
    const { row } = ledger.reserve(task.id, project.id, project.path, 'work', 1)
    sessionIds.push(row.sessionId)
    return row
  }
  function assign(room: string) {
    const row = reserve(room)
    ledger.delivered(row, 'message', 'work', { owner: -1, language: 'en' })
    ledger.update(row, 'complete')
    return row
  }
  const lookup = (room?: string) => request({ op: 'assignments', sessionIds, room })
  return { crew, memory, services, access, bot, group, ledger, archivedSessionIds, reserve, assign, lookup }
}

test('only the workspace sidebar names delivered assignments from visible private and group rooms', async t => {
  const { crew, memory, access, bot, group, archivedSessionIds, reserve, assign, lookup } = await assignmentSidebar(t)
  const reads = t.mock.method(memory.history, 'session', assert.fail)
  const main = assign('cobot')
  const dm = assign(bot)
  const team = assign(group)
  archivedSessionIds.push(assign(bot).sessionId)
  reserve(group)
  const page = await lookup()
  assert.deepEqual(new Set(page.sessionIds), new Set([main.sessionId, dm.sessionId, team.sessionId]))
  assert.deepEqual(page.sources, { [dm.sessionId]: 'Reviewer', [team.sessionId]: 'Launch' })
  for (const room of ['cobot', bot, group]) assert.equal((await lookup(room)).sources, undefined)
  await crew('saveBot', { bot: { id: bot, name: 'Editor' } })
  assert.equal((await lookup()).sources[dm.sessionId], 'Editor')
  access.workspace = false
  assert.equal((await lookup()).sources, undefined)
  assert.equal(reads.mock.callCount(), 0)
})

test('sidebar names exclude archived tasks and sessions and recheck access after probing the archive', async t => {
  const { memory, services, bot, group, ledger, assign, lookup } = await assignmentSidebar(t)
  const hidden = assign(bot)
  const report = ledger.reports()[0]
  ledger.reported(report, report.revision, 3)
  memory.state.set('cobotArchivedCursor:' + hidden.sessionId, { owner: 'main', task: hidden.taskId, result: 3, cursor: 4 })
  const archived = assign(group)
  ledger.archive(archived.taskId, true)
  const visible = assign(group)
  const denied = new Set<string>()
  Object.assign(services.remoteAccess, { allows: ({ id }) => !denied.has(id) })
  Object.assign(services, { sessionController: { state: async () =>
    ({ active: false, running: false, queue: null, pendingInput: [], cursor: 4 }) } })
  const page = await lookup()
  assert.deepEqual(page.archived, [hidden.sessionId])
  assert.deepEqual(page.sources, { [visible.sessionId]: 'Launch' })
  const pending = lookup()
  denied.add(visible.sessionId)
  assert.equal((await pending).sources, undefined)
  denied.clear()
  denied.add('main')
  assert.equal((await lookup()).sources, undefined)
})

test('inline access edits recheck available choices and cannot resurrect another window’s revoked grants', async t => {
  const { crew, add, memory, access, project } = fixture(t)
  const room = await add('Reviewer')
  const store = new CrewStore(memory.state)
  const edit = (action: string, add: string[], remove: string[] = []) => crew(action, { room, changes: { add, remove } })
  const grant = () => edit('workspaces', [project.id])
  access.workspace = false
  await assert.rejects(grant(), /workspace_unavailable/)
  access.workspace = true
  await grant()
  assert.deepEqual(store.bots()[1].workspaceIds, [project.id])
  await edit('workspaces', [], [project.id])
  assert.deepEqual(store.bots()[1].workspaceIds, [])
  await memory.update({ skillsEnabled: true })
  for (const name of ['review', 'write', 'deploy']) {
    memory.skills.change('global', { op: 'create', name, description: name, body: name + ' steps' })
  }
  const [a, b, c] = (await crew('skills', { room })).items.filter(item => !item.bundled).map(item => item.id)
  await crew('setSkills', { room, skillIds: [a] })
  const snapshot = await crew('skills', { room })
  assert.equal(snapshot.items.find(item => item.id === a).selected, true)
  store.setSkills(room, [c, 'hidden'])
  await edit('setSkills', [b])
  assert.deepEqual(store.skillIds(room), [c, 'hidden', b])
  await assert.rejects(edit('setSkills', ['missing'], [c]), /invalid_input/)
  await assert.rejects(edit('setSkills', [a], [a]), /invalid_input/)
  await assert.rejects(crew('setSkills', { room, skillIds: [], changes: { add: [], remove: [] } }), /invalid_input/)
  assert.deepEqual(store.skillIds(room), [c, 'hidden', b])
  await edit('setSkills', [], [b])
  assert.deepEqual(store.skillIds(room), [c, 'hidden'])
})

test('desktop skills are opt-in per bot, loaded on a match and rechecked when read', async t => {
  const requests: Request[] = []
  const { crew, add, memory, ui } = fixture(t, async req => {
    requests.push(req)
    return { text: 'OK' }
  })
  const room = await add('Reviewer')
  const other = await add('Writer')
  const choices = () => crew('skills', { room })
  const select = (skillIds: string[]) => crew('setSkills', { room, skillIds })
  const send = async (room: string, text: string) => {
    await crew('send', { room, text })
    await setImmediate()
    return requests.at(-1)!
  }
  assert.equal('skillsEnabled' in await choices(), false)
  assert.equal(memory.settings().skillsEnabled, false)
  const create = (name: string, description: string, mode = 'auto') => ui('skills', {
    op: 'create', scope: 'global', name, description, mode, body: name + ' steps',
  }, new AbortController().signal)
  await create('review', '版本验收')
  await create('write', '写周报')
  await create('off', 'Disabled', 'off')
  await create('manual', 'Manual', 'manual')
  const items = (await choices()).items.filter(item => !item.bundled)
  assert.deepEqual(items.map(i => i.description), ['版本验收', '写周报'])
  assert.ok(items.every(i => !i.selected && !i.body))
  const { id, name } = items[0]
  const current = () => memory.skills.list('global').find(item => item.id === id)!
  await assert.rejects(select([id, 'unknown']), /invalid_input/)
  await select([id])
  await crew('saveBot', { bot: { id: room, role: 'Quality' } })
  assert.equal((await choices()).items.find(item => item.id === id).selected, true)
  assert.equal((await send(other, '请做版本验收')).tools?.memory_skill, undefined)
  const match = await send(room, '请帮我做版本验收')
  assert.equal(requests.length, 2)
  assert.equal((match.input as any).skills[0].body, 'review steps')
  assert.equal(current().uses, 1)
  const request = await send(room, '上线前帮我把关')
  assert.doesNotMatch(JSON.stringify(request.input), /review steps|写周报|write steps/)
  assert.match(request.system, /memory_skill/)
  const read = (name: string) => request.tools!.memory_skill.run({ action: 'read', name })
  assert.deepEqual(await read(items[1].name), { error: 'unavailable' })
  assert.deepEqual(await read(name), { name, body: 'review steps' })
  const change = (op: string) => memory.skills.change('global', {
    op, name, version: current().version, body: 'updated steps',
  })
  change('approve')
  assert.deepEqual(await read(name), { error: 'unavailable' })
  assert.equal(((await send(room, '版本验收')).input as any).skills[0].body, 'updated steps')
  change('remove')
  await create('review', '版本验收')
  assert.equal((await choices()).items.find(item => item.name === name).selected, false)
  assert.equal((await send(room, '版本验收')).tools?.memory_skill, undefined)
})

test('an exact match on a large imported skill leaves its steps for an explicit tool read', async t => {
  const requests: Request[] = []
  const { crew, add, memory } = fixture(t, async req => {
    requests.push(req)
    return { text: 'OK' }
  })
  const room = await add('Reviewer')
  const body = 'x'.repeat(32000)
  memory.skills.change('global', { op: 'install', name: 'review', description: 'Review a release', body })
  const current = () => memory.skills.list('global')[0]
  const { id, name } = current()
  await crew('setSkills', { room, skillIds: [id] })
  const send = async () => {
    await crew('send', { room, text: 'Please use review' })
    await setImmediate()
    return requests.at(-1)!
  }
  const request = await send()
  const [entry] = (request.input as any).skills
  assert.equal(entry.name, name)
  assert.equal(entry.body, undefined)
  assert.equal(current().uses, 0)
  assert.deepEqual(await request.tools!.memory_skill.run({ action: 'read', name }), { name, body })
  assert.equal(current().uses, 1)
  const short = body.slice(0, 8000)
  memory.skills.change('global', { op: 'approve', name, version: current().version, body: short })
  assert.equal(((await send()).input as any).skills[0].body, short)
})

test('linked skills in a bot chat expose relative files on demand and recheck the live version on every page', async t => {
  const requests: Request[] = []
  const { crew, add, memory } = fixture(t, async req => {
    requests.push(req)
    return { text: 'OK' }
  })
  const room = await add('Reviewer')
  const root = tempDirectory('crew-skills-')
  const folder = join(root, 'review')
  const file = join(folder, 'SKILL.md')
  const path = 'references/guide.txt'
  mkdirSync(join(folder, 'references'), { recursive: true })
  const source = { name: 'review', description: 'Review a release', body: 'Consult the release guide.' }
  const write = (body: string) => writeFileSync(file, '---\nname: review\ndescription: Review a release\n---\n\n' + body)
  write(source.body)
  const guide = 'Checklist '.repeat(810)
  writeFileSync(join(folder, path), guide)
  writeFileSync(join(folder, 'asset.bin'), Buffer.from([0, 255]))
  memory.skills.link('global', { root, file }, source)
  const resources = t.mock.method(memory.skills, 'resources')
  const current = () => memory.skills.list('global', true)[0]
  const { id, name } = current()
  await crew('setSkills', { room, skillIds: [id] })
  const send = async () => {
    await crew('send', { room, text: 'Please use review' })
    await setImmediate()
    return requests.at(-1)!
  }
  const request = await send()
  assert.equal(request.tools!.cobot_execute, undefined)
  assert.doesNotMatch(JSON.stringify(request.input), /Consult the release guide|guide\.txt|Checklist/)
  assert.equal(resources.mock.callCount(), 0)
  assert.equal(current().uses, 0)
  const tool = request.tools!.memory_skill
  assert.equal(tool.page, true)
  assert.deepEqual(tool.properties?.path, { type: 'string' })
  const read = (args = {}) => tool.run({ action: 'read', name, ...args }) as Promise<any>
  const steps = await read()
  assert.match(steps.guidance, /authorized local DSH workspace/)
  assert.deepEqual(steps, { name, body: source.body, resources: ['asset.bin', path], guidance: steps.guidance })
  assert.ok(!JSON.stringify(steps).includes(root))
  const first = await read({ path })
  assert.equal(first.nextOffset, 8000)
  const last = await read({ path, offset: first.nextOffset })
  assert.equal(first.content + last.content, guide)
  assert.equal(last.nextOffset, undefined)
  assert.equal(current().uses, 1)
  assert.equal(resources.mock.callCount(), 1)
  assert.deepEqual(await read({ path: 'asset.bin' }), { error: 'unavailable' })
  assert.deepEqual(await read({ path: join(folder, path) }), { error: 'unavailable' })
  assert.deepEqual(await read({ path, offset: -1 }), { error: 'invalid_input' })
  assert.deepEqual(await read({ offset: 1 }), { error: 'invalid_input' })
  write('Updated instructions')
  assert.deepEqual(await read({ path, offset: first.nextOffset }), { error: 'unavailable' })
  const updated = (await send()).tools!.memory_skill
  assert.equal((await updated.run({ action: 'read', name }) as any).body, 'Updated instructions')
  await crew('setSkills', { room, skillIds: [] })
  assert.deepEqual(await updated.run({ action: 'read', name, path }), { error: 'unavailable' })
})

test('bundled skills can be assigned independently to the main assistant and a child, without learning or memory', async t => {
  const requests: Request[] = []
  const { crew, add, memory } = fixture(t, async req => {
    requests.push(req)
    return { text: 'OK' }
  })
  const child = await add('Reviewer')
  const group = (await crew('saveGroup', { group: { name: 'QA', members: [child, 'cobot'] } })).id
  await memory.update({ enabled: false })
  const choices = async (room: string) => (await crew('skills', { room })).items
  const items = await choices('cobot')
  assert.deepEqual(items.map(row => row.id), ['bundled:cobot-avatar-creator', 'bundled:cobot-relay-deploy'])
  assert.ok(items.every(row => row.bundled && !row.selected && !row.body))
  assert.deepEqual(await choices(child), items)
  const [avatar, relay] = items
  await crew('setSkills', { room: 'cobot', changes: { add: [avatar.id], remove: [] } })
  await crew('setSkills', { room: child, skillIds: [relay.id] })
  await assert.rejects(crew('setSkills', { room: group, skillIds: [avatar.id] }), /invalid_input/)
  await assert.rejects(crew('setSkills', { room: 'cobot', skillIds: ['bundled:unknown'] }), /invalid_input/)
  assert.deepEqual((await choices('cobot')).map(row => row.selected), [true, false])
  assert.deepEqual((await choices(child)).map(row => row.selected), [false, true])
  const send = async (room: string, text: string) => {
    await crew('send', { room, text })
    await setImmediate()
    return requests.at(-1)!
  }
  const dm = await send(child, '/' + relay.name)
  assert.equal(dm.tools!.cobot_execute, undefined)
  assert.deepEqual((dm.input as any).skills.map(row => row.name), [relay.name])
  assert.match((dm.input as any).skills[0].body, /\/cobot-relay-deploy in an authorized local DSH workspace/)
  const main = await send(group, '@CoBot /' + avatar.name)
  assert.deepEqual((main.input as any).skills.map(row => row.name), [avatar.name])
  assert.deepEqual(await main.tools!.memory_skill.run({ action: 'read', name: relay.name }), { error: 'unavailable' })
  await crew('setSkills', { room: 'cobot', skillIds: [] })
  assert.deepEqual(await main.tools!.memory_skill.run({ action: 'read', name: avatar.name }), { error: 'unavailable' })
  assert.equal((await send(group, '@CoBot /' + avatar.name)).tools!.memory_skill, undefined)
})

function directFixture(t: TestContext, reply: (actor: Agent, text: string) => Promise<string>) {
  const inputs: { sourceBusy?: boolean }[] = []
  const f = fixture(t, async ({ tools, input, progress }) => {
    inputs.push(input as typeof inputs[number])
    progress?.({ name: 'cobot_execute' })
    const result = await tools!.cobot_execute.run({})
    progress?.({ result: 'done' }, result)
    return { text: 'Routing' }
  })
  const { memory, services, project, agents } = f
  const sdk = join(memory.state.directory, 'node_modules', '@deepseek-ai', 'dsh-llm')
  mkdirSync(sdk, { recursive: true })
  writeFileSync(join(sdk, 'index.js'), 'let id = 0; exports.createUserMessage = msg => ({ ...msg, id: String(++id) })')
  const route = services.agentDefaultModel.currentSelection()
  const denied: string[] = []
  Object.assign(agents, { list: () => [...agents.values()] })
  Object.assign(services.workspaceRegistry, { get: () => ({ ...project, sessionIds: [...agents.keys()] }) })
  Object.assign(services, {
    profileContext: { installAnchor: join(memory.state.directory, 'index.js') },
    agentPresets: { presetForSession: () => 'standard' },
    sessions: { flush: async () => true },
    sessionController: {
      create({ sessionId }) {
        const events: HostEvent[] = []
        const append = (type: string, data: HostEvent['data']) => events.push({ type, seq: events.length, data })
        const actor = {
          get status() { return events.at(-1)?.type === 'user/message' ? 'running' : 'idle' },
          id: sessionId, session: { id: sessionId, header: { cwd: project.path, createdAt: 1 }, inheritedEventCount: 0,
            get seq() { return events.length }, snapshotEvents: (from = 0) => events.slice(from) },
          model: { select() {}, current: () => route }, ctx: { tools: { restrict({ deny }) { denied.push(...deny); return () => {} } } },
          followup(data) { append('turn/start', {}); append('user/message', data) },
          async whenIdle() {
            const text = await reply(actor, events.at(-1)?.data.content?.[0].text ?? '')
            append('assistant/message', { message: { content: [{ type: 'text', text }] } })
            append('turn/end', { reason: { kind: 'completed' } })
          },
        }
        agents.set(sessionId, actor)
        return { sessionId }
      },
      resolveAgent: id => ({ agent: agents.get(id) }),
    },
  })
  return { ...f, inputs, denied }
}

test('direct DSH execution loads assigned skills on demand without giving the workspace general memory access', async t => {
  let observed, provider
  const { crew, memory, services, project, prompts, agents, denied } = directFixture(t, async actor => {
    const lookup = { cwd: project.path, scope: actor }
    const entries = await provider.list(lookup)
    const bodies = await Promise.all(entries.map(async item => (await provider.get(item, lookup)).content))
    safety.check({ ...services.agentDefaultModel.currentSelection(), sessionId: actor.id, messages: [] })()
    observed = { bodies, scope: memory.scope(actor), prompt: prompts.get('cobot:crew')({ agent: actor }) }
    return 'Done'
  })
  const room = (await crew('saveBot', { bot: { name: 'Reviewer', workspaceIds: [project.id] } })).id
  const scope = memory.project(project.path)!.id
  memory.skills.change('global', { op: 'install', name: 'pack', description: 'Pack', body: 'Package procedure' })
  memory.skills.change(scope, { op: 'create', name: 'check', description: 'Check', body: 'Project procedure' })
  memory.skills.change(scope, { op: 'create', name: 'skip', description: 'Skip', body: 'Unassigned procedure' })
  const skillIds = ['bundled:cobot-avatar-creator', memory.skills.list('global')[0].id, memory.skills.list(scope)[0].id]
  await crew('setSkills', { room, skillIds })
  const safety = contextSafety(memory, {} as any)
  registerLearnedSkills({ ...memory.ctx, inject(_, mount) {
    mount({ skills: { registerProvider(create) { provider = create({ invalidate() {} }) } } })
  } }, memory)
  await crew('send', { room, text: 'Check the release' })
  await setImmediate()
  const [actor] = agents.values()
  assert.deepEqual(denied, ['memory_note', 'memory_skill', 'memory_read', 'memory_search', 'conversation_search'])
  assert.deepEqual(observed?.bodies, ['Project procedure', 'Package procedure'])
  assert.equal(observed.scope, undefined)
  assert.match(observed.prompt, /when useful.*\/cobot-avatar-creator/)
  assert.doesNotMatch(observed.prompt + JSON.stringify(actor.session.snapshotEvents()), /procedure|cobot-relay-deploy/)
  assert.equal(memory.cobot!.crewSkillScope(actor), undefined)
  assert.equal((await provider.list({ cwd: project.path, scope: actor })).length, 3)
})

test('private Bots can enter a shared checkout during an assignment while each room keeps its own DSH session', async t => {
  const finish = Promise.withResolvers<void>()
  const { crew, memory, project, inputs, agents } = directFixture(t, async (_, text) => {
    await finish.promise
    return 'Done ' + text
  })
  const bot = async (name: string) => (await crew('saveBot', { bot: { name, workspaceIds: [project.id] } })).id
  const writer = await bot('Writer'), reviewer = await bot('Reviewer')
  const ledger = new Ledger(memory.state)
  const task = ledger.start('user', 1, 'private-icon-change', 1)
  const { row } = ledger.reserve(task.id, project.id, project.path, 'private-icon-change', 1)
  ledger.delivered(row, 'message', 'icon')
  ledger.update(row, 'running')

  const chat = (room: string) => crew('chat', { room })
  await crew('send', { room: writer, text: 'Update README' })
  await setImmediate()
  const writing = await chat(writer)
  // Now only the direct DSH turn is active in the checkout.
  ledger.update(row, 'complete')
  await crew('send', { room: reviewer, text: 'Check tests' })
  await setImmediate()
  const reviewing = await chat(reviewer)
  const queued = await crew('send', { room: writer, text: 'Check links' })
  finish.resolve()
  await t.waitFor(() => assert.equal(inputs.length, 3), { interval: 1 })
  assert.equal(writing.error, undefined)
  assert.equal(reviewing.error, undefined)
  assert.ok(writing.nativeSession && reviewing.nativeSession)
  assert.notEqual(writing.nativeSession.sessionId, reviewing.nativeSession.sessionId)
  assert.equal(queued.queued, true)
  assert.equal(agents.size, 2)
  assert.deepEqual(inputs.map(input => input.sourceBusy), [true, true, undefined])
  assert.doesNotMatch(JSON.stringify(inputs), /private-icon-change/)
  assert.deepEqual((await chat(writer)).messages.map(m => m.text),
    ['Update README', 'Done Update README', 'Check links', 'Done Check links'])
  assert.deepEqual((await chat(reviewer)).messages.map(m => m.text), ['Check tests', 'Done Check tests'])
  assert.equal(ledger.find(row.sessionId)?.status, 'complete')
})

test('a merge blocks direct delivery and the failed entry remains visible after retry', async t => {
  const { crew, memory, project, agents } = directFixture(t, async () => 'Done')
  const { id: room } = await crew('saveBot', { bot: { name: 'Writer', workspaceIds: [project.id] } })
  let merging = true
  const service = cobotCrew(memory, {
    workspaces: () => [project], activeAssignments: () => [], tasks: () => [], sourceBusy: () => false,
    updating: path => path === project.path && merging,
  }, () => true, async () => {})
  const call = (action: string, args = {}) => service.call({ action, room, ...args }, new AbortController().signal)
  await call('send', { text: 'Update README' })
  await setImmediate()
  const failed = await call('chat')
  assert.equal(failed.error, 'workspace_updating')
  assert.equal(failed.retryId, failed.messages[0].id)
  assert.equal(failed.messages[0].steps[0].state, 'failed')
  assert.equal([...agents.values()].some(actor => actor.session.seq > 0), false)
  merging = false
  await call('retry', { id: failed.retryId })
  await setImmediate()
  const done = await call('chat')
  assert.equal(done.error, undefined)
  assert.deepEqual(done.messages.map(message => message.text), ['Update README', 'Done'])
  assert.deepEqual(done.messages[0].steps.map(step => [step.state, step.retry]), [['failed', undefined], ['done', true]])
})

test('the main assistant snapshots only previously enabled automatic personal skills once', async t => {
  const { memory, project, crew, add } = fixture(t)
  const child = await add('Tester')
  const create = (scope: string, name: string, mode = 'auto') =>
    memory.skills.change(scope, { op: 'create', name, description: name, body: name + ' body', mode })
  const scope = memory.project(project.path)!.id
  create('global', 'personal')
  create('global', 'manual', 'manual')
  create(scope, 'project')
  const store = new CrewStore(memory.state)
  store.setSkills(child, ['old-id', 'hidden'])
  const reload = () => cobotCrew(memory, { workspaces: () => [project] } as any, () => true, async () => {})
  // Simulate a profile predating explicit main assistant assignments.
  memory.state.set('crewSkills:cobot', undefined)
  assert.deepEqual(reload().mainSkills(), [])
  await memory.update({ skillsEnabled: true })
  assert.deepEqual(reload().mainSkills(), [])
  memory.state.set('crewSkills:cobot', undefined)
  const migrated = reload()
  const rows = migrated.mainSkills()
  assert.deepEqual(rows.map(row => row.name), ['cobot-learned-personal'])
  assert.equal(migrated.readMainSkill(rows[0].id).body, 'personal body')
  assert.equal(memory.skills.list('global').find(row => row.id === rows[0].id)!.uses, 1)
  create('global', 'new')
  await memory.update({ skillsEnabled: false })
  assert.deepEqual(reload().mainSkills().map(row => row.id), [rows[0].id])
  await crew('setSkills', { room: 'cobot', skillIds: [] })
  await memory.update({ skillsEnabled: true })
  assert.deepEqual(reload().mainSkills(), [])
  assert.throws(() => migrated.readMainSkill(rows[0].id), /unavailable/)
  assert.deepEqual(store.skillIds(child), ['old-id', 'hidden'])
})

test('deletion revokes just the deleted skill across Bots and reinstalling cannot recover its grants', async t => {
  const { memory, project, crew, add } = fixture(t)
  const store = new CrewStore(memory.state)
  const reviewer = await add('Reviewer')
  const writer = await add('Writer')
  await crew('workspaces', { room: reviewer, workspaceIds: [project.id] })
  const scope = memory.project(project.path)!.id
  const skill = { op: 'install', name: 'review', description: 'Review a change', body: 'Check the diff' }
  memory.skills.change('global', skill)
  memory.skills.change(scope, skill)
  const [personal] = memory.skills.list('global')
  const [local] = memory.skills.list(scope)
  const bundled = (await crew('skills', { room: reviewer })).items.find(item => item.bundled).id
  for (const room of ['cobot', writer]) await crew('setSkills', { room, skillIds: [personal.id] })
  await crew('setSkills', { room: reviewer, skillIds: [local.id, personal.id, bundled] })
  await crew('workspaces', { room: reviewer, workspaceIds: [] })
  const edit = (op: string) => {
    const { version, name } = memory.skills.list('global')[0]
    memory.skills.change('global', { op, version, name, body: 'New steps' })
  }
  edit('approve')
  assert.deepEqual(store.skillIds('cobot'), [personal.id])
  edit('remove')
  assert.deepEqual(memory.state.get('crewSkills:cobot', null), [])
  assert.equal(memory.state.get('crewSkills:' + writer, null), null)
  assert.deepEqual(store.skillIds(reviewer), [local.id, bundled])
  memory.skills.change('global', skill)
  const [replacement] = memory.skills.list('global')
  assert.notEqual(replacement.id, personal.id)
  store.migrateMainSkills(() => assert.fail('an empty main selection must survive restarts'))
  for (const room of ['cobot', writer, reviewer])
    assert.equal((await crew('skills', { room })).items.find(item => item.id === replacement.id).selected, false)
  await crew('setSkills', { room: 'cobot', skillIds: [replacement.id] })
  memory.skills.change(scope, { op: 'remove', name: local.name, version: local.version })
  assert.deepEqual(store.skillIds('cobot'), [replacement.id])
  assert.deepEqual(store.skillIds(reviewer), [bundled])
})

test('project skills stay in authorized bot chats and require a referenced file in groups', async t => {
  const requests: Request[] = []
  const { crew, add, memory, project, services } = fixture(t, async req => {
    requests.push(req)
    return { text: 'OK' }
  })
  const room = await add('Tester')
  const group = (await crew('saveGroup', { group: { name: 'QA', members: [room, 'cobot'] } })).id
  await memory.update({ skillsEnabled: true })
  const scope = memory.project(project.path)!.id
  const skill = { name: 'release', op: 'create', description: 'Release notes', body: 'Project steps' }
  memory.skills.change(scope, skill)
  const [item] = memory.skills.list(scope)
  const select = () => crew('setSkills', { room, skillIds: [item.id] })
  await assert.rejects(select(), /invalid_input/)
  await assert.rejects(crew('skills', { room: group }), /invalid_input/)
  await crew('workspaces', { room, workspaceIds: [project.id] })
  assert.equal((await crew('skills', { room })).items.find(row => row.id === item.id).workspaceTitle, project.title)
  await select()
  const send = async (room: string, args = {}) => {
    await crew('send', { room, text: 'Release notes', ...args })
    await setImmediate()
    return (requests.at(-1)!.input as any).skills
  }
  assert.equal((await send(room))[0].body, skill.body)
  assert.equal(await send(group, { text: '@Tester Release notes' }), undefined)
  writeFileSync(join(project.path, 'guide.md'), 'Guide')
  Object.assign(services, { workspaceFiles: { search: async () => ({ matches: [{ type: 'file', path: 'guide.md' }] }) } })
  const { files } = await crew('files', { room: group, query: 'guide' })
  assert.equal((await send(group, { files, text: '@Tester Release notes ' + files[0].token }))[0].body, skill.body)
  const main = { files, text: '@CoBot Release notes ' + files[0].token }
  assert.equal(await send(group, main), undefined)
  await crew('setSkills', { room: 'cobot', skillIds: [item.id] })
  assert.equal(await send(group, { text: '@CoBot Release notes' }), undefined)
  assert.equal((await send(group, main))[0].body, skill.body)
  await memory.update({ workspaces: [] })
  assert.ok(!(await crew('skills', { room: 'cobot' })).items.some(row => row.id === item.id))
  await assert.rejects(crew('setSkills', { room: 'cobot', skillIds: [item.id] }), /invalid_input/)
  assert.equal((await send(room))[0].body, skill.body)
  await crew('workspaces', { room, workspaceIds: [] })
  assert.equal(await send(room), undefined)
  assert.ok((await crew('skills', { room })).items.every(row => row.bundled))
})

test('a direct match beyond the catalog budget loads only its own steps and honors later disablement', async t => {
  const requests: Request[] = []
  const { crew, add, memory } = fixture(t, async req => {
    requests.push(req)
    return { text: 'OK' }
  })
  const room = await add('Editor')
  await memory.update({ skillsEnabled: true })
  for (let i = 0; i < 15; i++)
    memory.skills.change('global', { op: 'create', name: 'flow-' + i, description: '适用场景'.repeat(15) + i, body: 'Steps ' + i })
  const { items } = await crew('skills', { room })
  await crew('setSkills', { room, skillIds: items.map(item => item.id) })
  const last = items.at(-1)
  const send = async () => {
    await crew('send', { room, text: '请用 flow-9' })
    await setImmediate()
    return (requests.at(-1)!.input as any).skills
  }
  const catalog = await send()
  assert.ok(catalog.length < items.length)
  assert.equal(catalog[0].name, last.name)
  assert.deepEqual(catalog.flatMap(row => row.body ?? []), ['Steps 9'])
  const current = memory.skills.list('global').find(item => item.id === last.id)!
  memory.skills.change('global', { op: 'mode', name: current.name, version: current.version, mode: 'off' })
  assert.deepEqual(await requests.at(-1)!.tools!.memory_skill.run({ action: 'read', name: last.name }), { error: 'unavailable' })
  assert.ok((await send()).every(row => row.name !== last.name && !row.body))
  await memory.update({ skillsEnabled: false })
  assert.ok((await send()).some(row => row.name === items[2].name))
  await memory.update({ enabled: false })
  assert.deepEqual((await send()).map(row => row.name), items.filter(i => i.bundled).map(i => i.name))
})

test('the sidebar and directory include every room past 200, with the pinned assistant counted separately', async t => {
  const { add, crew, sidebar } = fixture(t)
  const rooms = []
  for (let i = 0; i < 200; i++) rooms.push(await add('Writer ' + i))
  const { id } = await crew('saveGroup', { group: { name: 'Team', members: ['cobot', rooms[0]] } })
  const { count, recent } = (await sidebar()).crew
  const expected = [id, ...rooms.reverse()]
  assert.equal(count, expected.length + 1)
  assert.deepEqual(recent.map(row => row.room), expected)
  assert.deepEqual((await crew('list')).recent.map(row => row.room), expected)
})

test('tags, pins and pet alert settings preserve live group replies', async t => {
  const { model, result } = deferred()
  const { add, crew, sidebar } = fixture(t, model)
  const bot = await add('Reviewer')
  const { id: room } = await crew('saveGroup', { group: { name: 'Team', members: [bot, 'cobot'], tags: ['Team'] } })
  const other = await add('Writer')
  await crew('send', { room, text: '@Reviewer review' })
  await crew('tags', { room: bot, tags: ['QA'], access: 'work' })
  await crew('pin', { room: bot, pinned: true })
  await crew('pin', { room: other, pinned: true })
  await crew('petAlerts', { room: bot, enabled: false })
  await assert.rejects(crew('petAlerts', { room, enabled: false }), /invalid_input/)
  await assert.rejects(crew('petAlerts', { room: bot, enabled: 'false' }), /invalid_input/)
  await crew('tags', { room, tags: ['Launch'] })
  for (const target of ['cobot', '../global']) {
    await assert.rejects(crew('pin', { room: target, pinned: true }), /invalid_input/)
    await assert.rejects(crew('tags', { room: target, tags: [] }), /invalid_input/)
  }
  await assert.rejects(crew('pin', { room, pinned: 'false' }), /invalid_input/)
  await assert.rejects(crew('tags', { room }), /invalid_input/)
  const { recent } = (await sidebar()).crew
  assert.deepEqual(recent.map(row => [row.room, row.tags, row.pinned]), [
    [other, [], true], [bot, ['QA'], true], [room, ['Launch'], false],
  ])
  assert.doesNotMatch(JSON.stringify(recent[2]), /QA/)
  const directory = await crew('list')
  assert.deepEqual(directory.recent.map(row => row.room), [other, bot, room])
  assert.equal(directory.bots[1].access, 'chat')
  assert.equal(directory.bots[1].pinned, true)
  assert.equal(directory.bots[1].petMuted, true)
  assert.equal(directory.bots[2].petMuted, undefined)
  assert.deepEqual(directory.groups[0].tags, ['Launch'])
  await crew('pin', { room, pinned: true })
  assert.equal((await sidebar()).crew.recent[0].room, room)
  result.resolve({ text: 'Ready' })
  await setImmediate()
  assert.deepEqual((await crew('chat', { room })).messages.map(m => m.text), ['@Reviewer review', 'Ready'])
})

test('the memory library lists empty rooms and searches only names and their own saved notes', async t => {
  const { add, crew, memory } = fixture(t)
  const folder = join(memory.state.directory, 'crew')
  assert.deepEqual((await crew('memories')).rows, [])
  const bot = await add('Reviewer')
  await crew('saveBot', { bot: { id: bot, instructions: 'internal instructions', role: 'internal role' } })
  const { id: group } = await crew('saveGroup', { group: { name: 'Team', members: [bot, 'cobot'], goal: 'internal goal' } })
  const list = (query?: string) => crew('memories', { query }).then(result => result.rows)
  const rooms = [
    { id: bot, name: 'Reviewer', group: false, saved: false },
    { id: group, name: 'Team', group: true, saved: false },
  ]
  assert.deepEqual(await list(), rooms)
  const { note } = await crew('memory', { room: bot })
  assert.equal(note.text, '')
  assert.equal(existsSync(folder), false)
  for (const room of ['cobot', '../global', '']) await assert.rejects(crew('memory', { room }), /invalid_input/)
  for (const query of ['x'.repeat(513), null, 123]) await assert.rejects(crew('memories', { query }), /invalid_input/)
  await crew('send', { room: bot, text: 'internal chat' })
  await setImmediate()
  await crew('saveNote', { room: bot, text: 'Prefer Short replies.', version: note.version })
  await assert.rejects(crew('saveNote', { room: bot, text: 'stale', version: note.version }), /conflict/)
  rooms[0].saved = true
  assert.deepEqual(await list(), rooms)
  assert.deepEqual(await list(' sHoRt '), [rooms[0]])
  assert.deepEqual(await list('TEAm'), [rooms[1]])
  assert.deepEqual(await list('internal'), [])
  const current = await crew('memory', { room: bot })
  assert.deepEqual(current, { name: 'Reviewer', group: false, note: (await crew('chat', { room: bot })).note,
    running: false, enabled: true, readOnly: false })
  assert.equal(current.note.text, 'Prefer Short replies.')
  const team = await crew('memory', { room: group })
  assert.equal(team.group, true)
  assert.equal(team.note.text, '')
  await crew('saveNote', { room: bot, text: '', version: current.note.version })
  assert.equal((await list())[0].saved, false)
  await crew('remove', { room: group })
  await assert.rejects(crew('memory', { room: group }), /unavailable/)
})

test('room memory search masks external edits and isolates unavailable notes without reading bodies on browse', async t => {
  const { add, crew, memory } = fixture(t)
  const room = await add('Writer'), broken = await add('Draft'), linked = await add('Linked')
  const path = (id: string) => join(memory.state.directory, 'crew', id + '.md')
  const { note } = await crew('memory', { room })
  await crew('saveNote', { room, text: 'v1', version: note.version })
  writeFileSync(path(room), 'Release\npassword=example_secret')
  writeFileSync(path(broken), 'bad\0content')
  const other = join(memory.state.directory, 'unrelated.md')
  writeFileSync(other, 'outside')
  linkSync(other, path(linked))
  const { rows } = await crew('memories')
  assert.equal(rows[1].saved, true)
  assert.equal(rows[2].unavailable, true)
  const results = await crew('memories', { query: 'release' })
  assert.deepEqual(results.rows, [rows[0]])
  assert.deepEqual((await crew('memories', { query: 'linked' })).rows, [rows[2]])
  for (const query of ['example_secret', 'outside'])
    assert.deepEqual((await crew('memories', { query })).rows, [])
  assert.equal((await crew('memory', { room })).note.text, 'Release\npassword=[REDACTED]')
  for (const id of [broken, linked]) await assert.rejects(crew('memory', { room: id }), /unavailable/)
})

test('crew RPC keeps notes and instructions out of the sidebar and pages messages within their room', async t => {
  const { crew, add, sidebar } = fixture(t)
  const bot = await add('Reviewer')
  await crew('saveBot', { bot: { id: bot, instructions: 'private instruction' } })
  const group = { name: 'Team', members: ['cobot', bot], goal: 'private goal' }
  const { id: room } = await crew('saveGroup', { group })
  const { note } = await crew('chat', { room })
  await crew('saveNote', { room, text: 'private note', version: note.version })
  await assert.rejects(crew('saveNote', { room, text: 'stale edit', version: note.version }), /conflict/)
  assert.equal((await crew('chat', { room: bot })).note.text, '')
  await assert.rejects(crew('send', { room, text: '  ' }), /invalid_input/)
  await crew('send', { room, text: '@Reviewer Please check.' })
  await setImmediate()
  const chat = await crew('chat', { room, limit: 1 })
  assert.equal(chat.note.text, 'private note')
  assert.equal(chat.more, true)
  assert.deepEqual(chat.messages.map(m => m.sender), [bot])
  const previous = await crew('chat', { room, limit: 1, before: chat.messages[0].id })
  assert.equal(previous.more, false)
  assert.deepEqual(previous.messages.map(m => m.text), ['@Reviewer Please check.'])
  const { crew: latest } = await sidebar()
  assert.equal(latest.count, 3)
  assert.equal(latest.recent[0].author, 'Reviewer')
  assert.equal(latest.recent[0].text, 'Reviewed.')
  assert.doesNotMatch(JSON.stringify(latest), /private/)
  await crew('removeMessage', { room, id: chat.messages[0].id })
  assert.equal((await crew('chat', { room })).messages.length, 1)
  await assert.rejects(crew('remove', { room: bot }), /conflict/)
  await crew('remove', { room })
  await crew('remove', { room: bot })
  assert.equal((await sidebar()).crew.count, 1)
  await assert.rejects(crew('chat', { room }), /unavailable/)
})

test('an accepted message survives disconnect and accepts a withdrawable turn alongside a redacted draft', async t => {
  const { pending, model, result } = deferred()
  const { crew, add, sidebar } = fixture(t, model)
  const room = await add('Rae')
  const client = new AbortController()
  assert.equal((await crew('send', { room, text: 'start' }, client.signal)).accepted, true)
  client.abort()
  assert.equal(pending[0].signal.aborted, false)
  pending[0].draft?.('token=example_secret')
  const current = await crew('chat', { room })
  assert.equal(current.running, true)
  assert.equal((await crew('memory', { room })).running, true)
  await assert.rejects(crew('saveNote', { room, text: 'busy', version: current.note.version }), /conflict/)
  await assert.rejects(crew('finishTask', { room, taskId: 'stale' }), /conflict/)
  assert.deepEqual(current.draft, { sender: room, text: 'token=[REDACTED]' })
  assert.equal((await sidebar()).crew.recent[0].running, true)
  const watching = crew('chat', { room, watch: true, cursor: current.cursor })
  const queued = await crew('send', { room, text: 'token=example_secret' })
  assert.equal(queued.queued, true)
  const live = await watching
  assert.equal(live.queued[0].text, 'token=[REDACTED]')
  assert.deepEqual(live.draft, current.draft)
  assert.deepEqual(live.messages, current.messages)
  await assert.rejects(crew('saveBot', { bot: { id: room, name: 'changed' } }), /conflict/)
  await assert.rejects(crew('remove', { room }), /conflict/)
  const other = await add('Chris')
  assert.equal((await crew('chat', { room: other })).queued, undefined)
  await assert.rejects(crew('withdraw', { room: other, id: queued.id }), /conflict/)
  await crew('withdraw', { room, id: queued.id })
  await assert.rejects(crew('withdraw', { room, id: queued.id }), /conflict/)
  await crew('send', { room: other, text: 'other' })
  assert.equal(pending.length, 2)
  result.resolve({ text: 'Ready' })
  await setImmediate()
  const settled = await crew('chat', { room })
  assert.equal(settled.running, false)
  assert.equal(settled.draft, undefined)
  assert.deepEqual(settled.messages.map(m => m.text), ['start', 'Ready'])
  assert.deepEqual((await crew('chat', { room: other })).messages.map(m => m.text), ['other', 'Ready'])
})

test('a withdrawal already waiting when a reply ends wins before the next model request', async t => {
  const first = deferred()
  const requests: Request[] = []
  const { crew, add } = fixture(t, async req => {
    requests.push(req)
    return requests.length === 1 ? first.model(req) : { text: 'Done' }
  })
  const room = await add('Editor')
  await crew('send', { room, text: 'Start' })
  const drop = await crew('send', { room, text: 'Discard this one' })
  const keep = await crew('send', { room, text: 'Keep this one' })
  // Completing the model promise runs microtasks before pending UI callbacks.
  const withdrawal = setImmediate().then(() => crew('withdraw', { room, id: drop.id }))
  first.result.resolve({ text: 'Ready' })
  await withdrawal
  await setImmediate()
  assert.deepEqual(requests.map(r => r.input.owner), ['Start', 'Keep this one'])
  assert.doesNotMatch(JSON.stringify(requests.map(r => r.input)), /Discard this one/)
  assert.deepEqual((await crew('chat', { room })).messages.map(m => m.text), ['Start', 'Ready', 'Keep this one', 'Done'])
  await assert.rejects(crew('withdraw', { room, id: keep.id }), /conflict/)
})

test('a quoted task stays visible through the queue and pagination without turning questions into instructions', async t => {
  const turn = deferred()
  let attempts = 0
  const { crew, memory, project } = fixture(t, req => {
    if (req.input.owner === 'Retry the question' && ++attempts === 1) throw Error('model_timeout')
    if (req.input.owner === 'What is the status?') {
      req.progress?.({ name: 'cobot_task', action: 'results' })
      req.progress?.({ result: 'done' })
    }
    return turn.model(req)
  })
  const { id: room } = await crew('saveBot', { bot: { name: 'Reviewer', workspaceIds: [project.id] } })
  const store = new CrewStore(memory.state)
  const session = { id: 'main', header: { createdAt: 1 }, inheritedEventCount: 0, snapshotEvents: () => [] }
  const task = new Ledger(memory.state).start('user', 1, 'crew/quote', 1, { session, room })
  const request = store.append(room, 'user', 'Review project', task.id)
  const checkout = { sessionId: 'checkout-1', title: 'Review' }
  let visible = true
  const service = cobotCrew(memory, {
    workspaces: () => [project], activeAssignments: () => [], sourceBusy: () => false,
    tasks: (_room, ids) => visible && ids.includes(task.id) ? [{ id: task.id, requestId: request.id, projects: [checkout] }] : [],
    continuation: () => undefined,
    reference: (_store, bot, id, session) => visible && bot.id === room && id === task.id && (!session || session === checkout.sessionId)
      ? { taskId: id, requestId: request.id, projects: [], origins: [], goal: request.text, phase: 'executing' } : undefined,
    roomProgress: () => new Map([[room, { attentionCount: 2 }]]),
  }, () => true, async () => {})
  const call = (action: string, args = {}) => service.call({ action, room, ...args }, new AbortController().signal)
  assert.equal((await call('list')).recent[0].attentionCount, 2)
  assert.equal(service.sidebar().recent[0].attentionCount, 2)
  await call('send', { text: 'Hello' })
  await assert.rejects(call('send', { text: 'Question', referenceSessionId: checkout.sessionId }), /task_unavailable/)
  await assert.rejects(call('send', { text: 'Question', taskId: task.id, referenceSessionId: 'wrong' }), /task_unavailable/)
  await call('send', { text: 'What is the status?', taskId: task.id, referenceSessionId: checkout.sessionId })
  const latest = () => call('chat', { limit: 1 })
  const queued = await latest()
  assert.equal(queued.queued[0].referenceTaskId, task.id)
  assert.equal(queued.queued[0].referenceSessionId, checkout.sessionId)
  assert.equal(queued.tasks[0].id, task.id)
  visible = false
  assert.ok(!JSON.stringify(await latest()).includes(task.id))
  visible = true
  turn.result.resolve({ text: 'Still running.' })
  await t.waitFor(async () => assert.equal((await latest()).running, false), { interval: 1 })
  const reply = (await latest()).messages[0]
  const earlier = () => call('chat', { before: reply.id, limit: 1 })
  const sent = await earlier()
  assert.equal(sent.messages[0].referenceTaskId, task.id)
  assert.equal(sent.messages[0].referenceSessionId, checkout.sessionId)
  assert.equal(sent.messages[0].replyTo, request.id)
  assert.equal(sent.messages[0].taskId, undefined)
  assert.equal(sent.messages[0].steps[0].afterId, sent.messages[0].id)
  assert.equal(sent.tasks[0].id, task.id)
  assert.equal(sent.tasks[0].steps, undefined)
  assert.deepEqual(store.supplements(room, request.id), [])
  const addition = store.append(room, 'user', 'Also verify errors')
  store.bindFollowUp(room, request.id, addition.id)
  assert.equal((await latest()).messages[0].referenceTaskId, task.id)
  assert.deepEqual(store.supplements(room, request.id), [addition.text])
  await call('send', { text: 'Retry the question', taskId: task.id, referenceSessionId: checkout.sessionId })
  await setImmediate()
  const failed = await latest()
  assert.equal(failed.error, 'model_timeout')
  await call('retry', { id: failed.retryId, referenceSessionId: 'wrong' })
  await setImmediate()
  assert.equal(attempts, 2)
  assert.equal((await call('chat', { before: (await latest()).messages[0].id, limit: 1 })).messages[0].referenceSessionId,
    checkout.sessionId)
  visible = false
  assert.ok(!JSON.stringify(await earlier()).includes(task.id))
  assert.ok(!JSON.stringify(await earlier()).includes(checkout.sessionId))
  assert.ok(!JSON.stringify(await latest()).includes(task.id))
  store.removeMessage(room, request.id)
  assert.equal((await earlier()).messages[0].replyTo, undefined)
})

test('private messages run in order, with no future prompts in the model context or earlier pages', async t => {
  const turns = [deferred(), deferred(), deferred()]
  let next = 0
  const { crew, add } = fixture(t, req => turns[next++].model(req))
  const room = await add('Editor')
  await crew('send', { room, text: 'First' })
  const second = await crew('send', { room, text: 'Second' })
  await crew('send', { room, text: 'Third' })
  assert.equal(next, 1)
  const live = await crew('chat', { room })
  assert.deepEqual(live.queued.map(row => row.text), ['Second', 'Third'])
  assert.equal((await crew('chat', { room, before: live.messages[0].id })).queued, undefined)
  turns[0].result.resolve({ text: 'First reply' })
  await t.waitFor(() => assert.equal(next, 2), { interval: 1 })
  const input = turns[1].pending[0].input
  assert.equal(input.owner, 'Second')
  assert.deepEqual(input.history, [['owner', 'First'], ['Editor', 'First reply']])
  assert.equal((await crew('chat', { room })).queued.length, 1)
  await assert.rejects(crew('withdraw', { room, id: second.id }), /conflict/)
  turns[1].result.resolve({ text: 'Second reply' })
  await t.waitFor(() => assert.equal(next, 3), { interval: 1 })
  turns[2].result.resolve({ text: 'Third reply' })
  await setImmediate()
  const final = await crew('chat', { room })
  assert.equal(final.queued, undefined)
  assert.equal(final.running, false)
  assert.deepEqual(final.messages.map(m => m.text), ['First', 'First reply', 'Second', 'Second reply', 'Third', 'Third reply'])
})

test('enabling global memory does not expand access for running or queued replies', async t => {
  const first = deferred()
  const later: Request[] = []
  const { crew, add, memory } = fixture(t, async req => {
    if (!first.pending.length) return first.model(req)
    later.push(req)
    return { text: 'done' }
  })
  const room = await add('Editor')
  memory.files.append('global', 'note', { sessionId: 'owner', time: 1, start: 1, end: 2, origin: 'user' }, 'PROFILE')
  await memory.update({ enabled: false })
  await crew('send', { room, text: 'First' })
  await crew('send', { room, text: 'Queued before' })
  await memory.update({ enabled: true })
  await crew('send', { room, text: 'Queued after' })
  first.result.resolve({ text: 'First reply' })
  await t.waitFor(() => assert.equal(later.length, 2), { interval: 1 })
  assert.match(JSON.stringify(later[0].input), /First reply/)
  assert.doesNotMatch(JSON.stringify(later[0].input), /PROFILE/)
  assert.match(JSON.stringify(later[1].input), /PROFILE/)
})

test('post-only announcements preserve group order, skip models and memory, and never grant access', async t => {
  const first = deferred()
  const { crew, add, memory, project, services } = fixture(t, first.model)
  const editor = await add('Editor')
  const { id: room } = await crew('saveGroup', { group: { name: 'Team', members: [editor, await add('Reader')] } })
  const announce = (text: string, extra = {}) => crew('send', { room, text, announceOnly: true, ...extra })
  await assert.rejects(announce('hello', { room: editor }), /invalid_input/)
  await assert.rejects(announce('hello', { announceOnly: 'yes' }), /invalid_input/)
  const token = '@Sample/private.md'
  await assert.rejects(announce(token, { files: [{ token, workspace: project.id, path: 'private.md' }] }), /file_unavailable/)
  await crew('autoMemory', { room, enabled: true })
  const original = services.agentDefaultModel
  Object.assign(services, { agentDefaultModel: undefined })
  const announcement = '谢谢，先不用回复。'
  await announce(announcement)
  await setImmediate()
  assert.equal(first.pending.length, 0)
  assert.equal(memory.state.db.prepare('SELECT count(*) AS n FROM cobot_crew_pending').get()!.n, 0)
  Object.assign(services, { agentDefaultModel: original })
  const question = '@Editor 请把“先不用回复”翻译成英语。'
  await crew('send', { room, text: question })
  assert.deepEqual(first.pending[0].input.history, [['owner', announcement]])
  const note = '@all 明天十点开会'
  assert.equal((await announce(note)).queued, true)
  await crew('send', { room, text: '@Editor 会议时间？' })
  first.result.resolve({ text: 'Done' })
  await t.waitFor(() => assert.equal(first.pending.length, 2), { interval: 1 })
  assert.deepEqual(first.pending.map(call => call.input.owner), [question, '@Editor 会议时间？'])
  assert.deepEqual(first.pending[1].input.history.at(-1), ['owner', note])
  const done = await crew('chat', { room })
  assert.equal(done.queued, undefined)
  assert.deepEqual(done.messages.map(m => m.text), [announcement, question, 'Done', note, '@Editor 会议时间？', 'Done'])
  assert.equal(memory.state.db.prepare('SELECT count(*) AS n FROM cobot_crew_pending').get()!.n, 2)
})

test('a busy group accepts forwarded posts, respects withdrawal and waits for every named speaker', async t => {
  const first = deferred(), second = deferred()
  const calls: Request[] = []
  const named = '@Reader @Editor check this'
  const forwarded = 'Forwarded from Taylor\nAny thoughts?'
  const { crew, add } = fixture(t, async req => {
    calls.push(req)
    if (calls.length === 1) return first.model(req)
    if (req.input.self.name === 'Reader') return req.input.owner === named ? second.model(req) : { text: '[[SILENT]]' }
    return { text: 'Ready' }
  })
  const editor = await add('Editor'), reader = await add('Reader')
  const { id: room } = await crew('saveGroup', { group: { name: 'Group', members: [editor, reader] } })
  const send = (text: string, extra = {}) => crew('send', { room, text, ...extra })
  await send('@Editor start')
  const current = await crew('chat', { room })
  const watch = crew('chat', { room, watch: true, cursor: current.cursor })
  const remove = await send('@all ignore')
  assert.equal((await watch).queued[0].id, remove.id)
  await assert.rejects(crew('withdraw', { room: editor, id: remove.id }), /conflict/)
  await crew('withdraw', { room, id: remove.id })
  await send(named)
  assert.equal((await send(forwarded, { forwarded: true })).queued, true)
  const live = await crew('chat', { room })
  assert.deepEqual(live.messages, current.messages)
  assert.deepEqual(live.queued.map(row => row.text), [named, forwarded])
  assert.equal((await crew('chat', { room, before: live.messages[0].id })).queued, undefined)
  first.result.resolve({ text: 'First reply' })
  await t.waitFor(() => assert.equal(calls.length, 3), { interval: 1 })
  assert.deepEqual(calls.map(req => req.input.self.name), ['Editor', 'Reader', 'Editor'])
  for (const req of calls.slice(1)) {
    assert.equal(req.input.owner, named)
    assert.deepEqual(req.input.history, [['owner', '@Editor start'], ['Editor', 'First reply']])
    assert.equal(req.tools?.ask_member, undefined)
    assert.equal(req.tools?.cobot_task, undefined)
    assert.match(req.system, /Discuss only.*cannot edit files or delegate.*@mention just one/)
  }
  second.result.resolve({ text: 'Reader reply' })
  await t.waitFor(() => assert.equal(calls.length, 5), { interval: 1 })
  assert.deepEqual(calls.slice(3).map(req => [req.input.self.name, req.input.owner]), [
    ['Editor', forwarded], ['Reader', forwarded],
  ])
  const done = await crew('chat', { room })
  assert.equal(done.queued, undefined)
  assert.deepEqual(done.messages.filter(m => m.sender === 'user').map(m => m.text), ['@Editor start', named, forwarded])
  assert.deepEqual(done.messages.slice(-2).map(m => m.text), [forwarded, 'Ready'])
})

test('stopping a reply advances to the next message, including admitted images without uploading twice', async t => {
  const first = deferred(), second = deferred()
  const { services, crew, add } = fixture(t, req => first.pending.length ? second.model(req) : first.model(req))
  const room = await add('Editor')
  let uploads = 0
  const block = { type: 'image', attachment: { attachmentId: 'stored', mediaType: 'image/png', bytes: 3, width: 1, height: 1 } }
  Object.assign(services, { attachments: { async admitPromptContent() { uploads++; return [block] } } })
  await crew('send', { room, text: 'First' })
  await crew('send', { room, images: ['data:image/png;base64,YWJj'] })
  const { queued } = await crew('chat', { room })
  assert.equal(queued[0].imageCount, 1)
  assert.doesNotMatch(JSON.stringify(queued), /attachmentId|stored|data:image/)
  await crew('cancel', { room })
  assert.equal(first.pending[0].signal.aborted, true)
  assert.deepEqual(second.pending[0].images, [block])
  assert.equal(second.pending[0].signal.aborted, false)
  second.result.resolve({ text: 'Reviewed' })
  await setImmediate()
  assert.equal(uploads, 1)
  assert.deepEqual((await crew('chat', { room })).messages.map(m => m.text), ['First', '', 'Reviewed'])
})

test('granting a workspace cannot reroute an already queued private message', async t => {
  const first = deferred()
  const { crew, add, project } = fixture(t, first.model)
  const room = await add('Editor')
  await crew('send', { room, text: 'First' })
  const queued = await crew('send', { room, text: 'Keep this in chat' })
  await crew('workspaces', { room, workspaceIds: [project.id] })
  first.result.resolve({ text: 'First answer' })
  await t.waitFor(async () => assert.equal((await crew('chat', { room })).running, false), { interval: 1 })
  const chat = await crew('chat', { room })
  assert.equal(chat.queued[0].id, queued.id)
  assert.equal(chat.queued[0].failed, 1)
  assert.deepEqual(chat.messages.map(m => m.text), ['First', 'First answer'])
  await crew('withdraw', { room, id: queued.id })
})

for (const kind of ['private', 'group']) test('a revoked file cannot block later questions in a ' + kind + ' queue', async t => {
  const first = deferred(), second = deferred()
  const { services, crew, add, project } = fixture(t, req => first.pending.length ? second.model(req) : first.model(req))
  writeFileSync(join(project.path, 'guide.md'), 'Review')
  Object.assign(services, { workspaceFiles: { search: async () => ({ matches: [{ type: 'file', path: 'guide.md' }] }) } })
  const reviewer = await add('Reviewer')
  const peer = kind === 'group' ? await add('Peer') : undefined
  const room = peer ? (await crew('saveGroup', { group: { name: 'Team', members: [reviewer, peer] } })).id : reviewer
  await crew('workspaces', { room: reviewer, workspaceIds: [project.id] })
  if (peer) await crew('workspaces', { room: peer, workspaceIds: [project.id] })
  const { files } = await crew('files', { room, query: 'guide' })
  await crew('send', { room, text: '@Reviewer Hello' })
  const blocked = await crew('send', { room, files, text: '@Reviewer Check ' + files[0].token })
  await crew('send', { room, text: '@Reviewer Independent question' })
  await crew('workspaces', { room: peer ?? reviewer, workspaceIds: [] })
  if (peer) first.result.resolve({ text: 'Ready' })
  await t.waitFor(() => assert.equal(second.pending.length, 1), { interval: 1 })
  assert.equal(second.pending[0].input.owner, '@Reviewer Independent question')
  assert.doesNotMatch(JSON.stringify(second.pending[0].input), /guide.md/)
  const live = await crew('chat', { room })
  assert.equal(live.queued[0].failed, 1)
  await crew('withdraw', { room, id: blocked.id })
  second.result.resolve({ text: 'Done' })
  await setImmediate()
  assert.equal((await crew('chat', { room })).queued, undefined)
})

for (const change of ['none', 'membership', 'peer model']) test('group queue rechecks recipients on restart, change = ' + change, async t => {
  const first = deferred(), second = deferred()
  const { memory, add, crew, services } = fixture(t, req => first.pending.length ? second.model(req) : first.model(req))
  const editor = new CrewStore(memory.state).saveBot({ name: 'Editor', model: { provider: 'test', model: 'pinned' } }).id
  const reader = await add('Reader')
  const { id: room } = await crew('saveGroup', { group: { name: 'Review', members: [editor, reader] } })
  const start = () => cobotCrew(memory, {
    workspaces: () => [], tasks: () => [], read: assert.fail, dispatch: assert.fail,
  }, () => true, async () => {})
  const service = start()
  const signal = new AbortController().signal
  await service.call({ action: 'send', room, text: '@Editor start' }, signal)
  const queued = await service.call({ action: 'send', room, text: '@Editor original group only' }, signal)
  await service.stop()
  if (change === 'membership') await crew('saveGroup', { group: { id: room, members: [editor, await add('Guest')] } })
  if (change === 'peer model') services.agentDefaultModel.currentSelection = () => ({ provider: 'new', model: 'new' })
  const restarted = start()
  restarted.resumeQueued()
  restarted.resumeQueued()
  if (change === 'none') {
    assert.equal(second.pending.length, 1)
    assert.equal(second.pending[0].input.owner, '@Editor original group only')
  } else {
    assert.equal(second.pending.length, 0)
    assert.equal((await crew('chat', { room })).queued[0].failed, 1)
    await restarted.call({ action: 'withdraw', room, id: queued.id }, signal)
    await restarted.call({ action: 'send', room, text: '@Editor new post' }, signal)
    assert.doesNotMatch(JSON.stringify(second.pending[0].input), /original group only/)
  }
  second.result.resolve({ text: 'Done' })
  await setImmediate()
  await restarted.stop()
})

test('a shutdown leaves waiting turns for a single restart, with no replay of the old active turn', async t => {
  const first = deferred(), second = deferred()
  const { memory, add } = fixture(t, req => first.pending.length ? second.model(req) : first.model(req))
  const room = await add('Editor')
  const start = () => cobotCrew(memory, {
    workspaces: () => [], tasks: () => [], read: assert.fail, dispatch: assert.fail,
  }, () => true, async () => {})
  const service = start()
  for (const text of ['First', 'Second'])
    await service.call({ action: 'send', room, text }, new AbortController().signal)
  await service.stop()
  assert.equal(second.pending.length, 0)
  const restarted = start()
  restarted.resumeQueued()
  restarted.resumeQueued()
  assert.equal(second.pending.length, 1)
  assert.equal(second.pending[0].input.owner, 'Second')
  second.result.resolve({ text: 'Done' })
  await setImmediate()
  restarted.resumeQueued()
  assert.equal(second.pending.length, 1)
  await restarted.stop()
})

test('room watches wake on start, redact live text, and refresh on tool boundaries or completion', async t => {
  const { pending, model, result } = deferred()
  const { crew, add } = fixture(t, model)
  const room = await add('Live')
  const watch = (page, signal?: AbortSignal) => crew('chat', { room, cursor: page.cursor, watch: true }, signal)
  const starting = watch(await crew('chat', { room }))
  await crew('send', { room, text: 'start' })
  const active = await starting
  assert.equal(active.running, true)
  assert.deepEqual(active.progress, { sender: room, requestId: active.messages[0].id })
  assert.equal(active.messages[0].steps, undefined)
  const waiting = watch(active)
  pending[0].draft?.('token=example_secret')
  const update = await waiting
  assert.deepEqual(update.patch, { sender: room, text: 'token=[REDACTED]' })
  assert.equal(update.messages, undefined)
  assert.equal(update.tasks, undefined)
  const client = new AbortController()
  const cancelled = watch(update, client.signal)
  client.abort()
  await assert.rejects(cancelled)
  assert.equal(pending[0].signal.aborted, false)
  const activity = watch(update)
  pending[0].update?.('token=example_secret')
  pending[0].progress?.({ name: 'cobot_task', action: 'delegate' })
  const dispatch = await activity
  assert.notEqual(dispatch.cursor.key, update.cursor.key)
  assert.deepEqual(dispatch.progress, { ...active.progress, name: 'cobot_task', action: 'delegate' })
  assert.equal(dispatch.draft, undefined)
  assert.deepEqual(dispatch.messages.map(m => m.text), ['start', 'token=[REDACTED]'])
  const afterId = dispatch.messages[1].id
  const task = { name: 'cobot_task', action: 'delegate', afterId }
  assert.deepEqual(dispatch.messages[0].steps, [{ ...task, state: 'running' }])
  assert.equal(dispatch.messages[1].steps, undefined)
  const completing = watch(dispatch)
  pending[0].progress?.({ result: 'done' })
  const done = await completing
  assert.deepEqual(done.messages[0].steps, [{ ...task, state: 'done' }])
  assert.equal(dispatch.messages[0].steps[0].state, 'running')
  const unknown = watch(done)
  pending[0].progress?.({ name: 'private_tool', action: 'private_parameter' })
  const safe = await unknown
  assert.deepEqual(safe.progress, { ...active.progress, name: 'other' })
  assert.equal(safe.messages[0].steps[1].tool, 'private_tool')
  assert.doesNotMatch(JSON.stringify(safe), /private_parameter|example_secret/)
  const failure = watch(safe)
  pending[0].progress?.({ result: 'failed' })
  const clearing = watch(await failure)
  pending[0].draft?.('')
  const tools = await clearing
  assert.notEqual(tools.cursor.key, update.cursor.key)
  assert.equal(tools.draft, undefined)
  assert.deepEqual(tools.messages.map(m => m.text), ['start', 'token=[REDACTED]'])
  const saving = watch(tools)
  result.resolve({ text: 'Finished' })
  const saved = await saving
  assert.deepEqual(saved.messages.map(m => m.text), ['start', 'token=[REDACTED]', 'Finished'])
  assert.deepEqual(saved.messages[0].steps, [{ ...task, state: 'done' }, { name: 'other', tool: 'private_tool', state: 'failed', afterId }])
  assert.equal(saved.messages[2].steps, undefined)
  assert.equal(saved.draft, undefined)
  assert.equal(saved.progress, undefined)
})

test('private tools retain the preceding public message without guessing positions for legacy calls', async t => {
  const { crew, memory, add } = fixture(t, async ({ progress, update }) => {
    for (const text of ['', 'Checking files.', 'Verifying changes.']) {
      if (text) update?.(text)
      progress?.({ name: 'cobot_workspace' })
      progress?.({ result: 'done' })
    }
    return { text: 'Reviewed.' }
  })
  const room = await add('Reviewer')
  await crew('send', { room, text: 'Review' })
  await setImmediate()
  const [request, one, two, reply] = (await crew('chat', { room })).messages
  const steps = [request.id, one.id, two.id].map(afterId => ({ name: 'cobot_workspace', state: 'done', afterId }))
  assert.deepEqual(request.steps, steps)
  assert.deepEqual((await crew('chat', { room, before: reply.id })).messages[0].steps, steps)
  const legacy = { name: 'web_search', state: 'done' }
  memory.state.db.prepare('UPDATE cobot_crew_steps SET steps=? WHERE message=?')
    .run(JSON.stringify([legacy, { ...legacy, afterId: 'private' }, steps[2]]), request.id)
  assert.deepEqual((await crew('chat', { room })).messages[0].steps, [legacy, legacy, steps[2]])
})

test('only visible private requests carry bounded tool history, isolated from groups and removed with their message', async t => {
  const { crew, memory, add, sidebar } = fixture(t, async ({ progress }) => {
    progress?.({ preparing: true })
    for (let i = 0; i < 31; i++) {
      progress?.({ name: i === 0 ? 'cobot_workspace' : 'web_search', action: 'private argument' })
      progress?.({ result: 'done' })
    }
    progress?.({ name: 'cobot_task', action: 'private argument' })
    progress?.({ result: 'failed' })
    return { text: 'Reviewed.' }
  })
  const room = await add('Reviewer')
  await crew('send', { room, text: 'Check' })
  await setImmediate()
  const latest = await crew('chat', { room, limit: 1 })
  assert.equal(latest.messages[0].steps, undefined)
  const page = await crew('chat', { room, before: latest.messages[0].id })
  const [request] = page.messages
  assert.equal(request.steps.length, 30)
  assert.deepEqual(request.steps[0], { name: 'web_search', state: 'done', afterId: request.id })
  assert.equal(request.steps.at(-1).name, 'cobot_task')
  assert.equal(request.steps.at(-1).action, undefined)
  assert.equal(request.steps.at(-1).state, 'failed')
  assert.doesNotMatch(JSON.stringify(await sidebar()), /web_search|cobot_task/)
  const group = (await crew('saveGroup', { group: { name: 'Team', members: ['cobot', room] } })).id
  await crew('send', { room: group, text: '@Reviewer check' })
  await setImmediate()
  assert.doesNotMatch(JSON.stringify(await crew('chat', { room: group })), /web_search|cobot_task/)
  const stored = memory.state.db.prepare('SELECT steps FROM cobot_crew_steps')
  assert.equal(stored.all().length, 1)
  assert.doesNotMatch(String(stored.get()?.steps), /private argument|cobot_workspace/)
  await crew('removeMessage', { room, id: request.id })
  assert.equal(stored.get(), undefined)
})

test('group conversation searches stay out of live replies and previously saved history', async t => {
  const turn = deferred()
  const { crew, add, memory } = fixture(t, turn.model)
  const bot = await add('Reviewer')
  const { id: room } = await crew('saveGroup', { group: { name: 'Team', members: ['cobot', bot] } })
  await crew('send', { room, text: '@Reviewer What is my name?' })
  const search = { name: 'conversation_search' }
  turn.pending[0].progress?.(search, { query: 'name' })
  const live = await crew('chat', { room })
  const id = live.messages[0].id
  assert.equal(live.progress?.name, undefined)
  assert.equal(live.messages[0].steps, undefined)
  turn.pending[0].progress?.({ result: 'done' })
  turn.result.resolve({ text: 'How should I address you?' })
  await setImmediate()
  const { db } = memory.state
  assert.equal(db.prepare('SELECT steps FROM cobot_crew_steps WHERE message=?').get(id), undefined)
  db.prepare('INSERT INTO cobot_crew_steps(message,steps) VALUES (?,?)')
    .run(id, JSON.stringify([{ ...search, sender: bot, state: 'done', afterId: id }]))
  const saved = await crew('chat', { room })
  assert.deepEqual(saved.messages.map(m => m.sender), ['user', bot])
  assert.doesNotMatch(JSON.stringify(saved.messages), /conversation_search/)
})

test('private tool details keep actual inputs and masked results separate from the chat and model history', async t => {
  const { crew, add, project, memory, sidebar, access, services } = fixture(t, async ({ input, progress, tools }) => {
    if (input.owner === 'Again') {
      assert.doesNotMatch(JSON.stringify(input.history), /guide.md|internal text|check links/)
      return { text: 'OK.' }
    }
    const file = { workspace: project.id, path: 'guide.md' }
    progress?.({ name: 'cobot_workspace' }, file)
    progress?.({ result: 'done' }, await tools!.cobot_workspace.run(file))
    progress?.({ name: 'cobot_task', action: 'list' }, { scope: 'models', query: 'test' })
    progress?.({ result: 'done' }, { executionModels: [{ model: 'test', provider: 'local', credentials: 'hidden' }] })
    progress?.({ name: 'cobot_task', action: 'delegate' }, {
      workspace: project.id, title: 'Review docs', brief: 'check links token=private', reply: 'not duplicated', key: 'private-key',
    })
    progress?.({ result: 'done' }, { dispatched: true, status: 'queued', key: 'private-key' })
    progress?.({ name: 'cobot_connector' }, { query: 'private query' })
    progress?.({ result: 'done' }, { text: 'private result' })
    progress?.({ name: 'cobot_workspace' }, { workspace: project.id, path: 'missing.txt' })
    progress?.({ result: 'failed' }, { error: 'file_unavailable' })
    progress?.({ name: 'cobot_task', action: 'review' }, { ref: 'private-ref' })
    progress?.({ result: 'done' }, { canMerge: false, reason: 'pending', confirmation: 'pending', key: 'private-key' })
    return { text: 'Done.' }
  })
  const room = await add('Reviewer')
  await crew('workspaces', { room, workspaceIds: [project.id] })
  writeFileSync(join(project.path, 'guide.md'), 'internal text\npassword=secret\n' + 'a'.repeat(5000))
  await crew('send', { room, text: 'Check' })
  await setImmediate()
  const chat = () => crew('chat', { room })
  const page = await chat()
  const [request] = page.messages
  const [file, models, delegate, connector, failure, review] = request.steps
  assert.equal(file.detail.path, 'guide.md')
  assert.equal(file.detail.workspace, project.title)
  assert.equal(models.detail.scope, 'models')
  assert.equal(models.detail.query, 'test')
  assert.equal(delegate.detail.title, 'Review docs')
  assert.equal(connector.detail, undefined)
  assert.doesNotMatch(JSON.stringify(page), /internal text|check links|private result/)
  assert.doesNotMatch(JSON.stringify(await sidebar()), /guide.md|check links/)
  const stored = String(memory.state.db.prepare('SELECT steps FROM cobot_crew_steps').get()?.steps)
  assert.doesNotMatch(stored, /password=secret|private|not duplicated|hidden/)
  const expand = ({ detail: { message, id } }, other = room) => crew('toolDetail', { room: other, message, id })
  writeFileSync(join(project.path, 'guide.md'), 'different')
  const output = (await expand(file)).output
  assert.match(output, /^internal text\npassword=\[REDACTED\]/)
  assert.ok(output.length < 5000 && output.endsWith('…'))
  assert.deepEqual(JSON.parse((await expand(file)).parameters), { workspace: project.title, path: 'guide.md' })
  assert.deepEqual(JSON.parse((await expand(models)).parameters), { action: 'list', scope: 'models', query: 'test' })
  assert.equal((await expand(models)).output, 'test · local')
  assert.equal((await expand(delegate)).status, 'queued')
  assert.equal((await expand(delegate)).brief, 'check links token=[REDACTED]')
  assert.equal((await expand(failure)).output, 'file_unavailable')
  assert.deepEqual(JSON.parse((await expand(review)).output), { canMerge: false, reason: 'pending', confirmation: 'pending' })
  assert.deepEqual(JSON.parse((await expand(review)).parameters), { action: 'review' })
  await assert.rejects(expand(file, await add('Other')), /unavailable/)
  await crew('send', { room, text: 'Again' })
  await setImmediate()
  assert.equal((await chat()).messages.at(-1).text, 'OK.')
  access.workspace = false
  assert.equal((await chat()).messages[0].steps[0].detail, undefined)
  await assert.rejects(expand(file), /unavailable/)
  access.workspace = true
  services.workspaceRegistry.list = () => [{ ...project, path: tempDirectory('crew-rebound-') }]
  await assert.rejects(expand(file), /unavailable/)
  services.workspaceRegistry.list = () => [project]
  assert.equal((await expand(file)).output, output)
  await crew('removeMessage', { room, id: request.id })
  await assert.rejects(expand(file), /unavailable/)
})

test('a project report adds tool calls to the original request across pages and room service restarts', async t => {
  const { crew, memory, add } = fixture(t, async ({ progress }) => {
    progress?.({ name: 'cobot_task', action: 'delegate' })
    progress?.({ result: 'done' })
    return { text: 'Started.' }
  })
  const room = await add('Reporter')
  await crew('send', { room, text: 'Review' })
  await setImmediate()
  const [request, reply] = (await crew('chat', { room })).messages
  const session = { id: 'main', header: { createdAt: 1 }, inheritedEventCount: 0, snapshotEvents: () => [] }
  const task = new Ledger(memory.state).start('user', 1, 'crew/report', 1, { session, room })
  new CrewStore(memory.state).attachTask(room, request.id, task.id)
  const finish = Promise.withResolvers<void>()
  const queries = []
  let valid = true
  const service = cobotCrew(memory, {
    workspaces: () => [],
    tasks(room, ids, bot, includeActive) {
      queries.push({ room, ids, bot: bot.id, includeActive })
      return ids.includes(task.id) ? [{ id: task.id, requestId: request.id }] : []
    },
    followUp(store, room, taskId) {
      return { botId: room, requestId: store.taskRequest(room, taskId).id, valid: () => valid,
        async run(signal, spend, draft, progress) {
          progress({ name: 'cobot_task', action: 'continue' })
          await finish.promise
          progress({ result: 'failed' })
        } }
    },
  }, () => true, async () => {})
  const chat = (args = {}) => service.call({ action: 'chat', room, ...args }, new AbortController().signal)
  await chat({ limit: 1 })
  assert.equal(reply.replyTo, request.id)
  assert.deepEqual(queries.at(-1), { room, ids: [task.id], bot: room, includeActive: true })
  service.followUp(room, task.id)
  const latest = await chat({ limit: 1 })
  assert.equal(latest.reportingTaskId, task.id)
  assert.equal(latest.progress.requestId, request.id)
  assert.equal(latest.messages[0].steps, undefined)
  const first = { name: 'cobot_task', action: 'delegate', state: 'done', afterId: request.id }
  const second = { name: 'cobot_task', action: 'continue', afterId: reply.id }
  assert.deepEqual(latest.tasks[0].steps, [first, { ...second, state: 'running' }])
  const steps = async () => (await chat({ before: reply.id })).messages[0].steps
  assert.deepEqual(await steps(), [first, { ...second, state: 'running' }])
  assert.equal(queries.at(-1).includeActive, false)
  valid = false
  assert.equal((await chat()).reportingTaskId, undefined)
  assert.deepEqual(await steps(), [first])
  valid = true
  finish.resolve()
  await setImmediate()
  assert.equal((await chat()).reportingTaskId, undefined)
  const saved = await crew('chat', { room })
  assert.deepEqual(saved.messages[0].steps, [first, { ...second, state: 'failed' }])
})

test('cancel and disabling CoBot discard in-flight drafts and release the room', async t => {
  for (const disable of [false, true]) {
    const { pending, model } = deferred()
    const { crew, add, memory } = fixture(t, model)
    const room = await add('Ari')
    await crew('send', { room, text: 'check' })
    pending[0].draft?.('discard this')
    pending[0].progress?.({ name: 'memory_read' })
    if (disable) {
      await memory.update({ cobotEnabled: false })
      await memory.update({ cobotEnabled: true })
    } else await crew('cancel', { room })
    assert.equal(pending[0].signal.aborted, true)
    await setImmediate()
    const chat = await crew('chat', { room })
    assert.equal(chat.running, false)
    assert.equal(chat.draft, undefined)
    assert.equal(chat.error, undefined)
    assert.deepEqual(chat.messages.map(m => m.text), ['check'])
    assert.deepEqual(chat.messages[0].steps, [{ name: 'memory_read', state: 'ended', afterId: chat.messages[0].id }])
    await crew('remove', { room })
    assert.equal(memory.state.db.prepare('SELECT message FROM cobot_crew_steps').get(), undefined)
  }
})

test('an owner grant revoked during inference prevents late reply publication', async t => {
  const { model, result, pending } = deferred()
  const { crew, add, access } = fixture(t, model)
  const room = await add('Editor')
  await crew('send', { room, text: 'start' })
  const { cursor } = await crew('chat', { room })
  const watching = crew('chat', { room, cursor, watch: true })
  access.owner = false
  pending[0].progress?.({ name: 'cobot_workspace' })
  pending[0].draft?.('private draft')
  assert.throws(() => pending[0].update?.('private update'))
  await assert.rejects(watching, /revoked/)
  result.resolve({ text: 'should be discarded' })
  await setImmediate()
  access.owner = true
  const chat = await crew('chat', { room })
  assert.equal(chat.running, false)
  assert.equal(chat.messages[0].steps, undefined)
  assert.deepEqual(chat.messages.map(m => m.text), ['start'])
})

test('a bot selects only a configured chat model and keeps it across profile edits, rooms and consultations', async t => {
  const routes: Request['route'][] = []
  const { crew, add, memory, services } = fixture(t, async request => {
    routes.push(request.route)
    return { text: 'OK' }
  })
  const selected = { provider: 'alt', model: 'writer', reasoningEffort: 'high' }
  const inherited = { provider: 'test', model: 'default', reasoningEffort: 'low' }
  services.agentDefaultModel.currentSelection = () => inherited
  const main = { provider: 'deepseek-official', model: 'deepseek-flash' }
  memory.state.set('preferences', { cobot: main })
  Object.assign(services, { llm: {
    isModelInCatalog: (provider: string, model: string) => provider === selected.provider && model === selected.model,
    resolveCallConfig(route) {
      if (route.reasoningEffort === 'unknown') throw { code: 'UNSUPPORTED_REASONING_EFFORT' }
      return route
    },
  } })
  const room = await add('Writer')
  const choose = model => crew('saveBot', { bot: { id: room, model } })
  await assert.rejects(choose({ model: 'writer' }), /invalid_input/)
  await assert.rejects(choose({ ...selected, model: 'unknown' }), /model_unavailable/)
  await assert.rejects(choose({ ...selected, reasoningEffort: 'unknown' }), /unsupported_reasoning_effort/)
  await assert.rejects(choose({ ...selected, reasoningEffort: true }), /invalid_input/)
  await choose({ ...selected, private: 'not retained' })
  await crew('saveBot', { bot: { id: room, role: 'Reviewer' } })
  const chat = await crew('chat', { room })
  assert.deepEqual(chat.defaultModel, inherited)
  assert.deepEqual(chat.bots.find(b => b.id === room).model, selected)
  const send = async (room: string, text = 'Check the draft') => {
    await crew('send', { room, text })
    await setImmediate()
  }
  await send(room)
  const peer = await add('Peer')
  const group = await crew('saveGroup', { group: { name: 'Drafts', members: [peer, room, 'cobot'] } })
  await send(group.id, '@all Check the draft')
  assert.deepEqual(routes, [selected, inherited, selected, main])
  const bot = cobotCrew(memory, { workspaces: () => [], tasks: () => [], read: assert.fail, dispatch: assert.fail },
    () => true, async () => {})
  await bot.ask({ name: 'Writer', question: 'Review' }, new AbortController().signal, assert.fail)
  assert.deepEqual(routes.at(-1), selected)
  services.agentDefaultModel.currentSelection = () => ({ provider: '', model: '' })
  await send(room)
  assert.deepEqual(routes.at(-1), selected)
  await choose(null)
  assert.equal((await crew('chat', { room })).bots.find(b => b.id === room).model, undefined)
  await assert.rejects(send(room), /model_unavailable/)
  services.agentDefaultModel.currentSelection = () => inherited
  await send(room)
  assert.deepEqual(routes.at(-1), inherited)
})

test('crew RPC never echoes raw provider errors, clears recovered errors and rejects a missing route before saving', async t => {
  const failures = ['private provider message', 'model_quota']
  const { crew, add, services } = fixture(t, async () => {
    const error = failures.shift()
    if (error) throw Error(error)
    return { text: 'ok' }
  })
  const room = await add('Editor')
  for (const expected of ['model_error', 'model_quota', undefined]) {
    await crew('send', { room, text: 'retry' })
    await setImmediate()
    assert.equal((await crew('chat', { room })).error, expected)
  }
  services.agentDefaultModel.currentSelection = () => ({ provider: '', model: '' })
  await assert.rejects(crew('send', { room, text: 'not saved' }), /model_unavailable/)
  assert.deepEqual((await crew('chat', { room })).messages.map(m => m.text), ['retry', 'retry', 'retry', 'ok'])
})

test('automation RPC respects read-only and global scope, and memory can run independently of CoBot', async t => {
  const { request, access, memory } = fixture(t)
  const manage = (action: string) => request({ op: 'automations', action, owner: 'memory', id: 'organize' })
  access.readOnly = true
  assert.equal((await manage('list')).readOnly, true)
  await assert.rejects(manage('pause'), { code: 'read_only' })
  access.readOnly = false
  await memory.update({ cobotEnabled: false })
  await manage('pause')
  const result = await manage('list')
  assert.ok(!('owners' in result))
  assert.deepEqual(result.rows.map(r => [r.type, r.status, r.paused]), [['organize', 'paused', true]])
  access.owner = false
  await assert.rejects(manage('list'), { code: 'unavailable' })
  await assert.rejects(manage('resume'), { code: 'unavailable' })
  access.owner = true
  await manage('resume')
  assert.equal(memory.autoOrganize().paused, false)
  await memory.update({ enabled: false })
  const { rows } = await manage('list')
  assert.deepEqual(rows.map(r => [r.owner, r.status, r.paused]), [['memory', 'paused', false]])
  await assert.rejects(manage('pause'), /read_only/)
})

test('a specialist can save an owner preference and create a native daily task scoped to its chat', async t => {
  let result
  const runs: Request[] = []
  const timing = { kind: 'daily', daily: { time: '09:00:00', time_zone: 'Asia/Shanghai' } }
  const { memory, crew, add, services, request } = fixture(t, async req => {
    runs.push(req)
    const tools = req.tools!
    result = runs.length === 1 ? await tools.memory_note.run({ text: '先查 GitHub' }) :
      await tools.cobot_schedule.run({ action: 'create', owner: 'cobot', type: 'briefing', title: '插件日报',
        text: '检查 DSH 插件更新', timing })
    return { text: '完成' }
  })
  const jobs = new Map()
  Object.assign(services, { schedule: {
    async create(input) {
      const row = { ...input, id: 'native-1', status: 'active', updatedAt: 'now' }
      jobs.set(row.id, row)
      return row
    },
    async view({ id }) { return jobs.get(id) },
  } })
  memory.state.set('cobotSession', 'main')
  const room = await add('小研')
  const other = await add('小王')
  await crew('send', { room, text: '记住以后调研先查 GitHub' })
  await setImmediate()
  assert.deepEqual(result, { saved: true })
  await crew('send', { room, text: '每天上午九点调研一次外部 DSH 插件' })
  await setImmediate()
  assert.equal((runs[1].input as any).note, '先查 GitHub')
  assert.doesNotMatch(runs[1].system, /Only the owner can launch/)
  assert.equal(runs[1].tools!.cobot_task, undefined)
  assert.deepEqual(result, { id: 'native-1' })
  const row = jobs.get('native-1')
  assert.deepEqual(row.timing, timing)
  assert.equal(row.target.sessionId, 'main')
  assert.doesNotMatch(JSON.stringify(row), /插件|小研|GitHub/)
  const list = owner => request({ op: 'automations', action: 'list', owner })
  assert.equal((await list(room)).rows[0].type, 'briefing')
  assert.deepEqual((await list(other)).rows, [])
})

test('coordinator can consult a specialist with shared grants without loading or editing its DM', async t => {
  const requests: Request[] = []
  const { memory, crew, add } = fixture(t, async req => {
    requests.push(req)
    return { text: 'Review complete' }
  })
  const room = await add('Reviewer')
  const bot = cobotCrew(memory, { workspaces: () => [], tasks: () => [], read: assert.fail, dispatch: assert.fail },
    () => true, async () => {})
  memory.state.set('cobotConnectors', { github: { origin: 'connector:test', identity: 'test' } })
  const { note } = await crew('memory', { room })
  await crew('saveNote', { room, text: 'Private DM', version: note.version })
  await crew('send', { room, text: 'Private prompt' })
  await setImmediate()
  const ask = () => bot.ask({ name: 'Reviewer', question: 'Check the release' }, new AbortController().signal,
    assert.fail, 'cobot:main:4')
  const grant = (room, enabled) => crew('setConnector', { room, app: 'github', enabled })
  await assert.rejects(grant('not-a-room', true))
  assert.equal(requests[0].tools!.cobot_connector, undefined)
  await grant(room, true)
  assert.deepEqual(await ask(), { name: 'Reviewer', text: 'Review complete' })
  assert.deepEqual(requests[1].usageOrigin, { bot: room, room: 'cobot', run: 'cobot:main:4' })
  assert.equal(requests[1].update, undefined)
  assert.deepEqual(Object.keys(requests[1].tools!), ['cobot_connector'])
  assert.doesNotMatch(JSON.stringify(requests[1].input), /Private/)
  await grant('cobot', false)
  await ask()
  assert.equal(requests[2].tools!.cobot_connector, undefined)
  assert.equal((await crew('chat', { room })).messages.length, 2)
  await crew('remove', { room })
  assert.doesNotMatch(JSON.stringify(memory.state.get('cobotConnectors', {})), new RegExp(room))
})

test('workspace access enables chat dispatch using the owner message and the existing task card', async t => {
  const dispatched = []
  const finish = Promise.withResolvers<void>()
  const { memory, crew, project } = fixture(t, async req => {
    req.draft?.('I’ll check the tests.')
    assert.deepEqual(await req.tools!.cobot_task.run({ action: 'delegate', workspace: project.id,
      brief: 'invented brief', botId: 'cobot' }), { error: 'invalid_input' })
    const result = await req.tools!.cobot_task.run({ action: 'delegate', workspace: project.id })
    await finish.promise
    return { text: JSON.stringify(result) }
  })
  const { id: room } = await crew('saveBot', { bot: { name: 'Reviewer', workspaceIds: [project.id] } })
  const session = { id: 'main', header: { createdAt: 1 }, inheritedEventCount: 0, snapshotEvents: () => [] }
  const task = new Ledger(memory.state).start('user', 1, 'crew/project-result', 1, { session, room })
  const service = cobotCrew(memory, {
    workspaces: () => [project], tasks: () => [], activeAssignments: () => [], sourceBusy: () => false, read: assert.fail,
    dispatch: async (input, _signal, _valid, store) => {
      dispatched.push(input)
      store.attachTask(input.room, input.messageId, task.id)
      return { taskId: task.id }
    },
  }, () => true, async () => {})
  await service.call({ action: 'send', room, text: 'Check the tests in Sample' }, new AbortController().signal)
  await setImmediate()
  assert.equal(dispatched[0].bot.id, room)
  assert.equal(dispatched[0].workspaceId, project.id)
  assert.equal(dispatched[0].text, 'Check the tests in Sample')
  const live = await service.call({ action: 'chat', room }, new AbortController().signal)
  assert.deepEqual(live.draft, { sender: room, text: 'I’ll check the tests.' })
  assert.equal(live.progress.requestId, live.messages[0].id)
  assert.equal(live.messages[0].taskId, task.id)
  finish.resolve()
  await setImmediate()
  const { messages } = await crew('chat', { room })
  assert.equal(messages.length, 2)
  assert.equal(messages[0].taskId, task.id)
  assert.equal(messages[1].text, '{"dispatched":true}')
})

test('upgrading a profile freezes existing access once and never includes later workspaces', async t => {
  const { memory, add, crew, project, services } = fixture(t)
  const room = await add('Reviewer')
  const empty = await add('Writer')
  memory.state.db.prepare(`UPDATE cobot_crew_rooms SET data=json_remove(json_set(data, '$.access', 'work'), '$.workspaceIds')
    WHERE id=?`).run(room)
  const start = () => cobotCrew(memory, {
    workspaces: () => services.workspaceRegistry.list(), tasks: () => [], read: assert.fail, dispatch: assert.fail,
  }, () => true, async () => {})
  const first = start()
  await first.stop()
  services.workspaceRegistry.list = () => [project, { id: 'new', path: tempDirectory('crew-new-'), title: 'New' }]
  const second = start()
  const data = await crew('list')
  assert.equal(data.workspaces.length, 2)
  assert.deepEqual(data.bots.find(b => b.id === room).workspaceIds, [project.id])
  assert.deepEqual(data.bots.find(b => b.id === empty).workspaceIds, [])
  await second.stop()
})

test('workspace grants apply to the chosen executor, are independent of the main assistant and cannot be forged through a group', async t => {
  const { crew, add, project, services, memory } = fixture(t)
  const extra = { id: 'second', title: 'Second', path: tempDirectory('crew-second-') }
  services.workspaceRegistry.list = () => [project, extra]
  const room = await add('Reviewer')
  const { id: group } = await crew('saveGroup', { group: { name: 'Team', members: ['cobot', room] } })
  const save = (target: string, workspaceIds: unknown) => crew('workspaces', { room: target, workspaceIds })
  const bot = async () => (await crew('chat', { room })).bots.find(b => b.id === room)
  await assert.rejects(save('cobot', [project.id]), /invalid_input/)
  await assert.rejects(save(group, [project.id]), /invalid_input/)
  await assert.rejects(crew('saveBot', { bot: { id: room, access: 'work' } }), /invalid_input/)
  await save(room, [project.id])
  await assert.rejects(save(room, [extra.id, 'missing']), /workspace_unavailable/)
  assert.deepEqual((await bot()).workspaceIds, [project.id])
  for (const target of [room, group]) {
    await assert.rejects(crew('dispatch', { room: target, botId: room, workspaceId: extra.id, text: 'Test',
      team: false, worktree: false, requestId: 'check' }), /workspace_unavailable/)
    assert.equal((await crew('chat', { room: target })).messages.length, 0)
  }
  await memory.update({ workspace: { id: project.id, granted: false } })
  assert.equal((await bot()).access, 'work')
  assert.deepEqual((await bot()).workspaceIds, [project.id])
  assert.deepEqual((await crew('list')).bots[0].workspaceIds, [extra.id])
  await save(room, [project.id])
  await crew('saveBot', { bot: { id: room, workspaceIds: [project.id] } })
  assert.deepEqual(memory.settings().workspaces, [extra.id])
  await save(room, [extra.id])
  assert.deepEqual((await bot()).workspaceIds, [extra.id])
})

test('adding a grant leaves the current turn unchanged and revoking one prevents a late reply', async t => {
  const { pending, result, model } = deferred()
  const { crew, add, project } = fixture(t, model)
  const room = await add('Tester')
  await crew('send', { room, text: 'Start' })
  await crew('workspaces', { room, workspaceIds: [project.id] })
  assert.equal(pending[0].signal.aborted, false)
  assert.equal(pending[0].tools!.cobot_workspace, undefined)
  result.resolve({ text: 'Ready' })
  await setImmediate()
  assert.deepEqual((await crew('chat', { room })).messages.map(m => m.text), ['Start', 'Ready'])
  const next = deferred()
  const session = fixture(t, next.model)
  const { id } = await session.crew('saveBot', { bot: { name: 'Reviewer', workspaceIds: [session.project.id] } })
  await session.crew('send', { room: id, text: 'Inspect' })
  assert.ok(next.pending[0].tools!.cobot_workspace)
  await session.crew('workspaces', { room: id, workspaceIds: [] })
  assert.equal(next.pending[0].signal.aborted, true)
  await setImmediate()
  assert.deepEqual((await session.crew('chat', { room: id })).messages.map(m => m.text), ['Inspect'])
})

test('DSH environment-backed workspaces use their live directory and disappear when it is removed', async t => {
  const { services, crew, project } = fixture(t)
  let path = project.path
  Object.assign(services.workspaceRegistry, {
    list: () => [{ id: project.id, title: project.title, defaultEnvironmentId: 'test-env' }],
    environments: { mainDirectory: id => { assert.equal(id, 'test-env'); if (!path) throw Error('gone'); return path } },
  })
  assert.deepEqual((await crew('list')).workspaces, [project])
  path = ''
  assert.deepEqual((await crew('list')).workspaces, [])
})

test('retry marks its first call without dropping the preceding attempt or repeating the user message', async t => {
  let attempts = 0
  const { crew, add } = fixture(t, async ({ progress }) => {
    progress?.({ name: 'custom.search' })
    progress?.({ result: 'done' })
    if (++attempts === 1) throw Error('model_timeout')
    progress?.({ name: 'bad name token=hidden' })
    progress?.({ result: 'done' })
    return { text: 'Ready' }
  })
  const room = await add('Reviewer')
  await crew('send', { room, text: 'Check' })
  await setImmediate()
  const { retryId } = await crew('chat', { room })
  await crew('retry', { room, id: retryId })
  await setImmediate()
  const { messages } = await crew('chat', { room })
  assert.deepEqual(messages.map(m => m.text), ['Check', 'Ready'])
  assert.deepEqual(messages[0].steps.map(s => [s.tool, s.afterId, s.retry]),
    [['custom.search', retryId, undefined], ['custom.search', retryId, true], [undefined, retryId, undefined]])
  assert.doesNotMatch(JSON.stringify(messages), /hidden/)
})

test('image-only retry reuses the failed message and its room-scoped attachment exactly once', async t => {
  const runs: Request[] = []
  const { crew, add, memory, services } = fixture(t, async req => {
    runs.push(req)
    if (runs.length === 1) throw Error('model_timeout')
    return { text: 'Reviewed.' }
  })
  const room = await add('Editor'), other = await add('Writer')
  const url = 'data:image/png;base64,YWJj'
  const attachment = { attachmentId: 'stored', mediaType: 'image/png', bytes: 3, width: 1, height: 1 }
  const block = { type: 'image', attachment }
  let uploads = 0
  Object.assign(services, { attachments: {
    async admitPromptContent(parts) {
      uploads++
      assert.deepEqual(parts, [{ type: 'image', mediaType: 'image/png', data: 'YWJj' }])
      return [block]
    },
    async readImage(ref) {
      assert.deepEqual(ref, attachment)
      return { data: Buffer.from('abc') }
    },
  } })

  await crew('send', { room, text: '', images: [url] })
  await setImmediate()
  const failed = await crew('chat', { room })
  assert.equal(failed.error, 'model_timeout')
  assert.equal(failed.messages.length, 1)
  const [message] = failed.messages
  const { id } = message
  assert.equal(failed.retryId, id)
  assert.equal(message.imageCount, 1)
  assert.doesNotMatch(JSON.stringify(message), /attachmentId|data:image/)
  await assert.rejects(crew('images', { room: other, id }), /image_unavailable/)
  assert.deepEqual((await crew('images', { room, id })).images, [url])
  await assert.rejects(crew('retry', { room, id: id + 1 }), /conflict/)
  await crew('retry', { room, id })
  await setImmediate()
  const recovered = await crew('chat', { room })
  assert.equal(recovered.error, undefined)
  assert.equal(recovered.retryId, undefined)
  assert.equal(recovered.messages.length, 2)
  assert.deepEqual(recovered.messages[0], message)
  assert.equal(recovered.messages[1].text, 'Reviewed.')
  assert.deepEqual(runs.map(req => req.images), [[block], [block]])
  assert.equal(uploads, 1)
  assert.equal(memory.state.db.prepare('SELECT count(*) AS n FROM cobot_crew_images').get()?.n, 1)
  await assert.rejects(crew('retry', { room, id }), /conflict/)
})

test('a failed reply after a successful memory write cannot be retried', async t => {
  let calls = 0, result: unknown
  const { crew, add } = fixture(t, async req => {
    calls++
    result = await req.tools!.memory_note.run({ text: 'Prefer short replies.' })
    throw Error('model_network')
  })
  const room = await add('Writer')
  await crew('send', { room, text: 'Remember: Prefer short replies.' })
  await setImmediate()
  const chat = await crew('chat', { room })
  assert.deepEqual(result, { saved: true })
  assert.equal(chat.note.text, 'Prefer short replies.')
  assert.equal(chat.error, 'model_network')
  assert.equal(chat.retryId, undefined)
  await assert.rejects(crew('retry', { room, id: chat.messages[0].id }), /conflict/)
  assert.equal(calls, 1)
})

test('an image announcement validates uploads without querying a vision model', async t => {
  const calls: Request[] = []
  const { crew, add, services } = fixture(t, async request => {
    calls.push(request)
    return { text: 'Unexpected reply' }
  })
  const { id: room } = await crew('saveGroup', { group: { name: 'Team', members: [await add('Editor'), 'cobot'] } })
  let checks = 0
  const block = { type: 'image', attachment: { attachmentId: 'internal', mediaType: 'image/png', bytes: 3, width: 1, height: 1 } }
  Object.assign(services, {
    llm: { resolveModelInfo() { checks++; return { inputModalities: ['text'] } } },
    attachments: { admitPromptContent: () => [block] },
  })
  const announce = (image: string) => crew('send', { room, announceOnly: true, images: [image] })
  await assert.rejects(announce('invalid'), /image_invalid/)
  await announce('data:image/png;base64,YWJj')
  await setImmediate()
  assert.equal(checks, 0)
  assert.equal(calls.length, 0)
  const page = await crew('chat', { room })
  assert.equal(page.messages.length, 1)
  assert.equal(page.messages[0].imageCount, 1)
})

test('group chat refuses image input on a text-only model before storing an upload or message', async t => {
  const { crew, add, services } = fixture(t)
  const bot = await add('Editor')
  const { id: room } = await crew('saveGroup', { group: { name: 'Team', members: [bot, 'cobot'] } })
  let uploads = 0
  Object.assign(services, {
    llm: { resolveModelInfo: () => ({ inputModalities: ['text'] }) },
    attachments: { admitPromptContent() { uploads++; return [] } },
  })
  await assert.rejects(crew('send', { room, text: 'Review', images: ['data:image/png;base64,YWJj'] }), /model_image_unsupported/)
  assert.equal(uploads, 0)
  assert.deepEqual((await crew('chat', { room })).messages, [])
})

for (const busy of [false, true]) test((busy ? 'a queued' : 'an immediate') + ' group image goes to a vision model', async t => {
  const calls: Request[] = []
  const first = deferred()
  const { crew, services, memory } = fixture(t, async req => {
    if (busy && !first.pending.length) return first.model(req)
    calls.push(req)
    return { text: 'Looks good.' }
  })
  const designer = new CrewStore(memory.state).saveBot({ name: 'Designer', model: { provider: 'test', model: 'vision' } })
  const { id: room } = await crew('saveGroup', { group: { name: 'Team', members: ['cobot', designer.id] } })
  const images = ['data:image/png;base64,YWJj']
  const blocks = [{ type: 'image', attachment: { attachmentId: 'internal', mediaType: 'image/png', bytes: 3, width: 1, height: 1 } }]
  let uploads = 0
  Object.assign(services, {
    llm: { resolveModelInfo: (_: string, model: string) => ({ inputModalities: model === 'vision' ? ['image'] : ['text'] }) },
    attachments: { admitPromptContent() { uploads++; return blocks } },
  })
  if (busy) await crew('send', { room, text: '@CoBot start' })
  await assert.rejects(crew('send', { room, images, text: '@all' }), /model_image_unsupported/)
  await assert.rejects(crew('send', { room, images, text: '@CoBot' }), /model_image_unsupported/)
  assert.equal(uploads, 0)
  await crew('send', { room, images })
  if (busy) {
    const { queued } = await crew('chat', { room })
    assert.equal(queued[0].imageCount, 1)
    assert.doesNotMatch(JSON.stringify(queued), /imageMembers|attachmentId|internal/)
    await crew('cancel', { room })
  }
  await setImmediate()
  assert.equal(uploads, 1)
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0].route, designer.model)
  assert.deepEqual(calls[0].images, blocks)
  assert.deepEqual((calls[0].input as any).group.members, [['CoBot', ''], ['Designer', '']])
  assert.equal(calls[0].tools?.ask_member, undefined)
  assert.deepEqual((await crew('chat', { room })).messages.map(m => m.sender), busy ? ['user', 'user', designer.id] : ['user', designer.id])
})

test('file mentions recheck grants on send and only shared, selected files can be read in a group', async t => {
  const requests: Request[] = []
  const reads: any[] = []
  const { crew, add, project, services } = fixture(t, async request => {
    requests.push(request)
    if (request.tools?.cobot_workspace) {
      const read = (path: string) => request.tools!.cobot_workspace.run({ workspace: project.id, path })
      reads.push(await read('guide.md'), await read('other.md'), await read('.'))
    }
    return { text: 'Read it' }
  })
  project.title = '小研项目'
  writeFileSync(join(project.path, 'guide.md'), 'Guide text')
  writeFileSync(join(project.path, 'other.md'), 'Not selected')
  Object.assign(services, { workspaceFiles: { search: async () => ({ matches: [{ type: 'file', path: 'guide.md' }] }) } })
  const reviewer = await add('Reviewer')
  const peer = await add('小研')
  const { id: group } = await crew('saveGroup', { group: { name: 'Team', members: [reviewer, peer] } })
  const grant = (room: string, on: boolean) => crew('workspaces', { room, workspaceIds: on ? [project.id] : [] })
  const search = (room: string) => crew('files', { room, query: 'guide' })
  assert.equal((await search(reviewer)).hasWorkspaces, false)
  await grant(reviewer, true)
  const { files } = await search(reviewer)
  assert.equal(files[0].token, '@小研项目/guide.md')
  const input = { files, text: '@Reviewer Check ' + files[0].token }
  await grant(reviewer, false)
  await assert.rejects(crew('send', { room: reviewer, ...input }), /file_unavailable/)
  await grant(reviewer, true)
  assert.equal((await search(group)).hasWorkspaces, false)
  await assert.rejects(crew('send', { room: group, ...input }), /file_unavailable/)
  await grant(peer, true)
  assert.deepEqual((await search(group)).files, files)
  await crew('send', { room: group, ...input })
  await setImmediate()
  assert.equal((await crew('chat', { room: group })).error, undefined)
  assert.equal(requests.length, 1)
  const { self, files: refs } = requests[0].input as any
  assert.equal(self.name, 'Reviewer')
  assert.deepEqual(refs, [{ workspace: project.id, path: 'guide.md', token: files[0].token }])
  assert.equal(reads[0].text, 'Guide text')
  assert.deepEqual(reads.slice(1), [{ error: 'file_unavailable' }, { error: 'file_unavailable' }])
  assert.ok(requests[0].tools?.cobot_task)
  await crew('send', { room: group, text: '@all summarize' })
  await setImmediate()
  assert.equal(requests.length, 3)
  for (const request of requests.slice(1)) {
    assert.match(request.system, /Discuss only.*cannot edit files or delegate.*@mention just one/)
    assert.doesNotMatch(request.system, /Delegate clear requests/)
    assert.equal(request.tools?.cobot_task, undefined)
    assert.equal(request.tools?.cobot_execute, undefined)
    assert.equal(request.tools?.cobot_workspace, undefined)
  }
})

test('direct chats share the current profile and corrections while keeping their own notes', async t => {
  const turns: Request[] = []
  const { add, crew, memory } = fixture(t, async req => {
    turns.push(req)
    return { text: (req.input as any).personalMemory ? 'Hello River' : 'Hello' }
  })
  const room = await add('Editor')
  const other = await add('Reviewer')
  const { id: group } = await crew('saveGroup', { group: { name: 'Team', members: [room, other] } })
  const send = async (id = room, text = 'My name?', options = {}) => {
    await crew('send', { room: id, text, ...options })
    await setImmediate()
    return turns.at(-1)!.input as any
  }
  const store = new CrewStore(memory.state)
  store.saveNote(room, 'Owner: Sky. In this chat use Captain.', store.note(room).version)
  const note = store.note(room)
  assert.equal((await send()).personalMemory, undefined)
  const source = { sessionId: 'a', time: 100, start: 0, end: 2, origin: 'user' as const }
  memory.files.append('global', 'note', source, 'Owner: Sky')
  memory.files.publish(memory.files.view('global'), 'Owner: Sky')
  memory.files.append('global', 'note', { ...source, sessionId: 'b', time: 200 }, 'Correction: River')
  await crew('saveBot', { bot: { id: room, role: 'Editing' } })
  const pending = await send()
  assert.deepEqual(pending.personalMemory, { summary: 'Owner: Sky', latestSummarySourceTime: 100,
    pendingNotes: [{ time: 200, text: 'Correction: River' }] })
  assert.match(pending.note, /Captain/)
  assert.match(pending.history[0].at(-1), /^time=\d+$/)
  assert.equal(turns.at(-1)!.tools?.memory_read, undefined)
  memory.files.publish(memory.files.view('global'), 'Owner: River')
  assert.deepEqual((await send()).personalMemory, { summary: 'Owner: River', latestSummarySourceTime: 200, pendingNotes: [] })
  const reviewer = await send(other)
  assert.equal(reviewer.personalMemory.summary, 'Owner: River')
  assert.doesNotMatch(JSON.stringify(reviewer), /Captain/)
  assert.equal((await send(group, '@Editor My name?')).personalMemory, undefined)
  assert.doesNotMatch(JSON.stringify(await send(room, 'Forwarded', { forwarded: true })), /River/)
  const team = cobotCrew(memory, { workspaces: () => [], tasks: () => [], read: assert.fail, dispatch: assert.fail },
    () => true, async () => {})
  await team.ask({ name: 'Editor', question: 'Review' }, new AbortController().signal, assert.fail)
  assert.doesNotMatch(JSON.stringify(turns.at(-1)!.input), /River|Captain/)
  assert.ok(team.mobileTeam(new Map(), () => false, () => false).room(room).messages.some(m => m.text === 'Hello River'))
  await memory.update({ enabled: false })
  assert.doesNotMatch(JSON.stringify(await send()), /River/)
  assert.deepEqual(turns.at(-1)!.tools!.conversation_search.run({ query: 'River' }), [])
  assert.equal(store.note(room).version, note.version)
})

test('appending and consolidating notes retain prior replies only while their sources remain accessible', async t => {
  const turns: Request[] = []
  const { crew, memory, add } = fixture(t, async req => {
    turns.push(req)
    return { text: turns.length === 1 ? 'Plan A for Sky' : 'Done' }
  })
  const room = await add('Editor')
  const source = { sessionId: 'first', time: 1, start: 0, end: 2, origin: 'user' as const }
  const send = async () => {
    await crew('send', { room, text: 'Continue' })
    await setImmediate()
    const req = turns.at(-1)!
    return { input: req.input as any, hits: await req.tools!.conversation_search.run({ query: 'Plan A' }) }
  }
  memory.files.append('global', 'note', source, 'Owner: Sky')
  await send()
  memory.files.append('global', 'note', { ...source, sessionId: 'second', time: 2 }, 'Correction: River')
  const updated = await send()
  assert.match(JSON.stringify(updated.input.history), /Plan A/)
  assert.match(JSON.stringify(updated.hits), /Plan A/)
  assert.match(JSON.stringify(updated.input.personalMemory), /River/)
  for (let time = 3; time <= 12; time++) {
    memory.files.append('global', 'note', { ...source, sessionId: 'other-' + time, time }, 'Note ' + time)
  }
  const later = await send()
  assert.equal(later.input.personalMemory.pendingNotes.length, 10)
  assert.match(JSON.stringify(later.input.history), /Plan A/)
  memory.files.publish(memory.files.view('global'), 'Owner: River')
  assert.match(JSON.stringify((await send()).input.history), /Plan A/)
  memory.files.append('global', 'note', { ...source, sessionId: 'third', time: 13 }, 'Visible note')
  const permits = memory.permits.bind(memory)
  memory.permits = id => id !== 'first' && permits(id)
  const restricted = await send()
  assert.match(JSON.stringify(restricted.input.personalMemory), /Visible note/)
  assert.doesNotMatch(JSON.stringify(restricted.input), /Plan A|Sky|River/)
  assert.deepEqual(restricted.hits, [])
})

test('shared lookups page only the visible summary and recent notes, never session files or candidates', async t => {
  const { add, crew, memory } = fixture(t, async req => {
    const { memory_read: read, memory_search: search } = req.tools!
    assert.doesNotMatch(JSON.stringify(req.input), /MiddleDetail|PrivateDraft|SessionDetail|Restricted/)
    const result = await search.run({ query: 'middledetail' }) as any
    assert.equal(result.records.length, 1)
    assert.match(result.records[0].excerpt, /MiddleDetail/)
    assert.deepEqual(await read.run({ path: session.path }), { status: 'not_found' })
    assert.deepEqual(await read.run({ path: candidate.path }), { status: 'not_found' })
    assert.deepEqual(await read.run({ path: '../SUMMARY.md' }), { status: 'not_found' })
    assert.equal((await read.run({ path: 'SUMMARY.md' }) as any).content, summary)
    assert.deepEqual(await search.run({ query: 'Restricted' }), { records: [] })
    return { text: 'done' }
  })
  const room = await add('Editor')
  const source = { sessionId: 'test', time: 1, start: 1, end: 2, origin: 'user' as const }
  const summary = '语'.repeat(600) + 'MiddleDetail' + '文'.repeat(600)
  memory.files.edit('global', memory.files.view('global').version, 'SUMMARY.md', summary)
  const session = memory.files.append('global', 'session', source, 'SessionDetail')
  const candidate = memory.files.append('global', 'candidate', { ...source, project: 'private' }, 'PrivateDraft', true)
  memory.files.append('global', 'note', { ...source, taskId: 'no-authorization' }, 'Restricted')
  await crew('send', { room, text: 'Find the detail' })
  await setImmediate()
  assert.equal((await crew('chat', { room })).messages.at(-1).text, 'done')
})

test('revocation, disabled memory and erasure stop private replies and prevent reuse of earlier answers', async t => {
  for (const change of ['revoke', 'disable', 'forget']) {
    const turn = deferred()
    const { crew, memory, add } = fixture(t, turn.model)
    const room = await add('Editor')
    const source = { sessionId: 'private', time: 1, start: 1, end: 2, origin: 'user' as const }
    memory.files.append('global', 'note', source, 'SECRET-OWNER')
    await crew('send', { room, text: 'What is my name?' })
    const req = turn.pending[0]
    assert.match(JSON.stringify(req.input), /SECRET-OWNER/)
    req.update?.('Earlier reply with SECRET-OWNER')
    if (change === 'revoke') {
      const permits = memory.permits.bind(memory)
      memory.permits = id => id !== source.sessionId && permits(id)
    }
    if (change === 'disable') await memory.update({ enabled: false })
    if (change === 'forget') memory.files.forget('global', [source])
    turn.result.resolve({ text: 'Late reply with SECRET-OWNER' })
    await setImmediate()
    const page = await crew('chat', { room })
    assert.equal(page.messages.at(-1).text, 'Earlier reply with SECRET-OWNER')
    await crew('send', { room, text: 'Try again' })
    assert.equal(turn.pending.length, 2)
    assert.doesNotMatch(JSON.stringify(turn.pending.at(-1)!.input), /SECRET-OWNER/)
    await setImmediate()
  }
})

function memoryRoom(t: TestContext, summarize: Model = async () => ({ summary: 'Automatic' })) {
  const calls: Request[] = []
  const f = fixture(t, async request => {
    if (request.kind === 'chat' && (request.input as any).group && !request.tools?.ask_member) return { text: '[[SILENT]]' }
    if (request.kind === 'chat') return { text: 'Private model reply' }
    calls.push(request)
    return summarize(request)
  })
  const { memory, crew } = f
  const send = async (room: string, text: string) => {
    await crew('send', { room, text })
    await setImmediate()
  }
  const idle = () => memory.state.db.prepare('UPDATE cobot_crew_messages SET at=?').run(Date.now() - 180_000)
  const scan = () => memory.cobot!.organizeRooms()
  const note = async (room: string) => (await crew('memory', { room })).note
  const edit = async (room: string, text: string) => crew('saveNote', { room, text, version: (await note(room)).version })
  return { ...f, send, calls, idle, scan, note, edit }
}

test('automatic room learning never sends the shared profile or Bot replies to the organizer', async t => {
  const { add, memory, calls, send, idle, scan } = memoryRoom(t)
  const room = await add('Reviewer')
  memory.files.append('global', 'note', { sessionId: 'a', start: 0, end: 1, time: 1, origin: 'user' }, 'private profile')
  await send(room, 'Use this nickname here only')
  idle()
  await scan()
  assert.equal(calls.length, 1)
  assert.match(calls[0].system, /specific to this chat/)
  assert.doesNotMatch(JSON.stringify(calls[0].input), /private profile|Private model reply/)
})

test('automatic room memory batches new owner messages, preserves manual edits and isolates groups and providers', async t => {
  const { add, crew, memory, services, calls, send, idle, scan, note, edit } = memoryRoom(t, async req => ({
    summary: '- ' + (req.input as any).messages.at(-1),
  }))
  const bot = await add('Reviewer')
  const { id: room } = await crew('saveGroup', { group: { name: 'Team', members: ['cobot', bot] } })
  const main = { provider: 'main', model: 'brief' }
  const specialist = { provider: 'test', model: 'specialist', reasoningEffort: 'high' }
  memory.state.set('preferences', { cobot: main })
  await edit(bot, 'Manual text')
  await send(bot, 'I prefer tables')
  await send(bot, 'Always use English')
  await send(room, 'Team writes weekly')
  assert.deepEqual((await crew('chat', { room })).messages.map(m => m.sender), ['user'])
  services.agentDefaultModel.currentSelection = () => specialist
  await scan()
  assert.equal(calls.length, 0)
  idle()
  await Promise.all([scan(), scan()])
  assert.equal(calls.length, 2)
  const single = calls.find(c => c.route.provider === 'test')!
  const team = calls.find(c => c.route.provider === 'main')!
  const store = new CrewStore(memory.state)
  const [first, second] = store.messages(bot, 10).filter(m => m.sender === 'user')
  assert.deepEqual(single.usageOrigin, { bot: 'system', room: bot, run: 'crew:' + bot + ':batch:' + first.id + ':' + second.id })
  assert.deepEqual(team.usageOrigin, { bot: 'system', room, run: 'crew:' + room + ':' + store.messages(room, 1)[0].id })
  assert.equal(single.route.model, 'default')
  assert.equal(team.route.model, main.model)
  assert.deepEqual((single.input as any).messages, ['I prefer tables', 'Always use English'])
  assert.deepEqual((team.input as any).messages, ['Team writes weekly'])
  assert.equal(single.tools, undefined)
  assert.equal(single.images, undefined)
  assert.doesNotMatch(JSON.stringify(calls.map(c => c.input)), /Manual text|Private model reply/)
  assert.equal((await note(bot)).text, 'Manual text\n\n- Always use English')
  assert.equal((await note(room)).text, '- Team writes weekly')
  await scan()
  assert.equal(calls.length, 2)
  await send(bot, 'Use French instead')
  idle()
  await scan()
  assert.deepEqual(calls.at(-1)?.route, specialist)
  assert.equal((calls.at(-1)?.input as any).previous, '- Always use English')
  assert.equal((await note(bot)).text, 'Manual text\n\n- Use French instead')
  await edit(bot, 'Explicit decision')
  await send(bot, 'Report weekly')
  idle()
  await scan()
  assert.equal((calls.at(-1)?.input as any).previous, '')
  assert.equal((await note(bot)).text, 'Explicit decision\n\n- Report weekly')
  await send(room, '@Reviewer Use short headings')
  idle()
  await scan()
  assert.deepEqual(calls.at(-1)?.route, specialist)
  assert.equal((calls.at(-1)?.input as any).previous, '')
  assert.equal((await note(room)).text, '- Team writes weekly\n\n- @Reviewer Use short headings')
})

test('room and global switches, workspace access, deletion and memory routes are checked before organizing', async t => {
  const { crew, add, calls, memory, access, idle, scan, send, note } = memoryRoom(t)
  const room = await add('Reviewer')
  const toggle = (enabled: boolean) => crew('autoMemory', { room, enabled })
  await send(room, 'Withdraw before organizing')
  await toggle(false)
  await send(room, 'Do not process')
  idle()
  await scan()
  assert.equal((await crew('chat', { room })).autoMemory.enabled, false)
  await toggle(true)
  await scan()
  assert.equal(calls.length, 0)
  await send(room, 'Removed')
  const message = (await crew('chat', { room })).messages.at(-2)
  await crew('removeMessage', { room, id: message.id })
  idle()
  await scan()
  assert.equal(calls.length, 0)
  const other = { provider: 'different', model: 'memory' }
  memory.state.set('preferences', { memory: other, allowCrossProvider: false })
  await send(room, 'Only use original provider')
  idle()
  memory.pipeline.jobs.autoOrganizePaused = true
  await scan()
  assert.equal((await crew('chat', { room })).autoMemory.paused, true)
  memory.pipeline.jobs.autoOrganizePaused = false
  access.readOnly = true
  await assert.rejects(toggle(false), /read_only/)
  await scan()
  access.readOnly = false
  assert.equal(calls.length, 0)
  await scan()
  assert.deepEqual(calls[0].route, { provider: 'test', model: 'default' })
  memory.state.set('preferences', { memory: other, allowCrossProvider: true })
  await send(room, 'Allowed provider')
  idle()
  await scan()
  assert.deepEqual(calls[1].route, other)
  assert.equal((calls[1].input as any).previous, '')
  assert.ok((await note(room)).text)
  await send(room, 'Forget entire room')
  await crew('remove', { room })
  idle()
  await scan()
  assert.equal(calls.length, 2)
  assert.equal(memory.state.db.prepare('SELECT count(*) AS n FROM cobot_crew_pending').get()!.n, 0)
})

for (const change of ['edit', 'delete', 'pause']) {
  test(`room memory discards an in-flight summary after ${change}`, async t => {
    const pending = Promise.withResolvers<{ summary: string }>()
    const { add, crew, send, idle, scan, note, edit, calls } = memoryRoom(t, () => pending.promise)
    const room = await add('Analyst')
    await send(room, 'Older preference')
    idle()
    const work = scan()
    await setImmediate()
    assert.equal(calls.length, 1)
    if (change === 'edit') await edit(room, 'Use English')
    if (change === 'delete') {
      const message = (await crew('chat', { room })).messages.at(-2)
      await crew('removeMessage', { room, id: message.id })
    }
    if (change === 'pause') await crew('autoMemory', { room, enabled: false })
    pending.resolve({ summary: 'Replace note' })
    await work
    assert.equal((await note(room)).text, change === 'edit' ? 'Use English' : '')
    if (change === 'pause') await crew('autoMemory', { room, enabled: true })
    await scan()
    assert.equal(calls.length, 1)
  })
}

test('resuming while a reply is in progress never queues messages sent or paused while off', async t => {
  const reply = deferred()
  const { crew, memory, add } = fixture(t, reply.model)
  const a = await add('Analyst')
  const b = await add('Writer')
  await crew('autoMemory', { room: a, enabled: false })
  await crew('send', { room: a, text: 'Do not keep this' })
  await crew('send', { room: b, text: 'Withdraw this' })
  await crew('autoMemory', { room: b, enabled: false })
  for (const room of [a, b]) await crew('autoMemory', { room, enabled: true })
  reply.result.resolve({ text: 'Reply' })
  await setImmediate()
  for (const room of [a, b]) assert.equal((await crew('chat', { room })).messages.length, 2)
  assert.equal(memory.state.db.prepare('SELECT count(*) AS n FROM cobot_crew_pending').get()!.n, 0)
})

test('the normal memory sweep keeps other new messages when saving one to the note', async t => {
  const { add, crew, memory, send, idle, calls, note } = memoryRoom(t)
  const room = await add('Writer')
  await send(room, 'Save manually')
  await send(room, 'Use concise headings')
  const message = (await crew('chat', { room })).messages[0]
  await crew('saveNote', { room, text: message.text, message: message.id, version: (await note(room)).version })
  idle()
  await memory.pipeline.start()
  await setImmediate()
  assert.equal(calls.length, 1)
  assert.deepEqual((calls[0].input as any).messages, ['Use concise headings'])
  assert.equal((await note(room)).text, 'Save manually\n\nAutomatic')
})

test('removing an unprocessable message releases the next model batch', async t => {
  const { add, crew, services, send, idle, calls, note, scan } = memoryRoom(t, async request => {
    if (request.route.model === 'default') throw Error('model_unavailable')
    return { summary: '- Markdown' }
  })
  const room = await add('Writer')
  await send(room, 'Old model')
  idle()
  await scan()
  const chat = await crew('chat', { room })
  assert.equal(chat.autoMemory.error, 'model_unavailable')
  services.agentDefaultModel.currentSelection = () => ({ provider: 'test', model: 'available' })
  await send(room, 'Use Markdown')
  await crew('removeMessage', { room, id: chat.messages[0].id })
  idle()
  await scan()
  assert.equal(calls.length, 2)
  assert.equal((await note(room)).text, '- Markdown')
})

test('room organizer retains its queue on failure and observes the existing job retry delay', async t => {
  const { add, crew, memory, send, idle, scan, calls, note } = memoryRoom(t, async () => {
    if (calls.length === 1) throw Error('model_output_limit')
    return { summary: '- Markdown' }
  })
  const room = await add('Writer')
  await send(room, 'Present as Markdown')
  idle()
  await scan()
  assert.equal((await crew('chat', { room })).autoMemory.error, 'model_output_limit')
  assert.equal((await note(room)).text, '')
  await scan()
  assert.equal(calls.length, 1)
  memory.pipeline.jobs.reset('crew:' + room)
  await scan()
  assert.equal(calls.length, 2)
  assert.equal((await note(room)).text, '- Markdown')
  assert.equal((await crew('chat', { room })).autoMemory.error, undefined)
})

test('conversation search keeps actual hits within budget and hides inaccessible sources', async t => {
  let hits: string[][] = []
  let history: string[][] = []
  const { crew, add, memory, project } = fixture(t, async req => {
    history = req.input.history
    hits = await req.tools!.conversation_search.run({ query: '  回滚批次rx  ' }) as string[][]
    return { text: 'Got it' }
  })
  const room = await add('Release')
  const store = new CrewStore(memory.state)
  const lead = 'İ📦'.repeat(500)
  for (let i = 0; i < 6; i++) store.append(room, 'user', lead + '回滚批次RX-' + i + lead)
  store.append(room, room, lead + '回滚批次RX-7259。')
  store.append(room, 'user', lead + '回滚批次RX-private', undefined, [project.path])
  await crew('send', { room, text: '回滚批次RX 是多少？' })
  await setImmediate()
  assert.doesNotMatch(JSON.stringify(history), /回滚批次/)
  assert.match(hits.at(-1)![1], /^….*回滚批次RX-7259。$/)
  assert.equal(hits.at(-1)![0], 'Release')
  assert.ok(hits.length > 1)
  for (const [, text] of hits) {
    assert.match(text, /回滚批次RX-\d+/)
    assert.ok(text.isWellFormed())
    assert.ok(tokens(text) <= 900)
  }
  assert.ok(hits.reduce((sum, [, text]) => sum + tokens(text) + 8, 0) <= 2400)
  assert.doesNotMatch(JSON.stringify(hits), /private|是多少/)
})

test('only a single explicit mention gives the chosen group speaker a project tool', async t => {
  const calls: Request[] = []
  const { crew, add, project } = fixture(t, async request => {
    calls.push(request)
    return { text: (request.input as any).self.name === 'Reviewer' ? 'Reviewed.' : '[[SILENT]]' }
  })
  const reviewer = await add('Reviewer')
  await crew('workspaces', { room: reviewer, workspaceIds: [project.id] })
  const { id: room } = await crew('saveGroup', { group: { name: 'QA', members: ['cobot', reviewer] } })
  await crew('send', { room, text: '谁来检查？' })
  await setImmediate()
  assert.deepEqual(calls.map(c => c.usageOrigin?.bot), ['cobot', reviewer])
  for (const call of calls) {
    assert.equal(call.tools?.cobot_task, undefined)
    assert.equal(call.tools?.ask_member, undefined)
  }
  await crew('send', { room, text: '@Reviewer 检查一下' })
  await setImmediate()
  assert.equal(calls.length, 3)
  assert.ok(calls[2].tools?.ask_member)
  assert.ok(calls[2].tools?.cobot_task)
  assert.match(calls[2].system, /Delegate clear requests/)
  assert.doesNotMatch(calls[2].system, /Discuss only/)
  assert.deepEqual((await crew('chat', { room })).messages.map(m => m.sender), ['user', reviewer, 'user', reviewer])
})

test('group watches show a published reply immediately while other members are deciding', async t => {
  const early = deferred(), late = deferred()
  const { crew, add } = fixture(t, req => early.pending.length ? late.model(req) : early.model(req))
  const members = [await add('Editor'), await add('Reader')]
  const { id: room } = await crew('saveGroup', { group: { name: 'Team', members } })
  await crew('send', { room, text: '你们好' })
  const page = await crew('chat', { room })
  const watch = crew('chat', { room, watch: true, cursor: page.cursor })
  early.pending[0].draft?.('你好')
  late.pending[0].draft?.('[[SILENT]]')
  early.result.resolve({ text: '你好！' })
  const live = await watch
  assert.notDeepEqual(live.cursor, page.cursor)
  assert.equal(live.running, true)
  assert.equal(live.draft, undefined)
  assert.deepEqual(live.messages.map(m => m.text), ['你们好', '你好！'])
  late.result.resolve({ text: '[[SILENT]]' })
  await setImmediate()
  const done = await crew('chat', { room })
  assert.equal(done.running, false)
  assert.deepEqual(done.messages, live.messages)
})

test('cancelling a group turn aborts active members and leaves waiting members asleep', async t => {
  const turn = deferred()
  const { crew, add } = fixture(t, turn.model)
  const members = await Promise.all(['One', 'Two', 'Three', 'Four'].map(add))
  const { id: room } = await crew('saveGroup', { group: { name: 'QA', members } })
  await crew('send', { room, text: 'How should we test?' })
  await setImmediate()
  assert.deepEqual(turn.pending.map(req => req.usageOrigin?.bot), members.slice(0, 3))
  await crew('cancel', { room })
  assert.ok(turn.pending.every(req => req.signal.aborted))
  assert.equal(turn.pending.length, 3)
  const done = await crew('chat', { room })
  assert.equal(done.running, false)
  assert.equal(done.error, undefined)
  assert.deepEqual(done.messages.map(m => m.text), ['How should we test?'])
})

for (const text of ['@all review', 'review']) test('only failed members retry for ' + text, async t => {
  const started: string[] = []
  let active = 0
  let maximum = 0
  let fail = true
  const hold = Promise.withResolvers<void>()
  const { crew, add } = fixture(t, async req => {
    const name = req.input.self.name
    started.push(name)
    assert.equal(req.tools?.cobot_task, undefined)
    assert.equal(req.tools?.ask_member, undefined)
    maximum = Math.max(maximum, ++active)
    await hold.promise
    active--
    req.progress?.({ name: 'web_fetch' })
    req.progress?.({ result: name === 'Two' && fail ? 'failed' : 'done' })
    if (name === 'Two' && fail) throw Error('model_network')
    return { text: 'Answer from ' + name }
  })
  const members = await Promise.all(['One', 'Two', 'Three', 'Four'].map(add))
  const { id: room } = await crew('saveGroup', { group: { name: 'Review', members } })
  await crew('send', { room, text })
  await setImmediate()
  assert.deepEqual(started, ['One', 'Two', 'Three'])
  hold.resolve()
  await setImmediate()
  const page = await crew('chat', { room })
  assert.equal(maximum, 3)
  assert.equal(page.error, 'model_network')
  assert.equal(page.messages.length, 4)
  assert.equal(page.retryId, page.messages[0].id)
  fail = false
  await crew('retry', { room, id: page.retryId })
  await setImmediate()
  assert.deepEqual(started, ['One', 'Two', 'Three', 'Four', 'Two'])
  const done = await crew('chat', { room })
  assert.equal(done.error, undefined)
  assert.equal(done.messages.length, 5)
  assert.equal(new Set(done.messages.map(m => m.sender)).size, 5)
  assert.equal(done.messages[0].steps, undefined)
})

test('forged task selections and retired retry requests fail before a message or model call', async t => {
  const { crew, add } = fixture(t, async () => assert.fail('unauthorized prompt'))
  const room = await add('Review')
  await assert.rejects(crew('send', { room, taskId: 'another-room', text: 'Continue' }), /task_unavailable/)
  await assert.rejects(crew('retryReport', { room, taskId: 'another-room' }), /invalid_input/)
  assert.equal((await crew('chat', { room })).messages.length, 0)
})

for (const speaker of ['Reviewer', 'CoBot']) {
  test('revoking another member’s workspace preserves a direct group reply from ' + speaker, async t => {
    const { pending, result, model } = deferred()
    const { crew, memory, project } = fixture(t, model)
    const { id: reviewer } = await crew('saveBot', { bot: { name: 'Reviewer', workspaceIds: [project.id] } })
    const { id: room } = await crew('saveGroup', { group: { name: 'QA', members: ['cobot', reviewer] } })
    await crew('send', { room, text: '@' + speaker + ' inspect' })
    assert.equal(pending.length, 1)
    const list = () => pending[0].tools!.cobot_task.run({ action: 'list', scope: 'workspaces' })
    const expected = { workspaces: [{ id: project.id, title: project.title }] }
    assert.deepEqual(await list(), expected)
    if (speaker === 'Reviewer') await memory.update({ workspace: { id: project.id, granted: false } })
    else await crew('workspaces', { room: reviewer, workspaceIds: [] })
    assert.equal(pending[0].signal.aborted, false)
    assert.deepEqual(await list(), expected)
    result.resolve({ text: 'Reviewed.' })
    await setImmediate()
    const { messages, error } = await crew('chat', { room })
    assert.equal(error, undefined)
    assert.deepEqual(messages.map(m => m.sender), ['user', speaker === 'Reviewer' ? reviewer : 'cobot'])
    assert.equal(messages[1].text, 'Reviewed.')
  })
}
