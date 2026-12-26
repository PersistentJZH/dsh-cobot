import { randomBytes } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { isDeepStrictEqual } from 'node:util'
import nacl from '#cobot-box'
import WebSocket from '#cobot-ws'
import { check, MobileError, parse } from '../contracts.ts'
import type { Device, Devices } from '../devices.ts'
import { operationCode, receipt, write, type Service } from '../operations.ts'
import { channel, downLimit, formatOffer, phoneActions, upLimit } from '../protocol/link.ts'
import { bytes, challenge, type Contact } from '../protocol/identity.ts'
import { unwrapKeys, wrapKeys } from '../protocol/resume.ts'
import { fingerprint, type TrustedDevices } from '../trust.ts'
import { readRelayProfile, relayCredentials } from './relay-profile.ts'

export function relayConfig(input: Record<string, unknown>, directory?: string) {
  check(input.confirmed === true, 403, 'forbidden')
  if (input.configured === true) {
    // Re-read at connect time. Never forward a saved token to an edited URL.
    const profile = readRelayProfile(directory)
    check(profile && input.url === profile.url && input.token === undefined, 400, 'relay_config')
    return profile
  }
  return relayCredentials(input.url, input.token)
}

export function dial(url: string) {
  const options = {
    followRedirects: false, handshakeTimeout: 15_000, closeTimeout: 2000, maxPayload: upLimit,
    perMessageDeflate: false, rejectUnauthorized: true,
  }
  return new WebSocket(url, options)
}

// Only return stable codes. Socket errors can contain the relay address.
function handshakeError(error: NodeJS.ErrnoException) {
  const code = error.code ?? ''
  if (/CERT|SELF_SIGNED|UNABLE_TO_(GET_ISSUER|VERIFY_LEAF)|ERR_TLS/.test(code)) return 'relay_certificate'
  if (['ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'EPIPE', 'EAI_AGAIN', 'ENETUNREACH', 'EHOSTUNREACH'].includes(code) ||
    error.message === 'Opening handshake has timed out' || /^Unexpected server response: 50[234]$/.test(error.message)) {
    return 'relay_network'
  }
  return 'relay_connect'
}

type Context = {
  devices: Devices
  service: Service
  signal: AbortSignal
  now(): number
  check(): void
  stopped(error?: 'relay_lost'): void
  record(action: string, code: string, deviceId?: string): void
  trust?: TrustedDevices
  trustedId?: string
}

// One outbound socket per desktop session. The relay cannot select a target
// port, an HTTP path, a workspace, or a different DSH service.
export function openRelay(socket: WebSocket, config: ReturnType<typeof relayConfig>, ctx: Context) {
  const { url } = config
  const { trust, trustedId } = ctx
  function selectedDevice() {
    if (trustedId === undefined) return
    try {
      check(trust)
      return trust.lookup(trustedId, url)
    } catch {
      socket.once('error', () => {})
      socket.terminate()
      throw new MobileError(403, 'forbidden')
    }
  }
  const selected = selectedDevice()
  const room = selected?.room ?? randomBytes(32).toString('base64url')
  const { devices, service, signal, now } = ctx
  let key: Uint8Array | undefined
  let hostKey: Uint8Array | undefined
  let phoneKey: Uint8Array | undefined
  let enroll: string | undefined
  let identity: { fingerprint: string; id?: string; expiresAt?: number } | undefined = selected?.info
  let link: ReturnType<typeof channel> | undefined
  let device: Device | undefined
  let canResume = false
  let grant: Buffer | undefined
  let generation = 0
  let confirming = false
  let dropping = false
  let subscription: AbortController | undefined
  let confirmation: NodeJS.Timeout | undefined
  let running = false
  let loggingOut = false
  let ended = false
  let heartbeat: NodeJS.Timeout | undefined
  let tick = now()
  let connected!: () => void, refused!: (error: Error) => void
  const ready = new Promise<void>((resolve, reject) => { connected = resolve; refused = reject })
  const deadline = setTimeout(() => fail(config.token ? 'relay_network' : 'relay_connect'), 22_000).unref()
  const abort = () => close()
  const binding = () => service.binding()

  function guardTrust() {
    if (identity?.id) {
      const current = trust?.lookup(identity.id, url)
      check(current && current.publicKey === (selected?.publicKey ?? enroll), 403, 'forbidden')
    }
  }

  function close(reason = 'relay_connect') {
    if (ended) return
    ended = true
    clearTimeout(deadline)
    clearInterval(heartbeat)
    config.token = ''
    key?.fill(0)
    grant?.fill(0)
    detach()
    // Revocation is synchronous. Only a phone logout drains its acknowledgment.
    if (loggingOut) socket.close(1000)
    else socket.terminate()
    refused(Error(reason))
    signal.removeEventListener('abort', abort)
  }

  function detach() {
    clearTimeout(confirmation)
    confirming = false
    subscription?.abort()
    subscription = undefined
    link?.close()
    link = undefined
  }

  function drop() {
    detach()
    dropping = true
    socket.send(JSON.stringify({ type: 'drop', generation }))
  }

  function resume(frame: Buffer, current: Device) {
    devices.guard(current, binding())
    check(grant && generation > 0)
    if (!link) {
      const phone = unwrapKeys(nacl.secretbox, grant, frame)
      const pair = nacl.box.keyPair()
      try {
        link = channel(nacl, 'host', pair.secretKey, phone)
      } finally {
        pair.secretKey.fill(0)
      }
      confirming = true
      socket.send(JSON.stringify({ type: 'attached', generation }))
      socket.send(wrapKeys(nacl.secretbox, grant, randomBytes(24), phone, pair.publicKey))
      confirmation = setTimeout(drop, 15_000).unref()
      return
    }
    // The new socket must prove possession of the fresh key before receiving
    // any data. Replaying an earlier attachment cannot open an old stream.
    check(confirming && link.open(frame).type === 'resume')
    clearTimeout(confirmation)
    confirming = false
    startStream(current)
  }

  function fail(reason = 'relay_connect') {
    if (ended) return
    close(reason)
    if (running) ctx.stopped('relay_lost')
  }

  function post(data: object) {
    ctx.check()
    if (!link || ended || socket.readyState !== WebSocket.OPEN || socket.bufferedAmount > downLimit) throw Error()
    socket.send(link.seal(data))
  }

  // The waiting subscription lives next to CoBot. Only changed drafts,
  // fresh snapshots and lease changes need to cross the network.
  function startStream(current: Device) {
    subscription = new AbortController()
    const active = AbortSignal.any([signal, current.stop.signal, subscription.signal])
    void stream(current, active).catch(() => { if (!active.aborted) fail() })
  }

  async function stream(current: Device, active: AbortSignal) {
    const guard = () => { active.throwIfAborted(); ctx.check(); devices.guard(current, binding()) }
    let cursor: string | undefined
    let fullAt = 0, pushedAt = 0
    let previous: object | undefined
    let lastLease = ''
    while (!active.aborted) {
      guard()
      const full = !cursor || now() - fullAt >= 10_000
      const view = await service.view(full ? {} : { cursor, wait: true }, guard, active, current)
      guard()
      if (full) fullAt = now()
      cursor = view.cursor
      const { role, expiresAt } = current
      const lease = role + ':' + expiresAt
      let delta: object | undefined
      if ('messages' in view && view.messages) {
        // Only include fields for the mobile view. Desktop cancellation
        // capabilities and cursor state never cross the relay.
        const { messages, rooms, tasks, draft, running, stats, avatar, workspaces, activeWorkspaceId, activeThreadId } = view
        const snapshot = { messages, rooms, draft, running, stats, avatar, workspaces, activeWorkspaceId, activeThreadId,
          ...(view.permissions && { permissions: { ...view.permissions, cancelReply: false, cancelTask: false } }),
          ...(view.sessionsEnabled && { sessionsEnabled: true }),
          tasks: tasks.map(({ id, title, status, summary, workspaceIds, workspaceStatuses, updatedAt, roomId, phase, stage, archived }) =>
            ({ id, title, status, summary, workspaceIds, workspaceStatuses, updatedAt, roomId, phase, stage, archived })) }
        if (!isDeepStrictEqual(previous, snapshot)) delta = snapshot
        previous = snapshot
      } else if (view.append) {
        previous = undefined
        delta = { append: view.append }
      }
      // Keep cursors and desktop action targets on the computer. When the
      // conversation is idle, send only a small encrypted liveness signal.
      if (delta || lastLease !== lease || now() - pushedAt >= 15_000) {
        post({ type: 'update', data: { ...(delta ?? { append: '' }), role, expiresAt } })
        pushedAt = now()
        lastLease = lease
      }
      await delay(150, undefined, { signal: active })
    }
  }

  async function command(current: Device, msg: Record<string, unknown>, connection: number) {
    const { id, data } = msg
    const action = phoneActions.find(name => name === msg.action)
    check(typeof id === 'number' && Number.isSafeInteger(id) && id > 0 && action)
    const guard = (writing = false) => { ctx.check(); if (writing) guardTrust(); devices.guard(current, binding(), writing) }
    guard()
    const respond = (result: object) => {
      guard()
      if (connection === generation) post({ type: 'response', id, data: result })
      ctx.record(action, operationCode(action, result), current.id)
    }
    try {
      if (action !== 'logout') current.requests.take(now(), 12, 1000)
      if (action === 'activity') {
        current.lastActive = now()
        return respond({ expiresAt: current.expiresAt })
      }
      const op = parse(action, data)
      switch (op.action) {
        case 'logout':
          respond({})
          loggingOut = true
          devices.revoke(current.id)
          return
        case 'result': return respond(receipt(current, op.requestId))
        case 'room':
        case 'sessions':
        case 'session': {
          const active = AbortSignal.any([signal, current.stop.signal, subscription!.signal])
          return respond(await service.readSession(op, () => guard(), active, current))
        }
        case 'createBot':
        case 'createGroup':
        case 'sendRoom':
        case 'sendSession':
        case 'send': {
          const commit = () => guard(true)
          commit()
          const result = await write(current, op, service, commit, AbortSignal.any([signal, current.stop.signal]), now())
          commit()
          return respond(result)
        }
        default: throw new MobileError(400, 'invalid_input')
      }
    } catch (error) {
      guard()
      const code = error instanceof MobileError ? error.code : 'unavailable'
      ctx.record(action, code, current.id)
      if (connection === generation) post({ type: 'response', id, error: code })
    }
  }

  // Selecting an existing identity only replaces the QR exchange. Both
  // devices must still confirm a new code and the desktop chooses a new grant.
  function ask(invite: string, resume: boolean) {
    canResume = resume
    const offer = devices.requestLink(invite, binding)
    post({ type: 'code', ...offer })
    ctx.record('pair/start', 'ok')
  }

  function requestKnown(data: Buffer) {
    check(selected && trust)
    guardTrust()
    if (!link) {
      check(data.length === 32)
      phoneKey = data
      const pair = nacl.box.keyPair()
      hostKey = pair.publicKey
      try { link = channel(nacl, 'host', pair.secretKey, phoneKey) }
      finally { pair.secretKey.fill(0) }
      const signature = trust.sign(selected.info.id, url, challenge('host', url, room, phoneKey, hostKey))
      socket.send(Buffer.concat([hostKey, signature]))
      confirmation = setTimeout(fail, 15_000).unref()
      return
    }
    check(phoneKey && hostKey)
    const msg = link.open(data)
    check(msg.type === 'identify' && nacl.sign.detached.verify(challenge('phone', url, room, phoneKey, hostKey),
      bytes(msg.signature, 64), bytes(selected.publicKey)), 403, 'forbidden')
    clearTimeout(confirmation)
    confirmation = undefined
    const current = binding()
    check(current)
    ask(devices.invite(current), true)
  }

  socket.on('error', error => fail(config.token ? handshakeError(error) : 'relay_connect'))
  socket.on('close', () => fail())
  socket.on('open', () => {
    if (ended) return
    socket.send(JSON.stringify({ type: 'host', token: config.token, room, resume: true }))
    config.token = ''
  })
  socket.on('pong', () => { tick = now() })
  socket.on('message', (data, binary) => {
    if (ended) return
    try {
      if (!running) {
        const reply = !binary && JSON.parse(data.toString())
        check(reply.type === 'ready' && reply.resume === true)
        clearTimeout(deadline)
        tick = now()
        running = true
        heartbeat = setInterval(() => {
          if (now() - tick > 60_000 || socket.readyState !== WebSocket.OPEN) return fail()
          socket.ping()
        }, 20_000).unref()
        connected()
        return
      }
      ctx.check()
      if (!binary && grant && device) {
        const msg = JSON.parse(data.toString())
        check(msg.type === 'detached' && msg.generation === generation + 1)
        generation++
        detach()
        dropping = false
        return
      }
      check(binary && Buffer.isBuffer(data))
      if (device && grant && generation && (!link || confirming)) {
        if (!dropping) {
          try { resume(data, device) } catch { if (!ended) drop() }
        }
        return
      }
      if (selected && !device) return requestKnown(data)
      if (!link) {
        check(key && hostKey && data.length > 48)
        phoneKey = data.subarray(0, 32)
        link = channel(nacl, 'host', key, phoneKey)
        key.fill(0)
        key = undefined
        const msg = link.open(data.subarray(32))
        check(msg.type === 'pair' && typeof msg.invite === 'string')
        if (msg.publicKey !== undefined && trust?.available) {
          check(typeof msg.publicKey === 'string' && nacl.sign.detached.verify(challenge('enroll', url, room, phoneKey, hostKey),
            bytes(msg.signature, 64), bytes(msg.publicKey)), 403, 'forbidden')
          enroll = msg.publicKey
          identity = { fingerprint: fingerprint(msg.publicKey) }
        }
        ask(msg.invite, msg.resume === true)
        return
      }
      check(device)
      const current = generation
      void command(device, link.open(data), current).catch(() => { if (generation === current) fail() })
    } catch { fail() }
  })
  signal.addEventListener('abort', abort, { once: true })
  if (signal.aborted) close()

  return {
    ready,
    close,
    identity() { return identity },
    offer() {
      ctx.check()
      const current = binding()
      check(!selected && !device && !link && !ended && current, 409, 'conflict')
      key?.fill(0)
      const pair = nacl.box.keyPair()
      key = pair.secretKey
      hostKey = pair.publicKey
      return formatOffer(url, room, pair.publicKey, devices.invite(current))
    },
    approved(remember = false) {
      try {
        ctx.check()
        check(link && !device)
        guardTrust()
        device = devices.acceptLink(binding)
        device.stop.signal.addEventListener('abort', () => { if (!ended) ctx.stopped() }, { once: true })
        let contact: Contact | undefined
        if (remember) {
          check(trust && enroll && !selected)
          const result = trust.remember(url, enroll)
          contact = result.contact
          identity = result.info
        } else if (selected) {
          check(trust)
          trust.lookup(selected.info.id, url, true)
        } else identity = undefined
        if (canResume) {
          grant = randomBytes(32)
          socket.send(JSON.stringify({ type: 'retain' }))
        }
        post({ type: 'paired', contact, role: device.role, resume: grant?.toString('hex'), expiresAt: device.expiresAt })
        ctx.record('connected', 'ok', device.id)
        startStream(device)
      } catch { fail(); throw new MobileError(503, 'relay_lost') }
    },
    reconcile() {
      try { guardTrust() } catch { return ctx.stopped() }
      const status = devices.status()
      if (!status.inviteUntil) { key?.fill(0); key = undefined }
      if (link && !device && !status.pending && !(selected && confirmation)) ctx.stopped()
    },
  }
}
