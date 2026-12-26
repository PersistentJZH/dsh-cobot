import { randomUUID } from 'node:crypto'
import type { CoBot } from '../cobot.ts'
import { compact, taskStatus } from '../cobot-compact.ts'
import { check } from './contracts.ts'
import type { permissions } from './scopes.ts'
import type { Topic } from './topics.ts'

type Frame = ReturnType<CoBot['mobile']['frame']>
type Snapshot = ReturnType<CoBot['mobile']['snapshot']>
type SessionRow = Awaited<ReturnType<CoBot['mobile']['sessions']>>[number]
type SessionPage = Awaited<ReturnType<CoBot['mobile']['session']>>
type RoomPage = Awaited<ReturnType<CoBot['mobile']['room']>>
type MobileTask = {
  id: string; room?: string; title?: string; status: string; phase?: string; stage?: string; archived?: boolean
  summary?: string; updated?: number; canCancel?: boolean; linkedWorkspaces?: string[]
  projects: { workspace: string; status: string; title?: string; workspaceTitle?: string }[]
}

// Redact whole drafts, including any newly completed credential, before
// comparing prefixes. Never copy host objects or raw session identifiers.
function text(body: string, limit = 8000, tail = false) {
  const clean = body.replace(/(?:^|[\s(`"'（“：])(?:file:\/\/|[a-z]:[\\/]|~?\/)[^\s]+/giu, ' …')
  return compact(clean, limit, tail)
}

// Only the conversation the user opens is read. Do not send tool events,
// source metadata or host identifiers with the text.
export function sessionPage(page: SessionPage, control: boolean) {
  const messages = page.messages.slice(-24).flatMap(({ role, text: body, at }) =>
    role === 'user' || role === 'assistant' ? [{ role, text: text(body),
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
  private tasks = new Map<string, { id: string; room?: string; archived?: boolean }>()
  private rooms = new Map<string, string>()
  private workspaces = new Map<string, string>()
  private sessions = new Map<string, { project: string; id: string; key: string }>()

  project(workspaceId: string) {
    const project = this.workspaces.get(workspaceId)
    check(project, 409, 'conflict')
    return project
  }

  // Keep handles stable across refreshes but never across a remount, a
  // different device, or re-use of the same host id for a new session.
  sessionList(project: string, rows: SessionRow[]) {
    const previous = new Map<string, string>()
    for (const [token, prior] of this.sessions) {
      if (prior.project !== project) continue
      previous.set(JSON.stringify([prior.id, prior.key]), token)
      this.sessions.delete(token)
    }
    const sessions = rows.slice(0, 128).map(({ id, key, title, running, at }) => {
      const token = previous.get(JSON.stringify([id, key])) ?? randomUUID()
      this.sessions.set(token, { project, id, key })
      return { id: token, title: text(title, 160), running, ...(at && Number.isFinite(at) && at > 0 && { at }) }
    })
    while (this.sessions.size > 512) this.sessions.delete(this.sessions.keys().next().value!)
    return { sessions }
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
    const messages = page.messages.slice(-48).map(({ sender, text: body, at, taskId }) => ({
      role: sender === 'user' ? 'user' : 'assistant', text: text(body),
      ...(sender !== 'user' && { senderId: sender === 'cobot' ? sender : this.rooms.get(sender) }),
      ...(taskId && { taskId: tasks.get(taskId) }),
      ...(Number.isFinite(at) && at > 0 && { at }),
    }))
    return { messages, running: !!page.running }
  }

  previous(cursor?: string) {
    if (cursor && cursor === this.cursor && performance.now() - this.snapshotAt < 7500) return this.frame
  }

  update(cursor: string | undefined, current: Frame, read: () => Snapshot, access: ReturnType<typeof permissions>) {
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
    this.workspaces.clear()
    const workspaces = data.projects?.map(({ name, workspace, project }) => {
      const id = previousWorkspaces.get(project) ?? randomUUID()
      this.workspaces.set(id, project)
      projects.set(project, id)
      byWorkspace.set(workspace, id)
      return { id, name }
    })
    for (const [token, target] of this.sessions) if (!projects.has(target.project)) this.sessions.delete(token)
    function context(topic?: Topic) {
      if (!topic) return
      if (!topic.project) return { threadId: topic.threadId }
      const workspaceId = projects.get(topic.project)
      if (workspaceId) return { threadId: topic.threadId, workspaceId }
    }
    const active = context(current.topic)
    const messages = !access.cobot ? [] : data.messages.flatMap(({ role, text: body, at, topic }) =>
      role === 'user' || role === 'assistant' ? [{ role, text: text(body), ...context(topic),
        ...(Number.isFinite(at) && at > 0 && { at }) }] : [])
    const directory = access.crew && 'rooms' in data ? data.rooms : undefined
    const available = new Set(directory?.map(room => room.id))
    for (const room of this.rooms.keys()) if (!available.has(room)) this.rooms.delete(room)
    for (const room of available) this.roomId(room)
    const rooms = directory?.map(({ id, type, name, avatar, members, role, pinned, workspaceIds, preview, at, running }) => ({
      id: this.rooms.get(id), type, name: text(name, 64), avatar, running, pinned,
      members: members?.flatMap(member => member === 'cobot' ? [member] : this.rooms.get(member) ?? []),
      ...(workspaces && { workspaceIds: workspaceIds?.flatMap(project => projects.get(project) ?? []) }),
      ...(role && { role: text(role, 120) }), ...(preview && { preview: text(preview, 160) }),
      ...(at && Number.isFinite(at) && at > 0 && { at }),
    }))
    const previousIds = new Map([...this.tasks].map(([key, task]) => [task.id, key]))
    this.tasks.clear()
    const tasks = data.tasks.flatMap((task: MobileTask) => {
      const room = task.room !== 'cobot' ? task.room : undefined
      const roomId = room && this.rooms.get(room)
      if (room && !roomId) return []
      const id = previousIds.get(task.id) ?? randomUUID()
      this.tasks.set(id, { id: task.id, room, archived: task.archived })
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
      return { id, title, status: task.stage === 'proposed' ? 'waiting' : taskStatus(task),
        cancellable: access.cancelTask && !room && !task.archived && !!task.canCancel,
        ...(roomId && { roomId }), ...(task.stage && { stage: task.stage }),
        ...(task.phase && { phase: task.phase }), ...(task.archived && { archived: true }),
        ...(workspaces && { workspaceIds, workspaceStatuses }),
        ...(task.summary && { summary: text(task.summary, 520) }),
        ...(task.updated && { updatedAt: task.updated }) }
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
