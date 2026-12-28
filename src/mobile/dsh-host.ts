import { CoBotStream, type AssistantFrame } from '../cobot-stream.ts'
import { directUser } from '../cobot-projects.ts'
import { replyProgress } from '../cobot-progress.ts'
import { mobileTool } from './steps.ts'
import { human } from '../conversation-search.ts'
import { digest } from '../domain.ts'
import { messageText, type Agent, type HostEvent, type Session } from '../host.ts'
import type { ProjectMemory } from '../service.ts'
import { check } from './contracts.ts'
import { canPrompt } from './scopes.ts'
import { mobileProjects } from './topics.ts'

type Workspace = { id: string; path: string; title: string; sessionIds: string[] }
type Target = { project: string; id: string; key: string }
type Watch = { stream: CoBotStream; through: number }
type Replies = { key: string; created: number; next: number; foreground: boolean; revision: number }
type Options = {
  owner(write?: boolean): Agent
  workspaces(): Workspace[]
  assigned(id: string): boolean
  preview(text: string): string
}

// DSH retains prior cwd and fork history in its journal. Membership in the
// current workspace alone is not enough to expose that history to a phone.
function disqualifies(e: HostEvent) {
  return e.type === 'workspace-root/change' ||
    (e.type === 'agent-preset/selected' && 'agentPreset' in e.data && e.data.agentPreset === 'cobot') ||
    (e.type === 'user/message' && (e.data.source?.principal !== undefined || e.data.source?.kind === 'cobot'))
}

function ordinary(session: Session, path: string) {
  const h = session.header as Session['header'] & { isSeeded?: boolean; agentPreset?: string }
  return h.cwd === path && Number.isSafeInteger(h.createdAt) && !h.origin && !h.parentSession &&
    !h.isSeeded && !session.inheritedEventCount && h.agentPreset !== 'cobot'
}

// Keep only direct owner text and the replies to it. A replacement,
// developer context, tool payload or background turn is never a chat bubble.
function transcript(events: HostEvent[], running: boolean) {
  const rows: number[] = []
  let foreground = false
  for (const [i, event] of events.entries()) {
    if (event.type === 'turn/start' || event.type === 'turn/end') {
      foreground = false
      continue
    }
    if (typeof event.surfaceOp === 'object' || event.sourceEventSeqs?.length) continue
    const user = human(event)
    if (user) foreground = true
    if (!user && !(foreground && event.type === 'assistant/message')) continue
    const message = user ? event.data : event.data.message
    if (message?.content?.some(part => part.type === 'text' && part.text)) rows.push(i)
  }
  // Use the same turn boundaries and call/result pairing as the desktop.
  // Never infer a tool trace through a replacement or a background input.
  const at = (i: number) => {
    const event = events[i]
    if (typeof event.surfaceOp === 'object' ||
      (event.sourceEventSeqs?.length && event.type !== 'tool/result') ||
      (event.type === 'user/message' && !human(event))) return
    return event
  }
  return rows.slice(-24).map(i => {
    const { type, data, time } = events[i]
    const user = type === 'user/message'
    const prior = !user ? replyProgress(at, i, time ?? 0, mobileTool) : undefined
    const live = running && foreground && i === rows.at(-1)
      ? replyProgress(at, events.length, undefined, mobileTool) : undefined
    const stepCount = (prior?.count ?? 0) + (live?.count ?? 0)
    const steps = [...(prior?.calls ?? []), ...(live?.calls ?? [])].slice(-50)
      .map(({ name, state }) => ({ name, status: state }))
    return { role: user ? 'user' as const : 'assistant' as const, text: messageText(user ? data : data.message), at: time,
      ...(stepCount && { steps, stepCount }) }
  })
}

export function dshHost(memory: ProjectMemory, options: Options) {
  const { ctx } = memory
  const controller = () => ctx.get('sessionController')
  const watches = new WeakMap<Agent, Watch>()
  const replies = new WeakMap<Session, Replies>()
  let revision = 0

  // Start only from an already inspected live transcript. Never open a
  // session for a badge, or bridge a missing part of the journal.
  function onEvent(session: Session, event: HostEvent) {
    const state = replies.get(session)
    if (!state) return
    if (event.seq !== state.next || disqualifies(event)) return void replies.delete(session)
    state.next++
    if (event.type === 'turn/start' || event.type === 'turn/end') state.foreground = false
    if (event.type === 'user/message') state.foreground = human(event) && typeof event.surfaceOp !== 'object'
    if (event.type !== 'assistant/message' || !state.foreground ||
      typeof event.surfaceOp === 'object' || event.sourceEventSeqs?.length) return
    const content = event.data.message?.content
    if (Array.isArray(content) && content.some(p => p?.type === 'text' && typeof p.text === 'string' && p.text.trim()))
      state.revision = ++revision
  }

  // Subscribe only to recently opened live conversations. Reuse CoBot's
  // text-only attempt handling, isolated by agent and foreground owner.
  function watch(agent: Agent) {
    const active = watches.get(agent) ?? { stream: new CoBotStream(), through: 0 }
    active.through = performance.now() + 15_000
    watches.set(agent, active)
    return active.stream
  }

  function onFrame(agent: Agent, frame: AssistantFrame) {
    const active = watches.get(agent)
    if (!active) return
    if (performance.now() > active.through) return void watches.delete(agent)
    if (frame.type !== 'start') return active.stream.accept(agent, frame)
    const owner = directUser(agent)
    if (owner && typeof owner.surfaceOp !== 'object') active.stream.start(agent, frame.attemptId, String(owner.seq))
    else active.stream.clear()
  }

  function scope(project: string, write = false) {
    const owner = options.owner(write)
    const available = options.workspaces()
    const index = mobileProjects(available).findIndex(w => w.project === project)
    const workspace = available[index]
    check(workspace, 409, 'conflict')
    const local = memory.projects.boundId(workspace.path)
    const globalMasks = memory.files.observedRanges('global')
    const localMasks = local ? memory.files.observedRanges(local) : []
    check(globalMasks && localMasks && (!local || memory.enabled(local)), 403, 'forbidden')
    // A title or later reply might quote a hidden turn, even when the
    // original message lies outside the page being displayed.
    const hidden = new Set([...globalMasks, ...localMasks].map(r => r.sessionId))
    const archived = new Set(ctx.get('workspaceRegistry')?.archivedSessionIds)
    const ids = new Set(workspace.sessionIds)
    const allows = (id: string) => ids.has(id) && id !== owner.id && !hidden.has(id) && !archived.has(id) &&
      !options.assigned(id) && memory.permits(id)
    return { project, path: workspace.path, ids, allows }
  }

  function current(agent: Agent, session: Session, path: string) {
    return agent.id === session.id && agent.session === session && !memory.foreignTurn.has(agent) &&
      ctx.workingDirectory.get(session) === path && ctx.get('agentPresets')?.presetForSession?.(session) !== 'cobot'
  }

  function inspect(access: ReturnType<typeof scope>, id: string, session: Session) {
    if (!access.allows(id) || session.id !== id) return
    const agent = ctx.agents.get(id)
    if (agent && !current(agent, session, access.path)) return
    const events = session.snapshotEvents()
    if (!ordinary(session, access.path) || events.some(disqualifies)) return
    const first = events.find(e => human(e) && typeof e.surfaceOp !== 'object')
    if (!first) return
    const name = events.findLast(e => e.type === 'session/title')?.data
    const title = name && 'title' in name && typeof name.title === 'string' ? name.title : messageText(first.data)
    const key = digest(JSON.stringify([access.project, id, session.header.createdAt, first.seq, first.data.id ?? first.time]))
    const at = events.findLast(e => human(e) || e.type === 'assistant/message')?.time ?? session.header.createdAt
    if (agent) {
      const next = events.at(-1)!.seq + 1
      const prior = replies.get(session)
      if (prior?.key !== key || prior.next !== next) {
        const last = events.findLast(e => e.type === 'user/message' || e.type === 'turn/start' || e.type === 'turn/end')
        replies.set(session, { key, next, created: session.header.createdAt, revision: 0,
          foreground: !!last && human(last) && typeof last.surfaceOp !== 'object' })
      }
    }
    return { agent, events, row: { id, key, since: revision, title: options.preview(title) || 'DSH', at, running: agent?.status === 'running' } }
  }

  // Targets come from this device's approved session lists. Recheck only
  // workspaces with new replies and never retain or re-read message text.
  function sessionActivity(targets: Iterable<Target & { since?: number }>, selection?: { projects?: string[]; sessions?: string[] }) {
    const changes = new Map<string, number>()
    const checked = new Map<string, ReturnType<typeof scope>>()
    for (const { project, id, key, since } of targets) {
      if (since === undefined || (selection?.projects && !selection.projects.includes(project)) ||
        (selection?.sessions && !selection.sessions.includes(key))) continue
      const agent = ctx.agents.get(id)
      if (!agent || agent.session.id !== id) continue
      const session = agent.session
      const state = replies.get(session)
      if (!state || state.key !== key || state.created !== session.header.createdAt ||
        (session.seq !== undefined && state.next !== session.seq) || state.revision <= Math.max(since, changes.get(project) ?? 0)) continue
      try {
        const access = checked.get(project) ?? scope(project)
        checked.set(project, access)
        if (access.allows(id) && current(agent, session, access.path) && ordinary(session, access.path))
          changes.set(project, state.revision)
      } catch { /* An unavailable workspace cannot contribute a notification. */ }
    }
    return changes
  }

  async function sessions(project: string) {
    const access = scope(project)
    const rows = []
    // The DSH registry orders new sessions first. Bound cold I/O and never
    // resume a session just to enumerate its title or read its transcript.
    const ids = [...access.ids].filter(access.allows).slice(0, 48)
    for (const id of ids) {
      try {
        const session = await memory.history.session(id)
        const item = session && inspect(access, id, session)
        if (item) rows.push(item.row)
      } catch {
        // One missing, corrupt or inaccessible cold record must not open
        // another agent or prevent access to other, independent sessions.
      }
    }
    const current = scope(project)
    return rows.filter(r => current.allows(r.id)).sort((a, b) => b.at - a.at)
  }

  function validate(target: Target, session: Session, write = false) {
    const item = inspect(scope(target.project, write), target.id, session)
    check(item && item.row.key === target.key, 409, 'conflict')
    return item
  }

  async function read(target: Target) {
    check(scope(target.project).allows(target.id), 409, 'conflict')
    const session = await memory.history.session(target.id)
    check(session, 409, 'conflict')
    return validate(target, session)
  }

  function writable({ agent, events }: ReturnType<typeof validate>, fullAccess: boolean) {
    if (typeof controller()?.prompt !== 'function') return false
    // A cold transcript is not a live Session projection. Read the persisted
    // override first and check the real sandbox again after explicit resume.
    if (agent) return canPrompt(memory, agent.session, fullAccess)
    const policy = events.findLast(e => e.type === 'sandbox/mode')
    return typeof controller()?.resolveAgent === 'function' &&
      canPrompt(memory, undefined, fullAccess, policy ? policy.data?.mode ?? null : undefined)
  }

  async function session(target: Target, fullAccess = false) {
    const item = await read(target)
    const { agent, events, row } = item
    const stream = agent && watch(agent)
    const owner = agent && row.running && directUser(agent)
    const draft = agent && owner && stream?.read(agent, String(owner.seq))
    return { messages: transcript(events, row.running), title: row.title, running: row.running, writable: writable(item, fullAccess),
      draft: draft && !draft.preparing ? draft.text : undefined }
  }

  async function sendSession(target: Target, text: string, requestId: string, guard: () => void, signal: AbortSignal, fullAccess = false) {
    const commit = () => { signal.throwIfAborted(); guard() }
    commit()
    const prior = await read(target)
    commit()
    check(writable(prior, fullAccess), 403, 'read_only')
    const agent: Agent | undefined = prior.agent ?? (await controller().resolveAgent(target.id))?.agent
    commit()
    check(agent && agent.id === target.id && agent === ctx.agents.get(target.id), 409, 'conflict')
    const item = validate(target, agent.session, true)
    check(writable(item, fullAccess), 403, 'read_only')
    watch(agent)
    commit()
    const { accepted }: { accepted: boolean } = await controller().prompt({ sessionId: agent.id, requestId: 'cobot/dsh/' + requestId,
      mode: item.row.running ? 'steer' : 'queue', content: [{ type: 'text', text }] }, signal)
    return { accepted }
  }

  return { onFrame, onEvent, api: { sessions, session, sendSession, sessionActivity } }
}
