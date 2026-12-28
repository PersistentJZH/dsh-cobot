import { strict as assert } from 'node:assert'
import { randomUUID } from 'node:crypto'
import { test, type TestContext } from 'node:test'
import { registerCoBot } from '../src/cobot.ts'
import { cobotCrew } from '../src/cobot-crew.ts'
import { executionOptions } from '../src/cobot-crew-tools.ts'
import { dispatchGuide, dispatchPolicy, type DispatchPolicy } from '../src/cobot-dispatch-policy.ts'
import type { Host } from '../src/host.ts'
import { parse } from '../src/mobile/contracts.ts'
import { ProjectMemory } from '../src/service.ts'
import { uiDispatcher } from '../src/ui.ts'
import { tempDirectory } from './temp-directory.ts'

const light = { provider: 'local', model: 'fast' }
const other = { provider: 'other', model: 'fast' }
const fixed: DispatchPolicy = { mode: 'fixed', preference: 'balanced', models: [light] }
const auto: DispatchPolicy = { mode: 'auto', preference: 'quality', models: [other, light] }

function fixture(t: TestContext) {
  const access = { owner: true, readOnly: false }
  const checked: object[] = []
  const llm = {
    isModelInCatalog: (provider: string, model: string) => ['local', 'other'].includes(provider) && model !== 'missing',
    async resolveCallConfig(route: typeof light) {
      if (route.model === 'broken') throw Error('private adapter error')
      checked.push(route)
      return { ...route, options: 'private adapter configuration' }
    },
  }
  const services = {
    llm, remoteAccess: { allows: () => access.owner },
    sandboxPolicy: { resolve: () => ({ mode: access.readOnly ? 'read-only' : 'workspace-write' }) },
    agentDefaultModel: { currentSelection: () => light },
    workspaceRegistry: { list: () => [] },
  }
  const ctx: Host = {
    get: name => services[name as keyof typeof services], agents: new Map(),
    workingDirectory: { get: () => '' }, systemPrompt: { section() {}, context() {} },
    tools: { guard() {}, include() {} }, logger: { warn() {} }, effect() {}, inject() {}, provide() {}, on() {},
  }
  const memory = new ProjectMemory(ctx, tempDirectory('dispatch-policy-'), async () => assert.fail('unexpected model request'))
  const cobot = memory.cobot = registerCoBot(ctx, memory)
  t.after(() => memory.close())
  const ui = uiDispatcher(ctx, memory, cobot)
  const crew = (action: string, args = {}, signal = new AbortController().signal) =>
    ui('cobot', { op: 'crew', action, ...args }, signal) as Promise<Record<string, any>>
  const read = async (room: string) => (await crew('dispatchPolicy', { room })).policy
  const save = (room: string, policy: unknown, signal?: AbortSignal) => crew('saveDispatchPolicy', { room, policy }, signal)
  return { memory, llm, checked, access, crew, read, save }
}

test('dispatch choices belong to one bot, never its chat profile, and disappear on reset or removal', async t => {
  const { memory, checked, crew, read, save } = fixture(t)
  const { id } = await crew('saveBot', { bot: { name: 'Writer', model: other, dispatchPolicy: fixed } })
  assert.equal(await read('cobot'), null)
  assert.equal(await read(id), null)
  await save('cobot', fixed)
  checked.length = 0
  await save(id, { ...auto, models: [{ ...other, options: 'hidden' }, light, other], team: true })
  assert.deepEqual(checked, [other, light])
  assert.deepEqual(await read(id), auto)
  assert.deepEqual(dispatchPolicy(memory.state, id), auto)
  assert.deepEqual(await read('cobot'), fixed)
  await crew('saveBot', { bot: { id, name: 'Editor', policy: null, dispatchPolicy: null } })
  const bot = (await crew('list')).bots.find(b => b.id === id)
  assert.deepEqual(bot.model, other)
  assert.equal('dispatchPolicy' in bot || 'policy' in bot, false)
  assert.deepEqual(await read(id), auto)
  assert.equal(memory.settings().cobot, undefined)
  await save('cobot', null)
  assert.equal(await read('cobot'), null)
  await crew('remove', { room: id })
  assert.equal(dispatchPolicy(memory.state, id), null)
  await assert.rejects(read(id), /invalid_input/)
})

test('new assignments default to the Bot’s effort only for the same selected provider and model', async t => {
  const { memory, llm, crew, save } = fixture(t)
  const model = { ...light, reasoningEffort: 'high' }
  const { id } = await crew('saveBot', { bot: { name: 'Writer', model } })
  const bot = (await crew('list')).bots.find(b => b.id === id)
  const choose = (args = {}) => executionOptions(memory, bot, args)
  assert.deepEqual(await choose(), { provider: undefined, model: undefined, reasoningEffort: undefined, team: undefined })
  assert.deepEqual(await choose({ ...light, team: true }), { ...model, team: true })
  assert.equal((await choose({ ...light, reasoningEffort: 'low' })).reasoningEffort, 'low')
  assert.equal((await choose(other)).reasoningEffort, undefined)
  assert.equal((await choose({ ...light, model: 'another' })).reasoningEffort, undefined)
  Object.assign(llm, { listProviders: () => [{ id: other.provider }, { id: light.provider }],
    listModels: () => [{ id: light.model }] })
  assert.deepEqual(await choose({ model: light.model }), { ...model, team: undefined })
  await save(id, auto)
  await assert.rejects(choose(), /model_unavailable/)
  assert.equal((await choose(other)).reasoningEffort, undefined)
  assert.equal((await choose(light)).reasoningEffort, 'high')
  await save(id, fixed)
  assert.deepEqual(await choose(), { ...model, team: undefined })
  assert.equal((await choose({ reasoningEffort: 'low' })).reasoningEffort, 'low')
  assert.equal((await choose({ ...other, reasoningEffort: 'low' })).reasoningEffort, undefined)
})

test('legacy dispatch settings keep model choices without requiring confirmation to change models', async t => {
  const { memory, read, save } = fixture(t)
  const key = 'cobotDispatchPolicy:cobot'
  for (const policy of [auto, fixed]) {
    const legacy = { ...policy, allowUpgrade: false }
    memory.state.set(key, legacy)
    assert.deepEqual(await read('cobot'), policy)
    const guide = dispatchGuide(dispatchPolicy(memory.state, 'cobot'))
    assert.doesNotMatch(guide, /ask the owner|upgrad|stronger model/i)
    assert.match(guide, policy.mode === 'auto' ? /Prioritize reliable results/ : /pinned the execution model/)
    await save('cobot', legacy)
    assert.deepEqual(memory.state.get(key, null), policy)
  }
})

test('dispatch policy validates complete selections and preserves an unavailable selection until repaired', async t => {
  const { read, save, llm } = fixture(t)
  const models = Array.from({ length: 80 }, (_, i) => ({ provider: 'local', model: String(i) }))
  await save('cobot', { ...auto, models, preference: 'economy' })
  assert.deepEqual((await read('cobot')).models, models)
  for (const value of [undefined, {}, [], false, { ...auto, mode: 'unknown' }, { ...auto, preference: 'unknown' },
    { ...auto, models: [] }, { ...auto, models: null },
    { ...auto, models: [null] }, { ...auto, models: [{ model: 'fast' }] }, { ...auto, models: [{ ...light, model: ' ' }] },
    { ...fixed, models: [light, other] }, { ...fixed, preference: 'quality' }])
    await assert.rejects(save('cobot', value), /invalid_input/)
  for (const model of ['missing', 'broken'])
    await assert.rejects(save('cobot', { ...auto, models: [light, { ...other, model }] }), /model_unavailable/)
  llm.isModelInCatalog = () => false
  await assert.rejects(save('cobot', fixed), /model_unavailable/)
  assert.deepEqual((await read('cobot')).models, models)
  await save('cobot', null)
  assert.equal(await read('cobot'), null)
})

test('only owner settings can change dispatch choices, never groups, model setup or mobile profiles', async t => {
  const { memory, access, crew, read, save } = fixture(t)
  const { setup } = cobotCrew(memory, { workspaces: () => [], tasks: () => [], read: assert.fail, dispatch: assert.fail },
    () => true, async () => {})
  setup({ action: 'create', bots: [{ name: 'Writer', dispatchPolicy: auto, policy: auto }] })
  const id = (await crew('list')).bots.find(b => b.name === 'Writer').id
  assert.equal(await read(id), null)
  assert.throws(() => setup({ action: 'saveDispatchPolicy', room: id, policy: auto }), /invalid_input/)
  assert.throws(() => parse('createBot', { requestId: randomUUID(), name: 'Remote', avatar: 1, policy: auto }), { status: 400 })
  const group = await crew('saveGroup', { group: { name: 'Editors', members: ['cobot', id] } })
  for (const room of [group.id, randomUUID()]) {
    await assert.rejects(read(room), /invalid_input/)
    await assert.rejects(save(room, fixed), /invalid_input/)
  }
  await save(id, fixed)
  access.readOnly = true
  assert.deepEqual(await read(id), fixed)
  await assert.rejects(save(id, null), /read_only/)
  access.readOnly = false
  access.owner = false
  await assert.rejects(read(id), /unavailable/)
  await assert.rejects(save(id, null), /unavailable/)
  assert.deepEqual(dispatchPolicy(memory.state, id), fixed)
})

test('a suspended catalog lookup cannot save after owner revocation, cancellation or bot removal', async t => {
  const { memory, llm, access, crew, save } = fixture(t)
  const { id } = await crew('saveBot', { bot: { name: 'Writer' } })
  for (const reason of ['revoke', 'cancel', 'remove']) {
    const gate = Promise.withResolvers<void>()
    const controller = new AbortController()
    llm.resolveCallConfig = async route => { await gate.promise; return { ...route, options: '' } }
    const pending = save(id, fixed, controller.signal)
    if (reason === 'revoke') access.readOnly = true
    if (reason === 'cancel') controller.abort()
    if (reason === 'remove') await crew('remove', { room: id })
    gate.resolve()
    await assert.rejects(pending, /read_only|aborted|invalid_input/)
    assert.equal(dispatchPolicy(memory.state, id), null)
    access.readOnly = false
  }
})
