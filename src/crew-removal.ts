import { randomUUID } from 'node:crypto'
import type { connectors } from './cobot-connectors.ts'
import type { crewProjects } from './cobot-crew-projects.ts'
import { crewSessions } from './cobot-crew-sessions.ts'
import { botWorkspaces, roomId, type CrewStore } from './cobot-crew-store.ts'
import { check, field } from './cobot-ledger.ts'
import type { Args } from './cobot-schedule.ts'
import type { crewAutomations, DetachedSchedule } from './crew-automations.ts'
import type { crewMemory } from './crew-memory.ts'
import { digest } from './domain.ts'
import type { ProjectMemory } from './service.ts'

type Counts = { cleaned: number; retained: number; failed: number }
type Work = Counts & {
  projects: boolean
  workspaces: string[]
  group?: boolean
  note?: string
  schedules: DetachedSchedule[]
  held?: string[]
  attempts: number
  protected: number
}
type RecordRow = {
  room: string; created: number; status: 'pending' | 'retained' | 'done' | 'legacy'
  due: number; token: string; data: string
}
const fresh = (): Work => ({ projects: false, workspaces: [], schedules: [], attempts: 0,
  cleaned: 0, retained: 0, failed: 0, protected: 0 })
const day = 86400_000
const lease = 150_000
const none = { tasks: 0, sessions: 0, worktrees: 0, stamp: '' }

// Local removal and recording the work that must outlive it are one SQLite
// commit. No DSH request, Git operation or unlink precedes that commit.
export function crewRemoval(memory: ProjectMemory, store: CrewStore, projects: ReturnType<typeof crewProjects>,
  automations: ReturnType<typeof crewAutomations>, notes: ReturnType<typeof crewMemory>,
  apps: ReturnType<typeof connectors>, open: () => boolean, idle: (id: string) => void, removed: (id: string) => void) {
  const { state } = memory
  const { db } = state
  const sessions = crewSessions(memory)
  const stop = new AbortController()
  const active = new Set<Promise<unknown>>()
  const writable = () => !stop.signal.aborted && open() && memory.writable?.() === true
  db.exec(`CREATE TABLE IF NOT EXISTS cobot_crew_removals (
    room TEXT PRIMARY KEY, created INTEGER NOT NULL, status TEXT NOT NULL, due INTEGER NOT NULL,
    token TEXT NOT NULL, data TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS cobot_crew_retry ON cobot_crew_removals(status,due)`)
  const lookup = db.prepare('SELECT * FROM cobot_crew_removals WHERE room=?')
  const leased = db.prepare(`SELECT 1 FROM cobot_crew_removals r WHERE r.room=? AND token=? AND due>?
    AND NOT EXISTS (SELECT 1 FROM cobot_crew_rooms WHERE id=r.room)`)
  const profile = db.prepare('SELECT kind, data FROM cobot_crew_rooms WHERE id=?')
  const messages = db.prepare('SELECT count(*) AS count, max(id) AS last FROM cobot_crew_messages WHERE room=?')
  const outbox = db.prepare('SELECT count(*) AS count, max(id) AS last FROM cobot_crew_outbox WHERE room=?')
  const get = (id: string) => lookup.get(id) as RecordRow | undefined

  function snapshot(room: string, group = false) {
    const { stamp, ...resources } = group ? none : projects.cleanup.preview(room)
    const ids = group ? [] : sessions.native(room)
    const bindings = automations.bindings(room)
    return { ...resources, native: ids.length, schedules: bindings.length,
      stamp: digest(JSON.stringify([room, stamp, ids, bindings])) }
  }

  function preview(room: string) {
    check(roomId.test(room), 'invalid_input')
    const row = profile.get(room)
    check(row, 'unavailable')
    const { stamp, ...resources } = snapshot(room, row.kind === 'group')
    const history = messages.get(room)!
    const note = store.noteIdentity(room)
    const version = digest(JSON.stringify([stamp, row.data, history, outbox.get(room), note]))
    return { room, ...resources, messages: Number(history.count), version }
  }

  function guard(room: string) {
    idle(room)
    check(!store.groups().some(group => group.members.includes(room)), 'conflict')
    projects.checkRemoval(room)
  }

  function inspect(id: unknown) {
    const room = field(id)
    try {
      const view = preview(room)
      if (store.groups().some(group => group.members.includes(room))) return { ...view, blocked: 'in_group' }
      try {
        idle(room)
        projects.checkRemoval(room)
        return view
      } catch (error) {
        return { ...view, blocked: error instanceof Error && error.message === 'task_in_progress' ? 'task_in_progress' : 'conflict' }
      }
    } catch {
      return { room, blocked: 'unavailable' }
    }
  }

  function describe(row: RecordRow) {
    const work: Work = JSON.parse(row.data)
    const { stamp, ...resources } = snapshot(row.room, work.group)
    const version = digest(JSON.stringify([stamp, row]))
    return { room: row.room, created: row.created, status: row.status, version, ...resources,
      schedules: work.schedules.length + resources.schedules, projects: work.projects, active: !!row.token && row.due > Date.now(),
      canDeep: row.status === 'retained' && !!work.workspaces.length && resources.sessions > 0,
      cleaned: work.cleaned, failed: work.failed, retained: work.retained }
  }

  // Old releases kept private task bindings after deleting a room. Never
  // infer authority from a name, an orphaned directory or a group speaker.
  let nextScan = 0
  function scan() {
    if (!writable()) return
    state.write(() => {
      db.prepare(`DELETE FROM cobot_crew_removals WHERE status='done' AND
        (created<? OR room NOT IN (SELECT room FROM cobot_crew_removals WHERE status='done' ORDER BY created DESC LIMIT 20))`)
        .run(Date.now() - 7 * day)
      const candidates = db.prepare(`
        SELECT DISTINCT r.room FROM cobot_task_rooms r JOIN settings s ON s.key='cobotTaskOrigin:'||r.taskId
          WHERE json_extract(s.value,'$.botId')=r.room
        UNION SELECT substr(key,instr(key,':')+1) FROM settings WHERE key GLOB 'crewSkills:*'
          OR key GLOB 'crewPaused:*' OR key GLOB 'crewManaged:*' OR key GLOB 'cobotDispatchPolicy:*'
        UNION SELECT json_extract(p.value,'$.owner') FROM settings s, json_each(s.value) p WHERE s.key='crewAutomations'
        UNION SELECT r.key FROM settings s, json_each(s.value) a, json_each(a.value,'$.rooms') r WHERE s.key='cobotConnectors'
      `).all().map(row => String(row.room))
      const insert = db.prepare("INSERT OR IGNORE INTO cobot_crew_removals VALUES(?,0,'legacy',0,'',?)")
      for (const id of new Set([...candidates, ...sessions.rooms()])) {
        if (roomId.test(id) && !profile.get(id)) insert.run(id, JSON.stringify(fresh()))
      }
    })
    nextScan = Date.now() + 6 * 3600_000
  }

  function list() {
    scan()
    const rows = db.prepare(`SELECT * FROM cobot_crew_removals r WHERE NOT EXISTS
      (SELECT 1 FROM cobot_crew_rooms WHERE id=r.room) ORDER BY status='done', created DESC`).all() as RecordRow[]
    return { items: rows.map(describe) }
  }

  function claim(room: string, work: Work, created: number) {
    const token = randomUUID()
    db.prepare(`INSERT OR REPLACE INTO cobot_crew_removals VALUES(?,?,'pending',?,?,?)`)
      .run(room, created, Date.now() + lease, token, JSON.stringify(work))
    return { room, token, work }
  }

  // The lease is shared by all hosts on this profile. A crashed worker loses
  // authority after the lease, including if a new worker has already finished.
  async function run({ room, token, work }: ReturnType<typeof claim>) {
    const signal = AbortSignal.any([stop.signal, AbortSignal.timeout(120_000)])
    const owns = () => !!leased.get(room, token, Date.now())
    const valid = () => !signal.aborted && writable() && owns()
    const held = new Set(work.held)
    work.failed = 0
    work.retained = 0
    work.attempts++
    try {
      if (!valid()) throw Error('revoked')
      if (work.note) {
        try {
          if (store.removeNote(room, work.note)) work.cleaned++
          else work.protected++
          delete work.note
        } catch { work.failed++ }
      }
      for (const binding of [...work.schedules]) {
        if (!valid()) throw Error('revoked')
        const result = await automations.retire(binding, valid).catch(() => 'failed' as const)
        if (result === 'failed') work.failed++
        else {
          if (result === 'cleaned') work.cleaned++
          else work.protected++
          work.schedules.splice(work.schedules.indexOf(binding), 1)
        }
      }
      if (!work.group) {
        for (const id of sessions.native(room)) {
          if (!valid()) throw Error('revoked')
          const result = held.has(id) ? 'retained'
            : await sessions.removeNative(room, id, valid, signal, work.workspaces).catch(() => 'failed' as const)
          if (result === 'retained') held.add(id)
          work[result]++
        }
        if (!valid()) throw Error('revoked')
        const result = await projects.cleanup.run(room, work.workspaces, work.projects
          ? (id, current, expected, recheck) => sessions.removeProject(id, current, signal, expected, recheck)
          : undefined, valid, signal, held)
        work.cleaned += result.cleaned
        if (projects.cleanup.preview(room).tasks) work.retained += result.retained
        else work.protected += result.retained
        work.failed += result.failed
      }
    } catch { work.failed++ }
    work.retained += work.protected
    const saved = writable() && state.write(() => {
      if (!owns()) return false
      const remaining = !work.group && (sessions.native(room).length || projects.cleanup.preview(room).tasks)
      const status = work.failed ? 'pending' : remaining ? 'retained' : 'done'
      work.held = work.failed && held.size ? [...held] : undefined
      const due = work.failed ? Date.now() + Math.min(3600_000, 10_000 * 2 ** Math.min(9, work.attempts - 1)) : 0
      if (!remaining) work.workspaces = []
      db.prepare("UPDATE cobot_crew_removals SET status=?, due=?, token='', data=? WHERE room=? AND token=?")
        .run(status, due, JSON.stringify(work), room, token)
      return true
    })
    return { status: !saved || work.failed ? 'pending' : 'done', cleaned: work.cleaned, retained: work.retained, failed: work.failed }
  }

  async function processWork(job: ReturnType<typeof claim>) {
    const operation = run(job).catch(() => ({ status: 'pending', cleaned: job.work.cleaned,
      retained: job.work.retained, failed: Math.max(job.work.failed, 1) }))
    active.add(operation)
    // Slow host storage should not block the confirmation dialog or the
    // remaining batch. The job is durable even if the client disconnects.
    let timer: NodeJS.Timeout
    const pending = new Promise<Awaited<typeof operation>>(resolve => {
      timer = setTimeout(() => resolve({ status: 'pending', cleaned: job.work.cleaned,
        retained: job.work.retained, failed: job.work.failed }), 2000)
    })
    void operation.finally(() => {
      clearTimeout(timer)
      active.delete(operation)
    })
    return Promise.race([operation, pending])
  }

  function remove(args: Args, signal: AbortSignal) {
    const room = field(args.room)
    check(roomId.test(room) && (args.projects === undefined || typeof args.projects === 'boolean'), 'invalid_input')
    const job = state.write(() => {
      signal.throwIfAborted()
      check(writable(), 'read_only')
      const row = profile.get(room)
      check(row, 'unavailable')
      const group = row.kind === 'group'
      check(!args.projects || (!group && typeof args.version === 'string'), 'invalid_input')
      if (args.version !== undefined) check(preview(room).version === args.version, 'conflict')
      guard(room)
      const work = fresh()
      work.cleaned = 1 + Number(messages.get(room)!.count)
      work.note = store.noteIdentity(room)
      work.workspaces = botWorkspaces(state, room)
      work.projects = args.projects === true
      if (group) work.group = true
      work.schedules = automations.detach(room)
      store.remove(room, true)
      notes.clear(room)
      apps.clearPermissions(room)
      return claim(room, work, Date.now())
    })
    removed(room)
    return processWork(job)
  }

  function retry(args: Args, signal: AbortSignal) {
    const room = field(args.room)
    check(roomId.test(room) && (args.projects === undefined || typeof args.projects === 'boolean'), 'invalid_input')
    const job = state.write(() => {
      signal.throwIfAborted()
      check(writable(), 'read_only')
      const row = get(room)
      check(row && !profile.get(room) && row.status !== 'done' && (!row.token || row.due <= Date.now()), 'conflict')
      const view = describe(row)
      check(args.version === view.version, 'conflict')
      const work: Work = JSON.parse(row.data)
      if (row.status === 'pending') {
        check(args.projects === undefined || args.projects === work.projects, 'conflict')
      } else {
        check(!args.projects || view.canDeep, 'invalid_input')
        work.projects = args.projects === true
      }
      if (row.status === 'legacy') {
        store.clearSettings(room)
        apps.clearPermissions(room)
        notes.clear(room)
        work.schedules = automations.detach(room)
      }
      return claim(room, work, row.created || Date.now())
    })
    return processWork(job)
  }

  function poll() {
    if (!writable() || active.size) return
    if (nextScan <= Date.now()) scan()
    const job = state.write(() => {
      const row = db.prepare(`SELECT * FROM cobot_crew_removals WHERE status='pending' AND due<=?
        AND NOT EXISTS (SELECT 1 FROM cobot_crew_rooms WHERE id=room) ORDER BY due LIMIT 1`).get(Date.now()) as RecordRow | undefined
      if (row) return claim(row.room, JSON.parse(row.data), row.created)
    })
    if (job) void processWork(job)
  }

  return {
    remove, retry, poll, list,
    preview(args: Args) {
      if (args.rooms === undefined) return inspect(args.room)
      check(Array.isArray(args.rooms), 'invalid_input')
      return { items: args.rooms.map(inspect) }
    },
    async close() {
      stop.abort()
      await Promise.allSettled([...active])
    },
  }
}
