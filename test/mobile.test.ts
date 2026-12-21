import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { request, type IncomingHttpHeaders } from 'node:http'
import { symlinkSync, writeFileSync } from 'node:fs'
import { join, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { test, type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { Devices } from '../src/mobile/devices.ts'
import { assets } from '../src/mobile/http.ts'
import { MobileRuntime } from '../src/mobile/runtime.ts'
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
  const value = response.headers['set-cookie']!.find(c => c.startsWith('__Host-Bond' + name + '='))!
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
    assert.ok(!JSON.stringify(await status()).includes(value))
    return value
  }
  async function connect(role = 'view', idleMinutes?) {
    const pair = await call('pair/start', { invite: await invite() })
    assert.equal(pair.status, 200)
    const { pending } = (await status()).tunnel
    const id = pending.id
    await manage({ op: 'approve', id, code: pair.body.code, role, idleMinutes })
    const finish = await call('pair/finish', { claim: pair.body.claim }, { cookie: issued(pair, 'Pending') })
    assert.equal(finish.status, 200)
    const headers = { cookie: issued(finish, 'Session'), 'x-bond-csrf': finish.body.csrf }
    return { headers, call: (route, args = {}) => call(route, args, headers) }
  }
  return {
    advance: ms => { now += ms }, manage, status, service, connect, call, http, invite, run,
    health: ready => health(ready), closed: reason => close({ reason }),
  }
}

test('HTTP surface allows only the built files and exact same-origin JSON protocol', async t => {
  const { http, call, status, service } = await fixture(t)
  for (const path of ['/', '/app.js', '/app.css']) {
    const page = await http(path)
    assert.equal(page.status, 200)
    assert.equal(page.headers['cache-control'], 'no-store')
    assert.match(page.headers['content-security-policy'], /frame-ancestors 'none'/)
    assert.equal(page.headers['referrer-policy'], 'no-referrer')
    assert.equal(page.headers['x-content-type-options'], 'nosniff')
    assert.ok(!page.headers['access-control-allow-origin'])
  }
  for (const path of ['/app.js.map', '/app.js?v=1', '/mobile', '/mobile/v1/view', '/api/memory-bond/mobile',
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
  await assert.rejects(manage({ ...approve, code: approve.code === '000000' ? '123456' : '000000' }), /forbidden/)
  await manage(approve)
  await assert.rejects(manage({ ...approve, role: 'control' }), /conflict/)
  assert.equal((await call('pair/finish', claim)).status, 401)
  assert.equal((await call('pair/finish', { claim: random() }, { cookie })).status, 401)
  const finish = await call('pair/finish', claim, { cookie })
  assert.equal(finish.body.role, 'view')
  assert.equal(finish.body.idleMinutes, 15)
  assert.ok(issued(finish, 'Pending').endsWith('='))
  assert.equal((await call('pair/finish', claim, { cookie })).status, 401)
  const session = { cookie: issued(finish, 'Session') }
  assert.equal((await call('view', {}, session)).status, 401)
  const auth = { ...session, 'x-bond-csrf': finish.body.csrf }
  assert.equal((await call('send', { requestId: randomUUID(), text: 'example' }, auth)).status, 403)
  assert.equal(service.writes, 0)
  assert.equal((await call('view', {}, auth)).status, 200)
  const snapshot = JSON.stringify(await status())
  for (const secret of [value, cookie, claim.claim, session.cookie, auth['x-bond-csrf'], 'version-one', 'synthetic'])
    assert.ok(!snapshot.includes(secret))
  assert.equal((await call('logout', {}, auth)).status, 200)
  assert.equal((await call('view', {}, auth)).status, 401)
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

test('idle expiry is per device, background requests never extend it or the tunnel deadline', async t => {
  const { advance, connect, status, manage, run, health, closed } = await fixture(t, 30)
  const first = await connect('control', 10)
  const second = await connect()
  await connect()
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
  assert.equal((await phone.call('view')).status, 429)
  const { id } = (await status()).tunnel.devices[0]
  await manage({ op: 'revoke', id })
  release.resolve()
  for (const result of await Promise.all([read, write])) {
    assert.equal(result.status, 401)
    assert.equal(result.body.code, 'unauthorized')
  }
  assert.equal(service.writes, 0)
  assert.equal((await phone.call('view')).status, 401)
})

test('grants from different endpoints are independent and LAN is capped at one hour', () => {
  let now = 0
  const lan = new Devices('lan', Infinity, () => now)
  const tunnel = new Devices('tunnel', 4 * 3600_000, () => now)
  const apply = (devices: Devices) => {
    const invite = devices.invite(binding)
    const { cookie, body } = devices.start(invite, () => binding)
    devices.approve(devices.status().pending!.id, body.code, 'control', 60, binding)
    return devices.finish(cookie, body.claim, () => binding)!
  }
  const a = apply(lan), b = apply(tunnel)
  assert.throws(() => tunnel.authenticate(a.session, a.csrf), /unauthorized/)
  assert.throws(() => tunnel.authenticate(b.session, a.csrf), /unauthorized/)
  now = 30 * 60_000
  a.device.lastActive = b.device.lastActive = now
  now = 3600_000
  lan.sweep(binding)
  tunnel.sweep(binding)
  assert.equal(lan.status().devices.length, 0)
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
