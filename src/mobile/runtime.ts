import { randomUUID, type X509Certificate } from 'node:crypto'
import type { Socket } from 'node:net'
import { setTimeout as delay } from 'node:timers/promises'
import qrcode from '#cobot-qr'
import { lanAddresses, prepareLan, type LanConfig } from './access/lan.ts'
import { lanPort, rememberLanPort } from './access/lan-port.ts'
import { revealCertificate } from './access/reveal.ts'
import { openRelay, relayConfig } from './access/relay.ts'
import { dial } from './access/relay-socket.ts'
import type { MobileAwake } from './access/awake.ts'
import { readRelayProfile } from './access/relay-profile.ts'
import { QuickTunnel, tunnelSupported, type HttpPublisher, type PublishedEndpoint } from './access/quick-tunnel.ts'
import { check, MobileError, type Binding, type Kind } from './contracts.ts'
import { Devices, digest, type Device } from './devices.ts'
import { MobileAudit, type Audit } from './audit.ts'
import { TrustedDevices } from './trust.ts'
import { parseScopes } from './scopes.ts'
import type { Service } from './operations.ts'
import { listener, type Open } from './http.ts'

type Options = {
  autoRestore?: boolean | (() => boolean)
  awake?: MobileAwake
  directory?: string
  reveal?: typeof revealCertificate
  now?: () => number
  publisher?: HttpPublisher
  dial?: typeof dial
  lan?: typeof prepareLan
  warn?: (code: string) => void
}
type Instance = {
  autoId?: string
  autoControl?: boolean
  revokeFailed?: boolean
  instanceId: string
  root?: X509Certificate
  kind: Kind
  state: 'starting' | 'ready' | 'paused' | 'stopping' | 'error'
  stop: AbortController
  requests: AbortController
  starting?: Promise<void>
  stopping?: Promise<void>
  entry?: Open
  server?: ReturnType<typeof listener>
  published?: PublishedEndpoint
  relay?: ReturnType<typeof openRelay>
  valid?: () => boolean
  expiresAt: number | null
  timer?: NodeJS.Timeout
  error?: string
}
const reasons = ['relay_connect', 'relay_network', 'relay_certificate', 'relay_lost', 'lan_address', 'lan_certificate', 'lan_automatic', 'lan_port_busy',
  'tunnel_unsupported', 'tunnel_missing', 'tunnel_version',
  'tunnel_rate_limited', 'tunnel_denied', 'tunnel_service', 'tunnel_network',
  'tunnel_failed', 'tunnel_timeout', 'tunnel_changed', 'tunnel_lost', 'tunnel_exit', 'tunnel_cleanup']

function reason(error: unknown) {
  return error instanceof Error && reasons.includes(error.message) ? error.message : 'unavailable'
}

// Continue honoring limits explicitly requested by older desktop clients.
function minutes(value: unknown, max: number) {
  if (value === undefined) return null
  check(typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= max)
  return value
}

type LanSetup = LanConfig | { automatic: true; address: string }
type Invitation = { qr: string; pairLink?: string; relayOffer?: string }

function lanConfig(input: Record<string, unknown>): LanSetup {
  const { address, hostname, certPath, keyPath } = input
  check(typeof address === 'string' && address.length <= 15)
  if (input.automatic === true) {
    check(hostname === undefined && certPath === undefined && keyPath === undefined)
    check(lanAddresses().includes(address), 400, 'lan_address')
    return { automatic: true, address }
  }
  check(input.automatic === undefined || input.automatic === false)
  check((hostname === undefined || typeof hostname === 'string' && hostname.length <= 253) &&
    typeof certPath === 'string' && certPath.length <= 4096 && typeof keyPath === 'string' && keyPath.length <= 4096)
  return { address, hostname, certPath, keyPath }
}

function image(payload: string) {
  const qr = qrcode(0, 'M')
  qr.addData(payload)
  qr.make()
  return qr.createDataURL(6)
}

export class MobileRuntime {
  private readonly instances = new Map<Kind, Instance>()
  private readonly connections = new Set<Socket>()
  private readonly log: MobileAudit
  private readonly trust: TrustedDevices
  private readonly service: Service
  private readonly now: () => number
  private readonly options: Options
  private closed = false
  private bootTimer?: NodeJS.Timeout

  constructor(service: Service, options: Options = {}) {
    this.service = service
    this.options = options
    this.now = options.now ?? Date.now
    this.log = new MobileAudit(options.directory)
    this.trust = new TrustedDevices(options.directory, this.now)
    if (options.autoRestore) this.restoreRelay()
  }

  // CoBot can mount after the plugin. Never load a conversation to make
  // recovery possible, and never dial using an address supplied by a phone.
  restoreRelay() {
    clearTimeout(this.bootTimer)
    if (this.closed || this.instances.has('relay')) return
    const saved = this.trust.list().find(item => item.auto)
    if (!saved) return
    const attempt = (remaining: number) => {
      if (this.closed || this.instances.has('relay')) return
      const profile = readRelayProfile(this.options.directory)
      if (!profile || profile.url !== saved.url) return
      const allowed = this.options.autoRestore
      const binding = (typeof allowed !== 'function' || allowed()) && this.service.binding()
      if (binding) {
        try {
          this.trust.restore(saved.id, profile.url, digest(profile.token), binding)
          this.start('relay', { configured: true, confirmed: true, url: profile.url }, saved.id)
          return
        } catch { /* Wait for connector and workspace registration to settle. */ }
      }
      if (remaining) this.bootTimer = setTimeout(() => attempt(remaining - 1), 1000).unref()
      else this.record('relay', 'resume', this.now(), 'unavailable', saved.id)
    }
    attempt(60)
  }

  private cancelAuto() {
    clearTimeout(this.bootTimer)
    for (const item of this.trust.list()) {
      if (!item.auto) continue
      this.trust.revoke(item.id)
      this.record('relay', 'forget', this.now(), 'ok', item.id)
    }
  }

  private audit = (event: Audit) => {
    if (this.closed) return
    this.log.push(event)
  }

  private record(kind: Kind, action: string, at: number, code = 'ok', deviceId?: string) {
    this.audit({ kind, action, at, code, device: deviceId?.slice(0, 8), id: randomUUID(), ms: Math.max(0, this.now() - at), allowed: code === 'ok' })
  }

  private live(instance: Instance) {
    return !this.closed && !instance.stop.signal.aborted && this.instances.get(instance.kind) === instance
  }

  private valid(instance: Instance) {
    if (!this.live(instance)) return false
    if (instance.expiresAt !== null && this.now() >= instance.expiresAt) {
      this.record(instance.kind, 'expired', this.now())
      void this.stop(instance)
      return false
    }
    if (instance.valid && !instance.valid()) {
      void this.stop(instance, 'lan_certificate')
      return false
    }
    return true
  }

  private sweep(instance: Instance, binding: Binding | undefined) {
    if (!this.valid(instance)) return
    if (!binding || (instance.autoControl && !binding.control)) void this.stop(instance, 'unavailable')
    else {
      instance.entry?.devices.sweep(binding)
      instance.relay?.reconcile()
    }
  }

  // Only the desktop supplies a power manager. Share a single OS assertion
  // across all open endpoints, including interrupted relay connections.
  private updatePower() {
    const awake = this.options.awake
    if (!awake || this.closed) return
    const open = [...this.instances.values()].some(i => i.state === 'ready' || i.state === 'paused')
    const running = open && awake.status().mode === 'running' && this.service.running?.() === true
    awake.update(open, running)
  }

  private health(instance: Instance, ready: boolean) {
    if (!this.valid(instance) || !instance.entry) return
    if (instance.state === 'ready' && !ready) {
      instance.state = 'paused'
      instance.requests.abort()
      instance.server?.disconnect()
      this.record(instance.kind, 'pause', this.now(), 'tunnel_lost')
    } else if (instance.state === 'paused' && ready) {
      this.sweep(instance, this.service.binding())
      if (!this.live(instance)) return
      instance.requests = new AbortController()
      instance.entry = { ...instance.entry, signal: instance.requests.signal }
      instance.state = 'ready'
      this.record(instance.kind, 'resume', this.now())
    }
  }

  private async prepare(instance: Instance, config: LanSetup) {
    if (!('automatic' in config)) return (this.options.lan ?? prepareLan)(config)
    if (!this.options.directory) throw Error('lan_automatic')
    const { prepareAutomatic } = await import('./access/automatic.ts')
    const lan = await prepareAutomatic(this.options.directory, config.address)
    if (this.live(instance)) instance.root = lan.root
    return lan
  }

  private async connect(instance: Instance, duration: number | null, config: ReturnType<typeof relayConfig>, trustedId?: string,
    profile?: string) {
    if (duration !== null) instance.expiresAt = this.now() + duration * 60_000
    const devices = new Devices('relay', instance.expiresAt, this.now)
    const origin = new URL(config.url)
    const connect = this.options.dial ?? dial
    let restore: { id: string; device: Device } | undefined
    if (instance.autoId) {
      const binding = this.service.binding()
      check(binding && profile, 403, 'forbidden')
      const saved = this.trust.restore(instance.autoId, config.url, profile, binding)
      instance.autoControl = saved.grant.role === 'control'
      instance.expiresAt = saved.info.expiresAt
      restore = { id: instance.autoId, device: devices.restoreRelay(saved.grant, binding, saved.info.expiresAt) }
    }
    const attempt = () => instance.relay = openRelay(connect(config.url), { ...config }, {
      profile, restore,
      dial: connect, devices, trust: this.trust, trustedId, service: this.service, signal: instance.stop.signal, now: this.now,
      check: starting => {
        check(this.valid(instance) && (instance.state === 'ready' ||
          (starting && restore && instance.state === 'starting')), 503, 'unavailable')
        if (starting && instance.autoId) {
          const saved = readRelayProfile(this.options.directory)
          check(saved && saved.url === config.url && digest(saved.token) === profile, 403, 'forbidden')
        }
      },
      stopped: error => { if (this.live(instance)) void this.stop(instance, error) },
      record: (action, code, deviceId) => this.record('relay', action, this.now(), code, deviceId),
    })
    try {
      await attempt().ready
    } catch (error) {
      // Retry once, only before the first registration frame was sent.
      if (reason(error) !== 'relay_network' || !this.live(instance)) throw error
      await delay(500, undefined, { signal: instance.stop.signal })
      if (!this.valid(instance)) return
      await attempt().ready
    } finally {
      config.token = ''
    }
    this.sweep(instance, this.service.binding())
    if (!this.live(instance)) return
    instance.entry = { devices, origin, signal: instance.requests.signal }
    instance.state = 'ready'
    this.updatePower()
    this.record('relay', 'ready', this.now())
  }

  private async publish(instance: Instance, duration: number | null, config?: LanSetup) {
    const { kind } = instance
    check(kind !== 'relay')
    const lan = config && await this.prepare(instance, config)
    if (!this.live(instance)) return
    instance.valid = lan?.valid
    instance.server = listener({
      kind, now: this.now, service: this.service, connections: this.connections, audit: this.audit,
      open: () => instance.state === 'ready' && this.valid(instance) ? instance.entry : undefined,
      failed: () => { if (this.live(instance)) void this.stop(instance, 'unavailable') },
    }, lan?.options)
    const preferred = lan ? lanPort(this.options.directory) : 0
    const port = await instance.server.listen(config?.address ?? '127.0.0.1', preferred).catch(error => {
      if (preferred && error?.code === 'EADDRINUSE') throw Error('lan_port_busy')
      throw error
    })
    if (!this.valid(instance)) return
    let origin: URL
    if (lan) {
      origin = new URL('https://' + lan.hostname + ':' + port)
      if (!preferred) rememberLanPort(this.options.directory, port)
    } else {
      const publisher = this.options.publisher ?? new QuickTunnel()
      const endpoint = await publisher.start({ host: '127.0.0.1', port }, {
        signal: instance.stop.signal, onHealth: ready => this.health(instance, ready),
      })
      instance.published = endpoint
      if (!this.live(instance)) return
      void endpoint.closed.then(({ reason: code }) => {
        if (this.live(instance)) void this.stop(instance, reason(new Error(code)))
      })
      origin = endpoint.publicOrigin
    }
    if (duration !== null) instance.expiresAt = this.now() + duration * 60_000
    this.sweep(instance, this.service.binding())
    if (!this.live(instance)) return
    const devices = new Devices(kind, instance.expiresAt, this.now)
    instance.entry = { devices, origin, signal: instance.requests.signal }
    instance.state = 'ready'
    this.updatePower()
    this.record(kind, 'ready', this.now())
  }

  private start(kind: Kind, input: Record<string, unknown>, autoId?: string) {
    const previous = this.instances.get(kind)
    check(!previous || (previous.state === 'error' && previous.error !== 'tunnel_cleanup'), 409, 'conflict')
    check(this.service.binding(), 503, 'unavailable')
    if (kind === 'tunnel') {
      check(input.confirmed === true, 403, 'forbidden')
      check(tunnelSupported || this.options.publisher, 503, 'tunnel_unsupported')
    }
    const config = kind === 'lan' ? lanConfig(input) : undefined
    const relay = kind === 'relay' ? relayConfig(input, this.options.directory) : undefined
    const { trustedId } = input
    if (trustedId !== undefined) {
      check(relay && typeof trustedId === 'string' && this.trust.list().some(item =>
        !item.auto && item.id === trustedId && item.url === relay.url && item.expiresAt > this.now()), 403, 'forbidden')
    }
    const duration = minutes(input.minutes, 1440)
    if (relay && !autoId) this.cancelAuto()
    const profile = relay && input.configured === true && duration === null ? digest(relay.token) : undefined
    const instance: Instance = {
      autoId,
      kind, instanceId: randomUUID(), state: 'starting', expiresAt: null, stop: new AbortController(), requests: new AbortController(),
    }
    this.instances.set(kind, instance)
    instance.timer = setInterval(() => {
      this.sweep(instance, this.service.binding())
      this.updatePower()
    }, 1000).unref()
    instance.starting = relay ? this.connect(instance, duration, relay, trustedId, profile) : this.publish(instance, duration, config)
    void instance.starting.catch(error => {
      if (this.live(instance)) void this.stop(instance, reason(error))
    })
  }

  private stop(instance: Instance, error?: string): Promise<void> {
    if (instance.stopping) return instance.stopping
    // Process shutdown preserves only the user's explicit 30-day approval.
    // Logout, revoke, policy changes and closing the entry remove it.
    const id = instance.autoId
    if (id && !this.closed && (!error || error === 'unavailable')) {
      try {
        if (this.trust.revoke(id, true)) this.record('relay', 'forget', this.now(), 'ok', id)
      } catch {
        instance.revokeFailed = true
        error = 'unavailable'
        this.record('relay', 'forget', this.now(), 'unavailable', id)
        this.options.warn?.('mobile_revoke_failed')
      }
    }
    // Invalidate synchronously, including requests suspended inside CoBot.
    instance.state = 'stopping'
    this.updatePower()
    clearInterval(instance.timer)
    const relayClosed = instance.relay?.close()
    instance.relay = undefined
    instance.entry?.devices.sweep(undefined)
    instance.entry = undefined
    instance.root = undefined
    instance.requests.abort()
    instance.stop.abort()
    instance.server?.disconnect()
    const at = this.now()
    instance.stopping = (async () => {
      await relayClosed
      try {
        await instance.starting
      } catch (failure) {
        if (reason(failure) === 'tunnel_cleanup') error = 'tunnel_cleanup'
      }
      try {
        await instance.published?.stop()
      } catch {
        error = 'tunnel_cleanup'
      }
      // A process with unconfirmed exit must never point at a recycled port.
      if (error === 'tunnel_cleanup') this.options.warn?.(error)
      else {
        await instance.server?.close()
        instance.server = undefined
        instance.published = undefined
        instance.starting = undefined
        instance.valid = undefined
      }
      if (this.instances.get(instance.kind) !== instance) return
      this.record(instance.kind, 'closed', at, error)
      if (error) {
        instance.error = error
        instance.state = 'error'
      } else this.instances.delete(instance.kind)
    })()
    return instance.stopping
  }

  private status(compact = false, invitation?: Invitation) {
    const binding = !compact || this.instances.size ? this.service.binding() : undefined
    const status = (kind: Kind) => {
      const instance = this.instances.get(kind)
      if (!instance) return { state: 'off', devices: [] }
      this.sweep(instance, binding)
      const { state, error, expiresAt, entry, instanceId, root } = instance
      const certificate = root && !compact && state === 'ready' ? {
        fingerprint: root.fingerprint256, expiresAt: +root.validToDate,
      } : undefined
      const identity = instance.relay?.identity()
      const health = instance.relay?.health()
      return { state: health?.reconnectUntil !== undefined ? 'reconnecting' : state, ...health,
        error, expiresAt, instanceId, certificate, ...(identity && { identity }), origin: kind === 'relay' ? entry?.origin.href : entry?.origin.origin,
        devices: [], ...entry?.devices.status() }
    }
    const configuredRelayUrl = compact ? undefined : readRelayProfile(this.options.directory)?.url
    return {
      ...(configuredRelayUrl && { configuredRelayUrl }),
      addresses: compact ? [] : lanAddresses(), tunnelSupported: tunnelSupported || !!this.options.publisher,
      binding: binding && { workspaces: binding.workspaces, apps: binding.apps, control: binding.control },
      lan: status('lan'), tunnel: status('tunnel'), relay: status('relay'),
      ...(!compact && { trusted: this.trust.list(), trustAvailable: this.trust.available,
        awake: this.options.awake?.status(), auditFailed: this.log.failed }),
      audit: compact ? [] : this.log.list(), ...invitation,
    }
  }

  private stopAll() {
    return Promise.all([...this.instances.values()].map(instance => this.stop(instance)))
  }

  reconcile() {
    if (this.closed || !this.instances.size) return
    const binding = this.service.binding()
    for (const instance of this.instances.values()) this.sweep(instance, binding)
  }

  async manage(input: Record<string, unknown>) {
    check(!this.closed, 503, 'unavailable')
    const { op, kind, id } = input
    if (op === 'status') return this.status(input.compact === true)
    if (op === 'awake') {
      const { mode, acOnly } = input
      check(this.options.awake, 503, 'unavailable')
      check((mode === 'off' || mode === 'running' || mode === 'always') && typeof acOnly === 'boolean')
      this.options.awake.configure(mode, acOnly)
      this.updatePower()
      return this.status()
    }
    if (op === 'stopAll') {
      const relay = this.instances.get('relay')
      const stopped = this.stopAll()
      try { this.cancelAuto() } finally { await stopped }
      check(!relay?.revokeFailed, 503, 'unavailable')
      return this.status()
    }
    check(kind === 'lan' || kind === 'tunnel' || kind === 'relay')
    if (op === 'choices') {
      // A pending, desktop-owned approval is the only place that can enumerate
      // possible grants. Do not keep titles in the regular status response.
      const instance = this.instances.get(kind)
      const pending = () => instance && this.valid(instance) && instance.entry?.devices.status().pending
      const verify = () => {
        const p = pending()
        check(p && !p.approved && p.id === id && p.expiresAt > this.now(), 409, 'conflict')
      }
      verify()
      const { project, extendedSessions = false } = input
      check(project === undefined || typeof project === 'string' && /^[a-f0-9]{64}$/.test(project))
      check(typeof extendedSessions === 'boolean' && (!extendedSessions || project !== undefined))
      check(this.service.choices, 503, 'unavailable')
      const choices = await this.service.choices(project, extendedSessions)
      if (instance) this.sweep(instance, this.service.binding())
      verify()
      return { ...this.status(true), choices }
    }
    if (op === 'forget') {
      check(kind === 'relay' && typeof id === 'string')
      const instance = this.instances.get('relay')
      const attached = instance?.relay?.identity()?.id === id
      try {
        this.trust.revoke(id)
        this.record(kind, 'forget', this.now(), 'ok', id)
      } catch {
        this.record(kind, 'forget', this.now(), 'unavailable')
        throw new MobileError(503, 'unavailable')
      } finally {
        if (attached && instance) await this.stop(instance)
      }
      return this.status()
    }
    check(typeof op === 'string' && ['start', 'stop', 'invite', 'approve', 'deny', 'revoke', 'revealCertificate'].includes(op))
    const at = this.now()
    let invitation: Invitation | undefined
    try {
      const instance = this.instances.get(kind)
      if (op === 'start') this.start(kind, input)
      else if (op === 'stop') {
        const stopped = instance && this.stop(instance)
        try { if (kind === 'relay') this.cancelAuto() } finally { await stopped }
        check(!instance?.revokeFailed, 503, 'unavailable')
      } else {
        check(instance && this.valid(instance) && instance.entry, 409, 'conflict')
        const { devices, origin } = instance.entry
        if (op === 'deny' || op === 'revoke') {
          check(typeof id === 'string')
          if (op === 'deny') devices.deny(id)
          else devices.revoke(id)
          if (kind === 'relay') {
            await this.stop(instance)
            check(!instance.revokeFailed, 503, 'unavailable')
          }
        } else {
          const binding = this.service.binding()
          check(binding && instance.state === 'ready', 503, 'unavailable')
          if (op === 'revealCertificate') {
            check(kind === 'lan' && instance.root, 409, 'conflict')
            try { await (this.options.reveal ?? revealCertificate)(instance.root) }
            catch { throw new MobileError(503, 'lan_reveal') }
          } else if (op === 'invite') {
            if (input.ifEmpty !== undefined) {
              const status = devices.status()
              check(input.ifEmpty === instance.instanceId && !instance.relay?.identity()?.id &&
                !status.inviteUntil && !status.pending && !status.devices.length, 409, 'conflict')
            }
            // Only this Desktop response carries the original QR payload.
            if (instance.relay) {
              const relayOffer = instance.relay.offer()
              invitation = { qr: image(relayOffer), relayOffer }
            } else {
              const pairLink = origin.origin + '/#invite=' + devices.invite(binding)
              invitation = { qr: image(pairLink), pairLink }
            }
          } else {
            const { code, role = 'view', shareStats = false, shareWorkspaces = false, shareSessions = false } = input
            check(typeof id === 'string' && typeof code === 'string' && /^\d{6}$/.test(code))
            check(role === 'view' || role === 'control')
            check(typeof shareStats === 'boolean' && typeof shareWorkspaces === 'boolean' && typeof shareSessions === 'boolean')
            const scopes = parseScopes(input.scopes, { role, shareStats, shareWorkspaces, shareSessions })
            // A legacy role alone must never grant every operation.
            check(role !== 'control' || scopes && (scopes.sendCoBot || scopes.sendSession || scopes.cancelTask || scopes.cancelReply))
            if (kind === 'relay') check(!scopes?.cancelTask && !scopes?.cancelReply)
            const remember = input.remember ?? false
            const auto = input.auto ?? false
            const identity = instance.relay?.identity()
            check(typeof remember === 'boolean' && (!remember || (this.trust.available && identity && !identity.id)))
            check(typeof auto === 'boolean' && (!auto || (remember && identity?.autoRequested &&
              input.idleMinutes === undefined && scopes)), 403, 'forbidden')
            devices.approve(id, code, role, minutes(input.idleMinutes, 60), binding, shareStats, shareWorkspaces, shareSessions, scopes)
            instance.relay?.approved(remember, auto)
            if (auto) {
              const approved = instance.relay!.identity()!
              instance.autoId = approved.id
              instance.expiresAt = approved.expiresAt!
              instance.autoControl = role === 'control'
            }
            if (remember) this.record(kind, 'remember', at, 'ok', instance.relay?.identity()?.id)
            if (role === 'control') this.record(kind, scopes?.fullAccess ? 'fullAccess' : 'control', at)
          }
        }
      }
      this.record(kind, op, at, 'ok', op === 'revoke' && typeof id === 'string' ? id : undefined)
      return this.status(false, invitation)
    } catch (error) {
      const failure = error instanceof MobileError ? error : new MobileError(503, 'unavailable')
      this.record(kind, op, at, failure.code)
      throw failure
    }
  }

  async close() {
    this.closed = true
    clearTimeout(this.bootTimer)
    this.options.awake?.close()
    await this.stopAll()
    this.log.save()
  }
}
