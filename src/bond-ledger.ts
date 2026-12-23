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
  source: 'user' | 'bond'
  seq: number
  remaining: number
  created: number
  status: 'active' | 'cancelled' | 'ended'
}
type TaskOrigin = {
  session: string
  created: number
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
    outcome?: 'passed' | 'failed' | 'unknown'
    testedHead?: string
    testedTurn?: number
  }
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
const retention = 7 * 86400_000
const creationLease = 60_000
const terminal = ['stopped', 'complete', 'failed', 'unsent']
const liveDispatch = `status NOT IN ('${terminal.join("','")}')`
const activeTask = "EXISTS (SELECT 1 FROM bond_tasks WHERE id=bond_dispatch.taskId AND status='active')"
const ongoing = `${liveDispatch} AND status<>'stopping' AND ${activeTask}`
export const isLive = (row: Dispatch) => !terminal.includes(row.status)

// No plans, prompts or model answers in this database. A durable reservation
// precedes every host call, including a call that could lose its response.
export class Ledger {
  private state: State
  private readonly projectRows
  private get db() {
    return this.state.db
  }

  constructor(state: State) {
    this.state = state
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS bond_tasks (
        id TEXT PRIMARY KEY, source TEXT NOT NULL, seq INTEGER NOT NULL, request TEXT NOT NULL UNIQUE,
        remaining INTEGER NOT NULL CHECK (remaining>=0), created INTEGER NOT NULL, status TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS bond_retention (
        taskId TEXT PRIMARY KEY REFERENCES bond_tasks(id) ON DELETE CASCADE,
        due INTEGER, archived INTEGER, retained INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS bond_due ON bond_retention(due) WHERE due IS NOT NULL;
      CREATE INDEX IF NOT EXISTS bond_archive ON bond_retention(archived DESC) WHERE archived IS NOT NULL;
      CREATE TABLE IF NOT EXISTS bond_items (
        taskId TEXT PRIMARY KEY REFERENCES bond_tasks(id) ON DELETE CASCADE, stage TEXT NOT NULL,
        snoozeUntil INTEGER, updated INTEGER NOT NULL, closed INTEGER
      );
      CREATE TABLE IF NOT EXISTS bond_item_sources (
        source TEXT PRIMARY KEY, taskId TEXT NOT NULL REFERENCES bond_items(taskId) ON DELETE CASCADE,
        seq INTEGER NOT NULL, slot INTEGER NOT NULL, revision TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS bond_item_tasks ON bond_item_sources(taskId);
      CREATE INDEX IF NOT EXISTS bond_item_wake ON bond_items(snoozeUntil) WHERE snoozeUntil IS NOT NULL;
      CREATE TABLE IF NOT EXISTS bond_dispatch (
        sessionId TEXT PRIMARY KEY, taskId TEXT NOT NULL REFERENCES bond_tasks(id),
        workspace TEXT NOT NULL, path TEXT NOT NULL, request TEXT NOT NULL, goalId TEXT, messageId TEXT,
        status TEXT NOT NULL, pending INTEGER NOT NULL DEFAULT 0, UNIQUE(taskId,workspace,request)
      );
      CREATE TABLE IF NOT EXISTS bond_handoffs (
        sessionId TEXT PRIMARY KEY REFERENCES bond_dispatch(sessionId) ON DELETE CASCADE,
        language TEXT NOT NULL, owner INTEGER NOT NULL, revision INTEGER NOT NULL DEFAULT 1,
        reported INTEGER NOT NULL DEFAULT -1, resultSeq INTEGER
      );
      CREATE TABLE IF NOT EXISTS bond_origins (
        session TEXT NOT NULL, seq INTEGER NOT NULL, workspace TEXT NOT NULL,
        material INTEGER NOT NULL, PRIMARY KEY(session,seq,workspace)
      );
      CREATE TABLE IF NOT EXISTS bond_deliveries (
        schedule TEXT NOT NULL, due TEXT NOT NULL, PRIMARY KEY(schedule,due)
      );
      CREATE INDEX IF NOT EXISTS bond_active_tasks ON bond_tasks(created DESC) WHERE status='active';
      CREATE INDEX IF NOT EXISTS bond_task_list ON bond_tasks((status='active') DESC, created DESC);
      CREATE INDEX IF NOT EXISTS bond_live_dispatch ON bond_dispatch(taskId) WHERE ${liveDispatch};
      CREATE INDEX IF NOT EXISTS bond_pending_dispatch ON bond_dispatch(pending) WHERE pending>0;
    `)
    // A task and its published outcomes share one indexed lookup.
    this.projectRows = this.db.prepare(`SELECT d.*, h.resultSeq FROM bond_dispatch d
      LEFT JOIN bond_handoffs h ON h.sessionId=d.sessionId AND h.reported>=0 WHERE d.taskId=?`)
    // Older versions could write a delivery receipt after a racing refund.
    // Do not discard those session IDs on retry. Stop any such unpaid work.
    if (!state.get('bondCheckedRefunds', false)) state.write(() => {
      this.db.exec(`UPDATE bond_dispatch SET status='stopping',pending=0
        WHERE status='unsent' AND sessionId IN (SELECT sessionId FROM bond_handoffs)`)
      state.set('bondCheckedRefunds', true)
    })
  }

  track(session: string, seq: number, workspace: string, material = true) {
    this.db
      .prepare(
        `INSERT INTO bond_origins VALUES(?,?,?,?)
      ON CONFLICT DO UPDATE SET material=max(material, excluded.material)`
      )
      .run(session, seq, workspace, Number(material))
  }

  origins(session: string, from: number, to: number) {
    return this.db
      .prepare('SELECT DISTINCT workspace FROM bond_origins WHERE session=? AND seq BETWEEN ? AND ? AND material=1')
      .all(session, from, to)
      .map((r) => String(r.workspace))
  }

  // Reuse ownership and grant lookups only during one synchronous context assembly.
  contextAccess(id: string, enabled: boolean, roots: () => string[]) {
    // Most sessions are not delegated. Load only the IDs in this request,
    // including negative lookups, without materializing historical tasks.
    const assignments = new Map<string, Pick<Dispatch, 'taskId' | 'path'> | undefined>()
    const lookup = this.db.prepare('SELECT taskId, path FROM bond_dispatch WHERE sessionId=?')
    function assignment(session: string) {
      if (!assignments.has(session))
        assignments.set(session, lookup.get(session) as Pick<Dispatch, 'taskId' | 'path'> | undefined)
      return assignments.get(session)
    }
    let grants: Set<string> | undefined
    let denied: number[] | undefined
    const allowed = (path: string) => (grants ??= new Set(roots())).has(path)
    return {
      allowed,
      isBond: (session: string) => !!session && session === id,
      workspace: (session: string) => assignment(session)?.path,
      taskId: (session: string) => assignment(session)?.taskId,
      allowsRange: (start: number, end: number) => {
        if (!enabled) return false
        denied ??= this.db
          .prepare('SELECT seq, workspace FROM bond_origins WHERE session=? AND material=1')
          .all(id)
          .filter((r) => !allowed(String(r.workspace)))
          .map((r) => Number(r.seq))
        return !denied.some((seq) => start <= seq && seq <= end)
      },
    }
  }

  activeTasks() {
    return this.db.prepare("SELECT * FROM bond_tasks WHERE status='active' ORDER BY created DESC").all() as Task[]
  }

  // Let the caller stop only after applying the host's access checks.
  taskList(live: boolean) {
    const query = live
      ? `SELECT * FROM bond_tasks WHERE id IN (SELECT taskId FROM bond_dispatch WHERE ${liveDispatch})
         ORDER BY created DESC`
      : `SELECT * FROM bond_tasks WHERE NOT EXISTS
         (SELECT 1 FROM bond_retention r WHERE r.taskId=bond_tasks.id AND archived IS NOT NULL)
         ORDER BY id IN (SELECT taskId FROM bond_items WHERE stage IN ('proposed','following')) DESC,
         status='active' DESC, created DESC`
    return this.db.prepare(query).iterate() as Iterable<Task>
  }

  archiveList() {
    return this.db.prepare(`SELECT t.* FROM bond_retention r JOIN bond_tasks t ON t.id=r.taskId
      WHERE archived IS NOT NULL ORDER BY archived DESC, t.id`).iterate() as Iterable<Task>
  }

  retention(id: string) {
    return this.db.prepare('SELECT * FROM bond_retention WHERE taskId=?').get(id) as
      { due: number | null; archived: number | null; retained: number } | undefined
  }

  nextCleanup() {
    return this.db.prepare(`SELECT taskId FROM bond_retention r WHERE due<=? AND archived IS NULL AND
      EXISTS (SELECT 1 FROM bond_dispatch d WHERE d.taskId=r.taskId) ORDER BY due LIMIT 1`)
      .get(Date.now())?.taskId as string | undefined
  }

  deferCleanup(id: string) {
    // An unsuccessful early manual attempt must not shorten the grace
    // period or re-enable automatic cleanup after an explicit restore.
    this.db.prepare('UPDATE bond_retention SET due=max(due,?), retained=1 WHERE taskId=? AND archived IS NULL')
      .run(Date.now() + 86400_000, id)
  }

  archive(id: string, archive: boolean) {
    // Restoring opts this task out of future automatic cleanup.
    this.state.write(() => {
      this.db.prepare('UPDATE bond_retention SET archived=?,due=NULL,retained=0 WHERE taskId=?')
        .run(archive ? Date.now() : null, id)
      this.state.set('bondArchiveRevision', this.state.get('bondArchiveRevision', 0) + 1)
    })
  }

  stage(id: string) {
    return this.db.prepare('SELECT stage FROM bond_items WHERE taskId=?').get(id)?.stage as Stage | undefined
  }

  task(id: string) {
    const task = this.db.prepare('SELECT * FROM bond_tasks WHERE id=?').get(id)
    check(task, 'task_missing')
    return task as Task
  }

  start(source: Task['source'], seq: number, request: string, budget: number,
    chat?: { session: Session; owner?: HostEvent }) {
    return this.state.write(() => {
      const id = randomUUID()
      const inserted = this.db.prepare(`INSERT OR IGNORE INTO bond_tasks VALUES(?,?,?,?,?,?,'active')`)
        .run(id, source, seq, request, budget, Date.now())
      // An integration click and a background check also have a seq, but
      // neither points to an owner message. Bind only actual user events.
      if (chat && inserted.changes) {
        this.db.prepare('INSERT INTO bond_retention(taskId) VALUES(?)').run(id)
        const { session, owner } = chat
        this.state.set('bondTaskOrigin:' + id, {
          session: session.id, created: session.header.createdAt, receipts: [],
          ...(owner && { owner: { seq: owner.seq, id: owner.data.id } }),
        } satisfies TaskOrigin)
      }
      return this.db.prepare('SELECT * FROM bond_tasks WHERE request=?').get(request) as Task
    })
  }

  taskOrigin(id: string, session: Session) {
    const source = this.state.get<TaskOrigin | undefined>('bondTaskOrigin:' + id, undefined)
    if (source?.session === session.id && source.created === session.header.createdAt) return source
  }

  // Index the actual flushed receipts, never a copy of their content. A
  // later receipt may become the first visible one after access changes.
  taskReceipt(id: string, session: Session, seq: number) {
    this.state.write(() => {
      const source = this.taskOrigin(id, session)
      if (!source || source.receipts.includes(seq)) return
      source.receipts.push(seq)
      this.state.set('bondTaskOrigin:' + id, source)
    })
  }

  find(sessionId: string) {
    return this.db.prepare('SELECT * FROM bond_dispatch WHERE sessionId=?').get(sessionId) as Dispatch | undefined
  }

  // The sidebar can include old assignments outside the recent task list.
  // Probe only the mounted rows, without loading their sessions or handoffs.
  assignments(sessionIds: string[]) {
    return this.db.prepare(`SELECT * FROM bond_dispatch WHERE sessionId IN (SELECT value FROM json_each(?))
      AND (messageId IS NOT NULL OR goalId IS NOT NULL OR status='creating')`).all(JSON.stringify(sessionIds)) as Dispatch[]
  }

  worktree(sessionId: string) {
    return this.state.get<Worktree | undefined>('bondWorktree:' + sessionId, undefined)
  }

  saveWorktree(row: Dispatch, tree: Worktree) {
    this.state.set('bondWorktree:' + row.sessionId, tree)
  }

  // A direct reply authorizes one additional turn on an existing assignment.
  // Persist its exact message ID before delivery, including across retries.
  continueWork(row: Dispatch, owner: number, messageId: string) {
    return this.state.write(() => {
      const task = this.task(row.taskId)
      const handoff = this.db.prepare('SELECT owner FROM bond_handoffs WHERE sessionId=?').get(row.sessionId)
      check(handoff && task.source === 'user' && task.status === 'active', 'task_closed')
      if (Number(handoff.owner) === owner) return false
      check(Number(handoff.owner) < owner, 'direct_request_required')
      this.spend(task, 1)
      const updated = this.db.prepare(`UPDATE bond_dispatch SET messageId=?, goalId=NULL, status='queued', pending=0
        WHERE sessionId=? AND status IN ('complete','failed')`).run(messageId, row.sessionId)
      check(updated.changes, 'still_running')
      this.db.prepare('UPDATE bond_handoffs SET owner=?, revision=revision+1 WHERE sessionId=?')
        .run(owner, row.sessionId)
      return true
    })
  }

  projects(taskId: string) {
    return this.projectRows.all(taskId) as (Dispatch & { resultSeq: number | null })[]
  }

  hasUndelegatedTask() {
    return !!this.db.prepare(`SELECT 1 FROM bond_tasks t WHERE t.status='active'
      AND NOT EXISTS (SELECT 1 FROM bond_dispatch d WHERE d.taskId=t.id) LIMIT 1`).get()
  }

  watching() {
    return this.db.prepare(`SELECT * FROM bond_dispatch WHERE ${liveDispatch} OR pending>0`).all() as Dispatch[]
  }

  // Completion notices and unconfirmed stops stay in watching() for recovery.
  activeDispatches() {
    return this.db.prepare(`SELECT * FROM bond_dispatch WHERE ${ongoing}`).all() as Dispatch[]
  }

  active(row: Dispatch) {
    // A completed or failed dispatch can still have an event to deliver.
    return !!this.db.prepare(`SELECT 1 FROM bond_dispatch WHERE sessionId=? AND taskId=?
      AND status NOT IN ('stopping','stopped','unsent') AND ${activeTask}`).get(row.sessionId, row.taskId)
  }

  private spend(task: Task, rounds: number) {
    check(Number.isSafeInteger(rounds) && rounds >= 1 && rounds <= task.remaining, 'task_budget_exhausted')
    this.db.prepare('UPDATE bond_tasks SET remaining=remaining-? WHERE id=?').run(rounds, task.id)
  }

  // The workspace composer already submitted this message. Record its exact
  // identity without reserving another session or queuing a second prompt.
  attachDraft(taskId: string, sessionId: string, workspace: string, path: string, messageId: string, language: string) {
    this.state.write(() => {
      const task = this.task(taskId)
      check(task.status === 'active' && task.source === 'user' && !this.stopPoint(taskId), 'task_unavailable')
      this.spend(task, 1)
      this.db.prepare(`INSERT INTO bond_dispatch(sessionId,taskId,workspace,path,request,messageId,status)
        VALUES(?,?,?,?,?,?,'running')`).run(sessionId, taskId, workspace, path, 'draft/' + sessionId, messageId)
      this.db.prepare('INSERT INTO bond_handoffs(sessionId,owner,language) VALUES(?,-1,?)').run(sessionId, language)
      this.state.set('bondTaskUpdated:' + taskId, Date.now())
    })
  }

  reserve(taskId: string, workspace: string, path: string, request: string, rounds: number,
    dailyLimit?: number, creator?: string, base?: Base) {
    return this.state.write(() => {
      const task = this.task(taskId)
      check(task.status === 'active', 'task_closed')
      const existing = this.db
        .prepare('SELECT * FROM bond_dispatch WHERE taskId=? AND workspace=? AND request=?')
        .get(taskId, workspace, request)
      if (existing && existing.status !== 'unsent') {
        const row = existing as Dispatch
        const prior = this.worktree(row.sessionId) ?? this.reservation(row)?.base
        check(!!base === !!prior && !!base?.snapshot === !!prior?.snapshot &&
          !!base?.integration === !!prior?.integration, 'dispatch_mode_changed')
        return { row, fresh: false }
      }
      if (existing) {
        this.state.set('bondWorktree:' + existing.sessionId, undefined)
        this.db.prepare('DELETE FROM bond_dispatch WHERE sessionId=?').run(existing.sessionId)
      }
      for (const p of this.projects(taskId)) {
        if (p.workspace !== workspace || p.status === 'unsent') continue
        const prior = this.worktree(p.sessionId) ?? this.reservation(p)?.base
        if (isLive(p)) check(base && prior, 'already_delegated')
        // Pin sibling assignments to the first reservation even if HEAD moves
        // while DSH is still preparing that checkout.
        // A private snapshot must never become another assignment's implicit base.
        if (base && prior && !base.snapshot && !prior.snapshot && !base.integration && !prior.integration)
          base = { baseCommit: prior.baseCommit, baseBranch: prior.baseBranch }
      }
      this.spend(task, rounds)
      const id = randomUUID()
      const day = new Date().toDateString()
      if (dailyLimit !== undefined) {
        const prior = this.state.get('bondDelegations', { day, count: 0 })
        const count = prior.day === day ? prior.count : 0
        check(count < dailyLimit, 'daily_delegation_budget')
        this.state.set('bondDelegations', { day, count: count + 1 })
      }
      // The fresh session UUID fences every retry. A bare reservation is
      // recoverable immediately. Claim it in this write before calling DSH.
      this.state.set('bondReservation:' + id, {
        rounds, base, day: dailyLimit === undefined ? undefined : day,
        stage: 'reserved', creator, until: creator ? Date.now() + creationLease : 0,
      } satisfies Reservation)
      this.db
        .prepare(
          `INSERT INTO bond_dispatch(sessionId,taskId,workspace,path,request,status)
        VALUES(?,?,?,?,?,'creating')`
        )
        .run(id, taskId, workspace, path, request)
      return { row: this.find(id)!, fresh: true }
    })
  }

  reservation(row: Dispatch) {
    return this.state.get<Reservation | undefined>('bondReservation:' + row.sessionId, undefined)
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
      this.state.set('bondReservation:' + row.sessionId, {
        ...claim, stage: 'issuing', until: Date.now() + creationLease, objectiveHash, receipt, messageId,
      } satisfies Reservation)
    })
  }

  // One authorization per user message and Goal, even if it runs into
  // its next cap before Bond retries the same tool call.
  reserveResume(row: Dispatch, seq: number, extra?: number) {
    return this.state.write(() => {
      const task = this.task(row.taskId)
      check(this.active(row), 'task_closed')
      const key = 'bondResume:' + row.sessionId
      const previous = this.state.get(key, task.seq)
      check(task.source === 'user' && seq > previous, 'direct_request_required')
      if (extra !== undefined) this.spend(task, extra)
      this.state.set(key, seq)
      return () =>
        this.state.write(() => {
          if (this.state.get(key, previous) !== seq) return
          this.state.set(key, previous)
          if (extra !== undefined)
            this.db.prepare('UPDATE bond_tasks SET remaining=remaining+? WHERE id=?').run(extra, task.id)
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
        UPDATE bond_dispatch SET status=CASE WHEN status='stopping' THEN 'stopped' ELSE 'unsent' END, pending=0
        WHERE sessionId=? AND taskId=? AND status IN ('creating','stopping') AND goalId IS NULL AND messageId IS NULL
      `).run(row.sessionId, row.taskId)
      if (!result.changes) return false
      this.db.prepare('UPDATE bond_tasks SET remaining=remaining+? WHERE id=?').run(reserved.rounds, row.taskId)
      const prior = this.state.get('bondDelegations', { day: '', count: 0 })
      if (reserved.day === prior.day && prior.count > 0)
        this.state.set('bondDelegations', { day: prior.day, count: prior.count - 1 })
      this.state.set('bondReservation:' + row.sessionId, undefined)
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
          `UPDATE bond_dispatch SET ${column}=?, status=CASE WHEN status='stopping' THEN 'stopping' ELSE 'queued' END
      WHERE sessionId=? AND taskId=? AND status IN ('creating','uncertain','stopping')
        AND goalId IS NULL AND messageId IS NULL`
        )
        .run(id, row.sessionId, row.taskId)
      check(changed.changes === 1, 'delivery_conflict')
      this.state.set('bondReservation:' + row.sessionId, undefined)
      if (receipt) this.db.prepare('INSERT OR IGNORE INTO bond_handoffs(sessionId,owner,language) VALUES(?,?,?)')
        .run(row.sessionId, receipt.owner, receipt.language)
    })
  }

  update(row: Dispatch, status: string, event = false, approval?: Approval) {
    this.state.write(() => {
      // An approval can replace another between two polls while the dispatch
      // stays waiting. Give the new request its own event and durable receipt.
      const key = 'bondApproval:' + row.sessionId
      const newRequest = status === 'waiting' &&
        approval?.digest !== this.state.get<Approval | undefined>(key, undefined)?.digest
      const changed = this.db.prepare(
        `UPDATE bond_dispatch SET status=?, pending=CASE WHEN ? THEN pending+1 ELSE pending END
      WHERE sessionId=? AND ${ongoing} AND (status<>? OR ?)`
      ).run(status, Number(event), row.sessionId, status, Number(newRequest))
      if (changed.changes) {
        this.state.set('bondTaskUpdated:' + row.taskId, Date.now())
        this.state.set(key, status === 'waiting' ? approval : undefined)
        this.db.prepare('UPDATE bond_handoffs SET revision=revision+1 WHERE sessionId=?').run(row.sessionId)
      }
    })
  }

  approvalReported(row: Dispatch, approval: Approval) {
    const last = this.state.get<Approval | undefined>('bondApproval:' + row.sessionId, undefined)
    return last?.digest === approval.digest && last.through === approval.through &&
      !!this.db.prepare(`SELECT 1 FROM bond_handoffs JOIN bond_dispatch USING(sessionId)
        WHERE sessionId=? AND status='waiting' AND pending=0 AND revision=reported`).get(row.sessionId)
  }

  // A scheduler wake is not a receipt. Keep delivery independent of model
  // availability, quiet hours, and an intervening task finish.
  reportSources() {
    return this.db.prepare(`SELECT d.sessionId, d.path, h.resultSeq
      FROM bond_handoffs h JOIN bond_dispatch d USING(sessionId) WHERE h.reported>=0`).all() as
      { sessionId: string; path: string; resultSeq: number | null }[]
  }

  handedOff(sessionId: string) {
    return !!this.db.prepare('SELECT 1 FROM bond_handoffs WHERE sessionId=?').get(sessionId)
  }

  reports() {
    return this.db.prepare(`SELECT d.*, h.language, h.owner, h.revision, h.reported
      FROM bond_handoffs h JOIN bond_dispatch d USING(sessionId) JOIN bond_tasks t ON t.id=d.taskId
      WHERE t.status!='cancelled' AND d.status NOT IN ('stopped','stopping','unsent','creating')
      AND (h.reported<0 OR (h.reported<h.revision AND d.status NOT IN ('queued','running')))`).all() as Handoff[]
  }

  // Revision zero is the immediate receipt. Positive revisions describe
  // later state transitions. Never downgrade a concurrently delivered update.
  reported(row: Handoff, revision: number, resultSeq?: number) {
    const updated = this.db.prepare('UPDATE bond_handoffs SET reported=?, resultSeq=? WHERE sessionId=? AND reported<?')
      .run(revision, resultSeq ?? null, row.sessionId, revision)
    if (updated.changes && revision > 0) {
      const complete = row.status === 'complete' && resultSeq !== undefined && resultSeq >= 0
      this.db.prepare('UPDATE bond_retention SET due=?,retained=0 WHERE taskId=? AND archived IS NULL')
        .run(complete ? Date.now() + retention : null, row.taskId)
    }
  }

  acknowledgePause(row: Dispatch) {
    this.db.prepare('UPDATE bond_handoffs SET reported=revision WHERE sessionId=? AND reported>=0').run(row.sessionId)
  }

  acknowledge(row: Dispatch) {
    this.db
      .prepare('UPDATE bond_dispatch SET pending=0 WHERE sessionId=? AND pending=?')
      .run(row.sessionId, row.pending)
  }

  stop(row: Dispatch, confirmed: boolean) {
    this.db
      .prepare(`UPDATE bond_dispatch SET status=?, pending=0 WHERE sessionId=? AND ${liveDispatch}`)
      .run(confirmed ? 'stopped' : 'stopping', row.sessionId)
    this.state.set('bondApproval:' + row.sessionId, undefined)
  }

  // Fence a manual stop against the owner's already-running turn, including
  // after a restart. Work that was independently issued may finish.
  recordStop(id: string, session?: Session) {
    const through = session?.seq === undefined ? session?.snapshotEvents().at(-1)?.seq : session.seq - 1
    this.state.set('bondStop:' + id, {
      session: session?.id, created: session?.header.createdAt, seq: through ?? this.task(id).seq,
    } satisfies StopPoint)
  }

  stopPoint(id: string) {
    return this.state.get<StopPoint | undefined>('bondStop:' + id, undefined)
  }

  closeTask(id: string, status: 'ended' | 'cancelled') {
    this.state.write(() => {
      if (this.task(id).status !== 'active') return
      const rows = this.projects(id)
      if (status === 'ended') check(!rows.some(isLive), 'still_running')
      this.db.prepare('UPDATE bond_tasks SET status=? WHERE id=?').run(status, id)
      this.state.set('bondTaskUpdated:' + id, Date.now())
      if (status === 'cancelled') this.db.prepare('UPDATE bond_retention SET due=NULL WHERE taskId=?').run(id)
      for (const row of rows) {
        if (isLive(row)) this.stop(row, false)
        else this.acknowledge(row)
      }
    })
  }

  sent(id: string, at: string) {
    return !!this.db.prepare('SELECT 1 FROM bond_deliveries WHERE schedule=? AND due=?').get(id, at)
  }

  record(id: string, at: string) {
    this.db.prepare('INSERT OR IGNORE INTO bond_deliveries VALUES(?,?)').run(id, at)
  }
}
