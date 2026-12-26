import { check, integrationReady, isLive, type Ledger, type Dispatch } from './cobot-ledger.ts'
import type { projects } from './cobot-projects.ts'
import type { HostEvent, Session } from './host.ts'
import { createCoBotArchive } from './cobot-archive.ts'
import type { ProjectMemory } from './service.ts'

// One task at a time. Verify every assignment before closing a finished plan.
// An interrupted cleanup is resumable. The ledger records each actual removal.
export function taskMaintenance(memory: ProjectMemory, ledger: Ledger, api: ReturnType<typeof projects>,
  notify: () => void) {
  const { state } = memory
  const archive = createCoBotArchive(memory, ledger, api.permitted)
  const stop = new AbortController()
  let running: ReturnType<typeof run> | undefined
  const archiving = new Map<string, Promise<{ archivedSessions: number }>>()

  function candidate(row: Dispatch & { resultSeq: number | null }) {
    const tree = ledger.worktree(row.sessionId)
    return row.status === 'complete' && row.resultSeq !== null && row.resultSeq >= 0 &&
      archive.delivered(row.sessionId, row.resultSeq) &&
      api.permitted(row) && (!tree || (!tree.snapshot && tree.decision !== 'discarded' && tree.branchRemoved !== false &&
        (!tree.integration || (tree.decision === 'merged' && integrationReady(tree.integration.outcome, tree.integration.requireTests))) &&
        (tree.cleaned || (!!tree.managed && (!tree.decision || !!tree.mergedHead)))))
  }

  function planned(id: string) {
    const stage = ledger.stage(id)
    return stage === 'following' || stage === 'proposed' || api.planned(id)
  }

  // A cheap screen for task-center actions. Git, the actual session and
  // host approvals are checked only when an operation is about to run.
  function canCleanup(id: string) {
    const retention = ledger.retention(id)
    if (!retention || retention.archived || ledger.task(id).status === 'cancelled') return false
    const rows = ledger.projects(id)
    return !!rows.length && rows.every(candidate) && !planned(id)
  }

  async function run(session: Session, id: string, valid: () => boolean, signal: AbortSignal) {
    const rows = ledger.projects(id)
    const retention = ledger.retention(id)
    let worktrees = 0, branches = 0
    let reason: 'child_session' | undefined
    const onChild = () => { reason = 'child_session' }
    const authorized = () => !signal.aborted && valid() && !!ledger.taskOrigin(id, session) &&
      ledger.task(id).status !== 'cancelled' && !ledger.retention(id)?.archived
    const ready = () => authorized() && !planned(id) && ledger.projects(id).length === rows.length &&
      rows.every(row => archive.current(row.sessionId, onChild))
    const retain = () => {
      if (authorized()) {
        // Explicitly restored tasks are opted out even after a failed
        // subsequent manual cleanup. Never re-arm their deadline.
        if (retention?.due != null) ledger.deferCleanup(id)
        notify()
      }
      return { archived: false, worktrees, branches, ...(reason && { reason }) }
    }
    if (!retention || !rows.length || !authorized()) return { archived: false, worktrees, branches }
    if (!canCleanup(id)) return retain()
    for (const row of rows) {
      const { sessionId } = row
      if (!authorized() || !await archive.eligible(sessionId, signal, onChild)) return retain()
      const tree = ledger.worktree(sessionId)
      if (!tree || tree.cleaned) continue
      const info = await api.projectAction({ op: 'treeStatus', sessionId }, signal, ledger.taskRoom(id)).catch(() => undefined)
      if (!info || !('canClean' in info) || !info.canClean || info.sourceDirty ||
        info.head !== (tree.decision === 'merged' ? tree.mergedHead : tree.baseCommit)) return retain()
    }
    if (!ready()) return retain()
    ledger.closeTask(id, 'ended')
    for (const row of rows) {
      const tree = ledger.worktree(row.sessionId)
      if (!tree || tree.cleaned) continue
      if (!ready()) return retain()
      const result = await api.reclaim(row, signal, ready)
      if (!result.cleaned) return retain()
      worktrees++
      if (!result.branchRemoved) return retain()
      branches++
    }
    const archived = state.write(() => {
      if (!ready()) return false
      for (const row of rows) archive.remember(row.sessionId)
      ledger.archive(id, true)
      return true
    })
    if (!archived) return retain()
    notify()
    return { archived, worktrees, branches }
  }

  function clean(session: Session, id: string, valid: () => boolean, signal?: AbortSignal) {
    if (running || archiving.has(id)) throw Error('still_running')
    const signals = [stop.signal, AbortSignal.timeout(120_000)]
    if (signal) signals.push(signal)
    return running = run(session, id, valid, AbortSignal.any(signals)).finally(() => {
      archive.reset()
      running = undefined
    })
  }

  function unarchive(id: string) {
    state.write(() => {
      for (const row of ledger.projects(id)) state.set('cobotArchivedCursor:' + row.sessionId, undefined)
      ledger.archive(id, false)
    })
    notify()
    return { restored: true }
  }

  // Hiding finished Bot sessions never archives the task or changes its
  // checkouts. The marker is also the proof used by the sidebar on remount.
  const marked = state.db.prepare(`SELECT d.sessionId FROM cobot_dispatch d
    JOIN settings s ON s.key='cobotArchivedCursor:'||d.sessionId
    WHERE d.taskId=? AND json_extract(s.value,'$.task')=d.taskId AND json_extract(s.value,'$.owner')=?`)
  function markers(id: string) {
    return marked.all(id, state.get('cobotSession', '')).map(r => String(r.sessionId))
  }

  function owned(session: Session, id: string) {
    const room = ledger.taskRoom(id)
    return room && room !== 'cobot' && ledger.taskOrigin(id, session)?.botId === room &&
      session.id === state.get('cobotSession', '') && !stop.signal.aborted && memory.writable(session) &&
      !ledger.retention(id)?.archived && ledger.task(id).status !== 'cancelled'
  }

  function changed() {
    state.set('cobotArchiveRevision', state.get('cobotArchiveRevision', 0) + 1)
  }

  async function hide(session: Session, id: string, valid: () => boolean, signal: AbortSignal) {
    const rows = ledger.projects(id).filter(row => row.status !== 'unsent')
    const allowed = () => !signal.aborted && valid() && owned(session, id) && rows.length &&
      ledger.projects(id).filter(row => row.status !== 'unsent').length === rows.length && rows.every(row => {
        const latest = ledger.find(row.sessionId)
        return latest?.taskId === id && !isLive(latest) && !latest.pending && api.permitted(latest)
      })
    check(allowed(), 'task_unavailable')
    const probe = createCoBotArchive(memory, ledger, api.permitted, 'sessions')
    await Promise.all(rows.map(row => probe.eligible(row.sessionId, signal)))
    const count = state.write(() => {
      check(allowed(), 'task_unavailable')
      let saved = 0
      for (const { sessionId } of rows) {
        if (!probe.current(sessionId)) continue
        probe.remember(sessionId)
        saved++
      }
      if (saved) changed()
      return saved
    })
    if (count) notify()
    return { archivedSessions: count }
  }

  async function archiveSessions(session: Session, id: string, valid: () => boolean, signal?: AbortSignal) {
    check(!running && !archiving.has(id), 'still_running')
    const operation = hide(session, id, valid, signal ? AbortSignal.any([stop.signal, signal]) : stop.signal)
      .finally(() => archiving.delete(id))
    archiving.set(id, operation)
    return operation
  }

  function restoreSessions(session: Session, id: string) {
    check(!running && !archiving.has(id), 'still_running')
    const restoredSessions = state.write(() => {
      const ids = markers(id)
      check(owned(session, id) && ids.length && ids.every(s => api.permitted(ledger.find(s)!)), 'task_unavailable')
      for (const s of ids) state.set('cobotArchivedCursor:' + s, undefined)
      changed()
      return ids.length
    })
    notify()
    return { restoredSessions }
  }

  // Only mounted, already-authorized sidebar rows need a passive cursor
  // check. Never resolve an agent or read message text to render the list.
  const mounted = state.db.prepare(`SELECT sessionId FROM cobot_dispatch JOIN settings
    ON key='cobotArchivedCursor:'||sessionId WHERE sessionId IN (SELECT value FROM json_each(?))`)
  async function archived(ids: string[], signal: AbortSignal) {
    const rows = mounted.all(JSON.stringify(ids)).map(r => String(r.sessionId))
    const hidden = await Promise.all(rows.map(id => archive.hidden(id, signal)))
    return rows.filter((_, i) => hidden[i])
  }

  return {
    clean, canCleanup, archived, archiveSessions, restoreSessions,
    archivedSessions: (id: string) => markers(id).length,
    restore(session: Session, id: string) {
      const rows = ledger.projects(id)
      check(ledger.taskOrigin(id, session) && ledger.retention(id)?.archived && rows.length &&
        rows.every(row => api.permitted(row)), 'task_unavailable')
      return unarchive(id)
    },
    onEvent(row: Dispatch, event: HostEvent) {
      if (!['turn/start', 'user/message', 'agent/inbox/spliced', 'workspace-root/change', 'goal/change'].includes(event.type) ||
        !api.permitted(row)) return
      if (row.status === 'complete' && ledger.retention(row.taskId)?.archived) unarchive(row.taskId)
      else if (markers(row.taskId).includes(row.sessionId)) {
        state.write(() => {
          state.set('cobotArchivedCursor:' + row.sessionId, undefined)
          changed()
        })
        notify()
      }
    },
    async poll(session: Session, valid: () => boolean) {
      if (running || archiving.size || !valid()) return
      const id = state.write(() => {
        const due = ledger.nextCleanup()
        // Claim once per day even if a host probe fails or the process exits.
        if (due) ledger.deferCleanup(due)
        return due
      })
      if (id) await clean(session, id, valid)
    },
    async close() {
      stop.abort()
      await Promise.allSettled([running, ...archiving.values()])
    },
  }
}
