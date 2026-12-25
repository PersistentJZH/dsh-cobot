import { workspaceRegistry } from './host.ts'
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdtempSync, rmdirSync, unlinkSync } from 'node:fs'
import { createServer, type Server, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { digest } from './domain.ts'
import { queryMemory } from './mcp-query.ts'
import type { ProjectMemory } from './service.ts'
import { readText, writeText } from './state.ts'

type Workspace = { id: string; path: string; title: string }
type Grant = { workspaceId?: string; location?: string; scope: string; token: string }
const grantsKey = 'mcpGrants'
const stdio = fileURLToPath(new URL('../dist/mcp-stdio.js', import.meta.url))

// The live host is the only authority for workspace bindings, source access and
// erasure. A client gets a separate capability for exactly one memory scope.
export class MemoryMcp {
  private memory: ProjectMemory
  private server?: Server
  private endpoint?: string

  constructor(memory: ProjectMemory) {
    this.memory = memory
  }

  private get pointer() { return join(this.memory.state.directory, 'mcp.endpoint') }
  private get grants() { return this.memory.state.get<Grant[]>(grantsKey, []) }

  private resolve(workspaceId?: string) {
    const m = this.memory
    if (!workspaceId) return { scope: 'global' }
    const w: Workspace | undefined = workspaceRegistry(m.ctx)?.get(workspaceId)
    if (!w || m.ctx.get('remoteAccess')?.allows({ kind: 'workspace', id: w.id }) === false) return
    const scope = m.projects.boundId(w.path)
    if (scope && m.enabled(scope)) return { scope, location: digest(w.path) }
  }

  private current(grant: Grant) {
    const target = this.resolve(grant.workspaceId)
    return target && grant.scope === target.scope && grant.location === target.location
  }

  access(workspaceId: string | undefined, allow: boolean) {
    const m = this.memory
    m.state.write(() => {
      if (!m.writable()) throw Error('read_only')
      const grants = this.grants.filter(g => g.workspaceId !== workspaceId)
      if (allow) {
        const target = this.resolve(workspaceId)
        if (!m.active('global') || !m.settings().mcpEnabled || !target) throw Error('project_unavailable')
        grants.push({ workspaceId, ...target, token: 'cobot_mcp_' + randomBytes(32).toString('hex') })
      }
      m.state.set(grantsKey, grants)
    })
  }

  view(workspaces: Workspace[], readOnly: boolean) {
    const m = this.memory
    const enabled = m.settings().mcpEnabled && m.active('global')
    const ready = enabled && !!this.endpoint
    const grants = this.grants
    const row = (w?: Workspace) => {
      const grant = grants.find(g => g.workspaceId === w?.id)
      const available = grant ? !!this.current(grant) : !!this.resolve(w?.id)
      const config = ready && available && grant && !readOnly ? JSON.stringify({
        mcpServers: {
          ['cobot-' + (w ? grant.scope.slice(0, 8) : 'personal')]: {
            command: 'node', args: [stdio],
            env: { COBOT_MCP_ENDPOINT: this.pointer, COBOT_MCP_TOKEN: grant.token },
          },
        },
      }, null, 2) : undefined
      return { workspaceId: w?.id, title: w?.title, path: w?.path, granted: !!grant, available, config }
    }
    return { enabled, ready, readOnly, targets: [row(), ...workspaces.map(row)] }
  }

  private answer(raw: string) {
    const m = this.memory
    try {
      const { token, name, args } = JSON.parse(raw)
      if (typeof token !== 'string' || !token.startsWith('cobot_mcp_')) throw Error('unavailable')
      return m.readMemory(() => {
        if (!m.settings().mcpEnabled || !m.active('global') || !this.endpoint) throw Error('unavailable')
        const grant = this.grants.find(g => g.token === token)
        if (!grant || !this.current(grant)) throw Error('unavailable')
        return { result: queryMemory(m, grant.scope, name, args) }
      })
    } catch (e) {
      const code = e instanceof Error ? e.message : ''
      return { error: ['invalid_input', 'not_found'].includes(code) ? code : 'unavailable' }
    }
  }

  // A short, bounded local exchange per call. No persistent client session
  // can outlive a grant. Never expose a TCP port or accept a path from a tool.
  private handle(socket: Socket) {
    let raw = ''
    socket.on('error', () => socket.destroy())
    socket.setTimeout(5000, () => socket.destroy())
    socket.setEncoding('utf8')
    socket.on('data', chunk => {
      raw += chunk
      if (raw.length > 8192) return socket.destroy()
      if (!socket.writableEnded && raw.includes('\n')) socket.end(JSON.stringify(this.answer(raw)))
    })
  }

  sync() {
    const m = this.memory
    if (!m.settings().mcpEnabled || !m.active('global') || !m.writable()) return this.close()
    if (this.server) return
    // Private short paths avoid Unix socket path limits for long profiles.
    // A fresh address on restart also avoids unlinking another host's socket.
    const server = this.server = createServer(socket => this.handle(socket))
    server.maxConnections = 16
    server.unref()
    const failed = () => {
      if (this.server !== server) return
      this.close()
      m.warn(Error('unavailable'), 'global', 'mcp')
    }
    server.on('error', failed)
    try {
      const dir = process.platform === 'win32' ? undefined : mkdtempSync(join(tmpdir(), 'cobot-'))
      const address = dir ? join(dir, 'mcp') : '\\\\.\\pipe\\cobot-' + randomUUID()
      server.once('close', () => {
        if (dir) try { rmdirSync(dir) } catch { /* Node unlinks the socket on close. */ }
      })
      server.listen(address, () => {
        if (this.server !== server) return
        try {
          writeText(this.pointer, address)
          this.endpoint = address
        } catch { failed() }
      })
    } catch { failed() }
  }

  close() {
    this.server?.close()
    this.server = undefined
    try {
      if (this.endpoint && readText(this.pointer) === this.endpoint) unlinkSync(this.pointer)
    } catch { /* A stopped socket cannot answer, even with a stale pointer. */ }
    this.endpoint = undefined
  }
}
