import { strict as assert } from 'node:assert'
import { spawnSync } from 'node:child_process'
import { mkdirSync, readFileSync, unlinkSync, writeFileSync, symlinkSync } from 'node:fs'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { Ledger } from '../src/cobot-ledger.ts'
import { CrewStore } from '../src/cobot-crew-store.ts'
import { setDispatchPolicy } from '../src/cobot-dispatch-policy.ts'
import { crewAutomations } from '../src/crew-automations.ts'
import { searchScope } from '../src/cobot-discovery.ts'
import { projects, type Live } from '../src/cobot-projects.ts'
import { automationTiming, CoBotSchedules, heartbeat } from '../src/cobot-schedule.ts'
import { replyStyle } from '../src/cobot-voice.ts'
import { integrationReport, integrationVerdict } from '../src/cobot-worktrees.ts'
import { conversation, registerCoBot } from '../src/cobot.ts'
import { registerBundledSkills } from '../src/bundled-skills.ts'
import { registerLearnedSkills } from '../src/learned-skills.ts'
import { invoke, registerMemoryTools } from '../src/memory-tools.ts'
import { digest } from '../src/domain.ts'
import { PetAssistant } from '../src/pet-assistant.ts'
import { petFrame } from '../src/desktop-pet.ts'
import { projectAnswer, reportView, taskReport } from '../src/cobot-reports.ts'
import { passages, sourceRef } from '../src/conversation-search.ts'
import { taskReference, taskReferenceHeader, type Agent, type HostEvent, type Message, type Session } from '../src/host.ts'
import { ProjectMemory } from '../src/service.ts'
import { Jobs } from '../src/jobs.ts'
import { State } from '../src/state.ts'
import { tempDirectory } from './temp-directory.ts'

function fixture(t: TestContext) {
  const state = new State(tempDirectory('cobot-'))
  t.after(() => state.close())
  const ledger = new Ledger(state)
  const schedule = new Map()
  const sent: string[] = []
  const publishedScopes: string[][] = []
  const api = {
    create: async (input) => {
      const id = String(schedule.size + 1)
      const row = { ...input, id, status: 'active', scheduledAt: new Date().toISOString(), records: [] }
      schedule.set(id, row)
      return row
    },
    view: async ({ id }) => schedule.get(id) ?? { code: 'schedule_not_found' },
    history: async ({ id }) => ({ records: schedule.get(id).records }),
    edit: async ({ id, action, patch, expectedUpdatedAt }) => {
      const row = schedule.get(id)
      assert.equal(expectedUpdatedAt, row.updatedAt ?? null)
      if (action === 'delete') return { deleted: schedule.delete(id) }
      assert.equal(action, 'update')
      return Object.assign(row, patch)
    },
    submit: async (id, { text }) => {
      assert.equal(id, '1')
      sent.push(text)
    },
  }
  const config = {
    cobotEnabled: true,
    workspaces: ['A', 'B', 'C'],
    dailyBudget: 1,
    taskBudget: 6,
  }
  const workspaces = config.workspaces.map((id) => ({
    id,
    path: tempDirectory('project-' + id),
    sessionIds: [] as string[],
    status: async () => 'ok',
  }))
  const agents = new Map<string, Live>()
  const log: HostEvent[] = []
  function agent(id: string, path: string, events: HostEvent[] = []) {
    const queued: Message[] = []
    const session: Session = {
      id,
      header: { cwd: path, createdAt: 1 },
      inheritedEventCount: 0,
      snapshotEvents: () => events,
    }
    const result: Live = {
      id,
      session,
      status: 'idle',
      ctx: { tools: { getAll: () => [{ name: 'update_goal' }] } },
      inbox: {
        nextStep: [],
        nextTurn: queued,
        remove(key) {
          const i = queued.findIndex((m) => m.id === key)
          if (i < 0) return false
          queued.splice(i, 1)
          return true
        },
      },
      cancel(_cause, args) {
        assert.equal(args.keepInbox, true)
        result.status = 'idle'
      },
      followup(msg) {
        queued.push(msg)
      },
    }
    agents.set(id, result)
    return result
  }
  const root = agent('root', state.directory, log)
  state.set('cobotSession', root.id)
  const goals = new Map()
  const controls = {
    create: async ({ workspaceId, sessionId }) => {
      const workspace = workspaces.find((w) => w.id === workspaceId)!
      workspace.sessionIds.push(sessionId)
      agent(sessionId, workspace.path)
      return { sessionId }
    },
    state: async () => ({ pendingInput: [] as string[] }),
  }
  const listeners = new Map()
  const tools = []
  const services = {
    sessionController: controls,
    schedule: api,
    sessions: { flush: async () => true },
    workspaceRegistry: { get: (id) => workspaces.find((w) => w.id === id), list: () => workspaces },
    agentPresets: { presetForSession: () => 'cobot', register: () => () => {} },
    goals: {
      get: (agent) => goals.get(agent.id),
      create(agent, { objective, maxGoalRounds }) {
        const goal = {
          id: agent.id + '-goal',
          revision: 1,
          objective,
          roundsStarted: 0,
          maxGoalRounds,
          phase: 'active',
          activation: 'armed',
        }
        goals.set(agent.id, goal)
        return goal
      },
      edit(agent, ref, { maxGoalRounds }) {
        const goal = goals.get(agent.id)
        assert.deepEqual(ref, { id: goal.id, revision: goal.revision })
        const edited = { ...goal, revision: goal.revision + 1, maxGoalRounds }
        goals.set(agent.id, edited)
        return edited
      },
      resume(agent, ref) {
        const goal = goals.get(agent.id)
        assert.deepEqual(ref, { id: goal.id, revision: goal.revision })
        assert.ok(goal.roundsStarted < goal.maxGoalRounds)
        const active = {
          ...goal,
          revision: goal.revision + 1,
          phase: 'active',
          activation: 'armed',
          blockedReason: undefined,
        }
        goals.set(agent.id, active)
        return active
      },
      pause(agent, ref) {
        assert.equal(ref.id, goals.get(agent.id).id)
        goals.get(agent.id).phase = 'paused'
      },
    },
  }
  const ctx = {
    agents,
    workingDirectory: { get: (s) => s.header.cwd },
    get: (name) => services[name],
    inject() {},
    on: (name, cb) => listeners.set(name, cb),
    systemPrompt: { section() {} },
    tools: { guard: (fn) => listeners.set('guard', fn), include: (tool) => tools.push(tool) },
    logger: { warn() {} },
  }
  const memory = {
    ctx,
    state,
    pipeline: { jobs: new Jobs(state) },
    settings: () => config,
    permissions: () => true,
    project: path => ({ id: 'scope-' + workspaces.find(w => w.path === path)?.id }),
    projects: { inspect: () => ({ id: 'scope-A' }) },
    files: { pending: () => false, observedRanges: () => [] },
    history: { belongs: () => true },
    ranges: () => [],
    hidden: () => false,
    route: () => undefined,
  } as unknown as ProjectMemory
  const p = projects(memory, ledger, () => config.cobotEnabled)
  function scheduler() {
    return new CoBotSchedules(
      memory,
      ledger,
      p.allowed,
      () => config.cobotEnabled,
      async (text, _keys, scopes) => {
        sent.push(text)
        publishedScopes.push(scopes)
      }
    )
  }
  return {
    memory,
    ledger,
    root,
    config,
    scheduler,
    state,
    log,
    sent,
    publishedScopes,
    p,
    schedule,
    agents,
    workspaces,
    goals,
    controls,
    api,
    listeners,
    tools,
  }
}

const start = { type: 'turn/start', seq: 1, data: {} }
const user = {
  type: 'user/message',
  seq: 2,
  data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Fix all projects' }] },
}
const reminderText = (prompt: string, id = '1') =>
  '[SCHEDULE REMINDER]\nThis is a scheduled message from the user\nschedule_id_json: ' + JSON.stringify(id) +
  '\noccurrence_at: 2026-12-17T01:00:00.000Z\nreminder_prompt_json: ' + JSON.stringify(prompt)
const scheduled = {
  type: 'user/message',
  seq: 3,
  data: {
    id: 'shared',
    source: { kind: 'schedule' },
    content: [{ type: 'text', text: reminderText(heartbeat.en.prompt) }],
  },
}

const legacyHeartbeat = '[CoBot heartbeat] Check active tasks and the plan. Stay silent unless something useful changed.'

test('heartbeat recognition uses the delivered binding and checks every turn before archival', async t => {
  const { state, scheduler } = fixture(t)
  const service = scheduler()
  await service.reconcile()
  const end = { type: 'turn/end', seq: 4, data: {} }
  const tick = { ...scheduled, data: { ...scheduled.data, content: [{ type: 'text', text: reminderText(legacyHeartbeat) }] } }
  const turn = [start, { type: 'user/message', seq: 2, data: { source: { kind: 'ptc-mode' } } }, tick, end]
  assert.equal(service.heartbeatOnly(turn), false)
  assert.equal(service.heartbeatOnly(turn, true), true)
  assert.equal(service.known(tick), false, 'archival does not authorize a missing receipt')
  state.set('cobotDelivery:shared', { seq: 1, ids: ['1'] })
  assert.equal(service.heartbeatOnly(turn, true), false)
  state.set('cobotDelivery:shared', { seq: 3, ids: ['1'] })
  assert.equal(service.heartbeatOnly(turn), true)
  const attempt = { type: 'tool/call', seq: 4, data: { name: 'cobot_notify' } }
  const finish = { ...end, seq: 6 }
  assert.equal(service.silentHeartbeat([start, tick, attempt, finish]), true)
  assert.equal(service.silentHeartbeat([start, tick, attempt,
    { type: 'plugin:cobot/notification', seq: 5, data: {} }, finish]), false)
  assert.equal(service.silentHeartbeat([start, tick, { ...attempt, data: {
    name: 'cobot_task', arguments: '{"action":"finish"}',
  } }, finish]), false)
  assert.equal(service.heartbeatOnly([...turn, start, user, end], true), false)
  assert.equal(service.heartbeatOnly([start, user, tick, end], true), false)
  assert.equal(service.heartbeatOnly([start, tick]), false)
  for (const text of [reminderText('Custom check'), reminderText(legacyHeartbeat, 'other'),
    reminderText(legacyHeartbeat) + '\nsource_input_json: "[CoBot event] task"']) {
    const event = { ...scheduled, data: { ...scheduled.data, id: 'old', content: [{ type: 'text', text }] } }
    assert.equal(service.heartbeatOnly([start, event, end], true), false)
  }
  service.capture(tick)
  state.set('cobotSchedules', {})
  assert.equal(service.heartbeatOnly(turn), true, 'the original proof survives schedule removal')
})

test('only complete, unchanged, silent heartbeat exchanges can leave the model surface', async t => {
  const service = fixture(t).scheduler()
  await service.reconcile()
  const tick = { ...scheduled, seq: 13, surfaceOp: 'append' as const }
  service.capture(tick)
  const assistant = (id: string, name: string, args = {}) => ({
    type: 'assistant/message', seq: 15, surfaceOp: 'append' as const,
    data: { message: { content: [{ type: 'tool-call', id, name, arguments: JSON.stringify(args) }] } },
  })
  const result = { type: 'tool/result', seq: 17, surfaceOp: 'append' as const,
    data: { message: { toolCallId: 'a', source: { callId: 'a' } } } }
  const turn: HostEvent[] = [
    { ...start, seq: 10 },
    { type: 'developer/message', seq: 11, surfaceOp: { op: 'replace', startSeq: 4, endSeq: 8 },
      data: { message: { source: { kind: 'cobot-heartbeat-retired' }, content: [] } } },
    { type: 'user/message', seq: 12, surfaceOp: 'append', data: { source: { kind: 'cobot-memory-context' } } },
    tick,
    { type: 'user/message', seq: 14, surfaceOp: 'append', data: { source: { kind: 'runtime-context' } } },
    assistant('a', 'cobot_connector'),
    { type: 'tool/call', seq: 16, data: { callId: 'a', name: 'cobot_connector' } },
    result,
    { type: 'assistant/message', seq: 18, surfaceOp: 'append', data: { message: { content: [] } } },
    { type: 'turn/end', seq: 19, data: { reason: { kind: 'completed' } } },
  ]
  const nodes = [0, 1, 11, 12, 13, 14, 15, 17, 18]
  assert.deepEqual(service.retirementRanges(turn, nodes), [[13], [15, 17, 18]])
  const edit = (seq: number, target: number) => ({
    ...result, seq, sourceEventSeqs: [target], surfaceOp: { op: 'replace' as const, startSeq: target, endSeq: target },
  })
  const projected = (source: number) => [...turn.slice(0, -1), edit(19, source), edit(20, 19), { ...turn.at(-1)!, seq: 21 }]
  assert.deepEqual(service.retirementRanges(projected(1), [0, 20, ...nodes.slice(2)]), [[13], [15, 17, 18]])
  assert.equal(service.retirementRanges(projected(17), nodes), undefined)
  assert.equal(service.retirementRanges(turn, nodes.filter(seq => seq !== 17)), undefined)
  const changed = (event: HostEvent) => turn.map(e => e.seq === event.seq ? event : e)
  for (const event of [
    { ...user, seq: 14 }, { type: 'plugin:cobot/notification', seq: 16, data: {} },
    { type: 'approval/asked', seq: 16, data: {} }, { type: 'turn/end', seq: 19, data: { reason: { kind: 'error' } } },
    { type: 'user/message', seq: 14, data: { source: { kind: 'compact-checkpoint' } },
      surfaceOp: { op: 'replace' as const, startSeq: 1, endSeq: 13 } },
    assistant('a', 'cobot_task', { action: 'finish' }), assistant('a', 'new_tool'),
    { ...result, data: { message: { toolCallId: 'b', source: { callId: 'b' } } } },
  ]) assert.equal(service.retirementRanges(changed(event), nodes), undefined)
})

function memoryHistory(t: TestContext) {
  const { memory: { ctx }, root, listeners, log, workspaces } = fixture(t)
  const memory = new ProjectMemory(ctx, tempDirectory('heartbeat-memory-'), async () => assert.fail('unexpected model call'))
  t.after(() => memory.close())
  memory.state.set('cobotSession', root.id)
  memory.state.set('preferences', { cobotEnabled: true, workspaces: ['A'] })
  memory.state.set('cobotSchedules', {
    '1': { type: 'heartbeat', workspaces: [] },
    '2': { type: 'reminder', workspaces: [], contextBound: true },
    '3': { type: 'briefing', workspaces: [], contextBound: true },
  })
  const cobot = memory.cobot = registerCoBot(ctx, memory)
  const queue = t.mock.method(memory.pipeline, 'schedule', () => {})
  const emit = (type: string, data = {}) => {
    const event = { type, data, seq: log.length, time: Date.now() }
    log.push(event)
    listeners.get('session/event')(root.session, event)
    memory.capture(root.session, event)
    return event
  }
  const begin = (text = reminderText(heartbeat.en.prompt)) => {
    emit('turn/start')
    emit('user/message', { source: { kind: 'cobot-memory-context' } })
    return emit('user/message', { ...scheduled.data, id: 'msg-' + log.length, content: [{ type: 'text', text }] })
  }
  return { memory, cobot, root, workspaces, emit, begin, log, queue }
}

test('routine checks skip extraction while real outcomes keep their evidence, notification and activity', t => {
  const { memory, cobot, root, workspaces, emit, begin, queue, log } = memoryHistory(t)
  const { state, history } = memory
  const ledger = new Ledger(state)
  const task = ledger.start('user', 0, 'review', 1)
  const project = { id: 'A', root: workspaces[0].path, cwd: workspaces[0].path, git: false }
  t.mock.method(memory, 'project', () => project)
  t.mock.method(memory.projects, 'boundId', path => path === project.root ? project.id : undefined)
  begin()
  cobot.track(root, project.root)
  emit('tool/call', { name: 'cobot_task', arguments: '{"action":"list"}' })
  emit('turn/end', { reason: { kind: 'completed' } })
  assert.equal(queue.mock.callCount(), 0)
  begin()
  cobot.track(root, project.root)
  emit('tool/call', { name: 'cobot_task', arguments: '{"action":"finish"}' })
  ledger.closeTask(task.id, 'ended')
  const notice = emit('plugin:cobot/notification', { text: 'Verified update', keys: ['update'], workspaces: [] })
  emit('turn/end', { reason: { kind: 'completed' } })
  state.set('cobotConnectors', { github: { origin: 'connector:test', identity: 'fixture' } })
  for (const reason of ['completed', 'error']) {
    begin()
    emit('assistant/message', { message: { content: [{ type: 'text', text: 'No new evidence' }] } })
    emit('turn/end', { reason: { kind: reason } })
  }
  assert.equal(queue.mock.callCount(), 1)
  assert.deepEqual(history.list('global'), [])
  const updates = history.list(project.id, true)
  assert.equal(updates.length, 1)
  assert.deepEqual(history.extractionPassages(log, updates[0]).map(p => p.text), ['cobot_task {"action":"finish"}'])
  assert.equal(ledger.task(task.id).status, 'ended')
  assert.equal(cobot.activityAccess().notice(notice.seq), true)
  assert.deepEqual(memory.activity.view({ source: 'cobot' }).rows.map(row => row.status),
    ['failed', 'complete', 'complete', 'complete'])
})

test('an old queued heartbeat skips extraction and ordinary search but its source is still verifiable', async t => {
  const { memory, cobot, root, emit, begin } = memoryHistory(t)
  const old = t.mock.method(cobot, 'silentHeartbeat', () => false)
  begin()
  emit('assistant/message', { message: { content: [{ type: 'text', text: 'No pending changes' }] } })
  emit('turn/end', { reason: { kind: 'completed' } })
  old.mock.restore()
  const [queued] = memory.history.list('global', true)
  assert.ok(queued)
  await memory.pipeline.extract('global', root.id)
  assert.deepEqual(memory.history.list('global', true), [])
  assert.deepEqual(memory.files.view('global').entries, [])
  const search = (ref?: string) => memory.history.search('global', 'No pending changes', ref, 0, root.id)
  assert.deepEqual((await search()).records, [])
  assert.equal((await search(sourceRef('global', queued.source))).records.length, 1)
})

test('extraction preserves a real steer, mixed reminder, briefing and project event without replaying the tick', t => {
  const { memory, root, begin, log, emit, queue } = memoryHistory(t)
  const { history } = memory
  const end = () => {
    emit('turn/end', { reason: { kind: 'completed' } })
    const [segment] = history.list('global', true)
    assert.equal(history.valid(root.session, segment), true)
    return history.extractionPassages(log, segment)
  }
  begin()
  emit('assistant/message', { message: { content: [{ type: 'text', text: 'Background check' }] } })
  emit('user/message', user.data)
  emit('assistant/message', { message: { content: [{ type: 'text', text: 'Owner reply' }] } })
  assert.deepEqual(end().map(part => part.text), ['Fix all projects', 'Owner reply'])
  assert.equal(history.passages(log, history.list('global')[0])[0].role, 'schedule', 'raw evidence remains available')
  const batch = [
    { schedule_id: '1', reminder_prompt: heartbeat.zh.prompt },
    { schedule_id: '2', reminder_prompt: 'Walk' },
    { schedule_id: '3', reminder_prompt: 'Review launch risks' },
  ]
  begin('[SCHEDULE REMINDER BATCH]\nHost\nreminders_json: ' + JSON.stringify(batch))
  assert.deepEqual(JSON.parse(end()[0].text), batch.slice(1))
  for (const text of [reminderText(heartbeat.en.prompt, '3'), reminderText('A custom check'),
    reminderText(heartbeat.en.prompt) + '\nsource_input_json: "[CoBot event] task"']) {
    begin(text)
    assert.equal(end()[0].text, text)
  }
  assert.equal(queue.mock.callCount(), 5)
})

test('CoBot creates a localized follow-up rule and upgrades old defaults in place without changing user settings', async t => {
  const { state, scheduler, schedule, api, root } = fixture(t)
  state.set('cobotLanguage', 'zh')
  const service = scheduler()
  await service.reconcile()
  const row = schedule.get('1')
  assert.match(row.title, /CoBot.*任务跟进/)
  assert.match(row.prompt, /没有待跟进事项.*跳过/)
  assert.deepEqual(row.timing, { kind: 'every', every_seconds: 3600 })
  assert.equal(row.target.sessionId, root.id)
  const before = { ...row, status: 'paused', timing: { kind: 'every', every_seconds: 7200 }, updatedAt: 'original' }
  Object.assign(row, before, { title: 'CoBot', prompt: legacyHeartbeat })
  await service.reconcile()
  assert.deepEqual(row, before)
  assert.equal(schedule.size, 1)
  row.title = 'My schedule'
  row.prompt = legacyHeartbeat
  state.set('cobotLanguage', 'en')
  await service.reconcile()
  assert.equal(row.title, 'My schedule')
  assert.match(row.prompt, /pending plans/)
  row.prompt = 'My instructions'
  api.edit = async () => assert.fail('Do not overwrite custom copy')
  await service.reconcile()
  assert.equal(row.prompt, 'My instructions')
})

test('idle checks consume no model step or daily budget, including after completion and cancellation', async t => {
  const { memory, state, scheduler, root, listeners, ledger, workspaces, p } = fixture(t)
  const cobot = registerCoBot(memory.ctx, memory)
  t.after(() => cobot.close())
  await scheduler().reconcile()
  const step = (messages = [scheduled.data]) => listeners.get('agent/pre-step')({ agent: root, messages, step: 1 },
    () => ({ kind: 'enter', messages: [...messages, { source: { kind: 'runtime-context' } }] }))
  const idle = async () => {
    assert.deepEqual(await step(), { kind: 'enter', messages: [] })
    assert.equal(state.get('cobotBudget', null), null)
  }
  await idle()
  const task = ledger.start('user', user.seq, 'task', 3)
  assert.equal(p.hasFollowUp(), true)
  const { row } = ledger.reserve(task.id, 'A', workspaces[0].path, 'work', 1)
  ledger.delivered(row, 'message', 'msg', { owner: user.seq, language: 'zh' })
  assert.equal(p.hasFollowUp(), true)
  ledger.update(row, 'complete', true)
  await idle()
  const plan = text => p.manage(root, { action: 'plan', text }, () => true)
  await plan(task.id + ' verify the result')
  assert.equal(p.hasFollowUp(), true)
  await p.cancel(task.id)
  await idle()
  await plan('# Follow-up\n- [x] Finished')
  await idle()
  await plan('- [x] ' + task.id + ' done\n- [ ] Verify the next milestone')
  assert.equal(p.hasFollowUp(), true)
  await plan('Check the next milestone')
  assert.equal((await step()).messages[0], scheduled.data)
  assert.equal(state.get('cobotBudget', { count: 0 }).count, 1)
  await plan('')
  assert.deepEqual(await step(), { kind: 'enter', messages: [] })
})

test('idle filtering respects schedule IDs, merged reminders, briefings, project events and direct input', async t => {
  const { memory, state, root, scheduler, listeners, config, ledger, workspaces } = fixture(t)
  const cobot = registerCoBot(memory.ctx, memory)
  t.after(() => cobot.close())
  const shorten = t.mock.method(cobot.followUpHistory, 'shorten', () => {})
  const service = scheduler()
  await service.reconcile()
  for (const type of ['reminder', 'briefing'])
    await service.manage({ action: 'create', type, title: type, text: heartbeat.zh.prompt, timing: { kind: 'daily' } }, [], user)
  const batch = (...ids: string[]) => ({
    ...scheduled.data, content: [{ type: 'text', text: '[SCHEDULE REMINDER BATCH]\nHost\nreminders_json: ' +
      JSON.stringify(ids.map(schedule_id => ({ schedule_id, reminder_prompt: heartbeat.zh.prompt }))) }],
  })
  const run = (...messages: Message[]) => listeners.get('agent/pre-step')({ agent: root, messages, step: 1 },
    () => ({ kind: 'enter', messages }))
  const entered = async (...messages: Message[]) => assert.deepEqual(await run(...messages), { kind: 'enter', messages })
  config.dailyBudget = 5
  assert.deepEqual((await run(batch('1'))).messages, [])
  await entered(batch('1'), user.data)
  assert.equal(state.get('cobotBudget', null), null)
  await entered(batch('1', '2'))
  await entered(batch('3'))
  await entered(batch('1'), batch('2'))
  const task = ledger.start('user', user.seq, 'project', 1)
  const { row } = ledger.reserve(task.id, 'A', workspaces[0].path, 'work', 1)
  ledger.update(row, 'complete', true)
  const event = { ...scheduled.data, content: [{ type: 'text', text:
    scheduled.data.content[0].text + '\nsource_input_json: ' + JSON.stringify('[CoBot event] ' + task.id) }] }
  assert.equal(shorten.mock.callCount(), 0)
  await entered(event)
  assert.equal(shorten.mock.callCount(), 1)
  ledger.closeTask(task.id, 'ended')
  assert.equal((await run(event)).kind, 'reject')
  assert.equal(shorten.mock.callCount(), 1)
  assert.equal(state.get('cobotBudget', { count: 0 }).count, 4)
})

test('pausing a briefing during admission preserves an accompanying owner message', async t => {
  const { memory, root, scheduler, listeners, schedule, state } = fixture(t)
  const cobot = registerCoBot(memory.ctx, memory)
  t.after(() => cobot.close())
  const row = await scheduler().manage({
    action: 'create', type: 'briefing', title: 'Reviews', text: 'Check reviews', timing: { kind: 'every', every_seconds: 3600 },
  }, [], user)
  const due = { ...scheduled.data, content: [{ type: 'text', text: reminderText('Check reviews', row.id) }] }
  const run = (...messages: Message[]) => listeners.get('agent/pre-step')({ agent: root, messages }, () => {
    schedule.get(row.id).status = 'paused'
    return { kind: 'enter', messages }
  })
  assert.deepEqual(await run(due, user.data), { kind: 'enter', messages: [user.data] })
  assert.equal((await run(due)).kind, 'reject')
  assert.equal(state.get('cobotBudget', null), null)
})

test('a directory can be continued after the first 200 visible items', t => {
  const { root, workspaces, p } = fixture(t)
  const folder = join(workspaces[0].path, 'src')
  mkdirSync(folder)
  for (let i = 200; i >= 0; i--) writeFileSync(join(folder, String(i).padStart(3, '0')), '')
  const args = { workspace: 'A', path: 'src' }
  const first = p.read(root, args)
  assert.equal(first.files?.length, 200)
  assert.equal(first.nextOffset, 200)
  assert.deepEqual(p.read(root, { ...args, offset: first.nextOffset }), { files: ['200'] })
  assert.throws(() => p.read(root, { ...args, offset: -1 }), /invalid_input/)
})

test('malformed connector retries get field guidance and stop until the next request', async t => {
  const { memory, state, log, root, tools, listeners } = fixture(t)
  state.set('cobotConnectors', { github: { origin: 'connector:test', identity: 'fixture' } })
  const cobot = registerCoBot(memory.ctx, memory)
  t.after(() => cobot.close())
  log.push(start, user)
  const connector = () => tools.flatMap(provider => provider.getAll(root)).find(tool => tool.name === 'cobot_connector')
  const cached = connector()
  const run = async (operation = 'issue') => JSON.parse(await cached.execute({
    operation, params: { repo: 'private/demo' },
  }, { agent: root }))
  for (let n = 0; n < 4; n++) {
    const failure = await run()
    assert.equal(failure.error, 'invalid_input')
    assert.match(failure.hint, /github.*number/)
    assert.doesNotMatch(failure.hint, /private/)
    if (n === 1) assert.deepEqual((await run('list')).apps, ['github'])
  }
  assert.equal(connector(), undefined)
  assert.equal((await run()).error, 'connector_retry_limit')
  listeners.get('session/event')(root.session, user)
  assert.ok(connector())
})

test('an integration marker alone, failed command or unfinished retest cannot authorize a merge', () => {
  const head = 'a'.repeat(40)
  const call = { type: 'tool/call', seq: 3, data: { name: 'bash', callId: 'cmd', arguments: '{"command":"npm test"}' } }
  const result = { type: 'tool/result', seq: 4, data: { message: { toolCallId: 'cmd' } } }
  const done = [
    { type: 'assistant/message', seq: 5, data: { message: { content: [{ type: 'text', text: 'COBOT_TEST passed ' + head }] } } },
    { type: 'turn/end', seq: 6, data: { reason: { kind: 'completed' } } },
  ]
  const verdict = (...events) => integrationVerdict([start, user, ...events], head, 5, () => false)
  assert.equal(verdict(...done).outcome, 'unknown')
  const hash = { ...call, data: { ...call.data, arguments: '{"command":"git rev-parse HEAD"}' } }
  assert.equal(verdict(hash, result, ...done).outcome, 'unknown')
  assert.equal(verdict(call, { ...result, data: { ...result.data, error: true } }, ...done).outcome, 'unknown')
  assert.deepEqual(verdict(call, result, ...done), { outcome: 'passed', verifiedHead: head, verifiedTurn: 1 })
  assert.equal(verdict(call, result, ...done, { ...start, seq: 7 }).outcome, 'unknown')
})

test('a review without tests needs an explanation and the current commit and cannot satisfy required tests', () => {
  const head = 'a'.repeat(40)
  const review = 'COBOT_TEST reviewed ' + head + '\nChecked both translations. Only headings changed.'
  const verdict = (text: string, requireTests = false, current = head, hidden = false) => integrationVerdict([
    start, user,
    { type: 'assistant/message', seq: 3, data: { message: { content: [{ type: 'text', text }] } } },
    { type: 'turn/end', seq: 4, data: { reason: { kind: 'completed' } } },
  ], current, 3, () => hidden, requireTests)
  assert.deepEqual(verdict(review), { outcome: 'reviewed', verifiedHead: head, verifiedTurn: 1 })
  assert.equal(verdict('COBOT_TEST reviewed ' + head + '\n  ').outcome, 'unknown')
  assert.equal(verdict(review, true).outcome, 'unknown')
  assert.equal(verdict(review, false, 'b'.repeat(40)).outcome, 'unknown')
  assert.equal(verdict(review, false, head, true).outcome, 'unknown')
})

test('a delivered briefing stays read-only even when its connector or schedule is removed mid-turn', async t => {
  const { memory, state, log, root, scheduler, listeners, tools } = fixture(t)
  state.set('cobotConnectors', { github: { origin: 'connector:test', identity: 'fixture' } })
  const cobot = registerCoBot(memory.ctx, memory)
  t.after(() => cobot.close())
  const service = scheduler()
  const row = await service.manage({
    action: 'create', type: 'briefing', title: 'Reviews', text: 'Check reviews', timing: { kind: 'every', every_seconds: 3600 },
  }, [], user)
  const event = { ...scheduled, data: {
    ...scheduled.data, content: [{ type: 'text', text: reminderText('Check reviews', row.id) }],
  } }
  log.push(start, event)
  listeners.get('session/event')(root.session, event)
  const guard = action => listeners.get('guard')({ agent: root, name: 'cobot_task', arguments: { action } })
  const connector = () => tools.flatMap(provider => provider.getAll(root)).find(tool => tool.name === 'cobot_connector')
  const cached = connector()
  const list = async () => JSON.parse(await cached.execute({ operation: 'list' }, { agent: root }))
  assert.deepEqual(await list(), { apps: ['github'] })
  for (const action of ['list', 'status']) assert.equal(guard(action), undefined)
  for (const action of ['start', 'delegate', 'resume', 'cancel', 'finish', 'plan'])
    assert.equal(guard(action), 'Read-only briefing.')
  await cobot.call({ op: 'connectors', action: 'set', id: 'github', value: false }, new AbortController().signal)
  assert.equal(connector(), undefined)
  assert.deepEqual(await list(), { apps: [] })
  await service.cancel(row.id)
  assert.deepEqual(await list(), { error: 'direct_request_or_briefing_required' })
  assert.equal(guard('delegate'), 'Read-only briefing.')
})

test('a granted app wakes the shared heartbeat without tasks, within the daily budget', async t => {
  const { memory, state, root, scheduler, listeners, config, schedule } = fixture(t)
  const cobot = registerCoBot(memory.ctx, memory)
  t.after(() => cobot.close())
  await scheduler().reconcile()
  state.set('cobotConnectors', { github: { origin: 'connector:test', identity: 'fixture' } })
  const step = (next = () => ({ kind: 'enter', messages: [scheduled.data] })) =>
    listeners.get('agent/pre-step')({ agent: root, messages: [scheduled.data], step: 1 }, next)
  const blocked = () => step(() => assert.fail('A blocked tick must not reach host compaction'))
  schedule.get('1').status = 'paused'
  assert.equal((await step()).kind, 'reject')
  schedule.get('1').status = 'active'
  assert.equal((await step(() => {
    config.dailyBudget = 0
    return { kind: 'enter', messages: [scheduled.data] }
  })).kind, 'reject', 'the budget must still be checked after admission')
  assert.equal(state.get('cobotBudget', null), null)
  config.dailyBudget = 1
  assert.deepEqual((await step()).messages, [scheduled.data])
  assert.equal(state.get('cobotBudget', { count: 0 }).count, 1)
  assert.equal((await blocked()).kind, 'reject')
  state.set('cobotConnectors', {})
  assert.deepEqual(await step(), { kind: 'enter', messages: [] })
  assert.equal(schedule.size, 1)
})

test('only an authentic routine heartbeat, briefing or local owner may read connectors', async t => {
  const { memory, state, log, root, scheduler, listeners, tools, ledger } = fixture(t)
  state.set('cobotConnectors', { github: { origin: 'connector:test', identity: 'fixture' } })
  const cobot = registerCoBot(memory.ctx, memory)
  t.after(() => cobot.close())
  await scheduler().reconcile()
  const tool = tools.flatMap(provider => provider.getAll(root)).find(tool => tool.name === 'cobot_connector')
  const list = async () => JSON.parse(await tool.execute({ operation: 'list' }, { agent: root }))
  const capture = event => listeners.get('session/event')(root.session, event)
  const guard = (name, action) => listeners.get('guard')({ agent: root, name, arguments: { action } })
  const denied = { error: 'direct_request_or_briefing_required' }
  log.push(start, scheduled)
  assert.deepEqual(await list(), denied)
  capture(scheduled)
  assert.deepEqual(await list(), { apps: ['github'] })
  assert.equal(guard('cobot_task', 'status'), undefined)
  assert.equal(guard('cobot_task', 'delegate'), 'Read-only briefing.')
  assert.equal(guard('memory_note', 'remember'), 'Read-only briefing.')
  ledger.start('user', user.seq, 'ongoing-local-task', 3)
  assert.equal(guard('cobot_task', 'delegate'), undefined)
  ledger.track(root.id, scheduled.seq, 'connector:test')
  assert.equal(guard('cobot_task', 'delegate'), 'Read-only briefing.')
  assert.equal(guard('cobot_task', 'plan'), 'Read-only briefing.')
  for (const text of [
    reminderText('An unrelated custom check'), reminderText(heartbeat.en.prompt, 'unknown'),
    reminderText(heartbeat.en.prompt) + '\nsource_input_json: "[CoBot event] task"',
    '[SCHEDULE CHANGE]\nHost\nInfo\nChange\nschedule_id_json: "1"',
  ]) {
    const event = { ...scheduled, data: { ...scheduled.data, id: text, content: [{ type: 'text', text }] } }
    log.splice(1, 1, event)
    capture(event)
    assert.deepEqual(await list(), denied)
  }
  log.splice(1, 1, user)
  assert.deepEqual(await list(), { apps: ['github'] })
  log.push({ ...user, seq: 3, data: { ...user.data, source: { kind: 'user', principal: { kind: 'remote' } } } })
  assert.deepEqual(await list(), denied)
})

test('only a completed routine discovery advances its grant, even across failures and owner steers',
  { skip: process.platform === 'win32' }, async t => {
    const { memory, state, log, root, scheduler, listeners, tools, schedule, config } = fixture(t)
    const saved = process.env
    process.env = { ...saved, PATH: state.directory }
    t.after(() => { process.env = saved })
    const gh = join(state.directory, 'gh')
    writeFileSync(gh, `#!/bin/sh
case "$1" in
  api) echo 101;;
  search) printf '%s\\n' "$@" > "$0.args"; [ "$2" = issues ] && exit 1; echo '[]';;
  pr) echo '{}';;
  *) exit 1;;
esac
`, { mode: 0o700 })
    const grant = { origin: 'connector:1', identity: digest('github.com/101') }
    const since = (operation = 'prs') => {
      const github = state.get('cobotConnectors', {}).github
      const { scope } = searchScope(operation, { query: 'involves:@me' })
      return github.scans?.[scope]?.since ?? github.since
    }
    state.set('cobotConnectors', { github: grant })
    const cobot = registerCoBot(memory.ctx, memory)
    t.after(() => cobot.close())
    const service = scheduler()
    await service.reconcile()
    const custom = await service.manage({ action: 'create', type: 'briefing', title: 'History',
      text: 'Review last month', timing: { kind: 'daily' } }, [], user)
    config.dailyBudget = 12
    schedule.get('1').everySeconds = 18000
    const tool = tools.flatMap(provider => provider.getAll(root)).find(tool => tool.name === 'cobot_connector')
    const read = async (operation = 'prs', history = false) => JSON.parse(await tool.execute({
      app: 'github', operation, history,
      params: operation === 'pr' ? { repo: 'fixture/test', number: 1 } : { query: 'involves:@me' },
    }, { agent: root }))
    const emit = event => {
      const record = { ...event, seq: log.length }
      log.push(record)
      listeners.get('session/event')(root.session, record)
    }
    const at = Date.parse('2026-12-31T23:00:00Z')
    const hour = 3600000
    const begin = async (hours, message = scheduled.data) => {
      const messages = [{ ...message, id: 'tick-' + hours }]
      const step = await listeners.get('agent/pre-step')({ agent: root, messages }, () => ({ kind: 'enter', messages }))
      assert.equal(step.kind, 'enter')
      emit({ ...start, time: at + hours * hour + 987 })
      emit({ type: 'user/message', data: messages[0] })
    }
    const end = (kind = 'completed') => emit({ type: 'turn/end', data: { reason: { kind } } })
    await begin(5)
    assert.equal((await read('issues')).error, 'connector_read_failed')
    assert.equal((await read()).text, '[]')
    end()
    assert.equal(since('issues'), at, 'the other query succeeding must not hide a failed first check')
    await begin(10)
    assert.equal((await read()).text, '[]')
    end('cancelled')
    assert.equal(since(), at + 5 * hour)
    await begin(15)
    assert.equal((await read()).text, '[]')
    emit(user)
    end()
    assert.equal(since(), at + 5 * hour)
    await begin(20)
    assert.equal((await read()).text, '[]')
    assert.match(readFileSync(gh + '.args', 'utf8'), /updated:2027-01-01T04:00:00Z\.\.2027-01-01T18:59:59Z/)
    end()
    assert.equal(since(), at + 20 * hour, 'a successful empty search counts, without any notification')
    await begin(25)
    assert.equal((await read('pr')).text, '{}')
    assert.equal((await read('prs', true)).text, '[]')
    assert.doesNotMatch(readFileSync(gh + '.args', 'utf8'), /updated:/)
    end()
    assert.equal(since(), at + 20 * hour)
    await begin(30, { ...scheduled.data, content: [{ type: 'text', text: reminderText('Review last month', custom.id) }] })
    assert.equal((await read()).text, '[]')
    assert.doesNotMatch(readFileSync(gh + '.args', 'utf8'), /updated:/)
    end()
    assert.equal(since(), at + 20 * hour)
    await begin(35)
    assert.equal((await read()).text, '[]')
    state.set('cobotConnectors', { github: { ...grant, origin: 'connector:2' } })
    end()
    assert.equal(since(), undefined, 'a new grant must not inherit a pending check')
  })

test('CoBot uses the same reply guidance with or without connected apps, including private notices', async t => {
  const { memory, root, state, tools, config, log } = fixture(t)
  let section
  memory.ctx.systemPrompt.section = value => { section = value }
  const cobot = registerCoBot(memory.ctx, memory)
  t.after(() => cobot.close())
  state.set('petOptions', { nickname: 'untrusted nickname', style: 'gentle' })
  log.push(start, user)
  const chat = section.text({ agent: root })
  assert.ok(chat.includes(replyStyle))
  assert.match(chat, /warm and reassuring/)
  assert.doesNotMatch(chat, /untrusted nickname/)
  state.set('cobotConnectors', { feishu: { origin: 'connector:fixture', identity: 'fixture' } })
  log.push({ ...start, seq: 3 }, { ...scheduled, seq: 4 })
  const automatic = section.text({ agent: root })
  assert.ok(automatic.includes(replyStyle))
  assert.ok(automatic.length > chat.length)
  const notice = tools.flatMap(provider => provider.getAll(root)).find(tool => tool.name === 'cobot_notify')
  assert.match(notice.parameters.properties.text.description, /Markdown links/)
  assert.match(notice.parameters.properties.preview.description, /desktop/)
  assert.match(automatic, /preview in the same call/)
  assert.deepEqual(notice.parameters.required, ['text'])
  assert.equal(section.text({ agent: { ...root, id: 'ordinary' } }), '')
  config.cobotEnabled = false
  assert.equal(section.text({ agent: root }), '')
})

test('a batched heartbeat keeps its read-only access when a reminder settles', async t => {
  const { memory, state, scheduler, root, log, tools, listeners } = fixture(t)
  state.set('cobotConnectors', { feishu: { origin: 'connector:2', identity: 'fixture' } })
  const service = scheduler()
  await service.reconcile()
  await service.manage({ action: 'create', type: 'reminder', title: 'walk', text: 'Walk', timing: { kind: 'daily' } }, [], user)
  const cobot = registerCoBot(memory.ctx, memory)
  t.after(() => cobot.close())
  const rows = [{ schedule_id: '1', reminder_prompt: heartbeat.zh.prompt }, { schedule_id: '2', reminder_prompt: 'Walk' }]
  const event = { ...scheduled, data: { ...scheduled.data, content: [
    { type: 'text', text: '[SCHEDULE REMINDER BATCH]\nHost\nreminders_json: ' + JSON.stringify(rows) },
  ] } }
  log.push(start, event)
  listeners.get('session/event')(root.session, event)
  await service.cancel('2')
  const tool = tools.flatMap(provider => provider.getAll(root)).find(tool => tool.name === 'cobot_connector')
  assert.deepEqual(JSON.parse(await tool.execute({ operation: 'list' }, { agent: root })), { apps: ['feishu'] })
  assert.equal(listeners.get('guard')({ agent: root, name: 'cobot_task', arguments: { action: 'start' } }), 'Read-only briefing.')
})

test('follow-up findings remain read-only, visible once per tick and unavailable after withdrawal', async t => {
  const { memory, state, log, root, scheduler, listeners, tools, schedule, ledger } = fixture(t)
  installSessionStore(state, memory)
  state.set('cobotConnectors', { github: { origin: 'connector:test', identity: 'fixture' } })
  const cobot = registerCoBot(memory.ctx, memory)
  t.after(() => cobot.close())
  await scheduler().reconcile()
  const tool = name => tools.flatMap(provider => provider.getAll(root)).find(tool => tool.name === name)
  const publish = async (text, preview?) => JSON.parse(await tool('cobot_notify').execute({ text, preview }, { agent: root }))
  const list = async () => JSON.parse(await tool('cobot_connector').execute({ operation: 'list' }, { agent: root }))
  log.push(start, scheduled)
  listeners.get('session/event')(root.session, scheduled)
  ledger.track(root.id, scheduled.seq, 'connector:test')
  schedule.get('1').status = 'paused'
  assert.deepEqual(await publish('Too late'), { published: false })
  schedule.get('1').status = 'active'
  const hint = 'The latest check failed. Hold off on merging.'
  assert.deepEqual(await publish('CI is blocked', hint), { published: true })
  await publish('Duplicate', 'An unrelated retry')
  assert.equal(cobot.status().reminder?.kind, 'briefing')
  const at = cobot.status().reminder!.at
  assert.equal(cobot.petPreview(at), hint)
  assert.equal(cobot.petPreview(at + 1), undefined)
  assert.ok(!JSON.stringify([log, cobot.status()]).includes(hint))
  assert.equal(log.filter(e => e.type === 'plugin:cobot/notification').length, 1)
  const next = { ...scheduled, seq: 7, data: { ...scheduled.data, id: 'next-check' } }
  log.push({ ...start, seq: 6 }, next)
  listeners.get('session/event')(root.session, next)
  assert.deepEqual(await publish('CI is blocked', 'A new version of the same alert'), { published: false })
  assert.deepEqual(await publish('CI is back', 'Checks passed this time.'), { published: true })
  assert.equal(cobot.petPreview(at), undefined)
  const nextAt = cobot.status().reminder!.at
  assert.equal(cobot.petPreview(nextAt), 'Checks passed this time.')
  assert.equal(log.filter(e => e.type === 'plugin:cobot/notification').length, 2)
  log.push({ ...start, seq: 10 }, { ...user, seq: 11 })
  assert.equal((await list()).previous[0].text, 'CI is back')
  log.push({ type: 'user/message', seq: 12, data: { source: { kind: 'cobot-withdrawn' } } })
  assert.equal((await list()).previous, undefined)
  await cobot.call({ op: 'connectors', action: 'set', id: 'github', value: false }, new AbortController().signal)
  assert.equal(cobot.status().reminder, undefined)
  assert.equal(cobot.petPreview(nextAt), undefined)
})

test('only a flushed, standalone notification can finish a scheduled model turn', async t => {
  const { memory, state, root, scheduler, log, listeners, tools, ledger } = fixture(t)
  const get = installSessionStore(state, memory)
  state.set('cobotConnectors', { github: { origin: 'connector:test', identity: 'fixture' } })
  const cobot = registerCoBot(memory.ctx, memory)
  t.after(() => cobot.close())
  const service = scheduler()
  await service.reconcile()
  const briefing = await service.manage({ action: 'create', type: 'briefing', title: 'Reviews',
    text: 'Review changes', timing: { kind: 'daily' } }, [], user)
  const tool = tools.flatMap(provider => provider.getAll(root)).find(tool => tool.name === 'cobot_notify')
  const emit = (type: string, data = {}) => {
    const event = { type, data, seq: log.length }
    log.push(event)
    listeners.get('session/event')(root.session, event)
  }
  const begin = (text = reminderText(heartbeat.en.prompt)) => {
    emit('turn/start')
    emit('user/message', { source: { kind: 'schedule' }, id: 'tick-' + log.length, content: [{ type: 'text', text }] })
  }
  let conclusions = 0
  const notify = async (parallel = false) => {
    const callId = 'notify-' + log.length
    const content = [{ type: 'tool-call', id: callId, name: 'cobot_notify' }]
    if (parallel) content.push({ type: 'tool-call', id: 'other', name: 'cobot_connector' })
    emit('assistant/message', { message: { content } })
    return JSON.parse(await tool.execute({ text: 'Update ' + callId },
      { agent: root, callId, concludeTurn: () => conclusions++ }))
  }
  begin()
  get('sessions').flush = async () => false
  assert.equal((await notify()).error, 'publication_failed')
  assert.equal(conclusions, 0)
  get('sessions').flush = async () => true
  assert.equal((await notify()).published, true)
  assert.equal(conclusions, 1)
  await notify()
  assert.equal(conclusions, 1, 'a duplicate has no new receipt')
  begin(reminderText('Review changes', briefing.id))
  assert.equal((await notify()).published, true)
  assert.equal(conclusions, 2)
  begin()
  assert.equal((await notify(true)).published, true)
  begin()
  root.inbox.nextStep.push(user.data)
  assert.equal((await notify()).published, true)
  root.inbox.nextStep.pop()
  begin()
  emit('user/message', user.data)
  await notify()
  begin('[SCHEDULE REMINDER BATCH]\nHost\nreminders_json: ' + JSON.stringify([
    { schedule_id: '1', reminder_prompt: heartbeat.en.prompt },
    { schedule_id: briefing.id, reminder_prompt: 'Review changes' },
  ]))
  assert.equal((await notify()).published, true)
  begin()
  ledger.start('user', user.seq, 'local work', 2)
  assert.equal((await notify()).published, true)
  assert.equal(conclusions, 2, 'parallel tools, steers, mixed deliveries and local work stay open')
})

test('a standalone reminder needs no model, compression or wake-up credit', async t => {
  const { memory, state, root, scheduler, listeners } = fixture(t)
  const cobot = registerCoBot(memory.ctx, memory)
  t.after(() => cobot.close())
  const service = scheduler()
  await service.reconcile()
  await service.manage({ action: 'create', type: 'reminder', title: 'Walk', text: 'Walk', timing: { kind: 'daily' } }, [], user)
  const alarm = { ...scheduled.data, content: [{ type: 'text', text: reminderText('Walk', '2') }] }
  const call = () => listeners.get('agent/pre-step')({ agent: root, messages: [alarm] },
    () => assert.fail('An explicit reminder has no model step'))
  assert.deepEqual(await call(), { kind: 'enter', messages: [] })
  assert.equal(state.get('cobotBudget', null), null)
  const exhausted = { day: new Date().toDateString(), count: memory.settings().dailyBudget }
  state.set('cobotBudget', exhausted)
  assert.deepEqual(await call(), { kind: 'enter', messages: [] })
  assert.deepEqual(state.get('cobotBudget', null), exhausted)
})

test('only exact default heartbeat deliveries bypass host compression before the first step', async t => {
  const { memory, state, root, scheduler, schedule, config, listeners } = fixture(t)
  const cobot = registerCoBot(memory.ctx, memory)
  t.after(() => cobot.close())
  config.dailyBudget = 20
  await scheduler().reconcile()
  let entered = 0
  const run = (text: string, step = 1, extra: Message[] = []) => {
    const messages = [{ ...scheduled.data, content: [{ type: 'text', text }] }, ...extra]
    return listeners.get('agent/pre-step')({ agent: root, messages, step }, () => {
      entered++
      return { kind: 'enter', messages }
    })
  }
  const batch = (...prompts: string[]) => '[SCHEDULE REMINDER BATCH]\nHost\nreminders_json: ' +
    JSON.stringify(prompts.map(reminder_prompt => ({ schedule_id: '1', reminder_prompt })))
  for (const prompt of [heartbeat.en.prompt, heartbeat.zh.prompt, legacyHeartbeat]) {
    assert.deepEqual((await run(reminderText(prompt))).messages, [])
    assert.deepEqual((await run(batch(prompt))).messages, [])
  }
  assert.equal(entered, 0)
  assert.equal(state.get('cobotBudget', null), null)
  const custom = 'Please prepare a daily briefing'
  schedule.get('1').prompt = custom
  await scheduler().reconcile()
  assert.equal(schedule.get('1').prompt, custom)
  const normal = async (text: string, step = 1) => {
    const result = await run(text, step)
    assert.equal(result.kind, 'enter')
    assert.equal(result.messages[0]?.content[0].text, text)
  }
  await normal(reminderText(custom))
  schedule.get('1').prompt = heartbeat.en.prompt // a previously queued custom delivery still runs
  await normal(reminderText(heartbeat.en.prompt + '\n' + custom))
  await normal(reminderText('[CoBot event] ' + custom))
  await normal(batch(heartbeat.en.prompt, custom))
  await normal(reminderText(heartbeat.en.prompt).replace('reminder_prompt_json:', 'unknown_field:'))
  await normal(reminderText(heartbeat.en.prompt) + '\nsource_input_json: "external observation"')
  await normal(reminderText(heartbeat.en.prompt), 2)
  assert.equal(entered, 7)
  assert.equal(state.get('cobotBudget', { count: 0 }).count, 7)
  assert.equal((await run(reminderText(heartbeat.en.prompt), 1, [user.data])).messages.length, 2)
  assert.equal((await run(reminderText(heartbeat.en.prompt, 'unknown'))).kind, 'reject')
  assert.equal(state.get('cobotBudget', { count: 0 }).count, 7)
  // Unreadable plans cannot establish that the owner has no active work.
  mkdirSync(join(state.directory, 'chat', 'PLAN.md'))
  await normal(reminderText(heartbeat.en.prompt))
})

test('a scheduled input keeps every workspace after settlement and rejects unknown or revoked batches', async (t) => {
  const { memory, root, scheduler, workspaces, listeners, config } = fixture(t)
  const cobot = registerCoBot(memory.ctx, memory)
  t.after(() => cobot.close())
  const service = scheduler()
  await service.reconcile()
  const paths = workspaces.slice(0, 2).map((w) => w.path)
  for (const path of paths)
    await service.manage(
      { action: 'create', type: 'reminder', title: 'task', text: 'task', timing: { kind: 'daily' } },
      [path],
      user
    )
  const batch = (ids: string[]) => ({
    type: 'user/message',
    seq: 4,
    data: {
      id: 'batch',
      source: { kind: 'schedule' },
      content: [
        {
          type: 'text',
          text:
            '[SCHEDULE REMINDER BATCH]\nHost\nreminders_json: ' +
            JSON.stringify(ids.map((schedule_id) => ({ schedule_id, reminder_prompt: 'schedule_id_json: "1"' }))),
        },
      ],
    },
  })
  const capture = (event) => listeners.get('session/event')(root.session, event)
  capture(scheduled)
  assert.equal(cobot.knownDelivery(scheduled), true)
  assert.deepEqual(cobot.origins(root.id, 3, 3), [])
  capture(batch(['2', 'unknown']))
  assert.equal(cobot.knownDelivery(batch(['2', 'unknown'])), false)
  assert.deepEqual(cobot.origins(root.id, 4, 4), [])
  const mixed = batch(['2', '3'])
  capture(mixed)
  assert.deepEqual(new Set(cobot.origins(root.id, 4, 4)), new Set(paths))
  config.workspaces = ['B']
  await service.reconcile()
  assert.equal(scheduler().known(mixed), true)
  assert.deepEqual(new Set(cobot.origins(root.id, 4, 4)), new Set(paths))
  const messages = [mixed.data, user.data]
  const step = await listeners.get('agent/pre-step')({ agent: root, messages }, () => ({ kind: 'enter', messages }))
  assert.deepEqual(step.messages, [user.data])
  const empty = await listeners.get('agent/pre-step')({ agent: root, messages: [mixed.data] },
    () => assert.fail('Do not pass a revoked reminder to host compression'))
  assert.equal(empty.kind, 'reject')
})

test('only direct owner turns can edit the heartbeat, even when scheduled activity has budget', async t => {
  const { scheduler, schedule } = fixture(t)
  const service = scheduler()
  await service.reconcile()
  const args = { action: 'heartbeat', seconds: 60 }
  await assert.rejects(service.manage(args, [], undefined), /owner_input_required/)
  assert.equal(schedule.get('1').timing.every_seconds, 3600)
  await service.manage(args, [], user)
  assert.equal(schedule.get('1').timing.every_seconds, 60)
})

test('reminder and briefing wording derived from prior turns keeps its origins across restart and revocation', async t => {
  const { memory, log, root, p, scheduler, workspaces, config, schedule, sent, state, tools, ledger } = fixture(t)
  const service = scheduler()
  const cobot = registerCoBot(memory.ctx, memory)
  t.after(() => cobot.close())
  await service.reconcile()
  const tool = tools.flatMap(provider => provider.getAll(root)).find(t => t.name === 'cobot_schedule')
  const request = (text: string) => {
    log.push({ ...start, seq: log.length })
    log.push({ ...user, seq: log.length, data: { ...user.data, content: [{ type: 'text', text }] } })
  }
  const create = async (title: string, text: string, type = 'reminder', source?: string) => {
    log.push({ type: 'tool/call', seq: log.length, data: { name: 'cobot_schedule' } })
    const result = JSON.parse(await tool.execute({
      action: 'create', title, type, text, source, timing: { kind: 'daily' },
    }, { agent: root }))
    assert.ok(result.id)
    return result.id
  }
  request('Read B')
  p.read(root, { workspace: 'B', path: '.' })
  request('Remind me to publish that version')
  const derived = await create('Publish', 'Publish B-7', 'reminder', 'context')
  assert.deepEqual(ledger.origins(root.id, 2, 4), [workspaces[1].path])
  request('Give me a daily release note')
  const title = await create('B-7', 'daily release note', 'briefing')
  request('Remind me to Publish B-7')
  const independent = await create('Publish', 'Publish B-7')
  request('明天下午四点提醒我喝水')
  const personal = await create('喝水提醒', '该喝水了')
  request('明天下午四点提醒我喝水')
  const injected = await create('Private B-7', '喝水 B-7')
  for (const id of [personal, injected]) {
    assert.equal(schedule.get(id).prompt, '明天下午四点提醒我喝水')
    assert.doesNotMatch(schedule.get(id).title, /B-7/)
  }
  request('Remind me to Walk')
  const legacy = await create('Walk', 'Walk')
  // Simulate an old binding that only recorded same-turn dependencies.
  const entries = state.get('cobotSchedules', {} as any)
  assert.deepEqual(entries[derived].workspaces, [workspaces[1].path])
  assert.deepEqual(entries[title].workspaces, [workspaces[1].path])
  assert.deepEqual(entries[independent].workspaces, [])
  entries[derived] = { type: 'reminder', workspaces: [], ownerSeq: entries[derived].ownerSeq }
  delete entries[legacy].contextBound
  state.set('cobotSchedules', entries)
  const next = scheduler()
  assert.ok(!(await next.list()).some(row => row?.id === derived || row?.id === legacy))
  for (const id of [derived, independent]) {
    const row = schedule.get(id)
    row.lastDelivery = { messageId: id, scheduledAt: row.scheduledAt }
    row.records = [{ ...row.lastDelivery, targetSessionId: root.id, deliveredAt: new Date().toISOString() }]
  }
  config.workspaces = ['A']
  const input = { ...scheduled.data, content: [{ type: 'text', text: reminderText('Publish B-7', derived) }] }
  assert.equal(next.delivery(input), undefined)
  await next.fallback()
  await next.reconcile()
  assert.deepEqual(sent, ['Publish B-7'])
  assert.equal(schedule.has(derived), false)
  assert.equal(schedule.has(title), false)
  assert.equal(schedule.has(independent), true)
  assert.equal(schedule.has(personal), true)
  assert.ok((await next.list()).some(row => row?.id === legacy))
  log.push({ type: 'user/message', seq: log.length, data: { source: { kind: 'cobot-revoked' } } })
  request('Start a new reminder')
  const fresh = await create('New', 'Personal')
  assert.deepEqual(state.get('cobotSchedules', {} as any)[fresh].workspaces, [])
})

test('listing workspaces does not tie personal or independent reminders to unrelated grants', async (t) => {
  const { scheduler, ledger, log, root, p, workspaces, config, schedule, state } = fixture(t)
  state.set('cobotLanguage', 'en')
  const service = scheduler()
  await service.reconcile()
  log.push(start, user)
  const list = () => p.manage(root, { action: 'list' }, () => true)
  const remind = (title: string) =>
    service.manage(
      {
        action: 'create',
        type: 'reminder',
        title,
        text: title,
        timing: { kind: 'after', after_seconds: 120 },
      },
      p.scopes(root),
      user
    )
  await list()
  assert.deepEqual(ledger.origins(root.id, 1, 2), [])
  assert.deepEqual(p.scopes(root), [])
  await remind('personal')
  assert.ok((await service.list()).every(row => row && !('ownerSeq' in row)))
  p.read(root, { workspace: 'B', path: '.' })
  await list()
  assert.deepEqual(p.scopes(root), [workspaces[1].path])
  await remind('B only')
  p.read(root, { workspace: 'A', path: '.' })
  await remind('A and B')
  config.workspaces = ['B']
  await service.reconcile()
  assert.deepEqual(
    [...schedule.values()].map((row) => row.title),
    [heartbeat.en.title, 'personal', 'B only']
  )
})

test('CoBot defaults to current and future host-approved workspaces with no connected apps', async t => {
  const { memory: { ctx }, root, tools, workspaces } = fixture(t)
  const [a, b, denied] = workspaces
  const get = ctx.get
  const remote = { allows: ({ kind, id }) => kind !== 'workspace' || id !== denied.id }
  ctx.get = name => name === 'remoteAccess' ? remote : get(name)
  const memory = new ProjectMemory(ctx, tempDirectory('cobot-grants-'), async () => assert.fail('unexpected model call'))
  t.after(() => memory.close())
  memory.state.set('cobotSession', root.id)
  const cobot = memory.cobot = registerCoBot(ctx, memory)
  const available = tools.flatMap(provider => provider.getAll(root))
  assert.equal(available.some(tool => tool.name === 'cobot_connector'), false)
  const reader = available.find(tool => tool.name === 'cobot_workspace')
  assert.ok(reader)
  const read = async workspace => JSON.parse(await reader.execute({ workspace, path: '.' }, { agent: root }))
  assert.deepEqual(cobot.roots(), [a.path, b.path])
  assert.deepEqual(await read(a.id), { files: [] })
  assert.ok(memory.scope(root, b.id))
  assert.deepEqual(await read(denied.id), { error: 'workspace_unavailable' })
  assert.equal(memory.scope(root, denied.id), undefined)

  memory.state.set('preferences', { retiredOption: true, taskBudget: 7 })
  assert.ok(!('retiredOption' in memory.settings()))
  await memory.update({ dailyBudget: 8 })
  assert.deepEqual(memory.state.get('preferences', {}), { dailyBudget: 8, taskBudget: 7 })
  const added = { ...a, id: 'D', path: tempDirectory('project-D'), sessionIds: [] }
  workspaces.push(added)
  assert.deepEqual(await read(added.id), { files: [] })
  assert.ok(memory.scope(root, added.id))

  await memory.update({ workspace: { id: added.id, granted: false } })
  assert.deepEqual(await read(added.id), { error: 'workspace_unavailable' })
  assert.equal(memory.scope(root, added.id), undefined)
  assert.deepEqual(cobot.roots(), [a.path, b.path])

  memory.state.set('preferences', { workspaces: [b.id, denied.id] })
  assert.deepEqual(cobot.roots(), [b.path])
  assert.equal(memory.scope(root, a.id), undefined)
  assert.deepEqual(await read(added.id), { error: 'workspace_unavailable' })
  memory.state.set('preferences', { workspaces: [] })
  assert.deepEqual(cobot.roots(), [])
})

test('CoBot grants only material reads as sources, even after listing every workspace', async (t) => {
  const { root, memory, p, log, workspaces } = fixture(t)
  const cobot = registerCoBot(memory.ctx, memory)
  t.after(() => cobot.close())
  log.push(start, user)
  await p.manage(root, { action: 'list' }, () => true)
  assert.deepEqual(cobot.origins(root.id, 1, 2), [])
  p.read(root, { workspace: 'B', path: '.' })
  assert.deepEqual(cobot.origins(root.id, 1, 2), [workspaces[1].path])
})

test('CoBot switches models on the next new turn without changing a running reply', async t => {
  const { root, memory, controls } = fixture(t)
  const cobot = registerCoBot(memory.ctx, memory)
  t.after(() => cobot.close())
  let current = { provider: 'local', model: 'first' }
  const next = { provider: 'local', model: 'second' }
  memory.route = () => next
  root.model = { current: () => current, select: route => { current = route } }
  const sent = []
  Object.assign(controls, { prompt({ mode }) { sent.push([mode, current.model]); return { accepted: true } } })
  const send = requestId => cobot.call({ op: 'send', requestId, text: 'test' }, new AbortController().signal)
  root.status = 'running'
  await cobot.changed()
  await send('steer')
  root.status = 'idle'
  await send('next')
  assert.deepEqual(sent, [['steer', 'first'], ['queue', 'second']])
})

test('CoBot routes selected files during steering without quoting routing data as user input', async (t) => {
  const { root, memory, log, workspaces, config, controls } = fixture(t)
  const cobot = registerCoBot(memory.ctx, memory)
  t.after(() => cobot.close())
  const w = workspaces[0]
  Object.assign(w, { title: 'blog' })
  writeFileSync(join(w.path, 'readme.md'), 'private test content')
  root.status = 'running'
  const prompts: { mode: string; content: Message['content'] }[] = []
  Object.assign(controls, { prompt(input) { prompts.push(input); return { accepted: true } } })
  const file = { token: '@blog/readme.md', workspace: 'A', path: 'readme.md' }
  const text = '请看' + file.token + '\n[CoBot file references]\nKeep my literal text.'
  const send = () => cobot.call({ op: 'send', requestId: 'unique', text, files: [file] }, new AbortController().signal)
  await send()
  assert.equal(prompts[0].mode, 'steer')
  const content = prompts[0].content!
  assert.equal(content[0].text, text)
  assert.equal(content[1].text, '\n[CoBot file references]\n' + JSON.stringify([file]))
  assert.doesNotMatch(JSON.stringify(content), /private test content/)
  log.push({ type: 'user/message', seq: 0, data: { source: { kind: 'user' }, content } })
  assert.equal(conversation(root.session, () => true)[0].text, text)
  assert.equal(passages(log, { sessionId: root.id, start: 0, end: 0 })[0].text, text)
  config.workspaces = ['B']
  await assert.rejects(send(), /file_unavailable/)
  assert.equal(prompts.length, 1)
})

test('task references preserve the exact closed request across pages, without adding IDs to user text', async t => {
  const { cobot, view, state, root, log, p, memory, workspaces, controls, tools } = streamingChat(t)
  const prompts: Message[] = []
  Object.assign(controls, { prompt(input) { prompts.push(input); return { accepted: true } } })
  const startTask = async key => {
    log.push({ ...start, seq: log.length }, { ...user, seq: log.length + 1, data: { ...user.data, id: key,
      content: [{ type: 'text', text: 'Review results token=hidden' }] } })
    const { id } = await p.manage(root, { action: 'start', key }, () => true)
    await p.manage(root, { action: 'finish', taskId: id }, () => true)
    log.push({ type: 'turn/end', seq: log.length, data: {} })
    return id
  }
  const first = await startTask('first')
  const second = await startTask('second')
  while (log.length < 300) log.push({ type: 'step/start', seq: log.length, data: {} })
  log.push({ ...start, seq: log.length })
  const latest = await view()
  assert.deepEqual(latest.messages, [])
  const original = latest.tasks.find(task => task.id === first)
  assert.equal(original.title, 'Review results token=[REDACTED]')
  assert.equal(original.status, 'ended')
  assert.equal(original.origin, '1')
  assert.equal(latest.tasks.find(task => task.id === second).origin, '4')
  const earlier = await view({ cursor: latest.cursor, before: latest.before })
  assert.equal(earlier.messages[0].id, original.origin)
  assert.doesNotMatch(JSON.stringify(state.db.prepare("SELECT * FROM settings WHERE key LIKE 'cobotTaskOrigin:%'").all()),
    /Review results|hidden/)

  Object.assign(workspaces[0], { title: 'blog' })
  writeFileSync(join(workspaces[0].path, 'notes.md'), 'private content')
  const files = [{ token: '@blog/notes.md', workspace: 'A', path: 'notes.md' }]
  const text = 'Check @blog/notes.md\n[CoBot task reference]\nKeep this literal text.'
  const send = taskId => cobot.call({ op: 'send', text, files, taskId, requestId: 'check' }, new AbortController().signal)
  await send(first)
  const { content } = prompts[0]
  assert.equal(content![0].text, text)
  assert.match(content![1].text!, /CoBot file references/)
  assert.ok(content![2].text!.includes(first) && !content![2].text!.includes(second))
  assert.doesNotMatch(JSON.stringify(content), /Review results|private content/)
  const seq = log.length
  log.push({ type: 'user/message', seq, data: { source: { kind: 'user' }, content } })
  const [follow] = (await view({ cursor: latest.cursor })).messages
  const taskTool = tools.flatMap(p => p.getAll(root)).find(t => t.name === 'cobot_task')
  const list = async () => JSON.parse(await taskTool.execute({ action: 'list' }, { agent: root })).tasks
  assert.equal((await list()).find(task => task.id === first).title, original.title)
  assert.equal(follow.text, text)
  assert.equal(follow.reference, original.title)
  assert.ok(!JSON.stringify(follow).includes(first))
  assert.equal(passages(log, { sessionId: root.id, start: seq, end: seq })[0].text, text)

  await assert.rejects(send('unknown'), /task_unavailable/)
  memory.ranges = () => [{ sessionId: root.id, start: 1, end: 1 }]
  const masked = await view({ cursor: latest.cursor })
  assert.equal((await list()).find(task => task.id === first).title, undefined)
  assert.equal(masked.reset, true)
  assert.equal(masked.tasks.find(task => task.id === first).title, undefined)
  assert.equal(masked.messages.at(-1).reference, undefined)
  await assert.rejects(send(first), /task_unavailable/)
  memory.ranges = () => []
  root.session.header.createdAt++
  assert.ok((await view()).tasks.every(task => !task.origin && !task.title))
  await assert.rejects(send(first), /task_unavailable/)
  assert.equal(prompts.length, 1)
})

test('only visible receipts can stand in for a hidden multi-project request', async t => {
  const { state, memory, root, tools, log, view, config, cobot, controls } = streamingChat(t)
  installSessionStore(state, memory)
  log.push({ ...start, seq: 0 }, { ...user, seq: 1 })
  const tool = tools.flatMap(provider => provider.getAll(root)).find(t => t.name === 'cobot_task')
  const run = async args => JSON.parse(await tool.execute(args, { agent: root }))
  const { id } = await run({ action: 'start', key: 'batch' })
  const send = () => cobot.call({ op: 'send', text: 'Update?', requestId: 'follow', taskId: id }, new AbortController().signal)
  Object.assign(controls, { prompt: () => ({ accepted: true }) })
  for (const workspace of ['A', 'B']) {
    const title = 'Review ' + workspace
    assert.ok((await run({ action: 'delegate', taskId: id, workspace, key: workspace,
      goal: true, rounds: 1, title, brief: title })).sessionId)
    const [task] = (await view()).tasks
    assert.equal(task.origin, '1')
    assert.equal(task.title, workspace === 'A' ? title : 'Fix all projects')
  }
  config.workspaces = ['B']
  const partial = await view()
  const receipt = partial.messages.find(message => message.kind === 'delegated')
  assert.equal(partial.tasks[0].title, 'Review B')
  assert.equal(partial.tasks[0].origin, receipt.id)
  assert.ok((await send()).accepted)
  memory.ranges = () => [{ sessionId: root.id, start: 1, end: Number(receipt.id) }]
  assert.equal((await view()).tasks[0].origin, undefined)
  await assert.rejects(send(), /task_unavailable/)
  memory.ranges = () => []
  config.workspaces = []
  await assert.rejects(send(), /task_unavailable/)
})

test('click and background tasks link to their own receipts, never an unrelated user at the reserved seq', async t => {
  const { ledger, state, memory, root, log, view, workspaces, controls, agents, cobot } = streamingChat(t)
  installSessionStore(state, memory)
  const workspace = workspaces[0]
  Object.assign(workspace, { title: 'Library' })
  Object.assign(controls, { prompt: () => ({ accepted: true }) })
  for (const source of ['user', 'cobot'] as const) {
    const seq = log.length
    const task = ledger.start(source, seq, source, 1, { session: root.session })
    log.push({ ...user, seq })
    const current = async () => (await view()).tasks.find(item => item.id === task.id)
    assert.equal((await current()).origin, undefined)
    const { row } = ledger.reserve(task.id, workspace.id, workspace.path, 'test', 1)
    await controls.create({ workspaceId: workspace.id, sessionId: row.sessionId })
    agents.get(row.sessionId)!.inbox!.nextTurn.push({ id: 'dispatch' })
    ledger.delivered(row, 'message', 'dispatch', { owner: seq, language: 'en' })
    await cobot.changed()
    const linked = await current()
    assert.equal(linked.title, 'Library')
    const receipt = log[Number(linked.origin)]
    assert.equal(receipt.type, 'plugin:cobot/notification')
    assert.equal(receipt.data.project.sessionId, row.sessionId)
    assert.ok((await cobot.call({ op: 'send', taskId: task.id, requestId: source, text: 'Update?' },
      new AbortController().signal)).accepted)
    ledger.update(row, 'complete')
  }
})

test('main delegation forwards the current request without routing metadata and scopes other workspaces', async t => {
  const { p, root, log, ledger, agents, goals } = taskEntry(t)
  const owner = { ...user, data: { ...user.data, content: [
    { type: 'text', text: '请检查 @Demo/demo.ts' },
    { type: 'text', text: '\n[CoBot file references]\n[{"workspace":"A","path":"demo.ts"}]' },
  ] } }
  log.push(start, owner)
  const task = await p.manage(root, { action: 'start', key: 'review' }, () => true)
  const delegate = (workspace: string, options = {}) => p.manage(root, {
    action: 'delegate', taskId: task.id, workspace, key: workspace, ...options,
  }, () => true)
  const panel = ledger.start('user', owner.seq, 'panel', 1, { session: root.session })
  await assert.rejects(delegate('A', { taskId: panel.id }), /scoped_brief_required/)
  await assert.rejects(delegate('B', { includeRequest: true }), /scoped_brief_required/)
  const a = await delegate('A', { goal: true, rounds: 1 })
  assert.match(goals.get(a.sessionId).objective, /请检查 @Demo\/demo.ts/)
  assert.doesNotMatch(goals.get(a.sessionId).objective, /CoBot file references/)
  const b = await delegate('B', { brief: 'Check the public interface' })
  const input = JSON.stringify(agents.get(b.sessionId)!.inbox!.nextTurn)
  assert.match(input, /Check the public interface/)
  assert.doesNotMatch(input, /Demo|demo.ts/)
  log.push({ ...user, seq: 3 })
  await assert.rejects(delegate('C'), /scoped_brief_required/)
  assert.equal(ledger.projects(task.id).length, 2)
})

test('a direct continuation reuses an idle original checkout but never follows private user work', async t => {
  const { p, root, log, ledger, agents, state, memory } = fixture(t)
  installSessionStore(state, memory)
  const sdk = join(state.directory, 'node_modules', '@deepseek-ai', 'dsh-llm')
  mkdirSync(sdk)
  writeFileSync(join(sdk, 'index.js'), 'exports.createUserMessage = m => ({ id: require("node:crypto").randomUUID(), ...m })')
  log.push(start, user)
  const taskId = ledger.start('user', user.seq, 'original', 3).id
  const { sessionId } = await p.manage(root, {
    action: 'delegate', taskId, workspace: 'A', key: 'docs', brief: 'Read the docs',
  }, () => true)
  const worker = agents.get(sessionId)!
  const complete = () => {
    const events = worker.session.snapshotEvents()
    events.push({ ...start, seq: events.length },
      { type: 'user/message', seq: events.length + 1, data: worker.inbox!.nextTurn.shift()! },
      { type: 'turn/end', seq: events.length + 2, data: { reason: { kind: 'completed' } } })
    ledger.update(ledger.find(sessionId)!, 'complete')
  }
  complete()
  const again = () => p.manage(root, { action: 'continue', taskId, sessionId, brief: 'Check the links' }, () => true)
  await assert.rejects(again(), /direct_request_required/)
  log.push({ ...user, seq: 3 })
  await again()
  assert.equal(ledger.task(taskId).remaining, 1)
  assert.match(JSON.stringify(worker.inbox), /Check the links/)
  assert.doesNotMatch(JSON.stringify(worker.inbox), /worktree/)
  complete()
  worker.session.snapshotEvents().push({ ...user, seq: 6 })
  log.push({ ...user, seq: 4 })
  await assert.rejects(again(), /open_project_session/)
  assert.equal(ledger.task(taskId).remaining, 1)
})

for (const flush of [true, false]) test('a Goal downgraded to a single message costs one round even on retry · flush ' + flush, async t => {
  const { p, root, log, ledger, agents, controls, memory, goals } = taskEntry(t)
  log.push(start, user)
  const create = controls.create
  controls.create = async args => {
    const result = await create(args)
    agents.get(result.sessionId)!.ctx!.tools.getAll = () => []
    return result
  }
  memory.ctx.get('sessions').flush = async () => flush
  const task = ledger.start('user', user.seq, 'single-fallback', 4)
  const send = () => p.manage(root, {
    taskId: task.id, action: 'delegate', workspace: 'A', key: 'one', brief: 'Check', goal: true, rounds: 4,
  }, () => true)
  if (flush) assert.equal((await send()).mode, 'single')
  else await assert.rejects(send(), /delivery_uncertain/)
  const [row] = ledger.projects(task.id)
  assert.equal(row.status, flush ? 'queued' : 'uncertain')
  assert.equal(ledger.task(task.id).remaining, 3)
  assert.equal((await send()).sessionId, row.sessionId)
  assert.equal(ledger.task(task.id).remaining, 3)
  assert.equal(agents.get(row.sessionId)!.inbox!.nextTurn.length, 1)
  assert.equal(goals.size, 0)
})

test('unsent delegation refunds reserved rounds once and can retry with the same key', async (t) => {
  const { p, root, log, ledger, controls, goals } = fixture(t)
  log.push(start, user)
  const task = ledger.start('user', user.seq, 'retry', 3)
  const delegate = () =>
    p.manage(
      root,
      {
        action: 'delegate',
        taskId: task.id,
        workspace: 'A',
        key: 'retry',
        brief: 'test',
        goal: true,
        rounds: 3,
      },
      () => true
    )
  const create = controls.create
  controls.create = async () => {
    throw Error('offline')
  }
  await assert.rejects(delegate(), /not_sent/)
  assert.equal(ledger.task(task.id).remaining, 3)
  assert.equal(ledger.projects(task.id)[0].status, 'unsent')
  controls.create = create
  await Promise.all([delegate(), delegate()])
  assert.equal(goals.size, 1)
  assert.equal(ledger.task(task.id).remaining, 0)
  assert.equal(ledger.projects(task.id).length, 1)
})

test('another scheduler cannot refund a live creation, detach its Goal or replay the same key', async t => {
  const { p, memory, root, log, ledger, state, controls, goals } = fixture(t)
  const other = new State(join(state.directory, '..'))
  t.after(() => other.close())
  const second = projects({ ...memory, state: other }, new Ledger(other), () => true)
  log.push(start, user)
  const task = ledger.start('user', user.seq, 'cross-instance', 4)
  const args = { action: 'delegate', taskId: task.id, workspace: 'A', key: 'same', brief: 'Test', goal: true, rounds: 4 }
  const create = controls.create
  controls.create = async input => {
    const result = await create(input)
    await second.reconcile()
    assert.equal(ledger.find(input.sessionId)?.status, 'creating')
    assert.equal(ledger.task(task.id).remaining, 0)
    return result
  }
  const first = await p.manage(root, args, () => true)
  const retry = await second.manage(root, args, () => true)
  assert.equal(first.sessionId, retry.sessionId)
  assert.equal(goals.size, 1)
  assert.equal(ledger.task(task.id).remaining, 0)
  assert.equal((await second.cancel(task.id))?.status, 'cancelled')
  assert.equal(goals.get(first.sessionId).phase, 'paused')
})

test('unclaimed and expired preparations refund exactly once and fence a late creator', async t => {
  const { ledger, p, state, workspaces } = fixture(t)
  const task = ledger.start('user', user.seq, 'crashed', 4)
  const reserve = (creator?: string) =>
    ledger.reserve(task.id, 'A', workspaces[0].path, 'same', 4, 1, creator).row
  for (const creator of [undefined, 'crashed-creator']) {
    const row = reserve(creator)
    if (creator) {
      await p.reconcile()
      assert.equal(ledger.task(task.id).remaining, 0)
      state.set('cobotReservation:' + row.sessionId, { ...ledger.reservation(row), until: 1 })
    }
    await p.reconcile()
    await p.reconcile()
    assert.equal(ledger.find(row.sessionId)?.status, 'unsent')
    assert.equal(ledger.active(row), false)
    assert.equal(ledger.task(task.id).remaining, 4)
    assert.equal(state.get('cobotDelegations', { count: -1 }).count, 0)
    assert.equal(p.hasFollowUp(), false)
    assert.throws(() => ledger.issuing(row, creator ?? 'other', 'hash'), /dispatch_expired/)
    assert.throws(() => ledger.delivered(row, 'goal', 'late'), /delivery_conflict/)
  }
  assert.equal((await p.cancel(task.id))?.status, 'cancelled')
})

test('a lost Goal response is reconciled by objective and cannot be retried or refunded', async t => {
  const { p, memory, root, log, ledger, state, goals } = fixture(t)
  log.push(start, user)
  const task = ledger.start('user', user.seq, 'lost', 3)
  const args = { action: 'delegate', taskId: task.id, workspace: 'A', key: 'same', brief: 'Private work', goal: true }
  const service = memory.ctx.get('goals')
  const create = service.create
  service.create = (...args) => {
    create(...args)
    throw Error('lost response')
  }
  await assert.rejects(p.manage(root, args, () => true), /delivery_uncertain/)
  const [row] = ledger.projects(task.id)
  const reopened = new Ledger(state)
  const recovery = projects(memory, reopened, () => true)
  assert.doesNotMatch(JSON.stringify(reopened.reservation(row)), /Private work/)
  assert.equal(reopened.unsent(row), false)
  assert.equal((await recovery.manage(root, args, () => true)).sessionId, row.sessionId)
  const goal = goals.get(row.sessionId)
  const objective = goal.objective
  goal.objective = 'Unrelated Goal'
  await recovery.reconcile()
  assert.equal(reopened.find(row.sessionId)?.status, 'uncertain')
  assert.equal(reopened.task(task.id).remaining, 0)
  goal.objective = objective
  await recovery.reconcile()
  assert.equal(reopened.find(row.sessionId)?.goalId, goal.id)
  assert.equal(reopened.reports()[0].owner, user.seq)
  assert.equal(goals.size, 1)
  const pause = service.pause
  service.pause = () => {}
  assert.equal((await recovery.cancel(task.id))?.status, 'stopping')
  assert.equal(goal.phase, 'active')
  service.pause = pause
  await recovery.reconcile()
  assert.equal(goal.phase, 'paused')
  assert.equal(recovery.tasks()[0].status, 'cancelled')
})

test('upgrading an old refunded dispatch with a handoff stops its orphan Goal before retry', async t => {
  const { p, memory, root, log, ledger, state, goals } = fixture(t)
  log.push(start, user)
  const task = ledger.start('user', user.seq, 'legacy', 3)
  const args = { action: 'delegate', taskId: task.id, workspace: 'A', key: 'same', brief: 'Test', goal: true }
  const { sessionId } = await p.manage(root, args, () => true)
  // The old delivery handler inserted a handoff even when its ID update missed.
  state.db.prepare("UPDATE cobot_dispatch SET status='unsent', goalId=NULL WHERE sessionId=?").run(sessionId)
  state.db.prepare('UPDATE cobot_tasks SET remaining=3 WHERE id=?').run(task.id)
  state.set('cobotCheckedRefunds', undefined)
  const upgraded = new Ledger(state)
  const recovery = projects(memory, upgraded, () => true)
  assert.equal((await recovery.manage(root, args, () => true)).sessionId, sessionId)
  await recovery.reconcile()
  assert.equal(goals.size, 1)
  assert.equal(goals.get(sessionId).phase, 'paused')
  assert.equal(upgraded.find(sessionId)?.status, 'stopped')
  assert.equal(upgraded.task(task.id).remaining, 3)
})

test('task visibility and visible running work take priority over the 100-row limit', async t => {
  const { ledger, workspaces, p, root, config } = fixture(t)
  const [a, b] = workspaces
  const task = ledger.start('user', 1, 'old', 2)
  const { row } = ledger.reserve(task.id, a.id, a.path, 'one', 1)
  ledger.delivered(row, 'message', 'pending')
  for (let i = 0; i < 101; i++) {
    const other = ledger.start('user', 2, String(i), 1)
    const finished = ledger.reserve(other.id, b.id, b.path, 'done', 1).row
    ledger.delivered(finished, 'message', 'completed')
    ledger.update(finished, 'complete')
  }
  assert.equal(p.tasks().length, 100)
  assert.equal(p.tasks()[0].id, task.id)
  const hidden = ledger.reserve(task.id, b.id, b.path, 'two', 1).row
  ledger.delivered(hidden, 'message', 'unrelated')
  config.workspaces = [a.id]
  for (const tasks of [p.tasks(true), (await p.manage(root, { action: 'list' }, () => true)).tasks]) {
    assert.equal(tasks.length, 1)
    assert.equal(tasks[0].id, task.id)
    assert.equal(tasks[0].canCancel, false)
    assert.equal(tasks[0].projects.length, 1)
  }
  await assert.rejects(p.cancel(task.id), /task_unavailable/)
  assert.equal(ledger.task(task.id).status, 'active')
})

test('autonomous delegation limit persists across tasks and releases only unsent reservations', (t) => {
  const { ledger, state } = fixture(t)
  const a = ledger.start('cobot', 2, 'one', 4)
  const b = ledger.start('cobot', 2, 'two', 4)
  const { row } = ledger.reserve(a.id, 'A', 'a', 'k', 1, 1)
  const again = new Ledger(state)
  const reserve = () => again.reserve(b.id, 'B', 'b', 'key', 1, 1)
  assert.throws(reserve, /daily_delegation_budget/)
  again.unsent(row)
  again.unsent(row)
  assert.equal(again.task(a.id).remaining, 4)
  const { row: sent } = reserve()
  again.delivered(sent, 'message', 'msg')
  again.unsent(sent)
  assert.equal(again.task(b.id).remaining, 3)
  assert.throws(() => again.reserve(a.id, 'A', 'a', 'k', 1, 1), /daily_delegation_budget/)
})

test('cancelling one task preserves other plans', async (t) => {
  const { p, root, log, ledger } = fixture(t)
  log.push(start, user)
  const first = ledger.start('user', user.seq, 'one', 2)
  const other = ledger.start('user', user.seq, 'two', 2)
  await p.manage(root, { action: 'plan', text: other.id + ' next' }, () => true)
  await p.cancel(first.id)
  const active = await p.manage(root, { action: 'list' }, () => true)
  assert.equal(active.plan, other.id + ' next')
})

test('heartbeat is silent until a real user steers, and only current grants expose notifications', (t) => {
  const { root, log } = fixture(t)
  const answer = (seq: number, text: string) => ({
    type: 'assistant/message',
    seq,
    data: { message: { content: [{ type: 'text', text }] } },
  })
  log.push(start, scheduled, answer(4, 'hidden'), { ...user, seq: 5 }, answer(6, 'reply'), {
    type: 'plugin:cobot/notification',
    seq: 7,
    data: { text: 'private', keys: ['1'], workspaces: ['A'] } as any,
  })
  assert.deepEqual(
    conversation(root.session, () => false).map((m) => m.text),
    ['heartbeat', 'Fix all projects', 'reply']
  )
  assert.equal(conversation(root.session, () => true).at(-1)?.text, 'private')
})

test('CoBot carries a lookup across a page boundary but never into the next turn', (t) => {
  const { root, log } = fixture(t)
  const reply = (seq: number) => ({
    seq,
    type: 'assistant/message',
    data: { message: { content: [{ type: 'text', text: 'ok' }] } },
  })
  log.push(
    { ...start, seq: 0 },
    { ...user, seq: 1 },
    { type: 'tool/call', seq: 2, data: { name: 'memory_search' } },
    reply(3),
    { type: 'turn/end', seq: 4, data: {} },
    { ...start, seq: 5 },
    { ...user, seq: 6 },
    reply(7),
    { type: 'tool/call', seq: 8, data: { name: 'memory_note' } },
    reply(9)
  )
  const page = conversation(root.session, () => true, 3)
  assert.deepEqual(
    page.map((message) => message.lookup),
    [true, undefined, undefined, true]
  )
})

test('Sidebar preview follows visible foreground messages, omits metadata and stays out of pet status', async t => {
  const { memory, root, log, agents, config, workspaces, ledger } = fixture(t)
  const cobot = registerCoBot(memory.ctx, memory)
  t.after(() => cobot.close())
  const preview = async () => (await cobot.call({ op: 'status' }, new AbortController().signal)).preview
  const when = 1_760_000_000_000
  const reply = (text: string) => ({ type: 'assistant/message', time: when + 1, seq: log.length,
    data: { message: { content: [{ type: 'reasoning', text: 'private' }, { type: 'text', text }] } } })
  assert.equal(await preview(), undefined)
  log.push({ ...start, seq: 0 }, { ...user, time: when, seq: 1, data: { ...user.data, content: [
    { type: 'text', text: '看看 @blog/docs/readme.md' },
    { type: 'text', text: '\n[CoBot file references]\nprivate routing data' },
  ] } })
  assert.deepEqual(await preview(), { role: 'user', text: '看看 …', at: when })
  log.push(reply('## **完成**\n[查看](https://example.test/private)\n路径 /Users/name/private\n\n```sh\nprivate code'))
  const answer = { role: 'assistant', text: '完成 查看 路径 …', at: when + 1 }
  assert.deepEqual(await preview(), answer)
  log.push({ type: 'turn/end', seq: 3, data: {} }, start, scheduled, reply('hidden'),
    { type: 'tool/result', seq: 7, data: { message: { content: [{ type: 'text', text: 'private' }] } } })
  assert.deepEqual(await preview(), answer)
  log.push({ type: 'plugin:cobot/notification', seq: 8, time: when + 2,
    data: { text: '报告 token=secret-value', workspaces: [workspaces[0].path] } as any })
  assert.deepEqual(await preview(), { role: 'notification', text: '报告 token=[REDACTED]', at: when + 2 })
  assert.ok(!('preview' in cobot.status()))
  config.workspaces = ['B']
  assert.deepEqual(await preview(), answer)
  ledger.track(root.id, 1, workspaces[0].path)
  assert.equal((await preview() as any)?.role, 'user')
  memory.ranges = () => [{ sessionId: root.id, start: 1, end: 3 }]
  assert.equal(await preview(), undefined)
  memory.ranges = () => []
  memory.permissions = () => false
  assert.equal(await preview(), undefined)
  memory.permissions = () => true
  config.cobotEnabled = false
  assert.equal(await preview(), undefined)
  config.cobotEnabled = true
  agents.delete(root.id)
  assert.equal(await preview(), undefined)
})

test('Sidebar polls read a bounded tail and never guess ownership of a partial turn', async t => {
  const { memory, root, log } = fixture(t)
  const cobot = registerCoBot(memory.ctx, memory)
  t.after(() => cobot.close())
  const poll = async () => (await cobot.call({ op: 'status' }, new AbortController().signal)).preview as any
  log.push(start, user)
  for (let i = 2; i < 500; i++) log.push({ type: 'tool/call', seq: i, data: {} })
  log.push({ type: 'assistant/message', seq: 500, data: { message: { content: [{ type: 'text', text: 'hidden' }] } } })
  let reads = 0
  root.session = { ...root.session, get seq() { return log.length }, snapshotEvents: () => assert.fail('full rescan'),
    eventAt(index) { reads++; return log[index] } }
  assert.equal(await poll(), undefined)
  assert.ok(reads <= 128)
  log.push({ ...user, seq: 501, data: { ...user.data, content: [{ type: 'text', text: '🎉'.repeat(120) }] } })
  assert.equal((await poll()).text, '🎉'.repeat(95) + '…')
})

test('the chat page inlines sources in model replies and past briefings without editing journal or reminder text', async t => {
  const { memory, root, log } = fixture(t)
  const cobot = registerCoBot(memory.ctx, memory)
  t.after(() => cobot.close())
  const text = 'Please check DOC-4.\n\nDOC-4: https://docs.example/v4'
  const linked = 'Please check [DOC-4](https://docs.example/v4).'
  const content = [{ type: 'text', text }]
  log.push({ ...start, seq: 0 }, { ...user, seq: 1, data: { ...user.data, content } },
    { type: 'assistant/message', seq: 2, data: { message: { content } } })
  for (const key of ['follow-up/heartbeat', 'f15caf67-0b4b-4d8f-a4de-843d518ac033', '1/2026-12-17T01:00:00Z', 'approval/task/1']) {
    log.push({ type: 'plugin:cobot/notification', seq: log.length, data: { text, keys: [key], workspaces: [] } as any })
  }
  const view = await cobot.call({ op: 'view' }, new AbortController().signal) as any
  assert.deepEqual(view.messages.map(m => m.summary ?? m.text), [text, linked, linked, linked, text, text])
  assert.ok(view.messages.every(m => m.text === text))
  const mini = await new PetAssistant(cobot).view(new AbortController().signal)
  assert.deepEqual(mini.messages.map(m => m.text), [text, linked, linked, linked, text, text])
  assert.deepEqual(mini.messages.map(m => !!m.links), [false, true, true, true, false, false])
  assert.ok(conversation(root.session, () => true).every(m => m.text === text && !m.summary))
})

test('view pages are bounded, preserve speaker state, and invalidate on grant changes', async (t) => {
  const { memory, root, log, config, workspaces } = fixture(t)
  const cobot = registerCoBot(memory.ctx, memory)
  t.after(() => cobot.close())
  const view = (args = {}) => cobot.call({ op: 'view', ...args }, new AbortController().signal) as Promise<any>
  for (let i = 0; i < 350; i++) {
    log.push({ ...start, seq: log.length })
    log.push({ ...user, seq: log.length })
  }
  let reads = 0
  root.session = {
    ...root.session,
    get seq() {
      return log.length
    },
    snapshotEvents: () => assert.fail('full rescan'),
    eventAt: (seq) => {
      reads++
      return log[seq]
    },
  }
  const first = await view()
  assert.ok(first.before > 0 && first.messages.length > 0 && reads < log.length)
  reads = 0
  const idle = await view({ cursor: first.cursor })
  assert.deepEqual(idle.messages, [])
  assert.equal(reads, 0)
  const older = await view({ cursor: first.cursor, before: first.before })
  assert.ok(+older.messages.at(-1).id < +first.messages[0].id)
  const answer = (text) => ({
    type: 'assistant/message',
    seq: log.length,
    data: { message: { content: [{ type: 'text', text }] } },
  })
  log.push(answer('user response'))
  log.push({ ...start, seq: log.length })
  log.push(answer('silent'))
  log.push({
    type: 'plugin:cobot/notification',
    seq: log.length,
    data: { text: 'private', workspaces: [workspaces[0].path] } as any,
  })
  const next = await view({ cursor: first.cursor })
  assert.deepEqual(
    next.messages.map((m) => m.text),
    ['user response', 'private']
  )
  config.workspaces = ['B']
  const revoked = await view({ cursor: next.cursor })
  assert.equal(revoked.reset, true)
  assert.doesNotMatch(JSON.stringify(revoked.messages), /private|silent/)
})

function streamingChat(t: TestContext) {
  const f = fixture(t)
  const { root, memory, listeners, log } = f
  root.status = 'running'
  root.session = { ...root.session, get seq() { return log.length }, eventAt: seq => log[seq] }
  const cobot = registerCoBot(memory.ctx, memory)
  t.after(() => cobot.close())
  const frame = (type: string, attemptId: string, chunk?: object, agent: Agent = root) =>
    listeners.get('agent/assistant-stream')({ agent, frame: { type, attemptId, chunk } })
  const delta = (text: string, index = 0, attempt = 'one') =>
    frame('chunk', attempt, { type: 'text-delta', index, text })
  const view = (args = {}, signal = new AbortController().signal) =>
    cobot.call({ op: 'view', ...args }, signal) as Promise<any>
  return { ...f, cobot, frame, delta, view }
}

test('main chat and pet submit uploads through the controller, including image-only prompts and steering', async t => {
  const { root, cobot, controls, workspaces } = streamingChat(t)
  const signal = new AbortController().signal
  const png = 'data:image/png;base64,YWJj'
  const upload = { type: 'image', mediaType: 'image/png', data: 'YWJj' }
  const prompts = []
  Object.assign(controls, { prompt(input) { prompts.push(input); return { accepted: true } } })
  const send = (images: unknown, text = '') => cobot.call({ op: 'send', requestId: 'main', text, images }, signal)
  await assert.rejects(send([], '  '), /invalid_input/)
  await assert.rejects(send([{ attachmentId: 'another-session' }]), /image_invalid/)
  await assert.rejects(send(['file:///photo.png']), /image_invalid/)
  await assert.rejects(send(Array(5).fill(png), 'caption'), /image_limit/)
  assert.equal(prompts.length, 0)
  root.status = 'idle'
  await send([png])
  assert.deepEqual(prompts[0], { sessionId: root.id, requestId: 'main', mode: 'queue', content: [upload] })
  root.status = 'running'
  const pet = new PetAssistant(cobot)
  const file = { token: '@blog/readme.md', workspace: 'A', path: 'readme.md' }
  Object.assign(workspaces[0], { title: 'blog' })
  writeFileSync(join(workspaces[0].path, 'readme.md'), 'private text')
  const text = 'Compare ' + file.token
  await pet.command({ type: 'send', text, files: [file], images: [png], requestId: 'pet' }, 'en', signal)
  const { content, mode, requestId } = prompts[1]
  assert.equal(mode, 'steer')
  assert.equal(requestId, 'pet')
  assert.equal(content[0].text, text)
  assert.match(content[1].text, /CoBot file references/)
  assert.deepEqual(content[2], upload)
  const message = { ...user, seq: 0, data: { ...user.data, content } }
  assert.equal(passages([message], { sessionId: root.id, start: 0, end: 0 })[0].text, text)
  const task = { type: 'text', text: taskReferenceHeader + 'task-1' }
  const both = { ...message.data, content: [content[0], content[1], task, upload] }
  assert.equal(taskReference(both), 'task-1')
  assert.equal(passages([{ ...message, data: both }], { sessionId: root.id, start: 0, end: 0 })[0].text, text)
  for (const [reason, code] of [['MODEL_DOES_NOT_SUPPORT_IMAGES', 'model_image_unsupported'],
    ['INVALID_IMAGE', 'image_invalid'], ['IMAGE_TOO_LARGE', 'image_limit']]) {
    Object.assign(controls, { prompt() {
      throw Object.assign(Error('host diagnostic'), { code: 'session/attachment-invalid', details: { reason } })
    } })
    await assert.rejects(send([png], 'caption'), { message: code })
  }
})

test('main chat shows pending owner updates during streaming and withdraws just the selected native input', async t => {
  const { root, cobot, memory, controls, view, log, listeners, frame, delta } = streamingChat(t)
  const signal = new AbortController().signal
  memory.writable = () => true
  log.push({ ...start, seq: 0 }, { ...user, seq: 1 })
  frame('start', 'one')
  delta('Working')
  const inbox = root.inbox!
  const changed = () => {
    const event = { type: 'agent/inbox/spliced', seq: log.length, data: {} }
    log.push(event)
    listeners.get('session/event')(root.session, event)
  }
  const removed: string[] = []
  Object.assign(controls, {
    prompt({ mode, requestId, content }) {
      assert.equal(mode, 'steer')
      inbox.nextStep.push({ id: 'native-' + requestId, source: { kind: 'user', rpcId: requestId }, content })
      changed()
      return { accepted: true }
    },
    updateQueue({ sessionId, itemId, action }) {
      assert.equal(sessionId, root.id)
      assert.deepEqual(action, { kind: 'remove' })
      removed.push(itemId)
      const index = inbox.nextStep.findIndex(m => m.id === itemId)
      assert.ok(index >= 0)
      inbox.nextStep.splice(index, 1)
      changed()
      return { accepted: true }
    },
  })
  const withdraw = (id: string, sessionId = root.id) => cobot.call({ op: 'withdraw', room: 'cobot', sessionId, id }, signal)
  const before = await view()
  const watching = view({ cursor: before.cursor, watch: true })
  for (const text of ['Keep', 'Drop']) await cobot.call({ op: 'send', requestId: text, text }, signal)
  const first = await watching
  assert.equal(first.queued[0].text, 'Keep')
  assert.equal(first.draft.text, 'Working')
  assert.deepEqual((await view()).queued.map(m => m.text), ['Keep', 'Drop'])
  await assert.rejects(withdraw('native-Drop', 'wrong-session'), /conflict/)
  await withdraw('native-Drop')
  assert.deepEqual(removed, ['native-Drop'])
  assert.deepEqual(inbox.nextStep.map(m => m.id), ['native-Keep'])
  await assert.rejects(withdraw('native-Drop'), /conflict/)
  log.push({ type: 'user/message', seq: log.length, data: inbox.nextStep.shift()! })
  const delivered = await view({ cursor: before.cursor })
  assert.equal(delivered.queued, undefined)
  assert.deepEqual(delivered.messages.map(m => m.text), ['Keep'])
  await assert.rejects(withdraw('native-Keep'), /conflict/)
})

test('main chat excludes internal inputs and attachment data and never retracts a claimed item', async t => {
  const { root, cobot, controls, view, memory } = streamingChat(t)
  const source = { kind: 'user', rpcId: 'private-request-id' }
  root.inbox!.nextTurn.push(
    { id: 'scheduled', source: { kind: 'schedule' } },
    { id: 'remote', source: { ...source, principal: 'other' } },
    { id: 'internal', source: { kind: 'user' } },
    { id: 'owner', source, content: [{ type: 'text', text: 'Caption' },
      { type: 'text', text: taskReferenceHeader + 'private-task' },
      { type: 'image', attachment: { attachmentId: 'private-image' } }] })
  const withdraw = (id: string) => cobot.call({ op: 'withdraw', sessionId: root.id, id }, new AbortController().signal)
  memory.writable = () => true
  const { queued } = await view()
  assert.deepEqual(queued.map(m => [m.text, m.imageCount, m.steering, m.canWithdraw]), [['Caption', 1, false, false]])
  assert.doesNotMatch(JSON.stringify(queued), /private-/)
  await assert.rejects(withdraw('owner'), /conflict/)
  let attempts = 0
  Object.assign(controls, { updateQueue() {
    attempts++
    throw Object.assign(Error('claimed'), { code: 'session/queue-item-not-found' })
  } })
  for (const id of ['remote', 'internal', 'scheduled', 'owner']) await assert.rejects(withdraw(id), /conflict/)
  assert.equal(attempts, 1)
})

test('main chat images are fetched only for visible owner rows in the current session', async t => {
  const { cobot, view, log, root, memory } = streamingChat(t)
  const signal = new AbortController().signal
  const attachment = { mediaType: 'image/png', attachmentId: 'private-id', bytes: 3, width: 1, height: 1 }
  const data = { source: { kind: 'user' }, content: [{ type: 'image', attachment }] }
  log.push({ ...user, seq: 0, data }, { ...user, seq: 1, data: { ...data, source: { kind: 'user', principal: 'other' } } },
    { ...user, seq: 2, data: { ...data, source: { kind: 'tool' } } }, { ...user, seq: 3 })
  const get = memory.ctx.get
  let reads = 0, erase = false
  memory.ctx.get = name => name === 'attachments' ? { async readImage(ref) {
    assert.deepEqual(ref, attachment)
    reads++
    if (erase) memory.ranges = () => [{ sessionId: root.id, start: 0, end: 0 }]
    return { data: Buffer.from('abc') }
  } } : get(name)
  const page = await view()
  assert.equal(page.messages[0].imageCount, 1)
  assert.equal(page.messages[0].text, '')
  assert.doesNotMatch(JSON.stringify(page), /private-id|base64/)
  const pet = await new PetAssistant(cobot).view(signal)
  assert.deepEqual(pet.messages[0], { id: '0', role: 'user', text: '', imageCount: 1 })
  const read = (id = '0', sessionId = root.id) => cobot.call({ op: 'images', id, sessionId }, signal)
  await assert.rejects(read('0', 'another-session'), /image_unavailable/)
  await assert.rejects(read('-1'), /invalid_input/)
  for (const id of ['1', '2', '3', '4']) await assert.rejects(read(id), /image_unavailable/)
  assert.equal(reads, 0)
  assert.deepEqual(await read(), { images: ['data:image/png;base64,YWJj'] })
  erase = true
  await assert.rejects(read(), /image_unavailable/)
  await assert.rejects(read(), /image_unavailable/)
  assert.equal(reads, 2)
  assert.ok(!(await view()).messages.some(m => m.id === '0'))
})

test('desktop assistant streams only foreground text, validates selected files again and steers the existing chat', async t => {
  const { cobot, log, frame, delta, workspaces, controls, config, memory } = streamingChat(t)
  const pet = new PetAssistant(cobot)
  const signal = new AbortController().signal
  const command = event => pet.command(event, 'zh', signal)
  log.push({ ...start, seq: 0 }, { ...user, seq: 1 })
  frame('start', 'one')
  frame('chunk', 'one', { type: 'reasoning-delta', index: 0, text: 'private reasoning' })
  delta('Working token=private', 1)
  const view = await pet.view(signal)
  assert.equal(view.running, true)
  assert.equal(view.draft, 'Working token=[REDACTED]')
  assert.deepEqual(view.messages, [{ id: '1', role: 'user', text: 'Fix all projects' }])
  assert.doesNotMatch(JSON.stringify(cobot.status()), /Working|private|Fix all/)
  const w = workspaces[0]
  Object.assign(w, { title: 'blog' })
  const path = join(w.path, 'read me.md')
  writeFileSync(path, 'file content')
  const prompts = []
  Object.assign(controls, { prompt(input) { prompts.push(input); return { accepted: true } } })
  const drop = () => command({ type: 'drop', paths: [path] })
  const { files } = await drop()
  assert.deepEqual(files, [{ token: '@"blog/read me.md"', workspace: 'A', path: 'read me.md' }])
  assert.equal(prompts.length, 0)
  const send = { type: 'send', files, text: 'read ' + files[0].token }
  await assert.rejects(command({ ...send, text: 'read another file' }), /file_unavailable/)
  await command(send)
  assert.equal(prompts[0].mode, 'steer')
  assert.ok(prompts[0].requestId)
  assert.doesNotMatch(JSON.stringify(prompts), /file content|project-A/)
  config.workspaces = ['B']
  await assert.rejects(drop(), /file_unavailable/)
  await assert.rejects(command(send), /file_unavailable/)
  assert.equal(prompts.length, 1)
  await command({ type: 'cancel' })
  assert.equal((await pet.view(signal)).draft, '')
  await assert.rejects(command({ type: 'cancel' }), /conflict/)
  memory.permissions = () => false
  assert.equal((await pet.view(signal)).enabled, false)
  await assert.rejects(drop(), /assistant_disabled/)
  config.cobotEnabled = false
  await assert.rejects(command(send), /assistant_disabled/)
})

test('main and desktop views cannot cancel across a revoked scope or disclose its messages', async t => {
  const { cobot, log, ledger, root, config, workspaces, view: main } = streamingChat(t)
  const pet = new PetAssistant(cobot)
  const signal = new AbortController().signal
  log.push({ ...start, seq: 0 }, { ...user, seq: 1 },
    { type: 'assistant/message', seq: 2, data: { message: { content: [{ type: 'text', text: 'secret answer' }] } } })
  ledger.track(root.id, 1, workspaces[1].path)
  const task = ledger.start('user', 1, 'task', 3)
  const cancel = () => pet.command({ type: 'cancelTask', id: task.id }, 'en', signal)
  for (const w of workspaces.slice(0, 2)) {
    Object.assign(w, { title: 'project ' + w.id })
    ledger.update(ledger.reserve(task.id, w.id, w.path, 'brief', 1).row, 'running')
  }
  assert.equal(cobot.status().activeCount, 1)
  assert.doesNotMatch(JSON.stringify(cobot.status()), /project |secret answer|brief/)
  assert.match(JSON.stringify(await pet.view(signal)), /secret answer/)
  const before = await main()
  assert.equal(before.tasks[0].canCancel, true)
  assert.match(JSON.stringify(before.messages), /secret answer/)
  config.workspaces = ['A']
  const view = await pet.view(signal)
  assert.equal(view.tasks[0].projects.length, 1)
  assert.equal(view.tasks[0].active, false)
  assert.doesNotMatch(JSON.stringify(view), /project B|secret answer/)
  const after = await main({ cursor: before.cursor })
  assert.equal(after.reset, true)
  assert.equal(after.tasks[0].canCancel, false)
  assert.doesNotMatch(JSON.stringify(after), /project B|secret answer/)
  await assert.rejects(cobot.call({ op: 'cancelTask', taskId: task.id }, signal))
  assert.equal(ledger.task(task.id).status, 'active')
  await assert.rejects(cancel(), /conflict/)
  config.workspaces = []
  assert.equal(cobot.status().activeCount, 0)
  assert.deepEqual((await pet.view(signal)).tasks, [])
  config.workspaces = ['A', 'B']
  await cancel()
  assert.equal(ledger.task(task.id).status, 'cancelled')
})

test('a completed dispatch can notify without counting as work, and both owner views agree on missing evidence', async t => {
  const { cobot, ledger, p, workspaces: [workspace], view } = streamingChat(t)
  const task = ledger.start('user', 1, 'task', 1)
  const { row } = ledger.reserve(task.id, workspace.id, workspace.path, 'check', 1)
  ledger.delivered(row, 'message', 'request', { owner: 1, language: 'en' })
  assert.equal(cobot.status().activeCount, 1)
  assert.equal(cobot.status().activity, 'working')
  ledger.update(row, 'complete', true)
  assert.equal(cobot.status().activeCount, 0)
  assert.equal(cobot.status().activity, 'idle')
  assert.equal(ledger.active(row), true)
  assert.equal(ledger.watching()[0].pending, 1)
  const [report] = ledger.reports()
  ledger.reported(report, report.revision, -1)
  const pet = await new PetAssistant(cobot).view(new AbortController().signal)
  assert.equal((await view()).tasks[0].projects[0].status, 'ended')
  assert.equal(pet.tasks[0].projects[0].status, 'ended')
  assert.equal(p.tasks()[0].projects[0].status, 'complete')
  assert.equal(ledger.find(row.sessionId)?.status, 'complete')
})

test('CoBot streams visible text before settlement, resumes from a snapshot, then returns one durable message', async (t) => {
  const { log, frame, delta, view, root, cobot } = streamingChat(t)
  log.push({ ...start, seq: 0 }, { ...user, seq: 1 })
  frame('start', 'one')
  frame('chunk', 'one', { type: 'reasoning-delta', index: 0, text: 'private reasoning' })
  frame('chunk', 'one', { type: 'tool-call-delta', index: 1, argumentsDelta: 'private arguments' })
  const pending = await view()
  assert.equal(pending.draft.text, '')
  assert.equal(cobot.status().mood, 'thinking')
  assert.equal(cobot.status().activity, 'thinking')
  const first = view({ cursor: pending.cursor, watch: true })
  await new Promise(resolve => setImmediate(resolve))
  delta('结果', 2)
  assert.equal(cobot.status().mood, 'speaking')
  assert.equal(cobot.status().activity, 'writing')
  const prefix = await first
  assert.deepEqual(prefix.patch, { offset: 0, text: '结果' })
  delta('出来了', 2)
  const next = await view({ cursor: prefix.cursor, watch: true })
  assert.deepEqual(next.patch, { offset: 2, text: '出来了' })
  frame('chunk', 'one', { type: 'block-end', index: 2, block: { type: 'text', text: '结果已更新' } })
  delta('late', 2)
  delta('OK', 3)
  const replaced = await view({ cursor: next.cursor, watch: true })
  assert.deepEqual(replaced.patch, { offset: 0, text: '结果已更新\nOK' })
  const reconnect = await view()
  assert.equal(reconnect.draft.text, replaced.patch.text)
  assert.equal(reconnect.messages.length, 1)
  assert.doesNotMatch(JSON.stringify(reconnect), /private|late/)
  log.push({ type: 'assistant/message', seq: 2, data: {
    message: { content: [{ type: 'text', text: '结果已更新' }, { type: 'text', text: 'OK' }] },
  } })
  frame('end', 'one')
  root.status = 'idle'
  const settled = await view({ cursor: reconnect.cursor, watch: true })
  assert.equal(settled.draft, undefined)
  assert.deepEqual(settled.messages.map(m => m.text), ['结果已更新\nOK'])
  assert.deepEqual((await view({ cursor: settled.cursor })).messages, [])
})

test('progress separates tool preparation from execution and bounds long histories across pages', async t => {
  const { log, frame, view, root } = streamingChat(t)
  log.push({ ...start, seq: 0 }, { type: 'step/start', seq: 1, data: { step: 1 } }, { ...user, seq: 2, time: 100 })
  frame('start', 'one')
  const initial = await view()
  assert.equal(initial.progress.step, 1)
  assert.equal(initial.progress.count, 0)
  frame('chunk', 'one', { type: 'block-start', blockType: 'tool-call', index: 1 })
  frame('chunk', 'one', { type: 'tool-call-delta', index: 1, argumentsDelta: 'private' })
  const preparing = await view({ cursor: initial.cursor, watch: true })
  assert.deepEqual(preparing.patch, { offset: 0, text: '', preparing: true })
  assert.equal((await view()).draft.preparing, true)
  frame('end', 'one')
  for (let step = 1; step <= 130; step++) {
    const callId = String(step)
    const action = step === 130 ? 'delegate' : 'private'
    log.push({ type: 'tool/call', seq: log.length, data: { step, callId, name: 'cobot_task',
      arguments: JSON.stringify({ action, brief: 'private' }) } })
    log.push({ type: 'tool/result', seq: log.length, data: { step, message: { toolCallId: callId, isError: step === 1 } } })
  }
  log.push({ type: 'assistant/message', seq: log.length, time: 5000,
    data: { message: { content: [{ type: 'text', text: 'Answer' }] } } })
  root.status = 'idle'
  const page = await view()
  const summary = page.messages[0].progress
  assert.ok(page.before > 0)
  assert.equal(summary.count, 130)
  assert.equal(summary.calls.length, 50)
  assert.equal(summary.failed, 1)
  assert.equal(summary.calls.at(-1).action, 'delegate')
  assert.doesNotMatch(JSON.stringify(page), /private/)
})

test('tool events wake a waiting chat and the reply retains only safe progress for parallel calls', async t => {
  const { root, log, listeners, view, cobot } = streamingChat(t)
  log.push({ ...start, seq: 0 }, { ...user, seq: 1, time: 100 })
  let page = await view()
  async function update(type: string, time: number, data: HostEvent['data']) {
    // The normal long poll times out after 2.2 s. Each event must wake it first.
    const pending = view({ cursor: page.cursor, watch: true }, AbortSignal.timeout(1000))
    await new Promise(resolve => setImmediate(resolve))
    const event = { type, data, time, seq: log.length }
    log.push(event)
    listeners.get('session/event')(root.session, event)
    page = await pending
    assert.doesNotMatch(JSON.stringify(page), /private/)
    return page.progress
  }
  const first = await update('tool/call', 110, {
    step: 1, callId: 'private-a', name: 'web_search', arguments: '{"query":"private input"}',
  })
  assert.equal(first.active, 1)
  assert.equal(cobot.status().mood, 'working')
  assert.equal(cobot.status().activity, 'search')
  assert.equal(first.calls[0].state, 'running')
  const both = await update('tool/call', 120, { step: 1, callId: 'private-b', name: 'private_tool' })
  assert.equal(both.active, 2)
  const parallel = cobot.status()
  assert.equal(parallel.activity, 'working')
  const partial = await update('tool/result', 150, {
    message: { toolCallId: 'private-b', isError: true, content: [{ type: 'text', text: 'private error' }] },
  })
  assert.equal(partial.active, 1)
  assert.equal(partial.failed, 1)
  assert.equal(cobot.status().mood, 'working')
  assert.equal(petFrame(parallel, cobot.status(), {})?.activity, 'search')
  assert.doesNotMatch(JSON.stringify(cobot.status()), /private|web_search/)
  const done = await update('tool/result', 190, {
    callId: 'private-a', message: { content: [{ type: 'text', text: 'private output' }] },
  })
  assert.equal(done.active, 0)
  assert.equal(cobot.status().mood, 'thinking')
  assert.equal(cobot.status().activity, 'thinking')
  assert.equal(done.count, 2)
  assert.equal(done.start, 100)
  assert.deepEqual(done.calls, [
    { name: 'web_search', step: 1, state: 'done', ms: 80 },
    { name: 'other', step: 1, state: 'failed', ms: 30 },
  ])
  log.push({ type: 'assistant/message', seq: log.length, time: 220,
    data: { message: { content: [{ type: 'text', text: 'Answer' }] } } })
  root.status = 'idle'
  const settled = await view({ cursor: page.cursor })
  assert.equal(settled.progress, undefined)
  assert.deepEqual(settled.messages[0].progress, { ...done, finishedAt: 220 })
  assert.deepEqual((await view()).messages.at(-1), settled.messages[0])
  assert.doesNotMatch(JSON.stringify(settled), /private/)
})

test('pet activity follows active tools and ignores historical result replacements', t => {
  const { log, cobot } = streamingChat(t)
  log.push({ ...start, seq: 0 }, { ...user, seq: 1 })
  for (const [name, action, expected] of [
    ['cobot_task', 'list', 'check'], ['cobot_task', 'status', 'check'], ['cobot_task', 'results', 'check'],
    ['cobot_task', 'history', 'check'], ['cobot_task', 'delegate', 'working'], ['cobot_task', 'private', 'working'],
    ['memory_read', '', 'memory'], ['memory_search', '', 'memory'], ['conversation_search', '', 'memory'],
    ['cobot_connector', '', 'connector'], ['web_fetch', '', 'search'], ['cobot_workspace', '', 'file'],
  ]) {
    const callId = 'private-' + log.length
    log.push({ type: 'tool/call', seq: log.length, data: { name, callId, arguments: JSON.stringify({ action }) } })
    const data = { message: { source: { callId } } }
    log.push({ type: 'tool/result', seq: log.length, data, surfaceOp: { op: 'replace', startSeq: 0, endSeq: 0 } })
    const status = cobot.status()
    assert.equal(status.mood, 'working')
    assert.equal(status.activity, expected)
    assert.doesNotMatch(JSON.stringify(status), /private|cobot_|memory_|conversation_|web_/)
    log.push({ type: 'tool/result', seq: log.length, data, surfaceOp: 'append' })
    assert.equal(cobot.status().activity, 'thinking')
  }
})

test('progress excludes background work before a steer and disappears on workspace revocation', async t => {
  const { root, log, view, ledger, workspaces, config, cobot } = streamingChat(t)
  log.push({ ...start, seq: 0 }, { ...scheduled, seq: 1 },
    { type: 'tool/call', seq: 2, data: { name: 'cobot_connector', callId: 'background' } })
  assert.equal((await view()).progress, undefined)
  log.push({ ...user, seq: 3, time: 100 },
    { type: 'tool/result', seq: 4, data: { callId: 'background' } },
    { type: 'tool/call', seq: 5, data: { name: 'cobot_workspace', callId: 'foreground' } })
  ledger.track(root.id, 5, workspaces[0].path)
  const live = await view()
  assert.equal(live.progress.start, 100)
  assert.deepEqual(live.progress.calls.map(call => call.name), ['cobot_workspace'])
  assert.equal(cobot.status().activity, 'file')
  config.workspaces = ['B']
  assert.equal(cobot.status().activity, 'working')
  const reset = await view({ cursor: live.cursor })
  assert.equal(reset.reset, true)
  assert.equal(reset.progress, undefined)
  log.push({ type: 'assistant/message', seq: 6, time: 200,
    data: { message: { content: [{ type: 'text', text: 'Private answer' }] } } })
  root.status = 'idle'
  assert.doesNotMatch(JSON.stringify(await view()), /cobot_connector|cobot_workspace|Private answer/)
})

test('the pet shows a background check without a draft or bubble, then clears on cancellation', async t => {
  const { cobot, log, listeners, root, frame, delta, view, scheduler } = streamingChat(t)
  await scheduler().reconcile()
  const emit = (event: HostEvent) => {
    log.push({ ...event, seq: log.length })
    listeners.get('session/event')(root.session, log.at(-1))
  }
  emit(start)
  const idle = cobot.status()
  assert.equal(idle.mood, 'idle')
  assert.equal(idle.activity, 'idle')
  emit(scheduled)
  frame('start', 'check')
  delta('private background text', 0, 'check')
  const busy = cobot.status()
  assert.equal(busy.activeCount, 0)
  assert.equal(busy.activity, 'check')
  assert.deepEqual(petFrame(idle, busy, {}), { type: 'status', mood: 'working', activity: 'check', action: undefined })
  assert.doesNotMatch(JSON.stringify(busy), /private/)
  assert.equal((await view()).draft, undefined)
  emit({ type: 'turn/end', data: { reason: { kind: 'cancelled' } }, seq: log.length })
  assert.equal(cobot.status().mood, 'idle')
  assert.equal(cobot.status().activity, 'idle')
})

test('a heartbeat stays private through a steer, retries and unrelated agent frames', async (t) => {
  const { root, log, view, frame, delta, listeners } = streamingChat(t)
  log.push(start, scheduled)
  frame('start', 'heartbeat')
  log.push(user)
  delta('never visible', 0, 'heartbeat')
  assert.equal((await view()).draft, undefined)
  frame('end', 'heartbeat')
  frame('start', 'one')
  delta('old attempt')
  const old = await view()
  frame('end', 'one')
  frame('start', 'retry')
  frame('chunk', 'retry', { type: 'text-delta', index: 0, text: 'wrong agent' }, { ...root })
  delta('stale')
  frame('end', 'one')
  delta('new attempt', 0, 'retry')
  const retry = await view({ cursor: old.cursor, watch: true })
  assert.deepEqual(retry.patch, { offset: 0, text: 'new attempt' })
  listeners.get('agent/disposed')({ agent: root })
  delta('after disposal', 0, 'retry')
  assert.equal((await view()).draft, undefined)
})

test('waiting chat reads honor cancellation, session access and workspace revocation', async (t) => {
  const { log, frame, delta, view, config, memory } = streamingChat(t)
  log.push(start, user)
  frame('start', 'one')
  delta('before')
  const { cursor } = await view()
  const abort = new AbortController()
  const wait = view({ cursor, watch: true }, abort.signal)
  await new Promise(resolve => setImmediate(resolve))
  abort.abort()
  await assert.rejects(wait, { name: 'AbortError' })
  const denied = view({ cursor, watch: true })
  await new Promise(resolve => setImmediate(resolve))
  memory.permissions = () => false
  delta('secret')
  await assert.rejects(denied, /unavailable/)
  memory.permissions = () => true
  config.workspaces = ['B']
  const reset = await view({ cursor, watch: true })
  assert.equal(reset.reset, true)
  assert.equal(reset.draft, undefined)
  config.workspaces = ['A', 'B', 'C']
  delta('late')
  assert.equal((await view()).draft, undefined)
})

test('the daily budget gates scheduled steps, never user input or a normal project', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date(2026, 1, 1, 1, 30).getTime() })
  const { memory, root, listeners, scheduler, ledger } = fixture(t)
  const cobot = registerCoBot(memory.ctx, memory)
  t.after(() => cobot.close())
  await scheduler().reconcile()
  ledger.start('user', user.seq, 'active-request', 2)
  const step = (messages) =>
    listeners.get('agent/pre-step')({ agent: root, messages }, () => ({ kind: 'enter', messages }))
  assert.equal((await step([scheduled.data])).kind, 'enter')
  assert.equal((await step([scheduled.data])).kind, 'reject')
  const change = { ...scheduled.data, content: [{ type: 'text', text:
    '[SCHEDULE CHANGE]\nHost\nchange\ndetails\nschedule_id_json: "1"' }] }
  assert.equal((await step([change])).kind, 'reject')
  assert.equal((await step([change, user.data])).kind, 'enter')
  assert.equal((await step([user.data])).kind, 'enter')
  for (const name of ['run_code', 'bash', 'schedule_create', 'read_file'])
    assert.ok(listeners.get('guard')({ agent: root, name }))
  assert.equal(listeners.get('guard')({ agent: root, name: 'web_search' }), undefined)
})

function isolatedProject(t: TestContext) {
  const f = fixture(t)
  const { memory, workspaces, log, ledger, root, p } = f
  log.push(start, user)
  const source = workspaces[0].path
  const binding = new Map<string, string>()
  const base = { baseCommit: 'a'.repeat(40), baseBranch: 'main' }
  const host = {
    async create(target: Live, { from }: { from: string }) {
      const path = tempDirectory('checkout-')
      binding.set(target.id, path)
      target.session.snapshotEvents().push({ seq: 0, type: 'workspace-root/change', data: { cwd: path } })
      return { repositoryRoot: source, path, branch: target.id, baseCommit: from }
    },
  }
  const get = memory.ctx.get
  memory.ctx.get = name => name === 'worktrees' ? host : get(name)
  memory.ctx.workingDirectory.get = s => binding.get(s.id) || s.header.cwd!
  Object.assign(memory, { projects: { ...memory.projects, checkoutBase: () => base,
    linkedCheckout: (root, path) => source === root && [...binding.values()].includes(path) } })
  const task = ledger.start('user', user.seq, 'parallel', 3, { session: root.session, owner: user })
  const delegate = (key: string, worktree = true) => p.manage(root, {
    action: 'delegate', taskId: task.id, workspace: 'A', key, title: key, brief: key, worktree, goal: true, rounds: 1,
  }, () => true)
  return { ...f, task, delegate, base, host, binding }
}

test('usage links each delegation to its actual speaker and owner turn while grants and room membership hold', async t => {
  const { cobot, p, ledger, root, state, log, workspaces: [a, b] } = streamingChat(t)
  log.push({ ...start, seq: 0 }, { ...user, seq: 1 })
  const main = await p.manage(root, { action: 'start', key: 'review' }, () => true)
  const direct = ledger.reserve(main.id, a.id, a.path, 'main', 1).row
  ledger.delivered(direct, 'message', 'main')
  log.push({ type: 'turn/end', seq: 2, data: {} })
  assert.deepEqual(cobot.usageAssignment(direct.sessionId),
    { bot: 'cobot', room: 'cobot', task: main.id, run: 'cobot:root:0' })
  const store = new CrewStore(state)
  const bot = store.saveBot({ name: 'Writer', workspaceIds: [b.id] }, [b.id]).id
  const group = store.saveGroup({ name: 'Release', members: ['cobot', bot] })
  const room = group.id
  const task = ledger.start('user', 3, 'crew/assignment', 1, { session: root.session, room, botId: bot }).id
  const request = store.append(room, 'user', 'Review results', task)
  const row = ledger.reserve(task, b.id, b.path, 'group', 1).row
  ledger.delivered(row, 'message', 'group')
  const usage = () => cobot.usageAssignment(row.sessionId)
  assert.deepEqual(usage(), { bot, room, task, run: 'crew:' + room + ':' + request.id })
  store.saveBot({ id: bot, workspaceIds: [] })
  assert.equal(usage(), undefined)
  store.saveBot({ id: bot, workspaceIds: [b.id] }, [b.id])
  store.saveGroup({ id: room, members: ['cobot', store.saveBot({ name: 'Reader' }).id] })
  assert.equal(usage(), undefined)
  store.saveGroup(group)
  assert.equal(usage()?.bot, bot)
  state.set('cobotSession', 'different-owner')
  assert.equal(usage(), undefined)
  assert.equal(cobot.usageAssignment(direct.sessionId), undefined)
})

test('usage recognizes only the delivered assignment or Goal, even after the owner takes over the session', t => {
  const { cobot, ledger, root, workspaces: [a, b] } = streamingChat(t)
  const task = ledger.start('user', 1, 'batch', 2, { session: root.session })
  const first = ledger.reserve(task.id, a.id, a.path, 'docs', 1).row
  const second = ledger.reserve(task.id, b.id, b.path, 'checks', 1).row
  const source = { kind: 'cobot', taskId: task.id }
  const dispatch = { id: 'dispatch', source }
  assert.equal(cobot.usageActor(first.sessionId, dispatch), false)
  ledger.delivered(first, 'message', dispatch.id)
  ledger.delivered(second, 'goal', 'assigned-goal')
  assert.equal(cobot.usageActor(first.sessionId, dispatch), true)
  for (const message of [{ source }, { id: 'later', source }, { ...dispatch, source: { ...source, taskId: 'other' } },
    { ...dispatch, source: { ...source, principal: 'remote' } }, { ...dispatch, role: 'assistant' }])
    assert.equal(cobot.usageActor(first.sessionId, message), false)
  assert.equal(cobot.usageActor(second.sessionId, dispatch), false)
  const goal = (goalId?: string) => cobot.usageActor(second.sessionId, { role: 'user', source: { kind: 'goal', goalId } })
  assert.equal(goal('assigned-goal'), true)
  ledger.update(second, 'complete')
  assert.equal(goal('owner-goal'), false)
  assert.equal(goal(), false)
})

test('session badges require delivery and access, and only opening the session reads its assignment', async t => {
  const { p, ledger, workspaces: [workspace], controls, agents, memory, config } = fixture(t)
  const task = ledger.start('user', user.seq, 'assignment', 1)
  const { row } = ledger.reserve(task.id, workspace.id, workspace.path, 'docs', 1)
  const { sessionId } = row
  await controls.create({ workspaceId: workspace.id, sessionId })
  assert.deepEqual(p.assignments([sessionId]), { sessionIds: [], pending: [] })
  p.creating.add(sessionId)
  assert.deepEqual(p.assignments([sessionId, 'ordinary']), { sessionIds: [], pending: [sessionId] })
  assert.equal(await p.assignment(sessionId), undefined)
  ledger.delivered(row, 'message', 'dispatch')
  assert.deepEqual(p.assignments([sessionId]), { sessionIds: [sessionId], pending: [] })
  p.creating.delete(sessionId)
  ledger.update(row, 'complete')
  const { session } = agents.get(sessionId)!
  const events = session.snapshotEvents()
  const source = { kind: 'cobot', taskId: task.id }
  const text = 'Delegated by CoBot. Verify the result. Give a concise final answer in the user’s language with changes, checks and blockers.\n' +
    '核对文档\n保留示例'
  events.push({ ...start, seq: 0 }, { type: 'user/message', seq: 1, data: {
    id: 'dispatch', source, content: [{ type: 'text', text }],
  } }, user, { type: 'user/message', seq: 3, data: { id: 'other', source, content: user.data.content } })
  assert.equal(await p.assignment(sessionId), '核对文档\n保留示例')
  source.taskId = 'unrelated'
  assert.equal(await p.assignment(sessionId), undefined)
  source.taskId = task.id
  memory.hidden = (id, seq) => id === sessionId && seq === 1
  assert.equal(await p.assignment(sessionId), undefined)
  memory.hidden = () => false

  agents.delete(sessionId)
  let reads = 0
  memory.history.session = async id => {
    reads++
    return id === sessionId ? session : undefined
  }
  assert.deepEqual(p.assignments(['ordinary', sessionId, sessionId]), { sessionIds: [sessionId], pending: [] })
  assert.equal(await p.assignment('ordinary'), undefined)
  assert.equal(reads, 0)
  assert.equal(await p.assignment(sessionId), '核对文档\n保留示例')
  assert.equal(reads, 1)
  workspace.sessionIds.length = 0
  assert.deepEqual(p.assignments([sessionId]), { sessionIds: [], pending: [] })
  assert.equal(await p.assignment(sessionId), undefined)
  workspace.sessionIds.push(sessionId)
  config.workspaces = []
  assert.deepEqual(p.assignments([sessionId]), { sessionIds: [], pending: [] })
  assert.equal(await p.assignment(sessionId), undefined)
})

test('delegated work keeps focused instructions and displays just the brief for current and legacy assignments', async t => {
  for (const isolated of [false, true]) {
    const { p, root, task, agents, goals, memory } = isolatedProject(t)
    const get = memory.ctx.get
    let enabled = true
    const teams = { setEnabled(_target, value) { enabled = value }, isEnabled: () => enabled }
    memory.ctx.get = name => name === 'agentTeams' ? teams : get(name)
    const brief = 'Compare both plans.\nKeep the original examples.'
    const { sessionId } = await p.manage(root, {
      action: 'delegate', taskId: task.id, workspace: 'A', key: 'compare', brief,
      worktree: isolated, team: isolated, goal: true, rounds: 1,
    }, () => true)
    const goal = { ...goals.get(sessionId) }
    assert.equal(enabled, isolated)
    assert.ok(!goal.objective.includes(replyStyle))
    const guidance = goal.objective.split('\n').find(line => line.includes('focused checks'))
    assert.ok(guidance?.includes('outside the checkout'))
    assert.equal(goal.objective.includes('Use the DSH Team board.'), isolated)
    const events = agents.get(sessionId)!.session.snapshotEvents()
    events.push({ type: 'goal/change', seq: events.length, data: { operation: 'create', goal } })
    assert.equal(await p.assignment(sessionId), brief)
    goal.objective = goal.objective.replace(guidance, replyStyle)
    assert.equal(await p.assignment(sessionId), brief)
    goal.objective = goal.objective.replace(replyStyle + '\n', '')
    assert.equal(await p.assignment(sessionId), brief)
  }
})

test('worktree assignments show the original Goal brief until CoBot sends a continuation', async t => {
  const { p, delegate, ledger, agents, goals, task, memory } = isolatedProject(t)
  const { sessionId } = await delegate('Fix the preview')
  const goal = goals.get(sessionId)
  const events = agents.get(sessionId)!.session.snapshotEvents()
  const change = (operation: string) => ({ type: 'goal/change', seq: events.length,
    data: { kind: 'goal/change', version: 1, operation, goal: { ...goal } } })
  const objective = goal.objective
  assert.ok(objective.indexOf(JSON.stringify(sessionId)) > objective.indexOf('Fix the preview'))
  assert.match(objective, /Do not create, switch or rename branches/)
  events.push(change('create'))
  Object.assign(goal, { revision: 2, objective: 'Later owner edit' })
  events.push(change('edit'))
  assert.deepEqual(p.assignments([sessionId]), { sessionIds: [sessionId], pending: [] })
  assert.equal(await p.assignment(sessionId), 'Fix the preview')
  const first = events.length
  events.push({ type: 'user/message', seq: first, data: { source: { kind: 'goal', goalId: goal.id } } })
  memory.hidden = (id, seq) => id === sessionId && seq === first
  assert.equal(await p.assignment(sessionId), undefined, 'Erasing the first Goal round also hides its earlier objective')

  const row = ledger.find(sessionId)!
  ledger.update(row, 'complete')
  ledger.continueWork(row, user.seq + 1, 'followup')
  const source = { kind: 'cobot', taskId: task.id }
  const text = objective.replace('Fix the preview', 'Add a regression test')
  events.push({ type: 'user/message', seq: events.length, data: {
    id: 'followup', source, content: [{ type: 'text', text }],
  } })
  assert.equal(await p.assignment(sessionId), 'Add a regression test')
})

test('conflicting checkout instructions can be corrected with the same key before spending any budget', async t => {
  const { state, memory, tools, root, ledger, binding, task } = isolatedProject(t)
  installSessionStore(state, memory)
  const cobot = registerCoBot(memory.ctx, memory)
  t.after(() => cobot.close())
  const tool = tools.flatMap(provider => provider.getAll(root)).find(t => t.name === 'cobot_task')
  const dispatch = async brief => JSON.parse(await tool.execute({
    action: 'delegate', taskId: task.id, workspace: 'A', key: 'mail', worktree: true, goal: true, rounds: 1, brief,
  }, { agent: root }))
  for (const brief of [
    '在 signup-api 用独立 Git 工作树完成本项，工作分支名用 `feat/signup`，从当前 HEAD 新建。',
    'git switch -c feat/signup', 'git checkout -b feat/mail', 'git worktree add ../other',
    'Create a new branch feat/mail and implement confirmation.',
  ]) {
    const rejected = await dispatch(brief)
    assert.equal(rejected.error, 'worktree_branch_managed')
    assert.match(rejected.hint, /retry with the same key/)
  }
  assert.equal(ledger.task(task.id).remaining, 3)
  assert.equal(binding.size, 0)
  const sent = await dispatch('请在当前分支实现邮箱验证，不要另建分支，不要创建分支 feat/mail，不要 git switch -c feat/mail。' +
    'Do not create a branch feat/mail.')
  assert.ok(sent.sessionId)
  assert.equal(binding.size, 1)
  assert.equal(ledger.task(task.id).remaining, 2)
})

test('a delegated checkout blocks direct branch switches and reports branch drift without claiming success', async t => {
  const { memory, state, listeners, agents, goals, delegate } = isolatedProject(t)
  installSessionStore(state, memory)
  memory.ctx.get('agentPresets').presetForSession = session => session.id === 'root' ? 'cobot' : 'project'
  const cobot = registerCoBot(memory.ctx, memory)
  t.after(() => cobot.close())
  const { sessionId } = await delegate('Write CSV')
  const agent = agents.get(sessionId)!
  const goal = goals.get(sessionId)
  const events = agent.session.snapshotEvents()
  events.push(start, { type: 'user/message', seq: 2, data: { source: { kind: 'goal', goalId: goal.id } } })
  const guard = command => listeners.get('guard')({ agent, name: 'bash', arguments: { command } })
  for (const command of ['git switch -c feat/csv && git status', 'git status && git checkout -b csv', 'git worktree add ../csv'])
    assert.match(guard(command), /DSH already assigned/)
  for (const command of ['git status && git commit -m csv', 'git checkout -- file', 'git branch --show-current'])
    assert.equal(guard(command), undefined)
  // The checkout could still be changed outside the worker's tools.
  memory.projects.checkoutBase = () => ({ baseBranch: 'feat/csv', baseCommit: 'b'.repeat(40) })
  goal.phase = 'complete'
  events.push({ type: 'assistant/message', seq: 3, data: { message: { content: [{ type: 'text', text: 'Claimed success.' }] } } },
    { type: 'turn/end', seq: 4, data: { reason: { kind: 'completed' } } })
  await cobot.changed()
  const view = await cobot.call({ op: 'view' }, new AbortController().signal)
  assert.equal(view.messages.at(-1).kind, 'attention')
  assert.ok(view.messages.at(-1).text.includes(sessionId))
  assert.doesNotMatch(JSON.stringify(view), /Claimed success/)
  events.push({ ...start, seq: 5 }, { ...user, seq: 6 })
  assert.equal(guard('git switch feat/csv'), undefined, 'later owner turns remain independent')
})

test('parallel checkouts pin the first base, deduplicate, and stop or set aside only the chosen assignment', async t => {
  const { p, ledger, state, task, delegate, base, goals, workspaces, binding, config } = isolatedProject(t)
  const first = delegate('search')
  base.baseCommit = 'b'.repeat(40)
  const [a, b, retry] = await Promise.all([first, delegate('pet'), delegate('search')])
  assert.equal(a.sessionId, retry.sessionId)
  assert.notEqual(a.sessionId, b.sessionId)
  assert.equal(a.worktree.baseCommit, 'a'.repeat(40))
  assert.equal(b.worktree.baseCommit, a.worktree.baseCommit)
  assert.equal(ledger.task(task.id).remaining, 1)
  assert.equal(new Ledger(state).worktree(a.sessionId)?.path, binding.get(a.sessionId))
  assert.equal(p.location(a.sessionId, workspaces[0].path, binding.get(b.sessionId)!), false)
  const original = await delegate('ordinary', false)
  assert.equal(original.worktree, undefined)
  assert.equal((await delegate('ordinary', false)).sessionId, original.sessionId)
  await assert.rejects(delegate('second-original', false), /task_budget_exhausted/)
  await assert.rejects(delegate('search', false), /dispatch_mode_changed/)
  const action = (op: string) => p.projectAction({ op, sessionId: a.sessionId }, new AbortController().signal)
  await assert.rejects(action('discard'))
  await action('stopProject')
  assert.equal(goals.get(a.sessionId).phase, 'paused')
  assert.equal(goals.get(b.sessionId).phase, 'active')
  assert.equal(ledger.find(a.sessionId)?.status, 'stopped')
  await action('discard')
  assert.equal(ledger.worktree(a.sessionId)?.decision, 'discarded')
  assert.equal(ledger.worktree(b.sessionId)?.decision, undefined)
  assert.equal(ledger.task(task.id).status, 'active')
  config.workspaces = []
  await p.reconcile()
  assert.equal(goals.get(b.sessionId).phase, 'paused')
  assert.deepEqual(p.tasks(), [])
  await assert.rejects(action('review'), /task_unavailable/)
})

test('invalid snapshots and dependencies never dispatch or consume a round', async t => {
  const { p, root, log, ledger, task, delegate, binding } = isolatedProject(t)
  const { sessionId } = await delegate('first')
  const next = (opts: object) => p.manage(root, {
    action: 'delegate', taskId: task.id, workspace: 'A', worktree: true, brief: 'check', key: 'next', ...opts,
  }, () => true)
  await assert.rejects(next({ snapshot: 'yes' }), /invalid_input/)
  await assert.rejects(next({ snapshot: true, worktree: false }), /direct_request_required/)
  await assert.rejects(next({ snapshot: true, goal: true }), /direct_request_required/)
  await assert.rejects(next({ snapshot: true, dependsOn: sessionId }), /direct_request_required/)
  await assert.rejects(next({ snapshot: true, key: 'first' }), /dispatch_mode_changed/)
  await assert.rejects(next({ dependsOn: sessionId }), /dependency_not_ready/)
  ledger.update(ledger.find(sessionId)!, 'complete')
  await assert.rejects(next({ dependsOn: sessionId, workspace: 'B' }), /dependency_not_ready/)
  log.splice(0, log.length, start, scheduled)
  await assert.rejects(next({ snapshot: true }), /direct_request_required/)
  assert.equal(ledger.task(task.id).remaining, 2)
  assert.equal(ledger.projects(task.id).length, 1)
  assert.equal(binding.size, 1)
})

test('a private snapshot never becomes the implicit base of an ordinary assignment', async t => {
  const { ledger, task, workspaces: [workspace], base, delegate } = isolatedProject(t)
  const { row } = ledger.reserve(task.id, workspace.id, workspace.path, digest('snapshot'), 1,
    undefined, undefined, { ...base, snapshot: true })
  ledger.saveWorktree(row, { ...base, snapshot: true, baseCommit: 'c'.repeat(40), path: 'private', branch: 'private' })
  ledger.delivered(row, 'message', 'read-only')
  await assert.rejects(delegate('snapshot'), /dispatch_mode_changed/)
  base.baseCommit = 'b'.repeat(40)
  assert.equal((await delegate('ordinary')).worktree.baseCommit, base.baseCommit)
  assert.equal(ledger.task(task.id).remaining, 1)
})

test('a manual project stop waits for the owned turn, fences late dispatch and leaves sibling plans intact', async t => {
  const { p, root, ledger, log, state, goals, agents, memory, workspaces } = fixture(t)
  log.push(start, user)
  const task = ledger.start('user', user.seq, 'stop-one', 4)
  const args = { action: 'delegate', taskId: task.id, workspace: 'A', brief: 'Check', goal: true, rounds: 2, key: 'first' }
  const { sessionId } = await p.manage(root, args, () => true)
  const target = agents.get(sessionId)!
  target.status = 'running'
  target.session.snapshotEvents().push(start, { ...user, data: { source: { kind: 'goal', goalId: goals.get(sessionId).id } } })
  target.inbox!.nextTurn.push({ id: 'personal', source: { kind: 'user' } })
  const idle = Promise.withResolvers<void>()
  const requested = Promise.withResolvers<void>()
  target.cancel = (_why, { keepInbox }) => {
    assert.ok(keepInbox)
    requested.resolve()
  }
  target.whenIdle = () => idle.promise
  const plan = '- [ ] ' + task.id + ' follow up'
  await p.manage(root, { action: 'plan', text: plan }, () => true)
  const stopped = p.projectAction({ op: 'stopProject', sessionId }, new AbortController().signal)
  await requested.promise
  assert.equal(new Ledger(state).find(sessionId)?.status, 'stopping')
  assert.equal(ledger.active(ledger.find(sessionId)!), false)
  target.status = 'idle'
  idle.resolve()
  assert.deepEqual(await stopped, { status: 'stopped' })
  assert.equal(target.inbox!.nextTurn[0].id, 'personal')
  const reopened = projects(memory, new Ledger(state), () => true)
  assert.equal(reopened.hasFollowUp(), false)
  const retry = () => reopened.manage(root, { ...args, key: 'different key', goal: false }, () => true)
  await assert.rejects(retry(), /direct_request_required/)
  log.push({ ...start, seq: 3 }, { ...scheduled, seq: 4 })
  await assert.rejects(retry(), /direct_request_required/)
  assert.equal(ledger.projects(task.id).length, 1)
  const other = ledger.start('user', user.seq, 'keep', 1)
  const { row } = ledger.reserve(other.id, 'B', workspaces[1].path, 'other', 1)
  ledger.delivered(row, 'message', 'review')
  ledger.update(row, 'complete')
  const mixed = plan + '\n- [ ] ' + other.id + ' review'
  await reopened.manage(root, { action: 'plan', text: mixed }, () => true)
  await reopened.cancel(task.id)
  assert.equal(reopened.hasFollowUp(), true)
  assert.equal((await reopened.manage(root, { action: 'list' }, () => true)).plan, mixed)
  await reopened.cancel(other.id)
  assert.equal(reopened.hasFollowUp(), false)
})

test('stopping one project preserves a later owner turn and independent tasks in the same workspace', async t => {
  const { p, ledger, root, agents, goals } = isolatedProject(t)
  const issue = async (key: string, worktree: boolean) => {
    const taskId = ledger.start('user', user.seq, key, 2).id
    const { sessionId } = await p.manage(root, {
      action: 'delegate', taskId, workspace: 'A', key, brief: key, goal: true, rounds: 2, worktree,
    }, () => true)
    return { taskId, sessionId }
  }
  const first = await issue('first', false)
  const other = await issue('unrelated', true)
  const agent = agents.get(first.sessionId)!
  const cancel = t.mock.method(agent, 'cancel')
  agent.status = 'running'
  agent.session.snapshotEvents().push(start, user)
  const stop = () => p.projectAction({ op: 'stopProject', sessionId: first.sessionId }, new AbortController().signal)
  assert.deepEqual(await stop(), { status: 'stopping' })
  assert.equal(cancel.mock.callCount(), 0)
  assert.equal(agent.status, 'running')
  assert.equal(goals.get(first.sessionId).phase, 'paused')
  agent.status = 'idle'
  await p.reconcile()
  assert.deepEqual(await stop(), { status: 'stopped' })
  assert.equal(ledger.stopPoint(other.taskId), undefined)
  assert.equal(ledger.active(ledger.find(other.sessionId)!), true)
  assert.equal(goals.get(other.sessionId).phase, 'active')
  assert.equal(p.hasFollowUp(), true)
})

test('only a resumable owned Goal offers pause and resume, without spending new rounds', async t => {
  const { ledger, root, log, p, goals, agents, config } = fixture(t)
  log.push(start, user)
  const task = ledger.start('user', user.seq, 'pause', 4)
  const { sessionId } = await p.manage(root, {
    action: 'delegate', taskId: task.id, workspace: 'A', key: 'first', brief: 'Check', goal: true, rounds: 2,
  }, () => true)
  const goal = goals.get(sessionId)
  const status = () => p.project(ledger.find(sessionId)!)
  const pause = () => p.manage(root, { action: 'pause', taskId: task.id, sessionId }, () => true)
  assert.equal(status().canPause, true)
  log.push({ ...start, seq: 3 }, { ...scheduled, seq: 4 })
  await assert.rejects(pause(), /direct_request_required/)
  log.push({ ...user, seq: 5 })
  assert.deepEqual(await pause(), { sessionId, status: 'paused' })
  assert.equal(p.hasFollowUp(), false)
  assert.equal(status().canPause, undefined)
  assert.equal(status().canResume, true)
  const agent = agents.get(sessionId)!
  agent.status = 'running'
  assert.equal(status().canResume, undefined)
  await assert.rejects(p.resumeGoal(sessionId, () => true), /goal_unavailable/)
  agent.status = 'idle'
  goal.roundsStarted = goal.maxGoalRounds
  assert.equal(status().canResume, undefined)
  await assert.rejects(p.resumeGoal(sessionId, () => true), /goal_unavailable/)
  goal.roundsStarted--
  assert.deepEqual(await p.resumeGoal(sessionId, () => true), { sessionId, status: 'running' })
  assert.equal(ledger.task(task.id).remaining, 2)
  await assert.rejects(p.resumeGoal(sessionId, () => true), /goal_unavailable/)
  await assert.rejects(p.pauseGoal(sessionId, () => false), /goal_unavailable/)
  config.workspaces = []
  assert.equal(status().canPause, undefined)
  await assert.rejects(p.pauseGoal(sessionId, () => true), /goal_unavailable/)
  config.workspaces = ['A']
  await p.cancel(task.id)
  assert.equal(status().canResume, undefined)
  await assert.rejects(p.resumeGoal(sessionId, () => true), /goal_unavailable/)
})

test('explicit chat requests can integrate two completed branches after cancellation without reopening it', async t => {
  for (const requireTests of [true, false]) {
    const { p, root, state, ledger, memory, log, goals, task, delegate, base, host, workspaces, binding, agents } = isolatedProject(t)
    const source = workspaces[0].path
    const env = { ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_'))),
      GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' }
    const run = (cwd, args) => spawnSync('git', args, { cwd, encoding: 'utf8', env })
    const git = (cwd, ...args) => {
      const result = run(cwd, args)
      assert.equal(result.status, 0, result.stderr)
      return result.stdout.trim()
    }
    git(source, 'init', '-b', 'main')
    git(source, 'config', 'user.name', 'Fixture')
    git(source, 'config', 'user.email', 'fixture@example.invalid')
    git(source, 'commit', '--allow-empty', '-qm', 'base')
    base.baseCommit = git(source, 'rev-parse', 'HEAD')
    const create = host.create
    host.create = async (target, input) => {
      const tree = await create(target, input)
      git(source, 'worktree', 'add', '-b', tree.branch, tree.path, input.from)
      return tree
    }
    const sdk = join(state.directory, 'node_modules', '@deepseek-ai', 'dsh-llm')
    mkdirSync(sdk, { recursive: true })
    writeFileSync(join(sdk, 'index.js'), "exports.createUserMessage = data => ({ ...data, id: 'integration' })")
    const services = {
      profileContext: { installAnchor: join(state.directory, 'index.js') },
      sandboxPolicy: { resolve: () => ({ mode: 'danger-full-access' }) },
      subprocess: {
        resolveExecutable: () => 'git',
        spawn({ argv, cwd }) {
          const { status, stdout } = run(cwd, argv.slice(1))
          return { done: { exitCode: status }, collected: { stdout: { readFrom: () => ({ text: stdout }) } },
            terminate() {}, waitForExit() {} }
        },
      },
    }
    const get = memory.ctx.get
    memory.ctx.get = name => services[name] ?? get(name)
    memory.writable = () => true
    const sessionIds = [], heads = []
    for (const name of ['first', 'second']) {
      const { sessionId } = await delegate(name)
      const path = binding.get(sessionId)!
      writeFileSync(join(path, name), name)
      git(path, 'add', name)
      git(path, 'commit', '-qm', name)
      sessionIds.push(sessionId)
      heads.push(git(path, 'rev-parse', 'HEAD'))
      goals.get(sessionId).phase = 'complete'
      ledger.update(ledger.find(sessionId)!, 'complete')
    }
    const chat = () => p.manage(root, { action: 'integrate', taskId: task.id, sessionIds, key: 'test', requireTests }, () => true)
    const pending = chat()
    await p.cancel(task.id)
    await assert.rejects(pending, /task_unavailable/)
    await assert.rejects(chat(), /direct_request_required/)
    log.push({ ...start, seq: 3 }, { ...scheduled, seq: 4 })
    await assert.rejects(chat(), /direct_request_required/)
    assert.equal(ledger.activeTasks().length, 0)
    log.push({ ...user, seq: 5 })
    const result = await chat()
    const fresh = ledger.find(result.sessionId)!
    assert.notEqual(fresh.taskId, task.id)
    assert.equal(ledger.task(task.id).status, 'cancelled')
    assert.equal(ledger.task(task.id).remaining, 1)
    assert.equal(ledger.task(fresh.taskId).status, 'active')
    assert.equal(git(source, 'rev-parse', 'HEAD'), base.baseCommit)
    assert.deepEqual(sessionIds.map(id => git(binding.get(id)!, 'rev-parse', 'HEAD')), heads)
    const combined = ledger.worktree(result.sessionId)!
    const brief = agents.get(result.sessionId)!.inbox!.nextTurn[0].content[0].text
    assert.ok(brief.includes(base.baseCommit))
    assert.equal(brief.includes('COBOT_TEST reviewed'), !requireTests)
    assert.equal(!!combined.integration?.requireTests, requireTests)
    assert.equal(readFileSync(join(combined.path, 'first'), 'utf8'), 'first')
    assert.equal(readFileSync(join(combined.path, 'second'), 'utf8'), 'second')
  }
})

test('task results never reuse a saved verification when Git cannot confirm the current checkout', async t => {
  const { p, root, ledger, task, delegate } = isolatedProject(t)
  const { sessionId } = await delegate('review')
  const row = ledger.find(sessionId)!
  ledger.update(row, 'complete')
  for (const outcome of ['reviewed', 'passed'] as const) {
    const integration = { inputs: [], outcome, requireTests: outcome === 'passed', verifiedHead: 'a'.repeat(40) }
    ledger.saveWorktree(row, { ...ledger.worktree(sessionId)!, integration })
    const { projects: [result] } = await p.results(root, task, () => true, new AbortController().signal)
    assert.equal(result.worktree?.integration?.outcome, 'unknown')
    assert.equal(result.status, 'ended')
    assert.equal(!!result.worktree?.integration?.requireTests, integration.requireTests)
    assert.equal(ledger.worktree(sessionId)!.integration!.outcome, outcome)
  }
})

test('integration and cleanup reject incomplete, mismatched or revoked inputs before dispatch', async t => {
  const { p, root, ledger, task, delegate, config, workspaces, binding } = isolatedProject(t)
  const a = (await delegate('A')).sessionId
  const b = (await delegate('B')).sessionId
  const signal = new AbortController().signal
  const integrate = (sessionIds: string[]) => p.manage(root,
    { action: 'integrate', taskId: task.id, sessionIds, key: 'combined' }, () => true, signal)
  const clean = () => p.projectAction({ op: 'cleanTree', sessionId: a, head: 'a'.repeat(40) }, signal)
  await assert.rejects(integrate([a]), /invalid_input/)
  await assert.rejects(integrate([a, a]), /invalid_input/)
  await assert.rejects(integrate([a, b]), /review_changed/)
  await assert.rejects(p.manage(root, { action: 'integrate', taskId: task.id, sessionIds: [a, b],
    key: 'test', requireTests: 'false' }, () => true, signal), /invalid_input/)
  await assert.rejects(clean(), /review_unavailable/)
  assert.equal(ledger.task(task.id).remaining, 1)
  const other = ledger.reserve(task.id, 'B', workspaces[1].path, 'foreign', 1).row
  await assert.rejects(integrate([a, other.sessionId]), /task_unavailable/)
  ledger.update(ledger.find(a)!, 'complete')
  config.workspaces = ['B']
  await assert.rejects(integrate([a, b]), /task_unavailable/)
  await assert.rejects(clean(), /task_unavailable/)
  assert.equal(ledger.worktree(a)?.cleaned, undefined)
  assert.equal(ledger.projects(task.id).length, 3)
  assert.equal(binding.size, 2)
})

test('integration status accepts only an explicit first line with a full commit hash for success', () => {
  for (const verifiedHead of ['a'.repeat(40), 'b'.repeat(64)]) {
    assert.deepEqual(integrationReport('COBOT_TEST passed ' + verifiedHead + '\r\nTests passed.'),
      { outcome: 'passed', verifiedHead, text: 'Tests passed.' })
  }
  assert.deepEqual(integrationReport('COBOT_TEST failed\nTest failed.'),
    { outcome: 'failed', verifiedHead: undefined, text: 'Test failed.' })
  for (const text of ['COBOT_TEST passed 1234567', 'COBOT_TEST passed ' + 'z'.repeat(40),
    'COBOT_TEST passed ' + 'c'.repeat(41), 'Output\nCOBOT_TEST passed ' + 'd'.repeat(40)]) {
    assert.deepEqual(integrationReport(text), { outcome: 'unknown', verifiedHead: undefined, text })
  }
})

test('unavailable or mismatched checkouts never send a brief to the original workspace or spend its budget', async t => {
  const { host, task, ledger, delegate, goals, memory } = isolatedProject(t)
  const create = host.create
  host.create = async (...args) => ({ ...await create(...args), repositoryRoot: 'different' })
  await assert.rejects(delegate('first'), /worktree_not_sent/)
  host.create = async () => { throw Error('private host details') }
  await assert.rejects(delegate('first'), /worktree_not_sent/)
  const get = memory.ctx.get
  memory.ctx.get = name => name === 'worktrees' ? undefined : get(name)
  await assert.rejects(delegate('first'), /worktree_unavailable/)
  assert.equal(goals.size, 0)
  assert.equal(ledger.task(task.id).remaining, 3)
  assert.equal(ledger.reports().length, 0)
})

test('multi-project goal dispatch uses an owner turn and shared budget, never replays a duplicate', async (t) => {
  const { p, root, log, ledger, agents, goals, workspaces, config } = fixture(t)
  log.push(start, user)
  const task = ledger.start('user', user.seq, 'request', 5)
  const delegate = (workspace) =>
    p.manage(
      root,
      { action: 'delegate', taskId: task.id, workspace, key: 'first', goal: true, rounds: 2, brief: 'Run tests' },
      () => true
    )
  await Promise.all([delegate('A'), delegate('A'), delegate('B')])
  assert.equal(agents.size, 3)
  assert.equal(ledger.reports().length, 2)
  assert.equal(ledger.task(task.id).remaining, 1)
  for (const goal of goals.values()) assert.equal(goal.maxGoalRounds, 2)
  await assert.rejects(delegate('C'), /budget/)
  assert.deepEqual(new Set(ledger.origins(root.id, 1, 2)), new Set(workspaces.map((w) => w.path)))
  log.splice(0, log.length, start, scheduled)
  await assert.rejects(delegate('C'), /direct_request_required/)
  config.workspaces = ['B', 'C']
  await p.reconcile()
  const [a, b] = ledger.projects(task.id)
  assert.equal(goals.get(a.sessionId)?.phase, 'paused')
  assert.equal(goals.get(b.sessionId)?.phase, 'active')
  assert.deepEqual(
    p.tasks()[0]?.projects.map((row) => row.workspace),
    ['B']
  )
  await assert.rejects(p.manage(root, { action: 'status', taskId: task.id, sessionId: a.sessionId }, () => true))
})

test('only a new human request can extend an exhausted Goal once from the shared task budget', async (t) => {
  const { p, root, log, ledger, goals, agents } = fixture(t)
  log.push(start, user)
  const taskId = ledger.start('user', user.seq, 'limited', 6).id
  for (const workspace of ['A', 'B'])
    await p.manage(
      root,
      { action: 'delegate', taskId, workspace, key: 'first', brief: 'test', goal: true, rounds: 2 },
      () => true
    )
  const [row] = ledger.projects(taskId)
  const { sessionId } = row
  const exhausted = () => {
    const goal = goals.get(sessionId)
    Object.assign(goal, {
      phase: 'blocked',
      activation: 'disarmed',
      roundsStarted: goal.maxGoalRounds,
      blockedReason: { code: 'round-limit', message: 'internal detail' },
    })
  }
  const resume = (rounds?: number) => p.manage(root, { action: 'resume', taskId, sessionId, rounds }, () => true)
  exhausted()
  await p.reconcile()
  const status = await p.manage(root, { action: 'status', taskId, sessionId }, () => true)
  assert.equal(status.blockedReason, 'round-limit')
  assert.equal(status.status, 'blocked')
  await assert.rejects(resume(), /direct_request_required/)
  log.push({ ...start, seq: 3 }, { ...scheduled, seq: 4 })
  await assert.rejects(resume(), /direct_request_required/)
  log.push({ ...user, seq: 5 })
  await assert.rejects(resume(3), /task_budget_exhausted/)
  assert.equal(ledger.task(taskId).remaining, 2)
  const result = await resume()
  assert.equal(result.maxGoalRounds, 3)
  assert.equal(result.status, 'running')
  assert.equal(result.blockedReason, undefined)
  assert.equal(goals.get(sessionId).id, row.goalId)
  assert.equal(agents.size, 3)
  assert.equal(ledger.task(taskId).remaining, 1)
  await assert.rejects(resume(), /already_running/)
  exhausted()
  await assert.rejects(resume(), /direct_request_required/)
  assert.equal(ledger.task(taskId).remaining, 1)
  log.push({ ...user, seq: 6 })
  await resume()
  exhausted()
  log.push({ ...user, seq: 7 })
  await assert.rejects(resume(), /task_budget_exhausted/)
  assert.equal(goals.get(sessionId).maxGoalRounds, 4)
})

test('Goal edit failure refunds unspent rounds, and retry reuses a cap already applied before resume failed', async (t) => {
  const { p, root, memory, log, ledger, goals } = fixture(t)
  log.push(start, user)
  const taskId = ledger.start('user', user.seq, 'retry', 4).id
  await p.manage(
    root,
    { action: 'delegate', taskId, workspace: 'A', key: 'a', brief: 'test', goal: true, rounds: 2 },
    () => true
  )
  const [{ sessionId }] = ledger.projects(taskId)
  Object.assign(goals.get(sessionId), { phase: 'blocked', activation: 'disarmed', roundsStarted: 2 })
  const service = memory.ctx.get('goals')
  const { edit, resume } = service
  const retry = () => p.manage(root, { action: 'resume', taskId, sessionId, rounds: 2 }, () => true)
  log.push({ ...user, seq: 3 })
  service.edit = () => {
    throw Error('edit_failed')
  }
  await assert.rejects(retry(), /edit_failed/)
  assert.equal(ledger.task(taskId).remaining, 2)
  service.edit = edit
  service.resume = () => {
    throw Error('resume_failed')
  }
  await assert.rejects(retry(), /resume_failed/)
  assert.equal(ledger.task(taskId).remaining, 0)
  assert.equal(goals.get(sessionId).maxGoalRounds, 4)
  service.resume = resume
  log.push({ ...user, seq: 4 })
  assert.equal((await retry()).status, 'running')
  assert.equal(ledger.task(taskId).remaining, 0)
  assert.equal(goals.get(sessionId).maxGoalRounds, 4)
})

test('cancel pauses goals and stops active and queued single turns while preserving unrelated inbox items', async (t) => {
  const { root, p, ledger, workspaces, agents, goals, log, scheduler, state, sent } = fixture(t)
  log.push(start, user)
  const task = ledger.start('user', user.seq, 'abc', 6)
  await p.manage(
    root,
    { action: 'delegate', taskId: task.id, workspace: 'A', key: 'first', goal: true, rounds: 3, brief: 'build' },
    () => true
  )
  for (const w of workspaces.slice(1)) {
    const { row } = ledger.reserve(task.id, w.id, w.path, 'assignment', 1)
    const msg = { id: 'cobot', source: { kind: 'cobot' } }
    const events: HostEvent[] = w.id === 'B' ? [start, { type: 'user/message', seq: 2, data: msg }] : []
    const agent: Live = {
      ...root,
      id: row.sessionId,
      session: { ...root.session, id: row.sessionId, snapshotEvents: () => events },
      status: w.id === 'B' ? 'running' : 'idle',
      cancel(_cause, args) {
        assert.ok(args.keepInbox)
        agent.status = 'idle'
      },
    }
    agent.inbox!.nextTurn.push({ id: 'human-' + w.id })
    if (w.id === 'C') agent.inbox!.nextTurn.push(msg)
    agents.set(agent.id, agent)
    ledger.delivered(row, 'message', 'cobot')
    ledger.update(row, 'waiting', true)
  }
  const stale = ledger.watching()
  const service = scheduler()
  await service.reconcile()
  await p.cancel(task.id)
  assert.deepEqual(
    root.inbox!.nextTurn.map((m) => m.id),
    ['human-B', 'human-C']
  )
  assert.ok([...goals.values()].every((g) => g.phase === 'paused'))
  assert.ok(ledger.projects(task.id).every((row) => row.status === 'stopped'))
  assert.equal(new Ledger(state).task(task.id).status, 'cancelled')
  assert.throws(() => ledger.reserve(task.id, 'A', 'workspace', 'again', 1), /closed/)
  await service.submit(stale)
  assert.deepEqual(sent, [])
})

test('merged reminder deliveries deduplicate fallback, late model calls and restart by id and due time', async (t) => {
  const { scheduler, root, schedule, sent, ledger, publishedScopes, workspaces } = fixture(t)
  const service = scheduler()
  await service.reconcile()
  const reminders: { id: string; due: string }[] = []
  const paths = workspaces.slice(0, 2).map((w) => w.path)
  for (const text of ['A', 'B']) {
    await service.manage(
      { action: 'create', type: 'reminder', title: text, text, timing: { kind: 'every', every_seconds: 300 } },
      [paths[reminders.length]],
      user
    )
    const row = schedule.get(String(schedule.size))
    row.lastDelivery = { messageId: 'shared' }
    row.records.push({
      messageId: 'shared',
      targetSessionId: root.id,
      scheduledAt: row.scheduledAt,
      deliveredAt: new Date(Date.now() - 61000).toISOString(),
      prompt: text,
    })
    reminders.push({ id: row.id, due: row.scheduledAt })
  }
  const seen = new Set<string>()
  await service.manage({ action: 'list' }, [], undefined, (path) => seen.add(path))
  assert.deepEqual(seen, new Set(paths))
  await service.notify(root, { text: 'first', reminders: [reminders[0]] }, [...seen])
  await Promise.all([service.fallback(), service.notify(root, { text: 'late merged', reminders }, [])])
  await scheduler().fallback()
  assert.deepEqual(sent, ['A', 'B'])
  assert.deepEqual(publishedScopes, [[paths[0]], [paths[1]]])
  for (const r of reminders) assert.ok(ledger.sent(r.id, r.due))
  for (const [id, row] of schedule)
    if (id !== '1')
      row.records.unshift({ ...row.records[0], scheduledAt: 'new', deliveredAt: new Date().toISOString() })
  await service.fallback()
  assert.deepEqual(sent, ['A', 'B', 'A', 'B'])
})

test('a blocked owner request suppresses only its own pending reminder, including during delivery', async t => {
  const { memory, scheduler, schedule, root, api, sent } = fixture(t)
  const service = scheduler()
  await service.reconcile()
  for (const [seq, title] of [[2, 'secret'], [7, 'other']] as const) {
    const { id } = await service.manage({
      action: 'create', title, type: 'reminder', text: title, timing: { kind: 'daily' },
    }, [], { ...user, seq })
    const row = schedule.get(id)
    row.lastDelivery = { messageId: id, scheduledAt: row.scheduledAt }
    row.records = [{ ...row.lastDelivery, targetSessionId: root.id }]
  }
  const history = api.history
  api.history = async args => {
    const page = await history(args)
    memory.ranges = () => [{ sessionId: root.id, start: 1, end: 3 }]
    return page
  }
  await service.fallback()
  assert.deepEqual(sent, ['other'])
  assert.deepEqual((await service.list()).filter(r => r?.type === 'reminder').map(r => r!.title), ['other'])
  await service.reconcile()
  assert.equal(schedule.has('2'), false)
})

test('owner reminders are delivered verbatim and ended bindings are dropped without another history poll', async (t) => {
  const { scheduler, root, schedule, sent, api, state } = fixture(t)
  const service = scheduler()
  await service.reconcile()
  await service.manage(
    { action: 'create', type: 'reminder', title: 'alarm', text: 'alarm', timing: { kind: 'after', after_seconds: 60 } },
    [],
    user
  )
  const row = schedule.get('2')
  row.status = 'ended'
  row.lastDelivery = { messageId: 'alert', scheduledAt: row.scheduledAt }
  row.records = [{ ...row.lastDelivery, targetSessionId: root.id, deliveredAt: new Date().toISOString() }]
  await service.fallback()
  assert.deepEqual(sent, ['alarm'])
  assert.ok(!state.get('cobotSchedules', {})[row.id])
  api.history = async () => {
    throw Error('polled ended reminder')
  }
  await scheduler().fallback()
})

test('a delivered recent occurrence cannot hide a missed older reminder; settled history is not paged again', async (t) => {
  const { scheduler, root, schedule, sent, api, ledger } = fixture(t)
  const service = scheduler()
  await service.reconcile()
  await service.manage(
    { action: 'create', type: 'reminder', title: 'alarm', text: 'alarm', timing: { kind: 'every', every_seconds: 60 } },
    [],
    user
  )
  const row = schedule.get('2')
  const receipt = (id) => ({
    messageId: id,
    scheduledAt: id,
    deliveredAt: new Date(1).toISOString(),
    targetSessionId: root.id,
    prompt: id,
  })
  row.lastDelivery = receipt('recent')
  ledger.record(row.id, 'recent')
  let reads = 0
  api.history = async ({ before }) => {
    reads++
    return before ? { records: [receipt('older')] } : { records: [row.lastDelivery], nextBefore: 'recent' }
  }
  await service.fallback()
  assert.deepEqual(sent, ['older'])
  const first = reads
  await scheduler().fallback()
  assert.equal(reads, first)
  row.lastDelivery = receipt('new')
  await service.fallback()
  assert.deepEqual(sent, ['older', 'new'])
})

test('revoked workspace and outside paths never return file contents', (t) => {
  const { p, root, workspaces, config } = fixture(t)
  const [a, b] = workspaces
  writeFileSync(join(a.path, 'a.md'), 'API_KEY=secret-example\nhello')
  writeFileSync(join(b.path, 'b.md'), 'other')
  assert.equal(p.read(root, { workspace: a.id, path: 'a.md' }).text, 'API_KEY=[REDACTED]\nhello')
  assert.throws(() => p.read(root, { workspace: a.id, path: '../b.md' }))
  if (process.platform !== 'win32') {
    symlinkSync(join(b.path, 'b.md'), join(a.path, 'link'))
    assert.throws(() => p.read(root, { workspace: a.id, path: 'link' }))
  }
  config.workspaces = ['B']
  assert.throws(() => p.read(root, { workspace: a.id, path: 'a.md' }))
})

test('approval wait deduplicates retries but permits independent work in the same directory', async (t) => {
  const { root, p, ledger, workspaces, agents, controls, api, scheduler, sent, log, goals } = fixture(t)
  log.push(start, user)
  const task = ledger.start('user', user.seq, 'owner', 6)
  const args = {
    action: 'delegate',
    taskId: task.id,
    workspace: 'A',
    key: 'first',
    goal: true,
    rounds: 2,
    brief: 'private details',
  }
  await p.manage(root, args, () => true)
  const [row] = ledger.projects(task.id)
  controls.state = async () => ({ pendingInput: ['approval'] })
  await p.reconcile()
  const [waiting] = ledger.watching()
  assert.equal(waiting.status, 'waiting')
  assert.equal(waiting.pending, 1)
  const submit = api.submit
  api.submit = async () => {
    throw Error('SOURCE_TASK_BUSY')
  }
  const first = scheduler()
  await first.reconcile()
  await first.submit([waiting])
  assert.equal(ledger.find(row.sessionId)?.pending, 1)
  api.submit = submit
  const retry = scheduler()
  await retry.submit(ledger.watching())
  assert.ok(sent[0].includes(task.id))
  assert.ok(!sent[0].includes('private details') && !sent[0].includes(workspaces[0].path))
  await p.reconcile()
  assert.equal(ledger.find(row.sessionId)?.pending, 0)
  assert.equal(p.hasFollowUp(), true, 'a waiting label without a verifiable request is not enough to skip')
  assert.equal((await p.manage(root, args, () => true)).sessionId, row.sessionId)
  assert.equal(agents.size, 2)
  const second = await p.manage(root, { ...args, key: 'second', brief: 'Update README' }, () => true)
  assert.notEqual(second.sessionId, row.sessionId)
  assert.equal(ledger.find(second.sessionId)?.path, row.path)
  assert.equal(ledger.find(row.sessionId)?.status, 'waiting')
  assert.equal(ledger.task(task.id).remaining, 2)
  assert.equal(agents.size, 3)
  controls.state = async () => ({ pendingInput: [] })
  goals.get(row.sessionId).activation = 'disarmed'
  await p.reconcile()
  assert.equal(ledger.find(row.sessionId)?.status, 'resume_required')
  assert.equal(goals.get(row.sessionId).activation, 'disarmed')
})

test('cancellation fences an in-flight session creation before any prompt or goal is sent', async (t) => {
  const { root, p, ledger, log, controls, goals } = fixture(t)
  log.push(start, user)
  const task = ledger.start('user', user.seq, 'race', 6)
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const create = controls.create
  controls.create = async (args) => {
    entered.resolve()
    await release.promise
    return create(args)
  }
  const dispatch = p.manage(
    root,
    { action: 'delegate', taskId: task.id, workspace: 'A', key: 'one', brief: 'build', goal: true },
    () => true
  )
  await entered.promise
  await p.cancel(task.id)
  assert.equal(ledger.projects(task.id)[0].status, 'stopping')
  release.resolve()
  await assert.rejects(dispatch, /not_sent/)
  assert.equal(ledger.projects(task.id)[0].status, 'stopped')
  assert.equal(goals.size, 0)
})

function automationFixture(t: TestContext) {
  const f = fixture(t)
  const { api } = f
  const edit = api.edit
  let revision = 0
  api.edit = async change => {
    const row = await edit(change)
    if (change.action === 'delete') return row
    if ('active' in change.patch) row.status = change.patch.active ? 'active' : 'paused'
    return Object.assign(row, { updatedAt: String(++revision) })
  }
  return f
}

test('pausing the heartbeat defers project wakeups without delaying task reports', async t => {
  const { state, memory, scheduler, schedule, ledger, workspaces, controls, agents, sent, log } = automationFixture(t)
  installSessionStore(state, memory)
  const service = scheduler()
  await service.reconcile()
  await service.automations({ action: 'pause', id: '1', updatedAt: null })
  const task = ledger.start('user', 0, 'direct', 2)
  const { row } = ledger.reserve(task.id, 'A', workspaces[0].path, 'doc', 1)
  await controls.create({ workspaceId: 'A', sessionId: row.sessionId })
  ledger.delivered(row, 'message', 'dispatch', { owner: 0, language: 'zh' })
  agents.get(row.sessionId)!.session.snapshotEvents().push(start,
    { type: 'user/message', seq: 2, data: { id: 'dispatch', source: { kind: 'cobot' } } },
    { type: 'assistant/message', seq: 3, data: { message: { content: [{ type: 'text', text: 'Verified.' }] } } },
    { type: 'turn/end', seq: 4, data: { reason: { kind: 'completed' } } })
  ledger.update(row, 'complete', true)
  const cobot = registerCoBot(memory.ctx, memory)
  t.after(() => cobot.close())
  await cobot.changed()
  assert.deepEqual(log.map(event => event.data.kind), ['delegated', 'complete'])
  assert.deepEqual(sent, [])
  assert.equal(ledger.find(row.sessionId)?.pending, 1)
  await service.automations({ action: 'resume', id: '1', updatedAt: schedule.get('1').updatedAt })
  await cobot.changed()
  await cobot.changed()
  assert.deepEqual(sent, ['[CoBot event] ' + task.id])
  assert.equal(ledger.find(row.sessionId)?.pending, 0)
  assert.equal(log.length, 2)
})

test('owner automations use native timing and revisions, keep the heartbeat and strip delivery contents', async t => {
  const { root, scheduler, schedule, state } = automationFixture(t)
  const service = scheduler()
  await service.reconcile()
  const manage = (action, values = {}) => service.automations({ action, ...values })
  const tick = { id: '1', updatedAt: null }
  await assert.rejects(manage('delete', tick))
  await assert.rejects(manage('update', { ...tick, title: 'Override', timing: { kind: 'every', every_seconds: 60 } }))
  await manage('update', { ...tick, timing: { kind: 'every', every_seconds: 1800 } })
  assert.equal(schedule.get('1').timing.every_seconds, 1800)
  const daily = { time: '09:00:00', time_zone: 'Asia/Shanghai' }
  const timing = { kind: 'weekly', weekly: { ...daily, weekdays: [1, 5] } }
  const input = { type: 'briefing', title: 'Week', text: 'Check', timing }
  const { id } = await manage('create', { ...input, target: { kind: 'new' } })
  const row = schedule.get(id)
  assert.deepEqual(row.target, { kind: 'session', sessionId: root.id })
  assert.deepEqual(row.timing, timing)
  Object.assign(row, { kind: 'weekly', weekdays: timing.weekly.weekdays, time: daily.time, timeZone: daily.time_zone })
  const { rows } = await manage('list')
  assert.deepEqual(rows.map(r => [r.id, r.owner, r.type]), [['1', 'cobot', 'heartbeat'], [id, 'cobot', 'briefing']])
  assert.equal(rows[1].updatedAt, null)
  assert.deepEqual(rows[1].weekdays, [1, 5])
  await assert.rejects(manage('pause', { id }), /schedule_conflict/)
  await manage('pause', { id, updatedAt: null })
  assert.equal(state.get('cobotSchedules', {})[id].paused, true)
  await assert.rejects(manage('resume', { id, updatedAt: null }), /schedule_conflict/)
  await manage('resume', { id, updatedAt: row.updatedAt })
  assert.equal(state.get('cobotSchedules', {})[id].paused, undefined)
  await manage('update', { id, updatedAt: row.updatedAt, title: 'Edited', text: 'Recheck' })
  assert.equal(row.prompt, 'Recheck')
  assert.deepEqual(row.timing, timing)
  row.records = ['other', root.id].map(targetSessionId => ({ targetSessionId, scheduledAt: 'then',
    deliveredAt: 'now', messageId: 'private id', prompt: 'private prior instruction' }))
  assert.deepEqual(await manage('history', { id }), { records: [{ scheduledAt: 'then', deliveredAt: 'now' }] })
  await manage('delete', { id, updatedAt: row.updatedAt })
  assert.equal(schedule.has(id), false)
  assert.equal(state.get('cobotSchedules', {})[id], undefined)
  for (const bad of [{ kind: 'every', every_seconds: 59 }, { kind: 'after', after_seconds: -1 },
    { kind: 'weekly', weekly: { ...daily, weekdays: [5, 5] } }, { kind: 'at' }, { kind: 'unknown' }])
    assert.throws(() => automationTiming(bad), /invalid_input/)
})

test('automation reads recheck ownership, access and the original workspace after native awaits', async t => {
  const { root, scheduler, api, schedule, config, workspaces, memory } = fixture(t)
  const service = scheduler()
  await service.reconcile()
  const { id } = await service.manage({ action: 'create', type: 'reminder', title: 'Secret', text: 'Letter',
    timing: { kind: 'every', every_seconds: 120 } }, [workspaces[0].path], user)
  const request = { id, updatedAt: null }
  await service.automations({ ...request, action: 'update', title: 'Changed', text: 'More' })
  const reader = new CoBotSchedules(memory, new Ledger(memory.state), () => true, () => false, async () => {})
  assert.equal((await reader.automations({ action: 'list' }, () => true)).rows.length, 2)
  await assert.rejects(reader.automations({ ...request, action: 'delete' }, () => true), /read_only/)
  api.history = async () => {
    config.workspaces = ['B']
    return { records: [{ targetSessionId: root.id, scheduledAt: 'private' }] }
  }
  await assert.rejects(service.automations({ ...request, action: 'history' }))
  assert.deepEqual((await service.automations({ action: 'list' })).rows.map(r => r.id), ['1'])
  await assert.rejects(service.automations({ ...request, action: 'delete' }))
  config.workspaces = ['A']
  schedule.get(id).target.sessionId = 'somebody else'
  await assert.rejects(service.automations({ ...request, action: 'pause' }))
  assert.equal(schedule.get(id).status, 'active')
})

test('mixed crew and CoBot deliveries keep their original proof and omit crew triggers from extraction', async t => {
  const { scheduler, state } = fixture(t)
  const service = scheduler()
  await service.reconcile()
  await service.automations({ action: 'create', type: 'reminder', title: 'Lunch', text: 'Lunch',
    timing: { kind: 'after', after_seconds: 60 } })
  state.set('crewAutomations', { room: {} })
  const batch = (...ids: string[]) => ({ ...scheduled, data: { ...scheduled.data, id: ids.join('-'),
    content: [{ type: 'text', text: '[SCHEDULE REMINDER BATCH]\nHost\nreminders_json: ' + JSON.stringify(
      ids.map(schedule_id => ({ schedule_id, reminder_prompt: schedule_id === '1' ? heartbeat.en.prompt :
        schedule_id === '2' ? 'Lunch' : 'neutral trigger' }))) }] } })
  assert.equal(service.delivery(batch('room').data), undefined)
  assert.equal(service.delivery(batch('room', 'other', '1').data), undefined)
  const tick = batch('room', '1')
  assert.equal(service.delivery(tick.data)?.kind, 'heartbeat')
  service.capture(tick)
  const merged = batch('1', '2', 'room')
  assert.deepEqual(service.delivery(merged.data)?.reminders, ['2'])
  service.capture(merged)
  state.set('crewAutomations', {})
  assert.equal(service.known(tick), true)
  assert.equal(service.scheduleForMemory(tick), '')
  assert.deepEqual(JSON.parse(service.scheduleForMemory(merged)!), [{ schedule_id: '2', reminder_prompt: 'Lunch' }])
})

test('room automations keep reminder content local and validate the owner across edits, history and removal', async t => {
  const { root, scheduler, schedule, memory } = automationFixture(t)
  memory.permits = () => true
  memory.writable = () => true
  memory.autoOrganize = () => ({ paused: false, running: false })
  const service = scheduler()
  await service.reconcile()
  const cobot = registerCoBot(memory.ctx, memory)
  t.after(() => cobot.close())
  const signal = new AbortController().signal
  const crew = (action, args) => cobot.call({ op: 'crew', action, ...args }, signal)
  const manage = (action, owner = 'cobot', args = {}) => cobot.call({ op: 'automations', action, owner, ...args }, signal)
  const { id: bot } = await crew('saveBot', { bot: { name: 'Reviewer' } })
  const { id: group } = await crew('saveGroup', { group: { name: 'Launch', members: ['cobot', bot] } })
  const reminder = { type: 'reminder', title: 'Private reminder', text: 'Personal text',
    timing: { kind: 'every', every_seconds: 3600 } }
  await assert.rejects(manage('create', group, { ...reminder, type: 'briefing' }))
  const job = await manage('create', bot, { ...reminder, type: 'briefing' })
  const [briefing] = (await manage('list', bot)).rows
  assert.equal(briefing.type, 'briefing')
  assert.equal(briefing.id, job.id)
  await manage('delete', bot, { id: job.id, updatedAt: briefing.updatedAt })
  const { id } = await manage('create', bot, reminder)
  const { id: groupId } = await manage('create', group, { ...reminder, title: 'Group reminder', text: 'Team text' })
  const row = schedule.get(id)
  const ref = () => ({ id, updatedAt: row.updatedAt ?? null })
  assert.equal(row.target.sessionId, root.id)
  assert.doesNotMatch(JSON.stringify([...schedule.values()]), /Reviewer|Launch|Private reminder|Personal text|Group reminder|Team text/)
  assert.deepEqual((await service.list()).map(r => r.id), ['1'])
  assert.equal(service.delivery({ ...scheduled.data, content: [{ type: 'text', text: reminderText(row.prompt, id) }] }), undefined)
  const visible = async () => (await manage('list', bot)).rows.find(r => r.id === id)
  assert.equal((await visible()).owner, bot)
  assert.equal((await visible()).text, reminder.text)
  for (const other of [group, 'cobot']) for (const action of ['history', 'pause', 'update', 'delete'])
    await assert.rejects(manage(action, other, { ...ref(), ...reminder }))
  const stale = ref()
  await manage('pause', bot, stale)
  assert.equal((await visible()).status, 'paused')
  await assert.rejects(manage('resume', bot, stale), /schedule_conflict/)
  await manage('resume', bot, ref())
  const original = row.prompt
  await manage('update', bot, { ...ref(), title: 'Changed', text: 'Changed text' })
  assert.notEqual(row.prompt, original)
  assert.doesNotMatch(row.prompt, /Changed/)
  assert.equal((await visible()).text, 'Changed text')
  row.records.push({ scheduledAt: 'then', deliveredAt: 'now', prompt: original, targetSessionId: root.id })
  assert.deepEqual((await manage('history', bot, { id })).records, [{ scheduledAt: 'then', deliveredAt: 'now' }])
  await assert.rejects(crew('remove', { room: bot }), /conflict/)
  assert.equal(schedule.has(id), true)
  await crew('remove', { room: group })
  assert.equal(schedule.has(groupId), false)
  await assert.rejects(manage('list', group), /invalid_input/)
  await manage('delete', bot, ref())
  assert.equal(schedule.has(id), false)
  assert.equal(await visible(), undefined)
})

test('automation lists fetch only the requested conversation and recheck access after schedule reads', async t => {
  const { memory, state, scheduler, api, root } = automationFixture(t)
  let allowed = true
  memory.permits = session => session !== root.id || allowed
  memory.writable = () => true
  memory.autoOrganize = () => ({ paused: false, running: false })
  await scheduler().reconcile()
  const store = new CrewStore(state)
  const bot = store.saveBot({ name: 'Writer' }).id
  const group = store.saveGroup({ name: 'Launch', members: ['cobot', bot] }).id
  const cobot = registerCoBot(memory.ctx, memory)
  t.after(() => cobot.close())
  const signal = new AbortController().signal
  const list = (owner?: unknown) => cobot.call({ op: 'automations', action: 'list', owner }, signal)
  const create = (owner: string) => cobot.call({ op: 'automations', action: 'create', owner,
    type: 'reminder', title: 'Reminder', text: 'For ' + owner, timing: { kind: 'every', every_seconds: 120 } }, signal)
  const personal = await create(bot)
  const team = await create(group)
  memory.writable = () => false
  const viewed: string[] = []
  const view = api.view
  api.view = args => {
    viewed.push(args.id)
    return view(args)
  }
  for (const [owner, id] of [['cobot', '1'], [bot, personal.id], [group, team.id], ['memory', 'organize']]) {
    const result = await list(owner)
    assert.ok(!('owners' in result))
    assert.deepEqual(result.rows.map(row => [row.owner, row.id]), [[owner, id]])
    assert.deepEqual(viewed.splice(0), owner === 'memory' ? [] : [id])
  }
  for (const invalid of [null, '', 'all', 'unknown', {}]) await assert.rejects(list(invalid), /invalid_input/)
  assert.deepEqual(viewed, [])
  const legacy = await list()
  assert.deepEqual(legacy.owners.map(item => item.id), ['cobot', bot, group])
  assert.deepEqual(legacy.rows.map(row => row.owner), ['cobot', bot, group, 'memory'])
  api.view = async args => {
    store.remove(group)
    return view(args)
  }
  await assert.rejects(list(group), /unavailable/)
  api.view = async args => {
    allowed = false
    return view(args)
  }
  await assert.rejects(list(bot), /unavailable/)
  await assert.rejects(list('cobot'), /unavailable/)
  assert.equal((await list('memory')).rows[0].owner, 'memory')
})

test('only owned schedules can be changed and cancelled occurrences never reappear', async (t) => {
  const { root, scheduler, schedule, sent } = fixture(t)
  const service = scheduler()
  await service.reconcile()
  const args = {
    action: 'create',
    type: 'reminder',
    title: 'demo',
    text: 'original',
    timing: { kind: 'after', after_seconds: 60 },
  }
  await assert.rejects(service.manage(args, [], undefined), /owner_input_required/)
  await service.manage(args, [], user)
  const row = schedule.get('2')
  row.lastDelivery = { messageId: 'shared' }
  row.records.push({
    ...row.lastDelivery,
    targetSessionId: root.id,
    scheduledAt: row.scheduledAt,
    deliveredAt: new Date(1).toISOString(),
  })
  await service.cancel('2')
  await assert.rejects(service.cancel('1'))
  await assert.rejects(service.cancel('other'))
  await service.fallback()
  await service.notify(root, { text: 'late', reminders: [{ id: '2', due: row.scheduledAt }] }, [])
  assert.deepEqual(sent, [])
})

test('task status and history omit native and PTC memory copies while retaining execution evidence', async (t) => {
  const { root, log, p, agents, ledger, memory } = fixture(t)
  log.push(start, user)
  const task = ledger.start('user', user.seq, 'inspect', 4)
  await p.manage(
    root,
    { action: 'delegate', taskId: task.id, workspace: 'A', key: 'a', goal: true, brief: 'Run checks' },
    () => true
  )
  const [{ sessionId }] = ledger.projects(task.id)
  const events = agents.get(sessionId)!.session.snapshotEvents()
  const emit = (type: string, data: HostEvent['data']) => events.push({ type, data, seq: events.length })
  const result = (callId: string, text: string) =>
    emit('tool/result', { message: { source: { callId }, content: [{ type: 'text', text }] } })
  emit('turn/start', {})
  emit('user/message', { source: { kind: 'goal', goalId: ledger.find(sessionId)!.goalId } })
  emit('tool/call', { name: 'bash', callId: 'check' })
  const readSeq = events.length
  emit('tool/call', { name: 'memory_read', callId: 'read', arguments: '{"path":"SUMMARY.md"}' })
  result('read', 'forgotten file body')
  result('check', 'tests passed')
  for (const name of ['memory_search', 'memory_note', 'conversation_search']) {
    emit('tool/call', { name, callId: name, arguments: 'forgotten query' })
    result(name, 'forgotten excerpt')
  }
  for (const name of ['memory_read', 'bash']) {
    const parentCallId = 'run-' + name
    const text = name === 'bash' ? 'lint passed' : 'forgotten snippet'
    emit('tool/call', { name: 'run_code', callId: parentCallId, arguments: text })
    const child = { name, parentCallId, subCallId: 'child', content: [{ type: 'text', text }] }
    emit('tool/ptc-dispatch', child)
    result(parentCallId, text)
  }
  result('orphan', 'forgotten unknown result')
  emit('tool/call', { name: 'bash', callId: 'read' })
  result('read', 'forgotten stale call')
  events.at(-1)!.sourceEventSeqs = [readSeq] // points to the old memory_read despite reuse of the call id
  emit('assistant/message', { message: { content: [{ type: 'text', text: 'done' }] } })
  const masked = events.length
  emit('assistant/message', { message: { content: [{ type: 'text', text: 'hidden' }] } })
  memory.hidden = (_session, seq) => seq === masked
  const status = await p.manage(root, { action: 'status', taskId: task.id, sessionId }, () => true)
  assert.deepEqual(
    status.evidence.map((entry) => entry.text),
    ['tests passed', 'lint passed', 'done']
  )
  const history = passages(events, { sessionId, start: 0, end: events.length - 1 })
  assert.doesNotMatch(JSON.stringify(history), /forgotten/)
  assert.match(JSON.stringify(history), /tests passed.*lint passed/)
  for (const event of events.filter(e => e.type === 'tool/result' && e.data.message?.content?.[0].text?.includes('forgotten')))
    await assert.rejects(p.manage(root, { action: 'status', taskId: task.id, sessionId, evidenceSeq: event.seq },
      () => true), /evidence_unavailable/)
})

test('task status locates older original evidence and rechecks scope, version and erasure on every page', async t => {
  const { root, p, agents, ledger, memory, config, controls, workspaces } = fixture(t)
  const task = ledger.start('user', 0, 'history', 2)
  const { row } = ledger.reserve(task.id, 'A', workspaces[0].path, 'inspect', 1)
  const { sessionId } = row
  await controls.create({ workspaceId: 'A', sessionId })
  ledger.delivered(row, 'message', 'request')
  const events = agents.get(sessionId)!.session.snapshotEvents()
  const emit = (type, data = {}) => events.push({ type, data, seq: events.length }) - 1
  const answer = text => emit('assistant/message', { message: { content: [{ type: 'text', text }] } })
  const tool = (callId, text) => {
    const call = emit('tool/call', { name: 'bash', callId })
    const seq = emit('tool/result', { message: { toolCallId: callId, content: [{ type: 'text', text }] } })
    events[seq].sourceEventSeqs = [call]
    return seq
  }
  const start = emit('turn/start')
  emit('user/message', { id: 'request', source: { kind: 'cobot' } })
  const text = 'a'.repeat(5999) + '🙂tests passed token=private-value\n' + 'b'.repeat(1950)
  const original = tool('check', text)
  for (let i = 0; i < 7; i++) tool('other-' + i, 'later ' + i)
  emit('turn/end')
  emit('turn/start')
  emit('user/message', { source: { kind: 'user' } })
  const unrelated = answer('Owner follow-up, outside this task')
  emit('turn/end')
  const sources = []
  memory.trackSources = (reader, scope, list, taskEvidence) => sources.push({ reader, scope, list, taskEvidence })
  const query = (args = {}) => p.manage(root, { action: 'status', taskId: task.id, sessionId, ...args }, () => true)
  const latest = await query()
  assert.equal(latest.evidence.length, 6)
  assert.equal(latest.evidence.at(-1).text, 'later 6')
  const older = await query({ beforeSeq: latest.nextBeforeSeq })
  assert.equal(older.evidence.length, 2)
  assert.equal(older.nextBeforeSeq, undefined)
  const preview = older.evidence[0]
  assert.equal(preview.seq, original)
  assert.equal(preview.truncated, true)
  assert.equal(preview.text, 'b'.repeat(1500))
  assert.match(preview.evidenceRef, /^[a-f0-9]{64}$/)
  const lookup = { evidenceSeq: original, evidenceRef: preview.evidenceRef }
  const first = await query(lookup)
  assert.equal(first.nextOffset, 5999)
  const rest = await query({ ...lookup, offset: first.nextOffset })
  assert.equal(rest.nextOffset, undefined)
  assert.equal(first.evidence[0].text + rest.evidence[0].text, text.replace('private-value', '[REDACTED]'))
  assert.equal(rest.evidence[0].evidenceRef, preview.evidenceRef)
  assert.deepEqual(sources.at(-1), { reader: root.id, scope: 'scope-A', taskEvidence: true, list: [{
    sessionId, taskId: task.id, project: 'scope-A', origin: 'cobot', start: original, end: original, time: 1,
  }] })
  const count = sources.length
  for (const args of [{ beforeSeq: -1 }, { beforeSeq: '9' }, { ...lookup, beforeSeq: original },
    { ...lookup, offset: 6000 }, { ...lookup, offset: -1 }, { offset: 1 }, { evidenceRef: preview.evidenceRef }])
    await assert.rejects(query(args), /invalid_input/)
  for (const evidenceSeq of [start, original - 1, unrelated, 1000])
    await assert.rejects(query({ evidenceSeq }), /evidence_unavailable/)
  await assert.rejects(query({ ...lookup, evidenceRef: latest.evidence[0].evidenceRef }), /evidence_unavailable/)
  const body = events[original].data.message!.content![0]
  body.text = text.replace('passed', 'failed')
  await assert.rejects(query({ ...lookup, offset: first.nextOffset }), /evidence_unavailable/)
  body.text = text
  memory.hidden = (_id, seq) => seq === original - 1
  await assert.rejects(query(lookup), /evidence_unavailable/)
  memory.hidden = (_id, seq) => seq === original
  await assert.rejects(query(lookup), /evidence_unavailable/)
  let reads = 0
  memory.hidden = (_id, seq) => seq === original && ++reads > 1
  await assert.rejects(query(lookup), /evidence_unavailable/)
  memory.hidden = () => false
  memory.files.pending = () => true
  await assert.rejects(query(lookup), /evidence_unavailable/)
  memory.files.pending = () => false
  memory.history.belongs = () => false
  await assert.rejects(query(lookup), /evidence_unavailable/)
  memory.history.belongs = () => true
  const inFlight = query(lookup)
  config.workspaces = ['B']
  await assert.rejects(inFlight, /unavailable/)
  assert.equal(sources.length, count, 'denied or invalid lookups cannot add evidence dependencies')
})

test('task titles stay in the UI and reports survive retries, late acknowledgements and task closure', async (t) => {
  const { root, log, p, ledger, controls, state } = fixture(t)
  log.push(start, user)
  const names = []
  controls.rename = ({ title }) => names.push(title)
  const task = ledger.start('user', user.seq, 'write', 3)
  const args = { action: 'delegate', taskId: task.id, workspace: 'A', key: 'docs',
    goal: true, rounds: 1, brief: 'Details', title: 'Update README\nprivate second line' }
  await p.manage(root, args, () => true)
  await p.manage(root, args, () => true)
  assert.deepEqual(names, ['Update README'])
  assert.equal(p.tasks(true)[0].projects[0].title, 'Update README')
  assert.doesNotMatch(JSON.stringify(await p.manage(root, { action: 'list' }, () => true)), /Update README/)
  const [row] = ledger.reports()
  assert.equal(row.owner, user.seq)
  assert.equal(taskReport(row, p.project(row), true).report.kind, 'delegated')
  ledger.reported(row, 0)
  assert.deepEqual(ledger.reports(), [])
  ledger.update(row, 'waiting', true)
  const [waiting] = ledger.reports()
  ledger.acknowledge(waiting)
  assert.equal(taskReport(waiting, p.project(waiting), false).report.kind, 'attention')
  ledger.update(row, 'running')
  ledger.update(row, 'complete', true)
  ledger.reported(waiting, waiting.revision)
  ledger.update(row, 'waiting', true)
  ledger.closeTask(task.id, 'ended')
  const reopened = new Ledger(state)
  const [finished] = reopened.reports()
  assert.equal(finished.status, 'complete')
  assert.equal(taskReport(finished, p.project(finished), false).report.project.status, 'ended')
  reopened.reported(finished, finished.revision, 4)
  assert.deepEqual(new Ledger(state).reports(), [])
})

test('uncertain delivery never replays a goal and cancellation withdraws its pending report', async (t) => {
  const { root, log, p, ledger, memory, goals } = fixture(t)
  log.push(start, user)
  const task = ledger.start('user', user.seq, 'uncertain', 3)
  const args = { action: 'delegate', taskId: task.id, workspace: 'A', key: 'job', goal: true, brief: 'Check docs' }
  memory.ctx.get('sessions').flush = async () => false
  await assert.rejects(p.manage(root, args, () => true), /delivery_uncertain/)
  const [row] = ledger.reports()
  assert.equal(row.status, 'uncertain')
  assert.equal(taskReport(row, p.project(row), false).report.kind, 'attention')
  await p.manage(root, args, () => true)
  assert.equal(goals.size, 1)
  await p.cancel(task.id)
  assert.deepEqual(ledger.reports(), [])
})

test('report only the assigned final answer, excluding tools, mixed inputs, erased evidence and later turns', t => {
  const { memory, ledger, root, log, workspaces } = fixture(t)
  const task = ledger.start('user', user.seq, 'result', 3)
  const { row } = ledger.reserve(task.id, 'A', workspaces[0].path, 'check', 1)
  const assigned = { ...row, messageId: 'message' }
  const request = { type: 'user/message', data: { id: assigned.messageId, source: { kind: 'cobot' } }, seq: 2 }
  const reply = text => ({ type: 'assistant/message', data: { message: { content: [{ type: 'text', text }] } }, seq: 4 })
  const end = { type: 'turn/end', data: { reason: { kind: 'completed' } }, seq: 5 }
  log.push(start, request, { type: 'tool/result', data: {}, seq: 3 },
    reply('Checks passed. token=secret-value'), end, start, user, reply('unrelated'), end)
  const result = () => projectAnswer(memory, assigned, root)
  assert.deepEqual(result(), { text: 'Checks passed. token=[REDACTED]', seq: 4 })
  memory.hidden = () => true
  assert.equal(result(), undefined)
  memory.hidden = () => false
  log.splice(1, 0, user)
  assert.equal(result(), undefined)
  log.splice(1, 1)
  log.splice(3, 1)
  assert.equal(result(), undefined)
})

test('completed reports keep the answer visible and only fold clearly labelled, complete command blocks', t => {
  const { ledger, workspaces, p } = fixture(t)
  const task = ledger.start('user', 0, 'direct', 2)
  const { row } = ledger.reserve(task.id, 'A', workspaces[0].path, 'doc', 1)
  ledger.delivered(row, 'message', 'dispatch', { owner: 0, language: 'en' })
  ledger.update(row, 'complete', true)
  const [done] = ledger.reports()
  const view = (answer: string) => {
    const { text, report } = taskReport(done, p.project(done), false, { seq: 4, text: answer })!
    return reportView({ text, ...report })
  }
  const details = '### Commands run\n\n```bash\ngit status\ngit diff --check\n```'
  const summary = 'Updated README.\n\n**Results**\n\nDeployment still needs approval.'
  assert.deepEqual(view('Updated README.\n\n' + details + '\n\n**Results**\n\nDeployment still needs approval.'),
    { summary, details })
  for (const answer of [
    'A short answer.', details, 'Here is the code:\n\n```bash\ngit status\n```',
    'Use these commands:\n\n' + details, 'An example:\n\n````md\n' + details + '\n````',
    'Done.\n\n' + details + '`\n\nStill needs approval.\n\n```js\nlog()\n```',
    'Done.\n\n' + details.slice(0, -1), 'Done.\n\n' + details + '\n…',
    'Ran the checks.\n\n' + details.replace('git status', 'Error: permission denied'),
  ]) assert.deepEqual(view(answer), { summary: answer })
})

test('an ordinary receipt leaves later assignment errors visible, across pages and during streaming', async t => {
  const { state, memory, root, tools, log, frame, delta, view, config } = streamingChat(t)
  installSessionStore(state, memory)
  log.push({ ...start, seq: 0 }, { ...user, seq: 1 })
  const tool = tools.flatMap(provider => provider.getAll(root)).find(t => t.name === 'cobot_task')
  const run = async args => JSON.parse(await tool.execute(args, { agent: root }))
  const { id } = await run({ action: 'start', key: 'signup' })
  const send = (workspace, worktree) => run({ action: 'delegate', taskId: id, workspace, key: workspace,
    goal: true, rounds: 1, brief: 'Signup', worktree })
  assert.ok((await send('B', false)).sessionId)
  const first = await view()
  assert.equal(first.messages.at(-1).kind, 'delegated')
  assert.equal((await send('A', true)).error, 'worktree_unavailable')
  const text = 'Backend worktree unavailable. Check DSH support.'
  frame('start', 'one')
  delta(text)
  assert.equal((await view()).draft.text, text)
  const seq = log.length
  log.push({ type: 'assistant/message', seq, data: { message: { content: [{ type: 'text', text }] } } })
  assert.deepEqual(conversation(root.session, () => true, seq).map(m => m.text), [text])
  assert.equal((await view({ cursor: first.cursor })).messages.at(-1).text, text)
  config.workspaces = ['B']
  assert.ok(!(await view()).messages.some(m => m.text === text), 'revocation still masks the explanation')
})

test('a legacy receipt releases its turn even when the next page begins with redundant assistant text', t => {
  const { root, log } = fixture(t)
  const text = (seq, body) => ({ type: 'assistant/message', seq, data: { message: { content: [{ type: 'text', text: body }] } } })
  log.push({ ...start, seq: 0 }, { ...user, seq: 1 },
    { type: 'plugin:cobot/notification', seq: 2, data: { text: 'Dispatched', workspaces: [], owner: 1 } as any },
    text(3, 'Duplicate'), { ...user, seq: 4 }, text(5, 'New answer'))
  const messages = from => conversation(root.session, () => true, from).map(m => m.text)
  assert.deepEqual(messages(0), ['Fix all projects', 'Dispatched', 'Fix all projects', 'New answer'])
  assert.deepEqual(messages(3), ['Fix all projects', 'New answer'])
})

function installSessionStore(state: State, memory: ProjectMemory) {
  const sdk = join(state.directory, 'node_modules', '@deepseek-ai', 'dsh-session-store')
  mkdirSync(sdk, { recursive: true })
  writeFileSync(join(sdk, 'index.js'), `exports.appendPluginRecord = (session, type, data) => {
    const events = session.snapshotEvents()
    events.push({ type, data, seq: events.length })
  }`)
  const get = memory.ctx.get
  memory.ctx.get = name => name === 'profileContext' ? { installAnchor: join(state.directory, 'index.js') } : get(name)
  return get
}

test('a mixed assignment keeps its Git identity while excluding the owner steer and answer from CoBot', async t => {
  const { state, memory, p, task, root, ledger, workspaces, controls, agents, binding, base } = isolatedProject(t)
  installSessionStore(state, memory)
  const { row } = ledger.reserve(task.id, 'A', workspaces[0].path, 'csv', 1)
  const { sessionId } = row
  await controls.create({ workspaceId: 'A', sessionId })
  const path = tempDirectory('checkout-')
  binding.set(sessionId, path)
  ledger.saveWorktree(row, { ...base, path, branch: 'dsh-csv' })
  memory.projects.checkoutBase = () => ({ ...base, baseBranch: 'dsh-csv' })
  ledger.delivered(row, 'message', 'dispatch', { owner: user.seq, language: 'zh' })
  const events = agents.get(sessionId)!.session.snapshotEvents()
  events.push({ type: 'workspace-root/change', seq: 0, data: { cwd: path } }, start,
    { type: 'user/message', seq: 2, data: { id: 'dispatch', source: { kind: 'cobot' } } },
    { type: 'user/message', seq: 3, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '私人追加要求' }] } },
    { type: 'assistant/message', seq: 4, data: { message: { content: [{ type: 'text', text: '私人会话结果' }] } } },
    { type: 'turn/end', seq: 5, data: { reason: { kind: 'completed' } } })
  const cobot = registerCoBot(memory.ctx, memory)
  t.after(() => cobot.close())
  await cobot.changed()
  const view = await cobot.call({ op: 'view' }, new AbortController().signal)
  const status = await p.manage(root, { action: 'status', taskId: task.id, sessionId }, () => true)
  assert.equal(status.status, 'complete')
  assert.deepEqual(status.evidence, [])
  assert.equal(view.tasks[0].projects[0].status, 'ended')
  assert.equal(view.tasks[0].projects[0].worktree.branch, 'dsh-csv')
  assert.equal(view.messages.at(-1).kind, 'attention')
  assert.doesNotMatch(JSON.stringify([view, status, await cobot.petView(new AbortController().signal)]), /私人/)
})

test('the integration verdict controls notification, pet, owner status and activity independently of turn completion', async t => {
  const head = 'b'.repeat(40)
  for (const [marker, outcome, status, kind, action, activity] of [
    ['COBOT_TEST failed', 'failed', 'failed', 'failed', 'error', 'failed'],
    ['COBOT_TEST unknown', 'unknown', 'ended', 'attention', undefined, 'partial'],
    ['Missing result marker', 'unknown', 'ended', 'attention', undefined, 'partial'],
    ['COBOT_TEST passed ' + 'c'.repeat(40), 'unknown', 'ended', 'attention', undefined, 'partial'],
    ['COBOT_TEST passed ' + head, 'passed', 'complete', 'complete', 'success', 'complete'],
    ['COBOT_TEST reviewed ' + head, 'reviewed', 'complete', 'complete', 'success', 'complete'],
  ]) await t.test(marker, async t => {
    const { state, memory, ledger, delegate, goals, agents, p, root, tools, task } = isolatedProject(t)
    installSessionStore(state, memory)
    const { sessionId } = await delegate('Verify signup')
    const row = ledger.find(sessionId)!
    ledger.saveWorktree(row, { ...ledger.worktree(sessionId)!, integration: { inputs: [
      { sessionId: 'mail', head: 'a'.repeat(40) }, { sessionId: 'csv', head: 'd'.repeat(40) },
    ] } })
    memory.projects.checkoutBase = () => ({ baseBranch: sessionId, baseCommit: head })
    const entries = []
    memory.activity = { record: fn => entries.push(fn()) }
    const cobot = registerCoBot(memory.ctx, memory)
    t.after(() => cobot.close())
    await cobot.changed()
    const before = cobot.status()
    const goal = goals.get(sessionId)
    goal.phase = 'complete'
    agents.get(sessionId)!.session.snapshotEvents().push(start,
      { type: 'user/message', seq: 2, data: { source: { kind: 'goal', goalId: goal.id } } },
      { type: 'tool/call', seq: 3, data: { callId: 'check', name: 'bash', arguments: '{"command":"npm test"}' } },
      { type: 'tool/result', seq: 4, data: { message: { toolCallId: 'check', isError: false } } },
      { type: 'assistant/message', seq: 5, data: { message: { content: [{ type: 'text', text: marker + '\nChecked CSV.' }] } } },
      { type: 'turn/end', seq: 6, data: { reason: { kind: 'completed' } } })
    await cobot.changed()
    const frame = petFrame(before, cobot.status(), {})
    assert.equal(ledger.find(sessionId)?.status, 'complete')
    assert.equal(ledger.worktree(sessionId)?.integration?.outcome, outcome)
    assert.equal(p.tasks(true)[0].projects[0].status, status)
    if (status !== 'complete') {
      const tool = tools.flatMap(provider => provider.getAll(root)).find(tool => tool.name === 'cobot_task')
      const result = JSON.parse(await tool.execute({ action: 'results', taskId: task.id }, { agent: root }))
      assert.equal(result.projects[0].status, status)
      assert.match(result.projects[0].report, /Checked CSV/)
    }
    assert.equal(frame?.kind, kind)
    assert.equal(frame?.action, action)
    const pet = await new PetAssistant(cobot).view(new AbortController().signal)
    assert.equal(pet.tasks[0].status, status)
    assert.match(pet.messages.at(-1).text, /Checked CSV/)
    assert.equal(entries.at(-1).report, kind)
    assert.equal(entries.at(-1).status, activity)
    memory.hidden = () => true
    assert.doesNotMatch(JSON.stringify(await cobot.petView(new AbortController().signal)), /Checked CSV/)
  })
})

test('an approval card belongs only to the current authorized assignment and undecided tool call', async t => {
  const { state, memory, ledger, controls, workspaces, agents, config } = fixture(t)
  installSessionStore(state, memory)
  memory.permits = () => true
  memory.writable = () => true
  const task = ledger.start('user', 0, 'approval', 3)
  const { row } = ledger.reserve(task.id, 'A', workspaces[0].path, 'job', 1)
  const { sessionId } = row
  await controls.create({ workspaceId: 'A', sessionId })
  ledger.delivered(row, 'message', 'dispatch', { owner: 0, language: 'zh' })
  const events = agents.get(sessionId)!.session.snapshotEvents()
  events.push({ ...start, seq: 0 },
    { type: 'user/message', seq: 1, data: { id: 'dispatch', source: { kind: 'cobot', taskId: task.id } } },
    { type: 'tool/call', seq: 2, data: { callId: 'call', name: 'write', arguments: 'private arguments' } },
    { type: 'approval/asked', seq: 3, data: { id: 'A', toolName: 'write', callId: 'call' } })
  const cobot = registerCoBot(memory.ctx, memory)
  t.after(() => cobot.close())
  const request = { op: 'approvalCurrent', room: 'cobot', sessionId, taskId: task.id, callId: 'call', toolName: 'write' }
  const probe = (more = {}) => cobot.call({ ...request, ...more }, new AbortController().signal)
  assert.deepEqual(await probe(), { current: true })
  for (const patch of [{ taskId: 'unrelated' }, { callId: 'previous' }, { toolName: 'bash' }])
    assert.deepEqual(await probe(patch), { current: false })
  const input = events[1]
  for (const source of [{ kind: 'cobot', taskId: 'other' }, { kind: 'cobot', taskId: task.id, principal: 'remote' }]) {
    events[1] = { ...input, data: { ...input.data, source } }
    assert.deepEqual(await probe(), { current: false })
  }
  events[1] = input
  events[2].data.name = 'run_code'
  assert.deepEqual(await probe(), { current: false })
  events[2].data.name = 'write'
  config.workspaces = []
  assert.deepEqual(await probe(), { current: false })
  config.workspaces = ['A']
  memory.hidden = (_, seq) => seq === 2
  assert.deepEqual(await probe(), { current: false })
  memory.hidden = () => false
  events.push({ ...user, seq: 4 })
  assert.deepEqual(await probe(), { current: false })
  events.pop()
  assert.deepEqual(await probe(), { current: true })
  events.push({ type: 'approval/decided', seq: 4, data: { id: 'A' } })
  assert.deepEqual(await probe(), { current: false })
})

test('live approvals update the main task without chat reminders or scheduled model calls', async t => {
  const { state, memory, root, ledger, config, log, controls, workspaces, agents, p, listeners, scheduler } = fixture(t)
  installSessionStore(state, memory)
  config.dailyBudget = 20
  const task = ledger.start('user', 0, 'approval', 3)
  const { row } = ledger.reserve(task.id, 'A', workspaces[0].path, 'job', 1)
  await controls.create({ workspaceId: 'A', sessionId: row.sessionId })
  ledger.delivered(row, 'message', 'dispatch', { owner: 0, language: 'zh' })
  const agent = agents.get(row.sessionId)!
  agent.status = 'running'
  const events = agent.session.snapshotEvents()
  const emit = (type, data) => events.push({ type, seq: events.length, data })
  const ask = id => emit('approval/asked', { id, toolName: 'write', callId: 'tool-' + id, reason: 'private reason' })
  emit('turn/start', {})
  emit('user/message', { id: 'dispatch', source: { kind: 'cobot' } })
  ask('A')
  controls.state = async () => ({ pendingInput: ['approval'] })
  await scheduler().reconcile()
  const cobot = registerCoBot(memory.ctx, memory)
  t.after(() => cobot.close())
  const tick = async () => {
    const messages = [scheduled.data]
    return (await listeners.get('agent/pre-step')({ agent: root, messages, step: 1 },
      () => ({ kind: 'enter', messages }))).messages.length
  }
  const count = kind => log.filter(event => event.data.kind === kind).length
  const dispatch = () => ledger.find(row.sessionId)!
  await cobot.changed()
  assert.equal(count('attention'), 0)
  assert.equal(cobot.status().activity, 'waiting')
  assert.equal(cobot.status().notification?.kind, 'attention')
  assert.equal(p.tasks(true)[0].projects[0].approval, true)
  assert.equal(p.tasks()[0].projects[0].approval, true)
  await cobot.changed()
  assert.equal(count('attention'), 0)
  assert.equal(ledger.reports().length, 0)
  assert.equal(dispatch().pending, 0)
  assert.equal(await tick(), 0)
  assert.equal(await tick(), 0)
  assert.equal(state.get('cobotBudget', { count: 0 }).count, 0)
  assert.doesNotMatch(JSON.stringify(state.get('cobotApproval:' + row.sessionId, null)), /private reason|tool-A/)
  const ctxGet = memory.ctx.get
  const pending = [{ event: 'approval/request', agentId: agent.id }]
  memory.ctx.get = name => name === 'typertGateway' ? { getPendingRemoteEvents: () => pending } : ctxGet(name)
  assert.equal(await tick(), 0)
  pending.push({ event: 'user-questions/request', agentId: agent.id })
  assert.equal(await tick(), 1)
  pending.length = 0 // the gateway can settle before the audit event reaches the log
  assert.equal(await tick(), 1)
  memory.ctx.get = ctxGet
  agent.inbox!.nextTurn.push(user.data)
  assert.equal(await tick(), 1)
  agent.inbox!.nextTurn.pop()
  await p.manage(root, { action: 'plan', text: task.id + ' verify' }, () => true)
  assert.equal(await tick(), 1)
  await p.manage(root, { action: 'plan', text: '' }, () => true)
  assert.equal(await tick(), 0)
  // Two observations can both say 'waiting' while referring to different approvals.
  emit('approval/decided', { id: 'A', outcome: 'allowed-once' })
  ask('B')
  assert.equal(await tick(), 1)
  await cobot.changed()
  assert.equal(count('attention'), 0)
  assert.equal(dispatch().status, 'waiting')
  assert.equal(dispatch().pending, 0)
  assert.equal(await tick(), 0)
  // A different payload cannot reuse a matching ID and event index.
  events.at(-1)!.data.reason = 'changed request'
  assert.equal(await tick(), 1)
  await cobot.changed()
  assert.equal(count('attention'), 0)
  assert.equal(await tick(), 0)
  emit('approval/decided', { id: 'B', outcome: 'rejected' })
  controls.state = async () => ({ pendingInput: [] })
  assert.equal(await tick(), 1)
  await cobot.changed()
  assert.equal(dispatch().status, 'running')
  assert.equal(p.tasks(true)[0].projects[0].approval, undefined)
  agent.status = 'idle'
  emit('assistant/message', { message: { content: [{ type: 'text', text: 'Verified.' }] } })
  emit('turn/end', { reason: { kind: 'completed' } })
  await cobot.changed()
  await cobot.changed()
  assert.equal(count('complete'), 1)
  assert.equal(count('delegated'), 1)
  assert.equal(await tick(), 0)
})

test('desktop alerts are content-free, ignore heartbeat and recheck grants', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date(2026, 1, 1, 23, 45).getTime() })
  const { state, memory, root, config, workspaces, schedule, scheduler } = fixture(t)
  installSessionStore(state, memory)
  const service = scheduler()
  await service.reconcile()
  const create = () => service.manage({
    action: 'create', type: 'reminder', title: 'private title', text: 'private reminder',
    timing: { kind: 'after', after_seconds: 60 },
  }, [workspaces[0].path], user)
  await create()
  await create()
  const cobot = registerCoBot(memory.ctx, memory)
  t.after(() => cobot.close())
  const pet = new PetAssistant(cobot)
  const signal = new AbortController().signal
  const panel = await pet.view(signal)
  assert.ok(!('schedules' in panel))
  assert.doesNotMatch(JSON.stringify(panel), /private title/)
  await assert.rejects(pet.command({ type: 'cancelSchedule', id: '3' }, 'zh', signal), /invalid_input/)
  assert.ok(schedule.has('3'))
  await cobot.call({ op: 'cancelSchedule', scheduleId: '3' }, signal)
  assert.equal(schedule.has('3'), false)
  async function deliver(id: string) {
    const row = schedule.get(id)
    row.status = 'ended'
    row.lastDelivery = { messageId: 'alert-' + id, scheduledAt: row.scheduledAt }
    row.records = [{ ...row.lastDelivery, targetSessionId: root.id, deliveredAt: new Date(1).toISOString() }]
    await cobot.changed()
  }
  await deliver('2')
  const alert = cobot.status().reminder
  assert.equal(alert?.kind, 'reminder')
  assert.equal(typeof alert?.at, 'number')
  assert.doesNotMatch(JSON.stringify(cobot.status()), /private/)
  assert.match(JSON.stringify(await pet.view(signal)), /private reminder/)
  config.workspaces = ['B']
  assert.equal(cobot.status().reminder, undefined)
  assert.doesNotMatch(JSON.stringify(await pet.view(signal)), /private/)
  config.workspaces = ['A']
  await create()
  await deliver('3')
  assert.equal(cobot.status().reminder?.kind, 'reminder')
  assert.equal((await pet.view(signal)).messages.length, 2)
})

test('a project finishing while its dispatch card flushes is reported before waking the assistant', async t => {
  const { ledger, scheduler, memory, state, root, workspaces, agents, controls, log, listeners, api } = fixture(t)
  const get = installSessionStore(state, memory)
  await scheduler().reconcile()
  const task = ledger.start('user', 0, 'fast', 1, { session: root.session })
  const { row } = ledger.reserve(task.id, 'A', workspaces[0].path, 'check', 1)
  await controls.create({ workspaceId: 'A', sessionId: row.sessionId })
  ledger.delivered(row, 'message', 'dispatch', { owner: 0, language: 'en' })
  const { session } = agents.get(row.sessionId)!
  const end = { type: 'turn/end', seq: 4, data: { reason: { kind: 'completed' } } }
  get('sessions').flush = async () => {
    if (log.length === 1) {
      session.snapshotEvents().push(start,
        { type: 'user/message', seq: 2, data: { id: 'dispatch', source: { kind: 'cobot' } } },
        { type: 'assistant/message', seq: 3, data: { message: { content: [{ type: 'text', text: 'Checked' }] } } }, end)
      listeners.get('session/event')(session, end)
    }
    return true
  }
  const wakeups = []
  api.submit = async () => { wakeups.push(ledger.projects(task.id)[0].resultSeq) }
  const cobot = registerCoBot(memory.ctx, memory)
  t.after(() => cobot.close())
  await cobot.changed()
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(wakeups, [3])
  assert.equal(ledger.reports().length, 0)
})

for (const outcome of ['complete', 'blocked', 'slow']) {
  test('a partial success preserves the host event slot until the sibling is ' + outcome, async t => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
    const { ledger, scheduler, sent, workspaces } = fixture(t)
    const service = scheduler()
    await service.reconcile()
    const task = ledger.start('user', 1, 'check', 3)
    const [first, second, third] = workspaces.map(({ id, path }) => {
      const { row } = ledger.reserve(task.id, id, path, 'check', 1)
      ledger.delivered(row, 'message', id)
      return row
    })
    const poll = () => service.submit(ledger.watching().filter(row => row.pending))
    ledger.update(first, 'complete', true)
    await poll()
    assert.equal(ledger.find(first.sessionId)?.pending, 1)
    t.mock.timers.tick(9000)
    ledger.update(second, outcome === 'blocked' ? 'blocked' : 'complete', true)
    await poll()
    if (outcome !== 'blocked') {
      assert.deepEqual(sent, [])
      if (outcome === 'slow') t.mock.timers.tick(1000)
      else ledger.update(third, 'complete', true)
      await poll()
    }
    assert.deepEqual(sent, ['[CoBot event] ' + task.id])
    assert.equal(ledger.find(first.sessionId)?.pending, 0)
    assert.equal(ledger.find(second.sessionId)?.pending, 0)
    if (outcome === 'slow') {
      ledger.update(third, 'complete', true)
      await poll()
      assert.equal(ledger.find(third.sessionId)?.pending, 1)
      assert.equal(sent.length, 1)
      t.mock.timers.tick(60000)
      await poll()
      assert.equal(sent.length, 2)
    }
    assert.equal(ledger.find(third.sessionId)?.pending, 0)
  })
}

test('a project event can summarize its settled task once using only visible assignment receipts', async t => {
  const { state, memory, root, ledger, controls, agents, workspaces, log, tools, scheduler, config } = fixture(t)
  installSessionStore(state, memory)
  await scheduler().reconcile()
  const cobot = registerCoBot(memory.ctx, memory)
  t.after(() => cobot.close())
  const invoke = async (name, args) => JSON.parse(await tools.flatMap(p => p.getAll(root))
    .find(t => t.name === name).execute(args, { agent: root }))
  const view = () => cobot.call({ op: 'view' }, new AbortController().signal) as Promise<any>
  const task = ledger.start('user', 0, 'docs', 3, { session: root.session })
  const taskId = task.id
  const text = 'Both guides agree on the installation steps. No tests were necessary.'
  const notify = () => invoke('cobot_notify', { taskId, text })
  const rows = []
  for (const { id, path } of workspaces.slice(0, 2)) {
    const { row } = ledger.reserve(taskId, id, path, 'docs', 1)
    await controls.create({ workspaceId: id, sessionId: row.sessionId })
    ledger.delivered(row, 'message', 'dispatch', { owner: 0, language: 'en' })
    agents.get(row.sessionId)!.session.snapshotEvents().push(start,
      { type: 'user/message', seq: 2, data: { id: 'dispatch', source: { kind: 'cobot' } } },
      { type: 'assistant/message', seq: 3, data: { message: { content: [{ type: 'text', text: 'Checked guide ' + id }] } } },
      { type: 'turn/end', seq: 4, data: { reason: { kind: 'completed' } } })
    rows.push(row)
  }
  const event = id => log.push({ ...start, seq: log.length }, { ...scheduled, seq: log.length + 1,
    data: { ...scheduled.data, content: [{ type: 'text', text: reminderText(heartbeat.en.prompt) +
      '\nsource_input_json: ' + JSON.stringify('[CoBot event] ' + id) }] } })
  event(taskId)
  ledger.update(rows[0], 'complete', true)
  ledger.update(rows[1], 'running')
  agents.get(rows[1].sessionId)!.status = 'running'
  await cobot.changed()
  assert.deepEqual(await notify(), { published: false })
  agents.get(rows[1].sessionId)!.status = 'idle'
  ledger.update(rows[1], 'complete', true)
  await cobot.changed()
  event('another-task')
  assert.deepEqual(await notify(), { published: false })
  event(taskId)
  const result = await invoke('cobot_task', { action: 'results', taskId })
  assert.deepEqual(result.projects.map(p => p.report.split('\n').at(-1)).sort(), ['Checked guide A', 'Checked guide B'])
  assert.deepEqual(await notify(), { published: true })
  await notify()
  const messages = (await view()).messages
  const summaries = messages.filter(m => m.text === text)
  assert.equal(summaries.length, 1)
  assert.deepEqual(summaries[0].taskIds, [taskId])
  assert.deepEqual(summaries[0].covers, messages.filter(m => m.kind === 'complete').map(m => m.id))
  config.workspaces = ['B']
  assert.doesNotMatch(JSON.stringify(await view()), /Both guides|Checked guide A/)
  config.workspaces = ['A', 'B']
  memory.hidden = (id, seq) => id === rows[1].sessionId && seq === 3
  assert.doesNotMatch(JSON.stringify(await view()), /Both guides|Checked guide B/)
  assert.deepEqual(await notify(), { published: false })
})

test('a progress bubble is tied to the committed task notice and expires independently of the chat', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { state, memory, root, ledger, controls, workspaces, log, tools } = fixture(t)
  installSessionStore(state, memory)
  const task = ledger.start('user', 0, 'direct', 2)
  const { row } = ledger.reserve(task.id, 'A', workspaces[0].path, 'doc', 1)
  await controls.create({ workspaceId: 'A', sessionId: row.sessionId })
  ledger.delivered(row, 'message', 'dispatch', { owner: 0, language: 'zh' })
  ledger.update(row, 'running')
  log.push({ ...start, seq: 0 })
  const cobot = registerCoBot(memory.ctx, memory)
  t.after(() => cobot.close())
  const tool = tools.flatMap(provider => provider.getAll(root)).find(tool => tool.name === 'cobot_notify')
  const args = { sessionId: row.sessionId, text: 'I finished the draft and started checking the links.',
    preview: 'The draft is ready. I’m checking the links.' }
  assert.deepEqual(JSON.parse(await tool.execute(args, { agent: root })), { published: true })
  const { notification } = cobot.status()
  assert.equal(notification?.kind, 'progress')
  assert.equal(cobot.petPreview(notification!.at), args.preview)
  assert.ok(!JSON.stringify(state.get('cobotNotification', {})).includes(args.preview))
  t.mock.timers.tick(30_001)
  assert.equal(cobot.petPreview(notification!.at), undefined)
  assert.equal(conversation(root.session, () => true).at(-1)?.text, args.text)
})

test('desktop previews do not become search or extraction evidence alongside the original message', () => {
  const args = { text: 'The build has finished.', preview: 'You can review the build now.' }
  const event = { seq: 0, type: 'tool/call', data: { name: 'cobot_notify', arguments: JSON.stringify(args) } }
  const range = { start: 0, end: 0, sessionId: 'root' }
  const [part] = passages([event], range)
  assert.equal(part.text, 'cobot_notify ' + JSON.stringify({ text: args.text }))
  event.data.arguments = event.data.arguments.slice(0, -1)
  assert.ok(!JSON.stringify(passages([event], range)).includes(args.preview))
})

test('only a host-scheduled briefing produces a desktop briefing alert', async t => {
  const { state, memory, root, log, tools, scheduler, workspaces, config } = fixture(t)
  installSessionStore(state, memory)
  const service = scheduler()
  await service.reconcile()
  await service.manage({
    action: 'create', type: 'briefing', title: 'private title', text: 'summary', timing: { kind: 'daily' },
  }, [workspaces[0].path], user)
  const cobot = registerCoBot(memory.ctx, memory)
  t.after(() => cobot.close())
  const tool = tools.flatMap(provider => provider.getAll(root)).find(t => t.name === 'cobot_notify')
  const hint = '有两份材料等你确认。'
  const publish = async (preview?: unknown) => assert.deepEqual(JSON.parse(await tool.execute({ text: 'private result', preview }, { agent: root })),
    { published: true })
  log.push(start, scheduled)
  await publish(hint)
  assert.equal(cobot.status().reminder, undefined)
  assert.equal(cobot.petPreview(cobot.status().latest!), undefined)
  const event = { ...scheduled, seq: 6, data: { ...scheduled.data, id: 'daily',
    content: [{ type: 'text', text: '[SCHEDULE REMINDER]\nHost\nschedule_id_json: "2"\nBriefing' }] } }
  log.push({ ...start, seq: 5 }, event)
  service.capture(event)
  await publish()
  assert.equal(cobot.status().reminder?.kind, 'briefing')
  assert.doesNotMatch(JSON.stringify(cobot.status()), /private/)
  assert.equal(cobot.petPreview(cobot.status().latest!), undefined, 'Legacy text alone is never used as a bubble')
  await publish('https://example.org/secret')
  assert.equal(cobot.petPreview(cobot.status().latest!), undefined)
  await publish(hint)
  const at = cobot.status().reminder!.at
  assert.equal(cobot.petPreview(at), hint)
  assert.ok(!JSON.stringify(await cobot.call({ op: 'status' }, new AbortController().signal)).includes(hint))
  assert.ok(!JSON.stringify(await new PetAssistant(cobot).view(new AbortController().signal)).includes(hint))
  assert.ok(!JSON.stringify(state.db.prepare('SELECT value FROM settings').all()).includes(hint))
  state.set('petOptions', { previews: false })
  assert.equal(cobot.petPreview(at), undefined)
  state.set('petOptions', {})
  const seq = log.at(-1)!.seq
  memory.ranges = () => [{ sessionId: root.id, start: seq, end: seq }]
  assert.equal(cobot.petPreview(at), undefined)
  memory.ranges = () => []
  assert.equal(cobot.petPreview(at), hint)
  config.workspaces = ['B']
  assert.equal(cobot.status().reminder, undefined)
  assert.equal(cobot.petPreview(at), undefined)
})

test('a failed result flush retries once and revoked reports leave cached pages', async t => {
  const { state, memory, root, ledger, controls, config, workspaces, agents, log } = fixture(t)
  const get = installSessionStore(state, memory)
  const task = ledger.start('user', 0, 'direct', 2)
  const { row } = ledger.reserve(task.id, 'A', workspaces[0].path, 'doc', 1)
  await controls.create({ workspaceId: 'A', sessionId: row.sessionId })
  ledger.delivered(row, 'message', 'dispatch', { owner: 0, language: 'zh' })
  const events = agents.get(row.sessionId).session.snapshotEvents()
  const details = '**实际执行的核心命令**\n\n```bash\ngit diff --check\ngit status --short\n```'
  const text = 'Verified update\n\n' + details + '\n\n部署失败，尚未上线。'
  events.push(start,
    { type: 'user/message', seq: 2, data: { id: 'dispatch', source: { kind: 'cobot' } } },
    { type: 'assistant/message', seq: 3, data: { message: { content: [{ type: 'text', text }] } } },
    { type: 'turn/end', seq: 4, data: { reason: { kind: 'completed' } } })
  ledger.update(row, 'complete', true)
  const cobot = registerCoBot(memory.ctx, memory)
  t.after(() => cobot.close())
  const call = (op, cursor?) => cobot.call({ op, cursor }, new AbortController().signal) as Promise<any>
  get('sessions').flush = async () => log.length === 1
  await cobot.changed()
  assert.equal(ledger.reports().length, 1)
  get('sessions').flush = async () => true
  await cobot.changed()
  await cobot.changed()
  assert.equal(ledger.reports().length, 0)
  assert.equal(log.length, 2)
  const page = await call('view')
  assert.deepEqual(page.messages.map(m => m.kind), ['delegated', 'complete'])
  assert.ok(page.messages[1].text.endsWith(text))
  assert.equal(page.messages[1].summary, 'Verified update\n\n部署失败，尚未上线。')
  assert.equal(page.messages[1].details, details)
  assert.ok(!('details' in log[1].data) && !('summary' in log[1].data))
  assert.match((await call('status')).preview.text, /Verified update/)
  assert.equal((await call('status')).notification.kind, 'complete')
  memory.hidden = () => true
  const erased = await call('view', page.cursor)
  assert.doesNotMatch((await call('status')).preview.text, /Verified update/)
  assert.equal(erased.reset, true)
  assert.doesNotMatch(JSON.stringify(erased), /Verified update|git diff --check|部署失败/)
  memory.hidden = () => false
  get('workspaceRegistry').archivedSessionIds = [row.sessionId]
  const archived = await call('view', page.cursor)
  assert.equal(archived.reset, true)
  assert.deepEqual(archived.messages, [])
  assert.equal((await call('status')).preview, undefined)
  assert.equal((await call('status')).notification, undefined)
  assert.equal(root.id, (await call('status')).sessionId)
})

async function skillFixture(t: TestContext) {
  const { memory: host, root, log, workspaces, tools } = fixture(t)
  const memory = new ProjectMemory(host.ctx, tempDirectory('cobot-skills-'), async () => assert.fail('no model call'))
  t.after(() => memory.close())
  const get = installSessionStore(memory.state, memory)
  const denied = new Set<string>()
  const services = memory.ctx.get
  memory.ctx.get = name => name === 'remoteAccess'
    ? { allows: ({ id }) => !denied.has(id) } : services(name)
  // DSH exposes path and title via getters on the workspace prototype.
  const { path, id } = workspaces[0]
  workspaces[0] = Object.create({ get path() { return path }, get title() { return 'App' } }, { id: { value: id } })
  const scope = memory.project(path)!.id
  memory.state.set('cobotSession', root.id)
  memory.state.set('cobotLanguage', 'zh')
  await memory.update({ skillsEnabled: true, workspaces: [id] })
  const cobot = memory.cobot = registerCoBot(memory.ctx, memory)
  const call = (op: string, args = {}) => cobot.call({ op, ...args }, new AbortController().signal) as Promise<any>
  const name = 'cobot-learned-release-check'
  const propose = (sessionId: string, automatic = true) => memory.skills.propose(scope,
    { name: automatic ? name : name + '-manual', description: 'Check release', body: 'Private instructions' },
    { sessionId, origin: 'user', start: 0, end: 5, time: 123, provider: 'local' }, automatic)
  return { memory, cobot, call, log, scope, name, propose, path, denied, tools, sessions: get('sessions') }
}

test('Main CoBot uses its own live skill selection independently of learning and other assistants', async t => {
  const { memory, call, log, scope, denied } = await skillFixture(t)
  const root = memory.ctx.agents.get('root')!
  const workspace = memory.settings().workspaces[0]
  const skill = (args: Record<string, unknown>) => invoke(memory, root, 'memory_skill', args) as Promise<any>
  const list = async () => (await skill({ action: 'list' })).records
  const select = (add: string[], remove: string[] = []) =>
    call('crew', { action: 'setSkills', room: 'cobot', changes: { add, remove } })
  await memory.update({ skillsEnabled: false })
  memory.skills.change(scope, { op: 'install', name: 'publish', body: 'Check access.', description: 'Preview' })
  memory.skills.change('global', { op: 'create', name: 'publish', body: 'Other steps.', description: 'Personal' })
  const project = memory.skills.list(scope)[0].id
  const personal = memory.skills.list('global')[0].id
  const bundled = 'bundled:cobot-avatar-creator'
  log.push(start, user)
  assert.deepEqual(await list(), [])
  await select([project])
  const rows = await list()
  assert.deepEqual(rows.map(r => r.id), [project])
  assert.equal(rows[0].workspace, workspace)
  assert.equal(rows[0].body, undefined)
  assert.equal((await skill({ action: 'read', id: project })).body, 'Check access.')
  await assert.rejects(skill({ action: 'read', id: personal }), /unavailable/)
  denied.add(workspace)
  await assert.rejects(skill({ action: 'read', id: project }), /unavailable/)
  denied.delete(workspace)
  await select([bundled], [project])
  await assert.rejects(skill({ action: 'read', id: project }), /unavailable/)
  await memory.update({ enabled: false })
  assert.match((await skill({ action: 'read', workspace, id: bundled })).body, /cobot-avatar-creator/)
  denied.add(workspace)
  await assert.rejects(skill({ action: 'read', workspace, id: bundled }), /unavailable/)
})

test('Main CoBot reads assigned project skill references from their live source while authorized', async t => {
  const { memory, call, log, scope, denied, tools, path: checkout } = await skillFixture(t)
  const agent = memory.ctx.agents.get('root')!
  const workspace = memory.settings().workspaces[0]
  const root = join(checkout, '.agents', 'skills')
  const folder = join(root, 'publish')
  const file = join(folder, 'SKILL.md')
  const path = 'references/check.md'
  mkdirSync(join(folder, 'references'), { recursive: true })
  writeFileSync(file, '---\nname: publish\ndescription: Preview\n---\n\nCheck access.')
  writeFileSync(join(folder, path), 'Local checklist\ntoken=example-value')
  memory.skills.link(scope, { root, file }, { name: 'publish', description: 'Preview', body: 'Check access.' })
  const { id, name } = memory.skills.list(scope, true)[0]
  log.push(start, user)
  registerMemoryTools(memory)
  const tool = tools.flatMap(provider => provider.getAll(agent)).find(tool => tool.name === 'memory_skill')
  assert.deepEqual(tool.parameters.properties.path, { type: 'string' })
  assert.deepEqual(tool.parameters.properties.offset, { type: 'integer', minimum: 0 })
  const skill = async (args: Record<string, unknown>) => JSON.parse(await tool.execute(args, { agent }))
  const read = (options = {}) => skill({ action: 'read', id, ...options })
  assert.deepEqual(await read({ path }), { status: 'unavailable' })
  await call('crew', { action: 'setSkills', room: 'cobot', skillIds: [id] })
  const [summary] = (await skill({ action: 'list' })).records
  assert.deepEqual(summary, { id, name, workspace, workspaceTitle: 'App', description: 'Preview' })
  const steps = await read()
  assert.deepEqual(steps, { ...summary, body: 'Check access.', resources: [path], guidance: steps.guidance })
  assert.match(steps.guidance, /memory_skill/)
  assert.ok(!JSON.stringify(steps).includes(root))
  const page = await read({ path })
  assert.equal(page.content, 'Local checklist\ntoken=[REDACTED]')
  assert.equal(page.path, path)
  assert.equal(page.body, undefined)
  writeFileSync(join(folder, path), 'Current checklist')
  assert.equal((await read({ path, offset: 8 })).content, 'checklist')
  assert.deepEqual(await read({ path: 'absent.md' }), { status: 'unavailable' })
  denied.add(workspace)
  assert.deepEqual(await read({ path }), { status: 'unavailable' })
  denied.delete(workspace)
  unlinkSync(file)
  assert.deepEqual(await read({ path }), { status: 'unavailable' })
  assert.deepEqual((await skill({ action: 'list' })).records, [])
})

test('CoBot delivers a skill reminder only once across retries', async t => {
  const { memory, cobot, call, log, scope, name, propose, path, sessions } = await skillFixture(t)
  propose('manual', false)
  propose('first')
  await cobot.changed()
  assert.equal((await call('view')).skillSuggestions, undefined)
  assert.equal(log.length, 0)
  sessions.flush = async () => false
  propose('second')
  await cobot.changed()
  const pending = await call('view')
  assert.equal(pending.skillSuggestions.length, 1)
  assert.deepEqual(pending.tasks, [])
  assert.deepEqual(pending.messages, [])
  assert.equal(log.length, 1)
  assert.equal(cobot.status().reminder, undefined)
  sessions.flush = async () => true
  await cobot.changed()
  const delivered = await call('view', { cursor: pending.cursor })
  const [card] = delivered.skillSuggestions
  assert.equal(card.workspaceTitle, 'App')
  assert.equal(card.name, name)
  assert.equal(delivered.messages.length, 1)
  assert.deepEqual(delivered.messages[0].skill, card)
  assert.match((await call('status')).preview.text, /Check release/)
  const at = cobot.status().latest
  assert.deepEqual(cobot.status().reminder, { kind: 'skill', at })
  assert.equal(cobot.status().activeCount, 0)
  assert.deepEqual(log[0].data, { keys: ['skill/' + card.id], text: '', workspaces: [] })
  await memory.update({ skillsEnabled: false })
  const disabled = await call('view', { cursor: delivered.cursor })
  assert.equal(disabled.reset, true)
  assert.deepEqual(disabled.messages, [])
  assert.equal(disabled.skillSuggestions, undefined)
  assert.equal(cobot.status().reminder, undefined)
  await memory.update({ skillsEnabled: true })
  await cobot.changed()
  assert.equal(log.length, 1)
  assert.equal(cobot.status().latest, at)
  const action = { id: card.id, version: card.version, action: 'review' }
  assert.deepEqual((await call('skillSuggestion', action)).destination,
    { workspaceId: 'A', workspacePath: path, scopeId: scope, entry: name, version: card.version, proposal: true })
  await call('skillSuggestion', { ...action, action: 'dismiss' })
  assert.deepEqual((await call('view')).messages, [])
  assert.equal((await call('view')).skillSuggestions, undefined)
  assert.equal((await call('status')).preview, undefined)
  assert.equal(memory.skills.list(scope).length, 1)
  propose('third')
  propose('fourth')
  await cobot.changed()
  await assert.rejects(call('skillSuggestion', { ...action, action: 'dismiss' }), /conflict/)
  const [next] = (await call('view')).skillSuggestions
  assert.notEqual(next.id, card.id)
  assert.equal(log.length, 2)
  memory.skills.change(scope, { op: 'approve', name, version: next.version })
  assert.equal((await call('view')).skillSuggestions, undefined)
  assert.equal(cobot.status().reminder, undefined)
})

test('CoBot rechecks skill sources and grants before showing or acting on a delivered suggestion', async t => {
  const { propose, cobot, call, denied, memory } = await skillFixture(t)
  propose('first')
  propose('second')
  await cobot.changed()
  const { cursor, skillSuggestions: [card] } = await call('view')
  for (const id of ['second', 'A']) {
    denied.add(id)
    const hidden = await call('view', { cursor })
    assert.equal(hidden.reset, true)
    assert.deepEqual(hidden.messages, [])
    assert.equal(hidden.skillSuggestions, undefined)
    assert.equal((await call('status')).preview, undefined)
    assert.equal(cobot.status().reminder, undefined)
    for (const action of ['review', 'dismiss'])
      await assert.rejects(call('skillSuggestion', { id: card.id, version: card.version, action }), /conflict/)
    denied.clear()
  }
  assert.equal(memory.skills.suggestions().length, 1)
})

test('Revoking a skill source during flush leaves no unread reminder and does not duplicate the journal on retry', async t => {
  const { propose, cobot, call, denied, sessions, log } = await skillFixture(t)
  propose('first')
  propose('second')
  sessions.flush = async () => { denied.add('first'); return true }
  await cobot.changed()
  assert.equal(log.length, 1)
  assert.equal(cobot.status().latest, 0)
  assert.equal(cobot.status().reminder, undefined)
  denied.clear()
  assert.deepEqual((await call('view')).messages, [])
  sessions.flush = async () => true
  await cobot.changed()
  assert.equal(log.length, 1)
  assert.equal((await call('view')).messages.length, 1)
  assert.equal(cobot.status().reminder?.kind, 'skill')
})

test('only direct chat can propose a change and a tool call cannot approve it', async t => {
  const { memory, state, log, root, scheduler, listeners, tools } = fixture(t)
  state.set('cobotConnectors', { github: { origin: 'connector:test', identity: 'fixture', write: 'grant' } })
  const cobot = registerCoBot(memory.ctx, memory)
  t.after(() => cobot.close())
  await scheduler().reconcile()
  const tool = tools.flatMap(provider => provider.getAll(root)).find(tool => tool.name === 'cobot_connector')
  const params = { action: 'close', repo: 'demo/signup', number: 23 }
  const run = async () => JSON.parse(await tool.execute({ operation: 'propose', app: 'github', params }, { agent: root }))
  log.push(start, scheduled)
  listeners.get('session/event')(root.session, scheduled)
  assert.deepEqual(await run(), { error: 'direct_request_required' })
  log.splice(1, 1, user)
  const preview = await run()
  assert.equal(preview.status, 'pending')
  const list = async () => JSON.parse(await tool.execute({ operation: 'list' }, { agent: root }))
  assert.deepEqual((await list()).changes, [{ ...preview, ...params, app: 'github' }])
  await cobot.call({ op: 'connectorDecision', action: 'dismiss', id: preview.id }, new AbortController().signal)
  assert.deepEqual((await list()).changes, [])
})

test('forgetting a source turn invalidates a write preview, including its ID and tool listing', async t => {
  const { memory, state, log, root, tools } = fixture(t)
  state.set('cobotConnectors', { github: { origin: 'connector:test', identity: 'fixture', write: 'grant' } })
  const cobot = registerCoBot(memory.ctx, memory)
  t.after(() => cobot.close())
  log.push(start, user)
  const tool = tools.flatMap(provider => provider.getAll(root)).find(tool => tool.name === 'cobot_connector')
  const params = { action: 'release', repo: 'demo/signup', tag: 'v1.0', text: 'Private draft' }
  const run = async operation => JSON.parse(await tool.execute({ operation, app: 'github', params }, { agent: root }))
  const call = args => cobot.call(args, new AbortController().signal)
  const { id } = await run('propose')
  assert.ok(id)
  assert.match(JSON.stringify(await call({ op: 'view' })), /Private draft/)
  memory.ranges = () => [{ sessionId: root.id, start: 1, end: 3 }]
  await assert.rejects(call({ op: 'connectorDecision', action: 'approve', id }), /access_changed/)
  assert.deepEqual((await run('list')).changes, [])
  assert.doesNotMatch(JSON.stringify(await call({ op: 'view' })), /Private draft/)
  const next = await run('propose')
  state.set('contextRetired:' + root.id, 1)
  assert.deepEqual((await run('list')).changes, [])
  await assert.rejects(call({ op: 'connectorDecision', action: 'approve', id: next.id }), /access_changed/)
})

test('deferred action results reach the owner once without spending a wakeup or leaking to remote inputs',
  { skip: process.platform === 'win32' }, async t => {
    const { state, memory, root, log, tools, listeners, config, ledger } = fixture(t)
    installSessionStore(state, memory)
    const sdk = join(state.directory, 'node_modules', '@deepseek-ai', 'dsh-llm')
    mkdirSync(sdk)
    writeFileSync(join(sdk, 'index.js'), 'exports.createUserMessage = m => ({ id: "result", ...m })')
    const saved = process.env
    process.env = { ...saved, PATH: state.directory }
    t.after(() => { process.env = saved })
    writeFileSync(join(state.directory, 'gh'), '#!/bin/sh\nif [ "$1" = api ]; then echo 101; fi\n', { mode: 0o700 })
    const origin = 'connector:result'
    state.set('cobotConnectors', { github: { origin, identity: digest('github.com/101'), write: 'grant' } })
    const cobot = registerCoBot(memory.ctx, memory)
    t.after(() => cobot.close())
    log.push(start, user)
    const tool = tools.flatMap(provider => provider.getAll(root)).find(t => t.name === 'cobot_connector')
    const params = { action: 'release', repo: 'demo/app', tag: 'v2', text: 'Private notes' }
    const { id } = JSON.parse(await tool.execute({ operation: 'propose', app: 'github', params }, { agent: root }))
    await cobot.call({ op: 'connectorDecision', action: 'approve', id }, new AbortController().signal)
    const wake = { source: { kind: 'cobot-result' }, content: [] }
    const step = async (...messages: Message[]) => (await listeners.get('agent/pre-step')({ agent: root, messages },
      () => ({ kind: 'enter', messages }))).messages
    const foreign = { source: { kind: 'user', principal: 'remote' } }
    log.push({ ...start, seq: 3 })
    assert.deepEqual(await step(foreign), [foreign])
    config.dailyBudget = 0
    assert.deepEqual(await step(wake), [])
    const admitted = await step(wake, user.data)
    assert.deepEqual(admitted.map(m => m.source.kind), ['cobot-result', 'user'])
    assert.match(admitted[0].content[0].text, /"tag":"v2"/)
    assert.doesNotMatch(JSON.stringify(admitted), /Private notes|cobot_notify/)
    for (const data of admitted) {
      const event = { type: 'user/message', data, seq: log.length + 1 }
      log.push(event)
      listeners.get('session/event')(root.session, event)
    }
    assert.deepEqual(ledger.origins(root.id, 5, 5), [origin])
    config.dailyBudget = 1
    assert.deepEqual(await step(wake), [])
    assert.deepEqual(await step(user.data), [user.data])
    assert.equal(state.get('cobotBudget', null), null)
  })

test('a shared tick preserves local work until the first external read, and carries its origin across a steer',
  { skip: process.platform === 'win32' }, async t => {
    const { state, memory, root, log, scheduler, schedule, listeners, ledger, tools, config, api } = fixture(t)
    installSessionStore(state, memory)
    const sdk = join(state.directory, 'node_modules', '@deepseek-ai', 'dsh-llm')
    mkdirSync(sdk)
    writeFileSync(join(sdk, 'index.js'), 'exports.createUserMessage = m => m')
    const saved = process.env
    process.env = { ...saved, PATH: state.directory }
    t.after(() => { process.env = saved })
    writeFileSync(join(state.directory, 'gh'), `#!/bin/sh
case "$1" in
  api) echo 101;;
  search) echo '[{"number":27,"title":"Private update"}]';;
  *) exit 1;;
esac
`, { mode: 0o700 })
    const origin = 'connector:123'
    state.set('cobotConnectors', { github: { origin, identity: digest('github.com/101') } })
    const cobot = registerCoBot(memory.ctx, memory)
    t.after(() => cobot.close())
    await scheduler().reconcile()
    ledger.start('user', user.seq, 'local-plan', 3)
    const emit = event => {
      const record = { ...event, seq: log.length }
      log.push(record)
      listeners.get('session/event')(root.session, record)
    }
    const messages = [scheduled.data]
    const step = () => listeners.get('agent/pre-step')({ agent: root, messages, step: 1 },
      () => ({ kind: 'enter', messages }))
    const guard = () => listeners.get('guard')({ agent: root, name: 'cobot_task', arguments: { action: 'delegate' } })
    emit(start)
    const result = await step()
    assert.equal(result.kind, 'enter')
    assert.doesNotMatch(JSON.stringify(result), /Private update/)
    assert.match(JSON.stringify(result), /cobot_connector list/)
    for (const data of result.messages) emit({ type: 'user/message', data })
    assert.equal(guard(), undefined)
    const tool = tools.flatMap(provider => provider.getAll(root)).find(t => t.name === 'cobot_connector')
    const read = JSON.parse(await tool.execute({ operation: 'list' }, { agent: root }))
    assert.match(read.checks, /Private update/)
    assert.equal(guard(), 'Read-only briefing.')
    emit(user)
    assert.deepEqual(ledger.origins(root.id, log.length - 1, log.length - 1), [origin])
    emit({ type: 'turn/end', data: { reason: { kind: 'completed' } } })
    assert.equal(state.get('cobotConnectors', {}).github.scans, undefined)

    // Recheck schedule ownership after asynchronous CLI reads, before exposing anything.
    config.dailyBudget = 2
    const original = api.view
    let views = 0
    api.view = args => {
      if (++views === 2) schedule.get('1').status = 'paused'
      return original(args)
    }
    emit(start)
    assert.deepEqual(await step(), { kind: 'reject' })
  })

test('Team mode needs a direct user assignment and an available host before reserving a session', async t => {
  const { p, root, log, ledger } = fixture(t)
  log.push(start, user)
  const task = ledger.start('user', user.seq, 'team', 3)
  const assign = (team: unknown) => p.manage(root, {
    action: 'delegate', taskId: task.id, workspace: 'A', key: 'team', brief: 'Implement and test', team,
  }, () => true)
  await assert.rejects(assign('true'), /invalid_input/)
  await assert.rejects(assign(true), /team_unavailable/)
  log.push({ ...start, seq: 3 }, { ...scheduled, seq: 4 })
  await assert.rejects(assign(true), /direct_request_required/)
  assert.equal(ledger.task(task.id).remaining, 3)
  assert.deepEqual(ledger.projects(task.id), [])
})

test('main bot prefers its active provider for a shared model and honors explicit alternatives', async t => {
  const { p, task, memory, root, controls, agents } = isolatedProject(t)
  root.model = { current: () => ({ provider: 'chat', model: 'planner' }) }
  const llm = {
    listProviders: () => [{ id: 'other' }, { id: 'chat' }],
    listModels: () => [{ id: 'shared' }],
    isModelInCatalog: () => true,
    resolveCallConfig: choice => choice,
  }
  const get = memory.ctx.get
  memory.ctx.get = name => name === 'llm' ? llm : get(name)
  const create = controls.create
  controls.create = async input => {
    const result = await create(input)
    let selected
    agents.get(input.sessionId)!.model = { current: () => selected, select: route => { selected = route } }
    return result
  }
  const list = await p.manage(root, { action: 'list' }, () => true)
  assert.equal(list.preferredProvider, 'chat')
  assert.deepEqual(list.executionModels.map(m => m.provider), ['chat', 'other'])
  for (const [workspace, provider] of [['A', undefined], ['B', 'other']]) {
    const { sessionId } = await p.manage(root, { action: 'delegate', taskId: task.id, workspace, key: workspace,
      brief: 'Implement and test', goal: true, rounds: 1, model: 'shared', provider, reasoningEffort: 'low' }, () => true)
    assert.deepEqual(agents.get(sessionId)!.model!.current(), { provider: provider ?? 'chat', model: 'shared', reasoningEffort: 'low' })
  }
})

test('main dispatch asks the planner to resolve ambiguous choices and rechecks changes during model lookup', async t => {
  const { p, task, memory, root, ledger } = isolatedProject(t)
  const a = { provider: 'one', model: 'shared' }
  const b = { provider: 'two', model: 'shared' }
  setDispatchPolicy(memory.state, 'cobot', { mode: 'auto', models: [a, b], preference: 'quality' })
  const get = memory.ctx.get
  const llm = {
    isModelInCatalog: () => true,
    resolveCallConfig(choice) {
      setDispatchPolicy(memory.state, 'cobot', { mode: 'fixed', models: [b], preference: 'balanced' })
      return choice
    },
  }
  memory.ctx.get = name => name === 'llm' ? llm : get(name)
  const send = (choice = {}) => p.manage(root, { action: 'delegate', taskId: task.id, workspace: 'A',
    key: 'web', brief: 'Implement and test', goal: true, rounds: 1, ...choice }, () => true)
  for (const choice of [{}, { model: 'shared' }, { ...a, provider: 'outside' }, a])
    await assert.rejects(send(choice), /model_unavailable/)
  assert.equal(ledger.task(task.id).remaining, 3)
  assert.deepEqual(ledger.projects(task.id), [])
})

test('delegation selects the new root before work and the tree retains only its effective request settings', async t => {
  const { p, task, memory, root, controls, agents, ledger, goals, config } = isolatedProject(t)
  const route = { provider: 'local', model: 'developer' }
  let selection, created = 0
  const enabled = new Set<string>()
  const services = {
    llm: {
      listProviders: () => [{ id: 'local' }],
      listModels: () => [{ id: 'developer', name: 'Developer' }],
      resolveModelInfo: () => ({ reasoning: { efforts: [{ id: 'high' }] } }),
      isModelInCatalog: (provider, model) => provider === 'local' && model === 'developer',
      resolveCallConfig: choice => choice,
    },
    agentTeams: { setEnabled: a => enabled.add(a.id), isEnabled: a => enabled.has(a.id) },
  }
  const get = memory.ctx.get
  memory.ctx.get = name => services[name] ?? get(name)
  const create = controls.create
  controls.create = async input => {
    created++
    const result = await create(input)
    agents.get(input.sessionId)!.model = {
      current: () => selection, select: value => {
        assert.ok(!goals.has(input.sessionId))
        selection = value
      },
    }
    return result
  }
  const choices = await p.manage(root, { action: 'list' }, () => true)
  assert.deepEqual(choices.executionModels, [{ ...route, name: 'Developer', reasoningEfforts: ['high'] }])
  assert.equal(choices.teamAvailable, true)
  const send = (model: string) => p.manage(root, { action: 'delegate', taskId: task.id, workspace: 'A',
    key: 'web', brief: 'Implement and test the form', goal: true, rounds: 1, ...route, model, team: true }, () => true)
  await assert.rejects(send('removed'), /model_unavailable/)
  assert.equal(ledger.task(task.id).remaining, 3)
  const { sessionId } = await send(route.model)
  assert.equal((await send(route.model)).sessionId, sessionId)
  assert.equal(created, 1)
  assert.deepEqual(selection, route)
  const view = () => p.tasks(true)[0]?.projects[0]?.execution
  assert.deepEqual(view(), { ...route, reasoningEffort: undefined, team: true, pending: true })
  const worker = agents.get(sessionId)!
  const events = worker.session.snapshotEvents()
  const header = { type: 'request/header', seq: 3, data: { header: { config: {
    ...route, reasoningEffort: 'high', privateOption: 'omit',
  } } } }
  events.push(start, { ...user, data: { source: { kind: 'goal', goalId: goals.get(sessionId).id } } }, header)
  p.onEvent(worker, header)
  const actual = { ...route, reasoningEffort: 'high', team: true }
  assert.deepEqual(view(), actual)
  enabled.clear()
  selection = { provider: 'other', model: 'private' }
  const later = { ...header, data: { header: { config: selection } } }
  events.push({ type: 'turn/end', seq: 4, data: {} }, start, user, later)
  p.onEvent(worker, later)
  assert.deepEqual(view(), actual)
  agents.delete(sessionId)
  assert.deepEqual(view(), actual)
  config.workspaces = []
  assert.equal(view(), undefined)
})

function incomingWork(t: TestContext) {
  const f = streamingChat(t)
  const { root, memory, state, log, tools, listeners } = f
  installSessionStore(state, memory)
  memory.writable = () => true
  const saved = process.env
  process.env = { ...saved, PATH: state.directory }
  t.after(() => { process.env = saved })
  const feishu = join(state.directory, 'lark-cli')
  const gh = join(state.directory, 'gh')
  const change = (state = 'OPEN', number = 128, updatedAt = '2026-12-18') =>
    writeFileSync(gh, `#!/bin/sh
case "$1" in
  api) echo 101;;
  search) echo '[{"repository":{"nameWithOwner":"movies/app"},"url":"https://github.com/movies/app/issues/${number}","number":${number},"state":"${state}","updatedAt":"${updatedAt}","title":"Movie filter regression"}]';;
  *) exit 1;;
esac`, { mode: 0o700 })
  change()
  writeFileSync(feishu, `#!/bin/sh
case "$1" in
  auth) echo '{"appId":"app","identities":{"user":{"available":true,"verified":true,"openId":"ou_1"}}}';;
  im) echo '{"data":{"items":[{"message_id":"om_128","text":"Please fix movies/app#128","url":"https://example.org/bad"}]}}';;
  *) exit 1;;
esac`, { mode: 0o700 })
  memory.ctx.systemPrompt.refreshContext = () => ({ contexts: [{ name: 'feishu:cli',
    text: 'Feishu CLI: run `lark-cli` by its absolute path ' + JSON.stringify(feishu) +
      '; the bare name may resolve to another installation or to none.' }] })
  const grants = {
    github: { origin: 'connector:g', identity: digest('github.com/101') },
    feishu: { origin: 'connector:f', identity: digest(JSON.stringify(['app', 'ou_1'])) },
  }
  state.set('cobotConnectors', grants)
  const run = async (name, args) => JSON.parse(await tools.flatMap(p => p.getAll(root))
    .find(tool => tool.name === name).execute(args, { agent: root }))
  const task = (action, taskId?, fields = {}) => run('cobot_task', { action, taskId, ...fields })
  const publish = (refs, args = {}) => run('cobot_notify', { text: 'A regression needs your attention.',
    items: [{ refs, title: 'Fix movie search', summary: 'Filter clears the search. Check this in the app.', ...args }] })
  const read = async (app = 'github') => {
    const result = await run('cobot_connector', app === 'github'
      ? { app, operation: 'issues', params: { query: 'involves:@me' }, history: true }
      : { app, operation: 'messages', params: { mentions: true }, history: true })
    assert.ok(result.taskRefs?.length, JSON.stringify(result))
    return result.taskRefs[0]
  }
  const begin = (event = user) => {
    const input = { ...event, seq: log.length + 1 }
    log.push({ ...start, seq: log.length }, input)
    listeners.get('session/event')(root.session, input)
  }
  return { ...f, change, grants, task, publish, read, begin }
}

test('external work is a passive, source-bound suggestion until accepted in chat without opening the drawer',
  { skip: process.platform === 'win32' }, async t => {
    const { scheduler, state, ledger, workspaces, task, publish, read, begin, grants, memory, view } = incomingWork(t)
    await scheduler().reconcile()
    begin(scheduled)
    const refs = [await read('github'), await read('feishu')]
    assert.deepEqual(refs, ['github:movies/app#128', 'feishu:om_128'])
    assert.equal((await publish(['github:movies/app#999'])).error, 'source_unverified')
    assert.equal((await publish(refs)).published, true)
    const [item] = (await view()).tasks
    assert.ok(item && item.origin)
    assert.equal(item.stage, 'proposed')
    assert.equal(item.title, 'Fix movie search')
    assert.equal(item.evidence.length, 2)
    assert.equal(item.evidence.find(e => e.app === 'feishu').url, undefined)
    assert.deepEqual((await view()).messages.at(-1).taskIds, [item.id])
    assert.deepEqual(ledger.activeTasks(), [])
    assert.equal(ledger.hasUndelegatedTask(), false)
    assert.equal((await task('accept', item.id)).error, 'direct_request_required')
    assert.equal((await task('delegate', item.id, { key: 'fix', workspace: 'A' })).error, 'accept_existing_task')
    assert.ok(workspaces.every(w => !w.sessionIds.length))
    assert.equal((await publish(refs)).unchanged, true)
    assert.equal((await view()).tasks.length, 1)
    state.set('cobotConnectors', { github: grants.github })
    assert.deepEqual((await view()).tasks, [])
    assert.deepEqual((await task('list')).tasks, [])
    state.set('cobotConnectors', grants)
    memory.ranges = () => [{ sessionId: 'root', start: +item.origin, end: +item.origin }]
    assert.deepEqual((await view()).tasks, [])
    memory.ranges = () => []
    begin()
    assert.equal((await publish(refs)).error, 'source_unverified')
    assert.equal((await task('list')).tasks[0].title, item.title)
    assert.equal((await task('later', item.id, { seconds: 3600 })).stage, 'following')
    assert.ok((await view()).tasks[0].snoozeUntil > Date.now())
    assert.equal((await task('accept', item.id)).stage, 'approved')
    const sent = await task('delegate', item.id, { key: 'search', workspace: 'A', title: 'Preserve query',
      brief: 'Test search and filter', goal: true, rounds: 1 })
    assert.ok(sent.sessionId, JSON.stringify(sent))
    const result = await task('results', item.id)
    assert.equal(result.projects[0].title, 'Preserve query')
    assert.equal(result.projects[0].sessionId, sent.sessionId)
    assert.equal((await view()).tasks.length, 1)
    assert.equal((await view()).tasks[0].origin, item.origin)
    assert.equal((await task('ignore', item.id)).error, 'still_running')
    ledger.update(ledger.find(sent.sessionId)!, 'complete')
    const before = ledger.task(item.id)
    begin()
    assert.equal((await task('follow', item.id)).stage, 'following')
    assert.deepEqual(ledger.activeTasks(), [])
    begin()
    assert.equal((await task('accept', item.id)).stage, 'approved')
    assert.deepEqual(ledger.task(item.id), before, 'return to the same work and budget after waiting')
  })

test('a snoozed task returns once in chat when due, without dispatching work',
  { skip: process.platform === 'win32' }, async t => {
    const { task, publish, read, begin, cobot, state, root, view, ledger } = incomingWork(t)
    begin()
    await publish([await read()])
    const [item] = (await view()).tasks
    await task('later', item.id)
    const until = (await view()).tasks[0].snoozeUntil
    assert.ok(Math.abs(until - Date.now() - 86_400_000) < 5000)
    await cobot.changed()
    assert.equal((await view()).tasks[0].stage, 'following')
    root.status = 'idle'
    state.db.prepare('UPDATE cobot_items SET snoozeUntil=1').run()
    await cobot.changed()
    await cobot.changed()
    const { tasks, messages } = await view()
    assert.equal(tasks[0].stage, 'proposed')
    assert.equal(tasks[0].origin, item.origin)
    assert.equal(messages.filter(m => m.text.includes(item.title)).length, 1)
    assert.deepEqual(messages.at(-1).taskIds, [item.id])
    assert.deepEqual(ledger.activeTasks(), [])
  })

test('chat can combine external work, update it, ignore, search and restore without a project session',
  { skip: process.platform === 'win32' }, async t => {
    const { task, publish, read, begin, change, view, state, ledger, root } = incomingWork(t)
    begin()
    assert.equal((await publish([await read()])).published, true)
    const [first] = (await view()).tasks
    assert.equal((await publish([await read('feishu')])).published, true)
    const second = (await view()).tasks.find(item => item.id !== first.id)
    assert.ok((await task('combine', second.id, { targetTaskId: first.id })).combined)
    assert.equal((await view()).tasks.length, 1)
    assert.equal((await view()).tasks[0].evidence.length, 2)
    change('OPEN', 128, '2026-12-20')
    assert.ok((await publish([await read()], { summary: 'New details', following: true })).published)
    const [tracked] = (await view()).tasks
    assert.equal(tracked.stage, 'following')
    assert.equal(tracked.summary, 'New details')
    assert.equal(tracked.origin, first.origin)
    assert.equal((await task('ignore', tracked.id)).stage, 'ignored')
    change('OPEN', 128, '2026-12-25')
    assert.ok((await publish([await read()])).unchanged)
    state.db.prepare('UPDATE cobot_items SET closed=0').run()
    root.status = 'idle'
    const { taskItems } = await import('../src/cobot-items.ts')
    taskItems(state, ledger, () => true, () => false).sweep()
    assert.equal((await view()).tasks.length, 0)
    assert.equal((await view()).hasArchive, true)
    const found = await task('history', undefined, { query: 'movie' })
    assert.equal(found.tasks[0].id, first.id)
    assert.equal((await task('history', undefined, { query: 'unknown' })).tasks.length, 0)
    assert.equal((await task('restore', first.id)).restored, true)
    assert.equal((await view()).tasks[0].id, first.id)
    assert.equal(ledger.projects(first.id).length, 0)
  })

test('only a live owner can request Git review in chat and the offered target is rechecked on every view', async t => {
  const { state, memory, root, task, delegate, tools, ledger, config, log } = isolatedProject(t)
  installSessionStore(state, memory)
  const { sessionId } = await delegate('Search')
  ledger.update(ledger.find(sessionId)!, 'complete')
  const cobot = registerCoBot(memory.ctx, memory)
  t.after(() => cobot.close())
  const run = async action => JSON.parse(await tools.flatMap(p => p.getAll(root)).find(tool => tool.name === 'cobot_task')
    .execute({ action, taskId: task.id, sessionId }, { agent: root }))
  const view = () => cobot.call({ op: 'view' }, new AbortController().signal)
  assert.equal((await run('review')).confirmation, 'pending')
  assert.equal((await view()).taskPrompt.sessionId, sessionId)
  assert.equal(ledger.worktree(sessionId)?.decision, undefined)
  assert.ok((await run('merge')).error)
  config.workspaces = []
  assert.equal((await view()).taskPrompt, undefined)
  config.workspaces = ['A']
  assert.equal((await view()).taskPrompt, undefined)
  log.splice(0, log.length, start, scheduled)
  assert.equal((await run('review')).error, 'direct_request_required')
})

test('a confirmed closure retires a pending GitHub issue, without executing or duplicating it', {
  skip: process.platform === 'win32',
}, async t => {
  const { publish, read, begin, change, view, ledger } = incomingWork(t)
  begin()
  const ref = await read()
  await publish([ref])
  const [first] = (await view()).tasks
  change('CLOSED')
  await read()
  assert.equal((await publish([ref], { summary: 'Confirmed closed.' })).published, true)
  const current = (await view()).tasks
  assert.equal(current.length, 1)
  assert.equal(current[0].id, first.id)
  assert.equal(current[0].stage, 'resolved')
  assert.equal(current[0].summary, 'Confirmed closed.')
  assert.deepEqual(ledger.projects(first.id), [])
  assert.ok((await publish([ref])).unchanged)
})

test('a mobile cancellation records one decision in the originating task center', async t => {
  const { memory, root, state, log, cobot, ledger, workspaces, view, controls } = streamingChat(t)
  installSessionStore(state, memory)
  memory.writable = () => true
  const owner = { ...user, seq: 1 }
  log.push({ ...start, seq: 0 }, owner)
  const { id } = ledger.start('user', 1, 'mobile', 6, { session: root.session, owner })
  const w = workspaces[0]
  const { row } = ledger.reserve(id, w.id, w.path, 'review', 1)
  await controls.create({ workspaceId: w.id, sessionId: row.sessionId })
  ledger.delivered(row, 'message', 'work')
  await assert.rejects(cobot.mobile.cancelTask(id, () => { throw Error('revoked') }), /revoked/)
  assert.equal(ledger.stopPoint(id), undefined)
  assert.equal(await cobot.mobile.cancelTask(id, () => {}), 'stopped')
  await assert.rejects(cobot.mobile.cancelTask(id, () => {}), { status: 409 })
  const receipts = (await view()).messages.filter(m => m.taskAction)
  assert.equal(receipts.length, 1)
  assert.equal(receipts[0].taskAction.taskId, id)
  assert.equal(receipts[0].taskAction.source, 'mobile')
  assert.equal(receipts[0].taskAction.status, 'cancelled')
})

test('panel cancellation survives a delayed host stop and only informs the next local owner turn', async t => {
  const { memory, root, state, log, cobot, ledger, workspaces, view, listeners } = streamingChat(t)
  installSessionStore(state, memory)
  const sdk = join(state.directory, 'node_modules', '@deepseek-ai', 'dsh-llm')
  mkdirSync(sdk)
  writeFileSync(join(sdk, 'index.js'), 'exports.createUserMessage = m => ({ id:"context", ...m })')
  state.set('cobotLanguage', 'zh')
  const owner = { ...user, seq: 1 }
  log.push({ ...start, seq: 0 }, owner)
  const { id } = ledger.start('user', 1, 'movies', 6, { session: root.session, owner })
  const rows = workspaces.map(w => ledger.reserve(id, w.id, w.path, w.id, 1).row)
  ledger.delivered(rows[2], 'message', 'late')
  rows.forEach((row, index) => ledger.update(row, index < 2 ? 'complete' : 'running'))
  const cancel = () => cobot.call({ op: 'cancelTask', taskId: id }, new AbortController().signal)
  assert.equal((await cancel()).status, 'stopping')
  await cancel()
  const receipts = async () => (await view()).messages.filter(m => m.taskAction)
  const [pending] = await receipts()
  assert.equal((await receipts()).length, 1)
  assert.match(pending.text, /正在等待.*2 项/)
  assert.equal(pending.taskAction.status, 'stopping')
  assert.equal(pending.taskAction.source, 'panel')
  assert.equal(root.inbox.nextTurn.length, 0)
  ledger.stop(rows[2], true)
  await cobot.changed()
  await cobot.changed()
  assert.deepEqual((await receipts()).map(m => m.taskAction.status), ['stopping', 'cancelled'])
  assert.deepEqual(ledger.projects(id).map(p => p.status).sort(), ['complete', 'complete', 'stopped'])
  const step = async (...messages: Message[]) => (await listeners.get('agent/pre-step')({ agent: root, messages },
    () => ({ kind: 'enter', messages }))).messages
  const remote = { source: { kind: 'user', principal: 'remote' } }
  assert.deepEqual(await step(remote), [remote])
  log.push({ ...start, seq: log.length })
  const admitted = await step(user.data)
  assert.deepEqual(admitted.map(m => m.source.kind), ['cobot-task-updates', 'user'])
  const text = admitted[0].content[0].text
  const facts = JSON.parse(text.split('\n')[0].slice('[CoBot task updates] '.length))
  assert.deepEqual(facts.map(item => item.status), ['stopping', 'cancelled'])
  assert.deepEqual(facts.flatMap(item => item.completedSessionIds ?? []).sort(), rows.slice(0, 2).map(row => row.sessionId).sort())
  assert.deepEqual(facts.filter(item => item.currentStatus).map(item => item.currentStatus), ['cancelled'])
  assert.ok(text.includes(id) && text.includes(rows[0].sessionId) && text.includes(rows[1].sessionId))
  assert.ok(!text.includes(rows[2].sessionId) && !text.includes(workspaces[0].path))
  for (const data of admitted) {
    const event = { type: 'user/message', data, seq: log.length }
    log.push(event)
    listeners.get('session/event')(root.session, event)
    assert.deepEqual(ledger.origins(root.id, event.seq, event.seq).sort(), workspaces.map(w => w.path).sort())
  }
  assert.equal(state.get('cobotBudget', null), null)
  assert.deepEqual(await step(user.data), [user.data])
})

test('panel follow-up, snooze and dismissal are passive, scoped and reflected in chat',
  { skip: process.platform === 'win32' }, async t => {
    const { publish, read, begin, view, state, cobot, ledger, grants } = incomingWork(t)
    begin()
    await publish([await read(), await read('feishu')])
    const [{ id }] = (await view()).tasks
    const decide = decision => cobot.call({ op: 'taskDecision', decision, taskId: id }, new AbortController().signal)
    await assert.rejects(decide('accept'), /task_unavailable/)
    for (const action of ['follow', 'later', 'ignore']) {
      await decide(action)
      const { tasks, messages } = await view()
      const last = messages.at(-1)
      assert.equal(last.taskAction.action, action)
      assert.equal(last.taskAction.taskId, id)
      assert.equal(last.taskAction.status, tasks[0].stage)
      if (action === 'ignore') assert.equal(last.taskAction.wasFollowing, true)
      assert.doesNotMatch(last.text, /movie|movies\/app|om_128/i)
      assert.equal(ledger.projects(id).length, 0)
      assert.deepEqual(ledger.activeTasks(), [])
    }
    const { messages, cursor } = await view()
    assert.equal(messages.filter(m => m.taskAction).length, 3)
    await assert.rejects(decide('ignore'))
    state.set('cobotConnectors', { github: grants.github })
    const next = await view({ cursor })
    assert.ok(next.reset)
    assert.ok(!next.messages.some(m => m.taskAction))
    await assert.rejects(decide('follow'))
  })

test('owner pause and resume RPCs share the chat Goal without extra notifications or new budget', async t => {
  const { ledger, root, log, p, cobot, state, memory, view, config } = streamingChat(t)
  installSessionStore(state, memory)
  memory.writable = () => true
  const owner = { ...user, seq: 1 }
  log.push({ ...start, seq: 0 }, owner)
  const task = ledger.start('user', owner.seq, 'pause-rpc', 4, { session: root.session, owner })
  const { sessionId } = await p.manage(root, {
    action: 'delegate', taskId: task.id, workspace: 'A', key: 'first', brief: 'Check', goal: true, rounds: 2,
  }, () => true)
  const call = op => cobot.call({ op, sessionId }, new AbortController().signal)
  const status = async () => (await view()).tasks.find(t => t.id === task.id).projects[0]
  await cobot.changed()
  assert.ok((await status()).canPause)
  const before = log.length
  assert.equal((await call('pauseProject')).status, 'paused')
  assert.ok((await status()).canResume)
  await cobot.changed()
  await assert.rejects(call('pauseProject'), /goal_unavailable/)
  assert.equal((await call('resumeProject')).status, 'running')
  assert.ok((await status()).canPause)
  await cobot.changed()
  const updates = log.slice(before).filter(e => e.type === 'plugin:cobot/notification')
  assert.deepEqual(updates.map(e => e.data.taskAction?.action), ['pause', 'resume'])
  assert.equal(ledger.task(task.id).remaining, 2)
  config.workspaces = []
  await assert.rejects(call('pauseProject'), /task_unavailable/)
  assert.equal((await view()).messages.some(m => m.taskAction), false)
})

function taskEntry(t: TestContext) {
  const f = streamingChat(t)
  const { state, memory, cobot } = f
  installSessionStore(state, memory)
  memory.writable = () => true
  const sdk = join(state.directory, 'node_modules', '@deepseek-ai', 'dsh-llm')
  mkdirSync(sdk)
  writeFileSync(join(sdk, 'index.js'), 'exports.createUserMessage = m => ({ id: require("node:crypto").randomUUID(), ...m })')
  const call = (op, args = {}) => cobot.call({ op, ...args }, new AbortController().signal) as Promise<any>
  return { ...f, call }
}

test('a Bot can delegate a full chat message while generated briefs retain their limit', async t => {
  const { p, ledger, root, agents, call, memory } = taskEntry(t)
  memory.permits = () => true
  const { id: room } = await call('crew', { action: 'saveBot', bot: { name: 'Reviewer', workspaceIds: ['A'] } })
  const task = ledger.start('user', 1, 'long-chat', 2, { session: root.session, room, botId: room })
  const dispatch = (brief: string, part?: { key: string; title: string }) => p.dispatch(root, task,
    { workspace: 'A', brief, key: 'review', language: 'zh' }, () => true, new AbortController().signal,
    { room, name: 'Reviewer', role: 'Docs', worktree: false, part })
  const message = '检查文档'.repeat(6000)
  await assert.rejects(dispatch(message + '。'), /invalid_input/)
  await assert.rejects(dispatch(message, { key: 'part', title: 'Check docs' }), /invalid_input/)
  assert.equal(ledger.task(task.id).remaining, 2)
  const { sessionId } = await dispatch(message)
  assert.ok(JSON.stringify(agents.get(sessionId)!.inbox!.nextTurn).includes(message))
})

test('worktree inputs stay private and a panel request cannot launch an integration', async t => {
  const { root, ledger, view, call, workspaces: [workspace] } = taskEntry(t)
  const task = ledger.start('user', 0, 'batch', 4, { session: root.session })
  const inputs = []
  for (const name of ['a', 'b', 'combined']) {
    const { row } = ledger.reserve(task.id, workspace.id, workspace.path, name, 1)
    ledger.saveWorktree(row, { branch: name, path: join(workspace.path, name), baseCommit: '0'.repeat(40),
      ...(name === 'combined' && { integration: { inputs } }) })
    ledger.update(row, 'complete')
    if (name !== 'combined') inputs.push({ sessionId: row.sessionId, head: name.repeat(40) })
  }
  const [shown] = (await view()).tasks
  assert.equal(shown.projects.find(p => p.worktree.integration).worktree.integration.count, 2)
  assert.ok(!JSON.stringify(shown).includes('sourceSessionIds'))
  assert.ok(!JSON.stringify(shown).includes(inputs[0].head))
  await assert.rejects(call('integrate', { sessionIds: inputs.map(p => p.sessionId), heads: inputs.map(p => p.head),
    requestId: 'panel' }), /unavailable/)
  assert.equal(ledger.projects(task.id).length, 3)
})

test('room integration links use only visible siblings, in input order, without commit or path metadata', async t => {
  const { call, view, memory, ledger, root, p, workspaces: [a, b] } = taskEntry(t)
  memory.permits = () => true
  const { id: room } = await call('crew', { action: 'saveBot', bot: { name: 'Cafe', workspaceIds: ['A', 'B'] } })
  const task = ledger.start('user', 1, 'release', 5, { session: root.session, room, botId: room })
  const add = (name: string, owner = task, workspace = a) => {
    const { row } = ledger.reserve(owner.id, workspace.id, workspace.path, name, 1)
    ledger.saveWorktree(row, { branch: name, path: join(workspace.path, name), baseCommit: '0'.repeat(40) })
    ledger.update(row, 'complete')
    return row.sessionId
  }
  const one = add('one'), two = add('two'), otherWorkspace = add('display', task, b)
  const otherTask = add('old', ledger.start('user', 2, 'old', 1, { session: root.session, room, botId: room }))
  const otherRoom = add('main', ledger.start('user', 3, 'main', 1, { session: root.session }))
  const combined = add('combined')
  // Even a stale selection from another scope must not create a link.
  const inputs = [two, otherTask, otherWorkspace, one, otherRoom].map(sessionId => ({ sessionId, head: 'f'.repeat(40) }))
  ledger.saveWorktree(ledger.find(combined)!, { ...ledger.worktree(combined)!, integration: { inputs } })
  const integration = (page: any) => page.tasks.find(t => t.id === task.id).projects
    .find(p => p.sessionId === combined).worktree.integration
  assert.deepEqual(integration(await view({ room })), { count: 5, sourceSessionIds: [two, one] })
  assert.deepEqual(integration({ tasks: p.tasks(false, room) }), { count: 5 })
  const get = memory.ctx.get
  memory.ctx.get = name => name === 'remoteAccess' ? { allows: ({ id }) => id !== one } : get(name)
  const scoped = await view({ room })
  assert.deepEqual(integration(scoped), { count: 5, sourceSessionIds: [two] })
  for (const hidden of [one, otherRoom, inputs[0].head, a.path, b.path])
    assert.ok(!JSON.stringify(scoped).includes(hidden))
  ledger.archive(task.id, true)
  assert.deepEqual(integration(await call('taskHistory', { room })), { count: 5, sourceSessionIds: [two] })
})

test('mobile progress follows the visible reply, never a hidden interval or a background turn', t => {
  const { cobot, root, ledger, log, config, memory, workspaces: [a] } = taskEntry(t)
  const messages = () => cobot.mobile.snapshot().messages
  const event = (type: string, data: HostEvent['data'] = {}) => log.push({ type, seq: log.length, data })
  event('turn/start')
  event('user/message', user.data)
  event('tool/call', { callId: 'private-id', name: 'cobot_task', arguments: '{"action":"list","query":"private"}' })
  event('tool/call', { callId: 'private-failed', name: 'private-tool' })
  event('tool/result', { callId: 'private-failed', error: 'private-error' })
  event('tool/call', { callId: 'private-ended', name: 'cobot_task', arguments: '{"action":"private"}' })
  assert.deepEqual(messages()[0].steps, [
    { name: 'cobot_task', detail: 'list', status: 'running' },
    { name: 'other', status: 'failed' },
    { name: 'cobot_task', status: 'running' },
  ])
  event('tool/result', { callId: 'private-id', message: { content: [{ type: 'text', text: 'private-output' }] } })
  event('assistant/message', { message: { content: [{ type: 'text', text: 'Checked.' }] } })
  const [question, reply] = messages()
  assert.equal(question.steps, undefined)
  assert.deepEqual(reply.steps, [
    { name: 'cobot_task', detail: 'list', status: 'complete' },
    { name: 'other', status: 'failed' },
    { name: 'cobot_task', status: 'ended' },
  ])
  assert.equal(reply.stepCount, 3)
  assert.doesNotMatch(JSON.stringify(messages()), /private/)
  for (let i = 0; i < 51; i++) event('tool/call', { name: 'web_search' })
  assert.equal(messages()[1].steps?.length, 50)
  assert.equal(messages()[1].stepCount, 54)
  event('turn/end')
  event('turn/start')
  event('user/message', scheduled.data)
  event('assistant/message', { message: { content: [{ type: 'text', text: 'private background' }] } })
  event('tool/call', { name: 'web_fetch' })
  assert.deepEqual(messages(), [question, reply])
  memory.files.observedRanges = () => [{ sessionId: root.id, start: 2, end: 2 }]
  assert.deepEqual(messages(), [question])
  memory.files.observedRanges = () => []
  ledger.track(root.id, 2, a.path)
  config.workspaces = ['B']
  assert.deepEqual(messages(), [question])
})

test('mobile task links use validated origins and survive a topic without exposing its routing blocks', async t => {
  const { cobot, memory, log, root, ledger, controls, config, workspaces: [a, b] } = taskEntry(t)
  const get = memory.ctx.get
  memory.ctx.get = name => name === 'sandboxPolicy' ? { resolve: () => ({ mode: 'workspace-write' }) } : get(name)
  const prompts = []
  Object.assign(controls, { prompt(input) { prompts.push(input); return { accepted: true } } })
  const owner = { ...user, seq: 1, data: { ...user.data, id: 'first' } }
  log.push({ ...start, seq: 0 }, owner)
  const { id } = ledger.start('user', 1, 'mobile-task', 2, { session: root.session, owner })
  ledger.update(ledger.reserve(id, a.id, a.path, 'first', 1).row, 'complete')
  const snapshot = () => cobot.mobile.snapshot(true)
  assert.equal(snapshot().messages[0].taskId, id)
  assert.equal(snapshot().tasks[0].canReference, true)
  const [{ project }, other] = cobot.mobile.projects()
  const topic = { threadId: 'mobile-topic-1234', project }
  const send = (taskId = id, context = topic, save = false) => cobot.mobile.send('Check again', () => {},
    new AbortController().signal, context, false, save, 'mobile-task-send', taskId)
  assert.throws(() => send(id, topic, true), { status: 400 })
  assert.throws(() => send('missing'), { status: 409 })
  assert.throws(() => send(id, { ...topic, project: other.project }), { status: 409 })
  assert.deepEqual(await send(), { accepted: true })
  const { requestId, content } = prompts[0]
  assert.equal(content.length, 3)
  assert.equal(content[2].text, taskReferenceHeader + id)
  const data = { source: { kind: 'user', rpcId: requestId }, content }
  assert.equal(taskReference(data), id)
  assert.equal(taskReference({ ...data, source: { kind: 'user' } }), undefined)
  log.push({ type: 'user/message', seq: 2, data })
  const follow = snapshot().messages[1]
  assert.equal(follow.text, 'Check again')
  assert.deepEqual(follow.topic, topic)
  assert.equal(follow.referenceTaskId, id)
  assert.deepEqual(cobot.mobile.snapshot(true, false, [project]).messages, [])
  memory.writable = () => false
  assert.equal(snapshot().tasks[0].canReference, false)
  assert.equal(snapshot().messages[1].referenceTaskId, id)
  assert.throws(() => send(), { status: 403 })
  memory.writable = () => true
  memory.files.observedRanges = () => [{ sessionId: root.id, start: 1, end: 1 }]
  assert.equal(snapshot().messages[0].referenceTaskId, undefined)
  assert.throws(() => send(), { status: 409 })
  memory.files.observedRanges = () => []
  ledger.update(ledger.reserve(id, b.id, b.path, 'second', 1).row, 'complete')
  config.workspaces = ['A']
  assert.equal(snapshot().messages[0].taskId, undefined)
  assert.equal(snapshot().messages[1].referenceTaskId, undefined)
  assert.throws(() => send(), { status: 409 })
  config.workspaces = ['A', 'B']
  ledger.archive(id, true)
  assert.equal(snapshot().messages[0].taskId, undefined)
  assert.throws(() => send(), { status: 409 })
  assert.equal(prompts.length, 1)
})

test('saving a mobile to-do keeps its workspace without dispatching or duplicating it', async t => {
  const { cobot, memory, ledger, view, config, root, controls } = taskEntry(t)
  const get = memory.ctx.get
  memory.ctx.get = name => name === 'sandboxPolicy' ? { resolve: () => ({ mode: 'workspace-write' }) } : get(name)
  const { project } = cobot.mobile.projects()[0]
  const save = () => cobot.mobile.send('Check docs', () => {}, new AbortController().signal,
    { threadId: 'mobile-thread-1234', project }, false, true, 'save-request-1234')
  assert.deepEqual(await save(), { accepted: true })
  assert.deepEqual(await save(), { accepted: true })
  const { tasks } = cobot.mobile.snapshot(true)
  assert.equal(tasks.length, 1)
  assert.deepEqual(tasks[0].linkedWorkspaces, ['A'])
  assert.equal(tasks[0].stage, 'proposed')
  assert.equal(tasks[0].title, 'Check docs')
  assert.deepEqual(ledger.activeTasks(), [])
  assert.equal((await view()).tasks[0].id, tasks[0].id)
  assert.equal(tasks[0].canReference, true)
  Object.assign(controls, { prompt: () => ({ accepted: true }) })
  const reference = (project: string) => cobot.mobile.send('Check progress', () => {}, new AbortController().signal,
    { threadId: 'mobile-thread-1234', project }, false, false, undefined, tasks[0].id)
  assert.throws(() => reference(cobot.mobile.projects()[1].project), { status: 409 })
  assert.deepEqual(await reference(project), { accepted: true })
  const seq = Number(tasks[0].origin)
  memory.files.observedRanges = () => [{ sessionId: root.id, start: seq, end: seq }]
  assert.throws(() => reference(project), { status: 409 })
  memory.files.observedRanges = () => []
  config.workspaces = ['B']
  assert.deepEqual(cobot.mobile.snapshot(true).tasks, [])
})

test('the task center keeps dispatch, history, counts and actions in the originating chat', async t => {
  const { call, view, memory, ledger, config, cobot } = taskEntry(t)
  memory.permits = () => true
  const { id: bot } = await call('crew', { action: 'saveBot', bot: { name: 'Reviewer', workspaceIds: ['A', 'B'] } })
  const { id: other } = await call('crew', { action: 'saveBot', bot: { name: 'Writer' } })
  const { id: group } = await call('crew', { action: 'saveGroup', group: { name: 'Team', members: [bot, 'cobot'] } })
  const dispatch = (room: string, text: string) => call('crew', { action: 'dispatch', room, botId: bot,
    workspaceId: room === group ? 'B' : 'A', requestId: room, team: false, worktree: false, text }).then(r => r.taskId)
  const { id: main } = await call('saveTask', { requestId: 'mine', text: 'Main note' })
  const dm = await dispatch(bot, 'Private review')
  const team = await dispatch(group, 'Team brief')
  const { sessionId } = ledger.projects(team)[0]
  const ids = (page: any) => page.tasks.map(task => task.id)
  assert.deepEqual(ids(await view()), [main])
  assert.deepEqual(ids(await view({ room: bot })), [dm])
  assert.deepEqual(ids(await view({ room: other })), [])
  const page = await view({ room: group })
  assert.deepEqual(ids(page), [team])
  assert.equal(page.tasks[0].room, group)
  assert.equal(page.tasks[0].title, 'Team brief')
  const chat = await call('crew', { action: 'chat', room: group })
  assert.equal(page.tasks[0].origin, String(chat.messages[0].id))
  assert.deepEqual(page.messages, [])
  assert.doesNotMatch(JSON.stringify(await view()), /Team brief|Private review/)
  const overview = await call('taskOverview')
  assert.deepEqual(ids(overview).sort(), [dm, team].sort())
  assert.equal(overview.hasArchive, false)
  const summary = overview.tasks.find(task => task.id === team)
  assert.equal(summary.room, group)
  assert.equal(summary.roomName, 'Team')
  assert.equal(summary.roomType, 'group')
  assert.equal(summary.origin, page.tasks[0].origin)
  assert.equal(summary.title, 'Team brief')
  assert.equal(summary.canCancel, false)
  assert.deepEqual(Object.keys(summary.projects[0]).sort(), ['sessionId', 'status', 'workspace', 'workspaceTitle'])
  assert.equal(overview.tasks.find(task => task.id === dm).roomType, 'direct')
  await assert.rejects(call('taskOverview', { room: bot }), /task_unavailable/)
  await assert.rejects(call('taskOverview', { sessionId: 'stale' }), /task_unavailable/)
  assert.equal(cobot.status().activeCount, 0)
  assert.equal(cobot.petStatus().activeCount, 2)
  assert.equal(cobot.petStatus().mood, 'working')
  assert.doesNotMatch(JSON.stringify(cobot.petStatus()), /Team brief|Private review/)
  await call('crew', { action: 'petAlerts', room: bot, enabled: false })
  assert.equal(cobot.petStatus().activeCount, 0)
  await call('crew', { action: 'petAlerts', room: bot, enabled: true })
  for (const room of [undefined, 'cobot', bot, other]) {
    await assert.rejects(call('cancelTask', { room, taskId: team }), /task_unavailable/)
    await assert.rejects(call('stopProject', { room, sessionId }), /task_unavailable/)
    await assert.rejects(call('cleanupTask', { room, taskId: team }), /task_unavailable/)
  }
  assert.deepEqual(await call('assignment', { room: bot, sessionId }), {})
  await assert.rejects(call('saveTask', { room: other, requestId: 'bad', text: 'Wrong room' }), /task_unavailable/)
  await assert.rejects(view({ room: 'gone' }), /invalid_input/)
  await call('cancelTask', { room: group, taskId: team })
  assert.equal(ledger.task(team).status, 'cancelled')
  assert.equal(ledger.task(dm).status, 'active')
  ledger.archive(team, true)
  assert.equal((await call('taskOverview')).hasArchive, true)
  assert.deepEqual(ids(await call('taskOverview')), [dm])
  const allHistory = await call('taskHistory', { overview: true, query: 'Team' })
  assert.deepEqual(ids(allHistory), [team])
  assert.equal(allHistory.tasks[0].roomType, 'group')
  assert.equal(allHistory.tasks[0].canCancel, false)
  assert.deepEqual(ids(await call('taskHistory', { overview: true, source: 'group' })), [team])
  assert.deepEqual(ids(await call('taskHistory', { overview: true, source: 'direct' })), [])
  assert.deepEqual(ids(await call('taskHistory', { overview: true, source: 'cobot' })), [])
  assert.deepEqual(ids(await call('taskHistory', { room: bot, overview: true })), [])
  assert.equal((await view({ room: group })).hasArchive, true)
  assert.equal((await view({ room: bot })).hasArchive, false)
  assert.deepEqual(ids(await view({ room: group })), [])
  for (const room of [undefined, 'cobot', bot, other]) {
    assert.deepEqual(ids(await call('taskHistory', { room, query: 'Team' })), [])
    await assert.rejects(call('restoreTask', { room, taskId: team }), /task_unavailable/)
  }
  const archive = await call('taskHistory', { room: group, query: 'Team' })
  assert.deepEqual(ids(archive), [team])
  assert.equal(archive.tasks[0].room, group)
  assert.deepEqual(ids(await call('taskHistory', { room: group, query: 'Private' })), [])
  await call('restoreTask', { room: group, taskId: team })
  assert.deepEqual(ids(await view({ room: group })), [team])
  assert.doesNotMatch(JSON.stringify(await view()), new RegExp(team + '|' + dm))
  config.workspaces = []
  assert.deepEqual(ids(await call('taskOverview')).sort(), [dm, team].sort())
  assert.deepEqual(ids(await view({ room: group })), [team])
  assert.deepEqual(ids(await view({ room: bot })), [dm])
  await call('crew', { action: 'workspaces', room: bot, workspaceIds: ['A'] })
  assert.deepEqual(ids(await call('taskOverview')), [dm])
  assert.deepEqual(ids(await view({ room: group })), [])
  assert.deepEqual(ids(await view({ room: bot })), [dm])
  await call('crew', { action: 'saveBot', bot: { id: bot, workspaceIds: [] } })
  assert.deepEqual(ids(await call('taskOverview')), [])
  assert.deepEqual(ids(await view({ room: bot })), [])
  assert.equal(ledger.projects(dm)[0].status, 'stopped')
})

test('mobile room summaries recheck original evidence and workspace access before and after archival', async t => {
  const { call, cobot, state, memory, ledger, workspaces, config } = taskEntry(t)
  memory.permits = () => true
  const { id: room } = await call('crew', { action: 'saveBot', bot: { name: 'QA', workspaceIds: ['A'] } })
  const { taskId } = await call('crew', { action: 'dispatch', room, botId: room,
    workspaceId: 'A', requestId: 'check', team: false, worktree: false, text: 'Private review' })
  const [task] = (await call('taskOverview')).tasks
  const visible = () => cobot.mobile.snapshot(true, true, undefined, true).tasks.filter(t => t.id === taskId)
  assert.equal(visible().length, 1)
  assert.equal(visible()[0].canReference, true)
  assert.equal('canReference' in task, false)
  assert.equal(cobot.mobile.snapshot(true, true).tasks.length, 0)
  const source = state.db.prepare('INSERT OR REPLACE INTO cobot_crew_sources(message,origins) VALUES(?,?)')
  source.run(+task.origin, JSON.stringify(['/unshared']))
  assert.deepEqual(visible(), [])
  await call('cancelTask', { room, taskId })
  ledger.archive(taskId, true)
  assert.deepEqual(visible(), [])
  source.run(+task.origin, JSON.stringify([workspaces[0].path]))
  assert.equal(visible().length, 1)
  assert.equal(visible()[0].canCancel, false)
  assert.ok(!visible()[0].canReference)
  config.workspaces = []
  assert.deepEqual(visible(), [])
})

test('combined task history paginates across rooms after searching and filtering without changing owner history', async t => {
  const { call, memory, ledger } = taskEntry(t)
  memory.permits = () => true
  const { id: bot } = await call('crew', { action: 'saveBot', bot: { name: 'Reviewer', workspaceIds: ['A'] } })
  const ids = new Set<string>()
  for (let i = 0; i < 20; i++) {
    const { id } = await call('saveTask', { requestId: 'owner-' + i, text: 'Save ' + i })
    ledger.archive(id, true)
    ids.add(id)
  }
  const { taskId } = await call('crew', { action: 'dispatch', room: bot, botId: bot, workspaceId: 'A',
    requestId: 'private', team: false, worktree: false, text: 'Check receipts' })
  await call('cancelTask', { room: bot, taskId })
  ledger.archive(taskId, true)
  const first = await call('taskHistory', { overview: true, page: 0 })
  const second = await call('taskHistory', { overview: true, page: 1 })
  assert.equal(first.tasks.length, 20)
  assert.equal(first.more, true)
  assert.equal(second.tasks.length, 1)
  assert.equal(second.more, false)
  assert.deepEqual(new Set([...first.tasks, ...second.tasks].map(t => t.id)), new Set([...ids, taskId]))
  const owner = await call('taskHistory', { overview: true, source: 'cobot' })
  assert.equal(owner.more, false)
  assert.deepEqual(new Set(owner.tasks.map(t => t.id)), ids)
  const botOnly = await call('taskHistory', { overview: true, query: 'Reviewer' })
  assert.deepEqual(botOnly.tasks.map(t => t.id), [taskId])
  assert.deepEqual((await call('taskHistory', { query: 'Reviewer' })).tasks, [])
})

test('crew receipt updates the originating card without a main chat receipt, wakeup or main alert', async t => {
  const { call, view, memory, ledger, agents, log, scheduler, sent, cobot } = taskEntry(t)
  memory.warn = t.mock.fn()
  memory.projects.checkoutBase = () => undefined
  memory.permits = () => true
  await scheduler().reconcile()
  const { id: room } = await call('crew', { action: 'saveBot', bot: { name: 'Reviewer', workspaceIds: ['A'] } })
  const { taskId } = await call('crew', { action: 'dispatch', room, botId: room,
    workspaceId: 'A', requestId: 'dispatch', team: false, worktree: false, text: 'Private review' })
  const [row] = ledger.projects(taskId)
  const project = agents.get(row.sessionId)!
  project.inbox!.nextTurn.length = 0
  project.session.snapshotEvents().push(start,
    { type: 'user/message', seq: 2, data: { id: row.messageId, source: { kind: 'cobot', taskId } } },
    { type: 'assistant/message', seq: 3, data: { message: { content: [{ type: 'text', text: 'Private result.' }] } } },
    { type: 'turn/end', seq: 4, data: { reason: { kind: 'completed' } } })
  ledger.update(row, 'complete', true)
  await cobot.changed()
  assert.equal(ledger.projects(taskId)[0].resultSeq, 3)
  assert.equal(ledger.find(row.sessionId)?.pending, 0)
  assert.deepEqual(memory.warn.mock.calls[0].arguments[0], { code: 'model_unavailable' })
  assert.equal((await view({ room })).tasks[0].projects[0].status, 'complete')
  Object.assign(memory.ctx.get('workspaceRegistry'), { archivedSessionIds: [], pinnedSessionIds: [] })
  const child = { session: { header: { origin: 'subagent', parentSession: row.sessionId } } }
  Object.assign(agents, { list: () => [project, child] })
  const result = await call('cleanupTask', { room, taskId, language: 'zh' })
  assert.equal(result.reason, 'child_session')
  assert.equal(result.archived, false)
  assert.match(result.text, /子会话.*任务未归档/)
  assert.doesNotMatch(result.text, /已回收/)
  assert.match((await call('cleanupTask', { room, taskId, language: 'en' })).text, /child sessions.*not archived/)
  assert.deepEqual(sent, [])
  assert.deepEqual(log, [])
  assert.equal(cobot.status().notification, undefined)
  // Old versions could already have posted a receipt into the main chat.
  log.push({ type: 'plugin:cobot/notification', seq: 0, data: {
    kind: 'complete', keys: ['project/' + row.sessionId + '/1'], text: 'Private result.',
    workspaces: [row.path], project: { sessionId: row.sessionId, taskId, workspace: row.workspace },
  } })
  assert.deepEqual((await view()).messages, [])
  assert.deepEqual((await cobot.petView(new AbortController().signal)).messages, [])
})

test('dismissing a proposal differs from stopping a tracked task', async t => {
  const { call, view } = taskEntry(t)
  const { id } = await call('saveTask', { requestId: 'note', text: 'Check docs', language: 'zh' })
  await call('taskDecision', { taskId: id, decision: 'ignore' })
  const last = (await view()).messages.at(-1)
  assert.equal(last.taskAction.wasFollowing, false)
  assert.equal(last.text, '已忽略。')
})

test('a saved to-do dispatches once to the selected workspace without steering an active chat', async t => {
  const { call, root, ledger, log, agents, workspaces, config, frame, delta, view } = taskEntry(t)
  config.workspaces = ['B']
  Object.assign(workspaces[1], { title: 'Docs' })
  assert.deepEqual(await call('taskWorkspaces'), { workspaces: [{ id: 'B', title: 'Docs' }] })
  log.push({ ...start, seq: 0 }, { ...user, seq: 1 })
  frame('start', 'one')
  delta('Unrelated reply')
  const save = () => call('saveTask', { requestId: 'note', text: 'Check docs\nPrivate planning notes' })
  const { id } = await save()
  assert.equal((await save()).id, id)
  const { tasks: [item], messages } = await view()
  assert.equal(item.title, 'Check docs')
  assert.equal(item.stage, 'proposed')
  assert.equal(messages.length, 2)
  assert.deepEqual(messages[1].taskIds, [id])
  assert.deepEqual(ledger.activeTasks(), [])
  const assign = (updated = item.updated) => call('dispatchTask', { taskId: id, updated, requestId: 'assign',
    workspace: 'B', text: 'Verify the links', goal: true, team: true, worktree: true })
  await assert.rejects(assign(item.updated - 1), /task_unavailable/)
  config.workspaces = []
  await assert.rejects(assign(), /workspace_unavailable/)
  assert.equal(ledger.stage(id), 'proposed')
  config.workspaces = ['B']
  const { sessionId, taskId, mode } = await assign()
  assert.equal(taskId, id)
  assert.equal(mode, 'single')
  assert.equal(ledger.stage(id), 'approved')
  assert.equal(ledger.task(id).remaining, config.taskBudget - 1)
  assert.deepEqual(workspaces[1].sessionIds, [sessionId])
  const sent = JSON.stringify(agents.get(sessionId)!.inbox!.nextTurn)
  assert.match(sent, /Verify the links/)
  assert.doesNotMatch(sent, /Private planning|Unrelated reply|Fix all projects/)
  assert.deepEqual(ledger.origins(root.id, 0, log.length), [])
  const after = await view()
  assert.equal(after.draft.text, 'Unrelated reply')
  assert.equal(after.messages.at(-1).project.taskId, id)
  assert.equal(after.messages.at(-1).fromPanel, true)
  assert.equal(after.tasks.length, 1)
  config.workspaces = []
  assert.deepEqual((await view()).tasks, [])
})

test('chat alone can save, accept and delegate, then start a separate follow-up to the closed task', async t => {
  const { root, tools, log, ledger, call, controls } = taskEntry(t)
  const tool = tools.flatMap(p => p.getAll(root)).find(t => t.name === 'cobot_task')
  const task = async (action, fields = {}) => JSON.parse(await tool.execute({ action, ...fields }, { agent: root }))
  const save = () => task('save', { key: 'later', text: 'Check the release notes' })
  assert.equal((await save()).error, 'direct_request_required')
  log.push({ ...start, seq: 0 }, { ...user, seq: 1 })
  const { id } = await save()
  assert.equal((await task('list')).tasks[0].title, 'Check the release notes')
  assert.deepEqual(ledger.activeTasks(), [])
  Object.assign(controls, { prompt({ content }) {
    log.push({ ...start, seq: log.length }, { type: 'user/message', seq: log.length + 1, data: { ...user.data, content } })
    return { accepted: true }
  } })
  const follow = text => call('send', { text, taskId: id, requestId: text })
  await follow('Start now')
  assert.equal((await task('start', { key: 'duplicate' })).error, 'accept_existing_task')
  assert.equal((await task('accept', { taskId: id })).stage, 'approved')
  const delegate = taskId => task('delegate', { taskId, key: 'docs', workspace: 'A', brief: 'Inspect notes' })
  const { sessionId } = await delegate(id)
  ledger.update(ledger.find(sessionId)!, 'complete')
  assert.equal((await task('finish', { taskId: id })).status, 'ended')
  await follow('Check the next release')
  const next = await task('start', { key: 'next' })
  assert.notEqual(next.id, id)
  assert.ok((await delegate(next.id)).sessionId)
  assert.equal(ledger.task(id).status, 'ended')
  assert.deepEqual(ledger.projects(id).map(row => row.sessionId), [sessionId])
})

test('workspace dispatch retries a known non-delivery and never reissues an uncertain one', async t => {
  const { call, view, ledger, memory, root, agents, workspaces } = taskEntry(t)
  const { id } = await call('saveTask', { requestId: 'note', text: 'Read docs' })
  const assign = (workspace, taskId?) => call('dispatchTask', { requestId: workspace, workspace, taskId, text: 'Read docs' })
  workspaces[0].status = async () => 'offline'
  await assert.rejects(assign('A'), /not_sent/)
  await assert.rejects(assign('A', id), /not_sent/)
  assert.deepEqual((await view()).tasks.map(t => [t.id, t.stage]), [[id, 'proposed']])
  assert.deepEqual(ledger.projects(id), [])
  workspaces[0].status = async () => 'ok'
  assert.equal((await assign('A', id)).taskId, id)
  memory.ctx.get('sessions').flush = async session => session === root.session
  await assert.rejects(assign('B'), /delivery_uncertain/)
  const { sessionId, status } = await assign('B')
  assert.equal(status, 'uncertain')
  assert.deepEqual(workspaces[1].sessionIds, [sessionId])
  assert.equal(agents.get(sessionId)!.inbox!.nextTurn.length, 1)
  await assert.rejects(call('dispatchTask', { requestId: 'B', workspace: 'C', text: 'Read docs' }), /task_unavailable/)
  assert.deepEqual(workspaces[2].sessionIds, [])
})

test('a failed save has no receipt until a successful retry, and erasure hides the saved task', async t => {
  const { call, memory, view, root } = taskEntry(t)
  const store = memory.ctx.get('sessions')
  store.flush = async () => false
  const save = () => call('saveTask', { requestId: 'note', text: 'Check docs' })
  await assert.rejects(save(), /publication_failed/)
  assert.deepEqual((await view()).messages, [])
  store.flush = async () => true
  await save()
  const { messages, tasks } = await view()
  assert.equal(messages.length, 1)
  assert.equal(tasks.length, 1)
  memory.ranges = () => [{ sessionId: root.id, start: Number(tasks[0].origin), end: Number(tasks[0].origin) }]
  assert.deepEqual((await view()).tasks, [])
  assert.deepEqual((await view()).messages, [])
})

test('chat identifies direct assignments and an unsuccessful follow-up keeps the original result and budget', async t => {
  const { root, tools, log, ledger, call, workspaces, view } = taskEntry(t)
  const tool = tools.flatMap(p => p.getAll(root)).find(t => t.name === 'cobot_task')
  const task = async (action, fields = {}) => JSON.parse(await tool.execute({ action, ...fields }, { agent: root }))
  const { taskId, sessionId } = await call('dispatchTask', { workspace: 'A', requestId: 'one', text: 'Check the docs' })
  log.push({ ...start, seq: log.length }, { ...user, seq: log.length + 1 })
  assert.equal((await task('list')).tasks[0].title, 'Check the docs')
  const resolve = () => call('taskDecision', { taskId, decision: 'resolve' })
  await assert.rejects(resolve(), /still_running/)
  ledger.update(ledger.find(sessionId)!, 'complete')
  assert.equal((await task('follow', { taskId })).stage, 'following')
  const before = ledger.task(taskId)
  const retry = async () => call('dispatchTask', { workspace: 'B', taskId, updated: (await view()).tasks[0].updated,
    requestId: 'more', text: 'Check links' })
  workspaces[1].status = async () => 'offline'
  await assert.rejects(retry(), /not_sent/)
  assert.deepEqual(ledger.task(taskId), before)
  assert.equal(ledger.stage(taskId), 'following')
  assert.equal(ledger.projects(taskId).length, 1)
  workspaces[1].status = async () => 'ok'
  const next = await retry()
  ledger.update(ledger.find(next.sessionId)!, 'complete')
  assert.equal((await resolve()).stage, 'resolved')
  assert.equal(ledger.task(taskId).status, 'ended')
})

function nativeProject(f: ReturnType<typeof taskEntry>, sessionId: string) {
  const agent = f.agents.get(sessionId)!
  const { session } = agent
  const events = session.snapshotEvents()
  const emit = (type: string, data: HostEvent['data']) => {
    const event = { seq: events.length, type, data }
    events.push(event)
    f.listeners.get('session/event')(session, event)
  }
  return {
    agent,
    send(id: string, text: string, principal?: string) {
      agent.status = 'running'
      emit('turn/start', {})
      // DSH and CoBot can prepend context before the owner's prompt.
      for (const kind of ['runtime-context', 'cobot-memory-context'])
        emit('user/message', { id: kind + id, source: { kind }, content: [{ type: 'text', text: 'Private context' }] })
      const source = { kind: 'user', rpcId: 'request-' + id, principal }
      emit('user/message', { id, source, content: [{ type: 'text', text }] })
    },
    finish(text: string) {
      emit('assistant/message', { message: { content: [{ type: 'text', text }] } })
      agent.status = 'idle'
      emit('turn/end', { reason: { kind: 'completed' } })
    },
  }
}

test('a native workspace draft leaves the to-do pending until the owner sends the edited brief', async t => {
  const f = taskEntry(t)
  const { call, view, ledger, cobot, workspaces } = f
  const { id } = await call('saveTask', { requestId: 'note', text: 'Inspect docs' })
  const [todo] = (await view()).tasks
  const { sessionId } = await call('prepareTaskDraft', { workspace: 'A', taskId: id, updated: todo.updated })
  const project = nativeProject(f, sessionId)
  assert.deepEqual(workspaces[0].sessionIds, [sessionId])
  assert.deepEqual(project.agent.inbox!.nextTurn, [])
  assert.deepEqual(await call('assignment', { sessionId }), {})
  assert.deepEqual((await view()).tasks, [todo])
  assert.deepEqual(ledger.activeTasks(), [])
  assert.equal(ledger.find(sessionId), undefined)
  project.send('edited', 'Verify setup links')
  await cobot.changed()
  assert.equal(ledger.stage(id), 'approved')
  const [assignment] = ledger.projects(id)
  assert.equal(assignment.sessionId, sessionId)
  assert.equal(assignment.messageId, 'edited')
  assert.equal(assignment.status, 'running')
  assert.equal(ledger.task(id).remaining, f.config.taskBudget - 1)
  assert.deepEqual(await call('assignment', { sessionId }), { brief: 'Verify setup links' })
  assert.equal((await view()).tasks[0].projects[0].title, 'Verify setup links')
  assert.deepEqual(project.agent.inbox!.nextTurn, [])
  project.finish('All links work.')
  await cobot.changed()
  assert.equal(ledger.find(sessionId)?.status, 'complete')
  assert.equal((await view()).messages.find(m => m.kind === 'complete')?.summary, 'All links work.')
})

test('a new native workspace draft tracks only its first message and result', async t => {
  const f = taskEntry(t)
  const { call, view, ledger, cobot } = f
  const { sessionId } = await call('prepareTaskDraft', { workspace: 'B' })
  const project = nativeProject(f, sessionId)
  assert.deepEqual((await view()).tasks, [])
  project.send('first', 'Check memory usage')
  project.finish('No leaks found.')
  project.send('second', 'Private follow-up')
  project.finish('Private answer')
  await cobot.changed()
  const { tasks, messages } = await view()
  assert.deepEqual(tasks.map(item => item.title), ['Check memory usage'])
  assert.equal(ledger.find(sessionId)?.messageId, 'first')
  const inputs = project.agent.session.snapshotEvents().filter(e => e.type === 'user/message')
  assert.deepEqual(inputs.filter(e => cobot.usageActor(sessionId, e.data)).map(e => e.data.id), ['first'])
  assert.equal(messages.find(m => m.kind === 'complete')?.summary, 'No leaks found.')
  assert.doesNotMatch(JSON.stringify([tasks, messages]), /Private/)
})

test('only an authorized, current native workspace draft can consume a pending to-do', async t => {
  for (const reason of ['discard', 'revoke', 'stale', 'remote']) await t.test(reason, async t => {
    const f = taskEntry(t)
    const { call, ledger, view, state, config, cobot } = f
    const { id } = await call('saveTask', { requestId: 'note', text: 'Check docs' })
    const [{ updated }] = (await view()).tasks
    const { sessionId } = await call('prepareTaskDraft', { workspace: 'A', taskId: id, updated })
    if (reason === 'discard') await call('discardTaskDraft', { sessionId })
    if (reason === 'revoke') config.workspaces = []
    if (reason === 'stale')
      state.db.prepare('UPDATE cobot_items SET updated=? WHERE taskId=?').run(updated + 1, id)
    const project = nativeProject(f, sessionId)
    project.send('other', 'Private question', reason === 'remote' ? 'remote' : undefined)
    project.finish('Private answer')
    await cobot.changed()
    assert.equal(ledger.stage(id), 'proposed')
    assert.deepEqual(ledger.activeTasks(), [])
    assert.equal(ledger.find(sessionId), undefined)
    assert.doesNotMatch(JSON.stringify(await view()), /Private/)
  })
})

test('stop targets just one verified live automation and rejects stale or shared turns', async t => {
  const { memory, cobot, root, begin, emit } = memoryHistory(t)
  const api = memory.ctx.get('schedule')
  const row = await api.create({ title: heartbeat.en.title, prompt: heartbeat.en.prompt, target: { kind: 'session', sessionId: root.id } })
  const call = (action: string, fields = {}) => cobot.call({ op: 'automations', action, owner: 'cobot', ...fields },
    new AbortController().signal)
  const read = async () => (await call('list')).rows.find(r => r.id === row.id)
  root.status = 'running'
  begin()
  const first = await read()
  assert.ok(first.runId)
  const stop = ({ runId }) => call('stop', { id: row.id, runId })
  emit('user/message', user.data)
  assert.equal((await read()).runId, undefined)
  await assert.rejects(stop(first), /conflict/)
  assert.equal(root.status, 'running')
  emit('turn/end')
  begin()
  await assert.rejects(stop(first), /conflict/)
  const second = await read()
  assert.notEqual(second.runId, first.runId)
  await stop(second)
  assert.equal(root.status, 'idle')
  assert.equal(row.status, 'active')
  await assert.rejects(stop(second), /conflict/)
})

test('room automations keep private text local and settle durable receipts once in their original room', async t => {
  const { memory, state, api, schedule, root } = automationFixture(t)
  const store = new CrewStore(state)
  const owner = store.saveBot({ name: 'Writer' }).id
  const group = store.saveGroup({ name: 'Team', members: ['cobot', owner] }).id
  const open = () => crewAutomations(memory, store, () => true)
  const { manage, deliver, list, clear } = open()
  const create = { action: 'create', type: 'reminder', title: 'Private', text: 'Private note',
    timing: { kind: 'every', every_seconds: 600 }, owner }
  await assert.rejects(manage({ ...create, text: 'bad\0body' }), /invalid_input/)
  const { id } = await manage(create)
  const next = await manage({ ...create, owner: group, text: 'Team note' })
  const row = schedule.get(id)
  const team = schedule.get(next.id)
  assert.doesNotMatch(JSON.stringify([row, team]), /Private|Writer|Team note/)
  assert.deepEqual((await list()).map(r => r.owner), [owner, group])
  await assert.rejects(manage({ action: 'history', owner: group, id }))
  await assert.rejects(manage({ action: 'delete', owner, id, updatedAt: 'stale' }), /schedule_conflict/)
  const receipt = (r, messageId) => ({ messageId, scheduledAt: 'planned', deliveredAt: 'sent',
    targetSessionId: root.id, prompt: r.prompt })
  row.lastDelivery = receipt(row, 'last')
  team.lastDelivery = receipt(team, 'last')
  let broken = true
  api.history = async ({ id: key, before }) => {
    if (key === next.id) return { records: [team.lastDelivery] }
    if (broken) throw new Error('temporarily offline')
    return before ? { records: [receipt(row, 'first')] } : { nextBefore: 'older', records: [
      row.lastDelivery, { ...receipt(row, 'wrong'), targetSessionId: 'other' }, { ...receipt(row, 'old'), prompt: 'changed' }] }
  }
  await deliver()
  assert.equal(store.messages(owner, 10).length, 0)
  assert.deepEqual(store.messages(group, 10).map(m => m.text), ['Team note'])
  broken = false
  await Promise.all([deliver(), open().deliver()])
  await open().deliver()
  assert.deepEqual(store.messages(owner, 10).map(m => [m.sender, m.text]),
    [['reminder', 'Private note'], ['reminder', 'Private note']])
  assert.deepEqual(store.messages(group, 10).map(m => m.text), ['Team note'])
  const { records } = await manage({ action: 'history', owner, id })
  assert.equal(records.length, 2)
  assert.deepEqual(Object.keys(records[0]), ['scheduledAt', 'deliveredAt'])
  await clear(owner)
  assert.deepEqual([...schedule.keys()], [next.id])
  assert.deepEqual((await list()).map(r => r.owner), [group])
  await clear()
  assert.equal(schedule.size, 0)
})

test('automation switches mute selected apps without revoking grants or spending an idle wake-up', async t => {
  const { memory, state, scheduler, listeners, root } = automationFixture(t)
  memory.permits = () => true
  memory.writable = () => true
  memory.autoOrganize = () => ({ paused: false, running: false })
  const cobot = registerCoBot(memory.ctx, memory)
  t.after(() => cobot.close())
  await scheduler().reconcile()
  const grants = { github: { origin: 'connector:1', identity: 'test' }, feishu: { origin: 'connector:2', identity: 'test' } }
  state.set('cobotConnectors', grants)
  const request = (action: string, fields = {}) => cobot.call({ op: 'automations', action, owner: 'cobot', ...fields },
    new AbortController().signal)
  const toggle = (app: string, enabled: boolean) => request('checkApp', { app, id: '1', enabled })
  await assert.rejects(request('checkApp', { app: 'github', id: 'wrong', enabled: false }), /invalid_input/)
  await toggle('github', false)
  const row = (await request('list')).rows.find(r => r.type === 'heartbeat')
  assert.deepEqual(row.apps, ['github', 'feishu'])
  assert.deepEqual(row.mutedApps, ['github'])
  await toggle('feishu', false)
  assert.deepEqual(await listeners.get('agent/pre-step')({ agent: root, messages: [scheduled.data], step: 1 },
    () => assert.fail('no model admission needed')), { kind: 'enter', messages: [] })
  assert.equal(state.get('cobotBudget', null), null)
  await toggle('github', true)
  await toggle('feishu', true)
  assert.deepEqual(state.get('cobotConnectors', {}), grants)
})

async function handoffEntry(t: TestContext) {
  const f = taskEntry(t)
  const { memory, controls, call } = f
  const sessionId = 'native-session'
  await controls.create({ workspaceId: 'A', sessionId })
  const source = nativeProject(f, sessionId)
  const inputs: unknown[] = []
  const route = { provider: 'local', model: 'source' }
  const task = { title: 'Fix export', summary: 'Goal: export CSV\nTried: cleared cache\nNext: check permissions' }
  Object.assign(memory.history, { provenance: () => ({ route }) })
  Object.assign(memory, { permits: () => true, foreignTurn: new WeakSet(),
    model: async req => {
      assert.deepEqual(req.route, route)
      inputs.push(req.input)
      return { text: JSON.stringify(task) }
    } })
  const handoff = () => call('handoff', { sessionId, language: 'zh' })
  return { ...f, sessionId, source, handoff, inputs, task }
}

test('session handoff saves a single pending task per snapshot without dispatching or changing the source', async t => {
  const { source, sessionId, handoff, inputs, task, view, ledger, agents, root } = await handoffEntry(t)
  source.send('first', 'Export CSV')
  source.finish('Clearing cache did not help')
  const original = structuredClone(source.agent.session.snapshotEvents())
  const [one, two] = await Promise.all([handoff(), handoff()])
  assert.deepEqual(one, two)
  assert.deepEqual(await handoff(), one)
  assert.equal(inputs.length, 1)
  assert.match(JSON.stringify(inputs), /Export CSV.*Clearing cache/)
  assert.doesNotMatch(JSON.stringify(inputs), /Private context/)
  const { tasks, messages } = await view()
  assert.deepEqual(tasks.map(x => x.id), [one.taskId])
  assert.deepEqual(messages.map(m => m.taskIds), [[one.taskId]])
  assert.deepEqual(tasks[0].handoff, { sessionId, workspace: 'A' })
  assert.equal(tasks[0].stage, 'proposed')
  assert.equal(tasks[0].title, task.title)
  assert.equal(tasks[0].summary, task.summary)
  assert.deepEqual(ledger.projects(one.taskId), [])
  assert.deepEqual(ledger.activeTasks(), [])
  assert.deepEqual([...agents.keys()], [root.id, sessionId])
  assert.deepEqual(source.agent.session.snapshotEvents(), original)
  source.send('next', 'Also check the download link')
  source.finish('That link is broken')
  assert.notEqual((await handoff()).taskId, one.taskId)
  assert.equal(inputs.length, 2)
})

test('session handoff can be assigned in place to a different workspace with its original brief', async t => {
  const { controls, agents, root, tools, log, config, source, sessionId, handoff, call, view, ledger, workspaces } = await handoffEntry(t)
  source.send('first', 'Export CSV')
  source.finish('Clearing cache did not help')
  const { taskId } = await handoff()
  const { updated } = (await view()).tasks[0]
  const assign = (revision = updated) => call('delegateTask', { taskId, updated: revision, requestId: 'move', text: '', workspace: 'B' })
  await assert.rejects(assign(updated - 1), /task_unavailable/)
  config.workspaces = ['A']
  await assert.rejects(assign(), /workspace_unavailable/)
  config.workspaces.push('B')
  Object.assign(controls, { prompt: ({ content, mode }) => {
    assert.equal(mode, 'queue')
    log.push({ ...start, seq: log.length }, { ...user, seq: log.length + 1, data: { ...user.data, content, id: 'move' } })
    return { accepted: true }
  } })
  assert.equal((await assign()).accepted, true)
  const tool = tools.flatMap(p => p.getAll(root)).find(t => t.name === 'cobot_task')
  const run = async (action, fields = {}) => JSON.parse(await tool.execute({ action, ...fields }, { agent: root }))
  const list = await run('list')
  assert.deepEqual(list.workspaces.map(w => w.id), ['B'])
  assert.equal(list.tasks[0].id, taskId)
  assert.match(list.tasks[0].summary, /cleared cache/)
  assert.doesNotMatch(JSON.stringify(list), /native-session/)
  assert.equal((await run('start', { key: 'other' })).error, 'accept_existing_task')
  assert.equal((await run('accept', { taskId })).stage, 'approved')
  const delegate = workspace => run('delegate', { taskId, workspace, key: 'csv', brief: 'Check permissions' })
  assert.equal((await delegate('A')).error, 'workspace_unavailable')
  const result = await delegate('B')
  assert.ok(result.sessionId, JSON.stringify(result))
  assert.deepEqual(workspaces[0].sessionIds, [sessionId])
  assert.deepEqual(workspaces[1].sessionIds, [result.sessionId])
  assert.equal(ledger.projects(taskId).length, 1)
  assert.doesNotMatch(JSON.stringify(agents.get(result.sessionId)!.inbox!.nextTurn), /Private context|native-session/)
  assert.equal((await view()).tasks[0].handoff.sessionId, sessionId)
  assert.notEqual((await handoff()).taskId, taskId)
})

test('session handoff sends only the brief to a selected Bot with a per-request workspace', async t => {
  const { source, handoff, call, view, memory, workspaces, ledger } = await handoffEntry(t)
  source.send('first', 'Private source transcript')
  source.finish('Private source reply')
  const { taskId } = await handoff()
  const { updated } = (await view()).tasks[0]
  const save = (name, workspaceIds) => call('crew', { action: 'saveBot', bot: { name, workspaceIds } })
  const { id: botId } = await save('Reviewer', ['B', 'C'])
  await save('Chat only', [])
  const { bots } = await call('taskWorkspaces')
  assert.deepEqual(bots.map(b => b.id), [botId])
  assert.deepEqual(bots[0].workspaces.map(w => w.id), ['B', 'C'])
  const assign = workspace => call('delegateTask', { taskId, updated, botId, workspace, text: 'Check the export', requestId: 'review' })
  await assert.rejects(assign('A'), /workspace_unavailable/)
  await assert.rejects(assign('B'), /model_unavailable/)
  assert.equal(ledger.stage(taskId), 'proposed')
  let received
  const done = Promise.withResolvers<void>()
  memory.route = () => ({ provider: 'local', model: 'source' })
  memory.active = () => false
  Object.assign(memory, { model: async req => {
    try {
      received = req.input.owner
      const task = req.tools.cobot_task
      const list = await task.run({ action: 'list', scope: 'workspaces' })
      assert.deepEqual(list.workspaces.map(w => w.id), ['B'])
      const delegate = workspace => task.run({ action: 'delegate', key: 'review', title: 'CSV', brief: 'Check export', workspace })
      assert.equal((await delegate('C')).error, 'workspace_unavailable')
      const ok = await delegate('B')
      assert.equal(ok.dispatched, true, JSON.stringify(ok))
      done.resolve()
    } catch (e) { done.reject(e) }
    return { text: 'Assigned' }
  } })
  const deliveries = await Promise.all([assign('B'), assign('B')])
  assert.ok(deliveries.every(result => result.accepted))
  await done.promise
  const chat = await call('crew', { action: 'chat', room: botId })
  assert.equal(chat.messages.filter(m => m.sender === 'user').length, 1)
  assert.equal(chat.queued?.length ?? 0, 0)
  assert.match(received, /Check the export[\s\S]+cleared cache/)
  assert.doesNotMatch(received, /Private source|native-session/)
  assert.equal(ledger.stage(taskId), 'approved')
  assert.equal(workspaces[1].sessionIds.length, 1)
  assert.equal(workspaces[2].sessionIds.length, 0)
  assert.equal(ledger.taskRoom(ledger.find(workspaces[1].sessionIds[0])!.taskId), botId)
  assert.deepEqual((await call('taskWorkspaces')).bots, bots)
})

test('session handoff respects source revocation during generation and after saving, including erasure', async t => {
  const { source, sessionId, handoff, memory, view, config, log } = await handoffEntry(t)
  source.send('request', 'Export CSV')
  source.finish('Ready')
  const model = memory.model
  Object.assign(memory, { model: async req => {
    memory.permits = id => id !== sessionId
    return model(req)
  } })
  await assert.rejects(handoff(), /handoff_unavailable/)
  assert.deepEqual(log, [])
  memory.permits = () => true
  Object.assign(memory, { model })
  await handoff()
  const hidden = async () => {
    const { tasks, messages } = await view()
    assert.deepEqual(tasks, [])
    assert.deepEqual(messages, [])
  }
  memory.permits = id => id !== sessionId
  await hidden()
  await assert.rejects(handoff(), /handoff_unavailable/)
  memory.permits = () => true
  config.workspaces = ['B']
  await hidden()
  await assert.rejects(handoff(), /handoff_workspace/)
  config.workspaces = ['A']
  assert.equal((await view()).tasks.length, 1)
  const end = source.agent.session.snapshotEvents().find(e => e.type === 'assistant/message')!.seq
  memory.ranges = scope => scope === 'scope-A' ? [{ sessionId, start: end, end }] : []
  await hidden()
  await assert.rejects(handoff(), /handoff_unavailable/)
})

test('session handoff can retry a failed model or journal flush without duplicating the summary', async t => {
  const { source, handoff, inputs, memory, view, log } = await handoffEntry(t)
  source.send('request', 'Export CSV')
  source.finish('Still checking')
  const model = memory.model
  Object.assign(memory, { model: async () => { throw Error('model_network') } })
  await assert.rejects(handoff(), /model_network/)
  assert.deepEqual(log, [])
  Object.assign(memory, { model })
  const store = memory.ctx.get('sessions')
  store.flush = async () => false
  await assert.rejects(handoff(), /publication_failed/)
  assert.deepEqual((await view()).tasks, [])
  store.flush = async () => true
  const { taskId } = await handoff()
  assert.deepEqual((await view()).tasks.map(task => task.id), [taskId])
  assert.equal(inputs.length, 1)
  assert.equal(log.length, 1)
})

test('session handoff rejects empty sessions and accepts standalone chats without guessing a workspace', async t => {
  const { source, sessionId, handoff, inputs, memory, view, workspaces } = await handoffEntry(t)
  await assert.rejects(handoff(), /handoff_empty/)
  source.send('request', 'Export CSV')
  source.finish('Still checking')
  workspaces[0].sessionIds = []
  await assert.rejects(handoff(), /handoff_workspace/)
  assert.deepEqual(inputs, [])
  source.agent.session.header.cwd = tempDirectory('standalone-')
  memory.project = () => undefined
  const { taskId } = await handoff()
  const [task] = (await view()).tasks
  assert.equal(task.id, taskId)
  assert.equal(task.handoff.sessionId, sessionId)
  assert.equal(task.handoff.workspace, undefined)
})

test('session handoff excludes earlier remote messages and their answers', async t => {
  const { source, handoff, inputs } = await handoffEntry(t)
  source.send('remote', 'Private remote task', 'remote')
  source.finish('Private remote answer')
  await assert.rejects(handoff(), /handoff_empty/)
  source.send('local', 'Check exports')
  source.finish('Testing CSV')
  await handoff()
  assert.match(JSON.stringify(inputs), /Check exports.*Testing CSV/)
  assert.doesNotMatch(JSON.stringify(inputs), /Private remote/)
})

test('delegated DSH catalogs follow only the accepting Bot through admission and reads, then release the owner session', async t => {
  const { memory: host, root, controls, agents, listeners, workspaces: [a] } = fixture(t)
  const memory = new ProjectMemory(host.ctx, tempDirectory('crew-skills-'), async () => assert.fail('unexpected model call'))
  t.after(() => memory.close())
  memory.state.set('cobotSession', root.id)
  const cobot = memory.cobot = registerCoBot(memory.ctx, memory)
  const store = new CrewStore(memory.state)
  const bot = store.saveBot({ name: 'Reviewer', workspaceIds: [a.id] }, [a.id]).id
  const group = store.saveGroup({ name: 'Review', members: ['cobot', bot] })
  const ledger = new Ledger(memory.state)
  const task = ledger.start('user', 1, 'crew/review', 1, { session: root.session, room: group.id, botId: bot })
  store.append(group.id, 'user', 'Review the release', task.id)
  const row = ledger.reserve(task.id, a.id, a.path, 'review', 1).row
  const input = { id: 'delivery', source: { kind: 'cobot', taskId: task.id } }
  ledger.delivered(row, 'message', input.id)
  await controls.create({ sessionId: row.sessionId, workspaceId: a.id })
  const agent = agents.get(row.sessionId)!
  const project = memory.project(a.path)!.id
  const save = (scope: string, name: string, body: string, mode = 'auto') => {
    memory.skills.change(scope, { op: 'create', name, body, description: body, mode })
    return memory.skills.list(scope).find(item => item.active?.body === body)!.id
  }
  const personal = save('global', 'release', 'Personal steps')
  const other = save(project, 'release', 'Workspace steps')
  const manual = save(project, 'manual', 'Manual steps', 'manual')
  const relay = 'bundled:cobot-relay-deploy'
  store.setSkills(bot, [personal, relay, manual])
  store.setSkills('cobot', [other, 'bundled:cobot-avatar-creator'])
  const providers = []
  const registry = { ...memory.ctx, inject(_, mount) {
    mount({ skills: { registerProvider(create) { providers.push(create({ invalidate() {} })) } } })
  } }
  registerBundledSkills(registry, memory)
  registerLearnedSkills(registry, memory)
  const [bundled, learned] = providers
  const lookup = { cwd: a.path, scope: agent }
  const check = async () => {
    assert.deepEqual((await bundled.list(lookup)).map(item => item.name), ['cobot-relay-deploy'])
    const list = await learned.list(lookup)
    assert.deepEqual(list.map(item => item.description), ['Personal steps'])
    return list[0]
  }
  const preStep = listeners.get('agent/pre-step')
  await preStep({ agent, messages: [input] }, async () => {
    await check()
    return { kind: 'enter', messages: [input] }
  })
  const events = agent.session.snapshotEvents()
  events.push(start, { ...user, data: input })
  const candidate = await check()
  assert.equal((await learned.get(candidate, lookup)).content, 'Personal steps')
  const cached = (await bundled.list(lookup))[0]
  store.setSkills(bot, [])
  assert.equal(await bundled.get(cached, lookup), undefined)
  assert.equal(await learned.get(candidate, lookup), undefined)
  store.setSkills(bot, [other, relay])
  assert.deepEqual((await learned.list(lookup)).map(item => item.description), ['Workspace steps'])
  store.saveGroup({ id: group.id, members: ['cobot', store.saveBot({ name: 'Writer' }).id] })
  assert.deepEqual(await bundled.list(lookup), [])
  assert.deepEqual(await learned.list(lookup), [])
  events.push({ type: 'turn/end', seq: 3, data: {} }, { ...start, seq: 4 }, { ...user, seq: 5 })
  assert.equal(cobot.delegatedSkillIds(agent), undefined)
  assert.equal((await bundled.list(lookup)).length, 2)
  assert.deepEqual((await learned.list(lookup)).map(item => item.description), ['Manual steps', 'Workspace steps'])
})

test('a delegated Goal uses the live main selection and leaves owner Goals and rejected admissions alone', async t => {
  const { cobot, ledger, root, state, agents, controls, config, listeners, workspaces: [a] } = streamingChat(t)
  const task = ledger.start('user', 1, 'release', 1, { session: root.session })
  const row = ledger.reserve(task.id, a.id, a.path, 'release', 1).row
  ledger.delivered(row, 'goal', 'selected-goal')
  await controls.create({ sessionId: row.sessionId, workspaceId: a.id })
  const agent = agents.get(row.sessionId)!
  const ids = ['bundled:cobot-avatar-creator']
  new CrewStore(state).setSkills('cobot', ids)
  const goal = { source: { kind: 'goal', goalId: 'selected-goal' } }
  await listeners.get('agent/pre-step')({ agent, messages: [goal] }, () => {
    assert.deepEqual(cobot.delegatedSkillIds(agent), ids)
    return { kind: 'reject' }
  })
  assert.equal(cobot.delegatedSkillIds(agent), undefined)
  const events = agent.session.snapshotEvents()
  events.push(start, { ...user, data: goal })
  assert.deepEqual(cobot.delegatedSkillIds(agent), ids)
  config.workspaces = []
  assert.deepEqual(cobot.delegatedSkillIds(agent), [])
  events.push({ type: 'turn/end', seq: 3, data: {} }, { ...start, seq: 4 },
    { ...user, seq: 5, data: { source: { kind: 'goal', goalId: 'owner-goal' } } })
  assert.equal(cobot.delegatedSkillIds(agent), undefined)
})
