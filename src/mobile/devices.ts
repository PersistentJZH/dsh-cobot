import { createHash, randomBytes, randomInt, randomUUID } from 'node:crypto'
import { check, type Binding, type Kind, type Outcome, type Role } from './contracts.ts'
import type { Scopes } from './scopes.ts'

const minute = 60_000
const secret = () => randomBytes(32).toString('base64url')
export const digest = (value: string) => createHash('sha256').update(value).digest('base64url')

export class Limit {
  private times: number[] = []

  take(now: number, count: number, interval: number) {
    this.times = this.times.filter(at => at > now - interval)
    check(this.times.length < count, 429, 'rate_limit')
    this.times.push(now)
  }
}

export type DeviceGrant = {
  role: Role; idleMinutes: number | null; shareStats: boolean; shareWorkspaces?: boolean; shareSessions?: boolean; scopes?: Scopes
}

type Pending = {
  version: string
  id: string
  createdAt: number
  expiresAt: number
  browser?: { cookie: string; claim: string }
  code: string
  grant?: DeviceGrant
}

export type Receipt = {
  digest: string
  status: 'pending' | Outcome
  roomId?: string
  error?: { status: number; code: string }
}

export class Device {
  readonly id = randomUUID()
  readonly stop = new AbortController()
  readonly views = new Limit()
  readonly sends = new Limit()
  readonly requests = new Limit()
  readonly receipts = new Map<string, Receipt>()
  readonly session: string
  readonly csrf?: string
  readonly version: string
  role: Role
  readonly shareStats: boolean
  readonly shareWorkspaces: boolean
  readonly shareSessions: boolean
  readonly scopes?: Scopes
  readonly idleMinutes: number | null
  private until: number | null
  lastActive: number
  viewing = false
  pollUntil = 0
  writing = false

  constructor(grant: Required<Pending>['grant'], version: string, now: number, deadline: number | null,
    browser?: { session: string; csrf: string }) {
    this.version = version
    this.session = browser ? digest(browser.session) : this.id
    this.csrf = browser && digest(browser.csrf)
    this.role = grant.role
    this.shareStats = grant.shareStats
    this.shareWorkspaces = grant.shareWorkspaces === true
    this.shareSessions = this.shareWorkspaces && grant.shareSessions === true
    this.scopes = grant.scopes
    this.idleMinutes = grant.idleMinutes
    this.lastActive = now
    this.until = deadline
  }

  get deadline() { return this.until }

  limit(until: number) {
    this.until = Math.min(until, this.until ?? until)
  }

  get expiresAt() {
    if (this.idleMinutes === null) return this.deadline
    const idle = this.lastActive + this.idleMinutes * minute
    return this.deadline === null ? idle : Math.min(this.deadline, idle)
  }

  info() {
    const { id, role, lastActive, expiresAt, idleMinutes, shareStats, shareWorkspaces, shareSessions } = this
    const scope = this.scopes
    return { id, role, lastActive, expiresAt, idleMinutes, shareStats, shareWorkspaces, shareSessions,
      ...(scope && { scopes: { cobot: scope.cobot, ...(scope.crew && { crew: true }),
        ...(shareSessions && scope.extendedSessions && { extendedSessions: true }),
        projects: scope.projects?.length, sessions: scope.sessions?.length,
        sendCoBot: role === 'control' && scope.sendCoBot, sendSession: role === 'control' && scope.sendSession,
        cancelTask: role === 'control' && scope.cancelTask, cancelReply: role === 'control' && scope.cancelReply,
        fullAccess: role === 'control' && scope.fullAccess } }) }
  }
}

// One collection per listener instance. Invitations and approvals never move
// between instances, even if a later listener happens to reuse the address.
export class Devices {
  private invitation?: { hash: string; expiresAt: number; version: string }
  private pending?: Pending
  private sessions = new Map<string, Device>()
  private readonly now: () => number
  private readonly kind: Kind
  private readonly deadline: number | null

  constructor(kind: Kind, deadline: number | null, now = Date.now) {
    this.kind = kind
    this.deadline = deadline
    this.now = now
  }

  private cap(until: number) {
    return this.deadline === null ? until : Math.min(until, this.deadline)
  }

  sweep(binding: Binding | undefined) {
    const now = this.now()
    if (this.invitation && (this.invitation.expiresAt <= now || this.invitation.version !== binding?.version))
      this.invitation = undefined
    if (this.pending && (this.pending.expiresAt <= now || this.pending.version !== binding?.version ||
      (this.pending.grant?.role === 'control' && !binding.control))) this.pending = undefined
    for (const device of this.sessions.values()) {
      const expiresAt = device.expiresAt
      if ((expiresAt !== null && expiresAt <= now) || device.version !== binding?.version) this.revoke(device.id)
      // A later relaxation of a read-only policy cannot silently re-enable control.
      else if (!binding.control) device.role = 'view'
    }
  }

  invite(binding: Binding) {
    this.sweep(binding)
    check(this.sessions.size < 3 && (this.deadline === null || this.now() < this.deadline), 409, 'conflict')
    const invite = secret()
    this.pending = undefined
    this.invitation = {
      hash: digest(invite), version: binding.version, expiresAt: this.cap(this.now() + 90_000),
    }
    return invite
  }

  start(invite: string, binding: () => Binding | undefined) {
    check(this.kind !== 'relay')
    const cookie = secret(), claim = secret()
    const body = this.request(invite, binding, { cookie: digest(cookie), claim: digest(claim) })
    return { cookie, body: { claim, ...body } }
  }

  requestLink(invite: string, binding: () => Binding | undefined) {
    check(this.kind === 'relay' && !this.pending && !this.sessions.size, 409, 'conflict')
    return this.request(invite, binding)
  }

  private request(invite: string, binding: () => Binding | undefined, browser?: Pending['browser']) {
    check(this.invitation?.hash === digest(invite), 401, 'unauthorized')
    this.sweep(binding())
    const current = this.invitation
    check(current, 401, 'unauthorized')
    this.invitation = undefined
    const code = String(randomInt(1_000_000)).padStart(6, '0')
    const createdAt = this.now(), expiresAt = this.cap(createdAt + minute)
    this.pending = {
      version: current.version, id: randomUUID(), createdAt, expiresAt,
      browser, code: digest(code),
    }
    return { code, expiresAt }
  }

  approve(id: string, code: string, role: Role, idleMinutes: number | null, binding: Binding,
    shareStats = false, shareWorkspaces = false, shareSessions = false, scopes?: Scopes) {
    this.sweep(binding)
    const p = this.pending
    check(p && !p.grant && p.id === id, 409, 'conflict')
    check(p.code === digest(code) && (role === 'view' || binding.control), 403, 'forbidden')
    check(!shareSessions || shareWorkspaces)
    p.grant = { role, idleMinutes, shareStats, shareWorkspaces, shareSessions, scopes }
  }

  deny(id: string) {
    check(this.pending?.id === id, 409, 'conflict')
    this.pending = undefined
  }

  finish(cookie: string, claim: string, binding: () => Binding | undefined) {
    check(this.kind !== 'relay')
    const p = this.pending
    check(p?.browser && p.browser.cookie === digest(cookie) && p.browser.claim === digest(claim), 401, 'unauthorized')
    const browser = { session: secret(), csrf: secret() }
    const device = this.grant(p, binding, browser)
    if (device) return { ...browser, device }
  }

  acceptLink(binding: () => Binding | undefined) {
    check(this.kind === 'relay' && this.pending?.grant, 409, 'conflict')
    return this.grant(this.pending, binding)!
  }

  // This device is reserved for one verified identity. No data is sent
  // until the handset signs the new connection's challenge.
  restoreRelay(grant: DeviceGrant, binding: Binding, expiresAt: number) {
    const now = this.now()
    check(this.kind === 'relay' && !this.sessions.size && !this.pending && !this.invitation &&
      grant.idleMinutes === null && expiresAt > now && (grant.role === 'view' || binding.control), 403, 'forbidden')
    const device = new Device(grant, binding.version, now, this.cap(expiresAt))
    this.sessions.set(device.session, device)
    return device
  }

  private grant(p: Pending, binding: () => Binding | undefined, browser?: { session: string; csrf: string }) {
    this.sweep(binding())
    check(this.pending === p, 401, 'unauthorized')
    if (!p.grant) return
    this.pending = undefined
    const now = this.now()
    // Older LAN approvals with an idle limit also had an absolute one-hour cap.
    const deadline = this.kind === 'lan' && p.grant.idleMinutes !== null ? this.cap(now + 60 * minute) : this.deadline
    const device = new Device(p.grant, p.version, now, deadline, browser)
    this.sessions.set(device.session, device)
    return device
  }

  authenticate(session: string, csrf: string) {
    check(this.kind !== 'relay', 401, 'unauthorized')
    const device = this.sessions.get(digest(session))
    check(device && device.csrf === digest(csrf), 401, 'unauthorized')
    return device
  }

  guard(device: Device, binding: Binding | undefined, write = false) {
    this.sweep(binding)
    check(this.sessions.get(device.session) === device, 401, 'unauthorized')
    if (write) check(device.role === 'control' && binding?.control, 403, 'forbidden')
  }

  revoke(id: string) {
    const device = [...this.sessions.values()].find(d => d.id === id)
    check(device, 409, 'conflict')
    this.sessions.delete(device.session)
    device.stop.abort()
  }

  status() {
    const p = this.pending
    const devices = [...this.sessions.values()]
    const now = this.now()
    return {
      inviteUntil: this.invitation?.expiresAt,
      pending: p && { id: p.id, createdAt: p.createdAt, expiresAt: p.expiresAt, approved: !!p.grant },
      ...(this.kind !== 'relay' && { polling: devices.some(device => device.viewing || device.pollUntil > now) }),
      devices: devices.map(device => device.info()),
    }
  }
}
