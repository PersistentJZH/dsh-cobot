import { fork, type ChildProcess } from 'node:child_process'
import { get } from 'node:http'
import { tmpdir } from 'node:os'
import type { Readable } from 'node:stream'
import { setTimeout as delay } from 'node:timers/promises'
import { exitReasons } from './tunnel-guard.ts'

type Target = { host: '127.0.0.1'; port: number }
type Lifecycle = { signal: AbortSignal; onHealth(ready: boolean): void }

export type PublishedEndpoint = {
  publicOrigin: URL
  stability: 'temporary' | 'stable'
  closed: Promise<{ reason: string }>
  stop(): Promise<void>
}

export interface HttpPublisher {
  start(target: Target, lifecycle: Lifecycle): Promise<PublishedEndpoint>
}

// Only enable platforms where the parent-death guard has been exercised.
export const tunnelSupported = process.platform === 'darwin'

export class QuickTunnel implements HttpPublisher {
  async start({ host, port }: Target, lifecycle: Lifecycle) {
    if (!tunnelSupported) throw Error('tunnel_unsupported')
    if (lifecycle.signal.aborted || host !== '127.0.0.1' || !Number.isInteger(port) || port < 1 || port > 65535)
      throw Error('tunnel_failed')
    const script = import.meta.url.endsWith('.ts') ? './tunnel-child.ts' : './tunnel-child.js'
    const guard = fork(new URL(script, import.meta.url), [String(port)], {
      cwd: '/', env: { TMPDIR: tmpdir(), ELECTRON_RUN_AS_NODE: '1' },
      detached: true, execArgv: [], stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    })
    return monitorTunnel(guard, lifecycle)
  }
}

function lines(stream: Readable, consume: (line: string) => void) {
  let partial = ''
  let discard = false
  stream.setEncoding('utf8').on('data', (chunk: string) => {
    const parts = chunk.split('\n')
    for (let i = 0; i < parts.length; i++) {
      if (partial.length + parts[i].length > 8192) discard = true
      if (!discard) partial += parts[i]
      if (i === parts.length - 1) break
      if (!discard) consume(partial)
      partial = ''
      discard = false
    }
  }).once('end', () => {
    if (!discard && partial) consume(partial)
  })
}

// Only retain a category. Output can include URLs, hostnames and request details.
function startupIssue(line: string) {
  const status = /\bquick tunnel provisioning failed with status (\d{3})\b/i.exec(line)?.[1]
  if (status === '429' || /\b429 Too Many Requests\b|\berror code:\s*1015\b/i.test(line)) return 'tunnel_rate_limited'
  if (status === '403') return 'tunnel_denied'
  if (status?.startsWith('5')) return 'tunnel_service'
  if (/failed to request quick tunnel|could not lookup srv records|error looking up Cloudflare edge IPs|failed to dial to edge|dial tcp|no such host|i\/o timeout|TLS handshake timeout/i.test(line))
    return 'tunnel_network'
}

export function quickOrigin(token: string) {
  // Validate the raw token before URL normalization can erase a port or path.
  if (/^https:\/\/(?!api\.)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.trycloudflare\.com\/?$/i.test(token))
    return new URL(token)
}

function metric(port: number, path: string, signal: AbortSignal) {
  return new Promise<Record<string, unknown>>((resolve, reject) => {
    // Never follow redirects, forward headers or use a configured fetch proxy.
    get({ host: '127.0.0.1', port, path, signal, agent: false }, response => {
      let body = ''
      response.on('error', reject)
      response.on('data', chunk => {
        body += chunk
        if (body.length > 4096) response.destroy(Error())
      })
      response.on('end', () => {
        try {
          if (response.statusCode !== 200) throw Error()
          resolve(JSON.parse(body))
        } catch { reject(Error()) }
      })
    }).on('error', reject)
  })
}

async function probe(port: number, origin: URL, stop: AbortSignal) {
  const signal = AbortSignal.any([stop, AbortSignal.timeout(2000)])
  try {
    const [ready, { hostname }] = await Promise.all([
      metric(port, '/ready', signal), metric(port, '/quicktunnel', signal),
    ])
    if (typeof hostname !== 'string' || !hostname) return 'lost'
    if (hostname !== origin.hostname && hostname !== origin.origin) return 'changed'
    const n = ready.readyConnections
    return ready.status === 200 && typeof n === 'number' && Number.isInteger(n) && n > 0 ? 'ready' : 'lost'
  } catch { return 'lost' }
}

// stdout and stderr have independent bounded line buffers. No process output
// or request details are included in errors sent to the desktop.
export async function monitorTunnel(guard: ChildProcess, lifecycle: Lifecycle,
  timeout = 30_000, interval = 10_000): Promise<PublishedEndpoint> {
  const controller = new AbortController()
  const { signal } = controller
  let origin: URL | undefined
  let port = 0
  let registered = false
  let published = false
  let issue: string | undefined
  let reason = 'tunnel_exit'
  let notify!: (event: { reason: string }) => void
  const closed = new Promise<{ reason: string }>(resolve => { notify = resolve })
  const timeoutId = setTimeout(() => end('tunnel_timeout'), timeout)
  const cancel = () => end('tunnel_exit')
  function end(code: string) {
    if (signal.aborted) return
    reason = code
    clearTimeout(timeoutId)
    lifecycle.signal.removeEventListener('abort', cancel)
    controller.abort()
    notify({ reason })
    if (guard.connected) guard.send('stop', error => {
      if (error && guard.connected) guard.disconnect()
    })
  }

  const exited = new Promise<boolean>(resolve => {
    guard.once('exit', code => {
      const message = code === null ? undefined : exitReasons[code]
      if (!published && !signal.aborted && (message === 'tunnel_failed' || message === 'tunnel_exit')) {
        // Stop probing immediately, but drain any final diagnostic before
        // reporting a startup failure. stop() bounds this wait.
        guard.once('close', () => resolve(true))
        end('tunnel_failed')
      } else {
        end(message ?? 'tunnel_cleanup')
        resolve(!!message)
      }
    })
    guard.on('error', () => {
      end('tunnel_failed')
      if (!guard.pid) resolve(true)
    })
    guard.once('disconnect', () => { if (published) end('tunnel_exit') })
  })
  async function stop() {
    cancel()
    let timer: NodeJS.Timeout | undefined
    try {
      const deadline = new Promise<boolean>(resolve => { timer = setTimeout(resolve, 6000, false) })
      if (!await Promise.race([exited, deadline])) throw Error('tunnel_cleanup')
    } finally {
      clearTimeout(timer)
    }
  }

  function consume(line: string) {
    if (!published && (!issue || issue === 'tunnel_network')) issue = startupIssue(line) ?? issue
    if (signal.aborted) return
    if (/\bRegistered tunnel connection\b/.test(line)) registered = true
    const match = /\bStarting metrics server on 127\.0\.0\.1:(\d{1,5})\/metrics(?:\s|$)/.exec(line)
    if (match && +match[1] > 0 && +match[1] <= 65535) {
      if (port && port !== +match[1]) return end('tunnel_changed')
      port = +match[1]
    }
    for (const token of line.split(/\s+/)) {
      const url = quickOrigin(token)
      if (!url) continue
      if (origin && origin.origin !== url.origin) return end('tunnel_changed')
      origin = url
    }
  }
  for (const stream of [guard.stdout!, guard.stderr!]) {
    stream.on('error', () => end('tunnel_failed'))
    lines(stream, consume)
  }
  lifecycle.signal.addEventListener('abort', cancel, { once: true })
  if (lifecycle.signal.aborted) cancel()

  let failures = 0
  while (!signal.aborted) {
    if (origin && registered && port) {
      const status = await probe(port, origin, signal)
      if (signal.aborted) break
      if (status === 'changed') { end('tunnel_changed'); break }
      if (status === 'ready') {
        clearTimeout(timeoutId)
        published = true
        void watch(origin).catch(() => end('tunnel_failed'))
        return { publicOrigin: origin, stability: 'temporary', closed, stop }
      }
    }
    await delay(200, undefined, { signal }).catch(() => {})
  }
  await stop()
  if (reason === 'tunnel_failed' && issue) throw Error(issue)
  throw Error(reason)

  async function watch(url: URL) {
    while (!signal.aborted) {
      await delay(interval, undefined, { signal }).catch(() => {})
      if (signal.aborted) break
      const status = await probe(port, url, signal)
      if (signal.aborted) break
      if (status === 'changed') return end('tunnel_changed')
      if (status === 'ready') {
        if (failures) lifecycle.onHealth(true)
        failures = 0
      } else {
        if (++failures === 1) lifecycle.onHealth(false)
        if (failures >= 3) return end('tunnel_lost')
      }
    }
  }
}
