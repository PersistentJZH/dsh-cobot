import { randomUUID } from 'node:crypto'
import { content, type CrewStore } from './cobot-crew-store.ts'
import { check, field } from './cobot-ledger.ts'
import { automationRow, automationTiming, type Args, type Schedule } from './cobot-schedule.ts'
import { modelErrorCodes } from './model-errors.ts'
import type { ProjectMemory } from './service.ts'

export type CrewBriefing = { owner: string; id: string; title: string; text: string; scheduledAt: string }
type Result = string | { text: string; origins: string[]; validate: () => void }
type Runner = {
  busy(owner: string): boolean
  run(input: CrewBriefing, signal: AbortSignal): Promise<Result>
  spendWakeup(): boolean
}
type Outcome = { status: 'running'; id: string; until: number } | { status: 'failed'; error: string } |
  { status: 'completed' | 'cancelled' | 'skipped' }
type Plan = { owner: string; title: string; text: string; marker: string; through?: string; type?: 'briefing'; last?: Outcome }
export type DetachedSchedule = { id: string; marker: string; session: string }
type Delivery = { messageId: string; targetSessionId: string; scheduledAt: string; deliveredAt: string; prompt?: string }
type Run = { owner: string; runId: string; controller: AbortController; done?: Promise<void> }

// A crashed process must not leave a room permanently busy. The regular poll
// renews a live run. An interrupted receipt remains consumed, never replayed.
const lease = 120_000
function outcome(entry?: Plan): Outcome | undefined {
  const last = entry?.last
  return last?.status === 'running' && last.until <= Date.now() ? { status: 'failed', error: 'model_timeout' } : last
}

// DSH owns the clock. It can batch several rooms and the main assistant in
// one inbox message, so neither the room name nor its text can go in it.
export function crewAutomations(memory: ProjectMemory, store: CrewStore, open: () => boolean, runner?: Runner) {
  const { state } = memory
  const runs = new Map<string, Run>()
  const api = () => memory.ctx.get('schedule')
  const root = () => state.get('cobotSession', '')
  function canRun() {
    const session = root()
    return open() && !!session && memory.permits(session) && memory.writable(memory.ctx.agents.get(session)?.session)
  }
  const key = 'crewAutomations'
  const entries = () => state.get<Record<string, Plan>>(key, {})
  const marker = () => '[CoBot reminder] ' + randomUUID()
  const owns = (row: Schedule) => !!root() && row?.target?.kind === 'session' && row.target.sessionId === root()
  const kind = (id: string) => state.db.prepare('SELECT kind FROM cobot_crew_rooms WHERE id=?').get(id)?.kind
  const exists = (id: string) => !!kind(id)
  function save(id: string, entry?: Plan) {
    state.write(() => {
      const rows = entries()
      if (entry) rows[id] = entry
      else delete rows[id]
      state.set(key, rows)
    })
    if (!entry) runs.get(id)?.controller.abort()
  }
  async function get(id: string, prune = false) {
    const row = await api().view({ id })
    if (row?.id === id && owns(row)) return row as Schedule
    if (prune && (row?.code === 'schedule_not_found' || row?.target)) save(id)
  }
  async function remove(id: string, row: Schedule) {
    const result = await api().edit({ id, action: 'delete', expectedUpdatedAt: row.updatedAt ?? null }, root())
    check(result.deleted || result.code === 'schedule_not_found', 'schedule_conflict')
    save(id)
  }
  async function clear(owner?: string) {
    for (const [id, entry] of Object.entries(entries())) {
      if (owner && owner !== entry.owner) continue
      check(api(), 'schedule_unavailable')
      const row = await get(id, true)
      if (owner) check(open(), 'read_only')
      if (row && entries()[id]?.owner === entry.owner) await remove(id, row)
    }
  }
  // Detach from the local scheduler in the same transaction as the room.
  // The retry record only needs the random marker, never the private prompt.
  function bindings(owner: string): DetachedSchedule[] {
    const session = root()
    return Object.entries(entries()).filter(([, plan]) => plan.owner === owner)
      .map(([id, plan]) => ({ id, marker: plan.marker, session }))
  }
  function detach(owner: string) {
    const rows = entries()
    const pending = bindings(owner)
    for (const { id } of pending) delete rows[id]
    if (pending.length) state.set(key, rows)
    return pending
  }
  async function retire({ id, marker, session }: DetachedSchedule, valid: () => boolean) {
    const scheduler = api()
    const allowed = () => valid() && !!session && memory.permits(session) && memory.writable(memory.ctx.agents.get(session)?.session)
    if (!scheduler || !allowed()) return 'failed'
    if (session !== root() || entries()[id]) return 'retained'
    const row = await scheduler.view({ id })
    if (row?.code === 'schedule_not_found') return 'cleaned'
    if (!allowed() || row?.id !== id) return 'failed'
    // The host can reassign a schedule or let the owner edit its prompt.
    // Never delete an unrelated schedule, even if its ID was reused.
    if (session !== root() || entries()[id] || !owns(row) || !marker || row.prompt !== marker) return 'retained'
    const result = await scheduler.edit({ id, action: 'delete', expectedUpdatedAt: row.updatedAt ?? null }, session)
    return result?.deleted || result?.code === 'schedule_not_found' ? 'cleaned' : 'failed'
  }
  async function list(owner?: string) {
    if (owner !== undefined) check(exists(owner), 'invalid_input')
    if (!api() || !root()) return []
    const ids = Object.entries(entries()).filter(([, entry]) => owner === undefined || entry.owner === owner)
    const rows = await Promise.all(ids.map(([id]) => get(id)))
    if (owner !== undefined) check(exists(owner))
    const current = entries()
    return rows.flatMap(row => {
      const entry = row && current[row.id]
      if (!row || !entry || !owns(row) || (owner === undefined ? !exists(entry.owner) : entry.owner !== owner)) return []
      const last = outcome(entry)
      return [{ ...automationRow(row), type: entry.type ?? 'reminder', owner: entry.owner, title: entry.title, text: entry.text,
        ...(entry.type === 'briefing' && { executionActive: last?.status === 'running' }),
        ...(last && { lastStatus: last.status }),
        ...(last?.status === 'running' && { runId: last.id }),
        ...(last?.status === 'failed' && { lastError: last.error }) }]
    })
  }
  function fields(args: Args) {
    return { title: content(field(args.title, 120), 120), text: content(field(args.text, 4000), 4000), marker: marker() }
  }
  async function manage(args: Args, writable = open) {
    const owner = field(args.owner)
    const action = args.action
    check(exists(owner) && root(), 'invalid_input')
    if (action === 'create') {
      const briefing = args.type === 'briefing'
      check(writable() && (args.type === 'reminder' || (briefing && runner && kind(owner) === 'bot')), 'invalid_input')
      const entry: Plan = { owner, ...fields(args), ...(briefing && { type: 'briefing' }) }
      const row: Schedule = await api().create({ target: { kind: 'session', sessionId: root() },
        title: 'CoBot · ' + entry.marker.slice(-8), prompt: entry.marker, timing: automationTiming(args.timing) }, root())
      check(owns(row), 'schedule_failed')
      const saved = state.write(() => {
        if (!writable() || !exists(owner)) return false
        save(row.id, entry)
        return true
      })
      if (!saved) {
        await remove(row.id, row)
        throw Error('revoked')
      }
      return { id: row.id }
    }
    const id = field(args.id)
    check(entries()[id]?.owner === owner, 'unavailable')
    const row = await get(id)
    const entry = entries()[id]
    check(row && entry?.owner === owner && exists(owner))
    if (action === 'history') {
      const page = await api().history({ id, limit: 10 })
      check(await get(id) && entries()[id]?.owner === owner && exists(owner) && Array.isArray(page.records))
      return { records: (page.records as Delivery[]).slice(0, 10).filter(r => r.targetSessionId === root())
        .map(({ scheduledAt, deliveredAt }) => ({ scheduledAt, deliveredAt })) }
    }
    check(writable(), 'read_only')
    if (action === 'stop') {
      check(entry.type === 'briefing' && cancel(id, owner, field(args.runId)), 'conflict')
      return {}
    }
    check(args.updatedAt === (row.updatedAt ?? null), 'schedule_conflict')
    if (action === 'delete') {
      await remove(id, row)
      return {}
    }
    check(action === 'update' || action === 'pause' || action === 'resume', 'invalid_input')
    if (action === 'update') {
      check(args.type === undefined || args.type === (entry.type ?? 'reminder'), 'invalid_input')
      check(outcome(entry)?.status !== 'running', 'conflict')
    }
    if (action !== 'update') check(row.status === (action === 'pause' ? 'active' : 'paused'), 'schedule_conflict')
    const edit = action === 'update' ? fields(args) : undefined
    const patch = edit ? { prompt: edit.marker, ...(args.timing !== undefined && { timing: automationTiming(args.timing) }) }
      : { active: action === 'resume' }
    const result = await api().edit({ id, action: 'update', expectedUpdatedAt: args.updatedAt, patch }, root())
    check(result?.id === id && owns(result), 'schedule_conflict')
    if (edit) state.write(() => {
      const current = entries()[id]
      check(current?.marker === entry.marker && exists(owner), 'schedule_conflict')
      save(id, { ...current, ...edit, last: undefined })
    })
    return {}
  }

  function settle(id: string, owner: string, runId: string, last: Outcome, result?: Result) {
    return state.write(() => {
      const entry = entries()[id]
      const claim = outcome(entry)
      if (entry?.owner !== owner || claim?.status !== 'running' || claim.id !== runId) return false
      if (result !== undefined) {
        if (!canRun() || kind(owner) !== 'bot') last = { status: 'cancelled' }
        else if (typeof result === 'string') store.append(owner, owner, result)
        else {
          result.validate()
          store.append(owner, owner, result.text, undefined, result.origins)
        }
      }
      save(id, { ...entry, last })
      return true
    })
  }
  function cancel(id: string, owner: string, runId: string) {
    if (!settle(id, owner, runId, { status: 'cancelled' })) return false
    const run = runs.get(id)
    if (run?.runId === runId) run.controller.abort()
    return true
  }
  async function stop(owner?: string) {
    const waiting = []
    for (const [id, run] of runs) {
      if (owner && run.owner !== owner) continue
      if (!cancel(id, run.owner, run.runId)) run.controller.abort()
      waiting.push(run.done)
    }
    await Promise.allSettled(waiting)
  }

  // Do not hold the poll or a SQLite transaction while the model is running.
  async function execute(worker: Runner, input: CrewBriefing, run: Run, marker: string) {
    const { id, owner } = input
    const { controller: { signal }, runId } = run
    try {
      const result = await worker.run(input, signal)
      signal.throwIfAborted()
      const row = await get(id, true)
      if (!row || row.prompt !== marker || !owns(row)) cancel(id, owner, runId)
      else settle(id, owner, runId, { status: 'completed' }, result)
    } catch (error) {
      const code = error instanceof Error && modelErrorCodes.has(error.message) ? error.message : 'model_error'
      const cancelled = signal.aborted || !open() || code === 'model_cancelled' || (error instanceof Error && error.name === 'AbortError')
      settle(id, owner, runId, cancelled ? { status: 'cancelled' } : { status: 'failed', error: code })
    } finally {
      if (runs.get(id) === run) runs.delete(id)
    }
  }

  // The host commits a receipt only after inbox persistence. Claim each
  // briefing before calling the model, sharing the checkpoint across hosts.
  async function deliver() {
    for (const [id, run] of runs) {
      const claim = outcome(entries()[id])
      if (!canRun() || !api() || claim?.status !== 'running' || claim.id !== run.runId) run.controller.abort()
      else if (claim.until - Date.now() < lease / 2)
        settle(id, run.owner, run.runId, { ...claim, until: Date.now() + lease })
    }
    if (!open() || !api() || !root()) return
    for (const [id, entry] of Object.entries(entries())) {
      if (!open()) return
      try {
        await drain(id, entry)
      } catch {
        memory.ctx.logger.warn('CoBot will retry a pending room automation.')
      }
    }
  }
  async function drain(id: string, entry: Plan) {
    let row = await get(id, true)
    if (!row || !open()) return
    if (!exists(entry.owner)) return remove(id, row)
    if (outcome(entry)?.status === 'running') return
    if (!row.lastDelivery || row.lastDelivery.messageId === entry.through) return
    const worker = entry.type === 'briefing' ? runner : undefined
    if (entry.type === 'briefing' && (!worker || !canRun() || worker.busy(entry.owner))) return
    const pending: Delivery[] = []
    let before: string | undefined
    pages: do {
      const page = await api().history({ id, limit: 100, ...(before && { before }) })
      if (!page.records || !open()) return
      for (const item of page.records as Delivery[]) {
        if (item.messageId === entry.through) break pages
        pending.push(item)
      }
      before = page.nextBefore
    } while (before)
    // A pause or edit can race a paged history read.
    if (worker) row = await get(id, true)
    if (!row) return
    const start = state.write(() => {
      const all = entries()
      const current = all[id]
      if (!open() || !owns(row) || current?.marker !== entry.marker || current.through !== entry.through || !exists(entry.owner)) return
      const { owner, title, text } = entry
      if (worker && (!canRun() || worker.busy(owner) ||
        Object.values(all).some(e => e.owner === owner && outcome(e)?.status === 'running'))) return
      for (const item of pending.reverse()) {
        current.through = item.messageId
        if (item.targetSessionId !== root() || item.prompt !== entry.marker) continue
        if (!worker) {
          store.append(owner, 'reminder', text)
          continue
        }
        if (!['active', 'ended'].includes(row.status) || row.prompt !== entry.marker ||
          kind(owner) !== 'bot' || !worker.spendWakeup()) {
          current.last = { status: 'skipped' }
          continue
        }
        const runId = randomUUID()
        save(id, { ...current, last: { status: 'running', id: runId, until: Date.now() + lease } })
        return { runId, input: { id, owner, title, text, scheduledAt: item.scheduledAt } }
      }
      save(id, current)
    })
    if (start && worker) {
      const run: Run = { owner: entry.owner, runId: start.runId, controller: new AbortController() }
      runs.set(id, run)
      run.done = execute(worker, start.input, run, entry.marker)
        .catch(() => memory.ctx.logger.warn('CoBot could not settle a room automation.'))
    }
  }
  return { list, manage, clear, bindings, detach, retire, deliver, stop }
}
