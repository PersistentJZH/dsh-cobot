import type { Finding } from './cobot-items.ts'
import { randomUUID } from 'node:crypto'
import { check, field, type Dispatch, type Ledger } from './cobot-ledger.ts'
import { contextKind, human } from './conversation-search.ts'
import {
  isEmptyProjection, messageText, movedContextKind, retiredHeartbeat, type Agent, type Host, type HostEvent, type Message,
} from './host.ts'
import { redact } from './redact.ts'
import { petPreviewText } from './pet-preview.ts'
import type { ProjectMemory } from './service.ts'
import type { Report } from './cobot-reports.ts'

export type Schedule = {
  id: string
  target: { kind: string; sessionId: string }
  title: string
  prompt: string
  kind: string
  everySeconds?: number
  time?: string
  timeZone?: string
  weekdays?: number[]
  expression?: string
  executionActive?: boolean
  scheduledAt: string
  status: string
  updatedAt?: string
  deliveryFloorEndsAt?: string
  lastDelivery?: { messageId: string; scheduledAt: string }
}
type Receipt = { targetSessionId: string; messageId: string; scheduledAt: string; deliveredAt?: string; prompt?: string }
type Captured = { seq: number; ids: string[]; batchIds?: string[]; briefings?: string[]; ticks?: string[] }
type Due = { id: string; due: string; text: string }
type Binding = {
  type: 'heartbeat' | 'reminder' | 'briefing'
  paused?: true
  workspaces: string[]
  through?: string
  ownerSeq?: number
  contextBound?: true
}
type Bindings = Record<string, Binding>
export type ScheduleNotice = 'reminder' | 'briefing'
export type TaskSummary = { taskId: string; receipts: number[] }
type Publish = (text: string, keys: string[], scopes: string[], report?: Report, notice?: ScheduleNotice,
  current?: () => boolean | Promise<boolean>, preview?: string, items?: Finding[], summary?: TaskSummary) => Promise<void>
export type Args = Record<string, unknown>
const previousPrompts = new Set([
  '[CoBot heartbeat] Check active tasks and the plan. Stay silent unless something useful changed.',
  '检查进行中的任务和待办计划。只在有重要进展或需要确认时发送通知。没有待跟进事项时，CoBot 会跳过本次模型调用。',
  'Check ongoing tasks and pending plans. Send a notification only for important updates or decisions. CoBot skips the model call when there is nothing to follow up on.',
])
export const heartbeat = {
  zh: {
    title: 'CoBot 小助手 · 任务跟进',
    prompt: '检查进行中的任务和待办计划。若已连接应用，结合近期工作和记忆，主动核实值得跟进的变化。只有新发现会影响用户的判断或下一步行动时才通知。没有待跟进事项且未开启连接器时跳过模型调用。',
  },
  en: {
    title: 'CoBot · Task follow-up',
    prompt: 'Check ongoing tasks and pending plans. With connected apps, use recent work and memory to investigate relevant changes. Notify only when new evidence changes a decision or next step. Skip the model call without tasks, plans or connected apps.',
  },
}
const defaults = new Set([...previousPrompts, heartbeat.zh.prompt, heartbeat.en.prompt])
const backgroundInputs = new Set([
  contextKind, 'cobot-discovery', 'runtime-context', 'compact-checkpoint', 'cobot-withdrawn', 'cobot-revoked', 'ptc-mode',
])
const defaultInterval = 3600
export const eventTag = '[CoBot event]'

// DSH validates calendar dates, time zones and the next occurrence. Only pass
// the timing selectors supported by the owner editor, never a client target.
export function automationTiming(value: unknown) {
  check(value && typeof value === 'object', 'invalid_input')
  const input = value as Args
  const { kind, every_seconds, after_seconds } = input
  if (kind === 'every') {
    check(typeof every_seconds === 'number' && Number.isSafeInteger(every_seconds) && every_seconds >= 60, 'invalid_input')
    return { kind, every_seconds }
  }
  if (kind === 'after') {
    check(typeof after_seconds === 'number' && Number.isSafeInteger(after_seconds) && after_seconds > 0, 'invalid_input')
    return { kind, after_seconds }
  }
  if (kind === 'at') return { kind, at: field(input.at, 64) }
  check(kind === 'daily' || kind === 'weekly', 'invalid_input')
  const clock = input[kind] as Args
  check(clock && typeof clock === 'object', 'invalid_input')
  const daily = { time: field(clock.time, 12), time_zone: field(clock.time_zone, 128) }
  if (kind === 'daily') return { kind, daily }
  const { weekdays } = clock
  check(Array.isArray(weekdays) && weekdays.length && weekdays.length <= 7 && new Set(weekdays).size === weekdays.length &&
    weekdays.every(day => Number.isInteger(day) && day >= 1 && day <= 7), 'invalid_input')
  return { kind, weekly: { ...daily, weekdays } }
}

export function automationRow(row: Schedule) {
  const { id, status, kind, everySeconds, time, timeZone, weekdays, expression, scheduledAt, updatedAt, executionActive } = row
  return { id, status, kind, everySeconds, time, timeZone, weekdays, expression, scheduledAt, updatedAt: updatedAt ?? null,
    ...(executionActive && { executionActive: true }) }
}

function jsonField(line: string | undefined, name: string) {
  if (!line?.startsWith(name + ': ')) return
  try {
    return JSON.parse(line.slice(name.length + 2))
  } catch {
    return
  }
}

function defaultRow(row: { reminder_prompt?: unknown }) {
  return typeof row.reminder_prompt === 'string' && defaults.has(row.reminder_prompt) &&
    Object.keys(row).every(k => ['schedule_id', 'occurrence_at', 'reminder_prompt'].includes(k))
}

// DSH appends the inbox message before committing lastDelivery. Read only
// the delivered envelope. The current schedule may already have been edited.
// A trusted ID with unfamiliar content still runs as a normal schedule.
function envelope(message: Message) {
  if (message.source?.kind !== 'schedule' || !message.id) return
  const lines = messageText(message).split('\n')
  const single = message.content?.length === 1
  if (lines[0] === '[SCHEDULE REMINDER BATCH]') {
    const rows = jsonField(lines[2], 'reminders_json')
    if (!Array.isArray(rows) || !rows.length || !rows.every(r => typeof r?.schedule_id === 'string')) return
    const batch = single && lines.length === 3 ? rows : undefined
    const routines = batch?.filter(defaultRow).map(r => String(r.schedule_id)) ?? []
    return { ids: rows.map(r => String(r.schedule_id)), routine: routines.length === rows.length, routines, rows: batch }
  }
  const change = lines[0] === '[SCHEDULE CHANGE]'
  if (!change && lines[0] !== '[SCHEDULE REMINDER]') return
  const id = jsonField(lines[change ? 4 : 2], 'schedule_id_json')
  if (typeof id !== 'string') return
  if (change) return { ids: [id], change }
  const source = jsonField(lines.at(-1), 'source_input_json')
  const tasks = typeof source === 'string' && source.startsWith(eventTag + ' ')
    ? source.slice(eventTag.length + 1).split(' ') : undefined
  const routine = single && lines.length === 5 && lines[3].startsWith('occurrence_at: ') &&
    defaults.has(jsonField(lines[4], 'reminder_prompt_json'))
  return { ids: [id], routine, tasks }
}

export function scheduleActivity(message: Message) {
  const input = envelope(message)
  return input?.tasks ? 'event' : input?.routine ? 'heartbeat' : 'scheduled'
}

function readOnly(name?: string, args?: string) {
  if (name !== 'cobot_task' && name !== 'cobot_schedule')
    return ['cobot_connector', 'cobot_workspace', 'memory_read', 'memory_search', 'conversation_search',
      'web_search', 'web_fetch', 'cobot_notify'].includes(name ?? '')
  try {
    const { action } = JSON.parse(args ?? '')
    return action === 'list' || (name === 'cobot_task' && (action === 'status' || action === 'results'))
  } catch { return false }
}

// An attempted notification can be suppressed as a duplicate. Actual
// publication always leaves its own durable receipt in the CoBot session.
function observationOnly(events: readonly HostEvent[]) {
  return events.every(({ type, data }) => {
    if (type === 'tool/call') return readOnly(data.name, data.arguments)
    if (type === 'assistant/message') return data.message?.content?.every(block =>
      block.type !== 'tool-call' || readOnly(block.name, block.arguments)) === true
    return type !== 'plugin:cobot/notification' && !type.startsWith('tool/ptc-') && !type.startsWith('approval/')
  })
}

export function quietCheck(events: readonly HostEvent[]) {
  return events.every(e => e.type !== 'turn/end' || e.data.reason?.kind === 'completed') && observationOnly(events)
}

// Only retire whole, unmodified exchanges. Leave runtime, system and memory
// messages in place. Never split a tool pair, or touch a compaction checkpoint.
function quietHeartbeatRanges(turn: HostEvent[], nodes: readonly number[]) {
  if (!quietCheck(turn)) return
  const pending = new Map<string, string>()
  const historical = new Set<number>()
  const ranges: number[][] = []
  let group: number[] | undefined
  for (const event of turn) {
    const { type, data, surfaceOp } = event
    if (surfaceOp && surfaceOp !== 'append') {
      // One-to-one previews and restores edit earlier tool pairs, never a
      // call from this exchange. A restore may target this turn's preview.
      const target = surfaceOp.startSeq
      if (type === 'tool/result' && target === surfaceOp.endSeq && event.sourceEventSeqs?.length === 1 &&
        event.sourceEventSeqs[0] === target && (target < turn[0].seq || historical.has(target))) {
        historical.add(event.seq)
        continue
      }
      // Consecutive ticks may begin by retiring their predecessor or by
      // refreshing a memory node. Neither operation belongs to this exchange.
      if (surfaceOp.startSeq < turn[0].seq && surfaceOp.endSeq < turn[0].seq && (retiredHeartbeat(event) ||
        isEmptyProjection(event, movedContextKind) || (type === 'user/message' && data.source?.kind === contextKind))) continue
      return
    }
    if (type === 'tool/call') {
      if (!data.callId || !data.name || pending.get(data.callId) !== data.name) return
    }
    if (type === 'assistant/message') {
      if (pending.size || !data.message?.content) return
      for (const block of data.message.content) {
        if (block.type !== 'tool-call') continue
        if (!block.id || !block.name || pending.has(block.id)) return
        pending.set(block.id, block.name)
      }
    } else if (type === 'tool/result') {
      const id = data.message?.toolCallId
      if (!id || id !== data.message?.source?.callId || !pending.delete(id)) return
    } else if (type !== 'user/message' || !['schedule', 'cobot-discovery'].includes(data.source?.kind ?? '')) {
      if (surfaceOp) {
        if (pending.size) return
        group = undefined
      }
      continue
    }
    if (surfaceOp !== 'append') return
    if (!group) ranges.push(group = [])
    group.push(event.seq)
  }
  if (pending.size || !ranges.length) return
  let at = 0
  for (const range of ranges) {
    at = nodes.indexOf(range[0], at)
    if (at < 0 || range.some((seq, i) => nodes[at + i] !== seq)) return
    at += range.length
  }
  return ranges
}

// DSH owns all timing and inbox delivery. Local checks read its durable
// receipts and retry publication. They never infer that a reminder is due.
export class CoBotSchedules {
  private memory: ProjectMemory
  private ledger: Ledger
  private publish: Publish
  private allowed: (path: string) => boolean
  private open: () => boolean
  private connected: () => boolean
  private interval = defaultInterval
  private nextEvent = 0
  private collectUntil = 0
  private sending = false
  private pending?: ReturnType<typeof setTimeout>
  private working = Promise.resolve()
  private get ctx(): Host {
    return this.memory.ctx
  }
  private get state() {
    return this.memory.state
  }
  private get api() {
    return this.ctx.get('schedule')
  }
  private get root() {
    return this.state.get('cobotSession', '')
  }
  private get entries() {
    return this.state.get<Bindings>('cobotSchedules', {})
  }

  constructor(
    memory: ProjectMemory,
    ledger: Ledger,
    allowed: (path: string) => boolean,
    open: () => boolean,
    publish: Publish,
    connected = () => false
  ) {
    this.memory = memory
    this.ledger = ledger
    this.publish = publish
    this.connected = connected
    this.allowed = allowed
    this.open = open
  }

  private owns(row?: Schedule) {
    return row?.target?.kind === 'session' && row.target.sessionId === this.root
  }
  private valid(entry: Binding | undefined, permitted = this.open) {
    // Retire the old per-connector defaults through normal schedule cleanup.
    if (!permitted() || !entry || 'connector' in entry || !entry.workspaces.every(this.allowed)) return false
    if (entry.type === 'heartbeat') return true
    const { ownerSeq } = entry
    const session = this.root
    return !!entry.contextBound && (ownerSeq === undefined || !this.memory.ranges('global').some(
      r => r.sessionId === session && r.start <= ownerSeq && ownerSeq <= r.end))
  }
  private binding(id: string) {
    const entries = this.entries
    if (Object.hasOwn(entries, id)) return entries[id]
  }
  private save(id: string, entry?: Binding) {
    const entries = this.entries
    if (entry) entries[id] = entry
    else delete entries[id]
    this.state.set('cobotSchedules', entries)
  }

  delivery(message: Message) {
    const input = envelope(message)
    if (!input) return
    const { tasks } = input
    // The host may batch neutral crew triggers with CoBot's own reminders.
    // Only known crew ids are separable. Unknown ids still fail the whole batch.
    const crew = this.state.get('crewAutomations', {})
    const forCoBot = (id: string) => !Object.hasOwn(crew, id)
    const ids = input.ids.filter(forCoBot)
    if (!ids.length) return
    const routine = input.routine || ids.length === input.routines?.filter(forCoBot).length
    const bindings = this.entries
    if (!ids.every((id) => Object.hasOwn(bindings, id) && this.valid(bindings[id]))) return
    // A recurring delivery can include a reminder or briefing in the same envelope.
    // Project events use the heartbeat's ID, with their own source input.
    const kind = input.change ? 'change'
      : !ids.every(id => bindings[id].type === 'heartbeat') ? 'scheduled'
      : tasks ? 'event' : routine ? 'heartbeat' : 'scheduled'
    const reminders = ids.filter(id => bindings[id].type === 'reminder')
    // Only the real recurring tick may inspect connected sources. The same
    // DSH ID also carries change notices and project events. A batch can
    // contain the tick alongside an unrelated reminder.
    const ticks = ids.filter(id => bindings[id].type === 'heartbeat' && (kind === 'heartbeat' || input.routines?.includes(id)))
    const briefings = ids.filter(id => bindings[id].type === 'briefing' ? kind === 'scheduled' :
      ticks.includes(id) && this.connected())
    // Classify the admitted envelope now, before a one-shot binding can
    // disappear. Reminder publications have their own independent receipts.
    const activity: 'briefing' | 'followup' | undefined = kind === 'change' ? undefined
      : ids.some(id => bindings[id].type === 'briefing') ? 'briefing'
      : ids.some(id => bindings[id].type === 'heartbeat') ? 'followup' : undefined
    return { ids, ...(ids.length !== input.ids.length && { batchIds: input.ids }),
      paths: new Set(ids.flatMap((id) => bindings[id].workspaces)), kind, tasks, reminders,
      briefings, briefing: briefings.length > 0, activity, ticks }
  }

  private async activeBriefings(ids: string[]) {
    if (!this.api || !ids.length) return false
    const before = this.entries
    const rows = await Promise.all(ids.map(id => this.get(id).catch(() => undefined)))
    // A one-shot briefing may already be marked ended when its message
    // reaches the model. A paused or deleted briefing cannot run.
    return rows.every(row => {
      if (!row || !this.owns(row)) return false
      const entry = this.binding(row.id)
      if (!entry || !this.valid(entry) || entry.paused !== before[row.id]?.paused) return false
      this.observe(row, entry)
      if (entry.type === 'heartbeat') return this.connected() && row.status === 'active'
      return entry.type === 'briefing' && (row.status === 'active' || row.status === 'ended')
    })
  }

  async activeBriefing(message: Message) {
    const delivery = this.delivery(message)
    return !!delivery?.briefing && await this.activeBriefings(delivery.briefings) && !!this.delivery(message)?.briefing
  }

  capture(event: HostEvent) {
    const delivery = this.delivery(event.data)
    if (!delivery) return
    // The active binding can disappear as soon as a one-shot reminder ends.
    // Keep proof even for a known personal delivery with zero workspace rows.
    this.state.write(() => {
      for (const path of delivery.paths) this.ledger.track(this.root, event.seq, path)
      this.state.set('cobotDelivery:' + event.data.id, {
        seq: event.seq, ids: delivery.ids, batchIds: delivery.batchIds, ticks: delivery.ticks,
        ...(delivery.briefing && { briefings: delivery.briefings }),
      })
    })
    return delivery.activity
  }

  private receipt(event: HostEvent, input?: ReturnType<typeof envelope>) {
    if (event.type !== 'user/message' || event.data.source?.kind !== 'schedule') return
    const receipt = this.state.get<Captured | undefined>('cobotDelivery:' + event.data.id, undefined)
    if (receipt?.seq === event.seq &&
      JSON.stringify(receipt.batchIds ?? receipt.ids) === JSON.stringify((input ?? envelope(event.data))?.ids))
      return receipt
  }

  known(event: HostEvent) {
    return !!this.receipt(event)
  }

  // Return an extraction-only replacement, or undefined to keep the original.
  // An empty string removes only the built-in tick. A custom briefing can have
  // identical wording, so use the binding type captured at delivery as well.
  scheduleForMemory(event: HostEvent, archive = false) {
    if (event.type !== 'user/message' || event.data.source?.principal !== undefined || event.sourceEventSeqs?.length) return
    const input = envelope(event.data)
    if (!input || (!input.routine && !input.rows)) return
    const receipt = this.receipt(event, input)
    // Older receipts didn't record binding types. Only archival of an already
    // published source can recognize a missing receipt, never a conflicting one.
    if (!receipt && (!archive || this.state.get('cobotDelivery:' + event.data.id, undefined) !== undefined)) return
    const ticks = receipt?.ticks ?? input.ids.filter(id => this.binding(id)?.type === 'heartbeat')
    if (!ticks.length && !receipt?.batchIds) return
    if (input.routine && input.ids.every(id => ticks.includes(id))) return ''
    if (input.rows) {
      const rest = input.rows.filter(row => (!receipt?.batchIds || receipt.ids.includes(row.schedule_id)) &&
        (!ticks.includes(row.schedule_id) || !defaultRow(row)))
      if (rest.length !== input.rows.length) return rest.length ? JSON.stringify(rest) : ''
    }
  }

  // A summary may span several whole turns. Runtime context and compaction
  // checkpoints are not additional speakers, but a steer always is.
  heartbeatOnly(events: readonly HostEvent[], archive = false) {
    if (events[0]?.type !== 'turn/start' || events.at(-1)?.type !== 'turn/end') return false
    let start: HostEvent | undefined
    let tick = false
    for (const event of events) {
      if (event.type === 'turn/start') {
        if (start) return false
        start = event
        tick = false
      } else if (event.type === 'turn/end') {
        if (!start || start.data.turn !== event.data.turn || !tick) return false
        start = undefined
      } else if (event.type === 'user/message') {
        if (!start || event.data.source?.principal !== undefined) return false
        if (backgroundInputs.has(event.data.source?.kind ?? '')) continue
        if (this.scheduleForMemory(event, archive) !== '') return false
        tick = true
      }
    }
    return !start
  }

  retirementRanges(turn: HostEvent[], nodes: readonly number[]) {
    if (this.heartbeatOnly(turn)) return quietHeartbeatRanges(turn, nodes)
  }

  // Failed checks without effects don't need extraction either. Only completed
  // ones are eligible for retiring context or archiving a published summary.
  silentHeartbeat(events: readonly HostEvent[]) {
    return this.heartbeatOnly(events) && observationOnly(events)
  }

  wasBriefing(event: HostEvent) {
    return !!this.receipt(event)?.briefings?.length
  }

  // A delivered notice answers just one check. A mixed batch, a steer or
  // an unrecognized input may still need the model after publication.
  singleBriefing(turn: readonly HostEvent[]) {
    let found = false
    for (const event of turn) {
      if (event.type !== 'user/message') continue
      if (event.data.source?.principal !== undefined) return false
      if (backgroundInputs.has(event.data.source?.kind ?? '')) continue
      const receipt = this.receipt(event)
      if (found || receipt?.ids.length !== 1 || receipt.briefings?.length !== 1) return false
      found = true
    }
    return found
  }

  // Tool guards run synchronously after admission. Keep the fact of a
  // briefing separate from the continuing right to read its sources.
  scheduledBriefing(event: HostEvent) {
    const ids = this.receipt(event)?.briefings
    return !!this.api && !!ids?.length && ids.every(id => {
      const entry = this.binding(id)
      return (entry?.type === 'briefing' || (entry?.type === 'heartbeat' && this.connected())) &&
        !entry.paused && this.valid(entry)
    }) && this.ledger.origins(this.root, event.seq, event.seq).every(this.allowed)
  }

  // Before DSH appends the receipt, use only admitted, verified envelopes.
  admittedRoutine(messages: Message[]) {
    if (!this.connected() || messages.some(m => m.source?.principal !== undefined || m.source?.kind === 'user')) return
    const deliveries = messages.map(m => this.delivery(m))
    if (deliveries.some(d => d?.ticks.length) &&
      deliveries.every(d => !d || d.briefings.every(id => d.ticks.includes(id)))) return this.interval
  }

  // The receipt survives settlement of a reminder batched with a tick.
  // A user-requested briefing in the same turn retains its own search scope.
  routineInterval(turn: HostEvent[]) {
    const ids = turn.flatMap(event => this.receipt(event)?.briefings ?? [])
    if (ids.length && ids.every(id => this.binding(id)?.type === 'heartbeat') &&
      turn.every(event => event.type !== 'user/message' || event.data.source?.kind !== 'user'))
      return this.interval
  }

  private observe(row: Schedule, entry = this.binding(row.id)) {
    if (entry?.type === 'heartbeat')
      this.interval = row.everySeconds && row.everySeconds > 0 ? row.everySeconds : defaultInterval
    const paused = row.status === 'paused'
    if (entry && entry.type !== 'reminder' && !!entry.paused !== paused)
      this.save(row.id, { ...entry, paused: paused || undefined })
  }

  private async get(id: string, prune = true): Promise<Schedule | undefined> {
    const row = await this.api.view({ id })
    if (!this.owns(row)) {
      if (prune && (row?.code === 'schedule_not_found' || row?.target)) this.save(id)
      return
    }
    if (row.id === id) return row
  }

  private async listed(canRead?: () => boolean) {
    if (!this.api) return []
    const rows = await Promise.all(Object.keys(this.entries).map(id => this.get(id, !canRead)))
    // Grants can change while a different row is still loading.
    return rows.flatMap(row => {
      if (!row || !this.owns(row)) return []
      const entry = this.binding(row.id)
      return entry && this.valid(entry, canRead) ? [{ row, entry }] : []
    })
  }

  async list() {
    return (await this.listed()).map(({ row, entry }) => ({
      id: row.id, type: entry.type, title: redact(row.title), status: row.status, scheduledAt: row.scheduledAt,
    }))
  }

  // Owner UI only. A typed-in request has no model context. Editing an
  // existing request keeps its original workspace and erasure constraints.
  async automations(args: Args, canRead = this.open) {
    const { action } = args
    const root = this.root
    const readable = () => !!root && this.root === root && canRead()
    const writable = () => readable() && this.open()
    check(this.api, 'schedule_unavailable')
    check(readable())
    if (action === 'list') {
      const entries = await this.listed(readable)
      check(readable())
      return { rows: entries.map(({ row, entry }) => ({
        ...automationRow(row), owner: 'cobot', type: entry.type, title: redact(row.title), text: redact(row.prompt),
        ...(entry.type === 'heartbeat' && {
          defaultTitle: [heartbeat.zh.title, heartbeat.en.title].includes(row.title), defaultPrompt: defaults.has(row.prompt),
        }),
      })) }
    }
    if (action === 'create') {
      const { type } = args
      check(writable(), 'read_only')
      check(type === 'reminder' || type === 'briefing', 'invalid_input')
      const { id } = await this.create({ type, workspaces: [], contextBound: true },
        redact(field(args.title, 120)), redact(field(args.text, 4000)), automationTiming(args.timing), writable)
      check(writable())
      return { id }
    }
    const id = field(args.id)
    check(this.valid(this.binding(id), readable))
    const row = await this.get(id, false)
    const entry = this.binding(id)
    check(row && entry && this.valid(entry, readable))
    if (action === 'history') {
      const page = await this.api.history({ id, limit: 10 })
      check(Array.isArray(page.records) && this.valid(this.binding(id), readable))
      // A task may be retargeted while the history request is in flight.
      check(await this.get(id, false) && this.valid(this.binding(id), readable))
      return { records: (page.records as Receipt[]).slice(0, 10)
        .filter(record => record.targetSessionId === root)
        .map(({ scheduledAt, deliveredAt }) => ({ scheduledAt, deliveredAt })) }
    }
    check(writable(), 'read_only')
    const expectedUpdatedAt = row.updatedAt ?? null
    check(args.updatedAt === expectedUpdatedAt, 'schedule_conflict')
    if (action === 'delete') {
      check(entry.type !== 'heartbeat', 'invalid_input')
      await this.remove(id, row)
      check(writable())
      return { id }
    }
    let patch: Args
    if (action === 'pause' || action === 'resume') {
      check(row.status === (action === 'pause' ? 'active' : 'paused'), 'schedule_conflict')
      patch = { active: action === 'resume' }
    } else {
      check(action === 'update', 'invalid_input')
      const timing = args.timing === undefined ? undefined : automationTiming(args.timing)
      if (entry.type === 'heartbeat') {
        check(timing?.kind === 'every' && args.title === undefined && args.text === undefined, 'invalid_input')
        patch = { timing }
      } else {
        patch = { title: redact(field(args.title, 120)), prompt: redact(field(args.text, 4000)), ...(timing && { timing }) }
      }
    }
    const result = await this.api.edit({ id, action: 'update', patch, expectedUpdatedAt }, root)
    check(this.valid(this.binding(id), writable))
    check(result.id === id && this.owns(result), 'schedule_conflict')
    this.observe(result)
    return { id }
  }

  async cancel(id: string) {
    const entry = this.binding(id)
    check(entry && this.valid(entry) && entry.type !== 'heartbeat')
    await this.remove(id)
  }

  private async remove(id: string, row?: Schedule) {
    row ??= await this.get(id)
    if (!row) return
    const result = await this.api.edit({ id, action: 'delete', expectedUpdatedAt: row.updatedAt ?? null }, this.root)
    check(result.deleted || result.code === 'schedule_not_found', 'schedule_conflict')
    this.save(id)
  }

  private async create(entry: Binding, title: string, prompt: string, timing: object, permitted = this.open) {
    check(this.valid(entry, permitted))
    const target = { kind: 'session', sessionId: this.root }
    const row = await this.api.create({ target, timing, title, prompt }, this.root)
    check(this.owns(row), row.code ?? 'schedule_failed')
    this.save(row.id, entry)
    if (!this.valid(entry, permitted)) {
      await this.remove(row.id)
      throw Error('revoked')
    }
    return { id: row.id, scheduledAt: row.scheduledAt }
  }

  private heartbeatId() {
    return Object.keys(this.entries).find((id) => this.binding(id)?.type === 'heartbeat')
  }

  // A generated title can disclose as much as the body. Only literal owner
  // wording is independent of earlier material reads and their compactions.
  private prior(end: number, title?: string, text?: string) {
    const events = this.ctx.agents.get(this.root)?.session.snapshotEvents()
    if (title && text) {
      const owner = events?.findLast(e => e.seq === end && human(e))
      const request = owner && messageText(owner.data)
      if (request?.includes(title) && request.includes(text)) return []
    }
    const reset = events?.findLast(e =>
      e.seq <= end && e.type === 'user/message' && e.data.source?.kind === 'cobot-revoked')
    return this.ledger.origins(this.root, reset?.seq ?? 0, end)
  }

  async reconcile() {
    if (!this.api) return
    for (const [id, entry] of Object.entries(this.entries)) {
      // Legacy bindings only covered same-turn reads. They stay hidden from
      // every read path until upgraded. Unsettled history may predate edits
      // to the current title or prompt, so never infer a quote in that case.
      if (this.open() && entry.type !== 'heartbeat' && !entry.contextBound) {
        const row = await this.get(id)
        if (!row || !this.binding(id)) continue
        const pending = row.lastDelivery && row.lastDelivery.scheduledAt !== entry.through
        const prior = entry.ownerSeq === undefined
          ? this.ledger.origins(this.root, 0, Number.MAX_SAFE_INTEGER)
          : this.prior(entry.ownerSeq, pending ? undefined : row.title, row.prompt)
        entry.workspaces = [...new Set([...entry.workspaces, ...prior])]
        entry.contextBound = true
        this.save(id, entry)
      }
      if (!this.valid(entry)) await this.remove(id)
    }
    if (!this.open() || !this.root) return
    const language = this.state.get('cobotLanguage', '') || Intl.DateTimeFormat().resolvedOptions().locale
    const { title, prompt } = language.startsWith('zh') ? heartbeat.zh : heartbeat.en
    const id = this.heartbeatId()
    const row = id && await this.get(id)
    if (row) {
      // Patch only the former defaults. Keep user edits, timing, pause state and delivery history.
      const patch = {
        ...(row.title === 'CoBot' && { title }),
        ...(previousPrompts.has(row.prompt) && { prompt }),
      }
      if (Object.keys(patch).length && this.open())
        await this.api.edit({ id, action: 'update', expectedUpdatedAt: row.updatedAt ?? null, patch }, this.root)
      return
    }
    if (!this.heartbeatId())
      await this.create({ type: 'heartbeat', workspaces: [] }, title, prompt, {
        kind: 'every',
        every_seconds: defaultInterval,
      })
  }

  async manage(args: Args, workspaces: string[], owner: HostEvent | undefined, track?: (path: string) => void) {
    check(this.api, 'schedule_unavailable')
    if (args.action === 'list') {
      // Titles and due prompts can contain project details. Track the model's
      // reads without attaching the owner's settings page to a chat turn.
      check(track)
      const schedules = await this.list()
      const { rows: due } = await this.due()
      for (const row of [...schedules, ...due]) {
        const entry = row && this.binding(row.id)
        check(entry && this.valid(entry), 'revoked')
        for (const path of entry.workspaces) track(path)
      }
      return { schedules, due }
    }
    check(owner, 'owner_input_required')
    if (args.action === 'heartbeat') {
      const id = this.heartbeatId()
      check(id && this.open())
      const row = await this.get(id)
      check(row && this.open() && Number.isSafeInteger(args.seconds) && Number(args.seconds) >= 60)
      const result = await this.api.edit(
        {
          id,
          action: 'update',
          expectedUpdatedAt: row.updatedAt ?? null,
          patch: { timing: { kind: 'every', every_seconds: args.seconds } },
        },
        this.root
      )
      check(this.owns(result), 'schedule_failed')
      return { id, scheduledAt: result.scheduledAt }
    }
    if (args.action === 'cancel') {
      await this.cancel(field(args.id))
      return { cancelled: true }
    }
    check(args.action === 'create' && (args.type === 'reminder' || args.type === 'briefing'))
    const timing = args.timing
    check(timing && typeof timing === 'object' && !Array.isArray(timing), 'invalid_timing')
    let title = field(args.title, 120)
    let text = field(args.text, 4000)
    check(args.source === undefined || args.source === 'request' || args.source === 'context', 'invalid_input')
    let prior = args.source === 'context' ? this.prior(owner.seq) : this.prior(owner.seq, title, text)
    // A standalone alarm can survive revocation without trusting a model's
    // claim that generated words contain no material from previous reads.
    // Use only a verified owner excerpt when the paraphrase is ambiguous.
    const request = messageText(owner.data).trim()
    if (args.type === 'reminder' && args.source !== 'context' && !workspaces.length && prior.length &&
      human(owner) && request && request.length <= 4000) {
      const quote = args.quote === undefined ? request : field(args.quote, 4000)
      check(request.includes(quote), 'invalid_input')
      title = request.includes(title) ? title : Array.from(quote).slice(0, 120).join('')
      text = request.includes(text) ? text : quote
      // The original tool call may still contain generated details.
      for (const path of prior) track?.(path)
      prior = []
    }
    // The creation call itself can repeat a project fact in chat history.
    for (const path of prior) track?.(path)
    workspaces = [...new Set([...workspaces, ...prior])]
    const created = await this.create({ type: args.type, workspaces, ownerSeq: owner.seq, contextBound: true },
      redact(title), redact(text), timing)
    if (title !== args.title || text !== args.text) return { ...created, title: redact(title), text: redact(text) }
    return created
  }

  // Pending is stored on the dispatch itself. A late acknowledgement may
  // only clear the captured revision, never a subsequent completion.
  async submit(rows: Dispatch[]) {
    const pending = rows.filter((row) => row.pending && this.allowed(row.path) && this.ledger.active(row))
    if (!pending.length) this.collectUntil = 0
    if (!pending.length || this.sending || !this.api || !this.open() || this.nextEvent > Date.now()) return
    const id = this.heartbeatId()
    if (!id) return
    // Project cards are already visible. Don't spend the host's one event
    // per minute on a partial success if a sibling is about to finish.
    // A blocker or settled task wakes immediately. The normal poll releases
    // partial results after the short window even if a sibling stays busy.
    if (pending.every(row => row.status === 'complete')) {
      const busy = new Set(this.ledger.activeDispatches()
        .filter(row => ['creating', 'queued', 'running'].includes(row.status)).map(row => row.taskId))
      if (pending.every(row => busy.has(row.taskId))) {
        this.collectUntil ||= Date.now() + 10000
        if (Date.now() < this.collectUntil) return
      }
    }
    this.collectUntil = 0
    this.sending = true
    try {
      const row = await this.get(id)
      // DSH accepts source events only on active schedules. Keep pending
      // work for resume without delaying the separately delivered task report.
      if (row?.status !== 'active' || !this.open()) return
      const tasks = [
        ...new Set(
          pending.filter((item) => this.ledger.active(item) && this.allowed(item.path)).map((item) => item.taskId)
        ),
      ]
      if (!tasks.length) return
      this.nextEvent = Date.now() + 60000
      await this.api.submit(id, { text: eventTag + ' ' + tasks.join(' ') })
      if (this.open()) for (const item of pending) this.ledger.acknowledge(item)
    } catch {
      // Rejection can happen after inbox acceptance. Never retry work itself.
      const row = await this.get(id).catch(() => undefined)
      const floor = Date.parse(row?.deliveryFloorEndsAt ?? '')
      this.nextEvent = Number.isFinite(floor) ? Math.max(Date.now() + 1000, floor) : Date.now() + 60000
    } finally {
      this.sending = false
    }
  }

  private async due() {
    const rows: Due[] = []
    const scanned: Schedule[] = []
    if (!this.api || !this.open()) return { rows, scanned }
    schedules: for (const [id, entry] of Object.entries(this.entries)) {
      if (entry.type !== 'reminder' || !this.valid(entry)) continue
      const row = await this.get(id)
      if (!row || !this.valid(this.binding(id))) continue
      if (!row.lastDelivery || (entry.through && entry.through === row.lastDelivery.scheduledAt)) {
        if (row.status === 'ended') this.save(id)
        continue
      }
      let before: string | undefined
      // Only a fully settled prefix is safe to skip. A recent model notice
      // can arrive before the fallback has published earlier occurrences.
      pages: do {
        const page = await this.api.history({ id, limit: 100, ...(before && { before }) })
        // The history cursor can expire between pages. Keep the checkpoint
        // unchanged for this schedule and continue delivering the others.
        if (!page.records || !this.valid(this.binding(id))) continue schedules
        for (const r of page.records as Receipt[]) {
          if (entry.through && r.scheduledAt === entry.through) break pages
          if (r.targetSessionId !== this.root || this.ledger.sent(id, r.scheduledAt)) continue
          rows.push({
            id,
            due: r.scheduledAt,
            text: redact(r.prompt ?? row.prompt),
          })
        }
        before = page.nextBefore
      } while (before)
      scanned.push(row)
    }
    return { rows: rows.filter((r) => this.valid(this.binding(r.id)) && !this.ledger.sent(r.id, r.due)), scanned }
  }

  private settle({ rows, scanned }: { rows: Due[]; scanned: Schedule[] }) {
    const pending = new Set(rows.filter((r) => !this.ledger.sent(r.id, r.due)).map((r) => r.id))
    for (const { id, lastDelivery, status } of scanned) {
      const entry = this.binding(id)
      if (pending.has(id) || !entry || !this.valid(entry)) continue
      this.save(id, status === 'ended' ? undefined : { ...entry, through: lastDelivery?.scheduledAt })
    }
  }

  // Fallback and model notifications use the same serial publication path.
  // The durable chat event carries the keys too, so a crash between chat
  // flush and the SQLite receipt cannot duplicate a notification on replay.
  private serialize<T>(fn: () => Promise<T>) {
    const next = this.working.then(fn)
    this.working = next.then(
      () => {},
      () => {}
    )
    return next
  }

  private async deliver({ id, due, text }: Due) {
    const entry = this.binding(id)
    if (!entry || !this.valid(entry) || this.ledger.sent(id, due)) return false
    // Each occurrence keeps its own text, permission set and durable key,
    // including a late cobot_notify from an earlier version of the assistant.
    const current = () => this.valid(this.binding(id)) && !this.ledger.sent(id, due)
    try {
      await this.publish(text, [id + '/' + due], entry.workspaces, undefined, 'reminder', current)
    } catch (error) {
      if (current()) throw error
      return false // Cancellation while resolving the chat must not block the next reminder.
    }
    this.ledger.record(id, due)
    return true
  }

  notify(agent: Agent, args: Args, scopes: string[], key?: string, report?: Report, items?: Finding[], summary?: TaskSummary) {
    return this.serialize(async () => {
      const text = redact(field(args.text, 8000))
      check(this.open() && scopes.every(this.allowed))
      if (args.reminders !== undefined) {
        check(Array.isArray(args.reminders) && args.reminders.length, 'invalid_reminders')
        const ids = new Set(args.reminders.map((r) => field(r.id) + '/' + field(r.due)))
        const batch = await this.due()
        const rows = batch.rows.filter((r) => ids.has(r.id + '/' + r.due))
        check(scopes.every(this.allowed))
        let published = false
        for (const row of rows) if (await this.deliver(row)) published = true
        this.settle(batch)
        return { published }
      }
      const messages = agent.session.snapshotEvents()
      const inputs = messages.slice(messages.findLastIndex((e) => e.type === 'turn/start'))
      const schedules = inputs.filter((e) => e.type === 'user/message' && e.data.source?.kind === 'schedule')
      // A one-shot reminder in a mixed delivery can settle before the
      // briefing finishes. Recheck its recorded briefing IDs even then.
      const briefings: string[] = []
      let eventOnly = false
      let taskEvent = false
      for (const event of schedules) {
        const delivery = this.delivery(event.data)
        if (summary && delivery?.kind === 'event' && delivery.tasks?.includes(summary.taskId)) taskEvent = true
        if (delivery?.kind === 'change' || (delivery?.kind === 'event' && !report && !args.sessionId)) {
          eventOnly = true
          continue
        }
        const ids = this.receipt(event)?.briefings ?? delivery?.briefings
        if (!ids) return { published: false }
        briefings.push(...ids)
      }
      if (summary ? !taskEvent : eventOnly && !briefings.length) return { published: false }
      const current = briefings.length ? () => this.activeBriefings(briefings) : undefined
      if (current && !await current()) return { published: false }
      const briefing = !report && !!current
      // A retry or second tool call on the same tick should not interrupt
      // the owner again. Keep explicit scheduled digests independent.
      if (briefing && !key && briefings.every(id => this.binding(id)?.type === 'heartbeat'))
        key = 'follow-up/' + schedules.map(event => event.data.id).join('/')
      if (schedules.length && !briefing && !report) {
        for (const [id, entry] of Object.entries(this.entries)) {
          if (entry.type !== 'reminder') continue
          const row = await this.get(id)
          check(!schedules.some((e) => e.data.id === row?.lastDelivery?.messageId), 'reminder_keys_required')
        }
      }
      if (messages.length) scopes = [...new Set([...scopes, ...this.prior(messages.at(-1)!.seq)])]
      check(this.open() && scopes.every(this.allowed))
      const notice = summary || briefing || key?.startsWith('follow-up/') ? 'briefing' : undefined
      await this.publish(text, [key ?? randomUUID()], scopes, report, notice, current, petPreviewText(args.preview), items, summary)
      return { published: true }
    })
  }

  received() {
    // DSH commits lastDelivery after handing off to pre-step. Coalesce
    // simultaneous receipts and re-read from the host once it can commit.
    // The regular poll still covers slow commits, restarts and failed writes.
    this.pending ??= setTimeout(() => {
      this.pending = undefined
      void this.fallback().catch(() => this.ctx.logger.warn('CoBot will retry pending reminders.'))
    }, 100).unref()
  }

  close() {
    clearTimeout(this.pending)
    return this.working
  }

  fallback() {
    return this.serialize(async () => {
      if (!this.open()) return
      const batch = await this.due()
      // A host receipt is sufficient. No model response, wake-up allowance
      // or timeout is required.
      for (const row of batch.rows) await this.deliver(row)
      this.settle(batch)
    })
  }
}
