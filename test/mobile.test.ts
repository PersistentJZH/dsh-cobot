import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { request, type IncomingHttpHeaders } from 'node:http'
import { readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { join, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { test, type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { MobileAudit } from '../src/mobile/audit.ts'
import { Device, Devices, type DeviceGrant } from '../src/mobile/devices.ts'
import { assets } from '../src/mobile/http.ts'
import { MobileRuntime } from '../src/mobile/runtime.ts'
import { permissions } from '../src/mobile/scopes.ts'
import { TrustedDevices } from '../src/mobile/trust.ts'
import { tempDirectory } from './temp-directory.ts'

const host = 'mobile-test.trycloudflare.com'
const origin = 'https://' + host
const binding = { workspaces: 1, apps: ['example'], version: 'version-one', control: true }
const kind = 'tunnel'
const start = { kind, op: 'start', confirmed: true }
const post = (path: string) => '/mobile/v1/' + path
const random = () => 'a'.repeat(43)

type Response = { status: number; headers: IncomingHttpHeaders; body: any }
function local(port: number, path: string, data?: unknown, extra = {}): Promise<Response> {
  const headers = { host, origin, 'x-forwarded-proto': 'https', 'content-type': 'application/json', ...extra }
  return new Promise((resolve, reject) => {
    const req = request({
      host: '127.0.0.1', path, port, agent: false, headers, method: data === undefined ? 'GET' : 'POST',
    }, response => {
      let body = ''
      response.setEncoding('utf8').on('data', s => { body += s })
      response.once('error', reject)
      response.once('end', () => resolve({
        status: response.statusCode!, headers: response.headers,
        body: response.headers['content-type']?.startsWith('application/json') ? JSON.parse(body) : body,
      }))
    })
    req.on('error', reject)
    req.end(typeof data === 'string' ? data : JSON.stringify(data))
  })
}

const issued = (response: Response, name: string) => {
  const value = response.headers['set-cookie']!.find(c => c.startsWith('__Host-CoBot' + name + '='))!
  assert.match(value, /; Path=\/; Secure; HttpOnly; SameSite=Strict/)
  assert.doesNotMatch(value, /domain=/i)
  return value.split(';')[0]
}

async function fixture(t: TestContext, minutes?: number) {
  let now = 100_000
  let port = 0
  let health, close
  const service = {
    current: { ...binding }, writes: 0, views: 0,
    binding() { return service.current },
    async view() { service.views++; return { messages: [{ text: 'synthetic' }] } },
    async write() { service.writes++; return { status: 'accepted' } },
  }
  const runtime = new MobileRuntime(service, {
    now: () => now,
    publisher: {
      async start(target, lifecycle) {
        assert.equal(target.host, '127.0.0.1')
        port = target.port
        health = lifecycle.onHealth
        return {
          publicOrigin: new URL(origin), stability: 'temporary',
          closed: new Promise(resolve => { close = resolve }), async stop() {},
        }
      },
    },
  })
  t.after(() => runtime.close())
  const manage = input => runtime.manage({ kind, ...input })
  const status = () => manage({ op: 'status' })
  const initial = await status()
  assert.equal(initial.lan.state, 'off')
  assert.equal(initial.tunnel.state, 'off')
  assert.equal(port, 0)
  await assert.rejects(manage({ op: 'start' }), /forbidden/)
  await assert.rejects(manage({ ...start, minutes: 0 }), /invalid_input/)
  const run = async () => {
    assert.equal((await manage({ ...start, minutes })).tunnel.state, 'starting')
    for (let i = 0; i < 100; i++) {
      const entry = (await status()).tunnel
      if (entry.state === 'ready') return
      assert.equal(entry.state, 'starting')
      await delay(5)
    }
    assert.fail('loopback failed to start')
  }
  await run()
  const http = (path, data?, headers?) => local(port, path, data, headers)
  const call = (path, data, headers?) => http(post(path), data, headers)
  const invites = t.mock.method(Devices.prototype, 'invite')
  async function invite() {
    const result = await manage({ op: 'invite' })
    assert.match(result.qr, /^data:image\/gif;base64,/)
    const value = invites.mock.calls.at(-1)!.result
    assert.equal(result.pairLink, origin + '/#invite=' + value)
    assert.equal(result.relayOffer, undefined)
    assert.ok(!JSON.stringify(result.audit).includes(value))
    for (const view of [await status(), await manage({ op: 'status', compact: true })]) {
      assert.ok(!('pairLink' in view))
      assert.ok(!JSON.stringify(view).includes(value))
    }
    return value
  }
  async function connect(role = 'view', idleMinutes?, shareStats?, grants: Pick<DeviceGrant, 'shareWorkspaces' | 'shareSessions' | 'scopes'> = {}) {
    const pair = await call('pair/start', { invite: await invite() })
    assert.equal(pair.status, 200)
    const { pending } = (await status()).tunnel
    const id = pending.id
    await manage({ op: 'approve', id, code: pair.body.code, role, idleMinutes, shareStats,
      ...(role === 'control' && { scopes: { cobot: true, sendCoBot: true, sendSession: !!grants.shareSessions,
        cancelTask: true, cancelReply: true } }), ...grants })
    const finish = await call('pair/finish', { claim: pair.body.claim }, { cookie: issued(pair, 'Pending') })
    assert.equal(finish.status, 200)
    const headers = { cookie: issued(finish, 'Session'), 'x-cobot-csrf': finish.body.csrf }
    return { headers, call: (route, args = {}) => call(route, args, headers) }
  }
  return {
    advance: ms => { now += ms }, manage, status, service, connect, call, http, invite, run,
    health: ready => health(ready), closed: reason => close({ reason }),
  }
}

test('HTTP routes DSH reads separately from writes and never treats a session as a CoBot topic', async t => {
  const { connect, service } = await fixture(t)
  const grants = { shareWorkspaces: true, shareSessions: true }
  const workspaceId = randomUUID(), sessionId = randomUUID()
  const input = { workspaceId, sessionId, requestId: randomUUID(), text: 'continue' }
  const seen = []
  service.readSession = async (op, guard, signal, device) => {
    guard()
    signal.throwIfAborted()
    assert.equal(device.shareSessions, true)
    seen.push(op)
    return op.action === 'sessions' ? { sessions: [{ id: sessionId }] } : { messages: [] }
  }
  const reader = await connect('view', 15, false, grants)
  assert.equal((await reader.call('sessions', { workspaceId })).body.sessions[0].id, sessionId)
  assert.equal((await reader.call('session', { workspaceId, sessionId })).status, 200)
  assert.deepEqual(seen, [{ action: 'sessions', workspaceId }, { action: 'session', workspaceId, sessionId }])
  assert.equal((await reader.call('sendSession', input)).status, 403)
  assert.equal(service.writes, 0)
  const writer = await connect('control', 15, false, grants)
  assert.equal((await writer.call('send', input)).status, 400)
  assert.equal((await writer.call('sendSession', { ...input, context: { threadId: randomUUID() } })).status, 400)
  assert.equal((await writer.call('sendSession', input)).body.status, 'accepted')
  assert.equal((await writer.call('sendSession', input)).body.status, 'accepted')
  assert.equal(service.writes, 1)
  assert.equal((await writer.call('result', { requestId: input.requestId })).body.status, 'accepted')
})

test('HTTP requires an explicit crew grant and returns the same room handle on receipt recovery', async t => {
  const { connect, service } = await fixture(t)
  const input = { requestId: randomUUID(), name: 'Developer', avatar: 1 }
  const ordinary = await connect('control', 15, false, { shareWorkspaces: true })
  assert.equal((await ordinary.call('createBot', input)).status, 403)
  const scopes = { cobot: true, crew: true, sendCoBot: false, sendSession: false, cancelTask: false, cancelReply: false }
  const reader = await connect('view', 15, false, { shareWorkspaces: true, scopes })
  assert.equal((await reader.call('createBot', input)).status, 403)
  const writer = await connect('control', 15, false, { shareWorkspaces: true, scopes: { ...scopes, sendCoBot: true } })
  const roomId = randomUUID()
  service.write = async op => {
    service.writes++
    assert.equal(op.action, 'createBot')
    return { status: 'accepted', roomId }
  }
  const receipt = { status: 'accepted', roomId }
  assert.deepEqual((await writer.call('createBot', input)).body, receipt)
  assert.deepEqual((await writer.call('createBot', input)).body, receipt)
  assert.deepEqual((await writer.call('result', { requestId: input.requestId })).body, receipt)
  assert.equal((await writer.call('createBot', { ...input, name: 'Another' })).status, 409)
  assert.equal((await reader.call('result', { requestId: input.requestId })).status, 409)
  assert.equal(service.writes, 1)
})

test('HTTP surface allows only the built files and exact same-origin JSON protocol', async t => {
  const { http, call, status, service } = await fixture(t)
  for (const path of ['/', '/app.js', '/app.css', '/manifest.webmanifest', '/icon.png']) {
    const page = await http(path)
    assert.equal(page.status, 200)
    if (path === '/manifest.webmanifest') assert.equal(JSON.parse(page.body).start_url, '/')
    if (path === '/icon.png') assert.equal(page.headers['content-type'], 'image/png')
    assert.equal(page.headers['cache-control'], 'no-store')
    assert.match(page.headers['content-security-policy'], /frame-ancestors 'none'/)
    assert.equal(page.headers['referrer-policy'], 'no-referrer')
    assert.equal(page.headers['x-content-type-options'], 'nosniff')
    assert.ok(!page.headers['access-control-allow-origin'])
  }
  for (const path of ['/app.js.map', '/app.js?v=1', '/mobile', '/mobile/v1/view', '/api/cobot/mobile',
    '/../mobile/runtime.js', '/%2e%2e/runtime.js', '/index.html', '/ready', '/metrics'])
    assert.equal((await http(path)).status, 404)
  for (const headers of [{ host: 'localhost' }, { host: host + ':443' }, { host: '127.0.0.1', 'x-forwarded-host': host },
    { 'x-forwarded-proto': 'http' }, { origin: 'null' }, { origin: '' }, { origin: origin + '/' }])
    assert.equal((await call('view', {}, headers)).status, 403)
  assert.equal((await call('view', {}, { 'content-type': 'text/plain' })).status, 415)
  assert.equal((await call('view', {}, { 'content-encoding': 'gzip' })).status, 415)
  assert.equal((await call('view', 'x'.repeat(16_385))).status, 413)
  for (const input of ['{', null, [], { op: 'send' }, { sessionId: 'other' }, { wait: 1 }])
    assert.equal((await call('view', input)).status, 400)
  assert.equal((await call('send', { requestId: randomUUID(), text: 'x'.repeat(4001) })).status, 400)
  assert.equal((await call('send', { requestId: randomUUID(), text: 'x', files: [] })).status, 400)
  assert.equal((await call('view', {})).status, 401)
  assert.equal((await call('approve', {})).status, 404)
  for (let n = 0; n < 10; n++) assert.equal((await call('pair/start', { invite: random() })).status, 401)
  const limited = await call('pair/start', { invite: random() })
  assert.equal(limited.status, 429)
  assert.ok(limited.headers['retry-after'])
  assert.deepEqual(Object.keys(limited.body).sort(), ['code', 'id'])
  assert.equal((await status()).audit[0].id, limited.body.id)
  assert.equal(service.views + service.writes, 0)
})

test('preloaded static allowlist rejects linked files and directories', { skip: process.platform === 'win32' }, () => {
  const dir = tempDirectory('mobile-static-')
  const other = tempDirectory('mobile-other-')
  writeFileSync(join(other, 'outside'), 'outside')
  symlinkSync(join(other, 'outside'), join(dir, 'index.html'))
  const serve = folder => assets(pathToFileURL(folder + sep))
  assert.throws(() => serve(dir), /unavailable/)
  for (const name of ['index.html', 'app.js', 'app.css']) writeFileSync(join(other, name), 'outside')
  symlinkSync(other, join(dir, 'linked'))
  assert.throws(() => serve(join(dir, 'linked')), /unavailable/)
})

test('only the approved original page can redeem an invitation once, defaulting to view', async t => {
  const { call, service, status, manage, invite, advance } = await fixture(t)
  const code = await invite()
  advance(90_000)
  assert.equal((await call('pair/start', { invite: code })).status, 401)
  const value = await invite()
  const attempts = await Promise.all([1, 2].map(() => call('pair/start', { invite: value })))
  assert.deepEqual(attempts.map(r => r.status).sort(), [200, 401])
  const pair = attempts.find(r => r.status === 200)!
  const pending = (await status()).tunnel.pending
  assert.match(pair.body.code, /^\d{6}$/)
  assert.equal(pending.code, undefined)
  const cookie = issued(pair, 'Pending')
  const claim = { claim: pair.body.claim }
  assert.equal((await call('pair/finish', claim, { cookie })).status, 202)
  assert.equal((await call('view', {}, { cookie })).status, 401)
  const approve = { op: 'approve', id: pending.id, code: pair.body.code }
  await assert.rejects(manage({ ...approve, shareStats: 'true' }), /invalid_input/)
  await assert.rejects(manage({ ...approve, shareSessions: 'true', shareWorkspaces: true }), /invalid_input/)
  await assert.rejects(manage({ ...approve, shareSessions: true }), /invalid_input/)
  await assert.rejects(manage({ ...approve, code: approve.code === '000000' ? '123456' : '000000' }), /forbidden/)
  await manage(approve)
  await assert.rejects(manage({ ...approve, role: 'control',
    scopes: { cobot: true, sendCoBot: true, sendSession: false, cancelTask: false, cancelReply: false } }), /conflict/)
  assert.equal((await call('pair/finish', claim)).status, 401)
  assert.equal((await call('pair/finish', { claim: random() }, { cookie })).status, 401)
  const finish = await call('pair/finish', claim, { cookie })
  assert.equal(finish.body.role, 'view')
  assert.equal((await status()).tunnel.devices[0].shareSessions, false)
  assert.equal(finish.body.idleMinutes, null)
  assert.equal(finish.body.expiresAt, null)
  const sessionCookie = finish.headers['set-cookie']!.find(c => c.startsWith('__Host-CoBotSession='))!
  assert.doesNotMatch(sessionCookie, /Max-Age=|Expires=/i)
  assert.ok(issued(finish, 'Pending').endsWith('='))
  assert.equal((await call('pair/finish', claim, { cookie })).status, 401)
  const session = { cookie: issued(finish, 'Session') }
  assert.equal((await call('view', {}, session)).status, 401)
  const auth = { ...session, 'x-cobot-csrf': finish.body.csrf }
  assert.equal((await call('send', { requestId: randomUUID(), text: 'example' }, auth)).status, 403)
  assert.equal(service.writes, 0)
  assert.equal((await call('view', {}, auth)).status, 200)
  const snapshot = JSON.stringify(await status())
  for (const secret of [value, cookie, claim.claim, session.cookie, auth['x-cobot-csrf'], 'version-one', 'synthetic'])
    assert.ok(!snapshot.includes(secret))
  assert.equal((await call('logout', {}, auth)).status, 200)
  assert.equal((await call('view', {}, auth)).status, 401)
})

test('statistics approval is per device, independent of control, and cannot be requested in a view', async t => {
  const { connect, service, status } = await fixture(t)
  service.view = async (_input, _guard, _signal, device) => ({ shared: device.shareStats })
  const viewer = await connect('view', 15, true)
  const controller = await connect('control')
  assert.equal((await viewer.call('view')).body.shared, true)
  assert.equal((await viewer.call('send', { requestId: randomUUID(), text: 'x' })).status, 403)
  assert.equal((await controller.call('view', { shareStats: true })).status, 400)
  assert.equal((await controller.call('view')).body.shared, false)
  assert.deepEqual((await status()).tunnel.devices.map(d => d.shareStats), [true, false])
})

test('DSH sessions require a separate Desktop grant, and viewing sessions never implies control', async t => {
  const { connect, service, status } = await fixture(t)
  service.view = async (_input, _guard, _signal, device) => ({ shared: device.shareSessions })
  const grants = { shareWorkspaces: true, shareSessions: true }
  const workspacesOnly = await connect('control', 15, false, { shareWorkspaces: true })
  const viewer = await connect('view', 15, false, grants)
  const controller = await connect('control', 15, false, grants)
  assert.equal((await workspacesOnly.call('view', { shareSessions: true })).status, 400)
  assert.equal((await workspacesOnly.call('view')).body.shared, false)
  assert.equal((await viewer.call('view')).body.shared, true)
  assert.equal((await viewer.call('send', { requestId: randomUUID(), text: 'x' })).status, 403)
  assert.equal((await controller.call('view')).body.shared, true)
  assert.deepEqual((await status()).tunnel.devices.map(d => d.shareSessions), [false, true, true])
})

test('CoBot assignments require separate desktop consent and never imply sending', async t => {
  const { connect, service, status } = await fixture(t)
  service.view = async (_input, _guard, _signal, device) => permissions(device)
  const grants = { shareWorkspaces: true, shareSessions: true }
  const scopes = { cobot: true, sendCoBot: false, sendSession: false, cancelReply: false, cancelTask: false, extendedSessions: true }
  const regular = await connect('control', 15, false, grants)
  assert.equal((await regular.call('view')).body.extendedSessions, undefined)
  assert.equal((await regular.call('view', { extendedSessions: true })).status, 400)
  assert.equal((await regular.call('sessions', { workspaceId: randomUUID(), extendedSessions: true })).status, 400)
  const reader = await connect('view', 15, false, { ...grants, scopes })
  const view = (await reader.call('view')).body
  assert.equal(view.extendedSessions, true)
  assert.equal(view.sendSession, false)
  assert.deepEqual((await status()).tunnel.devices.map(device => device.scopes.extendedSessions), [undefined, true])
})

test('automatic grants retain only explicitly shared CoBot assignments', { skip: process.platform === 'win32' }, () => {
  const url = 'wss://relay.cobot.test/v1/link'
  for (const extendedSessions of [undefined, true]) {
    const dir = tempDirectory('mobile-access-')
    const scopes = { cobot: true, sendCoBot: false, sendSession: false, cancelReply: false, cancelTask: false,
      ...(extendedSessions && { extendedSessions }) }
    const device = new Device({ role: 'view', idleMinutes: null, shareStats: false, shareSessions: true, shareWorkspaces: true,
      scopes }, binding.version, Date.now(), null)
    const saved = new TrustedDevices(dir).remember(url, 'a'.repeat(64), { device, binding, room: random(), profile: 'desktop' })
    const { grant } = new TrustedDevices(dir).restore(saved.info.id, url, 'desktop', binding)
    assert.equal(grant.scopes?.extendedSessions, extendedSessions)
    assert.equal(grant.scopes?.sendSession, false)
  }
})

test('scope changes, denial, replacement and unclaimed approvals invalidate the pending page', async t => {
  const { advance, invite, call, service, status, manage } = await fixture(t)
  for (const action of ['deny', 'invite', 'change', 'expire']) {
    const pair = await call('pair/start', { invite: await invite() })
    const { id } = (await status()).tunnel.pending
    if (action === 'change') {
      service.current.version += 'x'
      await assert.rejects(manage({ op: 'approve', id, code: pair.body.code }), /conflict/)
    } else if (action === 'expire') {
      await manage({ op: 'approve', id, code: pair.body.code })
      advance(60_000)
    } else await manage({ op: action, id })
    assert.equal((await call('pair/finish', { claim: pair.body.claim }, { cookie: issued(pair, 'Pending') })).status, 401)
  }
})

test('receipts are scoped to a device and reserve a single write before any asynchronous work', async t => {
  const { connect, service, advance } = await fixture(t)
  const phone = await connect('control')
  const other = await connect('control')
  const input = { requestId: randomUUID(), text: 'hello' }
  const result = { requestId: input.requestId }
  const gate = Promise.withResolvers<void>()
  const started = Promise.withResolvers<void>()
  service.write = async (_op, guard) => {
    started.resolve()
    await gate.promise
    guard()
    service.writes++
    return { status: 'accepted' }
  }
  const write = phone.call('send', input)
  await started.promise
  assert.equal((await phone.call('send', input)).body.status, 'pending')
  assert.equal((await phone.call('result', result)).body.status, 'pending')
  assert.equal((await phone.call('send', { ...input, text: 'different' })).status, 409)
  assert.equal((await phone.call('cancelReply', { ...result, replyId: randomUUID() })).status, 409)
  assert.equal((await phone.call('send', { ...input, requestId: randomUUID() })).status, 429)
  assert.equal((await other.call('result', result)).status, 409)
  gate.resolve()
  assert.equal((await write).body.status, 'accepted')
  assert.equal((await phone.call('send', input)).body.status, 'accepted')
  assert.equal(service.writes, 1)
  service.write = async () => { service.writes++; throw Error('unknown post-commit state') }
  const next = { requestId: randomUUID(), text: 'example' }
  assert.equal((await phone.call('send', next)).body.status, 'uncertain')
  assert.equal((await phone.call('send', next)).body.status, 'uncertain')
  assert.equal((await phone.call('result', { requestId: next.requestId })).body.status, 'uncertain')
  assert.equal(service.writes, 2)
  advance(1000)
  for (let i = 0; i < 4; i++) await phone.call('send', { ...input, requestId: randomUUID() })
  assert.equal((await phone.call('send', { ...input, requestId: randomUUID() })).status, 429)
  assert.equal(service.writes, 6)
})

test('browser presence follows foreground polls, not grants or idle expiry', async t => {
  const { advance, connect, manage } = await fixture(t)
  const status = async () => (await manage({ op: 'status', compact: true })).tunnel
  const phone = await connect('view', 15)
  const before = await status()
  assert.equal(before.polling, false)
  advance(1000)
  assert.equal((await phone.call('view')).status, 200)
  advance(1000)
  assert.equal((await status()).polling, true)
  advance(5000)
  const away = await status()
  assert.equal(away.polling, false)
  assert.deepEqual(away.devices, before.devices)
  await phone.call('view')
  assert.equal((await status()).polling, true)
  await phone.call('logout')
  assert.equal((await status()).polling, false)
})

test('a default tunnel and its approved device survive prolonged inactivity until manually stopped', async t => {
  const { advance, connect, status, manage, run } = await fixture(t)
  const phone = await connect('control')
  const [before] = (await status()).tunnel.devices
  assert.equal(before.expiresAt, null)
  advance(31 * 86_400_000)
  const { tunnel } = await status()
  assert.equal(tunnel.state, 'ready')
  assert.equal(tunnel.expiresAt, null)
  assert.deepEqual(tunnel.devices, [before])
  assert.equal((await phone.call('view')).body.expiresAt, null)
  assert.equal((await phone.call('send', { requestId: randomUUID(), text: 'hello' })).status, 200)
  await manage({ op: 'stop' })
  assert.equal((await status()).tunnel.state, 'off')
  await run()
  assert.equal((await phone.call('view')).status, 401)
})

test('an authenticated browser can still log out after hitting the request limit', async t => {
  const { connect, status } = await fixture(t)
  const phone = await connect()
  const missing = { requestId: randomUUID() }
  for (let i = 0; i < 12; i++) assert.equal((await phone.call('result', missing)).status, 409)
  assert.equal((await phone.call('result', missing)).status, 429)
  assert.equal((await phone.call('logout')).status, 200)
  assert.deepEqual((await status()).tunnel.devices, [])
  assert.equal((await phone.call('view')).status, 401)
})

test('explicit idle expiry is per device, background requests never extend it or the tunnel deadline', async t => {
  const { advance, connect, status, manage, run, health, closed } = await fixture(t, 30)
  const first = await connect('control', 10)
  const second = await connect('view', 15)
  await connect('view', 15)
  await assert.rejects(manage({ op: 'invite' }), /conflict/)
  const until = (await status()).tunnel.expiresAt
  assert.equal(until, 100_000 + 30 * 60_000)
  advance(9 * 60_000)
  for (let i = 0; i < 4; i++) assert.equal((await first.call('view')).status, 200)
  assert.equal((await first.call('view')).status, 429)
  assert.equal((await second.call('view', { active: true })).status, 200)
  advance(6 * 60_000)
  assert.equal((await first.call('view')).status, 401)
  assert.equal((await second.call('view', { active: true })).body.expiresAt, until)
  assert.equal((await status()).tunnel.devices.length, 1)
  health(false)
  assert.equal((await second.call('view')).status, 503)
  health(true)
  assert.equal((await second.call('view')).status, 200)
  advance(15 * 60_000)
  assert.equal((await status()).tunnel.state, 'stopping')
  await manage({ op: 'stopAll' })
  assert.equal((await status()).tunnel.state, 'off')
  await run()
  assert.equal((await second.call('view')).status, 401)
  closed('tunnel_changed')
  await delay(10)
  assert.equal((await status()).tunnel.error, 'tunnel_changed')
})

test('revocation interrupts outstanding reads, prevents a late commit and denies future requests', async t => {
  const { connect, status, manage, service } = await fixture(t)
  const phone = await connect('control')
  const entered = Promise.withResolvers<void>()
  const writing = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  service.view = async (_input, _guard, signal) => {
    entered.resolve()
    await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }))
    return { messages: [{ text: 'withdrawn' }] }
  }
  service.write = async (_input, guard) => {
    writing.resolve()
    await release.promise
    guard()
    service.writes++
    return { status: 'accepted' }
  }
  const read = phone.call('view', { wait: true })
  const write = phone.call('send', { text: 'test', requestId: randomUUID() })
  await Promise.all([entered.promise, writing.promise])
  assert.equal((await status()).tunnel.polling, true)
  assert.equal((await phone.call('view')).status, 429)
  const { id } = (await status()).tunnel.devices[0]
  await manage({ op: 'revoke', id })
  release.resolve()
  assert.equal((await status()).tunnel.polling, false)
  for (const result of await Promise.all([read, write])) {
    assert.equal(result.status, 401)
    assert.equal(result.body.code, 'unauthorized')
  }
  assert.equal(service.writes, 0)
  assert.equal((await phone.call('view')).status, 401)
})

test('LAN grants stay independent of tunnel grants and retain the one-hour cap only for legacy approvals', () => {
  let now = 0
  const lan = new Devices('lan', null, () => now)
  const tunnel = new Devices('tunnel', 4 * 3600_000, () => now)
  const apply = (devices: Devices, idleMinutes: number | null) => {
    const invite = devices.invite(binding)
    const { cookie, body } = devices.start(invite, () => binding)
    devices.approve(devices.status().pending!.id, body.code, 'control', idleMinutes, binding)
    return devices.finish(cookie, body.claim, () => binding)!
  }
  const a = apply(lan, 60), b = apply(tunnel, 60), current = apply(lan, null)
  assert.throws(() => tunnel.authenticate(a.session, a.csrf), /unauthorized/)
  assert.throws(() => tunnel.authenticate(b.session, a.csrf), /unauthorized/)
  now = 30 * 60_000
  a.device.lastActive = b.device.lastActive = now
  now = 3600_000
  lan.sweep(binding)
  tunnel.sweep(binding)
  assert.equal(a.device.stop.signal.aborted, true)
  assert.equal(current.device.expiresAt, null)
  assert.deepEqual(lan.status().devices, [current.device.info()])
  assert.equal(tunnel.status().devices.length, 1)
  tunnel.sweep({ ...binding, control: false })
  assert.throws(() => tunnel.guard(b.device, binding, true), /forbidden/)
  tunnel.sweep({ ...binding, version: 'different' })
  assert.equal(b.device.stop.signal.aborted, true)
})

test('startup and shutdown deny requests until publication or confirmed cleanup, stale callbacks do nothing', async t => {
  const starting = Promise.withResolvers<number>()
  const cancelled = Promise.withResolvers<void>()
  const stopped = Promise.withResolvers<void>()
  const stale = Promise.withResolvers<{ reason: string }>()
  let first = true, health
  const service = { binding: () => binding }
  const runtime = new MobileRuntime(service, {
    publisher: {
      async start({ port }, lifecycle) {
        if (first) {
          first = false
          starting.resolve(port)
          health = lifecycle.onHealth
          await new Promise(resolve => lifecycle.signal.addEventListener('abort', resolve, { once: true }))
          cancelled.resolve()
          await stopped.promise
          throw Error('tunnel_exit')
        }
        return {
          publicOrigin: new URL(origin), stability: 'temporary',
          closed: stale.promise, async stop() {},
        }
      },
    },
  })
  t.after(() => { stopped.resolve(); return runtime.close() })
  const manage = op => runtime.manage({ op, kind })
  await runtime.manage(start)
  const port = await starting.promise
  assert.equal((await local(port, '/')).status, 503)
  await assert.rejects(manage('invite'), /conflict/)
  const stop = manage('stop')
  await cancelled.promise
  assert.equal((await local(port, '/')).status, 503)
  await assert.rejects(runtime.manage(start), /conflict/)
  stopped.resolve()
  assert.equal((await stop).tunnel.state, 'off')
  await assert.rejects(local(port, '/'))
  await runtime.manage(start)
  for (let i = 0; i < 100 && (await manage('status')).tunnel.state === 'starting'; i++) await delay(5)
  health(false)
  assert.equal((await manage('status')).tunnel.state, 'ready')
  await runtime.close()
  stale.resolve({ reason: 'tunnel_exit' })
  await assert.rejects(manage('status'), /unavailable/)
})

test('a host policy change cuts off active requests and cannot be undone by restoring old settings', async t => {
  const { connect, service, manage, status } = await fixture(t)
  const phone = await connect('control')
  service.current.control = false
  assert.equal((await phone.call('view')).body.role, 'view')
  service.current.control = true
  assert.equal((await phone.call('send', { requestId: randomUUID(), text: 'denied' })).status, 403)
  assert.equal(service.writes, 0)
  service.current.version = 'expanded'
  assert.equal((await status()).tunnel.devices.length, 0)
  service.current.version = binding.version
  assert.equal((await phone.call('view')).status, 401)
  service.current = undefined
  assert.equal((await status()).tunnel.state, 'stopping')
  await manage({ op: 'stopAll' })
  assert.equal((await status()).tunnel.state, 'error')
  await assert.rejects(manage(start), /unavailable/)
})

test('approval choices are desktop-only, tied to a live request, and writes require an explicit grant', async t => {
  const { service, call, manage, status, invite } = await fixture(t)
  const project = 'a'.repeat(64), session = 'b'.repeat(64)
  service.choices = async (key, extended) => key
    ? { sessions: [{ id: session, title: 'private session', ...(extended && { source: 'cobot' }) }] }
    : { projects: [{ id: project, name: 'private project' }] }
  const pair = await call('pair/start', { invite: await invite() })
  const { id } = (await status()).tunnel.pending
  assert.equal((await call('choices', {})).status, 404)
  await assert.rejects(manage({ op: 'choices', id: 'other' }), /conflict/)
  assert.equal((await manage({ op: 'choices', id })).choices.projects[0].id, project)
  const choices = { op: 'choices', id, project }
  assert.deepEqual((await manage(choices)).choices.sessions[0], { id: session, title: 'private session' })
  assert.equal((await manage({ ...choices, extendedSessions: true })).choices.sessions[0].source, 'cobot')
  await assert.rejects(manage({ ...choices, extendedSessions: 'true' }), /invalid_input/)
  const approve = { op: 'approve', id, code: pair.body.code, role: 'control', shareWorkspaces: true, shareSessions: true }
  await assert.rejects(manage(approve), /invalid_input/)
  const scopes = { projects: [project], sessions: [session], cobot: false, sendCoBot: false,
    sendSession: true, cancelReply: false, cancelTask: false }
  for (const extendedSessions of [null, 'true', 1])
    await assert.rejects(manage({ ...approve, scopes: { ...scopes, extendedSessions } }), /invalid_input/)
  const limited = { ...scopes, sessions: undefined, sendSession: false, extendedSessions: true }
  for (const shareSessions of [false, true])
    await assert.rejects(manage({ ...approve, role: 'view', shareSessions, scopes: limited }), /invalid_input/)
  await assert.rejects(manage({ ...approve, role: 'view', shareSessions: false, scopes: { ...limited, projects: undefined } }),
    /invalid_input/)
  await assert.rejects(manage({ ...approve, scopes, remember: true }), /invalid_input/)
  await manage({ ...approve, scopes })
  await assert.rejects(manage({ op: 'choices', id }), /conflict/)
  const finish = await call('pair/finish', { claim: pair.body.claim }, { cookie: issued(pair, 'Pending') })
  assert.deepEqual(finish.body.capabilities, ['view', 'result', 'logout', 'sessions', 'session', 'sendSession'])
  const headers = { cookie: issued(finish, 'Session'), 'x-cobot-csrf': finish.body.csrf }
  const text = 'synthetic-irrelevant-private-text'
  assert.equal((await call('send', { text, requestId: randomUUID() }, headers)).status, 403)
  assert.equal((await call('cancelTask', { taskId: randomUUID(), requestId: randomUUID() }, headers)).status, 403)
  assert.equal(service.writes, 0)
  const { tunnel, audit } = await status()
  const [device] = tunnel.devices
  assert.equal(device.scopes.projects, 1)
  assert.equal(device.scopes.sessions, 1)
  assert.equal(audit.find(row => row.action === 'send').device, device.id.slice(0, 8))
  for (const value of [text, project, session, 'private project', 'private session', finish.body.csrf])
    assert.equal(JSON.stringify({ tunnel, audit }).includes(value), false)
})

test('access history survives restart, caps rows and omits poll traffic and request content', () => {
  const dir = tempDirectory('mobile-audit-')
  const audit = new MobileAudit(dir)
  for (const action of ['session', 'room']) {
    for (const at of [0, 3000]) audit.push({ id: randomUUID(), at, kind, action, code: 'ok', allowed: true, ms: 1 })
  }
  assert.deepEqual(audit.list().map(row => row.action), ['room', 'session'])
  for (let i = 0; i < 204; ++i) {
    const id = randomUUID()
    audit.push({ id, at: i, kind, action: 'send', code: 'ok', allowed: true, ms: 3,
      device: 'af008b0e', text: 'unrecorded content', cookie: 'unrecorded cookie' })
    audit.push({ id: randomUUID(), at: i, kind, action: 'view', code: 'ok', allowed: true, ms: 1 })
  }
  audit.save()
  assert.equal(audit.failed, false)
  const path = join(dir, 'mobile-access-log.json')
  if (process.platform !== 'win32') assert.equal(statSync(path).mode & 0o777, 0o600)
  assert.doesNotMatch(readFileSync(path, 'utf8'), /unrecorded|cookie|view/)
  const rows = new MobileAudit(dir).list()
  assert.equal(rows.length, 200)
  assert.equal(rows.at(-1).at, 4)
  assert.equal(rows[0].at, 203)
  assert.equal(rows[0].device, 'af008b0e')
  writeFileSync(path, 'incomplete')
  const fallback = new MobileAudit(dir)
  assert.ok(fallback.failed)
  assert.equal(fallback.list().length, 0)
})

test('desktop access log distinguishes an unknown or rejected write from an accepted transport response', async t => {
  const { service, connect, status } = await fixture(t)
  const writer = await connect('control')
  for (const state of ['rejected', 'uncertain', 'accepted']) {
    service.write = async () => ({ status: state })
    const reply = await writer.call('send', { text: 'one request', requestId: randomUUID() })
    assert.equal(reply.status, 200)
    assert.equal(reply.body.status, state)
    const [row] = (await status()).audit
    assert.equal(row.action, 'send')
    assert.equal(row.allowed, state === 'accepted')
    assert.equal(row.code, state === 'accepted' ? 'ok' : state)
  }
})
