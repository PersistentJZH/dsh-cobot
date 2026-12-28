import { realpathSync } from 'node:fs'
import { isAbsolute, normalize } from 'node:path'
import type { Dispatch, Worktree } from '../cobot-ledger.ts'
import { CoBotStream, type AssistantFrame } from '../cobot-stream.ts'
import { directUser } from '../cobot-projects.ts'
import { assignmentInput } from '../cobot-reports.ts'
import { worktreeIdentity } from '../cobot-worktrees.ts'
import { replyProgress } from '../cobot-progress.ts'
import { mobileTool } from './steps.ts'
import { human } from '../conversation-search.ts'
import { digest, inside } from '../domain.ts'
import { messageText, type Agent, type HostEvent, type Session } from '../host.ts'
import type { ProjectMemory } from '../service.ts'
import { check } from './contracts.ts'
import { canPrompt } from './scopes.ts'
import { mobileProjects } from './topics.ts'

type Workspace = { id: string; path: string; title: string; sessionIds: string[] }
type Target = { project: string; id: string; key: string; readOnly?: boolean }
type Assignment = { row: Dispatch; tree?: Worktree; granted: boolean }
type SessionRow = {
  id: string; key: string; at: number; title: string; running: boolean; since?: number
  source?: 'cobot'; readOnly?: boolean; archived?: boolean; worktree?: boolean
}
type Watch = { stream: CoBotStream; through: number }
type Replies = { key: string; created: number; next: number; foreground: boolean; revision: number }
type Options = {
  owner(write?: boolean): Agent
  workspaces(): Workspace[]
  assignment(id: string): Assignment | undefined
  preview(text: string): string
}

// DSH retains prior cwd and fork history in its journal. Membership in the
// current workspace alone is not enough to expose that history to a phone.
function disqualifies(e: HostEvent, assignment?: Assignment) {
  return (e.type === 'workspace-root/change' && !assignment?.tree) ||
    (e.type === 'agent-preset/selected' && 'agentPreset' in e.data && e.data.agentPreset === 'cobot') ||
    (e.type === 'user/message' && (e.data.source?.principal !== undefined ||
      (e.data.source?.kind === 'cobot' && (!assignment || e.data.source.taskId !== assignment.row.taskId))))
}

function ordinary(session: Session, path: string) {
  const h = session.header as Session['header'] & { isSeeded?: boolean; agentPreset?: string }
  return h.cwd === path && Number.isSafeInteger(h.createdAt) && !h.origin && !h.parentSession &&
    !h.isSeeded && !session.inheritedEventCount && h.agentPreset !== 'cobot'
}

// A dispatch is identified by the local ledger, never by a message label alone.
// Repeated deliveries in the same project retain their task id.
function dispatchInput(row: Dispatch, event: HostEvent) {
  if (event.type !== 'user/message' || event.sourceEventSeqs?.length || typeof event.surfaceOp === 'object') return false
  const source = event.data.source
  return source?.kind === 'cobot' && source.taskId === row.taskId ||
    source?.kind === 'goal' && !!row.goalId && source.goalId === row.goalId
}

// Only the recorded checkout entered before the first turn belongs to this
// delivery. A cleaned checkout is history only, never a target for a prompt.
function checkout(memory: ProjectMemory, tree: Worktree, path: string, session: Session, events: HostEvent[]) {
  const changes = events.filter(e => e.type === 'workspace-root/change')
  if (!isAbsolute(tree.path) || normalize(tree.path) !== tree.path || !inside(path, tree.path) || tree.path === path ||
    changes.length !== 1 || changes[0].data.cwd !== tree.path ||
    events.some(e => e.type === 'turn/start' && e.seq < changes[0].seq) ||
    (tree.managed && tree.managed.created !== session.header.createdAt)) return false
  if (tree.cleaned) return !!tree.decision
  return realpathSync(tree.path) === tree.path && memory.projects.linkedCheckout(path, tree.path) &&
    (!tree.managed || tree.managed.identity === worktreeIdentity(path, tree))
}

// Show replies to verified deliveries without copying model instructions,
// developer context, tool payloads or background turns into the conversation.
function transcript(events: HostEvent[], running: boolean, row?: Dispatch) {
  const rows: number[] = []
  let foreground = false
  for (const [i, event] of events.entries()) {
    if (event.type === 'turn/start' || event.type === 'turn/end') {
      foreground = false
      continue
    }
    if (typeof event.surfaceOp === 'object' || event.sourceEventSeqs?.length) continue
    const user = human(event)
    if (user || (row && dispatchInput(row, event))) foreground = true
    else if (event.type === 'user/message' && ['schedule', 'goal', 'cobot'].includes(event.data.source?.kind ?? ''))
      foreground = false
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

  function scope(project: string, extended = false, write = false) {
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
    const allows = (id: string) => {
      if (!ids.has(id) || id === owner.id || hidden.has(id) || !memory.permits(id)) return false
      const assignment = options.assignment(id)
      if (!assignment) return !archived.has(id)
      const { row, granted } = assignment
      return extended && !write && granted && row.workspace === workspace.id && row.path === workspace.path &&
        !!(row.messageId || row.goalId)
    }
    return { project, path: workspace.path, ids, allows, archived }
  }

  function current(agent: Agent, session: Session, path: string) {
    return agent.id === session.id && agent.session === session && !memory.foreignTurn.has(agent) &&
      ctx.workingDirectory.get(session) === path && ctx.get('agentPresets')?.presetForSession?.(session) !== 'cobot'
  }

  function inspect(access: ReturnType<typeof scope>, id: string, session: Session) {
    if (!access.allows(id) || session.id !== id) return
    const assignment = options.assignment(id)
    const tree = assignment?.tree
    const agent = ctx.agents.get(id)
    if (agent && !current(agent, session, tree?.path ?? access.path)) return
    const events = session.snapshotEvents()
    if (!ordinary(session, access.path) || events.some(e => disqualifies(e, assignment))) return
    if (tree && !checkout(memory, tree, access.path, session, events)) return
    if (assignment && !events.some(e => assignmentInput(assignment.row, e) &&
      !e.sourceEventSeqs?.length && typeof e.surfaceOp !== 'object')) return
    const visibleInput = (e: HostEvent) => (human(e) && typeof e.surfaceOp !== 'object') ||
      !!assignment && dispatchInput(assignment.row, e)
    const first = events.find(visibleInput)
    if (!first) return
    const name = events.findLast(e => e.type === 'session/title')?.data
    const title = name && 'title' in name && typeof name.title === 'string' ? name.title :
      human(first) ? messageText(first.data) : 'CoBot'
    const key = digest(JSON.stringify([access.project, id, session.header.createdAt, first.seq, first.data.id ?? first.time,
      ...(assignment ? ['cobot', assignment.row.taskId, tree?.path] : [])]))
    const at = events.findLast(e => visibleInput(e) || e.type === 'assistant/message')?.time ?? session.header.createdAt
    if (agent && !assignment) {
      const next = events.at(-1)!.seq + 1
      const prior = replies.get(session)
      if (prior?.key !== key || prior.next !== next) {
        const last = events.findLast(e => e.type === 'user/message' || e.type === 'turn/start' || e.type === 'turn/end')
        replies.set(session, { key, next, created: session.header.createdAt, revision: 0,
          foreground: !!last && human(last) && typeof last.surfaceOp !== 'object' })
      }
    }
    return { agent, events, assignment, row: {
      id, key, title: options.preview(title) || 'DSH', at, running: agent?.status === 'running',
      ...(assignment ? { source: 'cobot' as const, readOnly: true, ...(tree && { worktree: true }),
        ...(access.archived.has(id) && { archived: true }) } : { since: revision }),
    } }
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

  async function sessions(project: string, extended = false, page?: { start?: string; signal: AbortSignal }) {
    const access = scope(project, extended)
    const rows: SessionRow[] = []
    // Keep cold reads bounded per phone request. The local approval picker
    // can enumerate the whole project without resuming any session.
    const ids = [...access.ids].filter(access.allows)
    const start = page?.start === undefined ? 0 : ids.indexOf(page.start)
    check(start >= 0, 409, 'conflict')
    const end = page ? start + 48 : ids.length
    for (const id of ids.slice(start, end)) {
      page?.signal.throwIfAborted()
      try {
        const session = await memory.history.session(id)
        const item = session && inspect(access, id, session)
        if (item) rows.push(item.row)
      } catch {
        // One missing, corrupt or inaccessible cold record must not open
        // another agent or prevent access to other, independent sessions.
      }
    }
    const current = scope(project, extended)
    return { rows: rows.filter(r => current.allows(r.id) && !!r.readOnly === !!options.assignment(r.id))
      .sort((a, b) => b.at - a.at), next: ids[end] }
  }

  function validate(target: Target, session: Session, write = false, extended = false) {
    const item = inspect(scope(target.project, extended, write), target.id, session)
    check(item && item.row.key === target.key && !!target.readOnly === !!item.assignment, 409, 'conflict')
    return item
  }

  async function read(target: Target, extended = false) {
    check(scope(target.project, extended).allows(target.id), 409, 'conflict')
    const session = await memory.history.session(target.id)
    check(session, 409, 'conflict')
    return validate(target, session, false, extended)
  }

  function writable({ agent, events, assignment }: ReturnType<typeof validate>, fullAccess: boolean) {
    if (assignment || typeof controller()?.prompt !== 'function') return false
    // A cold transcript is not a live Session projection. Read the persisted
    // override first and check the real sandbox again after explicit resume.
    if (agent) return canPrompt(memory, agent.session, fullAccess)
    const policy = events.findLast(e => e.type === 'sandbox/mode')
    return typeof controller()?.resolveAgent === 'function' &&
      canPrompt(memory, undefined, fullAccess, policy ? policy.data?.mode ?? null : undefined)
  }

  async function session(target: Target, fullAccess = false, extended = false) {
    const item = await read(target, extended)
    const { agent, events, row, assignment } = item
    const stream = agent && !assignment ? watch(agent) : undefined
    const owner = stream && agent && row.running && directUser(agent)
    const draft = agent && owner && stream?.read(agent, String(owner.seq))
    return { messages: transcript(events, row.running, assignment?.row), title: row.title, running: row.running, writable: writable(item, fullAccess),
      draft: draft && !draft.preparing ? draft.text : undefined }
  }

  async function sendSession(target: Target, text: string, requestId: string, guard: () => void, signal: AbortSignal, fullAccess = false) {
    const commit = () => { signal.throwIfAborted(); guard() }
    commit()
    check(!target.readOnly, 403, 'read_only')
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
