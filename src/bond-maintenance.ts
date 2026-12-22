import { check, type Ledger, type Dispatch } from './bond-ledger.ts'
import type { projects } from './bond-projects.ts'
import type { HostEvent, Session } from './host.ts'
import { createBondArchive } from './bond-archive.ts'
import type { ProjectMemory } from './service.ts'

// One task at a time. Verify every assignment before closing a finished plan.
// An interrupted cleanup is resumable. The ledger records each actual removal.
export function taskMaintenance(memory: ProjectMemory, ledger: Ledger, api: ReturnType<typeof projects>,
  notify: () => void) {
  const { state } = memory
  const archive = createBondArchive(memory, ledger, api.permitted)
  const stop = new AbortController()
  let running: ReturnType<typeof run> | undefined

  function candidate(row: Dispatch & { resultSeq: number | null }) {
    const tree = ledger.worktree(row.sessionId)
    return row.status === 'complete' && row.resultSeq !== null && row.resultSeq >= 0 &&
      archive.delivered(row.sessionId, row.resultSeq) &&
      api.permitted(row) && (!tree || (!tree.snapshot && tree.decision !== 'discarded' && tree.branchRemoved !== false &&
        (!tree.integration || (tree.decision === 'merged' && tree.integration.outcome === 'passed')) &&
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
    const authorized = () => !signal.aborted && valid() && !!ledger.taskOrigin(id, session) &&
      ledger.task(id).status !== 'cancelled' && !ledger.retention(id)?.archived
    const ready = () => authorized() && !planned(id) && ledger.projects(id).length === rows.length &&
      rows.every(row => archive.current(row.sessionId))
    const retain = () => {
      if (authorized()) {
        // Explicitly restored tasks are opted out even after a failed
        // subsequent manual cleanup. Never re-arm their deadline.
        if (retention?.due != null) ledger.deferCleanup(id)
        notify()
      }
      return { archived: false, worktrees, branches }
    }
    if (!retention || !rows.length || !authorized()) return { archived: false, worktrees, branches }
    if (!canCleanup(id)) return retain()
    for (const row of rows) {
      const { sessionId } = row
      if (!authorized() || !await archive.eligible(sessionId, signal)) return retain()
      const tree = ledger.worktree(sessionId)
      if (!tree || tree.cleaned) continue
      const info = await api.projectAction({ op: 'treeStatus', sessionId }, signal).catch(() => undefined)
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
    if (running) throw Error('still_running')
    const signals = [stop.signal, AbortSignal.timeout(120_000)]
    if (signal) signals.push(signal)
    return running = run(session, id, valid, AbortSignal.any(signals)).finally(() => {
      archive.reset()
      running = undefined
    })
  }

  function unarchive(id: string) {
    state.write(() => {
      for (const row of ledger.projects(id)) state.set('bondArchivedCursor:' + row.sessionId, undefined)
      ledger.archive(id, false)
    })
    notify()
    return { restored: true }
  }

  // Only mounted, already-authorized sidebar rows need a passive cursor
  // check. Never resolve an agent or read message text to render the list.
  const mounted = state.db.prepare(`SELECT sessionId FROM bond_dispatch JOIN bond_retention USING(taskId)
    WHERE sessionId IN (SELECT value FROM json_each(?)) AND archived IS NOT NULL`)
  async function archived(ids: string[], signal: AbortSignal) {
    const rows = mounted.all(JSON.stringify(ids)).map(r => String(r.sessionId))
    const hidden = await Promise.all(rows.map(id => archive.hidden(id, signal)))
    return rows.filter((_, i) => hidden[i])
  }

  return {
    clean, canCleanup, archived,
    restore(session: Session, id: string) {
      const rows = ledger.projects(id)
      check(ledger.taskOrigin(id, session) && ledger.retention(id)?.archived && rows.length &&
        rows.every(row => api.permitted(row)), 'task_unavailable')
      return unarchive(id)
    },
    onEvent(row: Dispatch, event: HostEvent) {
      if (row.status === 'complete' && ['turn/start', 'user/message', 'agent/inbox/spliced',
        'workspace-root/change', 'goal/change'].includes(event.type) &&
        ledger.retention(row.taskId)?.archived && api.permitted(row)) unarchive(row.taskId)
    },
    async poll(session: Session, valid: () => boolean) {
      if (running || !valid()) return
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
      await running
    },
  }
}
