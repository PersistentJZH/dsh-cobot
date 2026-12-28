import WebSocket from '#cobot-ws'
import { downLimit, upLimit } from '../protocol/link.ts'
import { hostRecoveryMs } from '../protocol/resume.ts'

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
  if (['ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'EPIPE', 'EAI_AGAIN', 'ENETUNREACH', 'EHOSTUNREACH',
    'ENETDOWN', 'ENOTFOUND', 'EADDRNOTAVAIL'].includes(code) ||
    error.message === 'Opening handshake has timed out' || /^Unexpected server response: 50[234]$/.test(error.message)) {
    return 'relay_network'
  }
  return 'relay_connect'
}

type Events = {
  dial: typeof dial
  now(): number
  checkGrant(): void
  retained?: boolean
  disconnected(): void
  restored(): void
  failed(error: 'relay_certificate' | 'relay_lost'): void
  message(data: WebSocket.RawData, binary: boolean): void
}

// Replace only the outbound transport. Grants, device trust, receipts and
// permissions remain owned by the original desktop session.
export function relaySocket(first: WebSocket, config: { url: string; token: string }, room: string, events: Events) {
  const { url } = config
  const token = Buffer.from(config.token, 'hex')
  config.token = ''
  let active: WebSocket | undefined
  let registered = false, closed = false, supported = false, approved = false
  let until: number | undefined
  let attempts = 0
  let timer: NodeJS.Timeout | undefined
  let heartbeat: NodeJS.Timeout | undefined
  let connected!: () => void, refused!: (error: Error) => void
  const ready = new Promise<void>((resolve, reject) => { connected = resolve; refused = reject })

  function release(clean: boolean) {
    clearTimeout(timer)
    clearInterval(heartbeat)
    const ws = active
    active = undefined
    if (clean && ws?.readyState === WebSocket.OPEN && !ws.bufferedAmount) {
      // A fresh registration can otherwise race the previous host still
      // occupying the relay's only slot. dial() bounds the close handshake.
      const finished = new Promise<void>(resolve => ws.once('close', () => resolve()))
      ws.close(1000)
      return finished
    }
    ws?.terminate()
  }

  function close(reason = 'relay_connect') {
    if (closed) return
    closed = true
    const finished = release(true)
    token.fill(0)
    refused(Error(reason))
    return finished
  }

  function fail(reason = 'relay_connect') {
    if (closed) return
    close(reason)
    if (registered) events.failed(reason === 'relay_certificate' ? reason : 'relay_lost')
  }

  function valid() {
    if (closed) return false
    if (until === undefined) return true
    try {
      if (events.now() < until) {
        events.checkGrant()
        return !closed
      }
    } catch { /* Expiry, policy change or revocation ends recovery. */ }
    fail()
    return false
  }

  function retry() {
    if (closed) return
    // A desktop restart can race the previous host socket or the network.
    // Retry only an already approved retained slot, never a fresh link.
    if (!approved || (registered ? !supported : !events.retained)) return fail()
    release(false)
    if (until === undefined) {
      until = events.now() + hostRecoveryMs
      events.disconnected()
    }
    if (!valid()) return
    const wait = Math.min(30_000, 1000 * 2 ** Math.min(attempts++, 5), until - events.now())
    timer = setTimeout(() => {
      if (!valid()) return
      try { connect(events.dial(url), true) } catch { fail() }
    }, wait).unref()
  }

  function connect(ws: WebSocket, restore: boolean) {
    active = ws
    let sent = false, online = false, tick = events.now()
    timer = setTimeout(() => {
      if (ws !== active) return
      if (restore) retry()
      else fail(sent ? 'relay_connect' : 'relay_network')
    }, 22_000).unref()
    ws.on('error', error => {
      if (ws !== active) return
      const reason = handshakeError(error)
      if (reason === 'relay_certificate') return fail(reason)
      if (online && (error as NodeJS.ErrnoException).code?.startsWith('WS_ERR_')) return fail()
      if (online || (restore && reason === 'relay_network')) return retry()
      fail(sent ? 'relay_connect' : reason)
    })
    ws.on('close', code => {
      if (ws !== active) return
      if ((online || restore) && [1001, 1006, 1011, 1012, 1013, 1014, 4009].includes(code)) retry()
      else fail()
    })
    ws.on('open', () => {
      if (ws !== active || !valid()) return
      sent = true
      ws.send(JSON.stringify({ type: 'host', token: token.toString('hex'), room, resume: true, ...(restore && { restore: true }) }))
    })
    ws.on('pong', () => { tick = events.now() })
    ws.on('message', (data, binary) => {
      if (ws !== active) return
      if (online) return events.message(data, binary)
      try {
        const reply = !binary && JSON.parse(data.toString())
        if (reply.type !== 'ready' || reply.resume !== true || (restore && reply.restore !== true)) return fail()
        if (!valid()) return
        supported = reply.restore === true
        if (!supported) token.fill(0)
        clearTimeout(timer)
        tick = events.now()
        registered = online = true
        until = undefined
        attempts = 0
        heartbeat = setInterval(() => {
          if (ws !== active) return
          if (events.now() - tick > 60_000 || ws.readyState !== WebSocket.OPEN) return retry()
          ws.ping()
        }, 20_000).unref()
        if (restore) events.restored()
        connected()
      } catch { fail() }
    })
  }

  connect(first, events.retained === true)
  return {
    ready, close, valid,
    approve() { approved = true },
    get supportsRestore() { return supported },
    get autoReconnect() { return approved && supported },
    get reconnectUntil() { return until },
    send(data: string | Uint8Array) {
      // A write can finish between the TCP teardown and the close event.
      // Its receipt stays on the device. Let the close code decide if we
      // reconnect, instead of promoting this race to a permanent failure.
      if (active?.readyState !== WebSocket.OPEN) {
        if (!approved) throw Error('relay_lost')
        return
      }
      if (active.bufferedAmount > downLimit) throw Error('relay_lost')
      active.send(data)
    },
  }
}
