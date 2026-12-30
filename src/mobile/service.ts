import type { CoBot } from '../cobot.ts'
import type { ProjectMemory } from '../service.ts'
import { check, type Binding, type Operation, type Outcome, type Write } from './contracts.ts'
import { Limit, type Device } from './devices.ts'
import { Projection, sessionPage } from './projection.ts'
import { mobileAvatar } from './avatar.ts'
import { checkSelection, checkWrite, permissions } from './scopes.ts'

type Grant = Pick<Device, 'role' | 'shareWorkspaces' | 'shareSessions' | 'shareStats' | 'scopes'>

export class MobileService {
  private readonly api: CoBot['mobile']
  private readonly current: () => boolean
  private readonly projections = new WeakMap<object, Projection>()
  private readonly sessionReads = new WeakMap<object, { limit: Limit; active: number }>()

  private readonly memory: ProjectMemory

  constructor(cobot: CoBot, memory: ProjectMemory) {
    this.memory = memory
    this.api = cobot.mobile
    this.current = () => memory.cobot === cobot && !memory.stop.signal.aborted
  }

  running() {
    try { return this.current() && this.api.running() }
    catch { return false }
  }

  binding(): Binding | undefined {
    try {
      if (this.current()) return this.api.binding()
    } catch {
      // A missing policy, unreadable privacy ledger or unmounted agent
      // cannot establish continuity with a previously approved binding.
    }
  }

  // Called only by the local desktop. No paths or host session IDs are
  // needed by its grant picker. Listing sessions must not activate them.
  async choices(project?: string, extendedSessions = false) {
    const binding = this.binding()
    check(binding, 409, 'conflict')
    const projects = this.api.projects().map(({ project, name }) => ({ id: project, name }))
    if (project === undefined) return { projects }
    check(projects.some(p => p.id === project), 409, 'conflict')
    const { rows } = await this.api.sessions(project, extendedSessions)
    check(this.binding()?.version === binding.version, 409, 'conflict')
    return { projects, sessions: rows.map(({ key, title, readOnly, source, archived, worktree }) =>
      ({ id: key, title, ...(readOnly && { readOnly, source, archived, worktree }) })) }
  }

  async view(input: { cursor?: string; wait?: boolean }, guard: () => void, signal: AbortSignal, device: Grant) {
    signal.throwIfAborted()
    guard()
    const projection = this.projections.get(device) ?? new Projection()
    this.projections.set(device, projection)
    const previous = projection.previous(input.cursor)
    if (previous && input.wait) {
      await this.api.wait(previous.revision, previous.seq, signal)
      signal.throwIfAborted()
      guard()
    }
    const access = permissions(device)
    const page = projection.update(input.cursor, this.api.frame(access.cobot, access.crew), () => {
      if (access.sendCoBot && !this.api.canSend?.(access.fullAccess)) access.sendCoBot = false
      const snapshot = this.api.snapshot(device.shareWorkspaces === true, access.cobot, device.scopes?.projects, access.crew)
      const activity = device.shareWorkspaces && device.shareSessions
        ? this.api.sessionActivity?.(projection.sessionTargets(), device.scopes) : undefined
      return { ...snapshot, activity }
    }, access)
    if (!('messages' in page)) return page
    return { ...page, ...(access.cobot && { avatar: mobileAvatar(this.memory) }), permissions: access,
      ...(access.cobot && device.shareStats === true && { stats: this.api.stats() }),
      ...(device.shareWorkspaces && device.shareSessions && { sessionsEnabled: true }) }
  }

  private sessionProjection(device: Grant, crew = false) {
    check(crew ? permissions(device).crew : device.shareWorkspaces && device.shareSessions, 403, 'forbidden')
    const projection = this.projections.get(device)
    check(projection, 409, 'conflict')
    return projection
  }

  async readSession(input: Extract<Operation, { action: 'sessions' | 'session' | 'room' }>, guard: () => void,
    signal: AbortSignal, device: Grant) {
    const verify = () => { signal.throwIfAborted(); guard() }
    verify()
    const projection = this.sessionProjection(device, input.action === 'room')
    const reads = this.sessionReads.get(device) ?? { limit: new Limit(), active: 0 }
    this.sessionReads.set(device, reads)
    reads.limit.take(performance.now(), 6, 1000)
    check(reads.active < 2, 429, 'rate_limit')
    reads.active++
    try {
      if (input.action === 'room') {
        const room = projection.room(input.roomId)
        const page = await this.api.room(room)
        verify()
        check(this.sessionProjection(device, true).room(input.roomId) === room, 409, 'conflict')
        return projection.roomPage(room, page)
      }
      if (input.action === 'sessions') {
        const project = projection.project(input.workspaceId)
        checkSelection(device, project)
        const start = projection.sessionStart(project, input.cursor)
        const { rows, next } = await this.api.sessions(project, device.scopes?.extendedSessions === true, { start, signal })
        verify()
        checkSelection(device, project)
        check(projection.project(input.workspaceId) === project && projection.sessionStart(project, input.cursor) === start, 409, 'conflict')
        const allowed = device.scopes?.sessions
        const shared = rows.filter(row => (!row.readOnly || device.scopes?.extendedSessions === true) &&
          (!allowed || allowed.includes(row.key)))
        return projection.sessionList(project, shared, start, next)
      }
      const target = projection.sessionTarget(input.workspaceId, input.sessionId)
      checkSelection(device, target.project, target.key)
      check(!target.readOnly || device.scopes?.extendedSessions === true, 403, 'forbidden')
      const page = await this.api.session(target, permissions(device).fullAccess, device.scopes?.extendedSessions === true)
      verify()
      const current = projection.sessionTarget(input.workspaceId, input.sessionId)
      check(current.key === target.key && current.id === target.id, 409, 'conflict')
      checkSelection(device, current.project, current.key)
      check(!current.readOnly || device.scopes?.extendedSessions === true, 403, 'forbidden')
      return sessionPage(page, !current.readOnly && permissions(device).sendSession)
    } finally {
      reads.active--
    }
  }

  async write(input: Write, guard: () => void, signal: AbortSignal, device: Grant): Promise<{ status: Outcome; roomId?: string }> {
    const commit = () => {
      signal.throwIfAborted()
      guard()
      return checkWrite(device, input.action)
    }
    const access = commit()
    switch (input.action) {
      case 'createBot': {
        const projection = this.sessionProjection(device, true)
        const { name, avatar, role, instructions } = input
        const workspaceIds = input.workspaceIds.map(id => projection.project(id))
        const { id } = await this.api.createBot({ name, avatar, role, instructions, workspaceIds }, commit, signal, access.fullAccess)
        return { status: 'accepted', roomId: projection.roomId(id) }
      }
      case 'createGroup': {
        const projection = this.sessionProjection(device, true)
        const members = input.members.map(id => id === 'cobot' ? id : projection.room(id))
        const { id } = await this.api.createGroup({ name: input.name, goal: input.goal, members }, commit, signal, access.fullAccess)
        return { status: 'accepted', roomId: projection.roomId(id) }
      }
      case 'sendRoom': {
        const projection = this.sessionProjection(device, true)
        const room = projection.room(input.roomId)
        const taskId = input.taskId && projection.reference(input.taskId, room)
        const { accepted } = await this.api.sendRoom(room, input.text, taskId, commit, signal, access.fullAccess, input.announceOnly)
        return { status: accepted === true ? 'accepted' : accepted === false ? 'rejected' : 'uncertain' }
      }
      case 'sendSession': {
        const projection = this.sessionProjection(device)
        const resolve = () => projection.sessionTarget(input.workspaceId, input.sessionId)
        const target = resolve()
        check(!target.readOnly, 403, 'read_only')
        const authorize = () => {
          commit()
          const current = resolve()
          checkSelection(device, current.project, current.key)
          check(current.id === target.id && current.key === target.key, 409, 'conflict')
        }
        authorize()
        const { accepted } = await this.api.sendSession(target, input.text, input.requestId, authorize, signal, access.fullAccess)
        return { status: accepted === true ? 'accepted' : accepted === false ? 'rejected' : 'uncertain' }
      }
      case 'send': {
        const projection = this.projections.get(device)
        if (input.context?.workspaceId) check(device.shareWorkspaces === true, 403, 'forbidden')
        if (input.context || input.taskId) check(projection, 409, 'conflict')
        const topic = input.context && projection!.topic(input.context)
        const taskId = input.taskId && projection!.reference(input.taskId, undefined, input.context?.workspaceId)
        const { accepted } = await this.api.send(input.text, commit, signal, topic, access.fullAccess, !!input.saveTask,
          input.requestId, taskId)
        return { status: accepted === true ? 'accepted' : accepted === false ? 'rejected' : 'uncertain' }
      }
      case 'cancelReply': {
        const owner = this.projections.get(device)?.target(input.replyId)
        check(owner !== undefined, 409, 'conflict')
        return { status: this.api.cancelReply(owner, commit) }
      }
      case 'cancelTask': {
        const id = this.projections.get(device)?.task(input.taskId)
        check(id, 409, 'conflict')
        return { status: await this.api.cancelTask(id, commit) }
      }
    }
  }
}
