import { randomUUID } from 'node:crypto'
import { lstatSync, readFileSync } from 'node:fs'
import { createServer as http, type IncomingMessage, type ServerResponse } from 'node:http'
import { createServer as https, type ServerOptions } from 'node:https'
import type { Socket } from 'node:net'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { check, MobileError, parse, routes, type Kind } from './contracts.ts'
import { Limit, type Devices } from './devices.ts'
import type { Audit } from './audit.ts'
import { dispatch } from './gateway.ts'
import { operationCode, type Service } from './operations.ts'

const maxBytes = 16 * 1024
const base = '/mobile/v1/'
const headers = {
  'cache-control': 'no-store',
  'content-security-policy': "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; " +
    "manifest-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'cross-origin-resource-policy': 'same-origin',
  'x-frame-options': 'DENY',
  'permissions-policy': 'camera=(self), microphone=(), geolocation=()',
}

// Preload only the built allowlist. No request path ever reaches the filesystem.
export function assets(dir = new URL('../../dist/mobile-web/', import.meta.url)) {
  // A trailing separator can make lstat follow a directory symlink.
  check(lstatSync(resolve(fileURLToPath(dir))).isDirectory(), 503, 'unavailable')
  const files = new Map<string, { mime: string; data: Buffer }>()
  for (const [path, file, mime] of [
    ['/', 'index.html', 'text/html'], ['/app.css', 'app.css', 'text/css'], ['/app.js', 'app.js', 'text/javascript'],
    ['/manifest.webmanifest', 'manifest.webmanifest', 'application/manifest+json'], ['/icon.png', 'icon.png', 'image/png'],
  ]) {
    const url = new URL(file, dir)
    check(lstatSync(url).isFile(), 503, 'unavailable')
    files.set(path, { mime, data: readFileSync(url) })
  }
  return files
}

function header(request: IncomingMessage, key: string) {
  const values = request.headersDistinct[key]
  check(!values || values.length === 1)
  return values?.[0] ?? ''
}

function json(request: IncomingMessage) {
  return new Promise<unknown>((resolve, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    const timeout = setTimeout(() => reject(new MobileError(408, 'timeout')), 5000).unref()
    request.on('close', () => clearTimeout(timeout))
    request.on('error', reject)
    request.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > maxBytes) {
        request.pause()
        reject(new MobileError(413, 'too_large'))
      } else chunks.push(chunk)
    })
    request.on('end', () => {
      clearTimeout(timeout)
      try {
        resolve(JSON.parse(new TextDecoder('utf8', { fatal: true }).decode(Buffer.concat(chunks))))
      } catch {
        reject(new MobileError(400, 'invalid_input'))
      }
    })
  })
}

export type { Audit } from './audit.ts'
export type Open = { origin: URL; devices: Devices; signal: AbortSignal }
type Options = {
  kind: Exclude<Kind, 'relay'>
  service: Service
  open(): Open | undefined
  now(): number
  audit(event: Audit): void
  connections: Set<Socket>
  failed(): void
}

export function listener(options: Options, tls?: ServerOptions) {
  const files = assets()
  const { now, kind, connections } = options
  const sockets = new Set<Socket>()
  const starts = new Limit(), claims = new Limit(), pages = new Limit()
  const limits = {
    maxHeaderSize: maxBytes, headersTimeout: 5000, requestTimeout: 10_000, connectionsCheckingInterval: 500,
    keepAliveTimeout: 5000,
  }
  check(kind === 'lan' ? tls : !tls)
  const server = tls ? https({ ...tls, ...limits }) : http(limits)
  server.maxConnections = 32
  server.maxHeadersCount = 0 // Count every header within the byte limit, including duplicates.
  server.on('connection', (socket: Socket) => {
    if (connections.size >= 48) return socket.destroy()
    sockets.add(socket)
    connections.add(socket)
    socket.on('close', () => {
      sockets.delete(socket)
      connections.delete(socket)
    })
  })
  server.on('clientError', (error: NodeJS.ErrnoException, socket) => {
    if (!socket.writable) return socket.destroy()
    const status = error.code === 'HPE_HEADER_OVERFLOW' ? '413 Payload Too Large' : '400 Bad Request'
    socket.end('HTTP/1.1 ' + status + '\r\nCache-Control: no-store\r\nConnection: close\r\nContent-Length: 0\r\n\r\n')
  })
  server.on('request', handle)
  server.on('checkContinue', handle)
  server.on('checkExpectation', handle)

  async function handle(req: IncomingMessage, res: ServerResponse) {
    const at = now(), id = randomUUID()
    let device: string | undefined
    let action = 'request', code = 'ok'
    const disconnected = new AbortController()
    res.on('close', () => disconnected.abort())
    res.on('error', () => res.destroy())
    for (const [name, value] of Object.entries(headers)) res.setHeader(name, value)
    res.setHeader('content-type', 'application/json; charset=utf-8')
    function reply(data: object, cookies: string[] = [], status = 200) {
      if (code === 'ok') code = operationCode(action, data)
      if (res.destroyed) return
      if (cookies.length) res.setHeader('set-cookie', cookies)
      res.statusCode = status
      res.end(JSON.stringify(data))
    }
    try {
      const entry = options.open()
      check(entry && !entry.signal.aborted, 503, 'unavailable')
      const { origin, devices } = entry
      const signal = AbortSignal.any([entry.signal, disconnected.signal])
      const ready = () => {
        check(!signal.aborted && options.open() === entry, 503, 'unavailable')
      }
      check(header(req, 'host') === origin.host, 403, 'forbidden')
      if (kind === 'tunnel') check(header(req, 'x-forwarded-proto') === 'https', 403, 'forbidden')
      check(!req.headers.expect && req.headers['content-encoding'] === undefined, 415, 'unsupported')
      check(Number(req.headers['content-length'] ?? 0) <= maxBytes, 413, 'too_large')
      if (req.method === 'GET') {
        action = 'page'
        pages.take(at, 60, 1000)
        const file = files.get(req.url!)
        check(file && !req.headers['transfer-encoding'] && !Number(req.headers['content-length']), 404, 'not_found')
        res.setHeader('content-type', file.mime === 'image/png' ? file.mime : file.mime + '; charset=utf-8')
        res.end(file.data)
        return
      }
      const route = routes.find(value => req.url === base + value)
      check(route && req.method === 'POST', 404, 'not_found')
      action = route
      check(header(req, 'origin') === origin.origin, 403, 'forbidden')
      check(/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(header(req, 'content-type')), 415, 'unsupported')
      if (route === 'pair/start') starts.take(at, 10, 60_000)
      if (route === 'pair/finish') claims.take(at, 8, 1000)
      const input = parse(route, await json(req))
      await dispatch(options.service, devices, input, header(req, 'cookie'), header(req, 'x-cobot-csrf'),
        signal, ready, reply, now, id => { device = id.slice(0, 8) })
    } catch (error) {
      const failure = error instanceof MobileError ? error : new MobileError(503, 'unavailable')
      code = failure.code
      if (!res.headersSent && !res.destroyed) {
        if (!req.complete) res.setHeader('connection', 'close')
        if (failure.status === 429) res.setHeader('retry-after', '1')
        reply({ code, id }, [], failure.status)
      }
    } finally {
      options.audit({ at, id, action, kind, device, code, allowed: code === 'ok', ms: Math.max(0, now() - at) })
    }
  }

  return {
    listen(host: string, port = 0) {
      return new Promise<number>((resolve, reject) => {
        server.once('error', reject)
        server.listen(port, host, () => {
          server.off('error', reject)
          // A bind error belongs to the caller. Only report errors after
          // startup through the live listener's shutdown path.
          server.on('error', () => options.failed())
          const info = server.address()
          if (!info || typeof info === 'string') return reject(new Error('unavailable'))
          resolve(info.port)
        })
      })
    },
    disconnect() {
      for (const socket of sockets) socket.destroy()
    },
    close() {
      return new Promise<void>(resolve => {
        server.close(() => resolve())
        for (const socket of sockets) socket.destroy()
      })
    },
  }
}
