import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { test, type TestContext } from 'node:test'
import { setTimeout as wait } from 'node:timers/promises'
import type { Host } from '../src/host.ts'
import { redact } from '../src/redact.ts'
import { ProjectMemory } from '../src/service.ts'
import { uiDispatcher } from '../src/ui.ts'
import { tempDirectory } from './temp-directory.ts'

function setup(t: TestContext) {
  const profile = tempDirectory('mcp-')
  const ws = { id: 'work', path: tempDirectory('project-'), title: 'A' }
  const denied = new Set<string>()
  const services: Record<string, unknown> = {
    workspaceRegistry: { get: (id: string) => id === ws.id ? ws : undefined, list: () => [ws] },
    remoteAccess: { allows: ({ id, kind }: { id?: string; kind: string }) => !denied.has(id ?? kind) },
  }
  const host = { get: (key: string) => services[key], agents: new Map(), logger: { warn() {} } } as unknown as Host
  function open() {
    const m = new ProjectMemory(host, profile, async () => assert.fail('MCP must not call a model'))
    t.after(async () => { if (m.state.db.isOpen) await m.close() })
    const dispatch = uiDispatcher(host, m, {} as never)
    const ui = (method: string, args = {}) => dispatch(method, args, new AbortController().signal) as Promise<any>
    const view = () => ui('mcp')
    const grant = (value: boolean, project = true) => ui('configure', {
      setting: 'mcpAccess', value, ...(project && { workspaceId: ws.id, path: ws.path }),
    })
    const enable = (value: boolean) => ui('configure', { setting: 'mcpEnabled', value })
    const ready = async () => {
      for (let i = 0; i < 50; i++) {
        const data = await view()
        if (data.ready) return data
        await wait(20)
      }
      assert.fail('MCP local endpoint did not start')
    }
    return { m, ui, view, grant, enable, ready }
  }
  return { ...open(), ws, denied, services, open }
}

// Use the actual copyable configuration and the compiled stdio entrypoint.
function client(t: TestContext, config: string) {
  const [server] = Object.values<any>(JSON.parse(config).mcpServers)
  assert.equal(server.command, 'node')
  const child = spawn(process.execPath, server.args, { env: { ...process.env, ...server.env } })
  const exit = once(child, 'exit')
  t.after(async () => { child.stdin.end(); await exit })
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
  let id = 0
  async function request(method: string, params = {}) {
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }) + '\n')
    const line = await lines.next()
    assert.ok(!line.done)
    const response = JSON.parse(line.value)
    assert.equal(response.id, id)
    return response
  }
  const invoke = async (name: string, args = {}) => (await request('tools/call', { name, arguments: args })).result
  const read = async (name: string, args = {}) => {
    const result = await invoke(name, args)
    assert.ok(!result.isError, result.content[0].text)
    return JSON.parse(result.content[0].text)
  }
  return { child, request, invoke, read }
}

test('copyable MCP configuration is opt-in and bound to a live scope across restarts', { timeout: 20000 }, async t => {
  const { m, open, view, ws, denied, services, enable, grant, ready, ui } = setup(t)
  assert.equal((await view()).enabled, false)
  assert.ok(!existsSync(join(m.state.directory, 'mcp.endpoint')))
  await assert.rejects(grant(true))
  await enable(true)
  const data = await ready()
  assert.ok(data.targets.every((row: any) => !row.granted && !row.config))
  await assert.rejects(grant(true)) // An unbound workspace is not a grant.
  assert.equal(m.projects.boundId(ws.path), undefined)
  const project = m.project(ws.path)!.id
  const source = { sessionId: 'author', time: 12, start: 0, end: 4, origin: 'user' as const }
  const note = m.files.append(project, 'note', source, 'project-only release procedure')
  m.files.append('global', 'note', source, 'personal-only release preference')
  await assert.rejects(ui('configure', { setting: 'mcpAccess', workspaceId: ws.id, value: true, path: '/wrong' }))
  await grant(true)
  const [personal, target] = (await view()).targets
  assert.ok(!personal.granted && !personal.config)
  assert.equal(redact('cobot_mcp_' + '1a'.repeat(32)), '[REDACTED]')
  assert.doesNotMatch(JSON.stringify(await ui('settings')), /cobot_mcp_/)
  const { child, request, invoke, read } = client(t, target.config)
  const init = await request('initialize', { protocolVersion: '2025-06-18', capabilities: {} })
  assert.equal(init.result.protocolVersion, '2025-06-18')
  child.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n')
  const { tools } = (await request('tools/list')).result
  assert.deepEqual(tools.map((v: any) => v.name), ['memory_summary', 'memory_search', 'memory_read'])
  assert.ok(tools.every((v: any) => v.annotations.readOnlyHint && !v.inputSchema.additionalProperties))
  assert.equal((await request('tools/call', { name: 'memory_note', arguments: {} })).error.code, -32602)
  assert.ok((await invoke('memory_search', { query: 'release', scope: 'global' })).isError)
  const search = () => read('memory_search', { query: 'release' })
  const first = await search()
  assert.deepEqual(first.records.map((r: any) => r.path), [note.path])
  assert.equal((await read('memory_read', { path: note.path })).content, note.body)
  assert.equal(m.state.db.prepare('SELECT count(*) AS n FROM file_reads').get()!.n, 0)
  const unavailable = async () => assert.ok((await invoke('memory_summary')).isError)
  denied.add(ws.id)
  await unavailable()
  denied.clear()
  m.enable(project, false)
  await unavailable()
  m.enable(project, true)
  const path = ws.path
  ws.path = tempDirectory('other-')
  m.project(ws.path)
  await unavailable()
  ws.path = path
  services.sandboxPolicy = { resolve: () => ({ mode: 'read-only' }) }
  await assert.rejects(grant(false))
  assert.ok(!(await view()).targets[1].config)
  delete services.sandboxPolicy
  await enable(false)
  await unavailable()
  await enable(true)
  await ready()
  assert.deepEqual(await search(), first)
  await m.close()
  await unavailable()
  const restart = open()
  restart.m.mcp.sync()
  await restart.ready()
  assert.deepEqual(await search(), first)
  await restart.grant(false)
  await restart.grant(true)
  await unavailable() // The new grant must never resurrect an old configuration.
  await restart.grant(true, false)
  const another = client(t, (await restart.view()).targets[0].config)
  const _meta = { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': {} }
  assert.ok((await another.request('server/discover', { _meta })).result.supportedVersions.includes('2026-07-28'))
  const result = await another.request('tools/call', { _meta, name: 'memory_search', arguments: { query: 'release' } })
  assert.equal(result.result.resultType, 'complete')
  assert.match(result.result.content[0].text, /personal-only/)
  assert.doesNotMatch(result.result.content[0].text, /project-only/)
})
