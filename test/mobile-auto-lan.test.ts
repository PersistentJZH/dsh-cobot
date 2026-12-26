import assert from 'node:assert/strict'
import { X509Certificate } from 'node:crypto'
import { readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { request } from 'node:https'
import { syncBuiltinESMExports } from 'node:module'
import { Server } from 'node:net'
import os from 'node:os'
import { basename, join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { checkServerIdentity } from 'node:tls'
import { lanPort, rememberLanPort } from '../src/mobile/access/lan-port.ts'
import { Devices } from '../src/mobile/devices.ts'
import { MobileRuntime } from '../src/mobile/runtime.ts'
import { tempDirectory } from './temp-directory.ts'

const address = '192.168.12.7'
const other = '192.168.12.8'
const service = { binding: () => ({ version: 'test', workspaces: 0, apps: [], control: true }) }
const start = { op: 'start', kind: 'lan', automatic: true, address }
const reveal = { op: 'revealCertificate', kind: 'lan' }

// Exercise normal adapter selection and SAN issuance. Only the underlying
// bind and dial addresses are translated, so CI never publishes a listener.
function loopback(t: TestContext) {
  const mock = t.mock.method(os, 'networkInterfaces', () => ({
    en0: [address, other].map(address => ({ address, mac: '01:23:45:67:89:ab', family: 'IPv4', internal: false })),
  }))
  syncBuiltinESMExports()
  t.after(() => { mock.mock.restore(); syncBuiltinESMExports() })
  const listen = Server.prototype.listen
  t.mock.method(Server.prototype, 'listen', function (port, host, ready) {
    if (host === '127.0.0.1') assert.equal(port, 0)
    assert.ok([address, other, '127.0.0.1'].includes(host))
    return listen.call(this, port, '127.0.0.1', ready)
  })
}

async function ready(runtime: MobileRuntime, kind: 'lan' | 'tunnel' = 'lan') {
  for (let i = 0; i < 500; i++) {
    const entry = (await runtime.manage({ op: 'status' }))[kind]
    if (entry.state === 'ready') return entry
    assert.equal(entry.state, 'starting', entry.error)
    await delay(20)
  }
  assert.fail(kind + ' startup timed out')
}

function phone(origin: string, root?: X509Certificate, path = '/', data?: object, cookie?: string, csrf?: string) {
  const url = new URL(origin)
  return new Promise<{ status: number; body: any; cookie?: string }>((resolve, reject) => {
    const req = request({
      host: '127.0.0.1', port: url.port, path, method: data ? 'POST' : 'GET', agent: false,
      rejectUnauthorized: true, ca: root?.toString(),
      checkServerIdentity: (_, cert) => checkServerIdentity(url.hostname, cert),
      headers: { host: url.host, origin, 'content-type': 'application/json', ...(cookie && { cookie }),
        ...(csrf && { 'x-cobot-csrf': csrf }) },
    }, response => {
      let body = ''
      response.setEncoding('utf8').on('data', chunk => { body += chunk })
      response.once('error', reject)
      response.once('end', () => resolve({
        status: response.statusCode!, body: data ? JSON.parse(body) : body,
        cookie: response.headers['set-cookie']?.[0].split(';')[0],
      }))
    })
    req.on('error', reject)
    req.end(JSON.stringify(data))
  })
}

function fixture(t: TestContext, directory = tempDirectory('mobile-auto-')) {
  const roots: X509Certificate[] = []
  const runtime = new MobileRuntime(service, {
    directory,
    async reveal(cert: X509Certificate) {
      assert.equal(arguments.length, 1)
      assert.ok(cert instanceof X509Certificate && cert.ca)
      assert.equal(cert.publicKey.type, 'public')
      roots.push(cert)
    },
  })
  t.after(() => runtime.close())
  return { runtime, directory, roots }
}

test('automatic LAN serves the mobile page under a profile CA, reissuing for a different adapter IP', async t => {
  loopback(t)
  const { runtime, directory, roots } = fixture(t)
  await assert.rejects(runtime.manage(reveal))
  const starting = await runtime.manage(start)
  const lan = await ready(runtime)
  assert.equal(lan.instanceId, starting.lan.instanceId)
  assert.ok(lan.instanceId)
  assert.equal(new URL(lan.origin).hostname, address)
  assert.equal(roots.length, 0)
  await assert.rejects(phone(lan.origin))
  await runtime.manage(reveal)
  assert.equal(roots.length, 1)
  const [root] = roots
  assert.equal(lan.certificate.fingerprint, root.fingerprint256)
  assert.equal(lan.certificate.expiresAt, +root.validToDate)
  assert.ok(lan.certificate.expiresAt > Date.now())
  const page = await phone(lan.origin, root)
  assert.equal(page.status, 200)
  assert.match(page.body, /app\.js/)
  const report = JSON.stringify(await runtime.manage({ op: 'status' }))
  for (const secret of [basename(directory), 'PRIVATE KEY', 'BEGIN CERTIFICATE', root.raw.toString('base64')])
    assert.ok(!report.includes(secret))
  await runtime.manage({ op: 'stop', kind: 'lan' })
  await assert.rejects(runtime.manage(reveal))
  await assert.rejects(phone(lan.origin, root))
  assert.equal(roots.length, 1)
  await runtime.close()

  const next = fixture(t, directory)
  await next.runtime.manage({ ...start, address: other })
  const reopened = await ready(next.runtime)
  assert.equal(new URL(reopened.origin).hostname, other)
  assert.equal(new URL(reopened.origin).port, new URL(lan.origin).port)
  assert.notEqual(reopened.instanceId, lan.instanceId)
  await next.runtime.manage(reveal)
  assert.deepEqual(next.roots[0].raw, root.raw)
  assert.equal((await phone(reopened.origin, root)).status, 200)
  await assert.rejects(next.runtime.manage({ op: 'invite', kind: 'lan', ifEmpty: lan.instanceId }), /conflict/)
  assert.equal((await next.runtime.manage({ op: 'status' })).lan.inviteUntil, undefined)
})

test('one automatic invitation cannot replace an invitation, a pending page or a paired device', async t => {
  loopback(t)
  const invites = t.mock.method(Devices.prototype, 'invite')
  const { runtime, directory, roots } = fixture(t)
  await runtime.manage(start)
  const lan = await ready(runtime)
  await runtime.manage(reveal)
  const auto = () => runtime.manage({ op: 'invite', kind: 'lan', ifEmpty: lan.instanceId })
  const invited = await auto()
  assert.match(invited.qr, /^data:image\/gif;base64,/)
  const invite = invites.mock.calls[0].result
  await assert.rejects(auto(), /conflict/)
  const pair = await phone(lan.origin, roots[0], '/mobile/v1/pair/start', { invite })
  assert.equal(pair.status, 200)
  const { pending } = (await runtime.manage({ op: 'status' })).lan
  await assert.rejects(auto(), /conflict/)
  await runtime.manage({ kind: 'lan', op: 'approve', id: pending.id, code: pair.body.code })
  const finish = await phone(lan.origin, roots[0], '/mobile/v1/pair/finish', { claim: pair.body.claim }, pair.cookie)
  assert.equal(finish.status, 200)
  assert.equal(finish.body.expiresAt, null)
  await assert.rejects(auto(), /conflict/)
  const status = await runtime.manage({ op: 'status' })
  assert.equal(status.lan.devices.length, 1)
  assert.equal(status.lan.inviteUntil, undefined)
  assert.equal(invites.mock.callCount(), 1)
  for (const secret of [invite, pair.body.claim, finish.body.csrf]) assert.ok(!JSON.stringify(status).includes(secret))

  // A saved Home Screen origin remains useful, but the listener grants and
  // unused invitation must not outlive the listener that issued them.
  await runtime.manage({ op: 'invite', kind: 'lan' })
  const unused = invites.mock.calls[1].result
  await runtime.close()
  const next = fixture(t, directory)
  assert.equal((await next.runtime.manage({ op: 'status' })).lan.state, 'off')
  await next.runtime.manage(start)
  const reopened = await ready(next.runtime)
  assert.equal(reopened.origin, lan.origin)
  assert.notEqual(reopened.instanceId, lan.instanceId)
  assert.deepEqual(reopened.devices, [])
  assert.equal((await phone(lan.origin, roots[0])).status, 200)
  assert.equal((await phone(lan.origin, roots[0], '/mobile/v1/pair/start', { invite: unused })).status, 401)
  assert.equal((await phone(lan.origin, roots[0], '/mobile/v1/view', {}, finish.cookie, finish.body.csrf)).status, 401)
})

test('a busy saved LAN port is reported without changing origins and can be retried', async t => {
  loopback(t)
  const directory = tempDirectory('saved-port-')
  function create(profile: string) {
    const runtime = new MobileRuntime(service, {
      directory: profile,
      async lan() { return { hostname: address, valid: () => true, options: {} } },
    })
    t.after(() => runtime.close())
    return runtime
  }
  const first = create(directory), second = create(directory), otherProfile = create(tempDirectory('other-port-'))
  const manual = { op: 'start', kind: 'lan', address, keyPath: '/test.key', certPath: '/test.crt' }
  await first.manage(manual)
  const { origin } = await ready(first)
  const saved = join(directory, 'mobile-lan', 'port')
  assert.equal(readFileSync(saved, 'utf8'), new URL(origin).port + '\n')
  if (process.platform !== 'win32') assert.equal(statSync(saved).mode & 0o777, 0o600)
  await otherProfile.manage(manual)
  assert.notEqual((await ready(otherProfile)).origin, origin)
  await second.manage(manual)
  for (let i = 0; i < 100; i++) {
    if ((await second.manage({ op: 'status' })).lan.state === 'error') break
    await delay(10)
  }
  const failed = (await second.manage({ op: 'status' })).lan
  assert.equal(failed.error, 'lan_port_busy')
  assert.equal(failed.origin, undefined)
  assert.equal(lanPort(directory), +new URL(origin).port)
  await first.close()
  await second.manage(manual)
  assert.equal((await ready(second)).origin, origin)
})

test('LAN ignores unusable preferences without overwriting them or following links', () => {
  const base = tempDirectory('port-safety-')
  assert.equal(lanPort(), 0)
  assert.equal(lanPort(base), 0)
  const file = join(base, 'mobile-lan', 'port')
  for (const bad of ['443', '65536', '31e3', ' 1234', '9999\n\n', '12345x']) {
    writeFileSync(file, bad, { mode: 0o600 })
    assert.equal(lanPort(base), 0)
    rememberLanPort(base, 23456)
    assert.equal(readFileSync(file, 'utf8'), bad)
  }
  if (process.platform === 'win32') return
  writeFileSync(file, '12345\n')
  assert.equal(lanPort(base), 12345)
  for (const directoryLink of [true, false]) {
    const other = tempDirectory('port-link-')
    if (directoryLink) symlinkSync(join(base, 'mobile-lan'), join(other, 'mobile-lan'))
    else {
      assert.equal(lanPort(other), 0)
      symlinkSync(file, join(other, 'mobile-lan', 'port'))
    }
    assert.equal(lanPort(other), 0)
    rememberLanPort(other, 23456)
    assert.equal(readFileSync(file, 'utf8'), '12345\n')
  }
})

test('manual LAN and tunnel each accept a first invitation for their own instance without exposing a certificate', async t => {
  loopback(t)
  const revealFile = t.mock.fn(async () => {})
  const runtime = new MobileRuntime(service, {
    directory: tempDirectory('manual-'),
    async lan() { return { hostname: address, valid: () => true, options: {} } },
    reveal: revealFile,
    publisher: {
      async start() {
        return { publicOrigin: new URL('https://test.trycloudflare.com'), stability: 'temporary',
          closed: new Promise(() => {}), async stop() {} }
      },
    },
  })
  t.after(() => runtime.close())
  await runtime.manage({ op: 'start', kind: 'lan', address, keyPath: '/manual.key', certPath: '/manual.crt' })
  const lan = await ready(runtime)
  assert.equal(lan.certificate, undefined)
  await assert.rejects(runtime.manage(reveal))
  assert.ok((await runtime.manage({ op: 'invite', kind: 'lan', ifEmpty: lan.instanceId })).qr)
  await assert.rejects(runtime.manage({ op: 'invite', kind: 'lan', ifEmpty: lan.instanceId }), /conflict/)
  await runtime.manage({ op: 'start', kind: 'tunnel', confirmed: true })
  const tunnel = await ready(runtime, 'tunnel')
  await assert.rejects(runtime.manage({ ...reveal, kind: 'tunnel' }))
  await assert.rejects(runtime.manage({ op: 'invite', kind: 'tunnel', ifEmpty: lan.instanceId }), /conflict/)
  assert.ok((await runtime.manage({ op: 'invite', kind: 'tunnel', ifEmpty: tunnel.instanceId })).qr)
  await assert.rejects(runtime.manage({ op: 'invite', kind: 'tunnel', ifEmpty: tunnel.instanceId }), /conflict/)
  assert.equal(revealFile.mock.callCount(), 0)
})
