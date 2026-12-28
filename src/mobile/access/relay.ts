import { randomBytes } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { isDeepStrictEqual } from 'node:util'
import nacl from '#cobot-box'
import type WebSocket from '#cobot-ws'
import { type dial, relaySocket } from './relay-socket.ts'
import { check, MobileError, parse } from '../contracts.ts'
import type { Device, Devices } from '../devices.ts'
import { operationCode, receipt, write, type Service } from '../operations.ts'
import { channel, formatOffer, phoneActions } from '../protocol/link.ts'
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

type Context = {
  devices: Devices
  service: Service
  signal: AbortSignal
  now(): number
  check(starting?: boolean): void
  dial: typeof dial
  stopped(error?: 'relay_lost' | 'relay_certificate'): void
  record(action: string, code: string, deviceId?: string): void
  trust?: TrustedDevices
  trustedId?: string
  profile?: string
  restore?: { id: string; device: Device }
}

// One outbound socket per desktop session. The relay cannot select a target
// port, an HTTP path, a workspace, or a different DSH service.
export function openRelay(first: WebSocket, config: ReturnType<typeof relayConfig>, ctx: Context) {
  const { url } = config
  const { trust, trustedId, restore } = ctx
  function selectedDevice() {
    const id = restore?.id ?? trustedId
    if (id === undefined) return
    try {
      check(trust)
      const selected = trust.lookup(id, url)
      check(!!selected.info.auto === !!restore)
      return selected
    } catch {
      first.once('error', () => {})
      first.terminate()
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
  let identity: { fingerprint: string; id?: string; expiresAt?: number; auto?: boolean; autoRequested?: boolean } | undefined = selected?.info
  let link: ReturnType<typeof channel> | undefined
  let device: Device | undefined = restore?.device
  let canResume = false
  let grant: Buffer | undefined
  let generation = 0
  let confirming = false
  let dropping = false
  let subscription: AbortController | undefined
  let confirmation: NodeJS.Timeout | undefined
  let ended = false
  const socket = relaySocket(first, config, room, {
    dial: ctx.dial, now, message: receive, retained: !!restore,
    checkGrant() {
      ctx.check(true)
      check(device && (grant || identity?.auto))
      guardTrust()
      devices.guard(device, binding())
    },
    disconnected() {
      detach()
      dropping = false
      ctx.record('pause', 'relay_lost', device?.id)
    },
    restored() {
      // The new host registration creates an empty slot. No conversation
      // data can cross it until the phone proves the original grant.
      generation = 1
      ctx.record('resume', 'ok', device?.id)
    },
    failed: ctx.stopped,
  })
  const abort = () => close()
  const binding = () => service.binding()

  function watchDevice(current: Device) {
    current.stop.signal.addEventListener('abort', () => {
      if (ended) return
      ctx.stopped()
    }, { once: true })
  }
  if (device) {
    watchDevice(device)
    socket.approve()
  }

  function guardTrust() {
    if (identity?.id) {
      const current = trust?.lookup(identity.id, url)
      check(current && current.publicKey === (selected?.publicKey ?? enroll) &&
        (!identity.auto || (current.info.auto && current.room === room)), 403, 'forbidden')
    }
  }

  function close() {
    if (ended) return
    ended = true
    const finished = socket.close()
    key?.fill(0)
    grant?.fill(0)
    detach()
    signal.removeEventListener('abort', abort)
    return finished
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
    try { socket.send(JSON.stringify({ type: 'drop', generation })) } catch { fail() }
  }

  function resume(frame: Buffer, current: Device) {
    guardTrust()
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

  function fail() {
    if (!ended) ctx.stopped('relay_lost')
  }

  function post(data: object) {
    ctx.check()
    if (!link || ended) throw Error()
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
          tasks: tasks.map(({ id, title, status, summary, workspaceIds, workspaceStatuses, updatedAt, roomId, phase, stage, archived, canReference }) =>
            ({ id, title, status, summary, workspaceIds, workspaceStatuses, updatedAt, roomId, phase, stage, archived, canReference })) }
        if (!isDeepStrictEqual(previous, snapshot)) delta = snapshot
        previous = snapshot
      } else if (view.append) {
        previous = undefined
        delta = { append: view.append }
      }
      // Keep cursors and desktop action targets on the computer. When the
      // conversation is idle, send only a small encrypted liveness signal.
      if (delta || lastLease !== lease || now() - pushedAt >= 15_000) {
        if (identity?.auto) guardTrust()
        post({ type: 'update', data: { ...(delta ?? { append: '' }), role, expiresAt } })
        pushedAt = now()
        lastLease = lease
      }
      await delay(150, undefined, { signal: active })
    }
  }

  async function command(current: Device, msg: Record<string, unknown>, connection: AbortController) {
    const { id, data } = msg
    const action = phoneActions.find(name => name === msg.action)
    check(typeof id === 'number' && Number.isSafeInteger(id) && id > 0 && action)
    const guard = (writing = false) => { ctx.check(); if (writing) guardTrust(); devices.guard(current, binding(), writing) }
    guard()
    const respond = (result: object) => {
      guard()
      if (identity?.auto && action !== 'logout') guardTrust()
      if (connection === subscription) post({ type: 'response', id, data: result })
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
          try {
            if (identity?.auto && identity.id) {
              trust!.revoke(identity.id, true)
              ctx.record('forget', 'ok', identity.id)
            }
            respond({})
          } finally { devices.revoke(current.id) }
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
      if (connection === subscription) post({ type: 'response', id, error: code })
    }
  }

  // A scan-only contact still needs a new approval. An automatic contact
  // must instead prove its identity for the existing, unexpired grant.
  function ask(invite: string, resume: boolean) {
    canResume = resume
    const offer = devices.requestLink(invite, binding)
    post({ type: 'code', ...offer })
    ctx.record('pair/start', 'ok')
  }

  function requestKnown(data: Buffer, active?: Device) {
    const id = identity?.id, publicKey = selected?.publicKey ?? enroll
    check(id && publicKey && trust)
    guardTrust()
    if (active) devices.guard(active, binding())
    if (!link) {
      check(data.length === 32)
      phoneKey = data
      const pair = nacl.box.keyPair()
      hostKey = pair.publicKey
      try { link = channel(nacl, 'host', pair.secretKey, phoneKey) }
      finally { pair.secretKey.fill(0) }
      const signature = trust.sign(id, url, challenge('host', url, room, phoneKey, hostKey))
      if (active) {
        // Only handshake frames may cross this slot until proof succeeds.
        confirming = true
        socket.send(JSON.stringify({ type: 'attached', generation }))
      }
      socket.send(Buffer.concat([hostKey, signature]))
      confirmation = setTimeout(active ? drop : fail, 15_000).unref()
      return
    }
    check(phoneKey && hostKey)
    const msg = link.open(data)
    check(msg.type === 'identify' && nacl.sign.detached.verify(challenge('phone', url, room, phoneKey, hostKey),
      bytes(msg.signature, 64), bytes(publicKey)), 403, 'forbidden')
    clearTimeout(confirmation)
    confirmation = undefined
    if (active) {
      check(confirming && identity?.auto)
      confirming = false
      trust.lookup(id, url, true)
      post({ type: 'paired', role: active.role, expiresAt: identity.expiresAt })
      ctx.record('resume', 'ok', active.id)
      startStream(active)
      return
    }
    const current = binding()
    check(current)
    ask(devices.invite(current), true)
  }

  function receive(data: WebSocket.RawData, binary: boolean) {
    if (ended) return
    try {
      ctx.check()
      if (!binary && (grant || identity?.auto) && device) {
        const msg = JSON.parse(data.toString())
        check(msg.type === 'detached' && msg.generation === generation + 1)
        generation++
        detach()
        dropping = false
        return
      }
      check(binary && Buffer.isBuffer(data))
      if (device && (grant || identity?.auto) && generation && (!link || confirming)) {
        if (!dropping) {
          try {
            if (identity?.auto) requestKnown(data, device)
            else resume(data, device)
          } catch { if (!ended) drop() }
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
          identity = { fingerprint: fingerprint(msg.publicKey),
            ...(msg.auto === true && msg.resume === true && ctx.profile && socket.supportsRestore && { autoRequested: true }) }
        }
        ask(msg.invite, msg.resume === true)
        return
      }
      // Relay generations restart on host redial. Use a unique subscription
      // to prevent a delayed response from reaching a new phone connection.
      const current = subscription
      check(device && current && link)
      void command(device, link.open(data), current).catch(() => { if (subscription === current) fail() })
    } catch { fail() }
  }
  signal.addEventListener('abort', abort, { once: true })
  if (signal.aborted) close()

  return {
    ready: socket.ready,
    close,
    health() {
      const until = socket.reconnectUntil
      return { autoReconnect: socket.autoReconnect,
        reconnectUntil: until === undefined ? undefined : Math.min(until, device?.expiresAt ?? until),
        phoneConnected: !!subscription && !ended }
    },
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
    approved(remember = false, auto = false) {
      try {
        ctx.check()
        check(link && !device)
        guardTrust()
        device = devices.acceptLink(binding)
        watchDevice(device)
        let contact: Contact | undefined
        if (remember) {
          check(trust && enroll && !selected)
          const current = binding()
          check(current && (!auto || (identity?.autoRequested && ctx.profile)))
          const result = trust.remember(url, enroll, auto ? { room, device, binding: current, profile: ctx.profile! } : undefined)
          contact = result.contact
          identity = result.info
          if (auto) device.limit(contact.expiresAt)
        } else if (selected) {
          check(trust)
          trust.lookup(selected.info.id, url, true)
        } else identity = undefined
        if (canResume) {
          if (!auto) grant = randomBytes(32)
          socket.send(JSON.stringify({ type: 'retain' }))
        }
        post({ type: 'paired', contact, role: device.role, resume: grant?.toString('hex'), expiresAt: device.expiresAt })
        if (canResume) socket.approve()
        ctx.record('connected', 'ok', device.id)
        startStream(device)
      } catch {
        if (auto && identity?.auto && identity.id && !restore) {
          try { trust?.revoke(identity.id, true) } catch { ctx.record('forget', 'unavailable', identity.id) }
        }
        fail()
        throw new MobileError(503, 'relay_lost')
      }
    },
    reconcile() {
      if (!socket.valid()) return
      try { guardTrust() } catch { return ctx.stopped() }
      const status = devices.status()
      if (!status.inviteUntil) { key?.fill(0); key = undefined }
      if (link && !device && !status.pending && !(selected && confirmation)) ctx.stopped()
    },
  }
}
