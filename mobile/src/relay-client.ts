import nacl from 'tweetnacl'
import { channel, parseOffer, relayURL, type PhoneAction } from '../../src/mobile/protocol/link.ts'
import { bytes, challenge, contact, hex, type Contact, type PhoneIdentity } from '../../src/mobile/protocol/identity.ts'
import { grantKey, hostRecoveryMs, unwrapKeys, validGrantTime, wrapKeys, type Resume } from '../../src/mobile/protocol/resume.ts'
import type { LiveView as Snapshot } from './LiveScreen'

type Role = Snapshot['role']
type ReconnectListener = (reconnecting: boolean, waitingForHost: boolean) => void

export interface RelayClient {
  readonly role: Role
  subscribe(fn: (view: Snapshot) => void): () => void
  onReconnect(fn: ReconnectListener): () => void
  setActive(active: boolean): void
  request(action: PhoneAction, data: Record<string, unknown>): Promise<{ status?: string }>
  close(): void
}

type Phase = 'opening' | 'identifying' | 'signing' | 'requesting' | 'pending' | 'resuming' | 'syncing' | 'live' | 'paused' | 'closed'

// Closing a socket alone leaves the grant available for reconnection.
export async function disconnectRelay(client: Pick<RelayClient, 'request' | 'close'>) {
  try {
    await client.request('logout', {})
    return true
  } catch {
    return false
  } finally {
    client.close()
  }
}

// The invitation is consumed once. Only an approved grant or a trusted
// device can reconnect. No command is queued or replayed on reconnection.
export function openPhone(
  raw: string | Resume | Contact,
  onCode: (value: string, fingerprint?: string) => void,
  onClose: () => void,
  signal: AbortSignal,
  random: () => Uint8Array,
  dial: (url: string) => WebSocket,
  remember?: (value: Resume) => void,
  identity?: PhoneIdentity,
) {
  return new Promise<RelayClient>((resolve, reject) => {
    if (signal.aborted) throw Error('closed')
    let offer = typeof raw === 'string' ? parseOffer(raw) : undefined
    let grant = typeof raw !== 'string' && 'key' in raw ? raw : undefined
    let known = typeof raw !== 'string' && 'hostKey' in raw ? contact(raw, raw.url) : undefined
    if (known && (!identity || grant)) throw Error('invalid_contact')
    const { url, room } = (offer ?? grant ?? known)!
    if (relayURL(url) !== url || !/^[A-Za-z0-9_-]{43}$/.test(room)) throw Error('invalid_offer')
    let key = grant && grantKey(grant.key, grant.expiresAt)
    let phase: Phase = 'paused'
    let role: Role = 'view'
    let view: Snapshot | undefined
    let ws: WebSocket | undefined
    let codec: ReturnType<typeof channel> | undefined
    let active = true, connected = false, reconnecting = !!(grant || known?.auto)
    let serial = 0, retries = 0
    const listeners = new Set<(value: Snapshot) => void>()
    const states = new Set<ReconnectListener>()
    let hostDeadline: number | undefined
    const inflight = new Map<number, { finish: (data: any, error?: Error) => void }>()
    let timer: ReturnType<typeof setTimeout> | undefined
    let expiry: ReturnType<typeof setTimeout> | undefined
    let ephemeral: ReturnType<typeof nacl.box.keyPair.fromSecretKey> | undefined
    let saving = false

    function release() {
      clearTimeout(timer)
      const previous = ws
      ws = undefined
      codec?.close()
      codec = undefined
      ephemeral?.secretKey.fill(0)
      ephemeral = undefined
      view = undefined
      for (const pending of inflight.values()) pending.finish(undefined, Error('closed'))
      try { previous?.close() } catch {}
    }

    function close() {
      if (phase === 'closed') return
      phase = 'closed'
      clearTimeout(expiry)
      release()
      key?.fill(0)
      grant = undefined
      listeners.clear()
      states.clear()
      signal.removeEventListener('abort', close)
      reject(Error('closed'))
    }

    function lost() {
      if (phase === 'closed') return
      close()
      if (connected) onClose()
    }

    // A 30-day device approval exceeds the signed 32-bit browser timer limit.
    function expireAt(deadline: number | null) {
      clearTimeout(expiry)
      if (deadline === null) return
      const remaining = deadline - Date.now()
      if (remaining <= 0) return lost()
      expiry = setTimeout(() => expireAt(deadline), Math.min(remaining, 0x7fffffff))
    }

    function lease(value: Resume) {
      if (!validGrantTime(value.expiresAt)) return lost()
      grant = value
      remember?.(value)
      expireAt(value.expiresAt)
    }

    function status(value: boolean, hostMissing = false) {
      const wasWaiting = hostDeadline !== undefined
      if (!value) hostDeadline = undefined
      else if (hostMissing) hostDeadline ??= Date.now() + hostRecoveryMs
      if (value === reconnecting && wasWaiting === (hostDeadline !== undefined)) return
      reconnecting = value
      for (const fn of states) fn(value, hostDeadline !== undefined)
    }

    function pause(hostMissing = false) {
      if (phase === 'closed') return
      if (!grant && !known?.auto) return lost()
      if (!validGrantTime(grant ? grant.expiresAt : known?.expiresAt)) return lost()
      phase = 'paused'
      release()
      status(true, hostMissing)
      if (active) timer = setTimeout(start, Math.min(8000, 400 * 2 ** Math.min(retries++, 5)))
    }

    function watch(ms: number) {
      clearTimeout(timer)
      timer = setTimeout(pause, ms)
    }

    const client: RelayClient = {
      get role() { return role },
      subscribe(listener) {
        if (phase === 'closed') throw Error('closed')
        listeners.add(listener)
        if (view && phase === 'live') listener(view)
        return () => listeners.delete(listener)
      },
      onReconnect(fn) {
        states.add(fn)
        fn(reconnecting, hostDeadline !== undefined)
        return () => states.delete(fn)
      },
      setActive(value) {
        if (phase === 'closed') return
        active = value
        if (!active && phase !== 'paused') pause()
        else if (active && phase === 'paused') start()
      },
      request(action, data) {
        return new Promise((accept, deny) => {
          // Reserve one slot for revocation, including while the approved
          // session is waiting for its first snapshot.
          const logout = action === 'logout'
          const ready = phase === 'live' || (logout && phase === 'syncing')
          if (!ready || !ws || !codec || inflight.size >= (logout ? 13 : 12)) throw Error('unavailable')
          const id = ++serial
          const timeout = setTimeout(() => finish(undefined, Error('timeout')), 15000)
          function finish(value: any, error?: Error) {
            clearTimeout(timeout)
            inflight.delete(id)
            if (error) deny(error)
            else accept(value)
          }
          inflight.set(id, { finish })
          try {
            ws.send(codec.seal({ id, action, data }).buffer)
          } catch {
            pause()
          }
        })
      },
      close,
    }

    function ready() {
      if (connected || saving || phase === 'closed') return
      connected = true
      resolve(client)
    }

    function start() {
      if (phase !== 'paused' || !active) return
      if (grant && !validGrantTime(grant.expiresAt)) return lost()
      if (!grant && known && !validGrantTime(known.expiresAt)) return lost()
      clearTimeout(timer)
      phase = 'opening'
      let socket: WebSocket
      try {
        socket = ws = dial(url)
        socket.binaryType = 'arraybuffer'
      } catch {
        return pause()
      }
      watch(15000)
      socket.onopen = () => {
        if (ws !== socket) return
        try {
          socket.send(JSON.stringify({ type: 'phone', room, ...((grant || known?.auto) && { resume: true }) }))
        } catch {
          pause()
        }
      }
      socket.onerror = () => { if (ws === socket) pause() }
      socket.onclose = (event) => {
        if (ws !== socket) return
        // 4009 means an occupied slot. 4010 means the relay is waiting for
        // the original desktop. Only a fresh authenticated snapshot ends
        // recovery. A suspended handset may return after the desktop did.
        // A restarted desktop can re-register the signed device's room.
        // Until it does, a relay without a live host may close with 1008.
        if (known?.auto && (event.code === 1008 || event.code === 4010)) return pause(true)
        const missing = event.code === 4010
        if (event.code === 1008 || (missing && hostDeadline !== undefined && Date.now() >= hostDeadline)) lost()
        else pause(missing)
      }
      socket.onmessage = (event) => {
        if (ws !== socket) return
        try {
          receive(socket, event.data)
        } catch {
          lost()
        }
      }
    }

    function pair(socket: WebSocket, invite: string, signature?: Uint8Array) {
      if (!ephemeral || !codec) return lost()
      const body = codec.seal({ type: 'pair', invite, resume: true,
        ...(signature && { publicKey: identity?.publicKey, signature: hex(signature), ...(identity?.auto && { auto: true }) }) })
      const hello = new Uint8Array(32 + body.length)
      hello.set(ephemeral.publicKey)
      hello.set(body, 32)
      phase = 'requesting'
      socket.send(hello.buffer)
    }

    function sign(socket: WebSocket, hostKey: Uint8Array, invite?: string) {
      if (!identity || !ephemeral || !codec) return lost()
      const phone = ephemeral.publicKey
      phase = 'signing'
      const message = challenge(invite ? 'enroll' : 'phone', url, room, phone, hostKey)
      void identity.sign(message).then(signature => {
        if (ws !== socket || !codec || phase !== 'signing') return
        if (invite) return pair(socket, invite, signature)
        phase = 'requesting'
        socket.send(codec.seal({ type: 'identify', signature: hex(signature) }).buffer)
      }).catch(() => { if (ws === socket) lost() })
    }

    function receive(socket: WebSocket, data: unknown) {
      if (phase === 'opening') {
        if (typeof data !== 'string' || JSON.parse(data).type !== 'ready') return lost()
        const secret = random()
        ephemeral = nacl.box.keyPair.fromSecretKey(secret)
        secret.fill(0)
        if (key) {
          phase = 'resuming'
          const nonce = random().slice(0, 24)
          socket.send(wrapKeys(nacl.secretbox, key, nonce, ephemeral.publicKey).buffer)
        } else if (known) {
          phase = 'identifying'
          socket.send(Uint8Array.from(ephemeral.publicKey).buffer)
        } else {
          if (!offer) return lost()
          codec = channel(nacl, 'phone', ephemeral.secretKey, offer.publicKey)
          ephemeral.secretKey.fill(0)
          const { publicKey, invite } = offer
          offer = undefined
          if (identity) return sign(socket, publicKey, invite)
          pair(socket, invite)
        }
        return
      }
      if (!(data instanceof ArrayBuffer)) return lost()
      const frame = new Uint8Array(data)
      if (phase === 'identifying') {
        if (!known || !ephemeral || frame.length !== 96 || Date.now() >= known.expiresAt) return lost()
        const host = frame.subarray(0, 32)
        if (!nacl.sign.detached.verify(challenge('host', url, room, ephemeral.publicKey, host),
          frame.subarray(32), bytes(known.hostKey))) return lost()
        codec = channel(nacl, 'phone', ephemeral.secretKey, host)
        ephemeral.secretKey.fill(0)
        return sign(socket, host)
      }
      if (phase === 'resuming') {
        if (!key || !ephemeral) return lost()
        const host = unwrapKeys(nacl.secretbox, key, frame, ephemeral.publicKey)
        codec = channel(nacl, 'phone', ephemeral.secretKey, host)
        ephemeral.secretKey.fill(0)
        phase = 'syncing'
        socket.send(codec.seal({ type: 'resume' }).buffer)
        watch(35000)
        return
      }
      if (!codec) return lost()
      const msg = codec.open(frame)
      if (phase === 'requesting' && !known?.auto) {
        if (msg.type !== 'code' || typeof msg.code !== 'string' || !/^\d{6}$/.test(msg.code)) return lost()
        phase = 'pending'
        watch(65000)
        onCode(msg.code, identity?.fingerprint)
        return
      }
      if (phase === 'pending' || (phase === 'requesting' && known?.auto)) {
        if (msg.type !== 'paired' || !['view', 'control'].includes(msg.role)) return lost()
        if (msg.contact) {
          if (!identity || known) return lost()
          const approved = contact(msg.contact, url)
          if (approved.auto) {
            if (!identity.auto || approved.room !== room || msg.resume !== undefined ||
                !Number.isSafeInteger(msg.expiresAt) || msg.expiresAt <= Date.now()) return lost()
            known = approved
          }
          saving = true
          void identity.save(approved).then(() => { saving = false; ready() }).catch(lost)
        }
        if (known?.auto) {
          if (msg.resume !== undefined || !Number.isSafeInteger(msg.expiresAt) || msg.expiresAt <= Date.now()) return lost()
          expireAt(Math.min(known.expiresAt, msg.expiresAt))
        } else if (msg.resume !== undefined) {
          key = grantKey(msg.resume, msg.expiresAt)
          lease({ url, room, key: msg.resume, expiresAt: msg.expiresAt })
        }
        role = msg.role
        phase = 'syncing'
        watch(35000)
        ready()
        return
      }
      if (msg.type === 'response') {
        const error = msg.error ? Object.assign(Error('request_failed'), { code: msg.error }) : undefined
        inflight.get(msg.id)?.finish(msg.data, error)
        return
      }
      const update = msg.data
      if (msg.type !== 'update' || !['view', 'control'].includes(update.role)) return lost()
      role = update.role
      if (typeof update.append === 'string') {
        if (!view) return lost()
        view = { ...view, role, expiresAt: update.expiresAt, draft: view.draft + update.append }
      } else {
        if (!Array.isArray(update.messages) || !Array.isArray(update.tasks)) return lost()
        view = update as Snapshot
      }
      if (grant && grant.expiresAt !== update.expiresAt) lease({ ...grant, expiresAt: update.expiresAt })
      if (!view) return
      phase = 'live'
      retries = 0
      watch(35000)
      for (const listener of listeners) listener(view)
      status(false)
    }

    signal.addEventListener('abort', close, { once: true })
    if (grant) {
      lease(grant)
      ready()
    } else if (known?.auto) {
      expireAt(known.expiresAt)
      ready()
    }
    start()
  })
}
