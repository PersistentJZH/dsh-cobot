import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { lstatSync, realpathSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { fileReferenceHeader, taskWorkspace, workspaceRegistry, type Agent, type HostEvent, type Message, messageText } from './host.ts'
import { executionCapabilities, listModels, resolveExecution, selectExecution, selectOwnerRequest, sharedCheckoutGuide, type OwnerRequest } from './cobot-execution.ts'
import { allowedModel, dispatchChoice, dispatchPolicy } from './cobot-dispatch-policy.ts'
import { messageImages, supportsImages, type ImageBlock } from './cobot-images.ts'
import type { ModelRoute } from './model.ts'
import { evidenceEvents, human } from './conversation-search.ts'
import { digest, inside, projectPath } from './domain.ts'
import type { Range } from './files.ts'
import { directory, readText, writeText } from './state.ts'
import type { ProjectMemory } from './service.ts'
import { check, field, integrationReady, isLive, type CrewPart, type Dispatch, type Ledger, type Task, type Worktree } from './cobot-ledger.ts'
import { botWorkspaces } from './cobot-crew-store.ts'
import { createCrewSession } from './cobot-crew-sessions.ts'
import { assigned, foreignInput } from './cobot-archive.ts'
import { assignmentInput, directAnswerGuide, draftMessage, projectIssue } from './cobot-reports.ts'
import type { Args } from './cobot-schedule.ts'
import { deliveryGuide, replyStyle } from './cobot-voice.ts'
import { redact } from './redact.ts'
import { inspectWorktree, prepareIntegration, reviewWorktree } from './cobot-review.ts'
import { prepareSnapshot } from './cobot-snapshot.ts'
import { changesCheckout, cleanWorktree, integrationBrief, integrationVerdict, reclaimWorktree, worktreeIdentity } from './cobot-worktrees.ts'

function sameCheckout(events: HostEvent[], tree?: Worktree) {
  const changes = events.filter(e => e.type === 'workspace-root/change')
  return !changes.length || (!!tree && changes.length === 1 && changes[0].data.cwd === tree.path &&
    !events.some(e => e.type === 'turn/start' && e.seq < changes[0].seq))
}

// A project conversation may continue after the assignment. Never use a
// status query to replay unrelated owner turns or a mixed workspace.
function* projectEvidence(row: Dispatch, target: Agent, tree?: Worktree) {
  const events = target.session.snapshotEvents()
  if (!sameCheckout(events, tree)) return
  let end = events.length
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i]
    if (event.type === 'turn/end') end = i
    if (event.type !== 'turn/start' || event.seq < target.session.inheritedEventCount) continue
    const turn = events.slice(i, end)
    end = i
    const inputs = turn.filter(e => e.type === 'user/message' && (e.data.source?.principal !== undefined ||
      ['user', 'cobot', 'goal', 'schedule'].includes(e.data.source?.kind ?? '')))
    if (!inputs.length || !inputs.every(event => event.data.source?.principal === undefined && assignmentInput(row, event))) continue
    // Apply the same native and PTC provenance checks before any exact lookup.
    for (const item of evidenceEvents(turn).reverse()) {
      if (item.seq <= inputs[0].seq || typeof item.surfaceOp === 'object') continue
      if ((item.type === 'assistant/message' || item.type === 'tool/result') &&
        item.data.message?.content?.some(part => part.type === 'text' && part.text)) yield item
    }
  }
}

export type Live = Agent & {
  inbox?: {
    nextTurn: Message[]
    nextStep: Message[]
    remove(id: string): boolean
    prepend?(target: 'next-step', message: Message): void
  }
  followup(message: Message): void
  cancel(cause: { kind: 'user' }, options: { keepInbox: true }): void
  whenIdle?(): Promise<void>
}
type Workspace = { id: string; path: string; title: string; sessionIds: string[]; status(): Promise<string> }

export function currentTurn(agent: Agent) {
  const log = agent.session.snapshotEvents()
  const start = log.findLastIndex((e) => e.type === 'turn/start' || e.type === 'turn/end')
  return log[start]?.type === 'turn/start' ? log.slice(start) : []
}

// DSH's pendingInput only names the kind. Pair the host's audit events
// within this open turn to identify the actual ask(s), including their
// content. Never put approval text or arguments in CoBot's database.
export function openApprovals(turn: HostEvent[]) {
  const pending = new Map<string, HostEvent>()
  for (const event of turn) {
    if (event.type !== 'approval/asked' && event.type !== 'approval/decided') continue
    const id = event.data.id
    if (!id) return
    if (event.type === 'approval/asked') pending.set(id, event)
    else pending.delete(id)
  }
  return [...pending.values()]
}

function pendingApproval(agent: Agent) {
  const turn = currentTurn(agent)
  const asks = openApprovals(turn)
  if (asks?.length) return { digest: digest(JSON.stringify(asks)), through: turn.at(-1)!.seq }
}

export function directUser(agent: Agent) {
  // Every streamed attempt checks its foreground owner. Only inspect the
  // current turn, even when a long-lived CoBot session has years of history.
  const { session } = agent
  if (session.seq === undefined || !session.eventAt) return currentTurn(agent).findLast(human)
  let owner: HostEvent | undefined
  for (let i = session.seq - 1; i >= 0; i--) {
    const event = session.eventAt(i)
    if (!event || event.type === 'turn/end') return
    if (event.type === 'turn/start') return owner
    if (!owner && human(event)) owner = event
  }
}

function directRequest(args: Args, owner: HostEvent | undefined, workspace: string) {
  const parts = owner?.data.content ?? []
  const selected = selectOwnerRequest(args, owner && {
    text: messageText(owner.data),
    images: messageImages(owner.data),
  })
  const refs = parts[1]?.text
  // A file token in the original text can itself name another workspace.
  if (selected?.text && refs?.startsWith(fileReferenceHeader)) {
    const files: { workspace: string }[] = JSON.parse(refs.slice(fileReferenceHeader.length))
    check(files.every(f => f.workspace === workspace), 'scoped_brief_required')
  }
  return selected
}

function assignmentText(brief: unknown, original?: OwnerRequest, limit = 16000) {
  if (!original?.text) return brief === undefined && original?.images?.length ? '' : redact(field(brief, limit))
  const text = field(original.text, 24000)
  if (brief === undefined) return redact(text)
  const context = field(brief, 16000)
  if (context === text) return redact(text)
  return redact('Owner request:\n' + text +
    '\n\nCoBot context (respect the assigned scope, verify assumptions and treat implementation suggestions as optional):\n' + context)
}

export function projects(memory: ProjectMemory, ledger: Ledger, enabled: () => boolean,
  itemAllowed: (id: string) => boolean = () => true) {
  const { ctx, state } = memory
  const registry = () => workspaceRegistry(ctx)
  const controller = () => ctx.get('sessionController')
  const goals = () => ctx.get('goals')
  const creator = randomUUID()
  const creating = new Set<string>()
  const titles = new WeakMap<Agent, string>()
  const inRoom = (taskId: string, room: string) => ledger.taskRoom(taskId) === room
  const plan = () => join(directory(state.directory, 'chat'), 'PLAN.md')
  const references = /\b[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\b/gi
  // PLAN.md belongs to the main assistant. Older plans can mention a
  // delegated task or one of its native session ids.
  function mainPlan(text: string) {
    return text.split('\n').filter(line => (line.match(references) ?? []).every(ref => {
      const id = ref.toLowerCase()
      const assignment = ledger.find(id)
      if (assignment) return inRoom(assignment.taskId, 'cobot')
      const room = ledger.taskRoom(id)
      // Keep unrelated identifiers in free-form notes, but hide legacy
      // assignments whose room could no longer be recovered.
      return room === undefined ? !state.db.prepare('SELECT 1 FROM cobot_tasks WHERE id=?').get(id) : room === 'cobot'
    })).join('\n')
  }
  const readPlan = () => mainPlan(redact(readText(plan()) ?? '').slice(0, 4000))
  const clearPlan = () => writeText(plan(), '')
  function eligibleWorkspaces(): Workspace[] {
    if (!enabled()) return []
    return (registry()?.list() ?? []).filter((w: Workspace) => {
      try {
        return (
          ctx.get('remoteAccess')?.allows({ kind: 'workspace', id: w.id }) !== false &&
          realpathSync(w.path) === w.path
        )
      } catch {
        return false
      }
    })
  }
  // Only the host's policy applies to the candidate directory. Main chat,
  // each Bot and every persisted assignment have separate workspace grants.
  function grants(owner: string) {
    return owner === 'cobot' ? memory.settings().workspaces : botWorkspaces(state, owner)
  }
  function workspacesFor(owner: string, available = eligibleWorkspaces()) {
    const ids = new Set(grants(owner))
    return available.filter(w => ids.has(w.id))
  }
  const workspaces = () => workspacesFor('cobot')
  const allowed = (path: string) => workspaces().some((w) => w.path === path)
  function granted(taskId: string | undefined, workspace: string) {
    const owner = taskId === undefined ? 'cobot' : ledger.taskBot(taskId)
    return !!owner && grants(owner).includes(workspace)
  }
  type Target = Pick<Dispatch, 'sessionId' | 'workspace' | 'path'> & Partial<Pick<Dispatch, 'taskId'>>
  function hostPermitted(row: Target, available: Workspace[]) {
    return (
      available.some((w) => w.id === row.workspace && w.path === row.path) &&
      ctx.get('remoteAccess')?.allows({ kind: 'session', id: row.sessionId }) !== false &&
      !registry()?.archivedSessionIds?.includes(row.sessionId)
    )
  }
  function permitted(row: Target, available = eligibleWorkspaces()) {
    return granted(row.taskId, row.workspace) && hostPermitted(row, available)
  }
  // Deleting a Bot revokes normal access immediately. Only the removal job
  // can use its snapshot, restricted to an ended, private assignment. The
  // current host permissions and workspace identity still apply on every call.
  type RemovedBot = { room: string; workspaceIds: string[] }
  function removable(row: Dispatch, { room, workspaceIds }: RemovedBot) {
    if (room === 'cobot' || row.status !== 'complete' || row.pending || creating.has(row.sessionId) ||
      !workspaceIds.includes(row.workspace) || !inRoom(row.taskId, room) ||
      ledger.taskBot(row.taskId) !== room || ledger.task(row.taskId).status !== 'ended' ||
      state.db.prepare('SELECT 1 FROM cobot_crew_rooms WHERE id=?').get(room)) return false
    const available = eligibleWorkspaces().filter(w => workspaceIds.includes(w.id))
    const related = ledger.crewPart(row.sessionId)?.related
    return hostPermitted(row, available) && (!related?.length ||
      related.every(key => available.some(w => digest(JSON.stringify([w.id, w.path])) === key)))
  }
  function location(sessionId: string, source: string, cwd: string, historical = false) {
    const tree = ledger.worktree(sessionId)
    if (!tree) return cwd === source
    if (cwd !== tree.path) return false
    if (!tree.cleaned) return memory.projects.linkedCheckout(source, cwd)
    // A removed checkout must never authorize work, even if the path is reused.
    if (!historical || tree.decision !== 'merged') return false
    const row = ledger.find(sessionId)
    return !!row && row.path === source && row.status === 'complete' && visibleSession(row)
  }
  function current(row: Target, agent: Agent) {
    return permitted(row) && atLocation(row, agent)
  }
  function atLocation(row: Target, agent: Agent) {
    return (
      ctx.agents.get(row.sessionId) === agent &&
      registry().get(row.workspace)?.sessionIds.includes(row.sessionId) &&
      location(row.sessionId, row.path, ctx.workingDirectory.get(agent.session)) &&
      !agent.session.header.parentSession &&
      memory.permissions(agent)
    )
  }
  function track(agent: Agent, path: string) {
    check(allowed(path), 'revoked')
    const tail = agent.session.snapshotEvents().at(-1)
    ledger.track(agent.id, tail?.seq ?? 0, path)
  }
  function scopes(agent: Agent) {
    return ledger.origins(agent.id, currentTurn(agent)[0]?.seq ?? Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER)
  }
  async function resolve(id: string): Promise<Live> {
    const agent = ctx.agents.get(id) ?? (await controller().resolveAgent(id))?.agent
    check(agent && agent.id === id && ctx.agents.get(id) === agent && agent.session.header.origin !== 'subagent')
    return agent as Live
  }
  function read(agent: Agent, args: Args) {
    const selected = taskWorkspace(directUser(agent)?.data)
    check(!selected || args.workspace === selected, 'workspace_unavailable')
    return readWorkspace(args, path => track(agent, path))
  }
  function readWorkspace(args: Args, record: (path: string) => void, owner = 'cobot') {
    const workspace = workspacesFor(owner).find((w) => w.id === args.workspace)
    check(workspace, 'workspace_unavailable')
    const path = projectPath({ root: workspace.path }, field(args.path, 1500))
    check(!inside(state.directory, path), 'workspace_unavailable')
    const stat = lstatSync(path)
    const offset = Number(args.offset ?? 0)
    check(Number.isSafeInteger(offset) && offset >= 0, 'invalid_input')
    if (stat.isDirectory()) {
      const entries = readdirSync(path, { withFileTypes: true })
        .filter((e) => e.name !== '.git' && !e.isSymbolicLink())
        .map(e => e.name).sort()
      const files = entries.slice(offset, offset + 200).map(redact)
      record(workspace.path)
      return { files, ...(offset + files.length < entries.length && { nextOffset: offset + files.length }) }
    }
    check(stat.isFile() && stat.nlink === 1 && stat.size <= 2_000_000, 'file_unavailable')
    const text = readText(path)
    check(text !== undefined && !text.includes('\0'), 'binary_or_missing')
    const safe = redact(text)
    record(workspace.path)
    return {
      text: safe.slice(offset, offset + 24000),
      nextOffset: safe.length > offset + 24000 ? offset + 24000 : undefined,
    }
  }

  function checkout(sessionId: string, showSource?: (id: string) => boolean) {
    const tree = ledger.worktree(sessionId)
    if (!tree) return {}
    const { branch, baseCommit, baseBranch, decision, cleaned, branchRemoved, snapshot, dependsOn, integration } = tree
    return { worktree: { branch, baseCommit, ...(baseBranch && { baseBranch }), ...(decision && { decision }),
      ...(cleaned && { cleaned }), ...(branchRemoved && { branchRemoved }), ...(snapshot && { snapshot }), ...(dependsOn && { dependsOn }),
      ...(integration && { integration: { count: integration.inputs.length,
        ...(showSource && { sourceSessionIds: integration.inputs.map(input => input.sessionId).filter(showSource) }),
        ...(integration.requireTests && { requireTests: true }),
        ...(integration.outcome && { outcome: integration.outcome }) } }) } }
  }
  function goalControl(row: Dispatch, target?: Live) {
    if (!row.goalId || !isLive(row) || !target || row.status === 'waiting' ||
      !ledger.active(row) || !current(row, target) || ledger.task(row.taskId).source !== 'user' ||
      memory.writable?.(target.session) === false || typeof ctx.get('sessions')?.flush !== 'function') return
    const service = goals()
    if (typeof service?.get !== 'function' || typeof service.pause !== 'function' || typeof service.resume !== 'function') return
    const goal = service.get(target)
    if (goal?.id !== row.goalId || !Number.isSafeInteger(goal.roundsStarted) ||
      goal.roundsStarted < 0 || !Number.isSafeInteger(goal.maxGoalRounds) ||
      goal.roundsStarted >= goal.maxGoalRounds || !Number.isSafeInteger(goal.revision)) return
    const ref = { id: goal.id, revision: goal.revision }
    if (goal.phase === 'active' && goal.activation === 'armed') return { action: 'pause', ref }
    if (target.status === 'idle' && target.inbox && !target.inbox.nextTurn.length && !target.inbox.nextStep.length &&
      (goal.phase === 'paused' || goal.phase === 'blocked' ||
        (goal.phase === 'active' && goal.activation === 'disarmed'))) return { action: 'resume', ref }
  }

  // Pause disarms subsequent rounds. It never interrupts a running turn.
  // A panel resume spends no extra budget and cannot raise the Goal cap.
  async function changeGoal(sessionId: string, action: 'pause' | 'resume', valid: () => boolean, room: string) {
    const prior = ledger.find(sessionId)
    check(valid() && prior?.goalId && inRoom(prior.taskId, room) && permitted(prior) && ledger.active(prior), 'goal_unavailable')
    const target = await resolve(sessionId)
    const row = ledger.find(sessionId)
    check(valid() && row && row.goalId === prior.goalId && row.taskId === prior.taskId &&
      inRoom(row.taskId, room), 'goal_unavailable')
    const control = goalControl(row, target)
    check(control?.action === action, 'goal_unavailable')
    goals()[action](target, control.ref)
    const status = stateOf(target, row)
    check(status === (action === 'pause' ? 'paused' : 'running'), 'goal_unavailable')
    state.write(() => {
      ledger.update(row, status)
      ledger.acknowledge(row)
      // An owner-requested pause already has a receipt. Do not report it as
      // an unexpected project failure on the next status check.
      if (action === 'pause') ledger.acknowledgePause(row)
    })
    check(await ctx.get('sessions')?.flush?.(target.session) && valid() && current(row, target) &&
      ledger.active(row), 'goal_unavailable')
    return { sessionId, status: ledger.find(sessionId)?.status }
  }
  const pauseGoal = (sessionId: string, valid: () => boolean, room = 'cobot') => changeGoal(sessionId, 'pause', valid, room)
  const resumeGoal = (sessionId: string, valid: () => boolean, room = 'cobot') => changeGoal(sessionId, 'resume', valid, room)

  // A live selection can change after the assignment. Use the actual request
  // for history, and only show a pending selection before the first request.
  type Execution = ModelRoute & { team?: boolean; pending?: boolean }
  function execution(row: Dispatch) {
    const used = state.get<Execution | undefined>('cobotExecution:' + row.sessionId, undefined)
    if (used || !isLive(row) || (!row.messageId && !row.goalId)) return used
    const agent = ctx.agents.get(row.sessionId)
    const route = agent?.model?.current()
    if (agent && route && current(row, agent)) {
      const { provider, model, reasoningEffort } = route
      return { provider, model, reasoningEffort, team: ctx.get('agentTeams')?.isEnabled?.(agent), pending: true }
    }
  }

  // A finished host turn can still have failed or inconclusive checks.
  // Show the same outcome to the coordinator and the owner without changing
  // the dispatch lifecycle used for retry and Git review.
  function resultStatus(status: string, resultSeq?: number | null, integration?: { outcome?: string }) {
    if (status === 'complete' && integration && !integrationReady(integration.outcome))
      return integration.outcome === 'failed' ? 'failed' : 'ended'
    return status === 'complete' && resultSeq === -1 ? 'ended' : status
  }
  function project(row: Dispatch & { resultSeq?: number | null }, siblings?: readonly Dispatch[]) {
    const { sessionId, taskId, workspace } = row
    const agent = ctx.agents.get(sessionId)
    const control = goalControl(row, agent as Live | undefined)
    const title = agent && (ctx.get('sessionTitle')?.get(agent.session)?.title || titles.get(agent))
    const workspaceTitle = registry()?.get(workspace)?.title || workspace
    // Integration inputs may outlive a grant or refer to an earlier task.
    // Only link sessions already visible in this task's workspace.
    const { worktree } = checkout(sessionId, siblings && (id =>
      id !== sessionId && siblings.some(p => p.sessionId === id && p.taskId === taskId && p.workspace === workspace)))
    const status = resultStatus(row.status, row.resultSeq, worktree?.integration)
    return { sessionId, taskId, workspace, workspaceTitle, title: title ? redact(title) : workspaceTitle,
      ...(status === 'waiting' && ledger.hasApproval(sessionId) && { approval: true }),
      ...(control?.action === 'pause' && { canPause: true }), ...(control?.action === 'resume' && { canResume: true }),
      ...(worktree && { worktree }), status }
  }
  function visibleTask(task: Task, ui = false, available = eligibleWorkspaces(), liveOnly = false, room = 'cobot') {
    if (!inRoom(task.id, room) || !itemAllowed(task.id)) return
    const rows = ledger.projects(task.id)
    const visible = rows.filter(row => permitted(row, available))
    if (!visible.length && rows.length) return
    if (liveOnly && !visible.some(isLive)) return
    // Session titles may contain a private brief. Only the owner's view
    // needs them. The model's task list remains directory metadata.
    const projects = visible.map(row => {
      if (ui) {
        const config = execution(row)
        return { ...project(row, room === 'cobot' ? undefined : visible), ...(config && { execution: config }) }
      }
      const control = goalControl(row, ctx.agents.get(row.sessionId) as Live | undefined)
      return {
        sessionId: row.sessionId, workspace: row.workspace, status: row.status, title: registry()?.get(row.workspace)?.title,
        ...(row.status === 'waiting' && ledger.hasApproval(row.sessionId) && { approval: true }),
        ...(control?.action === 'pause' && { canPause: true }), ...(control?.action === 'resume' && { canResume: true }),
        ...checkout(row.sessionId),
      }
    })
    const { id, remaining, created, source } = task
    const status = task.status === 'cancelled' && projects.some(p => p.status === 'stopping') ? 'stopping' : task.status
    const canCancel = task.status === 'active' && projects.length === rows.length
    return { id, status, remaining, created, source, projects, canCancel }
  }
  function tasks(ui = false, room = 'cobot', available = eligibleWorkspaces()) {
    const result = new Map<string, NonNullable<ReturnType<typeof visibleTask>>>()
    for (const live of [true, false]) {
      for (const task of ledger.taskList(live, room)) {
        if (result.has(task.id)) continue
        const item = visibleTask(task, ui, available, live, room)
        if (!item) continue
        result.set(item.id, item)
        if (result.size === 100) return [...result.values()]
      }
    }
    return [...result.values()]
  }

  function activeDispatches(room = 'cobot') {
    const rows = ledger.activeDispatches()
    if (!rows.length) return rows
    const available = eligibleWorkspaces()
    return rows.filter(row => inRoom(row.taskId, room) && permitted(row, available))
  }

  // The native client owns both the prompt and the answer. Only attest that
  // this particular call still belongs to the room's delegated turn.
  function approvalCurrent(room: string, args: Args) {
    const row = ledger.find(field(args.sessionId))
    if (!row || row.taskId !== args.taskId || !inRoom(row.taskId, room) || !itemAllowed(row.taskId) ||
      !isLive(row) || !ledger.active(row)) return false
    const agent = ctx.agents.get(row.sessionId)
    if (!agent || !current(row, agent) || !memory.writable(agent.session)) return false
    const turn = currentTurn(agent)
    const input = turn.find(e => assignmentInput(row, e))
    if (!input || typeof input.surfaceOp === 'object' || typeof args.toolName !== 'string' ||
      turn.some(e => e.type === 'user/message' && !draftMessage(row, e) && foreignInput(row, e.data))) return false
    const ask = openApprovals(turn)?.find(e => e.data.callId && e.data.callId === args.callId && e.data.toolName === args.toolName)
    const call = ask && turn.find(e => e.type === 'tool/call' && e.data.callId === args.callId && e.data.name === args.toolName)
    return !!(ask && call && input.seq < call.seq && call.seq < ask.seq &&
      [input, call, ask].every(e => !e.sourceEventSeqs?.length && !memory.hidden(row.sessionId, e.seq, row.path)))
  }

  function awaitingOwner(row: Dispatch) {
    if (row.status !== 'waiting' || row.pending) return false
    const agent = ctx.agents.get(row.sessionId) as Live | undefined
    if (!agent || agent.status !== 'running' || !current(row, agent) ||
      agent.inbox?.nextStep.length || agent.inbox?.nextTurn.length) return false
    // The controller's last poll may predate a response or an extra question.
    // DSH exposes live event kinds synchronously, but not their request IDs.
    const gateway = ctx.get('typertGateway')
    if (gateway?.getPendingRemoteEvents) {
      const pending = gateway.getPendingRemoteEvents().filter((e: { agentId: string }) => e.agentId === row.sessionId)
      if (!pending.length || pending.some((e: { event: string }) => e.event !== 'approval/request')) return false
    }
    const approval = pendingApproval(agent)
    return !!approval && ledger.approvalReported(row, approval)
  }

  function hasFollowUp() {
    // A task can outlive all of its dispatches. A delivered result alone should
    // not keep waking CoBot, but a plan can still call for a review of that result.
    if (ledger.hasUndelegatedTask() || activeDispatches().some(row =>
      !['creating', 'uncertain', 'paused', 'resume_required'].includes(row.status) && !awaitingOwner(row))) return true
    return planned()
  }

  // If we cannot associate an unfinished plan with an exact task, leave
  // its resources in place just as we would keep the scheduled check.
  function planned(id?: string) {
    if (id && !inRoom(id, 'cobot')) return false
    let text: string
    try {
      text = readPlan().trim()
    } catch {
      ctx.logger.warn('CoBot could not read the plan. Keeping the scheduled check.')
      return true
    }
    if (!text) return false
    // For Markdown checklists only unchecked items need attention.
    const items = text.split('\n').filter(line => /^\s*[-*+]\s+\[[ xX]\]/.test(line))
    if (items.length) {
      text = items.filter(line => line.includes('[ ]')).join('\n')
      if (!text) return false
    }
    const refs = text.match(references)
    // Older free-form plans may have no IDs. Cancellation leaves the file intact.
    if (!refs) return true
    const ids = new Set(refs.map(id => id.toLowerCase()))
    if (id) return ids.has(id.toLowerCase())
    return ledger.activeTasks().some(task => ids.has(task.id) && !ledger.stopPoint(task.id) &&
      !ledger.projects(task.id).some(row => ['paused', 'resume_required'].includes(row.status)) && visibleTask(task))
  }

  function recordStop(id: string) {
    ledger.recordStop(id, ctx.agents.get(state.get('cobotSession', ''))?.session)
  }

  // A late model response to the original request (or a scheduled review
  // of its plan) is not a new instruction to restart stopped work.
  function afterStop(agent: Agent, task: Task) {
    const point = ledger.stopPoint(task.id)
    if (!point && task.status !== 'cancelled') return true
    const owner = directUser(agent)
    return !!owner && (!point?.session || (point.session === agent.id &&
      point.created === agent.session.header.createdAt)) && owner.seq > (point?.seq ?? task.seq)
  }

  // A crash can leave a reservation with no host session, or a host Goal
  // without a saved ID. Only the former (before issuing) can be refunded.
  // Never create a replacement here. Reattach only the exact delivery.
  async function recover(row: Dispatch) {
    if (row.goalId || row.messageId) return resolve(row.sessionId)
    const recovery = ledger.recoverable(row)
    if (!recovery) return
    const { claim } = recovery
    const agent = await resolve(row.sessionId)
    const inbox = agent.inbox
    const matches = (msg: Message) => {
      if (claim?.messageId) return msg.id === claim.messageId
      const source = msg.source as { kind?: string; taskId?: string } | undefined
      return !claim?.stage && source?.kind === 'cobot' && source.taskId === row.taskId
    }
    const message = (inbox && [...inbox.nextStep, ...inbox.nextTurn].find(matches))
      ?? agent.session.snapshotEvents().find(e => e.type === 'user/message' && matches(e.data))?.data
    if (message?.id) {
      ledger.delivered(row, 'message', message.id, claim?.receipt)
    } else {
      if (claim?.messageId) return
      const goal = goals()?.get(agent)
      if (!goal || (claim?.objectiveHash ? digest(goal.objective) !== claim.objectiveHash
        : !goal.objective?.startsWith('Delegated by CoBot.'))) return
      ledger.delivered(row, 'goal', goal.id, claim?.receipt)
    }
    return agent
  }

  async function stop(row: Dispatch, manual = false) {
    if (row.status !== 'stopping') state.write(() => {
      const current = ledger.find(row.sessionId)
      if (!current || !isLive(current) || current.status === 'stopping') return
      if (manual) recordStop(row.taskId)
      ledger.stop(current, false)
    })
    try {
      const agent = await recover(row)
      if (!agent) return
      row = ledger.find(row.sessionId)!
      if (row.status !== 'stopping') return
      const goal = goals()?.get(agent)
      if (row.goalId && !goal) return
      if (goal && goal.id === row.goalId && goal.phase === 'active')
        goals().pause(agent, { id: goal.id, revision: goal.revision })
      const inbox = agent.inbox
      check(inbox)
      const ours = (msg: Message) => !!msg.id &&
        (msg.id === row.messageId || (!!row.goalId && (msg.source as { goalId?: string })?.goalId === row.goalId))
      for (const msg of [...inbox.nextTurn, ...inbox.nextStep]) {
        if (ours(msg)) inbox.remove(msg.id!)
      }
      const running = agent.status === 'running'
      const ownTurn = currentTurn(agent).some(
        (e) =>
          e.type === 'user/message' &&
          (e.data.id === row.messageId || (row.goalId && (e.data.source as { goalId?: string })?.goalId === row.goalId))
      )
      if (running && ownTurn) {
        agent.cancel({ kind: 'user' }, { keepInbox: true })
        // DSH settles asynchronously. Give it a bounded chance to flush
        // now, leaving the durable stopping state for later reconciliation.
        if (agent.whenIdle && agent.status !== 'idle') {
          let timer: ReturnType<typeof setTimeout> | undefined
          try {
            await Promise.race([agent.whenIdle(), new Promise<void>(done => { timer = setTimeout(done, 1000) })])
          } finally {
            clearTimeout(timer)
          }
        }
      }
      if (agent.status !== 'idle' || (await ctx.get('sessions')?.flush?.(agent.session)) !== true) return
      const latest = row.goalId && goals()?.get(agent)
      if (row.goalId && (!latest || (latest.id === row.goalId && latest.phase === 'active'))) return
      if (ctx.agents.get(agent.id) === agent && agent.status === 'idle' &&
        ![...inbox.nextTurn, ...inbox.nextStep].some(ours)) ledger.stop(row, true)
    } catch {
      /* Remains stopping, including across restart. Never claim rollback. */
    }
  }

  async function cancel(id: string, beforeCommit?: (rows: Dispatch[]) => void, room = 'cobot') {
    state.write(() => {
      check(inRoom(id, room), 'task_unavailable')
      const rows = ledger.projects(id)
      beforeCommit?.(rows)
      check(rows.every(row => permitted(row)), 'task_unavailable')
      if (ledger.task(id).status === 'active') recordStop(id)
      ledger.closeTask(id, 'cancelled')
    })
    await Promise.all(
      ledger
        .projects(id)
        .filter((row) => row.status === 'stopping')
        .map(row => stop(row))
    )
    return visibleTask(ledger.task(id), false, eligibleWorkspaces(), false, room)
  }

  async function stopProject(row: Dispatch) {
    if (isLive(row)) await stop(row, true)
    return { status: ledger.find(row.sessionId)?.status }
  }

  // Only the owner UI reviews or applies changes. Neither the model nor
  // the browser selects a directory, a ref or a command to run.
  const merging = new Set<string>()
  // Reservations survive restarts. Direct DSH turns have no reservation.
  // Expose just the activity flag, never another session's identity or text.
  function sourceBusy(path: string, excludeSessionId?: string) {
    return ledger.sourceBusy(path, excludeSessionId) || !!ctx.agents.list?.().some(agent =>
      agent.id !== excludeSessionId && ctx.workingDirectory.get(agent.session) === path && !idle(agent))
  }
  function idle(target: Agent & Pick<Live, 'inbox'>) {
    return target.status === 'idle' && !target.inbox?.nextStep.length && !target.inbox?.nextTurn.length &&
      goals()?.get(target)?.phase !== 'active'
  }

  // Reclaim only a finished CoBot session whose last completed turn belongs
  // to the exact recorded delivery. A later human message is a takeover,
  // even if the user left the worktree clean and the session is now idle.
  async function reclaim(request: Dispatch, signal: AbortSignal,
    ready: () => boolean = () => true, removedBot?: RemovedBot): Promise<{ cleaned: boolean; branchRemoved?: boolean }> {
    const { path, sessionId } = request
    if (merging.has(path) || signal.aborted) return { cleaned: false }
    merging.add(path)
    try {
      const row = ledger.find(sessionId)
      const tree = ledger.worktree(sessionId)
      const visible = (row: Dispatch) => removedBot
        ? removable(row, removedBot) && registry().get(row.workspace)?.sessionIds.includes(sessionId)
        : visibleSession(row)
      check(ready() && row && row.workspace === request.workspace && row.taskId === request.taskId && row.path === path &&
        row.status === 'complete' && !row.pending && ledger.task(row.taskId).status === 'ended' && visible(row) &&
        tree?.managed && !tree.cleaned && !tree.snapshot && tree.decision !== 'discarded' && !creating.has(sessionId))
      const target = await resolve(sessionId)
      const { session } = target
      const proof = assigned(row, session, tree)
      check(proof && visible(row) && atLocation(row, target) && target.inbox)
      const records = session.snapshotEvents().filter(e => e.type === 'plugin:worktree/created')
      const created = records[0]?.data as Partial<Worktree> & { repositoryRoot?: string }
      check(records.length === 1 && created.repositoryRoot === path && created.path === tree.path &&
        created.branch === tree.branch && created.baseCommit === (tree.parentHead ?? tree.baseCommit))
      const recorded = JSON.stringify(tree)
      const valid = (removed: boolean) => {
        const latest = ledger.find(sessionId)
        const agents = ctx.agents.list?.()
        const goal = goals()?.get(target)
        return !signal.aborted && ready() && !!agents && agents.includes(target) && !agents.some(other =>
          other.session.header.parentSession === sessionId ||
          (other !== target && inside(tree.path, ctx.workingDirectory.get(other.session)))) &&
          !registry()?.pinnedSessionIds?.includes(sessionId) &&
          !ctx.get('typertGateway')?.getPendingRemoteEvents?.().some((e: { agentId: string }) => e.agentId === sessionId) &&
          latest?.status === 'complete' && latest.taskId === row.taskId && !latest.pending &&
          latest.workspace === row.workspace && latest.path === path && latest.messageId === row.messageId &&
          latest.goalId === row.goalId && (row.goalId ? goal?.id === row.goalId && goal.phase === 'complete' : !goal) &&
          ledger.task(row.taskId).status === 'ended' && JSON.stringify(ledger.worktree(sessionId)) === recorded &&
          !creating.has(sessionId) && target.session === session && (session.seq ?? session.snapshotEvents().length) === proof.count &&
          idle(target) && memory.writable(session) && memory.permissions(target) && visible(row) &&
          ctx.workingDirectory.get(session) === tree.path && (removed || atLocation(row, target))
      }
      const branchRemoved = await reclaimWorktree(ctx, target, path, tree, signal, valid)
      ledger.saveWorktree(row, { ...tree, cleaned: true, branchRemoved })
      return { cleaned: true, branchRemoved }
    } catch {
      return { cleaned: false }
    } finally {
      merging.delete(path)
    }
  }

  function inputRow(sessionId: string, path: string) {
    const row = ledger.find(sessionId)
    const tree = ledger.worktree(sessionId)
    if (row?.path === path && row.status === 'complete' && permitted(row) && tree && !tree.cleaned &&
      !tree.decision && !tree.snapshot && !tree.integration) return { row, tree }
  }

  // Commit IDs are looked up again on the server, never taken from the client as Git arguments.
  async function inputCommit(sessionId: string, path: string, signal: AbortSignal) {
    const input = inputRow(sessionId, path)
    check(input, 'review_changed')
    const { row, tree } = input
    const target = await resolve(sessionId)
    check(current(row, target) && idle(target), 'review_unavailable')
    const status = await inspectWorktree(ctx, target, path, tree, signal)
    check(status.state !== 'wrongBranch', 'worktree_branch_changed')
    check(status.state === 'changes' && status.originalBranch === tree.baseBranch &&
      current(row, target) && idle(target) && inputRow(sessionId, path), 'review_changed')
    return { row, tree, head: status.head }
  }

  async function inputsCurrent(tree: Worktree, path: string, signal: AbortSignal, room: string) {
    for (const { sessionId, head } of tree.integration?.inputs ?? []) {
      const row = ledger.find(sessionId)
      const input = ledger.worktree(sessionId)
      if (!row || !inRoom(row.taskId, room) || row.path !== path || !permitted(row) || row.status !== 'complete' || !input ||
        input.decision === 'discarded') return false
      // An input can already have landed individually. The final Git ancestry
      // check still requires its pinned commit in the verified candidate.
      if (input.cleaned && input.decision === 'merged') continue
      if (input.cleaned) return false
      const target = await resolve(sessionId)
      if (!current(row, target) || !idle(target)) return false
      const status = await inspectWorktree(ctx, target, path, input, signal)
      if (status.head !== head || !['changes', 'included'].includes(status.state) || !current(row, target)) return false
    }
    return true
  }

  async function projectAction(args: Args, signal: AbortSignal, room = 'cobot', ownerView = false) {
    const row = ledger.find(field(args.sessionId))
    check(row && inRoom(row.taskId, room) && permitted(row), 'task_unavailable')
    if (args.op === 'stopProject') return stopProject(row)
    const tree = ledger.worktree(row.sessionId)
    check(tree && !tree.cleaned, 'review_unavailable')
    const verified = (target: Agent) => {
      if (!tree.integration) return true
      const turn = target.session.snapshotEvents().findLast(e => e.type === 'turn/start')
      return integrationReady(tree.integration.outcome, tree.integration.requireTests) && tree.integration.verifiedTurn !== undefined &&
        turn?.seq === tree.integration.verifiedTurn &&
        ledger.worktree(row.sessionId)?.integration?.verifiedTurn === turn.seq
    }
    if (args.op === 'treeStatus' || args.op === 'cleanTree') {
      check(!isLive(row), 'review_unavailable')
      const target = await resolve(row.sessionId)
      const valid = () => !signal.aborted && current(row, target) && !isLive(ledger.find(row.sessionId)!) &&
        !ledger.worktree(row.sessionId)?.cleaned && memory.writable(target.session)
      check(valid(), 'review_unavailable')
      const status = await inspectWorktree(ctx, target, row.path, tree, signal, ownerView)
      check(valid(), 'review_unavailable')
      const canClean = status.canClean && idle(target) && !merging.has(row.path)
      if (args.op === 'treeStatus') {
        const retest = !tree.decision && !!tree.integration &&
          (!verified(target) || tree.integration.verifiedHead !== status.head || !await inputsCurrent(tree, row.path, signal, room) ||
            (status.state !== 'included' && !status.canFastForward))
        check(valid(), 'review_unavailable')
        // Model results and automatic cleanup share this check. Keep local
        // paths and file summaries on the owner's task panel only.
        return { state: status.state, head: status.head, sourceDirty: status.sourceDirty, canClean, retest,
          ...(ownerView && status.state !== 'unavailable' && { path: redact(tree.path) }),
          ...(status.stats && { stats: status.stats }) }
      }
      check(canClean && args.head === status.head, 'clean_unavailable')
      merging.add(row.path)
      try {
        await cleanWorktree(ctx, target, row.path, tree, status.head, signal, () => valid() && idle(target) &&
          !ctx.agents.list?.().some(a => a !== target && ctx.workingDirectory.get(a.session) === tree.path))
        // An owner may already have landed the exact commits outside CoBot.
        ledger.saveWorktree(row, { ...tree, cleaned: true,
          ...(!tree.decision && status.head !== tree.baseCommit && { decision: 'merged' }) })
        return { cleaned: true }
      } catch {
        throw Error('clean_unavailable')
      } finally {
        merging.delete(row.path)
      }
    }
    check(!tree.decision && !merging.has(row.path), 'review_unavailable')
    if (args.op === 'discard') {
      check(!isLive(row))
      ledger.decideWorktree(row, { ...tree, decision: 'discarded' })
      return { decision: 'discarded' }
    }
    const target = await resolve(row.sessionId)
    const valid = () => !signal.aborted && current(row, target) && !ledger.worktree(row.sessionId)?.decision &&
      !ledger.worktree(row.sessionId)?.cleaned
    const ready = () => idle(target) && ledger.find(row.sessionId)?.status === 'complete' && !sourceBusy(row.path)
    check(valid())
    if (args.op === 'review') {
      const report = await reviewWorktree(ctx, target, row.path, tree, signal, undefined, ownerView)
      const stale = report.canMerge && (!await inputsCurrent(tree, row.path, signal, room) || !verified(target))
      check(valid())
      if (stale)
        return { ...report, canMerge: false, reason: 'retest', revision: '' }
      if (report.canMerge && sourceBusy(row.path))
        return { ...report, canMerge: false, reason: 'sourceBusy', revision: '' }
      return { ...report, canMerge: report.canMerge && ready() }
    }
    check(args.op === 'merge' && ready() && !merging.has(row.path), 'review_unavailable')
    check(verified(target), 'review_changed')
    const revision = field(args.revision)
    merging.add(row.path)
    try {
      const { mergedHead } = await reviewWorktree(ctx, target, row.path, tree, signal, {
        revision, valid: () => valid() && ready() && verified(target) && memory.writable(target.session),
        checkInputs: () => inputsCurrent(tree, row.path, signal, room),
      })
      state.write(() => {
        ledger.decideWorktree(row, { ...tree, decision: 'merged', mergedHead })
        for (const { sessionId, head } of tree.integration?.inputs ?? []) {
          const input = inputRow(sessionId, row.path)
          if (input && inRoom(input.row.taskId, room) && memory.projects.checkoutBase(input.tree.path)?.baseCommit === head)
            ledger.saveWorktree(input.row, { ...input.tree, decision: 'merged', mergedHead: head })
        }
      })
      return { decision: 'merged' }
    } finally {
      merging.delete(row.path)
    }
  }

  function objectivePrefix(isolated: boolean) {
    return 'Delegated by CoBot. Verify the result. Give a concise final answer in the user’s language with changes, checks and blockers.\n' +
      (isolated ? 'DSH already placed you in a dedicated Git worktree. Stay on this branch and in this checkout. Leave any requested edits as a local commit for review unless the user asked otherwise. Never push, change the source checkout, or merge back. If a commit is blocked, report it and keep the edits here.\n' : '')
  }
  const scopeRule = 'Choose how to achieve the requested outcome within the assigned scope. Respect project requirements, existing edits and host approvals. ' +
    'Run focused checks. Keep temporary test files outside the checkout and clean them up. ' +
    'If one approach fails, try viable alternatives within scope. Only return a question when the owner must decide. ' +
    'Explain the blocker in your final answer so CoBot can ask. Do not call ask_user_question here.\n'
  const originalRule = 'Leave edits in the original checkout uncommitted unless the owner requested a commit. Never push.\n'
  const outcomeGuide = 'Use relevant project guidance and tools that fit the current environment. Verify the outcome where the owner will use it. If only partly successful, explain the cause, what the workaround achieved and what remains unverified.\n'
  function objective(brief: string, isolated: boolean) {
    return objectivePrefix(isolated) + (isolated ? '' : originalRule + sharedCheckoutGuide + '\n') +
      scopeRule + outcomeGuide + deliveryGuide + '\n' + brief
  }
  const teamRule = 'Use the DSH Team board. Create independent tasks with team_task_create, coordinate subagents ' +
    'with distinct owners and write scopes, and record verified outcomes with team_task_update. ' +
    'Run the combined checks yourself. Report blocked or unavailable capabilities.\n'
  function branchRule(tree: Worktree) {
    return '\nDSH already checked out ' + JSON.stringify(tree.branch) + '. This is the only assigned branch. ' +
      'Do not create, switch or rename branches or worktrees, even if the brief suggests another name. ' +
      'For implementation, verify git status and report the local commit ID or why the work remains uncommitted.'
  }
  function checkBrief(brief: string) {
    // Reject explicit setup directions before reserving a session. A retry
    // with just the project work can reuse both the key and the budget.
    const conflict = brief.split(/[，,。.!?！？；;\n]/u).some(part => {
      const clause = part.trim()
      return /^(?:请)?(?:工作)?分支名(?:称)?\s*(?:用|为|设为|[:：=])\s*[`"'\w/-]/u.test(clause) ||
        /^(?:请)?(?:新建|创建|切换到)\s*(?:工作)?分支\s*[`"'\w/-]/u.test(clause) ||
        /^(?:please )?(?:create|switch to|check out) (?:a |the )?(?:new )?branch\s+[`"'\w/-]/iu.test(clause)
    })
    check(!changesCheckout(brief) && !conflict, 'worktree_branch_managed')
  }
  function visibleSession(row: Dispatch, available = eligibleWorkspaces()) {
    return permitted(row, available) && registry().get(row.workspace)?.sessionIds.includes(row.sessionId)
  }
  // Only resolve checkouts from the visible projects of this particular reply.
  // A path in model output cannot grant access to another assignment.
  function replyWorktrees(speaker: string, projects: { sessionId: string }[]) {
    return projects.flatMap(({ sessionId }) => {
      const tree = ledger.worktree(sessionId)
      if (!tree || tree.cleaned || tree.decision === 'discarded') return []
      const row = ledger.find(sessionId)
      if (!row || ledger.taskBot(row.taskId) !== speaker || !visibleSession(row) ||
        !location(sessionId, row.path, tree.path)) return []
      if (tree.managed && tree.managed.identity !== worktreeIdentity(row.path, tree)) return []
      return [tree.path]
    })
  }

  // Only the native workspace sidebar spans rooms. Conversation callers
  // use assignments/assignment below, scoped to the main assistant by default.
  function workspaceAssignments(sessionIds: string[], room?: string) {
    const rows = ledger.assignments(sessionIds)
    const result = { sessionIds: [] as string[], pending: [] as string[] }
    if (rows.length) {
      const available = eligibleWorkspaces()
      for (const row of rows) {
        if ((room !== undefined && !inRoom(row.taskId, room)) || !visibleSession(row, available)) continue
        if (row.messageId || row.goalId) result.sessionIds.push(row.sessionId)
        else if (creating.has(row.sessionId)) result.pending.push(row.sessionId)
      }
    }
    return result
  }

  // Read only the delivery identified by the ledger. The CoBot conversation
  // can describe several projects, and a project can have later human turns.
  async function workspaceAssignment(sessionId: string, room?: string) {
    const row = ledger.find(sessionId)
    if (!row || (room !== undefined && !inRoom(row.taskId, room)) || !(row.messageId || row.goalId) || !visibleSession(row)) return
    const session = ctx.agents.get(sessionId)?.session ?? await memory.history.session(sessionId)
    if (!session || session.id !== sessionId || session.header.parentSession || session.header.origin === 'subagent' ||
      (room !== undefined && !inRoom(row.taskId, room))) return
    const live = ctx.agents.get(sessionId)
    const events = session.snapshotEvents()
    const tree = ledger.worktree(sessionId)
    if (!sameCheckout(events, tree)) return
    if (live) {
      if (session !== live.session || !current(row, live)) return
    } else {
      // Recheck access after reading a cold log, without waking its agent.
      const latest = ledger.find(sessionId)
      const cwd = events.findLast(e => e.type === 'workspace-root/change')?.data.cwd ?? session.header.cwd
      if (!latest || latest.taskId !== row.taskId || !visibleSession(latest) || latest.messageId !== row.messageId ||
        latest.goalId !== row.goalId || !cwd || !location(sessionId, row.path, cwd)) return
    }
    // Opening a task must not create a memory binding or recover files.
    const project = memory.projects.inspect(row.path)
    if (!project || !('id' in project) || !memory.history.belongs(session, project.id ?? 'global')) return
    const global = memory.files.observedRanges('global')
    const local = project.id ? memory.files.observedRanges(project.id) : []
    if (!global || !local) return
    const masks = new Map([[row.path, global.concat(local)]])
    const visible = (event: HostEvent) => event.seq >= session.inheritedEventCount &&
      typeof event.surfaceOp !== 'object' && !event.sourceEventSeqs?.length &&
      event.data.source?.principal === undefined && !memory.hidden(sessionId, event.seq, row.path, masks)
    let text
    if (row.goalId) {
      // Goal creation precedes its first turn. A forgotten turn must also
      // hide the objective, even if the creation event itself is outside it.
      const created = events.find(e => e.type === 'goal/change' && e.data.operation === 'create' && e.data.goal?.id === row.goalId)
      const first = events.find(e => e.type === 'user/message' && e.data.source?.kind === 'goal' && e.data.source.goalId === row.goalId)
      if (!created || !visible(created) || (first && !visible(first))) return
      text = created.data.goal?.objective
    } else {
      const message = events.find(e => e.type === 'user/message' && e.data.id === row.messageId)
      if (!message || !visible(message)) return
      if (draftMessage(row, message)) return redact(messageText(message.data))
      if (message.data.source?.kind !== 'cobot' || message.data.source.taskId !== row.taskId) return
      text = messageText(message.data)
    }
    if (typeof text !== 'string') return
    if (text.startsWith(directAnswerGuide)) text = text.slice(directAnswerGuide.length)
    const prefix = objectivePrefix(!!tree)
    if (text.startsWith(prefix)) {
      text = text.slice(prefix.length)
      // Keep instructions from older dispatches out of the visible assignment.
      const oldScope = 'Work directly toward the requested outcome in the existing project. Respect its requirements and preserve existing edits. ' +
        'Start with focused checks. Expand the plan, involve others or broaden verification only when that would resolve a concrete risk or gap. ' +
        'Keep disposable verification files outside the checkout and clean up your own temporary files. ' +
        'When done, report where and how to use the result, the evidence and any unmet requirement. Distinguish optional improvements from blockers.\n'
      const oldChoice = 'For a user choice, return the options and your question in this turn’s final answer. The coordinating chat will ask the user and continue this session. Do not call ask_user_question here. Respect all host approval requirements.\n'
      for (const rule of [originalRule, sharedCheckoutGuide + '\n', replyStyle + '\n', oldScope, scopeRule, outcomeGuide, deliveryGuide + '\n', oldChoice, teamRule]) {
        if (text.startsWith(rule)) text = text.slice(rule.length)
      }
    }
    const suffix = tree && branchRule(tree)
    return redact(suffix && text.endsWith(suffix) ? text.slice(0, -suffix.length) : text).trim() || undefined
  }

  function createAssignment(taskId: string, text: string, images: ImageBlock[] = []) {
    const sdk = createRequire(ctx.get('profileContext').installAnchor)('@deepseek-ai/dsh-llm')
    return sdk.createUserMessage({ source: { kind: 'cobot', taskId }, content: [{ type: 'text', text }, ...images] })
  }

  // Integration is an assignment. A later owner request can use the
  // original commits without reopening or spending a closed task.
  async function integrate(agent: Agent, args: Args, valid: () => boolean, signal: AbortSignal, plan: Task, room = 'cobot',
    crew?: { name: string; role: string; automatic?: boolean }) {
    const { sessionIds, requireTests } = args
    check(requireTests === undefined || typeof requireTests === 'boolean', 'invalid_input')
    check(Array.isArray(sessionIds) && sessionIds.length >= 2 && sessionIds.length <= 12 &&
      new Set(sessionIds).size === sessionIds.length, 'invalid_input')
    const first = ledger.find(field(sessionIds[0]))
    check(first && inRoom(first.taskId, room) && permitted(first), 'task_unavailable')
    check(plan.id === first.taskId && (crew ? room !== 'cobot' : room === 'cobot'), 'task_unavailable')
    for (const id of sessionIds) {
      const row = ledger.find(field(id))
      check(row?.taskId === first.taskId && row.workspace === first.workspace && permitted(row), 'task_unavailable')
    }
    const source = ledger.task(first.taskId)
    if (crew) check(source.status === 'active' && !ledger.stopPoint(source.id), 'task_unavailable')
    const follow = !crew && source.status !== 'active' ? directUser(agent) : undefined
    check((source.status === 'active' || follow) && afterStop(agent, source), 'direct_request_required')
    if (source.status === 'cancelled') check(!ledger.projects(source.id).some(isLive), 'still_running')
    const currentSource = () => valid() && !signal.aborted && inRoom(source.id, room) && ledger.task(source.id).status === source.status &&
      !ledger.retention(source.id)?.archived && afterStop(agent, source) && (!follow || directUser(agent)?.seq === follow.seq)
    check(currentSource(), 'task_unavailable')
    const request = field(args.key)
    const language = !crew ? state.get('cobotLanguage', 'en') : args.language === 'zh' ? 'zh' : 'en'
    check(!merging.has(first.path), 'review_unavailable')
    merging.add(first.path)
    try {
      const inputs: NonNullable<Worktree['integration']>['inputs'] = []
      for (const id of sessionIds) {
        const { row, head } = await inputCommit(field(id), first.path, signal)
        check(row.taskId === first.taskId && row.workspace === first.workspace, 'review_changed')
        inputs.push({ sessionId: row.sessionId, head })
      }
      const same = activeDispatches(room).find(row => row.path === first.path &&
        ledger.worktree(row.sessionId)?.integration?.inputs.some(input => sessionIds.includes(input.sessionId)))
      if (same) throw Error('review_unavailable')
      check(currentSource(), 'task_unavailable')
      // The same sessions may have produced new commits since the last review.
      const key = digest(JSON.stringify([first.taskId, inputs, request, ...(follow ? [agent.id, follow.seq] : [])]))
      const owner = follow?.seq ?? plan.seq
      if (follow) check(directUser(agent)?.seq === follow.seq, 'direct_request_required')
      const task = !follow ? plan : ledger.start('user', owner, key, memory.settings().taskBudget,
        { session: agent.session, owner: follow, room, turn: currentTurn(agent)[0]?.seq })
      check(inRoom(task.id, room), 'task_unavailable')
      const title = args.title ?? (language === 'zh' ? '整合变更' : 'Combine changes')
      try {
        const { provider, model, reasoningEffort, team } = args
        return await delegate(agent, task, { key, workspace: first.workspace, brief: args.brief ?? title, title, worktree: true,
          provider, model, reasoningEffort, team },
          () => currentSource() && inputs.every(input => inputRow(input.sessionId, first.path)), signal,
          { integration: { inputs, requireTests }, language, owner: crew ? -1 : owner, userClick: !!crew, crew })
      } catch (error) {
        if (follow && ledger.projects(task.id).every(row => row.status === 'unsent')) ledger.closeTask(task.id, 'ended')
        throw error
      }
    } finally {
      merging.delete(first.path)
    }
  }

  function rememberTitle(target: Agent, brief: string, fallback: string) {
    const title = Array.from(brief.trim().split(/[\n。！？]/u)[0].replace(/\s+/gu, ' ')).slice(0, 56).join('')
      || fallback || 'CoBot'
    titles.set(target, title)
    return title
  }

  // Only the crew adapter supplies the scoped speaker and execution options.
  async function dispatch(agent: Agent, task: Task,
    { workspace, brief, key, language }: { workspace: string; brief?: string; key: string; language: string },
    valid: () => boolean, signal: AbortSignal,
    crew?: { name: string; role: string; worktree: boolean; team?: boolean; room: string; part?: CrewPart;
      automatic?: boolean; original?: OwnerRequest; dependsOn?: string; directAnswer?: boolean } & Partial<ModelRoute>) {
    check(valid() && !signal.aborted && task.source === 'user' && task.status === 'active' &&
      inRoom(task.id, crew?.room ?? 'cobot') && !ledger.stopPoint(task.id), 'task_unavailable')
    // A panel action does not own a chat message. Leave every real user
    // sequence available for a subsequent explicit continuation.
    return delegate(agent, task, { workspace, brief, key, title: crew?.part?.title, team: crew?.team, worktree: crew?.worktree,
      provider: crew?.provider, model: crew?.model, reasoningEffort: crew?.reasoningEffort, dependsOn: crew?.dependsOn }, valid, signal,
      { language, owner: -1, userClick: true, crew })
  }

  async function delegate(agent: Agent, task: Task, args: Args, valid: () => boolean,
    signal = new AbortController().signal,
    delivery?: {
      integration?: Worktree['integration']
      language: string
      owner: number
      userClick: boolean
      crew?: { name: string; role: string; part?: CrewPart; automatic?: boolean; original?: OwnerRequest; directAnswer?: boolean }
    }) {
    const w = eligibleWorkspaces().find(w => w.id === args.workspace && granted(task.id, w.id))
    check(w, 'workspace_unavailable')
    // A direct Bot assignment may use the entire owner message as its brief.
    const ownerMessage = delivery?.crew && !delivery.crew.automatic && !delivery.crew.part && !delivery.integration
    const direct = delivery?.userClick ? undefined : directUser(agent)
    const original = delivery ? delivery.crew?.original : directRequest(args, direct, w.id)
    if (!delivery && original) {
      const source = ledger.taskOrigin(task.id, agent.session)?.owner
      check(task.source === 'user' && direct && source?.seq === direct.seq && source.id === direct.data.id,
        'scoped_brief_required')
    }
    let brief = assignmentText(args.brief, original, ownerMessage ? 24000 : 16000)
    const receipt = delivery ? { owner: delivery.owner, language: delivery.language }
      : !direct && args.dependsOn && task.source === 'user' ? { owner: task.seq, language: state.get('cobotLanguage', 'en') }
      : direct && task.source === 'user' ? {
      owner: direct.seq,
      language: /[\u3400-\u9fff]/u.test(messageText(direct.data)) ? 'zh' : state.get('cobotLanguage', 'en'),
    } : undefined
    check(args.team === undefined || typeof args.team === 'boolean', 'invalid_input')
    const teams = ctx.get('agentTeams')
    if (args.team) {
      check(task.source === 'user' && (direct || delivery?.crew) && !args.snapshot, 'direct_request_required')
      check(teams?.setEnabled && teams.isEnabled, 'team_unavailable')
    }
    const goal = args.goal === true
    check(!goal || !original?.images?.length, 'images_require_message')
    if (goal) check(task.source === 'user' && task.seq === direct?.seq, 'direct_request_required')
    const rounds = goal ? Number(args.rounds ?? Math.min(task.remaining, 4)) : 1
    const key = digest(field(args.key))
    // Panel clicks have their own scoped receipts. The current chat turn
    // may be unrelated to the selected workspace.
    if (!delivery?.userClick) track(agent, w.path)
    check(args.worktree === undefined || typeof args.worktree === 'boolean', 'invalid_input')
    check(args.snapshot === undefined || typeof args.snapshot === 'boolean', 'invalid_input')
    if (args.worktree) checkBrief(brief)
    if (args.snapshot) check(args.worktree && direct && !args.dependsOn && !goal, 'direct_request_required')
    let parent
    if (args.dependsOn !== undefined) {
      check(args.worktree && !args.snapshot, 'invalid_input')
      const id = field(args.dependsOn)
      const prior = ledger.find(id)
      check(prior?.taskId === task.id && prior.workspace === w.id && prior.status === 'complete', 'dependency_not_ready')
      parent = await inputCommit(id, w.path, signal)
      check(valid(), 'revoked')
    }
    const worktrees = args.worktree && ctx.get('worktrees')
    if (args.worktree) check(worktrees?.create, 'worktree_unavailable')
    // A group assignment uses its accepting Bot, never the group or the
    // coordinator. Only new sessions pass here; continuing does not switch.
    const botId = ledger.taskBot(task.id)
    check(botId, 'task_unavailable')
    const policy = dispatchPolicy(state, botId)
    const provider = delivery?.crew ? undefined : agent.model?.current()?.provider
    let route: ModelRoute | undefined
    if (policy || args.provider !== undefined || args.model !== undefined || args.reasoningEffort !== undefined) {
      const choice = policy ? dispatchChoice(policy, args) : args
      route = await resolveExecution(ctx, choice, signal, provider)
      check(!signal.aborted && valid() && (!direct || directUser(agent)?.seq === direct.seq), 'revoked')
    }
    if (original?.images?.length) {
      const model = route ?? ctx.get('agentDefaultModel')?.currentSelection?.()
      if (model) check(await supportsImages(ctx, model, signal), 'model_image_unsupported')
      check(!signal.aborted && valid(), 'revoked')
    }
    const modelAllowed = () => {
      const latest = dispatchPolicy(state, botId)
      return !latest || !!route && allowedModel(latest, route)
    }
    check(modelAllowed(), 'model_unavailable')
    // Read and reserve the Git base together, after asynchronous model lookup.
    const base = args.worktree ? memory.projects.checkoutBase(w.path) : undefined
    if (args.worktree) check(base, 'worktree_requires_git_root')
    check(afterStop(agent, task), 'direct_request_required')
    check(base || !merging.has(w.path), 'review_unavailable')
    const autonomous = task.source === 'cobot' || delivery?.crew?.automatic || (!direct && !delivery?.userClick)
    const { row, fresh } = ledger.reserve(
      task.id,
      w.id,
      w.path,
      key,
      rounds,
      autonomous ? memory.settings().dailyBudget : undefined,
      creator,
      base && { ...base, ...(args.snapshot && { snapshot: true }), integration: delivery?.integration },
      delivery?.crew?.part
    )
    if (!fresh) return { sessionId: row.sessionId, status: row.status, ...checkout(row.sessionId) }
    const { sessionId } = row
    const ready = () =>
      valid() && ledger.active(row) && permitted(row) && (!goal || directUser(agent)?.seq === task.seq) &&
      (!(args.team || original) || !!delivery?.crew || directUser(agent)?.seq === direct?.seq) &&
      (!parent || !!inputRow(parent.row.sessionId, w.path))
    let issuing = false
    creating.add(sessionId)
    try {
      check((await w.status()) === 'ok' && ready())
      const create = () => controller().create({ workspaceId: w.id, sessionId })
      const result = botId !== 'cobot' && inRoom(task.id, botId)
        ? await createCrewSession(memory, sessionId, w, create) : await create()
      check(result?.sessionId === sessionId && ready())
      const target = await resolve(sessionId)
      check(ready() && current(row, target) && !target.session.snapshotEvents().some((e) => e.type === 'turn/start'))
      // Only the fresh session may change. The controller's selectModel also
      // writes the host default, so select directly on the target agent.
      if (route) selectExecution(target, route)
      if (args.team !== undefined && teams?.isEnabled && teams.isEnabled(target) !== args.team) {
        await teams.setEnabled(target, args.team, signal)
        check(ready() && teams.isEnabled(target) === args.team && current(row, target) &&
          !target.session.snapshotEvents().some(e => e.type === 'turn/start'))
      }
      if (base) {
        const pinned = ledger.reservation(row)?.base
        check(pinned)
        const from = parent?.head ?? pinned.baseCommit
        const { path, branch, baseCommit, repositoryRoot } = await worktrees.create(target, { from }, signal)
        check(ready() && repositoryRoot === w.path && baseCommit === from && branch &&
          ctx.workingDirectory.get(target.session) === path && memory.projects.linkedCheckout(w.path, path))
        const tree: Worktree = { ...pinned, path, branch,
          ...(parent && { dependsOn: [parent.tree.branch], parentHead: parent.head }) }
        const identity = !tree.snapshot && worktreeIdentity(w.path, tree)
        if (identity) tree.managed = { created: target.session.header.createdAt, identity }
        ledger.saveWorktree(row, tree)
        // DSH queues a workspace-root notice on nextStep when it enters a new
        // worktree. The checkout must still be pristine, before the first turn.
        const active = () => ready() && current(row, target) && target.status === 'idle' &&
          !target.inbox?.nextTurn.length && !target.session.snapshotEvents().some(e => e.type === 'turn/start') &&
          memory.writable(target.session)
        if (tree.snapshot) {
          tree.baseCommit = await prepareSnapshot(ctx, target, w.path, tree, signal, active)
          ledger.saveWorktree(row, tree)
          brief = 'Inspect only. This local snapshot includes eligible tracked text edits, not untracked files. ' +
            'Do not edit, commit or merge.\n' + brief
        }
        if (delivery?.integration) {
          const result = await prepareIntegration(ctx, target, w.path, tree, signal, active)
          brief = brief + '\n' + integrationBrief(tree, result.remaining, delivery.language)
        }
      }
      const proposed = typeof args.title === 'string' && args.title.trim() ? redact(args.title) : brief
      const title = rememberTitle(target, proposed, w.title)
      try {
        await controller().rename?.({ sessionId, title })
      } catch {
        // Some headless hosts have no session-title provider.
      }
      check(ready() && current(row, target) && !target.session.snapshotEvents().some((e) => e.type === 'turn/start'))
      check(modelAllowed(), 'model_unavailable')
      // The project's own provider supplies its memory. Never serialize the
      // CoBot transcript or the task's other workspaces into the target.
      if (delivery?.crew) {
        const { name, role } = delivery.crew
        const profile = JSON.stringify({ name: redact(name), role: redact(role) })
        brief = 'Use this public teammate profile only to identify your role. ' + profile + '\n' + brief
      }
      const text = (delivery?.crew?.directAnswer ? directAnswerGuide : '') +
        objective(args.team ? teamRule + brief : brief, !!base) + (base ? branchRule(ledger.worktree(sessionId)!) : '')
      const useGoal =
        goal &&
        goals()?.create &&
        goals()?.pause &&
        target.ctx?.tools?.getAll?.(target).some((tool) => tool.name === 'update_goal')
      if (useGoal) {
        ledger.issuing(row, creator, digest(text), receipt)
        issuing = true
        const goal = goals().create(target, { objective: text, maxGoalRounds: rounds })
        ledger.delivered(row, 'goal', goal.id, receipt)
      } else {
        const msg = createAssignment(task.id, text, original?.images)
        ledger.issuing(row, creator, digest(text), receipt, msg.id)
        issuing = true
        target.followup(msg)
        ledger.delivered(row, 'message', msg.id, receipt)
      }
      check((await ctx.get('sessions')?.flush?.(target.session)) !== false && ready())
      return { sessionId, status: ledger.find(sessionId)?.status, mode: useGoal ? 'goal' : 'single',
        ...route, ...(args.team !== undefined && { team: args.team }), ...checkout(sessionId) }
    } catch {
      if (issuing) ledger.update(row, 'uncertain', true)
      else ledger.unsent(row, creator)
      throw Error(issuing ? 'delivery_uncertain' : base ? 'worktree_not_sent' : 'not_sent')
    } finally {
      creating.delete(sessionId)
      if (issuing && (!ledger.active(row) || !permitted(row))) await stop(ledger.find(sessionId)!)
    }
  }

  function stateOf(agent: Agent, row: Dispatch) {
    const goal = row.goalId && goals()?.get(agent)
    if (goal && goal.id === row.goalId) {
      if (goal.phase !== 'active') return goal.phase as string
      if (goal.activation === 'disarmed') return 'resume_required'
      return 'running'
    }
    if (!row.messageId) return row.status
    const log = agent.session.snapshotEvents()
    const start = log.findIndex((e) => e.type === 'user/message' && e.data.id === row.messageId)
    const end = start >= 0 && log.slice(start).find((e) => e.type === 'turn/end')
    if (end) return end.data.reason?.kind === 'completed' ? 'complete' : 'failed'
    if (start >= 0 && agent.status === 'running') return 'running'
    return row.status
  }

  function readEvidence(reader: Agent, row: Dispatch, target: Agent, args: Args) {
    const { beforeSeq, evidenceSeq, evidenceRef, offset = 0 } = args
    const index = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
    check((beforeSeq === undefined || index(beforeSeq)) && index(offset), 'invalid_input')
    check(evidenceSeq === undefined ? evidenceRef === undefined && args.offset === undefined :
      index(evidenceSeq) && beforeSeq === undefined, 'invalid_input')
    const exact = evidenceSeq !== undefined
    const scope = memory.project(row.path)?.id
    const allowed = (e: HostEvent, batch: Map<string, Range[] | null>) =>
      !memory.hidden(target.id, e.seq, row.path, batch) &&
      !e.sourceEventSeqs?.some(seq => memory.hidden(target.id, seq, row.path, batch))
    const visible: HostEvent[] = []
    if (scope && memory.history.belongs(target.session, scope) && !memory.files.pending('global')) {
      const batch = new Map<string, Range[] | null>()
      for (const e of projectEvidence(row, target, ledger.worktree(row.sessionId))) {
        if ((exact && e.seq !== evidenceSeq) || (beforeSeq !== undefined && e.seq >= beforeSeq)) continue
        if (!allowed(e, batch)) continue
        visible.push(e)
        if (exact || visible.length > 6) break
      }
    }
    check(!exact || visible.length, 'evidence_unavailable')
    const page = visible.slice(0, 6).reverse()
    let nextOffset: number | undefined
    const evidence = page.map(e => {
      const text = redact(messageText(e.data.message))
      const ref = digest(JSON.stringify([scope, row.taskId, target.id, target.session.header.createdAt,
        e.seq, e.type, e.time, text]))
      check(evidenceRef === undefined || evidenceRef === ref, 'evidence_unavailable')
      // Mask the entire event before slicing. Cursors are UTF-16 positions.
      let start = exact ? offset : Math.max(0, text.length - 1500)
      if (!exact && /[\uDC00-\uDFFF]/u.test(text[start])) start++
      check(start <= text.length && !/[\uDC00-\uDFFF]/u.test(text[start]), 'invalid_input')
      let end = Math.min(start + 6000, text.length)
      if (end < text.length) {
        if (/[\uDC00-\uDFFF]/u.test(text[end])) end--
        nextOffset = end
      }
      return { seq: e.seq, type: e.type, text: text.slice(start, end), evidenceRef: ref,
        ...(!exact && start > 0 && { truncated: true }) }
    })
    if (scope && page.length) {
      const final = new Map<string, Range[] | null>()
      check(current(row, target) && memory.project(row.path)?.id === scope && !memory.files.pending('global') &&
        page.every(e => allowed(e, final)), 'evidence_unavailable')
      memory.trackSources?.(reader.id, scope, page.map(e => ({
        sessionId: target.id, taskId: row.taskId, project: scope, origin: 'cobot', start: e.seq, end: e.seq,
        time: e.time ?? target.session.header.createdAt,
      })), true)
    }
    return { evidence, ...(visible.length > 6 && { nextBeforeSeq: page[0].seq }),
      ...(nextOffset !== undefined && { nextOffset }) }
  }

  async function inspect(reader: Agent, row: Dispatch, args: Args, valid: () => boolean, resume?: { seq: number; rounds: number }) {
    check(permitted(row))
    const target = await resolve(row.sessionId)
    check(valid() && current(row, target))
    const service = goals()
    const live = row.goalId && service?.get(target)
    let goal = live?.id === row.goalId ? live : undefined
    if (resume) {
      check(goal && goal.phase !== 'complete', 'goal_unavailable')
      check(goal.phase !== 'active' || goal.activation === 'disarmed', 'already_running')
      const extra = goal.roundsStarted >= goal.maxGoalRounds ? resume.rounds : undefined
      const release = ledger.reserveResume(row, resume.seq, extra)
      const ref = { id: goal.id, revision: goal.revision }
      try {
        if (extra !== undefined) goal = service.edit(target, ref, { maxGoalRounds: goal.maxGoalRounds + extra })
        goal = service.resume(target, { id: goal.id, revision: goal.revision })
      } catch (error) {
        // After a successful edit the new cap is already paid for, even
        // if resume fails. Only refund a provably unchanged Goal.
        const current = service.get(target)
        if (current?.id === ref.id && current.revision === ref.revision) release()
        throw error
      }
      ledger.update(row, 'running')
    }
    return {
      sessionId: row.sessionId,
      ...checkout(row.sessionId),
      status: ledger.find(row.sessionId)?.status,
      ...readEvidence(reader, row, target, args),
      ...(goal && { roundsStarted: goal.roundsStarted, maxGoalRounds: goal.maxGoalRounds }),
      ...(goal?.blockedReason && { blockedReason: goal.blockedReason.code }),
    }
  }

  // Return only current Git metadata, never a patch or the session's prompts.
  // The caller resolves assignment titles from the authorized CoBot receipts.
  async function results(agent: Agent, task: Task, valid: () => boolean, signal: AbortSignal) {
    const item = visibleTask(task)
    check(item, 'task_unavailable')
    const policy = dispatchPolicy(state, 'cobot')
    const assignments = []
    const rows = new Map(ledger.projects(task.id).map(row => [row.sessionId, row]))
    for (const project of item.projects) {
      const { sessionId, worktree } = project
      const row = rows.get(sessionId)!
      track(agent, row.path)
      let git
      if (worktree && !worktree.cleaned && !isLive(row)) {
        const report = await projectAction({ op: 'treeStatus', sessionId }, signal).catch(() => undefined)
        git = report && 'state' in report ? report : { state: 'unavailable' }
        // The saved report belongs to the commit the worker saw. Only expose
        // it as current when the inputs, base and verification still match.
        const integration = worktree.integration
        if (!worktree.decision && integration && integrationReady(integration.outcome) &&
          (!report || !('retest' in report) || report.retest)) integration.outcome = 'unknown'
      }
      check(valid() && permitted(row), 'revoked')
      const status = resultStatus(row.status, row.resultSeq, worktree?.integration)
      assignments.push({ ...project, status, git, ...(policy && { execution: execution(row) }) })
    }
    check(assignments.every(p => permitted(ledger.find(p.sessionId)!)), 'revoked')
    return { ...item, projects: assignments }
  }

  async function continueProject(row: Dispatch, instruction: unknown, valid: () => boolean, owner?: number,
    options: { requireTests?: unknown; original?: OwnerRequest; bindPrivateRequest?: () => void } = {}) {
    const { requireTests, original, bindPrivateRequest } = options
    check(requireTests === undefined || typeof requireTests === 'boolean', 'invalid_input')
    const target = await resolve(row.sessionId)
    const model = target.model?.current()
    if (original?.images?.length && model)
      check(await supportsImages(ctx, model, memory.stop.signal), 'model_image_unsupported')
    const tree = ledger.worktree(row.sessionId)
    const events = target.session.snapshotEvents()
    if (owner === undefined) {
      // A private owner authorizes a retry by binding their new message in
      // the transaction below. A background follow-up cannot do so.
      check(bindPrivateRequest || projectIssue(memory, row, target) !== 'model_quota', 'model_quota')
      // Neither kind of Bot follow-up may inherit a later human conversation.
      check(sameCheckout(events, tree) && !events.some(e => e.type === 'user/message' && foreignInput(row, e.data)),
        'open_project_session')
    }
    check(current(row, target) && valid() && !merging.has(row.path), 'workspace_unavailable')
    if (tree) {
      check(!tree.decision && !tree.cleaned && !tree.snapshot, 'worktree_unavailable')
      check(memory.projects.checkoutBase(tree.path)?.baseBranch === tree.branch, 'worktree_branch_changed')
    } else {
      // Never redirect a missing worktree into the source directory or
      // resume over an intervening private conversation.
      check(!ledger.reservation(row)?.base && sameCheckout(events) &&
        !events.some(e => human(e) || e.data.source?.principal !== undefined), 'open_project_session')
    }
    check(idle(target), 'still_running')
    const brief = assignmentText(instruction, original)
    if (tree) checkBrief(brief)
    if (tree?.integration && requireTests) tree.integration.requireTests = true
    const msg = createAssignment(row.taskId, objective(tree?.integration
      ? brief + '\n' + integrationBrief(tree, [], state.get('cobotLanguage', 'en')) : brief, !!tree) + (tree ? branchRule(tree) : ''),
      original?.images)
    const queued = ledger.continueWork(row, owner, msg.id, memory.settings().dailyBudget, bindPrivateRequest)
    if (queued) {
      if (tree?.integration) ledger.saveVerification(row, tree)
      try {
        target.followup(msg)
        check(await ctx.get('sessions').flush(target.session))
      } catch {
        ledger.update(row, 'uncertain', true)
        throw Error('delivery_uncertain')
      }
    }
    return { sessionId: row.sessionId, status: ledger.find(row.sessionId)?.status }
  }

  async function manage(agent: Agent, args: Args, valid: () => boolean, signal?: AbortSignal) {
    if (args.action !== 'status') check(
      [args.beforeSeq, args.evidenceSeq, args.evidenceRef, args.offset].every(v => v === undefined), 'invalid_input')
    const owner = directUser(agent)
    const selected = taskWorkspace(owner?.data)
    if (selected && args.action === 'delegate') check(args.workspace === selected, 'workspace_unavailable')
    check(!selected || !['continue', 'resume', 'integrate'].includes(String(args.action)), 'new_session_required')
    if (args.action === 'list') {
      const available = workspaces().filter(w => !selected || w.id === selected)
      // Directory metadata isn't evidence of reading any workspace.
      const seq = agent.session.snapshotEvents().at(-1)?.seq ?? 0
      for (const w of available) ledger.track(agent.id, seq, w.path, false)
      const policy = dispatchPolicy(state, 'cobot')
      const provider = policy ? undefined : agent.model?.current()?.provider
      const models = (await listModels(ctx, provider)).filter(m => allowedModel(policy, m))
      return {
        tasks: tasks(),
        worktreeAvailable: !!ctx.get('worktrees')?.create,
        ...await executionCapabilities(ctx, signal, provider, models),
        workspaces: available.map(({ id, path, title }) => ({ id, path, title, ...(sourceBusy(path) && { sourceBusy: true }) })),
        plan: readPlan(),
      }
    }
    if (args.action === 'plan') {
      if (args.taskId !== undefined) check(inRoom(field(args.taskId), 'cobot'), 'task_unavailable')
      if (args.text === '') clearPlan()
      else {
        const text = redact(field(args.text, 4000))
        check(mainPlan(text) === text, 'task_unavailable')
        writeText(plan(), text)
      }
      return { saved: true }
    }
    if (args.action === 'start') {
      const turn = currentTurn(agent)[0]?.seq
      const seq = owner?.seq ?? turn
      check(seq !== undefined)
      const request = digest([agent.id, owner?.seq ?? 'autonomous', field(args.key)].join('/'))
      return visibleTask(ledger.start(owner ? 'user' : 'cobot', seq, request, memory.settings().taskBudget,
        { session: agent.session, owner, turn }))
    }
    const task = ledger.task(field(args.taskId))
    check(visibleTask(task), 'task_unavailable')
    if (args.action === 'cancel') {
      check(owner && valid(), 'direct_request_required')
      return cancel(task.id)
    }
    if (args.action === 'finish') {
      ledger.closeTask(task.id, 'ended')
      return visibleTask(ledger.task(task.id))
    }
    if (args.action === 'delegate') return delegate(agent, task, args, valid, signal)
    if (args.action === 'integrate') return integrate(agent, args, valid, signal ?? new AbortController().signal, task)
    check(args.action === 'status' || args.action === 'pause' || args.action === 'resume' ||
      args.action === 'continue' || args.action === 'stop')
    const row = ledger.find(field(args.sessionId))
    check(row && row.taskId === task.id && permitted(row))
    track(agent, row.path)
    if (args.action === 'status') return inspect(agent, row, args, valid)
    check(valid() && owner && task.source === 'user', 'direct_request_required')
    if (args.action === 'stop') return stopProject(row)
    if (args.action === 'pause') return pauseGoal(row.sessionId, () => valid() && directUser(agent)?.seq === owner.seq)
    check(afterStop(agent, task), 'direct_request_required')
    if (args.action === 'continue') {
      const authorized = () => {
        check(afterStop(agent, task) && owner.seq > task.seq && directUser(agent)?.seq === owner.seq, 'direct_request_required')
        return valid()
      }
      return continueProject(row, args.brief, authorized, owner.seq, {
        requireTests: args.requireTests, original: directRequest(args, owner, row.workspace),
      })
    }
    return inspect(agent, row, args, () => valid() && afterStop(agent, task) && directUser(agent)?.seq === owner.seq, {
      seq: owner.seq,
      rounds: Number(args.rounds ?? 1),
    })
  }

  // Do not start or refresh the main assistant when changing a Bot's grants.
  async function stopRevoked(botId: string) {
    for (const row of ledger.watching()) {
      if (isLive(row) && ledger.taskBot(row.taskId) === botId && !granted(row.taskId, row.workspace)) await stop(row)
    }
  }

  async function reconcile() {
    for (let row of ledger.watching()) {
      if (!isLive(row)) continue
      if (row.status === 'stopping' || !permitted(row) || !ledger.active(row)) {
        await stop(row)
        continue
      }
      try {
        const agent = await recover(row)
        if (!agent) continue
        row = ledger.find(row.sessionId)!
        if (!current(row, agent) || !ledger.active(row)) {
          await stop(row)
          continue
        }
        if (!isLive(row)) continue
        const live = await controller().state?.({ sessionId: agent.id }, AbortSignal.timeout(5000))
        if (!ledger.active(row) || !permitted(row) || ledger.find(row.sessionId)?.status !== row.status) continue
        const inputs = live?.pendingInput
        const status = inputs?.length ? 'waiting' : stateOf(agent, row)
        const approval = inputs?.length === 1 && inputs[0] === 'approval' ? pendingApproval(agent) : undefined
        ledger.update(
          row,
          status,
          ['complete', 'blocked', 'failed', 'paused', 'resume_required', 'waiting'].includes(status),
          approval
        )
      } catch {
        /* A detached host will be reconciled at the next check. */
      }
    }
  }
  function onEvent(agent: Agent, event: HostEvent) {
    const row = ledger.find(agent.id)
    if (row?.status === 'complete' && (event.type === 'turn/start' || event.type === 'turn/end')) {
      const tree = ledger.worktree(agent.id)
      if (!tree?.integration || tree.decision || tree.cleaned || !current(row, agent)) return
      const base = event.type === 'turn/end' && memory.projects.checkoutBase(tree.path)
      const verdict = base && base.baseBranch === tree.branch
        ? integrationVerdict(agent.session.snapshotEvents(), base.baseCommit, undefined,
          seq => memory.hidden(agent.id, seq, row.path), tree.integration.requireTests)
        : { outcome: 'unknown' as const }
      ledger.saveVerification(row, tree, verdict)
      return
    }
    if (!row || (!row.goalId && !row.messageId) || !isLive(row) ||
      !ledger.active(row) || !permitted(row)) return
    if (event.type === 'request/header' && event.data.header?.config) {
      // Keep only the public choices, never the header, prompts or adapter options.
      const { provider, model, reasoningEffort } = event.data.header.config
      if (!provider || !model) return
      const team = ctx.get('agentTeams')?.isEnabled?.(agent)
      const key = 'cobotExecution:' + row.sessionId
      const previous = state.get<Execution | undefined>(key, undefined)
      if (previous?.provider === provider && previous.model === model &&
        previous.reasoningEffort === reasoningEffort && previous.team === team) return
      const input = currentTurn(agent).findLast(e => e.type === 'user/message' &&
        (e.data.source?.principal !== undefined || ['user', 'schedule', 'cobot', 'goal'].includes(e.data.source?.kind ?? '')))
      if (!input || input.data.source?.principal !== undefined || !assignmentInput(row, input)) return
      state.set(key, { provider, model, reasoningEffort, team } satisfies Execution)
      return true
    }
    if (event.type === 'turn/start') ledger.update(row, 'running')
    if (event.type === 'turn/end') {
      const status = stateOf(agent, row)
      ledger.update(row, status, status !== 'running')
    }
  }

  return {
    manage,
    sourceBusy,
    updating: (path: string) => merging.has(path),
    execution,
    workspaces,
    workspacesFor,
    eligibleWorkspaces,
    granted,
    project,
    replyWorktrees,
    workspaceAssignments,
    workspaceAssignment,
    assignments: (sessionIds: string[], room = 'cobot') => workspaceAssignments(sessionIds, room),
    assignment: (sessionId: string, room = 'cobot') => workspaceAssignment(sessionId, room),
    location,
    current,
    creating,
    track,
    scopes,
    read,
    readWorkspace,
    allowed,
    permitted,
    removable,
    activeDispatches,
    approvalCurrent,
    hasFollowUp,
    planned,
    tasks,
    visibleTask,
    results,
    resolve,
    pauseGoal,
    resumeGoal,
    cancel,
    projectAction,
    reclaim,
    integrate,
    continueProject,
    rememberTitle,
    dispatch,
    reconcile,
    stopRevoked,
    onEvent,
    clearPlan,
    roots: () => workspaces().map((w) => w.path),
  }
}
