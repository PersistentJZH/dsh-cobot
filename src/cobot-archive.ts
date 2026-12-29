import type { Dispatch, Ledger, Worktree } from './cobot-ledger.ts'
import type { Live } from './cobot-projects.ts'
import { inside } from './domain.ts'
import type { Message, Session } from './host.ts'
import { workspaceRegistry } from './host.ts'
import type { ProjectMemory } from './service.ts'

type Splice = { target: 'next-turn' | 'next-step'; start: number; removedCount?: number; inserted: Message[] }
type Checked = { row: Dispatch; created: number; count: number; cwd: string; result: number }
type Header = Session['header'] & { id: string }
type Marker = { owner: string; cursor: number; created: number; task?: string; result?: number }
type Activity = {
  waterfall?(name: 'workspace/session-activity', request: { sessionId: string },
    next: () => Promise<unknown[]>): Promise<unknown[]>
}

// DSH also records runtime context as user/message. Only actual inputs
// from another principal, schedule or assignment constitute a takeover.
export function foreignInput(row: Dispatch, { source }: Message) {
  if (!source?.kind || source.principal !== undefined) return true
  if (source.kind === 'cobot') return source.taskId !== row.taskId
  if (source.kind === 'goal') return !row.goalId || source.goalId !== row.goalId
  return source.kind === 'user' || source.kind === 'schedule'
}

// A cold Session's controller reports queue: null. Replay both durable queue
// lengths without resolving its Agent or retaining the contents of any input.
export function assigned(row: Dispatch, session: Session, tree?: Worktree): Checked | undefined {
  const { header } = session
  if (session.id !== row.sessionId || (!row.messageId && !row.goalId) ||
    header.parentSession || header.origin || session.inheritedEventCount ||
    header.cwd !== row.path || (tree?.managed && tree.managed.created !== header.createdAt)) return
  const queues = { 'next-step': 0, 'next-turn': 0 }
  const events = session.snapshotEvents()
  let start = -1, input = -1, result = -1, end = -1
  let checkout: string | undefined
  let goalComplete = false
  for (const { type, data, seq } of events) {
    if (type === 'workspace-root/change') {
      if (!tree || checkout || start >= 0 || data.cwd !== tree.path) return
      checkout = data.cwd
    } else if (type === 'agent/inbox/spliced') {
      const { target, start: index, removedCount = 0, inserted } = data as unknown as Splice
      if (!Object.hasOwn(queues, target) || !Number.isSafeInteger(index) || index < 0 ||
        !Number.isSafeInteger(removedCount) || removedCount < 0 || index + removedCount > queues[target] ||
        !Array.isArray(inserted) || inserted.some(m => foreignInput(row, m))) return
      queues[target] += inserted.length - removedCount
    } else if (type === 'goal/change') {
      if (!row.goalId || data.goal?.id !== row.goalId) return
      goalComplete = data.operation === 'complete'
    } else if (type === 'turn/start') start = seq
    else if (type === 'user/message') {
      if (foreignInput(row, data)) return
      if (data.source?.kind === 'cobot' || data.source?.kind === 'goal')
        input = row.goalId ? (data.source.kind === 'goal' ? seq : -1) : (data.id === row.messageId ? seq : -1)
    } else if (type === 'assistant/message') result = seq
    else if (type === 'tool/call' || type === 'tool/result') result = -1
    else if (type === 'turn/end') end = data.reason?.kind === 'completed' ? seq : -1
  }
  if (start < 0 || input <= start || result <= input || end <= result || (row.goalId && !goalComplete) ||
    queues['next-step'] || queues['next-turn'] || tree?.path !== checkout) return
  return { row, created: header.createdAt, count: events.length, cwd: checkout ?? row.path, result }
}

// This is a sidebar visibility check only. DSH's archiveSession also gates
// future turns, hides CoBot receipts and can trigger worktree reclamation.
export function createCoBotArchive(memory: ProjectMemory, ledger: Ledger, permitted: (row: Dispatch) => boolean,
  purpose: 'cleanup' | 'sessions' | 'removal' = 'cleanup') {
  const { ctx, state } = memory
  const checked = new Map<string, Checked & { live: boolean }>()
  const receipt = state.db.prepare('SELECT revision, reported, resultSeq FROM cobot_handoffs WHERE sessionId=?')

  function allowed(row: Dispatch) {
    const { sessionId: id, workspace } = row
    if (row.status !== 'complete' || !permitted(row) || !memory.permits(id) ||
      state.get('cobotSession', '') === id || ledger.task(row.taskId).status === 'cancelled') return false
    const registry = workspaceRegistry(ctx)
    const owner = registry?.get(workspace)
    return owner?.id === workspace && owner.path === row.path && owner.sessionIds.includes(id) &&
      !registry.archivedSessionIds.includes(id) && !registry.pinnedSessionIds.includes(id)
  }

  // Dispatch.pending counts throttled scheduler wakeups, not user input.
  // A delivered final receipt can precede the wakeup by a minute. Closing
  // the task acknowledges it before any checkout can be reclaimed.
  function delivered(id: string, result: number) {
    const delivery = receipt.get(id)
    return !!delivery && delivery.reported === delivery.revision && delivery.resultSeq === result
  }

  // DSH keeps a finished team's child transcripts. For a visibility change
  // only, the host activity check covers running descendants. A fork or an
  // inherited checkout remains a conflict, even for an inactive agent.
  function teamChild(header: Session['header'], id: string) {
    return header.origin === 'subagent' && header.parentSession === id
  }

  function shared(id: string, cwd: string, path: string, visibilityOnly: boolean, onChild?: () => void) {
    return ctx.agents.list?.().some(other => {
      if (visibilityOnly && teamChild(other.session.header, id)) {
        const { inbox } = other as Live
        return other.status !== 'idle' || !!inbox?.nextStep.length || !!inbox?.nextTurn.length
      }
      if (other.session.header.parentSession === id) {
        onChild?.()
        return true
      }
      return cwd !== path && other.id !== id && inside(cwd, ctx.workingDirectory.get(other.session))
    })
  }

  function valid({ row, created, count, cwd, result }: Checked, onChild?: () => void) {
    const { sessionId: id } = row
    const latest = ledger.find(id)
    if (!latest || !allowed(latest) || latest.taskId !== row.taskId || latest.messageId !== row.messageId ||
      latest.goalId !== row.goalId || latest.workspace !== row.workspace || latest.path !== row.path ||
      (ledger.worktree(id)?.path ?? row.path) !== cwd) return false
    if (!delivered(id, result)) return false
    const agent = ctx.agents.get(id) as Live | undefined
    if (agent) {
      const { inbox, session } = agent
      if (agent.id !== id || !memory.permissions(agent) || session.id !== id || session.header.createdAt !== created ||
        session.header.cwd !== row.path || session.header.origin || session.header.parentSession ||
        (session.seq ?? session.snapshotEvents().length) !== count || ctx.workingDirectory.get(session) !== cwd ||
        agent.status !== 'idle' || !inbox || inbox.nextStep.length || inbox.nextTurn.length) return false
      const goal = ctx.get('goals')?.get(agent)
      if (row.goalId ? goal?.id !== row.goalId || goal.phase !== 'complete' : goal) return false
    }
    if (ctx.get('typertGateway')?.getPendingRemoteEvents?.().some((e: { agentId: string }) => e.agentId === id)) return false
    return !shared(id, cwd, row.path, purpose === 'sessions', onChild)
  }

  // Keep only coordinates. A later user turn, pending input, pin, change
  // of owner or revoked workspace invalidates an earlier positive check.
  function current(id: string, onChild?: () => void) {
    const prior = checked.get(id)
    if (!prior) return false
    try { if ((!prior.live || ctx.agents.get(id)) && valid(prior, onChild)) return true }
    catch { /* Missing services leave the row visible. */ }
    checked.delete(id)
    return false
  }

  // A destructive host call must also compare the last verified cursor
  // when the session is cold and has no live Agent to recheck locally.
  function identity(id: string) {
    const sample = checked.get(id)
    return sample && current(id) ? { created: sample.created, cursor: sample.count - 1 } : undefined
  }

  // Ordinary forks can carry an inherited worktree without a parentSession
  // link. Check only directory and checkout metadata in this repository,
  // including sessions that have left memory. Never resume them.
  async function unused(sample: Checked, records: { header: Header }[], signal: AbortSignal) {
    const { row, cwd } = sample
    if (cwd === row.path || ledger.worktree(row.sessionId)?.cleaned) return true
    const query = ctx.get('sessionQuery')
    for (const { header } of records) {
      if (header.id === row.sessionId || !header.cwd || !inside(row.path, header.cwd)) continue
      if (purpose === 'sessions' && teamChild(header, row.sessionId)) continue
      if (inside(cwd, header.cwd) || !memory.permits(header.id) || signal.aborted) return false
      const observation = await query.observeSession(header.id, { signal })
      try {
        const { workingDirectory, worktree } = observation.projections.values
        if (typeof workingDirectory !== 'string' || inside(cwd, workingDirectory) ||
          !Array.isArray(worktree) || worktree.some(item => item.worktree.path === cwd)) return false
      } finally {
        observation[Symbol.dispose]()
      }
    }
    return true
  }

  async function eligible(id: string, stop?: AbortSignal, onChild?: () => void) {
    checked.delete(id)
    try {
      const row = ledger.find(id)
      if (!row || !allowed(row)) return false
      const agent = ctx.agents.get(id)
      const session = agent?.session ?? await memory.history.session(id)
      if (!session || !allowed(row)) return false
      const tree = ledger.worktree(id)
      const sample = assigned(row, session, tree)
      if (!sample || !valid(sample, onChild) || memory.hidden(id, sample.result, row.path)) return false
      const signal = AbortSignal.any([AbortSignal.timeout(5000), ...(stop ? [stop] : [])])
      const records: { header: Header }[] = await ctx.get('sessionQuery').listSessions(signal)
      if (!records.some(r => r.header.id === id && r.header.createdAt === sample.created)) return false
      if (records.some(({ header }) => header.parentSession === id && (purpose !== 'sessions' || !teamChild(header, id)))) {
        onChild?.()
        return false
      }
      if (!allowed(row) || !await unused(sample, records, signal)) return false
      // The host also accounts for owned jobs, schedules and subagents.
      const activity = await (ctx as Activity).waterfall?.('workspace/session-activity', { sessionId: id }, async () => [])
      if (activity?.length || ((purpose !== 'cleanup' || tree && !tree.cleaned) && !Array.isArray(activity)) ||
        !allowed(row)) return false
      const status = await ctx.get('sessionController').state({ sessionId: id }, signal)
      if (signal.aborted || ctx.agents.get(id) !== agent || status.active !== !!agent || status.running !== false ||
        status.cursor !== sample.count - 1 || status.pendingInput?.length !== 0 ||
        (agent ? status.queue?.length !== 0 : status.queue !== null) || !valid(sample, onChild) ||
        memory.hidden(id, sample.result, row.path)) return false
      checked.set(id, { ...sample, live: !!agent })
      return true
    } catch (error) {
      // A removal job must distinguish a failed host lookup from a real
      // ownership conflict. Only the former should be retried unattended.
      if (purpose === 'removal') throw error
      return false
    }
  }
  // Persist only identity and the verified cursor. A newer transcript (including
  // activity while CoBot was disabled) must never be hidden by an old check.
  function remember(id: string) {
    const { count, created, row, result } = checked.get(id)!
    state.set('cobotArchivedCursor:' + id, { owner: state.get('cobotSession', ''), cursor: count - 1, created,
      ...(purpose === 'sessions' && { task: row.taskId, result }) } satisfies Marker)
  }

  async function hidden(id: string, signal: AbortSignal) {
    try {
      const key = 'cobotArchivedCursor:' + id
      const owner = state.get('cobotSession', '')
      if (!owner || state.get<Marker | undefined>(key, undefined)?.owner !== owner || !memory.permits(id)) return false
      const status = await ctx.get('sessionController').state({ sessionId: id }, signal)
      // Restoration or a human takeover may have removed it during the lookup.
      const marker = state.get<Marker | undefined>(key, undefined)
      const row = ledger.find(id)
      const live = ctx.agents.get(id)
      if (signal.aborted || marker?.owner !== owner || owner !== state.get('cobotSession', '') || !row || !allowed(row)) return false
      if (marker.task) {
        if (marker.task !== row.taskId || row.pending || marker.result === undefined || !delivered(id, marker.result) ||
          memory.hidden(id, marker.result, row.path) || shared(id, ledger.worktree(id)?.path ?? row.path, row.path, true)) return false
      } else if (!ledger.retention(row.taskId)?.archived) return false
      return status.active === !!live && (!live || (live.session.header.createdAt === marker.created && memory.permissions(live))) &&
        marker.cursor === status.cursor && status.running === false && status.pendingInput?.length === 0 &&
        (status.active ? status.queue?.length === 0 : status.queue === null)
    } catch { return false }
  }
  return { eligible, current, identity, delivered, remember, hidden, reset: () => checked.clear() }
}
