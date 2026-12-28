import { timingSafeEqual } from 'node:crypto'
import { Server } from 'node:http'
import { performance } from 'node:perf_hooks'
import { WebSocket, WebSocketServer } from 'ws'

const MAX_UPLOAD = 32 * 1024
const MAX_DOWNLOAD = 2 * 1024 * 1024
const MAX_BUFFERED = 2 * MAX_DOWNLOAD
const MAX_SOCKETS = 8
const HANDSHAKE_MS = 5000
const RESUME_MS = 15000
const HEARTBEAT_MS = 20000

// A token bucket allows short bursts without storing messages or client addresses.
function budget(perSecond, capacity = perSecond) {
  let balance = capacity
  let last = performance.now()
  return (amount = 1) => {
    const now = performance.now()
    balance = Math.min(capacity, balance + ((now - last) * perSecond) / 1000)
    last = now
    if (amount > balance) return false
    balance -= amount
    return true
  }
}

function equal(value, expected) {
  const actual = Buffer.from(value)
  return actual.length === expected.length && timingSafeEqual(actual, expected)
}

function parseControl(data) {
  if (data.length > 512) return
  try {
    return JSON.parse(data.toString('utf8'))
  } catch {
    return
  }
}

function hello(data, secret) {
  const message = parseControl(data)
  if (typeof message?.room !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(message.room)) return
  const keys = Object.keys(message).length - (message.resume === true ? 1 : 0)
  if (message.type === 'phone' && keys === 2) return message
  if (message.type !== 'host' || typeof message.token !== 'string' || !equal(message.token, secret)) return
  if (keys === 3 || (keys === 4 && message.resume === true && message.restore === true)) return message
}

function allowedOrigin(value) {
  if (!value) return
  // A serialized HTTPS origin only. Never derive policy from Host, Referer or
  // the incoming Origin, or accept a comma-separated list or wildcard.
  try {
    if (/^https:\/\/[a-z0-9.-]+(?::[1-9]\d{0,4})?$/.test(value) && new URL(value).origin === value) return value
  } catch { /* reject malformed configuration without logging its value */ }
  throw new Error('Set COBOT_WEB_ORIGIN to the HTTPS origin of the trusted web client')
}

export function createRelay({ token, webOrigin, nativeOrigin } = {}) {
  if (typeof token !== 'string' || !/^[a-f0-9]{64}$/.test(token) || /^(.{1,32})\1+$/.test(token)) {
    throw new Error('Set COBOT_RELAY_TOKEN using openssl rand -hex 32')
  }
  const web = allowedOrigin(webOrigin)
  const native = allowedOrigin(nativeOrigin)
  const secret = Buffer.from(token)
  const upgrades = budget(4, 16)
  const sockets = new WebSocketServer({
    noServer: true,
    perMessageDeflate: false,
    maxPayload: MAX_DOWNLOAD,
    maxFragments: 1024,
    maxBufferedChunks: 4096,
    closeTimeout: 2000,
    autoPong: false,
  })
  let pair
  // After a process restart or an interrupted approved link the desktop may
  // register again. Keep only this hint, never the previous room or payloads.
  let awaitingHost = true

  // Only a desktop that already approved the phone can retain the room.
  // A generation identifies a vacant slot and its next candidate. Delayed
  // decisions for an earlier socket must never affect a newer one.
  function detach(code) {
    const { phone, host } = pair
    clearTimeout(pair.timer)
    pair.phone = undefined
    pair.attached = false
    if (host.readyState === WebSocket.OPEN) {
      host.send(JSON.stringify({ type: 'detached', generation: ++pair.generation }))
    }
    if (phone.readyState === WebSocket.OPEN) phone.close(code)
  }

  function control(data) {
    const message = parseControl(data)
    if (!message) return false
    const keys = Object.keys(message).length
    if (message.type === 'retain' && keys === 1 && !pair.retained && pair.phone) {
      pair.retained = true
      return true
    }
    const { generation, type } = message
    if (!pair.retained || keys !== 2 || (type !== 'attached' && type !== 'drop') ||
        !Number.isSafeInteger(generation) || generation < 1 || generation > pair.generation) return false
    if (generation !== pair.generation || !pair.phone) return true
    if (type === 'drop') detach(1008)
    else {
      clearTimeout(pair.timer)
      pair.attached = true
    }
    return true
  }

  function connect(ws, req) {
    let role
    let responding = true
    const frames = budget(80)
    let bytes
    const deadline = setTimeout(() => disconnect(1008), HANDSHAKE_MS).unref()
    const heartbeat = setInterval(() => {
      if (ws.readyState !== WebSocket.OPEN) return
      if (!responding) return ws.terminate()
      responding = false
      ws.ping()
    }, HEARTBEAT_MS).unref()

    function disconnect(code, interrupted = false) {
      clearTimeout(deadline)
      clearInterval(heartbeat)
      // Identity checks keep late close events from affecting a replacement pair.
      if (pair?.phone === ws && pair.retained) {
        detach(code)
      } else if (pair?.host === ws || pair?.phone === ws) {
        const peer = pair.host === ws ? pair.phone : pair.host
        awaitingHost = pair.host === ws && pair.retained && interrupted
        clearTimeout(pair.timer)
        pair = undefined
        peer?.close(awaitingHost ? 4010 : code)
      }
      if (ws.readyState === WebSocket.OPEN) ws.close(code)
    }

    ws.on('close', code => disconnect(code === 1008 ? 1008 : 1000, [1001, 1006, 1011, 1012, 1013, 1014].includes(code)))
    ws.on('error', () => disconnect(1008))
    ws.on('pong', () => {
      if (!frames()) return disconnect(1008)
      responding = true
    })
    ws.on('ping', data => {
      if (!frames() || ws.bufferedAmount + data.length > MAX_BUFFERED) return disconnect(1008)
      if (ws.readyState === WebSocket.OPEN) ws.pong(data)
    })
    ws.on('message', (data, binary) => {
      if (ws.readyState !== WebSocket.OPEN) return
      if (!frames()) return disconnect(1008)
      if (!role) {
        const request = !binary && hello(data, secret)
        if (!request) return disconnect(1008)
        if (request.type === 'host') {
          if (req.headers.origin !== undefined) return disconnect(1008)
          const restore = request.restore === true
          if (pair) return disconnect(restore ? 4009 : 1008)
          // Restoring a host never authorizes a phone. The new socket must
          // prove the existing grant to the desktop before receiving frames.
          pair = { room: Buffer.from(request.room), host: ws, resume: request.resume,
            retained: restore, generation: restore ? 1 : 0, attached: !restore }
        } else {
          if (!pair) return disconnect(request.resume && awaitingHost ? 4010 : 1008)
          if (!equal(request.room, pair.room) || Boolean(request.resume) !== pair.retained) return disconnect(1008)
          if (pair.phone || pair.host.readyState !== WebSocket.OPEN) return disconnect(request.resume ? 4009 : 1008)
          pair.phone = ws
          if (pair.retained) {
            pair.timer = setTimeout(() => disconnect(1008), RESUME_MS).unref()
          }
        }
        clearTimeout(deadline)
        role = request.type
        bytes = budget(role === 'host' ? 2 * MAX_DOWNLOAD : 8 * MAX_UPLOAD)
        ws.send(role === 'host' && pair.resume ? '{"type":"ready","resume":true,"restore":true}' : '{"type":"ready"}')
        return
      }

      if (pair?.[role] !== ws) return disconnect(1008)
      if (!binary) {
        if (role !== 'host' || !pair.resume || !control(data)) return disconnect(1008)
        return
      }
      if (!data.length || !bytes(data.length)) return disconnect(1008)
      if (role === 'phone' && data.length > MAX_UPLOAD) return disconnect(1008)
      const peer = role === 'host' ? pair.phone : pair.host
      // Discard in-flight desktop frames while the handset is absent or
      // unverified. There is no outage queue to replay on the next socket.
      if (role === 'host' && pair.retained && (!pair.attached || peer?.readyState !== WebSocket.OPEN)) return
      // Let the host close event decide whether a phone should retry.
      if (role === 'phone' && pair.retained && peer.readyState !== WebSocket.OPEN) return
      if (peer?.readyState !== WebSocket.OPEN || peer.bufferedAmount + data.length > MAX_BUFFERED) return disconnect(1008)
      peer.send(data, { binary: true })
    })
  }

  class RelayServer extends Server {
    close(callback) {
      // Node's HTTP shutdown does not close upgraded sockets.
      for (const ws of sockets.clients) ws.terminate()
      return super.close(callback)
    }
  }
  const server = new RelayServer({ headersTimeout: 5000, requestTimeout: 10000 }, (req, res) => {
    const healthy = req.method === 'GET' && req.url === '/healthz'
    res.writeHead(healthy ? 200 : 404, { 'Cache-Control': 'no-store', 'Content-Type': 'text/plain' })
    res.end(healthy ? 'ok\n' : '')
  })
  server.maxConnections = 32
  server.on('upgrade', (req, socket, head) => {
    function reject(status) {
      socket.on('error', () => socket.destroy())
      socket.end('HTTP/1.1 ' + status + '\r\nConnection: close\r\n\r\n')
    }
    if (req.method !== 'GET' || req.url !== '/v1/link') return reject('404 Not Found')
    const origin = req.headers.origin
    // Desktop and some native stacks omit Origin. React Native may add the
    // destination's HTTPS origin. Browser WebSocket cannot add this header.
    // Neither branch authenticates the device: pairing is always required.
    if (origin !== undefined && origin !== web &&
        !(origin === native && req.headers['x-cobot-native'] === '1')) return reject('403 Forbidden')
    if (!server.listening || sockets.clients.size >= MAX_SOCKETS || !upgrades()) return reject('429 Too Many Requests')
    sockets.handleUpgrade(req, socket, head, connect)
  })
  return server
}
