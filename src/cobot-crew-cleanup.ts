import { createCoBotArchive } from './cobot-archive.ts'
import { crewSessions } from './cobot-crew-sessions.ts'
import { check, isLive, type Dispatch, type Ledger } from './cobot-ledger.ts'
import type { projects } from './cobot-projects.ts'
import { digest } from './domain.ts'
import type { Session } from './host.ts'
import type { ProjectMemory } from './service.ts'

type Dispose = (id: string, valid: () => boolean, expected: { created: number; cursor: number },
  recheck: () => Promise<boolean>) => Promise<'cleaned' | 'retained' | 'failed'>

// Room ownership outlives individual messages. Match the private room AND
// the executing Bot, so a former member can never reclaim a group's tasks.
export function crewProjectCleanup(memory: ProjectMemory, ledger: Ledger, api: ReturnType<typeof projects>) {
  const { state, ctx } = memory
  const { db } = state
  const sessions = crewSessions(memory)
  const owned = db.prepare(`SELECT t.id, t.status FROM cobot_task_rooms r
    JOIN cobot_tasks t ON t.id = r.taskId JOIN settings s ON s.key='cobotTaskOrigin:'||t.id
    WHERE r.room=? AND r.room=json_extract(s.value,'$.botId') ORDER BY t.id`)
  const tasks = (room: string) => owned.all(room) as { id: string; status: string }[]

  function preview(room: string) {
    const items = tasks(room)
    let count = 0, worktrees = 0
    const snapshot = items.map(task => [task, ledger.projects(task.id).map(row => {
      const tree = ledger.worktree(row.sessionId)
      const gone = sessions.gone(row.sessionId)
      if ((row.status !== 'unsent' || tree) && !gone) count++
      if (tree && !tree.cleaned) worktrees++
      return [row, tree, gone]
    })])
    return { tasks: items.length, sessions: count, worktrees, stamp: digest(JSON.stringify(snapshot)) }
  }

  // Dispatch has a restrictive FK to tasks. Drop only settled assignments,
  // together with their settings. SQLite cascades their handoffs and the
  // task's room, retention, item and outcome records. A retained checkout
  // keeps the proof required for a later, explicitly requested retry.
  function forget(row: Dispatch, keepProof: boolean) {
    const { sessionId, taskId } = row
    // A retained DSH conversation may have been hidden after delivery.
    // Refresh mounted sidebar rows when the assignment marker disappears.
    if (state.get('cobotArchivedCursor:' + sessionId, null))
      state.set('cobotArchiveRevision', state.get('cobotArchiveRevision', 0) + 1)
    for (const key of ['ArchivedCursor', 'Reservation', 'Resume', 'Approval', 'Execution'])
      state.set('cobot' + key + ':' + sessionId, undefined)
    const related = ledger.crewPart(sessionId)?.related
    state.set('cobotCrewPart:' + sessionId, keepProof && related?.length ? { key: '', title: '', related } : undefined)
    if (keepProof) return
    if (sessions.gone(sessionId)) db.prepare('DELETE FROM cobot_origins WHERE session=?').run(sessionId)
    sessions.forgetProject(sessionId)
    state.set('cobotWorktree:' + sessionId, undefined)
    db.prepare('DELETE FROM cobot_dispatch WHERE taskId=? AND sessionId=?').run(taskId, sessionId)
  }

  async function run(room: string, workspaceIds: string[], dispose: Dispose | undefined,
    valid: () => boolean, signal: AbortSignal, held = new Set<string>()) {
    const removed = { room, workspaceIds }
    const result = { cleaned: 0, retained: 0, failed: 0 }
    const exists = db.prepare('SELECT 1 FROM cobot_crew_rooms WHERE id=?')
    const current = () => !signal.aborted && valid() && memory.writable() && room !== 'cobot' && !exists.get(room)
    check(current(), 'conflict')
    const rootId = state.get('cobotSession', '')
    let root: Session | undefined
    const authorized = (row: Dispatch) => current() && !!root && root.id === state.get('cobotSession', '') &&
      memory.writable(root) && ledger.taskOrigin(row.taskId, root)?.botId === room && api.removable(row, removed)
    const archive = createCoBotArchive(memory, ledger, authorized, 'removal')
    const outcome = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='cobot_crew_outcomes'").get()
      ? db.prepare('SELECT 1 FROM cobot_crew_outcomes WHERE taskId=?') : undefined

    async function release(row: Dispatch) {
      const sid = row.sessionId
      const tree = ledger.worktree(sid)
      const worktree = tree && !tree.cleaned
      const session = row.status !== 'unsent' || !!tree
      const requested = !!dispose && session
      // A failed sibling operation is not fresh consent to revisit a pinned
      // session or a dirty checkout. Only a manual review can lift this hold.
      if (held.has(sid)) {
        result.retained += worktree ? 2 : 1
        return false
      }
      if ((worktree || requested) && rootId && memory.permits(rootId) && api.removable(row, removed))
        root ??= ctx.agents.get(rootId)?.session ?? await memory.history.session(rootId)
      const ready = () => current() && archive.current(sid)
      if (worktree) {
        if (!tree.managed || tree.snapshot || tree.decision === 'discarded' ||
          !authorized(row) || !await archive.eligible(sid, signal) || !ready()) {
          result.retained += 2 // The worktree and its session stay together.
          held.add(sid)
          return false
        }
        // reclaim rechecks the original DSH creation event, Git identity,
        // untouched/merged HEAD, reflogs, ignored files and checkout users.
        const reclaimed = await api.reclaim(row, signal, ready, removed)
        if (!reclaimed.cleaned) {
          result.retained += 2
          held.add(sid)
          return false
        }
        result.cleaned++
        if (!reclaimed.branchRemoved) result.retained++
      }
      if (!requested) {
        if (session) result.retained++
        return true
      }
      // A crash may have happened after the host accepted deletion but
      // before the ledger transaction. Never issue a blind second delete.
      const prior = await sessions.recover(sid, signal)
      const recheck = async () => authorized(row) && await archive.eligible(sid, signal) && ready()
      const expected = !prior && await recheck() && archive.identity(sid)
      const status = prior ?? (expected ? await dispose(sid, ready, expected, recheck) : 'retained')
      if (status === 'retained') held.add(sid)
      result[status]++
      return status === 'cleaned'
    }

    for (const { id } of tasks(room)) {
      // Old profiles can contain active rows for a deleted room. Never
      // settle live work or an outstanding delivery on a background scan.
      const owns = () => current() && ledger.taskRoom(id) === room && ledger.taskBot(id) === room
      const rows = state.write(() => {
        check(owns(), 'conflict')
        const rows = ledger.projects(id)
        if (rows.some(r => isLive(r) || r.pending || api.creating.has(r.sessionId) || r.sessionId === rootId)) return
        if (ledger.task(id).status === 'active') {
          if (outcome?.get(id) || rows.some(r => r.status === 'complete' &&
            (r.resultSeq == null || !archive.delivered(r.sessionId, r.resultSeq)))) return
          ledger.closeTask(id, 'ended')
        }
        return rows
      })
      if (!rows) { result.retained++; continue }

      for (const row of rows) {
        const released = await release(row).catch(() => { result.failed++; return false })
        state.write(() => {
          const latest = ledger.find(row.sessionId)
          const tree = ledger.worktree(row.sessionId)
          check(owns() && latest?.taskId === id && !isLive(latest) && !latest.pending &&
            (!released || !tree || tree.cleaned), 'conflict')
          forget(row, !released)
        })
      }
      state.write(() => {
        check(owns() && ledger.task(id).status !== 'active', 'conflict')
        for (const key of ['TaskUpdated', 'Stop', 'CrewReply']) state.set('cobot' + key + ':' + id, undefined)
        if (ledger.projects(id).length) { result.retained++; return }
        state.set('cobotTaskOrigin:' + id, undefined)
        db.prepare('DELETE FROM cobot_tasks WHERE id=?').run(id)
        result.cleaned++
      })
    }
    return result
  }
  return { preview, run }
}
