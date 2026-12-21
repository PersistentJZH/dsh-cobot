import { randomUUID, type X509Certificate } from 'node:crypto'
import type { Socket } from 'node:net'
import qrcode from '#bond-qr'
import { lanAddresses, prepareLan, type LanConfig } from './access/lan.ts'
import { revealCertificate } from './access/reveal.ts'
import { QuickTunnel, tunnelSupported, type HttpPublisher, type PublishedEndpoint } from './access/quick-tunnel.ts'
import { check, MobileError, type Binding, type Kind } from './contracts.ts'
import { Devices } from './devices.ts'
import type { Service } from './gateway.ts'
import { listener, type Audit, type Open } from './http.ts'

type Options = {
  directory?: string
  reveal?: typeof revealCertificate
  now?: () => number
  publisher?: HttpPublisher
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
  valid?: () => boolean
  expiresAt?: number
  timer?: NodeJS.Timeout
  error?: string
}
const reasons = ['lan_address', 'lan_certificate', 'lan_automatic', 'tunnel_unsupported', 'tunnel_missing', 'tunnel_version',
  'tunnel_rate_limited', 'tunnel_denied', 'tunnel_service', 'tunnel_network',
  'tunnel_failed', 'tunnel_timeout', 'tunnel_changed', 'tunnel_lost', 'tunnel_exit', 'tunnel_cleanup']

function reason(error: unknown) {
  return error instanceof Error && reasons.includes(error.message) ? error.message : 'unavailable'
}

function minutes(value: unknown, fallback: number, max: number) {
  if (value === undefined) return fallback
  check(typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= max)
  return value
}

type LanSetup = LanConfig | { automatic: true; address: string }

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

function image(origin: URL, invite: string) {
  const qr = qrcode(0, 'M')
  qr.addData(origin.origin + '/#invite=' + invite)
  qr.make()
  return qr.createDataURL(6)
}

export class MobileRuntime {
  private readonly instances = new Map<Kind, Instance>()
  private readonly connections = new Set<Socket>()
  private readonly log: Audit[] = []
  private readonly service: Service
  private readonly now: () => number
  private readonly options: Options
  private closed = false

  constructor(service: Service, options: Options = {}) {
    this.service = service
    this.options = options
    this.now = options.now ?? Date.now
  }

  private audit = (event: Audit) => {
    if (this.closed) return
    this.log.push(event)
    if (this.log.length > 200) this.log.shift()
  }

  private record(kind: Kind, action: string, at: number, code = 'ok') {
    this.audit({ kind, action, at, code, id: randomUUID(), ms: Math.max(0, this.now() - at), allowed: code === 'ok' })
  }

  private live(instance: Instance) {
    return !this.closed && !instance.stop.signal.aborted && this.instances.get(instance.kind) === instance
  }

  private valid(instance: Instance) {
    if (!this.live(instance)) return false
    if (instance.expiresAt !== undefined && this.now() >= instance.expiresAt) {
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
    else instance.entry?.devices.sweep(binding)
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

  private async publish(instance: Instance, duration: number, config?: LanSetup) {
    const { kind } = instance
    const lan = config && await this.prepare(instance, config)
    if (!this.live(instance)) return
    instance.valid = lan?.valid
    instance.server = listener({
      kind, now: this.now, service: this.service, connections: this.connections, audit: this.audit,
      open: () => instance.state === 'ready' && this.valid(instance) ? instance.entry : undefined,
      failed: () => { if (this.live(instance)) void this.stop(instance, 'unavailable') },
    }, lan?.options)
    const port = await instance.server.listen(config?.address ?? '127.0.0.1')
    if (!this.valid(instance)) return
    let origin: URL
    if (lan) {
      origin = new URL('https://' + lan.hostname + ':' + port)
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
      instance.expiresAt = this.now() + duration * 60_000
    }
    this.sweep(instance, this.service.binding())
    if (!this.live(instance)) return
    const devices = new Devices(kind, instance.expiresAt ?? Infinity, this.now)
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
    const duration = minutes(input.minutes, 60, 1440)
    const instance: Instance = {
      kind, instanceId: randomUUID(), state: 'starting', stop: new AbortController(), requests: new AbortController(),
    }
    this.instances.set(kind, instance)
    instance.timer = setInterval(() => this.sweep(instance, this.service.binding()), 1000).unref()
    instance.starting = this.publish(instance, duration, config)
    void instance.starting.catch(error => {
      if (this.live(instance)) void this.stop(instance, reason(error))
    })
  }

  private stop(instance: Instance, error?: string): Promise<void> {
    if (instance.stopping) return instance.stopping
    // Invalidate synchronously, including requests suspended inside Bond.
    instance.state = 'stopping'
    clearInterval(instance.timer)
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

  private status(qr?: string, compact = false) {
    const binding = !compact || this.instances.size ? this.service.binding() : undefined
    const status = (kind: Kind) => {
      const instance = this.instances.get(kind)
      if (!instance) return { state: 'off', devices: [] }
      this.sweep(instance, binding)
      const { state, error, expiresAt, entry, instanceId, root } = instance
      const certificate = root && !compact && state === 'ready' ? {
        fingerprint: root.fingerprint256, expiresAt: +root.validToDate,
      } : undefined
      return { state, error, expiresAt, instanceId, certificate, origin: entry?.origin.origin,
        devices: [], ...entry?.devices.status() }
    }
    return {
      addresses: compact ? [] : lanAddresses(), tunnelSupported: tunnelSupported || !!this.options.publisher,
      binding: binding && { workspaces: binding.workspaces, apps: binding.apps, control: binding.control },
      lan: status('lan'), tunnel: status('tunnel'), audit: compact ? [] : this.log.slice(-20).reverse(), qr,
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
    if (op === 'status') return this.status(undefined, input.compact === true)
    if (op === 'stopAll') {
      await this.stopAll()
      return this.status()
    }
    check(kind === 'lan' || kind === 'tunnel')
    check(typeof op === 'string' && ['start', 'stop', 'invite', 'approve', 'deny', 'revoke', 'revealCertificate'].includes(op))
    const at = this.now()
    let qr: string | undefined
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
              check(kind === 'lan' && instance.root && input.ifEmpty === instance.instanceId &&
                !status.inviteUntil && !status.pending && !status.devices.length, 409, 'conflict')
            }
            qr = image(origin, devices.invite(binding))
          } else {
            const { code, role = 'view' } = input
            check(typeof id === 'string' && typeof code === 'string' && /^\d{6}$/.test(code))
            check(role === 'view' || role === 'control')
            devices.approve(id, code, role, minutes(input.idleMinutes, 15, 60), binding)
          }
        }
      }
      this.record(kind, op, at)
      return this.status(qr)
    } catch (error) {
      const failure = error instanceof MobileError ? error : new MobileError(503, 'unavailable')
      this.record(kind, op, at, failure.code)
      throw failure
    }
  }

  async close() {
    this.closed = true
    await this.stopAll()
    this.log.length = 0
  }
}
