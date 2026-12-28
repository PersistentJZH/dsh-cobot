import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { closeSync, constants, fstatSync, futimesSync, lstatSync, openSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import nacl from '#cobot-box'
import { directory } from '../state.ts'
import { check, type Binding } from './contracts.ts'
import { digest, type Device, type DeviceGrant } from './devices.ts'
import { parseScopes } from './scopes.ts'
import { bytes, hex, type Contact } from './protocol/identity.ts'
import { relayURL } from './protocol/link.ts'

const lifetime = 30 * 24 * 60 * 60_000
const idPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/
type Automatic = { policy: string; profile: string; grant: DeviceGrant }
type Record = { url: string; room: string; publicKey: string; seed: string; createdAt: number; auto?: Automatic }
export const fingerprint = (publicKey: string) => createHash('sha256').update(bytes(publicKey)).digest('hex').slice(0, 16)

function summary(id: string, record: Record, lastSeen: number) {
  const { url, createdAt, publicKey } = record
  return { id, url, fingerprint: fingerprint(publicKey), createdAt, expiresAt: createdAt + lifetime, lastSeen,
    ...(record.auto && { auto: true as const }) }
}

function validate(grant: DeviceGrant): DeviceGrant {
  const { role, shareStats, shareWorkspaces, shareSessions, idleMinutes } = grant
  check((role === 'view' || role === 'control') && idleMinutes === null && typeof shareStats === 'boolean' &&
    typeof shareWorkspaces === 'boolean' && typeof shareSessions === 'boolean')
  const scopes = parseScopes(grant.scopes, { role, shareStats, shareWorkspaces, shareSessions })
  check(scopes && !scopes.cancelTask && !scopes.cancelReply && (role === 'view' || scopes.sendCoBot || scopes.sendSession))
  return { role, shareStats, shareWorkspaces, shareSessions, scopes, idleMinutes }
}

// A legacy remembered identity has no authorization. Only a separate, explicit
// desktop approval may retain its scope. Never persist a transport key or token.
export class TrustedDevices {
  private readonly base?: string
  private readonly now: () => number

  constructor(base?: string, now = Date.now) {
    this.base = base
    this.now = now
  }

  private folder() {
    check(this.base && process.platform !== 'win32', 403, 'forbidden')
    const info = lstatSync(this.base)
    check(info.isDirectory() && info.uid === process.getuid?.() && !(info.mode & 0o077), 403, 'forbidden')
    const folder = directory(this.base, 'mobile-trust')
    const dir = lstatSync(folder)
    check(dir.uid === info.uid && !(dir.mode & 0o077), 403, 'forbidden')
    return folder
  }

  get available() {
    try { return !!this.folder() } catch { return false }
  }

  private read(id: string, seen = false) {
    check(typeof id === 'string' && idPattern.test(id))
    const path = join(this.folder(), id)
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      const file = fstatSync(fd)
      check(file.isFile() && file.nlink === 1 && file.size <= 64 * 1024 &&
        file.uid === process.getuid?.() && !(file.mode & 0o077), 403, 'forbidden')
      const row: Record = JSON.parse(readFileSync(fd, 'utf8'))
      check(relayURL(row.url) === row.url && typeof row.room === 'string' && /^[a-zA-Z0-9_-]{43}$/.test(row.room))
      bytes(row.seed)
      if (row.auto !== undefined) {
        check(row.auto && typeof row.auto.profile === 'string' && typeof row.auto.policy === 'string')
        row.auto.grant = validate(row.auto.grant)
      }
      const now = this.now()
      check(Number.isSafeInteger(row.createdAt) && row.createdAt <= now)
      if (row.createdAt + lifetime <= now) {
        unlinkSync(path)
        throw Error('expired')
      }
      if (seen) futimesSync(fd, new Date(now), new Date(now))
      return { row, info: summary(id, row, seen ? now : Math.max(row.createdAt, Math.round(file.mtimeMs))) }
    } finally {
      closeSync(fd)
    }
  }

  list() {
    const devices: ReturnType<typeof summary>[] = []
    try {
      for (const id of readdirSync(this.folder())) {
        if (!idPattern.test(id)) continue
        try { devices.push(this.read(id).info) } catch { /* expired or unreadable */ }
      }
    } catch { /* A private profile is optional for one-time pairing. */ }
    return devices.sort((a, b) => b.lastSeen - a.lastSeen)
  }

  remember(url: string, publicKey: string, approved?: {
    room: string; binding: Binding; device: Device; profile: string
  }) {
    const entries = this.list()
    check(relayURL(url) === url && entries.length < 16 && (!approved || !entries.some(x => x.auto)), 409, 'conflict')
    const id = randomUUID()
    const createdAt = this.now()
    const row: Record = { url, publicKey, createdAt, room: approved?.room ?? randomBytes(32).toString('base64url'),
      seed: randomBytes(32).toString('hex') }
    if (approved) {
      const { binding, device, profile } = approved
      check(device.version === binding.version && device.deadline === null && (binding.control || device.role === 'view'))
      row.auto = { policy: digest(binding.resumeVersion ?? binding.version), profile, grant: validate(device) }
    }
    const info = summary(id, row, createdAt)
    const pair = nacl.sign.keyPair.fromSeed(bytes(row.seed))
    pair.secretKey.fill(0)
    const contact: Contact = { url, room: row.room, hostKey: hex(pair.publicKey), expiresAt: info.expiresAt,
      ...(approved && { auto: true as const }) }
    writeFileSync(join(this.folder(), id), JSON.stringify(row), { flag: 'wx', mode: 0o600, flush: true })
    return { info, contact }
  }

  restore(id: string, url: string, profile: string, binding: Binding) {
    const { row, info } = this.read(id)
    check(row.url === url && row.auto && row.auto.profile === profile &&
      row.auto.policy === digest(binding.resumeVersion ?? binding.version) &&
      (row.auto.grant.role === 'view' || binding.control), 403, 'forbidden')
    return { info, grant: row.auto.grant, room: row.room, publicKey: row.publicKey }
  }

  lookup(id: string, url: string, seen = false) {
    try {
      const { row, info } = this.read(id, seen)
      check(row.url === url, 403, 'forbidden')
      return { info, room: row.room, publicKey: row.publicKey }
    } catch { throw Error('trusted_device_unavailable') }
  }

  sign(id: string, url: string, message: Uint8Array) {
    const { row } = this.read(id)
    check(row.url === url, 403, 'forbidden')
    const seed = bytes(row.seed)
    const pair = nacl.sign.keyPair.fromSeed(seed)
    seed.fill(0)
    try { return nacl.sign.detached(message, pair.secretKey) }
    finally { pair.secretKey.fill(0) }
  }

  revoke(id: string, allowMissing = false) {
    check(typeof id === 'string' && idPattern.test(id))
    const path = join(this.folder(), id)
    const file = lstatSync(path, { throwIfNoEntry: false })
    if (!file && allowMissing) return false
    check(file?.isFile(), 409, 'conflict')
    unlinkSync(path)
    return true
  }
}
