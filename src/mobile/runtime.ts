import { randomUUID, type X509Certificate } from 'node:crypto'
import type { Socket } from 'node:net'
import { setTimeout as delay } from 'node:timers/promises'
import qrcode from '#cobot-qr'
import { lanAddresses, prepareLan, type LanConfig } from './access/lan.ts'
import { lanPort, rememberLanPort } from './access/lan-port.ts'
import { revealCertificate } from './access/reveal.ts'
import { dial, openRelay, relayConfig } from './access/relay.ts'
import { readRelayProfile } from './access/relay-profile.ts'
import { QuickTunnel, tunnelSupported, type HttpPublisher, type PublishedEndpoint } from './access/quick-tunnel.ts'
import { check, MobileError, type Binding, type Kind } from './contracts.ts'
import { Devices } from './devices.ts'
import { MobileAudit, type Audit } from './audit.ts'
import { TrustedDevices } from './trust.ts'
import { parseScopes } from './scopes.ts'
import type { Service } from './operations.ts'
import { listener, type Open } from './http.ts'

type Options = {
  directory?: string
  reveal?: typeof revealCertificate
  now?: () => number
  publisher?: HttpPublisher
  dial?: typeof dial
  lan?: typeof prepareLan
  warn?: (code: string) => void
}
type Instance = {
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

  constructor(service: Service, options: Options = {}) {
    this.service = service
    this.options = options
    this.now = options.now ?? Date.now
    this.log = new MobileAudit(options.directory)
    this.trust = new TrustedDevices(options.directory, this.now)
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
    if (!binding) void this.stop(instance, 'unavailable')
    else {
      instance.entry?.devices.sweep(binding)
      instance.relay?.reconcile()
    }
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

  private async connect(instance: Instance, duration: number | null, config: ReturnType<typeof relayConfig>, trustedId?: string) {
    if (duration !== null) instance.expiresAt = this.now() + duration * 60_000
    const devices = new Devices('relay', instance.expiresAt, this.now)
    const origin = new URL(config.url)
    const attempt = () => instance.relay = openRelay((this.options.dial ?? dial)(config.url), { ...config }, {
      devices, trust: this.trust, trustedId, service: this.service, signal: instance.stop.signal, now: this.now,
      check: () => check(this.valid(instance) && instance.state === 'ready', 503, 'unavailable'),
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
    this.record(kind, 'ready', this.now())
  }

  private start(kind: Kind, input: Record<string, unknown>) {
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
        item.id === trustedId && item.url === relay.url && item.expiresAt > this.now()), 403, 'forbidden')
    }
    const duration = minutes(input.minutes, 1440)
    const instance: Instance = {
      kind, instanceId: randomUUID(), state: 'starting', expiresAt: null, stop: new AbortController(), requests: new AbortController(),
    }
    this.instances.set(kind, instance)
    instance.timer = setInterval(() => this.sweep(instance, this.service.binding()), 1000).unref()
    instance.starting = relay ? this.connect(instance, duration, relay, trustedId) : this.publish(instance, duration, config)
    void instance.starting.catch(error => {
      if (this.live(instance)) void this.stop(instance, reason(error))
    })
  }

  private stop(instance: Instance, error?: string): Promise<void> {
    if (instance.stopping) return instance.stopping
    // Invalidate synchronously, including requests suspended inside CoBot.
    instance.state = 'stopping'
    clearInterval(instance.timer)
    instance.relay?.close()
    instance.relay = undefined
    instance.entry?.devices.sweep(undefined)
    instance.entry = undefined
    instance.root = undefined
    instance.requests.abort()
    instance.stop.abort()
    instance.server?.disconnect()
    const at = this.now()
    instance.stopping = (async () => {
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
      return { state, error, expiresAt, instanceId, certificate, ...(identity && { identity }), origin: kind === 'relay' ? entry?.origin.href : entry?.origin.origin,
        devices: [], ...entry?.devices.status() }
    }
    const configuredRelayUrl = compact ? undefined : readRelayProfile(this.options.directory)?.url
    return {
      ...(configuredRelayUrl && { configuredRelayUrl }),
      addresses: compact ? [] : lanAddresses(), tunnelSupported: tunnelSupported || !!this.options.publisher,
      binding: binding && { workspaces: binding.workspaces, apps: binding.apps, control: binding.control },
      lan: status('lan'), tunnel: status('tunnel'), relay: status('relay'),
      ...(!compact && { trusted: this.trust.list(), trustAvailable: this.trust.available,
        auditFailed: this.log.failed }),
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
    if (op === 'stopAll') {
      await this.stopAll()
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
      const project = input.project
      check(project === undefined || typeof project === 'string' && /^[a-f0-9]{64}$/.test(project))
      check(this.service.choices, 503, 'unavailable')
      const choices = await this.service.choices(project)
      if (instance) this.sweep(instance, this.service.binding())
      verify()
      return { ...this.status(true), choices }
    }
    if (op === 'forget') {
      check(kind === 'relay' && typeof id === 'string')
      const instance = this.instances.get('relay')
      const attached = instance?.relay?.identity()?.id === id
      const stopping = attached && instance ? this.stop(instance) : undefined
      try {
        this.trust.revoke(id)
        this.record(kind, 'forget', this.now(), 'ok', id)
      } catch {
        this.record(kind, 'forget', this.now(), 'unavailable')
        throw new MobileError(503, 'unavailable')
      } finally {
        await stopping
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
        if (instance) await this.stop(instance)
      } else {
        check(instance && this.valid(instance) && instance.entry, 409, 'conflict')
        const { devices, origin } = instance.entry
        if (op === 'deny' || op === 'revoke') {
          check(typeof id === 'string')
          if (op === 'deny') devices.deny(id)
          else devices.revoke(id)
          if (kind === 'relay') await this.stop(instance)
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
            const identity = instance.relay?.identity()
            check(typeof remember === 'boolean' && (!remember || (this.trust.available && identity && !identity.id)))
            devices.approve(id, code, role, minutes(input.idleMinutes, 60), binding, shareStats, shareWorkspaces, shareSessions, scopes)
            instance.relay?.approved(remember)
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
    await this.stopAll()
    this.log.save()
  }
}
