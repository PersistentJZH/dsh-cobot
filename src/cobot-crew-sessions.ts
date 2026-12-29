import { createRequire } from 'node:module'
import { workspaceRegistry, type Agent, type Message, type Session } from './host.ts'
import type { Live } from './cobot-projects.ts'
import type { ProjectMemory } from './service.ts'

type Cursor = { created: number; cursor: number }
type Owned = Cursor & { workspace: string; path: string }
type Header = Session['header'] & { id: string }
type Result = 'cleaned' | 'retained' | 'failed'
type Activity = {
  waterfall?(name: 'workspace/session-activity', request: { sessionId: string },
    next: () => Promise<unknown[]>): Promise<unknown[]>
}
type Intent = Cursor & { deleted?: true }
const key = (id: string) => 'crewDeletingSession:' + id
export const crewAgentSource = 'cobot-crew-agent'

type Handle = { agent: Agent; dispose(): Promise<void> }
const handles = new WeakMap<Agent, Handle>()

// sessionController.create returns only an ID. The host holds that writer
// until shutdown, so even a verified, idle Session can't be deleted. Use
// DSH's caller-owned creation API with the controller's preset, model and
// workspace setup where available. Never take over an existing writer.
export async function createCrewSession(memory: ProjectMemory, sessionId: string, workspace: { id: string; path: string },
  fallback: () => Promise<{ sessionId: string }>, preset?: string) {
  const { ctx } = memory
  const agents = ctx.agents as typeof ctx.agents & { create?(options: object): Promise<Handle> }
  const registry = ctx.get('workspaceRegistry')
  const presets = ctx.get('agentPresets')
  const defaults = ctx.get('agentDefaultModel')
  const anchor = ctx.get('profileContext')?.installAnchor
  if (!agents.create || !registry?.deleteSession || !presets?.resolve || !presets.mount ||
    !defaults?.currentSelection || !anchor || ctx.get('sessionPersistence')?.capabilities?.().delete !== true) return fallback()
  const owner = registry.get(workspace.id)
  if (!owner?.attachSession) return fallback()
  let install: (agentCtx: unknown) => void
  try { install = createRequire(anchor)('@deepseek-ai/dsh-agent').installModelSelection }
  catch { return fallback() }
  if (typeof install !== 'function') return fallback()
  const { id: agentPreset } = await presets.resolve(preset)
  const fs = ctx.get('fs')
  const cwd = fs ? fs.processPath(await fs.resolve(workspace.path)) : workspace.path
  if (cwd !== workspace.path || workspaceRegistry(ctx)?.get(workspace.id)?.path !== workspace.path ||
    ctx.get('remoteAccess')?.allows({ kind: 'workspace', id: workspace.id }) === false || !memory.writable())
    throw Error('workspace_unavailable')
  const handle = await agents.create({
    sessionId, meta: { cwd, agentPreset },
    agentOptions: {
      get provider() { return defaults.currentSelection().provider },
      get model() { return defaults.currentSelection().model },
      get reasoningEffort() { return defaults.currentSelection().reasoningEffort },
    },
    async setup(agentCtx: unknown) {
      install(agentCtx)
      await presets.mount(agentCtx, agentPreset)
    },
  })
  try {
    if (handle.agent.id !== sessionId || handle.agent.session.header.cwd !== cwd ||
      workspaceRegistry(ctx)?.get(workspace.id)?.path !== cwd) throw Error('workspace_unavailable')
    await owner.attachSession(sessionId)
  } catch (error) {
    await handle.dispose()
    throw error
  }
  handles.set(handle.agent, handle)
  return { sessionId: handle.agent.id }
}

// The persisted cursor alone cannot distinguish an owner takeover during
// the last turn. Check the inputs and both durable queues, including on cold
// sessions, without resuming the agent.
function privateHistory(session: Session) {
  const queues = { 'next-step': 0, 'next-turn': 0 }
  const foreign = ({ source }: Message) => !source?.kind || source.principal !== undefined ||
    ['user', 'goal', 'schedule', 'cobot'].includes(source.kind)
  let inputs = 0, turns = 0
  for (const { type, data } of session.snapshotEvents()) {
    if (type === 'workspace-root/change' || type === 'goal/change' || type.startsWith('worktree/')) return false
    if (type === 'turn/start') turns++
    if (type === 'user/message') {
      if (foreign(data)) return false
      if (data.source?.kind === crewAgentSource) inputs++
    }
    if (type === 'agent/inbox/spliced') {
      const { target, start, removedCount = 0, inserted } = data as unknown as {
        target: keyof typeof queues; start: number; removedCount?: number; inserted: Message[]
      }
      if (!Object.hasOwn(queues, target) || !Number.isSafeInteger(start) || start < 0 ||
        !Number.isSafeInteger(removedCount) || removedCount < 0 || start + removedCount > queues[target] ||
        !Array.isArray(inserted) || inserted.some(foreign)) return false
      queues[target] += inserted.length - removedCount
    }
  }
  return inputs === turns && !queues['next-step'] && !queues['next-turn']
}

// Intentionally independent of the room FK. Once the room is gone, a
// restarted worker still needs identity, workspace and the last known turn.
// Older sessions with no ownership evidence are never inferred by name.
export function crewSessions(memory: ProjectMemory) {
  const { ctx, state } = memory
  const { db } = state
  db.exec(`CREATE TABLE IF NOT EXISTS cobot_crew_sessions (
    id TEXT PRIMARY KEY, room TEXT NOT NULL, workspace TEXT NOT NULL, path TEXT NOT NULL,
    created INTEGER NOT NULL, cursor INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS cobot_crew_session_owner ON cobot_crew_sessions(room)`)
  const native = (room: string) => db.prepare('SELECT id FROM cobot_crew_sessions WHERE room=? ORDER BY id')
    .all(room).map(row => String(row.id))
  const owner = (room: string, id: string) =>
    db.prepare('SELECT * FROM cobot_crew_sessions WHERE room=? AND id=?').get(room, id) as Owned | undefined
  function created(room: string, workspace: { id: string; path: string }, session: Session) {
    db.prepare('INSERT INTO cobot_crew_sessions VALUES(?,?,?,?,?,?)')
      .run(session.id, room, workspace.id, workspace.path, session.header.createdAt, (session.seq ?? session.snapshotEvents().length) - 1)
  }
  function completed(room: string, session: Session) {
    db.prepare('UPDATE cobot_crew_sessions SET cursor=? WHERE room=? AND id=? AND created=?')
      .run((session.seq ?? session.snapshotEvents().length) - 1, room, session.id, session.header.createdAt)
  }

  const intent = (id: string) => state.get<Intent | undefined>(key(id), undefined)
  const gone = (id: string) => intent(id)?.deleted === true
  const forgetProject = (id: string) => state.set(key(id), undefined)
  // A disconnect can lose only the reply to a successful DSH delete. Check
  // the complete corpus and the registry before acknowledging that outcome.
  async function recover(id: string, signal: AbortSignal): Promise<Result | undefined> {
    const prior = intent(id)
    if (!prior) return
    if (prior.deleted) return 'cleaned'
    if (!memory.permits(id) || !memory.writable()) return 'retained'
    try {
      const records: { header: Header }[] = await ctx.get('sessionQuery').listSessions(signal)
      if (signal.aborted) return 'failed'
      const current = records.find(r => r.header.id === id)
      if (current) return current.header.createdAt === prior.created ? undefined : 'retained'
      if (ctx.agents.get(id) || ctx.get('workspaceRegistry').list().some((w: { sessionIds: string[] }) =>
        w.sessionIds.includes(id))) return 'failed'
      if (!memory.permits(id) || !memory.writable()) return 'retained'
      state.set(key(id), { ...prior, deleted: true })
      return 'cleaned'
    } catch { return 'failed' }
  }

  // DSH deleteSession stops work and recursively deletes descendants. Never
  // use it as a cancellation primitive. Verify the complete live + persisted
  // corpus, active work, pending input and original cursor before calling it.
  async function remove(id: string, valid: () => boolean, stop: AbortSignal, expected: Cursor,
    direct?: Owned, recheck?: () => Promise<boolean>, coldOnly = false): Promise<Result> {
    const registry = ctx.get('workspaceRegistry')
    const signal = AbortSignal.any([stop, AbortSignal.timeout(5000)])
    const agent = ctx.agents.get(id) as Live | undefined
    if (signal.aborted || (coldOnly && agent)) return 'failed'
    const prior = intent(id)
    if (prior && (prior.created !== expected.created || prior.cursor !== expected.cursor)) return 'retained'
    const allowed = () => valid() && memory.writable(agent?.session) && memory.permits(id) &&
      state.get('cobotSession', '') !== id &&
      registry.archivedSessionIds?.includes(id) === false && registry.pinnedSessionIds?.includes(id) === false &&
      ctx.agents.get(id) === agent && (!agent || agent.status === 'idle' && memory.permissions(agent) &&
        agent.inbox?.nextStep.length === 0 && !agent.inbox.nextTurn.length &&
        (agent.session.seq ?? agent.session.snapshotEvents().length) === expected.cursor + 1) &&
      !ctx.get('typertGateway')?.getPendingRemoteEvents?.().some((e: { agentId: string }) => e.agentId === id)
    if (!registry || !ctx.get('sessionQuery') || !ctx.get('sessionController')) return 'failed'
    if (!registry.deleteSession || ctx.get('sessionPersistence')?.capabilities?.().delete !== true ||
      !ctx.get('sessionQuery').listSessions || !ctx.get('sessionController').state || !allowed()) return 'retained'
    const session = agent?.session ?? await memory.history.session(id)
    if (!session || session.id !== id || session.header.createdAt !== expected.created || session.header.origin ||
      session.header.parentSession || session.inheritedEventCount || !memory.writable(session) ||
      (session.seq ?? session.snapshotEvents().length) !== expected.cursor + 1 || !allowed()) return 'retained'
    if (direct && (session.header.cwd !== direct.path || !privateHistory(session))) return 'retained'
    const activity = await (ctx as Activity).waterfall?.('workspace/session-activity', { sessionId: id }, async () => [])
    if (!Array.isArray(activity) || activity.length || !allowed()) return 'retained'
    const records: { header: Header }[] = await ctx.get('sessionQuery').listSessions(signal)
    if (records.some(r => r.header.parentSession === id) ||
      !records.some(({ header }) => header.id === id && header.createdAt === expected.created &&
        !header.origin && !header.parentSession && header.cwd === session.header.cwd) || !allowed()) return 'retained'
    const status = await ctx.get('sessionController').state({ sessionId: id }, signal)
    if (signal.aborted) return 'failed'
    if (status.cursor !== expected.cursor || status.active !== !!agent || status.running !== false ||
      status.pendingInput?.length !== 0 || (agent ? status.queue?.length !== 0 : status.queue !== null) ||
      registry.list().filter((w: { sessionIds: string[] }) => w.sessionIds.includes(id)).length !== 1 ||
      ctx.agents.list?.().some(other => other.session.header.parentSession === id) ||
      ctx.get('sessions')?.list?.().some((s: Session) => s.header.parentSession === id) ||
      !memory.writable(session) || !allowed()) return 'retained'
    if (agent) {
      const handle = handles.get(agent)
      if (!handle || handle.agent !== agent || (!direct && !recheck)) return 'failed'
      await handle.dispose()
      handles.delete(agent)
      if (ctx.agents.get(id) || signal.aborted) return 'failed'
      if (recheck && !await recheck()) return 'retained'
      // The handoff to cold storage can race a resume, edit or new child.
      return remove(id, valid, signal, expected, direct, undefined, true)
    }
    const mark = { created: expected.created, cursor: expected.cursor }
    // A busy writer can delay BEGIN IMMEDIATE. Recheck the shared lease
    // under the lock and release it before asking DSH to touch storage.
    const admitted = state.write(() => {
      if (signal.aborted || !allowed()) return false
      state.set(key(id), mark)
      return true
    })
    if (!admitted) return 'failed'
    const removed = await registry.deleteSession(id)
    if (!Array.isArray(removed) || removed.length !== 1 || removed[0] !== id) return 'failed'
    state.set(key(id), { ...mark, deleted: true })
    return 'cleaned'
  }

  async function removeNative(room: string, id: string, valid: () => boolean, signal: AbortSignal,
    workspaces: string[]): Promise<Result> {
    try {
      const row = owner(room, id)
      if (!row || !workspaces.includes(row.workspace)) return 'retained'
      const current = () => {
        if (!valid() || owner(room, id)?.cursor !== row.cursor ||
          ctx.get('remoteAccess')?.allows({ kind: 'workspace', id: row.workspace }) === false) return false
        const workspace = workspaceRegistry(ctx)?.get(row.workspace)
        const live = ctx.agents.get(id)
        return workspace?.id === row.workspace && workspace.path === row.path && workspace.sessionIds.includes(id) &&
          (!live || ctx.workingDirectory.get(live.session) === row.path && !ctx.get('goals')?.get(live))
      }
      const result = await recover(id, signal) ?? await remove(id, current, signal, row, row)
      if (result === 'cleaned') state.write(() => {
        db.prepare('DELETE FROM cobot_crew_sessions WHERE room=? AND id=?').run(room, id)
        forgetProject(id)
      })
      return result
    } catch { return 'failed' }
  }

  // The ledger supplies the cursor and a live check of the task's exact
  // dispatch, final receipt and workspace authorization.
  async function removeProject(id: string, valid: () => boolean, signal: AbortSignal, expected: Cursor,
    recheck?: () => Promise<boolean>): Promise<Result> {
    try { return await recover(id, signal) ?? await remove(id, valid, signal, expected, undefined, recheck) }
    catch { return 'failed' }
  }
  return { created, completed, native, recover, gone, forgetProject, removeNative, removeProject,
    rooms: () => db.prepare('SELECT DISTINCT room FROM cobot_crew_sessions').all().map(row => String(row.room)) }
}
