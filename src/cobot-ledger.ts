import { randomUUID } from 'node:crypto'
import type { HostEvent, Session } from './host.ts'
import type { State } from './state.ts'

// Connector origins share the existing provenance checks. They can never
// be workspace paths (which are absolute) or bind a memory project.
export const connectorOrigin = (origin: string) => origin.startsWith('connector:')

export function check(value: unknown, error = 'unavailable'): asserts value {
  if (!value) throw new Error(error)
}

export function field(value: unknown, max = 256) {
  check(typeof value === 'string' && value.trim() && value.length <= max, 'invalid_input')
  return value.trim()
}

export type Stage = 'proposed' | 'following' | 'approved' | 'ignored' | 'resolved'
export type Task = {
  id: string
  source: 'user' | 'cobot'
  seq: number
  remaining: number
  created: number
  status: 'active' | 'cancelled' | 'ended'
}
type TaskOrigin = {
  session: string
  created: number
  turn?: number
  botId?: string
  owner?: { seq: number; id?: string }
  receipts: number[]
}
type StopPoint = { session?: string; created?: number; seq: number }
export type Dispatch = {
  sessionId: string
  request?: string
  taskId: string
  workspace: string
  path: string
  goalId: string | null
  messageId: string | null
  status: string
  pending: number
}
export type Handoff = Dispatch & { language: string; owner: number; revision: number; reported: number }
export type CrewPart = { key: string; title: string; requireTests?: boolean; related?: string[]; after?: string[] }
export type Worktree = {
  path: string
  branch: string
  baseCommit: string
  baseBranch?: string
  decision?: 'merged' | 'discarded'
  cleaned?: boolean
  managed?: { created: number; identity: string }
  mergedHead?: string
  branchRemoved?: boolean
  snapshot?: boolean
  dependsOn?: string[]
  parentHead?: string
  integration?: {
    inputs: { sessionId: string; head: string }[]
    requireTests?: boolean
    outcome?: 'passed' | 'reviewed' | 'failed' | 'unknown'
    verifiedHead?: string
    verifiedTurn?: number
  }
}
export function integrationReady(outcome?: string, requireTests = false) {
  return outcome === 'passed' || (!requireTests && outcome === 'reviewed')
}

type Base = Pick<Worktree, 'baseCommit' | 'baseBranch' | 'snapshot' | 'integration'>
export type Approval = { digest: string; through: number }
type Receipt = Pick<Handoff, 'owner' | 'language'>
type Reservation = {
  rounds: number
  base?: Base
  day?: string
  // Legacy reservations have no stage. Treat them as possibly issued.
  stage?: 'reserved' | 'issuing'
  creator?: string
  until?: number
  objectiveHash?: string
  messageId?: string
  receipt?: Receipt
}
// Old crew tasks without a recoverable room must stay out of the main chat.
const taskRoom = `coalesce(r.room, CASE WHEN t.request NOT GLOB 'crew/*' THEN 'cobot' END)`
const taskOwners = 'cobot_tasks t LEFT JOIN cobot_task_rooms r ON r.taskId=t.id'
const retention = 7 * 86400_000
const creationLease = 60_000
const terminal = ['stopped', 'complete', 'failed', 'unsent']
const liveDispatch = `status NOT IN ('${terminal.join("','")}')`
const activeTask = "EXISTS (SELECT 1 FROM cobot_tasks WHERE id=cobot_dispatch.taskId AND status='active')"
const ongoing = `${liveDispatch} AND status<>'stopping' AND ${activeTask}`
export const isLive = (row: Dispatch) => !terminal.includes(row.status)

// No plans, prompts or model answers in this database. A durable reservation
// precedes every host call, including a call that could lose its response.
export class Ledger {
  private state: State
  private readonly projectRows
  private readonly roomForTask
  private get db() {
    return this.state.db
  }

  constructor(state: State) {
    this.state = state
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS cobot_tasks (
        id TEXT PRIMARY KEY, source TEXT NOT NULL, seq INTEGER NOT NULL, request TEXT NOT NULL UNIQUE,
        remaining INTEGER NOT NULL CHECK (remaining>=0), created INTEGER NOT NULL, status TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS cobot_task_rooms (
        taskId TEXT PRIMARY KEY REFERENCES cobot_tasks(id) ON DELETE CASCADE,
        room TEXT NOT NULL CHECK (room<>'' AND room<>'cobot')
      );
      CREATE INDEX IF NOT EXISTS cobot_room_tasks ON cobot_task_rooms(room);
      CREATE TABLE IF NOT EXISTS cobot_retention (
        taskId TEXT PRIMARY KEY REFERENCES cobot_tasks(id) ON DELETE CASCADE,
        due INTEGER, archived INTEGER, retained INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS cobot_due ON cobot_retention(due) WHERE due IS NOT NULL;
      CREATE INDEX IF NOT EXISTS cobot_archive ON cobot_retention(archived DESC) WHERE archived IS NOT NULL;
      CREATE TABLE IF NOT EXISTS cobot_items (
        taskId TEXT PRIMARY KEY REFERENCES cobot_tasks(id) ON DELETE CASCADE, stage TEXT NOT NULL,
        snoozeUntil INTEGER, updated INTEGER NOT NULL, closed INTEGER
      );
      CREATE TABLE IF NOT EXISTS cobot_item_sources (
        source TEXT PRIMARY KEY, taskId TEXT NOT NULL REFERENCES cobot_items(taskId) ON DELETE CASCADE,
        seq INTEGER NOT NULL, slot INTEGER NOT NULL, revision TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS cobot_item_tasks ON cobot_item_sources(taskId);
      CREATE INDEX IF NOT EXISTS cobot_item_wake ON cobot_items(snoozeUntil) WHERE snoozeUntil IS NOT NULL;
      CREATE TABLE IF NOT EXISTS cobot_dispatch (
        sessionId TEXT PRIMARY KEY, taskId TEXT NOT NULL REFERENCES cobot_tasks(id),
        workspace TEXT NOT NULL, path TEXT NOT NULL, request TEXT NOT NULL, goalId TEXT, messageId TEXT,
        status TEXT NOT NULL, pending INTEGER NOT NULL DEFAULT 0, UNIQUE(taskId,workspace,request)
      );
      CREATE TABLE IF NOT EXISTS cobot_handoffs (
        sessionId TEXT PRIMARY KEY REFERENCES cobot_dispatch(sessionId) ON DELETE CASCADE,
        language TEXT NOT NULL, owner INTEGER NOT NULL, revision INTEGER NOT NULL DEFAULT 1,
        reported INTEGER NOT NULL DEFAULT -1, resultSeq INTEGER
      );
      CREATE TABLE IF NOT EXISTS cobot_origins (
        session TEXT NOT NULL, seq INTEGER NOT NULL, workspace TEXT NOT NULL,
        material INTEGER NOT NULL, PRIMARY KEY(session,seq,workspace)
      );
      CREATE TABLE IF NOT EXISTS cobot_deliveries (
        schedule TEXT NOT NULL, due TEXT NOT NULL, PRIMARY KEY(schedule,due)
      );
      CREATE INDEX IF NOT EXISTS cobot_active_tasks ON cobot_tasks(created DESC) WHERE status='active';
      CREATE INDEX IF NOT EXISTS cobot_task_list ON cobot_tasks((status='active') DESC, created DESC);
      CREATE INDEX IF NOT EXISTS cobot_live_dispatch ON cobot_dispatch(taskId) WHERE ${liveDispatch};
      CREATE INDEX IF NOT EXISTS cobot_pending_dispatch ON cobot_dispatch(pending) WHERE pending>0;
    `)
    // A room can be deleted while its assignment is still running. Keep the
    // binding for the lifetime of the task, independent of chat retention.
    if (this.db.prepare("SELECT 1 FROM pragma_table_info('cobot_crew_messages') WHERE name='taskId'").get())
      this.db.exec(`INSERT OR IGNORE INTO cobot_task_rooms(taskId, room)
        SELECT t.id, m.room FROM cobot_tasks t JOIN cobot_crew_messages m ON m.taskId=t.id
        WHERE t.request GLOB 'crew/*' AND m.sender='user'`)
    this.roomForTask = this.db.prepare(`SELECT ${taskRoom} AS room FROM ${taskOwners} WHERE t.id=?`)
    // A task and its published outcomes share one indexed lookup.
    this.projectRows = this.db.prepare(`SELECT d.*, h.resultSeq FROM cobot_dispatch d
      LEFT JOIN cobot_handoffs h ON h.sessionId=d.sessionId AND h.reported>=0 WHERE d.taskId=? ORDER BY d.rowid`)
    // Older versions could write a delivery receipt after a racing refund.
    // Do not discard those session IDs on retry. Stop any such unpaid work.
    if (!state.get('cobotCheckedRefunds', false)) state.write(() => {
      this.db.exec(`UPDATE cobot_dispatch SET status='stopping',pending=0
        WHERE status='unsent' AND sessionId IN (SELECT sessionId FROM cobot_handoffs)`)
      state.set('cobotCheckedRefunds', true)
    })
  }

  track(session: string, seq: number, workspace: string, material = true) {
    this.db
      .prepare(
        `INSERT INTO cobot_origins VALUES(?,?,?,?)
      ON CONFLICT DO UPDATE SET material=max(material, excluded.material)`
      )
      .run(session, seq, workspace, Number(material))
  }

  origins(session: string, from: number, to: number) {
    return this.db
      .prepare('SELECT DISTINCT workspace FROM cobot_origins WHERE session=? AND seq BETWEEN ? AND ? AND material=1')
      .all(session, from, to)
      .map((r) => String(r.workspace))
  }

  // Reuse ownership and grant lookups only during one synchronous context assembly.
  contextAccess(id: string, enabled: boolean, roots: () => string[],
    permitted: (row: Pick<Dispatch, 'sessionId' | 'taskId' | 'workspace' | 'path'>) => boolean) {
    // Most sessions are not delegated. Load only the IDs in this request,
    // including negative lookups, without materializing historical tasks.
    type Assignment = Pick<Dispatch, 'sessionId' | 'taskId' | 'workspace' | 'path'> & { allowed?: boolean }
    const assignments = new Map<string, Assignment | undefined>()
    const lookup = this.db.prepare('SELECT sessionId, taskId, workspace, path FROM cobot_dispatch WHERE sessionId=?')
    function assignment(session: string) {
      if (!assignments.has(session)) assignments.set(session, lookup.get(session) as Assignment | undefined)
      return assignments.get(session)
    }
    let grants: Set<string> | undefined
    let denied: number[] | undefined
    function allowed(path: string, session?: string) {
      if (session === undefined) return (grants ??= new Set(roots())).has(path)
      const row = assignment(session)
      return enabled && !!row && row.path === path && (row.allowed ??= permitted(row))
    }
    return {
      allowed,
      isCoBot: (session: string) => !!session && session === id,
      workspace: (session: string) => assignment(session)?.path,
      taskId: (session: string) => assignment(session)?.taskId,
      allowsRange: (start: number, end: number) => {
        if (!enabled) return false
        denied ??= this.db
          .prepare('SELECT seq, workspace FROM cobot_origins WHERE session=? AND material=1')
          .all(id)
          .filter((r) => !allowed(String(r.workspace)))
          .map((r) => Number(r.seq))
        return !denied.some((seq) => start <= seq && seq <= end)
      },
    }
  }

  activeTasks() {
    return this.db.prepare("SELECT * FROM cobot_tasks WHERE status='active' ORDER BY created DESC").all() as Task[]
  }

  // Let the caller stop only after applying the host's access checks.
  taskList(live: boolean, room = 'cobot') {
    const query = live
      ? `t.id IN (SELECT taskId FROM cobot_dispatch WHERE ${liveDispatch}) ORDER BY t.created DESC`
      : `NOT EXISTS (SELECT 1 FROM cobot_retention WHERE taskId=t.id AND archived IS NOT NULL)
         ORDER BY t.id IN (SELECT taskId FROM cobot_items WHERE stage IN ('proposed','following')) DESC,
         t.status='active' DESC, t.created DESC`
    return this.db.prepare(`SELECT t.* FROM ${taskOwners} WHERE ${taskRoom}=? AND ${query}`)
      .iterate(room) as Iterable<Task>
  }

  // The owner's combined archive needs one deterministic order before pagination.
  archiveList(room: string | null = 'cobot') {
    return this.db.prepare(`SELECT t.*, ${taskRoom} AS room FROM ${taskOwners} JOIN cobot_retention a ON a.taskId=t.id
      WHERE a.archived IS NOT NULL AND (? IS NULL OR ${taskRoom}=?) AND ${taskRoom} IS NOT NULL
      ORDER BY a.archived DESC, t.id`).iterate(room, room) as Iterable<Task & { room: string }>
  }

  retention(id: string) {
    return this.db.prepare('SELECT * FROM cobot_retention WHERE taskId=?').get(id) as
      { due: number | null; archived: number | null; retained: number } | undefined
  }

  nextCleanup() {
    // Private Bot delivery hides execution sessions only. Older releases
    // already scheduled some of these checkouts for seven-day reclamation.
    return this.db.prepare(`SELECT taskId FROM cobot_retention r WHERE due<=? AND archived IS NULL AND
      NOT EXISTS (SELECT 1 FROM cobot_task_rooms m JOIN settings s ON s.key='cobotTaskOrigin:'||m.taskId
        WHERE m.taskId=r.taskId AND m.room=json_extract(s.value,'$.botId')) AND
      EXISTS (SELECT 1 FROM cobot_dispatch d WHERE d.taskId=r.taskId) ORDER BY due LIMIT 1`)
      .get(Date.now())?.taskId as string | undefined
  }

  deferCleanup(id: string) {
    // An unsuccessful early manual attempt must not shorten the grace
    // period or re-enable automatic cleanup after an explicit restore.
    this.db.prepare('UPDATE cobot_retention SET due=max(due,?), retained=1 WHERE taskId=? AND archived IS NULL')
      .run(Date.now() + 86400_000, id)
  }

  archive(id: string, archive: boolean) {
    // Restoring opts this task out of future automatic cleanup.
    this.state.write(() => {
      this.db.prepare('UPDATE cobot_retention SET archived=?,due=NULL,retained=0 WHERE taskId=?')
        .run(archive ? Date.now() : null, id)
      this.state.set('cobotArchiveRevision', this.state.get('cobotArchiveRevision', 0) + 1)
    })
  }

  stage(id: string) {
    return this.db.prepare('SELECT stage FROM cobot_items WHERE taskId=?').get(id)?.stage as Stage | undefined
  }

  task(id: string) {
    const task = this.db.prepare('SELECT * FROM cobot_tasks WHERE id=?').get(id)
    check(task, 'task_missing')
    return task as Task
  }

  taskRoom(id: string): string | undefined {
    const room = this.roomForTask.get(id)?.room
    return typeof room === 'string' ? room : undefined
  }

  // In a group the room identifies the conversation, not the Bot that
  // accepted the assignment. Never fall back to the main assistant on loss
  // of a crew task's ownership record.
  taskBot(id: string) {
    const room = this.taskRoom(id)
    if (!room || room === 'cobot') return room
    return this.state.get<TaskOrigin | undefined>('cobotTaskOrigin:' + id, undefined)?.botId
  }

  start(source: Task['source'], seq: number, request: string, budget: number,
    chat?: { session: Session; owner?: HostEvent; turn?: number; room?: string; botId?: string }) {
    return this.state.write(() => {
      const id = randomUUID()
      const inserted = this.db.prepare(`INSERT OR IGNORE INTO cobot_tasks VALUES(?,?,?,?,?,?,'active')`)
        .run(id, source, seq, request, budget, Date.now())
      // A background check can also have a seq. Bind only actual user events.
      if (chat && inserted.changes) {
        this.db.prepare('INSERT INTO cobot_retention(taskId) VALUES(?)').run(id)
        const { session, owner, room } = chat
        if (room !== undefined && room !== 'cobot')
          this.db.prepare('INSERT INTO cobot_task_rooms(taskId, room) VALUES(?,?)').run(id, field(room))
        this.state.set('cobotTaskOrigin:' + id, {
          session: session.id, created: session.header.createdAt, receipts: [],
          ...(chat.turn !== undefined && { turn: chat.turn }),
          ...(chat.botId && { botId: chat.botId }),
          ...(owner && { owner: { seq: owner.seq, id: owner.data.id } }),
        } satisfies TaskOrigin)
      }
      const task = this.db.prepare('SELECT * FROM cobot_tasks WHERE request=?').get(request) as Task
      if (!inserted.changes) check(this.taskRoom(task.id) === (chat?.room ?? 'cobot'), 'conflict')
      return task
    })
  }

  taskOrigin(id: string, session: Session) {
    const source = this.state.get<TaskOrigin | undefined>('cobotTaskOrigin:' + id, undefined)
    if (source?.session === session.id && source.created === session.header.createdAt) return source
  }

  // Index the actual flushed receipts, never a copy of their content. A
  // later receipt may become the first visible one after access changes.
  taskReceipt(id: string, session: Session, seq: number) {
    this.state.write(() => {
      const source = this.taskOrigin(id, session)
      if (!source || source.receipts.includes(seq)) return
      source.receipts.push(seq)
      this.state.set('cobotTaskOrigin:' + id, source)
    })
  }

  find(sessionId: string) {
    return this.db.prepare('SELECT * FROM cobot_dispatch WHERE sessionId=?').get(sessionId) as Dispatch | undefined
  }

  // The sidebar can include old assignments outside the recent task list.
  // Probe only the mounted rows, without loading their sessions or handoffs.
  assignments(sessionIds: string[]) {
    return this.db.prepare(`SELECT * FROM cobot_dispatch WHERE sessionId IN (SELECT value FROM json_each(?))
      AND (messageId IS NOT NULL OR goalId IS NOT NULL OR status='creating')`).all(JSON.stringify(sessionIds)) as Dispatch[]
  }

  worktree(sessionId: string) {
    return this.state.get<Worktree | undefined>('cobotWorktree:' + sessionId, undefined)
  }

  crewPart(sessionId: string) {
    return this.state.get<CrewPart | undefined>('cobotCrewPart:' + sessionId, undefined)
  }

  saveWorktree(row: Dispatch, tree: Worktree) {
    this.state.set('cobotWorktree:' + row.sessionId, tree)
  }

  // A confirmed owner decision changes the result of an open assignment.
  // Publish it atomically through the same receipt queue as native turns.
  decideWorktree(row: Dispatch, tree: Worktree & { decision: 'merged' | 'discarded' }) {
    this.state.write(() => {
      this.saveWorktree(row, tree)
      const room = this.taskRoom(row.taskId)
      if (room && room !== 'cobot' && this.taskBot(row.taskId) === room)
        this.db.prepare(`UPDATE cobot_dispatch SET pending=pending+1
          WHERE sessionId=? AND status IN ('complete','failed') AND ${activeTask}`).run(row.sessionId)
    })
  }

  // A new turn replaces the entire report, never the selection or its requirements.
  saveVerification(row: Dispatch, tree: Worktree,
    verdict: Pick<NonNullable<Worktree['integration']>, 'outcome' | 'verifiedHead' | 'verifiedTurn'> = {}) {
    check(tree.integration)
    const { inputs, requireTests } = tree.integration
    this.saveWorktree(row, { ...tree, integration: { inputs, requireTests, ...verdict } })
  }

  // Called only inside the transaction issuing a new, direct owner turn.
  // Reopening a delivery must not replenish its autonomous rounds.
  reopenPrivate(id: string, room: string, session: Session) {
    check(this.db.isTransaction && room !== 'cobot' && this.taskRoom(id) === room &&
      this.taskOrigin(id, session)?.botId === room && !this.stopPoint(id) && !this.retention(id)?.archived &&
      this.projects(id).every(row => !isLive(row) && !row.pending), 'task_unavailable')
    check(this.db.prepare("UPDATE cobot_tasks SET status='active' WHERE id=? AND source='user' AND status='ended'")
      .run(id).changes, 'task_closed')
    this.state.set('cobotTaskUpdated:' + id, Date.now())
  }

  // The source checkout is shared by every room and workspace registered
  // at this path. Check it in the same write that acquires the slot. A
  // preparing worktree already has an isolated base, even before DSH creates
  // its directory. A pending stop still owns its slot until DSH confirms it.
  sourceBusy(path: string, excludeSessionId?: string) {
    const live = this.db.prepare(`SELECT * FROM cobot_dispatch WHERE path=? AND ${liveDispatch}`).all(path) as Dispatch[]
    return live.some(row => row.sessionId !== excludeSessionId && !this.worktree(row.sessionId) && !this.reservation(row)?.base)
  }

  // The main chat uses the owner's sequence. In a private Bot chat, binding
  // a fresh owner message authorizes exactly one round in this transaction.
  // Only an automatic follow-up spends the daily delegation allowance.
  continueWork(row: Dispatch, owner: number | undefined, messageId: string, dailyLimit?: number,
    bindPrivateRequest?: () => void) {
    return this.state.write(() => {
      if (bindPrivateRequest) {
        const room = this.taskRoom(row.taskId)
        check(owner === undefined && room && room !== 'cobot', 'direct_request_required')
        bindPrivateRequest()
      }
      const task = this.task(row.taskId)
      const handoff = this.db.prepare('SELECT owner FROM cobot_handoffs WHERE sessionId=?').get(row.sessionId)
      check(handoff && task.source === 'user' && task.status === 'active', 'task_closed')
      if (owner === undefined) {
        check(dailyLimit !== undefined && Number(handoff.owner) === -1 && row.messageId &&
          this.find(row.sessionId)?.messageId === row.messageId && !this.stopPoint(task.id), 'task_unavailable')
        if (!bindPrivateRequest) this.spendDelegation(dailyLimit)
      } else {
        if (Number(handoff.owner) === owner) return false
        check(Number(handoff.owner) < owner, 'direct_request_required')
      }
      check(this.worktree(row.sessionId) || !this.sourceBusy(row.path), 'already_delegated')
      if (!bindPrivateRequest) this.spend(task, 1)
      const updated = this.db.prepare(`UPDATE cobot_dispatch SET messageId=?, goalId=NULL, status='queued', pending=0
        WHERE sessionId=? AND status IN ('complete','failed')`).run(messageId, row.sessionId)
      check(updated.changes, 'still_running')
      this.db.prepare('UPDATE cobot_handoffs SET owner=?, revision=revision+1, resultSeq=NULL WHERE sessionId=?')
        .run(owner ?? -1, row.sessionId)
      return true
    })
  }

  projects(taskId: string) {
    return this.projectRows.all(taskId) as (Dispatch & { resultSeq: number | null })[]
  }

  hasUndelegatedTask() {
    return !!this.db.prepare(`SELECT 1 FROM cobot_tasks t WHERE t.status='active'
      AND t.request NOT GLOB 'crew/*' AND NOT EXISTS (SELECT 1 FROM cobot_task_rooms WHERE taskId=t.id)
      AND NOT EXISTS (SELECT 1 FROM cobot_dispatch d WHERE d.taskId=t.id) LIMIT 1`).get()
  }

  watching() {
    return this.db.prepare(`SELECT * FROM cobot_dispatch WHERE ${liveDispatch} OR pending>0`).all() as Dispatch[]
  }

  // Completion notices and unconfirmed stops stay in watching() for recovery.
  activeDispatches() {
    return this.db.prepare(`SELECT * FROM cobot_dispatch WHERE ${ongoing}`).all() as Dispatch[]
  }

  active(row: Dispatch) {
    // A completed or failed dispatch can still have an event to deliver.
    return !!this.db.prepare(`SELECT 1 FROM cobot_dispatch WHERE sessionId=? AND taskId=?
      AND status NOT IN ('stopping','stopped','unsent') AND ${activeTask}`).get(row.sessionId, row.taskId)
  }

  private spend(task: Task, rounds: number) {
    check(Number.isSafeInteger(rounds) && rounds >= 1 && rounds <= task.remaining, 'task_budget_exhausted')
    this.db.prepare('UPDATE cobot_tasks SET remaining=remaining-? WHERE id=?').run(rounds, task.id)
  }

  private spendDelegation(limit: number) {
    const day = new Date().toDateString()
    const prior = this.state.get('cobotDelegations', { day, count: 0 })
    const count = prior.day === day ? prior.count : 0
    check(count < limit, 'daily_delegation_budget')
    this.state.set('cobotDelegations', { day, count: count + 1 })
    return day
  }

  // The workspace composer already submitted this message. Record its exact
  // identity without reserving another session or queuing a second prompt.
  attachDraft(taskId: string, sessionId: string, workspace: string, path: string, messageId: string, language: string) {
    this.state.write(() => {
      const task = this.task(taskId)
      check(task.status === 'active' && task.source === 'user' && !this.stopPoint(taskId), 'task_unavailable')
      this.spend(task, 1)
      this.db.prepare(`INSERT INTO cobot_dispatch(sessionId,taskId,workspace,path,request,messageId,status)
        VALUES(?,?,?,?,?,?,'running')`).run(sessionId, taskId, workspace, path, 'draft/' + sessionId, messageId)
      this.db.prepare('INSERT INTO cobot_handoffs(sessionId,owner,language) VALUES(?,-1,?)').run(sessionId, language)
      this.state.set('cobotTaskUpdated:' + taskId, Date.now())
    })
  }

  reserve(taskId: string, workspace: string, path: string, request: string, rounds: number,
    dailyLimit?: number, creator?: string, base?: Base, part?: CrewPart) {
    return this.state.write(() => {
      const task = this.task(taskId)
      check(task.status === 'active', 'task_closed')
      const existing = this.db
        .prepare('SELECT * FROM cobot_dispatch WHERE taskId=? AND workspace=? AND request=?')
        .get(taskId, workspace, request)
      if (existing && existing.status !== 'unsent') {
        const row = existing as Dispatch
        const prior = this.worktree(row.sessionId) ?? this.reservation(row)?.base
        check(!!base === !!prior && !!base?.snapshot === !!prior?.snapshot &&
          !!base?.integration === !!prior?.integration &&
          !!base?.integration?.requireTests === !!prior?.integration?.requireTests, 'dispatch_mode_changed')
        return { row, fresh: false }
      }
      if (existing) {
        this.state.set('cobotWorktree:' + existing.sessionId, undefined)
        this.db.prepare('DELETE FROM cobot_dispatch WHERE sessionId=?').run(existing.sessionId)
      }
      for (const p of this.projects(taskId)) {
        if (p.status === 'unsent') continue
        // An exact retry returned above. A part key cannot be redirected to another brief or workspace.
        if (part) check(this.crewPart(p.sessionId)?.key !== part.key, 'conflict')
        if (p.workspace !== workspace) continue
        const prior = this.worktree(p.sessionId) ?? this.reservation(p)?.base
        // Pin sibling assignments to the first reservation even if HEAD moves
        // while DSH is still preparing that checkout.
        // A private snapshot must never become another assignment's implicit base.
        if (base && prior && !base.snapshot && !prior.snapshot && !base.integration && !prior.integration)
          base = { baseCommit: prior.baseCommit, baseBranch: prior.baseBranch }
      }
      check(base || !this.sourceBusy(path), 'already_delegated')
      this.spend(task, rounds)
      const id = randomUUID()
      if (part) this.state.set('cobotCrewPart:' + id, part)
      const day = dailyLimit === undefined ? undefined : this.spendDelegation(dailyLimit)
      // The fresh session UUID fences every retry. A bare reservation is
      // recoverable immediately. Claim it in this write before calling DSH.
      this.state.set('cobotReservation:' + id, {
        rounds, base, day,
        stage: 'reserved', creator, until: creator ? Date.now() + creationLease : 0,
      } satisfies Reservation)
      this.db
        .prepare(
          `INSERT INTO cobot_dispatch(sessionId,taskId,workspace,path,request,status)
        VALUES(?,?,?,?,?,'creating')`
        )
        .run(id, taskId, workspace, path, request)
      return { row: this.find(id)!, fresh: true }
    })
  }

  reservation(row: Dispatch) {
    return this.state.get<Reservation | undefined>('cobotReservation:' + row.sessionId, undefined)
  }

  recoverable(row: Dispatch) {
    return this.state.write(() => {
      // A previous poll or the creator can finish while we are awaiting
      // another session. Never downgrade a receipt using an old snapshot.
      const current = this.find(row.sessionId)
      if (!current || current.goalId || current.messageId ||
        !['creating', 'uncertain', 'stopping'].includes(current.status)) return
      const claim = this.reservation(row)
      if (claim?.stage === 'reserved') {
        this.unsent(row)
        return
      }
      if (current.status === 'creating') {
        if ((claim?.until ?? 0) > Date.now()) return
        this.update(current, 'uncertain', true)
      }
      return { claim }
    })
  }

  // This commit must precede the synchronous host call. A crash on either
  // side of that call is indistinguishable, so never refund an issuing row.
  issuing(row: Dispatch, creator: string, objectiveHash: string, receipt?: Receipt, messageId?: string) {
    this.state.write(() => {
      const claim = this.reservation(row)
      check(claim?.stage === 'reserved' && claim.creator === creator && (claim.until ?? 0) > Date.now()
        && this.find(row.sessionId)?.status === 'creating' && this.active(row), 'dispatch_expired')
      // DSH can lack Goal support on this particular new session. Return
      // only the unused rounds before issuing its single fallback message.
      const rounds = messageId === undefined ? claim.rounds : 1
      if (rounds < claim.rounds)
        this.db.prepare('UPDATE cobot_tasks SET remaining=remaining+? WHERE id=?').run(claim.rounds - rounds, row.taskId)
      this.state.set('cobotReservation:' + row.sessionId, {
        ...claim, rounds, stage: 'issuing', until: Date.now() + creationLease, objectiveHash, receipt, messageId,
      } satisfies Reservation)
    })
  }

  // One authorization per user message and Goal, even if it runs into
  // its next cap before CoBot retries the same tool call.
  reserveResume(row: Dispatch, seq: number, extra?: number) {
    return this.state.write(() => {
      const task = this.task(row.taskId)
      check(this.active(row), 'task_closed')
      const key = 'cobotResume:' + row.sessionId
      const previous = this.state.get(key, task.seq)
      check(task.source === 'user' && seq > previous, 'direct_request_required')
      if (extra !== undefined) this.spend(task, extra)
      this.state.set(key, seq)
      return () =>
        this.state.write(() => {
          if (this.state.get(key, previous) !== seq) return
          this.state.set(key, previous)
          if (extra !== undefined)
            this.db.prepare('UPDATE cobot_tasks SET remaining=remaining+? WHERE id=?').run(extra, task.id)
        })
    })
  }

  // Refund exactly once, only while delivery is known not to have happened.
  unsent(row: Dispatch, creator?: string) {
    return this.state.write(() => {
      const reserved = this.reservation(row)
      if (reserved?.stage !== 'reserved' ||
        (reserved.creator !== creator && (reserved.until ?? 0) > Date.now())) return false
      const result = this.db.prepare(`
        UPDATE cobot_dispatch SET status=CASE WHEN status='stopping' THEN 'stopped' ELSE 'unsent' END, pending=0
        WHERE sessionId=? AND taskId=? AND status IN ('creating','stopping') AND goalId IS NULL AND messageId IS NULL
      `).run(row.sessionId, row.taskId)
      if (!result.changes) return false
      this.db.prepare('UPDATE cobot_tasks SET remaining=remaining+? WHERE id=?').run(reserved.rounds, row.taskId)
      const prior = this.state.get('cobotDelegations', { day: '', count: 0 })
      if (reserved.day === prior.day && prior.count > 0)
        this.state.set('cobotDelegations', { day: prior.day, count: prior.count - 1 })
      this.state.set('cobotReservation:' + row.sessionId, undefined)
      this.state.set('cobotCrewPart:' + row.sessionId, undefined)
      return true
    })
  }

  delivered(row: Dispatch, kind: 'message' | 'goal', id: string, receipt?: Receipt) {
    const column = kind === 'message' ? 'messageId' : 'goalId'
    this.state.write(() => {
      // If cancellation won the race, save the delivery ID for stop()
      // without ever reopening the task or reporting it as queued.
      const changed = this.db
        .prepare(
          `UPDATE cobot_dispatch SET ${column}=?, status=CASE WHEN status='stopping' THEN 'stopping' ELSE 'queued' END
      WHERE sessionId=? AND taskId=? AND status IN ('creating','uncertain','stopping')
        AND goalId IS NULL AND messageId IS NULL`
        )
        .run(id, row.sessionId, row.taskId)
      check(changed.changes === 1, 'delivery_conflict')
      this.state.set('cobotReservation:' + row.sessionId, undefined)
      if (receipt) this.db.prepare('INSERT OR IGNORE INTO cobot_handoffs(sessionId,owner,language) VALUES(?,?,?)')
        .run(row.sessionId, receipt.owner, receipt.language)
    })
  }

  update(row: Dispatch, status: string, event = false, approval?: Approval) {
    this.state.write(() => {
      // An approval can replace another between two polls while the dispatch
      // stays waiting. Give the new request its own event and durable receipt.
      const key = 'cobotApproval:' + row.sessionId
      const newRequest = status === 'waiting' &&
        approval?.digest !== this.state.get<Approval | undefined>(key, undefined)?.digest
      const changed = this.db.prepare(
        `UPDATE cobot_dispatch SET status=?, pending=CASE WHEN ? THEN pending+1 ELSE pending END
      WHERE sessionId=? AND ${ongoing} AND (status<>? OR ?)`
      ).run(status, Number(event), row.sessionId, status, Number(newRequest))
      if (changed.changes) {
        this.state.set('cobotTaskUpdated:' + row.taskId, Date.now())
        this.state.set(key, status === 'waiting' ? approval : undefined)
        this.db.prepare('UPDATE cobot_handoffs SET revision=revision+1 WHERE sessionId=?').run(row.sessionId)
      }
    })
  }

  hasApproval(sessionId: string) {
    return !!this.state.get<Approval | undefined>('cobotApproval:' + sessionId, undefined)?.digest
  }

  approvalReported(row: Dispatch, approval: Approval) {
    const last = this.state.get<Approval | undefined>('cobotApproval:' + row.sessionId, undefined)
    return last?.digest === approval.digest && last.through === approval.through &&
      !!this.db.prepare(`SELECT 1 FROM cobot_handoffs JOIN cobot_dispatch USING(sessionId)
        WHERE sessionId=? AND status='waiting' AND pending=0 AND revision=reported`).get(row.sessionId)
  }

  // A scheduler wake is not a receipt. Keep delivery independent of model
  // availability and an intervening task finish.
  reportSources() {
    return this.db.prepare(`SELECT d.sessionId, d.path, h.resultSeq
      FROM cobot_handoffs h JOIN cobot_dispatch d USING(sessionId) WHERE h.reported>=0`).all() as
      { sessionId: string; path: string; resultSeq: number | null }[]
  }

  handedOff(sessionId: string) {
    return !!this.db.prepare('SELECT 1 FROM cobot_handoffs WHERE sessionId=?').get(sessionId)
  }

  reports() {
    return this.db.prepare(`SELECT d.*, h.language, h.owner, h.revision, h.reported
      FROM cobot_handoffs h JOIN cobot_dispatch d USING(sessionId) JOIN cobot_tasks t ON t.id=d.taskId
      WHERE t.status!='cancelled' AND d.status NOT IN ('stopped','stopping','unsent','creating')
      AND (h.reported<0 OR (h.reported<h.revision AND d.status NOT IN ('queued','running')))`).all() as Handoff[]
  }

  // Revision zero is the immediate receipt. Positive revisions describe
  // later state transitions. Never downgrade a concurrently delivered update.
  reported(row: Handoff, revision: number, resultSeq?: number) {
    const updated = this.db.prepare('UPDATE cobot_handoffs SET reported=?, resultSeq=? WHERE sessionId=? AND reported<?')
      .run(revision, resultSeq ?? null, row.sessionId, revision)
    if (updated.changes && revision > 0) {
      const botId = this.state.get<TaskOrigin | undefined>('cobotTaskOrigin:' + row.taskId, undefined)?.botId
      const complete = row.status === 'complete' && resultSeq !== undefined && resultSeq >= 0 &&
        (!botId || this.taskRoom(row.taskId) !== botId)
      this.db.prepare('UPDATE cobot_retention SET due=?,retained=0 WHERE taskId=? AND archived IS NULL')
        .run(complete ? Date.now() + retention : null, row.taskId)
    }
  }

  acknowledgePause(row: Dispatch) {
    this.db.prepare('UPDATE cobot_handoffs SET reported=revision WHERE sessionId=? AND reported>=0').run(row.sessionId)
  }

  acknowledge(row: Dispatch) {
    this.db
      .prepare('UPDATE cobot_dispatch SET pending=0 WHERE sessionId=? AND pending=?')
      .run(row.sessionId, row.pending)
  }

  stop(row: Dispatch, confirmed: boolean) {
    this.db
      .prepare(`UPDATE cobot_dispatch SET status=?, pending=0 WHERE sessionId=? AND ${liveDispatch}`)
      .run(confirmed ? 'stopped' : 'stopping', row.sessionId)
    this.state.set('cobotApproval:' + row.sessionId, undefined)
  }

  // Fence a manual stop against the owner's already-running turn, including
  // after a restart. Work that was independently issued may finish.
  recordStop(id: string, session?: Session) {
    const through = session?.seq === undefined ? session?.snapshotEvents().at(-1)?.seq : session.seq - 1
    this.state.set('cobotStop:' + id, {
      session: session?.id, created: session?.header.createdAt, seq: through ?? this.task(id).seq,
    } satisfies StopPoint)
  }

  stopPoint(id: string) {
    return this.state.get<StopPoint | undefined>('cobotStop:' + id, undefined)
  }

  closeTask(id: string, status: 'ended' | 'cancelled') {
    this.state.write(() => {
      if (this.task(id).status !== 'active') return
      const rows = this.projects(id)
      if (status === 'ended') check(!rows.some(isLive), 'still_running')
      this.db.prepare('UPDATE cobot_tasks SET status=? WHERE id=?').run(status, id)
      this.state.set('cobotTaskUpdated:' + id, Date.now())
      if (status === 'cancelled') this.db.prepare('UPDATE cobot_retention SET due=NULL WHERE taskId=?').run(id)
      for (const row of rows) {
        if (isLive(row)) this.stop(row, false)
        else this.acknowledge(row)
      }
    })
  }

  sent(id: string, at: string) {
    return !!this.db.prepare('SELECT 1 FROM cobot_deliveries WHERE schedule=? AND due=?').get(id, at)
  }

  record(id: string, at: string) {
    this.db.prepare('INSERT OR IGNORE INTO cobot_deliveries VALUES(?,?)').run(id, at)
  }
}
