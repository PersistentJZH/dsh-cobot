import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { cobotCrew } from '../src/cobot-crew.ts'
import { crewProjects } from '../src/cobot-crew-projects.ts'
import { CrewStore } from '../src/cobot-crew-store.ts'
import { Ledger } from '../src/cobot-ledger.ts'
import { projects } from '../src/cobot-projects.ts'
import { crewAutomations, type CrewBriefing } from '../src/crew-automations.ts'
import type { Model } from '../src/model.ts'
import type { ProjectMemory } from '../src/service.ts'
import { State } from '../src/state.ts'
import { tempDirectory } from './temp-directory.ts'

function fixture(t: TestContext) {
  const profile = tempDirectory('crew-automations-')
  const native = new Map()
  const api = {
    async create(input) {
      const id = String(native.size + 1)
      const row = { ...input, id, records: [], status: 'active', updatedAt: 'initial' }
      native.set(id, row)
      return row
    },
    async view({ id }) { return native.get(id) ?? { code: 'schedule_not_found' } },
    async history({ id }) { return { records: native.get(id).records } },
    async edit({ id, action, patch, expectedUpdatedAt }) {
      const row = native.get(id)
      assert.equal(row.updatedAt, expectedUpdatedAt)
      if (action === 'delete') return { deleted: native.delete(id) }
      if ('active' in patch) row.status = patch.active ? 'active' : 'paused'
      return Object.assign(row, patch, { updatedAt: row.updatedAt + 'x' })
    },
  }
  function receipt(id, messageId: string, changes = {}) {
    const row = native.get(id)
    const at = '2026-12-24T08:00:00Z'
    row.lastDelivery = { messageId, targetSessionId: 'main', prompt: row.prompt, scheduledAt: at, deliveredAt: at, ...changes }
    row.records.unshift(row.lastDelivery)
  }
  const controls = { open: true, busy: false, budget: 8 }
  const pending: Array<{ input: CrewBriefing; signal: AbortSignal } & PromiseWithResolvers<string | {
    text: string; origins: string[]; validate: () => void
  }>> = []
  function host() {
    const state = new State(profile)
    state.set('cobotSession', 'main')
    const store = new CrewStore(state)
    const memory = { state, settings: () => controls, permits: () => true, writable: () => true,
      ctx: { agents: new Map(), get: name => name === 'schedule' ? api : undefined, logger: { warn() {} } },
    } as unknown as ProjectMemory
    const jobs = crewAutomations(memory, store, () => controls.open, {
      busy: () => controls.busy,
      spendWakeup() {
        if (!controls.budget) return false
        controls.budget--
        return true
      },
      run(input, signal) {
        const wait = Promise.withResolvers<string | { text: string; origins: string[]; validate: () => void }>()
        pending.push({ input, signal, ...wait })
        return wait.promise
      },
    })
    t.after(async () => {
      for (const job of pending) job.resolve('cleanup')
      await jobs.stop()
      state.close()
    })
    return { ...jobs, store, state, memory }
  }
  const first = host()
  const bot = first.store.saveBot({ name: 'Editor' }).id
  const group = first.store.saveGroup({ name: 'Team', members: ['cobot', bot] }).id
  const create = async (owner = bot, type = 'briefing') => {
    const result = await first.manage({ action: 'create', owner, type, title: 'Private task',
      text: 'Check the inbox', timing: { kind: 'every', every_seconds: 600 } })
    return result.id!
  }
  return { ...first, host, bot, group, pending, native, api, controls, create, receipt }
}

test('a scheduled bot uses its read-only tools and posts the result with workspace provenance in its original chat', async t => {
  const { bot, group, store, state, memory, receipt, create } = fixture(t)
  const path = tempDirectory('scheduled-workspace-')
  writeFileSync(join(path, 'inbox.txt'), 'Two updates')
  const get = memory.ctx.get
  memory.ctx.get = name => name === 'workspaceRegistry' ? { list: () => [{ id: 'project', path }] } : get(name)
  memory.settings().workspaces = ['project']
  store.saveBot({ id: bot, workspaceIds: ['project'] }, ['project'])
  const ledger = new Ledger(state)
  const open = () => true
  const project = crewProjects(memory, ledger, projects(memory, ledger, open),
    async () => assert.fail('no delegation'), open, () => {})
  const inputs: unknown[] = []
  const runs = new Set<string>()
  const model: Model = async ({ input, tools, usageOrigin }) => {
    assert.equal(usageOrigin?.bot, bot)
    assert.equal(usageOrigin.room, bot)
    assert.equal(usageOrigin.purpose, 'followup')
    runs.add(usageOrigin.run)
    inputs.push(input)
    assert.ok(tools && !tools.cobot_schedule && !tools.memory_note)
    if (!tools.cobot_workspace) {
      assert.equal(tools.cobot_task, undefined)
      return { text: 'No access' }
    }
    assert.deepEqual(await tools.cobot_task.run({ action: 'delegate' }), { error: 'direct_request_required' })
    const data = await tools.cobot_workspace.run({ workspace: 'project', path: 'inbox.txt' }) as { text: string }
    return { text: data.text }
  }
  Object.assign(memory, { model, route: () => ({ provider: 'local', model: 'fixture' }) })
  const crew = cobotCrew(memory, project, open, async () => {}, undefined, () => true)
  const id = await create()
  receipt(id, 'first')
  await crew.automations.deliver()
  await setImmediate()
  const [message] = store.messages(bot, 10)
  assert.deepEqual(store.messages(bot, 10).map(m => [m.sender, m.text]), [[bot, 'Two updates']])
  assert.deepEqual(store.origins(message.id), [path])
  assert.match(JSON.stringify(inputs[0]), /Check the inbox/)
  assert.match(JSON.stringify(inputs[0]), /scheduledAt/)
  await crew.call({ action: 'workspaces', room: bot, workspaceIds: [] }, new AbortController().signal)
  receipt(id, 'second')
  await crew.automations.deliver()
  await setImmediate()
  assert.doesNotMatch(JSON.stringify(inputs[1]), /Two updates/)
  assert.deepEqual(store.messages(bot, 10).map(m => m.text), ['Two updates', 'No access'])
  await crew.call({ action: 'workspaces', room: bot, workspaceIds: ['project'] }, new AbortController().signal)
  memory.settings().workspaces = []
  receipt(id, 'third')
  await crew.automations.deliver()
  await setImmediate()
  assert.match(JSON.stringify(inputs[2]), /Two updates/)
  assert.deepEqual(store.messages(bot, 10).map(m => m.text), ['Two updates', 'No access', 'Two updates'])
  assert.deepEqual(store.messages(group, 10), [])
  assert.equal(runs.size, 3)
  await crew.stop()
})

test('a bot briefing uses its own room, lets reminders through, and claims a receipt once across hosts', async t => {
  const { host, bot, group, store, native, receipt, controls, create, list, deliver, pending } = fixture(t)
  const other = host()
  await assert.rejects(create(group), /invalid_input/)
  const id = await create()
  const reminder = await create(group, 'reminder')
  assert.doesNotMatch(JSON.stringify([...native.values()]), /Editor|Team|Private task|Check the inbox/)
  receipt(id, 'batch')
  receipt(reminder, 'batch')
  native.get(id).status = 'ended'
  await Promise.all([deliver(), other.deliver()])
  assert.equal(pending.length, 1)
  assert.equal(controls.budget, 7)
  assert.deepEqual(pending[0].input, { id, owner: bot, title: 'Private task', text: 'Check the inbox',
    scheduledAt: native.get(id).lastDelivery.scheduledAt })
  assert.deepEqual(store.messages(group, 10).map(m => m.sender), ['reminder'])
  assert.equal(store.messages(bot, 10).length, 0)
  const [active] = await other.list(bot)
  assert.equal(active.type, 'briefing')
  assert.ok(active.executionActive && active.runId && active.lastStatus === 'running')
  let checked = false
  pending[0].resolve({ text: 'Done', origins: ['connector:example'], validate() { checked = true } })
  await setImmediate()
  await other.deliver()
  assert.ok(checked)
  assert.equal(pending.length, 1)
  assert.deepEqual(store.messages(bot, 10).map(m => [m.sender, m.text]), [[bot, 'Done']])
  assert.deepEqual(store.origins(store.messages(bot, 10)[0].id), ['connector:example'])
  const [done] = await list(bot)
  assert.equal(done.lastStatus, 'completed')
  assert.equal(done.runId, undefined)
})

test('stop requires the exact live run and owner, cancels across hosts, and fences late results', async t => {
  const { host, bot, group, store, create, receipt, list, deliver, pending, manage, clear } = fixture(t)
  const id = await create()
  receipt(id, 'first')
  await deliver()
  const [{ runId }] = await list(bot)
  const request = { action: 'stop', owner: bot, id, runId }
  await assert.rejects(manage({ ...request, owner: group }))
  await assert.rejects(manage({ ...request, runId: 'stale' }), /conflict/)
  await assert.rejects(manage(request, () => false), /read_only/)
  assert.equal(pending[0].signal.aborted, false)
  await host().manage(request)
  await deliver()
  assert.ok(pending[0].signal.aborted)
  pending[0].resolve('late result')
  await setImmediate()
  assert.equal((await list(bot))[0].lastStatus, 'cancelled')
  receipt(id, 'second')
  await deliver()
  await assert.rejects(manage(request), /conflict/)
  assert.equal(pending[1].signal.aborted, false)
  await clear(bot)
  assert.ok(pending[1].signal.aborted)
  pending[1].resolve('removed')
  await setImmediate()
  assert.deepEqual(await list(bot), [])
  assert.deepEqual(store.messages(bot, 10), [])
})

test('busy rooms defer work, exhausted budgets skip it, and failures do not leak or retry', async t => {
  const { bot, store, create, receipt, controls, list, deliver, pending } = fixture(t)
  const id = await create()
  const read = async () => (await list(bot))[0]
  receipt(id, 'wrong target', { targetSessionId: 'other' })
  receipt(id, 'old version', { prompt: 'different' })
  await deliver()
  controls.busy = true
  receipt(id, 'busy')
  await deliver()
  assert.equal(pending.length, 0)
  assert.equal(controls.budget, 8)
  controls.busy = false
  await deliver()
  pending[0].reject(new Error('private provider message'))
  await setImmediate()
  await deliver()
  assert.equal(pending.length, 1)
  assert.equal((await read()).lastStatus, 'failed')
  assert.equal((await read()).lastError, 'model_error')
  assert.equal(controls.budget, 7)
  controls.budget = 0
  receipt(id, 'budget')
  await deliver()
  assert.equal((await read()).lastStatus, 'skipped')
  controls.budget = 1
  await deliver()
  assert.equal(pending.length, 1)
  receipt(id, 'revoked')
  await deliver()
  pending[1].resolve({ text: 'hidden', origins: [], validate() { throw Error('revoked') } })
  await setImmediate()
  assert.deepEqual(store.messages(bot, 10), [])
})

test('a pause during receipt lookup prevents a run, while pausing future runs leaves the current one intact', async t => {
  const { api, native, create, bot, deliver, manage, receipt, controls, list, pending, store } = fixture(t)
  const id = await create()
  const edit = (action: string) => manage({ owner: bot, action, id, updatedAt: native.get(id).updatedAt })
  const history = api.history
  api.history = async args => {
    await edit('pause')
    return history(args)
  }
  receipt(id, 'paused during history')
  await deliver()
  assert.equal(pending.length, 0)
  assert.equal(controls.budget, 8)
  assert.equal((await list(bot))[0].lastStatus, 'skipped')
  api.history = history
  await edit('resume')
  receipt(id, 'running')
  await deliver()
  await edit('pause')
  pending[0].resolve('Result')
  await setImmediate()
  assert.equal((await list(bot))[0].status, 'paused')
  assert.deepEqual(store.messages(bot, 10).map(m => m.text), ['Result'])
})

test('a room serializes multiple plans and releases a crashed host without replaying its receipt', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const { host, bot, store, create, deliver, receipt, pending, list } = fixture(t)
  const other = host()
  const first = await create()
  const second = await create()
  receipt(first, 'one')
  receipt(second, 'two')
  await deliver()
  assert.deepEqual(pending.map(job => job.input.id), [first])
  t.mock.timers.tick(90_000)
  await deliver()
  t.mock.timers.tick(60_000)
  await other.deliver()
  assert.equal(pending.length, 1)
  t.mock.timers.tick(90_000)
  await other.deliver()
  assert.deepEqual(pending.map(job => job.input.id), [first, second])
  assert.equal((await list(bot))[0].lastStatus, 'failed')
  pending[0].resolve('Expired result')
  pending[1].resolve('New result')
  await setImmediate()
  assert.deepEqual(store.messages(bot, 10).map(m => m.text), ['New result'])
})
