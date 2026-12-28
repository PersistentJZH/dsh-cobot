import { randomUUID } from 'node:crypto'
import type { CoBot } from '../cobot.ts'
import { compact, taskStatus } from '../cobot-compact.ts'
import { progressTool } from '../cobot-progress.ts'
import { check } from './contracts.ts'
import type { permissions } from './scopes.ts'
import { mobileTool } from './steps.ts'
import type { Topic } from './topics.ts'

type Frame = ReturnType<CoBot['mobile']['frame']>
type Snapshot = ReturnType<CoBot['mobile']['snapshot']>
type SessionRow = Awaited<ReturnType<CoBot['mobile']['sessions']>>['rows'][number]
type SessionPage = Awaited<ReturnType<CoBot['mobile']['session']>>
type RoomPage = Awaited<ReturnType<CoBot['mobile']['room']>>
type MobileTask = {
  id: string; room?: string; title?: string; status: string; phase?: string; stage?: string; archived?: boolean
  summary?: string; updated?: number; canCancel?: boolean; canReference?: boolean; linkedWorkspaces?: string[]
  projects: { workspace: string; status: string; title?: string; workspaceTitle?: string }[]
}

type Activity = { steps?: { name: string; status: string; detail?: string }[]; stepCount?: number }
type MessageInfo = Activity & { taskId?: string; referenceTaskId?: string }

// A fixed label and outcome are sufficient to render a call. Never include
// arguments, output, event offsets, tool IDs or pointers into the host.
function activity({ steps, stepCount = 0 }: Activity) {
  if (!steps?.length) return {}
  const count = Number.isSafeInteger(stepCount) && stepCount > steps.length ? stepCount : steps.length
  const list = steps.slice(-50).map(({ name, status, detail }) => {
    const tool = progressTool(name, detail)
    if (tool.name === 'other' && name !== 'other') {
      const project = mobileTool(name)
      if (project.name !== 'other') return { ...project, status: outcome(status) }
    }
    const kind = name === 'cobot_workspace' && (detail === 'file' || detail === 'directory') ? detail : tool.action
    return { name: tool.name, status: outcome(status), ...(kind && { detail: kind }) }
  })
  return { steps: list, ...(count > list.length && { stepCount: count }) }
}

function outcome(status: string) {
  if (status === 'running' || status === 'waiting' || status === 'failed' || status === 'complete') return status
  return status === 'done' ? 'complete' : 'ended'
}

function links(message: MessageInfo, tasks: Map<string, string>) {
  const taskId = message.taskId && tasks.get(message.taskId)
  const referenceTaskId = message.referenceTaskId && tasks.get(message.referenceTaskId)
  return { ...(taskId && { taskId }), ...(referenceTaskId && { referenceTaskId }), ...activity(message) }
}

// Redact whole drafts, including any newly completed credential, before
// comparing prefixes. Never copy host objects or raw session identifiers.
function text(body: string, limit = 8000, tail = false) {
  const clean = body.replace(/(?:^|[\s(`"'（“：])(?:file:\/\/|[a-z]:[\\/]|~?\/)[^\s]+/giu, ' …')
  return compact(clean, limit, tail)
}

// Only the conversation the user opens is read. Project fixed tool labels
// and outcomes, never journal events, source metadata or host identifiers.
export function sessionPage(page: SessionPage, control: boolean) {
  const messages = page.messages.slice(-24).flatMap(({ role, text: body, at, steps, stepCount }) =>
    role === 'user' || role === 'assistant' ? [{ role, text: text(body),
      ...(steps?.length && { steps: steps.map(step => ({ ...mobileTool(step.name), status: outcome(step.status) })) }),
      ...(steps?.length && stepCount && stepCount > steps.length && { stepCount }),
      ...(at && Number.isFinite(at) && at > 0 && { at }) }] : [])
  return { messages, running: page.running, writable: control && page.writable,
    title: text(page.title, 160), draft: text(page.draft ?? '', 8000, true) }
}

// One bounded cursor and target map per device. Only a full snapshot
// changes action targets. A missing or stale cursor always gets a snapshot.
export class Projection {
  private cursor?: string
  private frame?: Frame
  private snapshotAt = 0
  private reply?: string
  private tasks = new Map<string, { id: string; room?: string; archived?: boolean; canReference: boolean; workspaceIds: string[] }>()
  private rooms = new Map<string, string>()
  private workspaces = new Map<string, string>()
  private sessions = new Map<string, { project: string; id: string; key: string; since?: number; readOnly?: boolean }>()
  private sessionPages = new Map<string, { token: string; start: string }>()
  private activity = new Map<string, { revision: number; marker: string }>()

  project(workspaceId: string) {
    const project = this.workspaces.get(workspaceId)
    check(project, 409, 'conflict')
    return project
  }

  sessionStart(project: string, cursor?: string) {
    if (!cursor) return
    const page = this.sessionPages.get(project)
    check(page?.token === cursor, 409, 'conflict')
    return page.start
  }

  // Keep handles stable across refreshes but never across a remount, a
  // different device, or re-use of the same host id for a new session.
  sessionList(project: string, rows: SessionRow[], start?: string, next?: string) {
    const previous = new Map<string, { token: string; since?: number }>()
    for (const [token, prior] of this.sessions) {
      if (prior.project !== project) continue
      previous.set(JSON.stringify([prior.id, prior.key]), { token, since: prior.since })
      if (!start) this.sessions.delete(token)
    }
    const sessions = rows.map(({ id, key, title, running, at, since: baseline, readOnly, archived, worktree }) => {
      const prior = previous.get(JSON.stringify([id, key]))
      const token = prior?.token ?? randomUUID()
      const since = prior?.since ?? baseline
      this.sessions.set(token, { project, id, key, ...(readOnly && { readOnly }), ...(since !== undefined && { since }) })
      return { id: token, title: text(title, 160), running, ...(at && Number.isFinite(at) && at > 0 && { at }),
        ...(readOnly && { readOnly: true, source: 'cobot' as const, ...(archived && { archived }), ...(worktree && { worktree }) }) }
    })
    while (this.sessions.size > 512) this.sessions.delete(this.sessions.keys().next().value!)
    if (next) {
      const token = randomUUID()
      this.sessionPages.set(project, { token, start: next })
      return { sessions, next: token }
    }
    this.sessionPages.delete(project)
    return { sessions }
  }

  sessionTargets() {
    return this.sessions.values()
  }

  sessionTarget(workspaceId: string, sessionId: string) {
    const target = this.sessions.get(sessionId)
    check(target && target.project === this.project(workspaceId), 409, 'conflict')
    return target
  }

  topic(context: { workspaceId?: string; threadId: string }): Topic {
    const { workspaceId, threadId } = context
    if (!workspaceId) return { threadId }
    return { project: this.project(workspaceId), threadId }
  }

  target(replyId: string) {
    return this.reply === replyId ? this.frame?.owner : undefined
  }

  task(taskId: string, room?: string) {
    const task = this.tasks.get(taskId)
    if (task && !task.archived && task.room === room) return task.id
  }

  reference(taskId: string, room?: string, workspaceId?: string) {
    const task = this.tasks.get(taskId)
    check(task?.canReference && task.room === room && (!workspaceId || task.workspaceIds.includes(workspaceId)), 409, 'conflict')
    return task.id
  }

  // A create receipt may arrive before or after the directory refresh.
  roomId(room: string) {
    const id = this.rooms.get(room) ?? randomUUID()
    this.rooms.set(room, id)
    return id
  }

  room(roomId: string) {
    for (const [room, id] of this.rooms) if (id === roomId) return room
    check(false, 409, 'conflict')
  }

  roomPage(room: string, page: RoomPage) {
    const tasks = new Map<string, string>()
    for (const [id, task] of this.tasks) if (task.room === room) tasks.set(task.id, id)
    // Budget parallel task histories separately from chat. Prefer the latest
    // messages, preserving the order within each project and across projects.
    let remaining = 2048
    const messages = page.messages.slice(-24).reverse().map(message => {
      const { sender, text: body, at } = message
      const info = links(message, tasks)
      const projectSteps = info.taskId && message.projectSteps?.slice(0, 16).flatMap(project => {
        if (!remaining || !project.steps.length) return []
        const steps = project.steps.slice(-Math.min(128, remaining)).map(({ tool, state }) =>
          ({ ...mobileTool(tool), status: outcome(state) }))
        remaining -= steps.length
        return [{ steps, status: project.status, ...(project.title && { title: text(project.title, 80) }),
          ...(project.steps.length > steps.length && { stepCount: project.steps.length }) }]
      })
      return { role: sender === 'user' ? 'user' : 'assistant', text: text(body), ...info,
        ...(projectSteps?.length && { projectSteps }),
        ...(sender !== 'user' && { senderId: sender === 'cobot' ? sender : this.rooms.get(sender) }),
        ...(Number.isFinite(at) && at > 0 && { at }) }
    }).reverse()
    return { messages, running: !!page.running }
  }

  previous(cursor?: string) {
    if (cursor && cursor === this.cursor && performance.now() - this.snapshotAt < 7500) return this.frame
  }

  update(cursor: string | undefined, current: Frame, read: () => Snapshot & { activity?: Map<string, number> },
    access: ReturnType<typeof permissions>) {
    const previous = this.previous(cursor)
    if (!access.cobot) current = { ...current, owner: undefined, topic: undefined, draft: '', key: undefined }
    const draft = text(current.draft, 8000, true)
    const next = randomUUID()
    if (previous && previous.seq === current.seq && previous.owner === current.owner && previous.appearance === current.appearance &&
      previous.key === current.key && draft.startsWith(previous.draft)) {
      this.cursor = next
      this.frame = { ...current, draft }
      return { cursor: next, append: draft.slice(previous.draft.length) }
    }

    const data = read()
    const previousWorkspaces = new Map([...this.workspaces].map(([id, key]) => [key, id]))
    const projects = new Map<string, string>()
    const byWorkspace = new Map<string, string>()
    const activity = new Map<string, { revision: number; marker: string }>()
    this.workspaces.clear()
    const workspaces = data.projects?.map(({ name, workspace, project }) => {
      const id = previousWorkspaces.get(project) ?? randomUUID()
      this.workspaces.set(id, project)
      projects.set(project, id)
      byWorkspace.set(workspace, id)
      // Never expose a global sequence, a session key or another device's signal.
      const revision = data.activity?.get(project)
      if (!revision) return { id, name }
      const prior = this.activity.get(project)
      const marker = prior?.revision === revision ? prior.marker : randomUUID()
      activity.set(project, { revision, marker })
      return { id, name, activity: marker }
    })
    this.activity = activity
    for (const [token, target] of this.sessions) if (!projects.has(target.project)) this.sessions.delete(token)
    for (const project of this.sessionPages.keys()) if (!projects.has(project)) this.sessionPages.delete(project)
    function context(topic?: Topic) {
      if (!topic) return
      if (!topic.project) return { threadId: topic.threadId }
      const workspaceId = projects.get(topic.project)
      if (workspaceId) return { threadId: topic.threadId, workspaceId }
    }
    const active = context(current.topic)
    const directory = access.crew && 'rooms' in data ? data.rooms : undefined
    const available = new Set(directory?.map(room => room.id))
    const direct = new Set(directory?.filter(room => room.type === 'direct').map(room => room.id))
    for (const room of this.rooms.keys()) if (!available.has(room)) this.rooms.delete(room)
    for (const room of available) this.roomId(room)
    const rooms = directory?.map(({ id, type, name, avatar, members, role, pinned, workspaceIds, preview, previewRole, at, running }) => ({
      id: this.rooms.get(id), type, name: text(name, 64), avatar, running, pinned,
      members: members?.flatMap(member => member === 'cobot' ? [member] : this.rooms.get(member) ?? []),
      ...(workspaces && { workspaceIds: workspaceIds?.flatMap(project => projects.get(project) ?? []) }),
      ...(role && { role: text(role, 120) }), ...(preview && { preview: text(preview, 160) }),
      ...(previewRole && { previewRole }),
      ...(at && Number.isFinite(at) && at > 0 && { at }),
    }))
    const key = (id: string, room?: string) => JSON.stringify([room, id])
    const previousIds = new Map([...this.tasks].map(([token, task]) => [key(task.id, task.room), token]))
    const main = new Map<string, string>()
    this.tasks.clear()
    const tasks = data.tasks.flatMap((task: MobileTask) => {
      const room = task.room !== 'cobot' ? task.room : undefined
      const roomId = room && this.rooms.get(room)
      if (room && !roomId) return []
      const id = previousIds.get(key(task.id, room)) ?? randomUUID()
      if (!room) main.set(task.id, id)
      const first = task.projects[0]
      const label = first?.title && first.title !== first.workspace &&
        (!('workspaceTitle' in first) || first.title !== first.workspaceTitle) ? first.title : undefined
      const title = text(task.title || label || 'CoBot', 160)
      const byProject = new Map<string, { status: string }[]>()
      for (const row of task.projects) {
        const workspaceId = byWorkspace.get(row.workspace)
        if (!workspaceId) continue
        const children = byProject.get(workspaceId) ?? []
        children.push(row)
        byProject.set(workspaceId, children)
      }
      // A shared task appears once in the global center. In each workspace
      // use only its own dispatches, including parallel worktrees.
      const workspaceStatuses = Object.fromEntries([...byProject].map(([workspaceId, projects]) =>
        [workspaceId, taskStatus({ status: 'active', projects })]))
      const workspaceIds = [...byProject.keys()]
      for (const key of task.linkedWorkspaces ?? []) {
        const handle = byWorkspace.get(key)
        if (handle && !byProject.has(handle)) workspaceIds.push(handle)
      }
      const canReference = access.sendCoBot && !task.archived &&
        (room ? direct.has(room) && task.canReference !== false : task.canReference === true)
      this.tasks.set(id, { id: task.id, room, archived: task.archived, canReference, workspaceIds })
      return { id, title, canReference, status: task.stage === 'proposed' ? 'waiting' : taskStatus(task),
        cancellable: access.cancelTask && !room && !task.archived && !!task.canCancel,
        ...(roomId && { roomId }), ...(task.stage && { stage: task.stage }),
        ...(task.phase && { phase: task.phase }), ...(task.archived && { archived: true }),
        ...(workspaces && { workspaceIds, workspaceStatuses }),
        ...(task.summary && { summary: text(task.summary, 520) }),
        ...(task.updated && { updatedAt: task.updated }) }
    })
    const messages = !access.cobot ? [] : data.messages.slice(-24).flatMap(message => {
      const { role, text: body, at, topic } = message
      return role === 'user' || role === 'assistant' ? [{ role, text: text(body), ...context(topic), ...links(message, main),
        ...(Number.isFinite(at) && at > 0 && { at }) }] : []
    })
    this.cursor = next
    this.snapshotAt = performance.now()
    if (this.frame?.owner !== current.owner) this.reply = current.owner === undefined ? undefined : randomUUID()
    this.frame = { ...current, draft }
    return { cursor: next, messages, tasks, draft, running: current.owner !== undefined, ...(rooms && { rooms }),
      replyId: access.cancelReply ? this.reply : undefined,
      ...(workspaces && { workspaces }), ...(active && { activeWorkspaceId: active.workspaceId, activeThreadId: active.threadId }) }
  }
}
