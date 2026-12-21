import { createHash, randomBytes, randomInt, randomUUID } from 'node:crypto'
import { check, type Binding, type Kind, type Outcome, type Role } from './contracts.ts'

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

type Pending = {
  version: string
  id: string
  createdAt: number
  expiresAt: number
  cookie: string
  claim: string
  code: string
  grant?: { role: Role; idleMinutes: number }
}

export type Receipt = {
  digest: string
  status: 'pending' | Outcome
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
  readonly csrf: string
  readonly version: string
  role: Role
  readonly idleMinutes: number
  readonly deadline: number
  lastActive: number
  viewing = false
  writing = false

  constructor(grant: Required<Pending>['grant'], version: string, session: string, csrf: string, now: number, deadline: number) {
    this.version = version
    this.session = digest(session)
    this.csrf = digest(csrf)
    this.role = grant.role
    this.idleMinutes = grant.idleMinutes
    this.lastActive = now
    this.deadline = deadline
  }

  get expiresAt() {
    return Math.min(this.deadline, this.lastActive + this.idleMinutes * minute)
  }

  info() {
    const { id, role, lastActive, expiresAt, idleMinutes } = this
    return { id, role, lastActive, expiresAt, idleMinutes }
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
  private readonly deadline: number

  constructor(kind: Kind, deadline: number, now = Date.now) {
    this.kind = kind
    this.deadline = deadline
    this.now = now
  }

  sweep(binding: Binding | undefined) {
    const now = this.now()
    if (this.invitation && (this.invitation.expiresAt <= now || this.invitation.version !== binding?.version))
      this.invitation = undefined
    if (this.pending && (this.pending.expiresAt <= now || this.pending.version !== binding?.version ||
      (this.pending.grant?.role === 'control' && !binding.control))) this.pending = undefined
    for (const device of this.sessions.values()) {
      if (device.expiresAt <= now || device.version !== binding?.version) this.revoke(device.id)
      // A later relaxation of a read-only policy cannot silently re-enable control.
      else if (!binding.control) device.role = 'view'
    }
  }

  invite(binding: Binding) {
    this.sweep(binding)
    check(this.sessions.size < 3 && this.now() < this.deadline, 409, 'conflict')
    const invite = secret()
    this.pending = undefined
    this.invitation = {
      hash: digest(invite), version: binding.version, expiresAt: Math.min(this.now() + 90_000, this.deadline),
    }
    return invite
  }

  start(invite: string, binding: () => Binding | undefined) {
    check(this.invitation?.hash === digest(invite), 401, 'unauthorized')
    this.sweep(binding())
    const current = this.invitation
    check(current, 401, 'unauthorized')
    this.invitation = undefined
    const claim = secret(), cookie = secret(), code = String(randomInt(1_000_000)).padStart(6, '0')
    const createdAt = this.now(), expiresAt = Math.min(createdAt + minute, this.deadline)
    this.pending = {
      version: current.version, id: randomUUID(), createdAt, expiresAt,
      cookie: digest(cookie), claim: digest(claim), code: digest(code),
    }
    return { cookie, body: { claim, code, expiresAt } }
  }

  approve(id: string, code: string, role: Role, idleMinutes: number, binding: Binding) {
    this.sweep(binding)
    const p = this.pending
    check(p && !p.grant && p.id === id, 409, 'conflict')
    check(p.code === digest(code) && (role === 'view' || binding.control), 403, 'forbidden')
    p.grant = { role, idleMinutes }
  }

  deny(id: string) {
    check(this.pending?.id === id, 409, 'conflict')
    this.pending = undefined
  }

  finish(cookie: string, claim: string, binding: () => Binding | undefined) {
    const p = this.pending
    check(p && p.cookie === digest(cookie) && p.claim === digest(claim), 401, 'unauthorized')
    this.sweep(binding())
    check(this.pending === p, 401, 'unauthorized')
    if (!p.grant) return
    this.pending = undefined
    const session = secret(), csrf = secret(), now = this.now()
    const deadline = this.kind === 'lan' ? Math.min(now + 60 * minute, this.deadline) : this.deadline
    const device = new Device(p.grant, p.version, session, csrf, now, deadline)
    this.sessions.set(device.session, device)
    return { session, csrf, device }
  }

  authenticate(session: string, csrf: string) {
    const device = this.sessions.get(digest(session))
    check(device && device.csrf === digest(csrf), 401, 'unauthorized')
    device.requests.take(this.now(), 12, 1000)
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
    return {
      inviteUntil: this.invitation?.expiresAt,
      pending: p && { id: p.id, createdAt: p.createdAt, expiresAt: p.expiresAt, approved: !!p.grant },
      devices: [...this.sessions.values()].map(device => device.info()),
    }
  }
}
