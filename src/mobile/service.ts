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
  async choices(project?: string) {
    const binding = this.binding()
    check(binding, 409, 'conflict')
    const projects = this.api.projects().map(({ project, name }) => ({ id: project, name }))
    if (project === undefined) return { projects }
    check(projects.some(p => p.id === project), 409, 'conflict')
    const rows = await this.api.sessions(project)
    check(this.binding()?.version === binding.version, 409, 'conflict')
    return { projects, sessions: rows.map(({ key, title }) => ({ id: key, title })) }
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
    const page = projection.update(input.cursor, this.api.frame(access.cobot),
      () => this.api.snapshot(device.shareWorkspaces === true, access.cobot, device.scopes?.projects), access)
    if (!('messages' in page)) return page
    if (access.sendCoBot && !this.api.canSend?.(access.fullAccess)) access.sendCoBot = false
    return { ...page, ...(access.cobot && { avatar: mobileAvatar(this.memory) }), permissions: access,
      ...(access.cobot && device.shareStats === true && { stats: this.api.stats() }),
      ...(device.shareWorkspaces && device.shareSessions && { sessionsEnabled: true }) }
  }

  private sessionProjection(device: Grant) {
    check(device.shareWorkspaces === true && device.shareSessions === true, 403, 'forbidden')
    const projection = this.projections.get(device)
    check(projection, 409, 'conflict')
    return projection
  }

  async readSession(input: Extract<Operation, { action: 'sessions' | 'session' }>, guard: () => void,
    signal: AbortSignal, device: Grant) {
    const verify = () => { signal.throwIfAborted(); guard() }
    verify()
    const projection = this.sessionProjection(device)
    const reads = this.sessionReads.get(device) ?? { limit: new Limit(), active: 0 }
    this.sessionReads.set(device, reads)
    reads.limit.take(performance.now(), 6, 1000)
    check(reads.active < 2, 429, 'rate_limit')
    reads.active++
    try {
      if (input.action === 'sessions') {
        const project = projection.project(input.workspaceId)
        checkSelection(device, project)
        const rows = await this.api.sessions(project)
        verify()
        checkSelection(device, project)
        check(projection.project(input.workspaceId) === project, 409, 'conflict')
        const allowed = device.scopes?.sessions
        return projection.sessionList(project, allowed ? rows.filter(row => allowed.includes(row.key)) : rows)
      }
      const target = projection.sessionTarget(input.workspaceId, input.sessionId)
      checkSelection(device, target.project, target.key)
      const page = await this.api.session(target, permissions(device).fullAccess)
      verify()
      const current = projection.sessionTarget(input.workspaceId, input.sessionId)
      check(current.key === target.key && current.id === target.id, 409, 'conflict')
      checkSelection(device, current.project, current.key)
      return sessionPage(page, permissions(device).sendSession)
    } finally {
      reads.active--
    }
  }

  async write(input: Write, guard: () => void, signal: AbortSignal, device: Grant): Promise<{ status: Outcome }> {
    const commit = () => {
      signal.throwIfAborted()
      guard()
      return checkWrite(device, input.action)
    }
    const access = commit()
    switch (input.action) {
      case 'sendSession': {
        const projection = this.sessionProjection(device)
        const resolve = () => projection.sessionTarget(input.workspaceId, input.sessionId)
        const target = resolve()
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
        if (input.context) check(projection, 409, 'conflict')
        const topic = input.context && projection!.topic(input.context)
        const { accepted } = await this.api.send(input.text, commit, signal, topic, access.fullAccess)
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
