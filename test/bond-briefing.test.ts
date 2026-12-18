import { strict as assert } from 'node:assert'
import { test, type TestContext } from 'node:test'
import { Ledger } from '../src/bond-ledger.ts'
import { BondSchedules } from '../src/bond-schedule.ts'
import type { Agent, HostEvent } from '../src/host.ts'
import type { ProjectMemory } from '../src/service.ts'
import { State } from '../src/state.ts'
import { tempDirectory } from './temp-directory.ts'

const at = '2027-01-01T01:00:00.000Z'
const daily = { kind: 'daily', daily: { time: '09:00:00', time_zone: 'Asia/Shanghai' } }
const create = { action: 'create', type: 'briefing', title: 'Morning', text: 'Check my reviews', timing: daily }
const owner = { seq: 2, type: 'user/message', data: { source: { kind: 'user' } } }

function fixture(t: TestContext) {
  const state = new State(tempDirectory('bond-briefing-'))
  t.after(() => state.close())
  const rows = new Map()
  let revision = 0
  const api = {
    create: async (input, actor) => {
      assert.equal(actor, 'bond')
      const id = String(++revision)
      const row = { ...input, id, scheduledAt: at, status: 'active', updatedAt: String(revision) }
      rows.set(id, row)
      return row
    },
    view: async ({ id }) => rows.get(id) ?? { code: 'schedule_not_found' },
    history: async ({ id }) => ({ records: [rows.get(id).lastDelivery] }),
    edit: async ({ action, id, expectedUpdatedAt }, actor) => {
      assert.equal(actor, 'bond')
      const row = rows.get(id)
      assert.equal(row.updatedAt, expectedUpdatedAt)
      assert.equal(action, 'delete')
      return { id, deleted: rows.delete(id) }
    },
  }
  const memory = {
    state,
    ctx: { get: () => api, agents: new Map() },
    settings: () => ({ quietStart: '00:00', quietEnd: '00:00' }),
    ranges: () => [],
  } as unknown as ProjectMemory
  state.set('bondSession', 'bond')
  const sent: string[] = []
  const service = new BondSchedules(memory, new Ledger(state), () => true, () => true,
    async (text, _keys, _scopes, _report, kind, current) => {
      if (!current || await current()) sent.push(kind + '/' + text)
    })
  return { api, rows, service, sent, state }
}

test('shared follow-up removes obsolete connector schedules but keeps owner checks', async t => {
  const { service, rows, state } = fixture(t)
  const manual = await service.manage(create, [], owner)
  const obsolete = await service.manage(create, [], owner)
  const bindings = state.get('bondSchedules', {})
  bindings[obsolete.id].connector = 'github'
  state.set('bondSchedules', bindings)
  await service.reconcile()
  assert.equal(rows.has(obsolete.id), false)
  assert.equal(rows.has(manual.id), true)
  assert.deepEqual((await service.list()).map(row => row.type), ['briefing', 'heartbeat'])
})

test('schedule changes, pauses and deletions never authorize a briefing or a late notification', async t => {
  const { api, service, rows, sent } = fixture(t)
  await service.manage(create, [], owner)
  const event: HostEvent = {
    type: 'user/message', seq: 2, data: {
      id: 'notice', source: { kind: 'schedule' },
      content: [{ type: 'text', text: '[SCHEDULE CHANGE]\nHost\nInfo\nChange\nschedule_id_json: "1"' }],
    },
  }
  const agent = { session: { snapshotEvents: () => [event] } } as Agent
  const notify = () => service.notify(agent, { text: 'digest' }, [])
  service.capture(event)
  assert.equal(service.delivery(event.data)?.briefing, false)
  assert.equal(service.wasBriefing(event), false)
  assert.equal(service.scheduledBriefing(event), false)
  assert.equal(await service.activeBriefing(event.data), false)
  assert.deepEqual(await notify(), { published: false })
  event.data = { ...event.data, id: 'delivery', content: [
    { type: 'text', text: '[SCHEDULE REMINDER]\nHost\nschedule_id_json: "1"' },
  ] }
  assert.equal(service.scheduledBriefing(event), false)
  service.capture(event)
  assert.equal(service.delivery(event.data)?.briefing, true)
  assert.equal(service.wasBriefing(event), true)
  assert.equal(service.scheduledBriefing(event), true)
  assert.equal(await service.activeBriefing(event.data), true)
  const stale = Promise.withResolvers<unknown>()
  const snapshot = structuredClone(rows.get('1'))
  const view = api.view
  api.view = () => stale.promise
  const pending = service.activeBriefing(event.data)
  api.view = view
  rows.get('1').status = 'paused'
  assert.equal(await service.activeBriefing(event.data), false)
  stale.resolve(snapshot)
  assert.equal(await pending, false)
  assert.equal(service.scheduledBriefing(event), false)
  assert.equal(service.wasBriefing(event), true)
  assert.equal(await service.activeBriefing(event.data), false)
  assert.deepEqual(await notify(), { published: false })
  rows.get('1').status = 'ended'
  assert.equal(await service.activeBriefing(event.data), true)
  assert.equal(service.scheduledBriefing(event), true)
  assert.deepEqual(await notify(), { published: true })
  await service.cancel('1')
  assert.equal(service.scheduledBriefing(event), false)
  assert.equal(service.wasBriefing(event), true)
  assert.equal(await service.activeBriefing(event.data), false)
  assert.deepEqual(await notify(), { published: false })
  assert.deepEqual(sent, ['briefing/digest'])
})

test('a settled one-shot reminder does not suppress the briefing in the same delivery', async t => {
  const { service, rows, sent } = fixture(t)
  await service.manage(create, [], owner)
  await service.manage({ ...create, type: 'reminder', text: 'Walk' }, [], owner)
  const event: HostEvent = {
    type: 'user/message', seq: 3, data: {
      id: 'batch', source: { kind: 'schedule' },
      content: [{ type: 'text', text: '[SCHEDULE REMINDER BATCH]\nHost\nreminders_json: ' +
        JSON.stringify(['1', '2'].map(schedule_id => ({ schedule_id }))) }],
    },
  }
  service.capture(event)
  rows.get('2').status = 'ended'
  rows.get('2').lastDelivery = { targetSessionId: 'bond', messageId: 'batch', scheduledAt: at }
  await service.fallback()
  assert.equal(service.scheduledBriefing(event), true)
  const agent = { session: { snapshotEvents: () => [event] } } as Agent
  assert.deepEqual(await service.notify(agent, { text: 'digest' }, []), { published: true })
  assert.deepEqual(sent, ['reminder/Walk', 'briefing/digest'])
})
