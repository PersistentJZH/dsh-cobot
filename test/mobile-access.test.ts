import assert from 'node:assert/strict'
import { execFileSync, fork, type ChildProcess } from 'node:child_process'
import { generateKeyPairSync } from 'node:crypto'
import { EventEmitter, once } from 'node:events'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { get } from 'node:https'
import { syncBuiltinESMExports } from 'node:module'
import os from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { test, type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { lanAddresses, prepareLan } from '../src/mobile/access/lan.ts'
import { monitorTunnel, quickOrigin, QuickTunnel, tunnelSupported } from '../src/mobile/access/quick-tunnel.ts'
import { MobileRuntime } from '../src/mobile/runtime.ts'
import { tempDirectory } from './temp-directory.ts'

const posix = { skip: process.platform === 'win32' }

test('LAN requires an assigned RFC 1918 address and an unexpired matching key and SAN', posix, async t => {
  const address = '192.168.12.7'
  const entries = [address, '172.31.1.1', '10.1.2.3', '172.32.0.3', '192.169.1.1', '127.0.0.1', '0.0.0.0']
  let mac = '01:23:45:67:89:ab'
  const mock = t.mock.method(os, 'networkInterfaces', () => ({
    en0: entries.map(address => ({ address, mac, family: 'IPv4', internal: false })),
  }))
  syncBuiltinESMExports()
  t.after(() => { mock.mock.restore(); syncBuiltinESMExports() })
  assert.deepEqual(lanAddresses(), entries.slice(0, 3))
  const dir = tempDirectory('lan-')
  const certPath = join(dir, 'certificate.pem')
  const keyPath = join(dir, 'key.pem')
  const config = join(dir, 'test.cnf')
  writeFileSync(config, `[req]
prompt=no
distinguished_name=dn
x509_extensions=server
[dn]
CN=cobot.test
[server]
subjectAltName=DNS:cobot.test,IP:${address}
`)
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
    '-keyout', keyPath, '-out', certPath, '-config', config], { stdio: 'ignore' })
  const input = { address, certPath, keyPath }
  const { options, hostname, valid } = await prepareLan({ ...input, hostname: 'CoBot.test' })
  assert.equal(hostname, 'cobot.test')
  assert.equal((await prepareLan(input)).hostname, address)
  assert.ok(valid())
  mac = '12:34:56:78:90:ab'
  assert.equal(valid(), false)
  mac = '01:23:45:67:89:ab'
  const future = Date.now() + 2 * 86_400_000
  const clock = t.mock.method(Date, 'now', () => future)
  assert.equal(valid(), false)
  await assert.rejects(prepareLan(input), /lan_certificate/)
  clock.mock.restore()

  // Use the validated TLS context on loopback only. A simulated publisher
  // must get a separate port and never affect the LAN listener when stopped.
  let tunnelPort
  const runtime = new MobileRuntime({ binding: () => ({ version: 'test', workspaces: 0, apps: [], control: true }) }, {
    lan: async () => ({ options, hostname, valid }),
    publisher: {
      async start({ port }) {
        tunnelPort = port
        return { publicOrigin: new URL('https://test.trycloudflare.com'), stability: 'temporary',
          closed: new Promise(() => {}), async stop() {} }
      },
    },
  })
  t.after(() => runtime.close())
  await runtime.manage({ ...input, op: 'start', kind: 'lan', address: '127.0.0.1' })
  await runtime.manage({ op: 'start', kind: 'tunnel', confirmed: true })
  const status = () => runtime.manage({ op: 'status' })
  for (let i = 0; i < 100; i++) {
    const { lan, tunnel } = await status()
    if (lan.state === 'ready' && tunnel.state === 'ready') break
    await delay(10)
  }
  const { lan, tunnel } = await status()
  assert.equal(tunnel.state, 'ready')
  assert.equal(lan.state, 'ready')
  const url = new URL(lan.origin)
  assert.notEqual(+url.port, tunnelPort)
  const page = host => new Promise<number>((resolve, reject) => {
    get({ host: '127.0.0.1', port: url.port, servername: hostname, ca: options.cert, headers: { host }, agent: false },
      response => {
        response.resume()
        response.once('end', () => resolve(response.statusCode!))
      }).on('error', reject)
  })
  assert.equal(await page(url.host), 200)
  assert.equal(await page(hostname), 403)
  assert.equal(await page(new URL(tunnel.origin).host), 403)
  await runtime.manage({ op: 'stop', kind: 'tunnel' })
  assert.equal(await page(url.host), 200)
  mac = '12:34:56:78:90:ab'
  runtime.reconcile()
  await runtime.manage({ op: 'stopAll' })
  await assert.rejects(page(url.host))
  mac = '01:23:45:67:89:ab'
  for (const address of ['0.0.0.0', '::', '127.0.0.1', '192.168.12.8', '172.32.0.3'])
    await assert.rejects(prepareLan({ ...input, address }), /lan_address/)
  for (const hostname of ['https://cobot.test/', '127.0.0.1', 'cobot.test:443', 'localhost'])
    await assert.rejects(prepareLan({ ...input, hostname }), /lan_address/)
  await assert.rejects(prepareLan({ ...input, hostname: 'other.test' }), /lan_certificate/)
  const { privateKey } = generateKeyPairSync('ed25519')
  writeFileSync(keyPath, privateKey.export({ format: 'pem', type: 'pkcs8' }))
  await assert.rejects(prepareLan(input), /lan_certificate/)
  await assert.rejects(prepareLan({ ...input, keyPath: dir }), /lan_certificate/)
})

test('only exact single-label origins are eligible for publication', async () => {
  const origin = 'https://test-abc.trycloudflare.com'
  assert.equal(quickOrigin(origin + '/')?.origin, origin)
  for (const token of ['https://api.trycloudflare.com', 'https://x.y.trycloudflare.com',
    'https://-bad.trycloudflare.com', 'https://bad-.trycloudflare.com', 'http://test-abc.trycloudflare.com',
    'https://user@x.trycloudflare.com', ...[':443', ':80', '?', '#', '/a/..', '.evil'].map(s => origin + s)])
    assert.equal(quickOrigin(token), undefined)
  const lifecycle = { signal: new AbortController().signal, onHealth() {} }
  await assert.rejects(new QuickTunnel().start({ host: '127.0.0.1', port: 0 }, lifecycle),
    tunnelSupported ? /tunnel_failed/ : /tunnel_unsupported/)
})

function guard() {
  const child = Object.assign(new EventEmitter(), {
    stdout: new PassThrough(), stderr: new PassThrough(), connected: true,
    send() { child.connected = false; queueMicrotask(() => child.emit('exit', 0)) },
  })
  return child as unknown as ChildProcess
}

test('a URL alone times out, aborted startups and unconfirmed exits never publish', async () => {
  const controller = new AbortController()
  const lifecycle = { signal: controller.signal, onHealth() {} }
  const child = guard()
  const opening = monitorTunnel(child, lifecycle, 25)
  child.stdout!.emit('data', 'https://alpha.trycloudflare.com\n')
  await assert.rejects(opening, /tunnel_timeout/)
  assert.equal(child.connected, false)
  const failed = guard()
  const cleanup = monitorTunnel(failed, lifecycle)
  failed.stderr!.emit('data', 'quick tunnel provisioning failed with status 429\n')
  failed.emit('exit', null, 'SIGKILL')
  await assert.rejects(cleanup, /tunnel_cleanup/)
  const aborted = monitorTunnel(guard(), lifecycle)
  controller.abort()
  await assert.rejects(aborted, /tunnel_exit/)
})

test('startup errors drain fragmented diagnostics without exposing output or treating warnings as fatal', async () => {
  const lifecycle = { signal: new AbortController().signal, onHealth() {} }
  for (const [detail, message] of [
    ['quick tunnel provisioning failed with status 429', 'tunnel_rate_limited'],
    ['error code: 1015', 'tunnel_rate_limited'],
    ['quick tunnel provisioning failed with status 403', 'tunnel_denied'],
    ['quick tunnel provisioning failed with status 503', 'tunnel_service'],
    ['failed to request quick Tunnel: Post "https://private.invalid"', 'tunnel_network'],
    ['edge discovery: error looking up Cloudflare edge IPs', 'tunnel_network'],
    ['unrecognized failure with some private output', 'tunnel_failed'],
    ['x'.repeat(8200) + ' error code: 1015', 'tunnel_failed'],
  ]) {
    const child = guard()
    const opening = monitorTunnel(child, lifecycle)
    child.stderr!.emit('data', detail.slice(0, 5))
    child.emit('exit', 64)
    child.stderr!.emit('data', detail.slice(5))
    child.stderr!.emit('end')
    child.emit('close', 64)
    await assert.rejects(opening, { message })
  }
})

async function eventually(predicate: () => boolean) {
  for (let i = 0; i < 300; i++) {
    if (predicate()) return
    await delay(20)
  }
  assert.fail('Timed out waiting for simulated tunnel')
}

// The fixture has no forwarding code. The only socket it opens is a local
// HTTP server implementing the two cloudflared metrics responses.
function fixture(t: TestContext) {
  const dir = tempDirectory('guard-')
  const executable = join(dir, 'fixture.cjs')
  const script = join(dir, 'guard.mjs')
  const info = join(dir, 'state')
  const control = join(dir, 'control')
  const mode = (status: string) => writeFileSync(control, status)
  mode('ready')
  writeFileSync(executable, `#!${process.execPath}
const fs = require('node:fs')
const mode = () => fs.readFileSync(${JSON.stringify(control)}, 'utf8')
if (process.argv[2] === '--version') {
  const now = new Date()
  const version = mode() === 'old' ? '2022.1.1' : now.getUTCFullYear() + '.' + (now.getUTCMonth() + 1) + '.1'
  process.stdout.write('cloudflared version ' + version + ' (built for tests)\\n')
} else if (mode() === 'limited') {
  process.stderr.write('quick tunnel provisioning failed with status 429\\n')
  process.exitCode = 1
} else {
  setTimeout(() => process.exit(), 15000).unref()
  const host = 'test-abc.trycloudflare.com'
  const server = require('node:http').createServer((req, res) => {
    res.end(JSON.stringify(req.url === '/ready' ? { status: 200, readyConnections: mode() === 'lost' ? 0 : 1 }
      : { hostname: mode() === 'changed' ? 'different.trycloudflare.com' : host }))
  })
  server.listen(0, '127.0.0.1', () => {
    const data = { pid: process.pid, args: process.argv.slice(2), dir: process.cwd(), env: process.env,
      permissions: fs.statSync('.').mode & 511 }
    // The parent treats the file's existence as the ready signal.
    const stateFile = ${JSON.stringify(info)}
    fs.writeFileSync(stateFile + '.tmp', JSON.stringify(data))
    fs.renameSync(stateFile + '.tmp', stateFile)
    process.stderr.write('x'.repeat(20000) + ' https://ignore.trycloudflare.com\\n')
    process.stderr.write('transient dial tcp: i/o timeout\\n')
    process.stdout.write('INF | https://test-')
    process.stderr.write('Starting metrics server on 127.0.0.1:' + server.address().port + '/metrics\\n')
    process.stderr.write('INF Registered tunnel con')
    setTimeout(() => {
      process.stdout.write('abc.trycloudflare.com  |\\n')
      process.stderr.write('nection connIndex=0\\n')
    }, 10)
  })
}
`, { mode: 0o700 })
  const url = new URL('../src/mobile/access/tunnel-guard.ts', import.meta.url).href
  writeFileSync(script, `import { supervise } from '${url}'
process.exitCode = await supervise(54321, async () => process.argv[2] ? undefined : ${JSON.stringify(executable)})`)
  const launch = (missing = false) => {
    const child = fork(script, missing ? ['missing'] : [], {
      silent: true, env: { DSH_FAKE_SECRET: 'private' }, execArgv: [],
    })
    t.after(() => { if (child.connected) child.disconnect() })
    return child
  }
  return { info, script, mode, launch, state: () => JSON.parse(readFileSync(info, 'utf8')) }
}

test('provider rejection reaches desktop status and audit as a fixed code and releases the listener', posix, async t => {
  const f = fixture(t)
  f.mode('limited')
  let port = 0
  const runtime = new MobileRuntime({ binding: () => ({ version: 'test', workspaces: 0, apps: [], control: true }) }, {
    publisher: { start(target, lifecycle) { port = target.port; return monitorTunnel(f.launch(), lifecycle) } },
  })
  t.after(() => runtime.close())
  const start = { op: 'start', kind: 'tunnel', confirmed: true }
  await runtime.manage(start)
  for (let i = 0; i < 300; i++) {
    const { tunnel, audit } = await runtime.manage({ op: 'status' })
    if (tunnel.state !== 'error') { await delay(10); continue }
    assert.equal(tunnel.error, 'tunnel_rate_limited')
    assert.equal(tunnel.origin, undefined)
    assert.equal(audit[0].code, 'tunnel_rate_limited')
    assert.ok(port > 0)
    await assert.rejects(fetch('http://127.0.0.1:' + port))
    await assert.rejects(runtime.manage({ ...start, confirmed: false }), /forbidden/)
    return
  }
  assert.fail('The rejected tunnel should have shut down')
})

test('isolated guard checks installed version, registration, host, probes and safe cleanup', posix, async t => {
  const f = fixture(t)
  const changes: boolean[] = []
  const lifecycle = { signal: new AbortController().signal, onHealth: (up: boolean) => changes.push(up) }
  await assert.rejects(monitorTunnel(f.launch(true), lifecycle), /tunnel_missing/)
  f.mode('old')
  await assert.rejects(monitorTunnel(f.launch(), lifecycle), /tunnel_version/)
  f.mode('lost')
  let published = false
  const pending = monitorTunnel(f.launch(), lifecycle, 6000, 50).then(endpoint => {
    published = true
    return endpoint
  })
  await eventually(() => existsSync(f.info))
  await delay(300)
  assert.equal(published, false)
  f.mode('ready')
  const endpoint = await pending
  const { dir, args, env, permissions } = f.state()
  assert.deepEqual(args, ['tunnel', '--config', join(env.HOME, 'config.yml'), '--no-autoupdate',
    '--management-diagnostics=false', '--grace-period', '1s',
    '--metrics', '127.0.0.1:0', '--url', 'http://127.0.0.1:54321'])
  assert.equal(permissions, 0o700)
  assert.equal(env.HOME, env.TMPDIR)
  assert.deepEqual(Object.keys(env).filter(key => key !== '__CF_USER_TEXT_ENCODING').sort(), ['HOME', 'TMPDIR'])
  assert.equal(endpoint.publicOrigin.origin, 'https://test-abc.trycloudflare.com')
  f.mode('lost')
  await eventually(() => changes.length === 1)
  f.mode('ready')
  await eventually(() => changes.length === 2)
  f.mode('lost')
  assert.equal((await endpoint.closed).reason, 'tunnel_lost')
  assert.deepEqual(changes, [false, true, false])
  await Promise.all([endpoint.stop(), endpoint.stop()])
  assert.equal(existsSync(dir), false)

  f.mode('ready')
  const second = await monitorTunnel(f.launch(), lifecycle, 6000, 50)
  f.mode('changed')
  assert.equal((await second.closed).reason, 'tunnel_changed')
  await second.stop()
})

test('a killed host loses its IPC lease, reaping the tunnel and private directory', posix, async t => {
  const f = fixture(t)
  const host = f.script + '.host.mjs'
  writeFileSync(host, `import { fork } from 'node:child_process'
fork(${JSON.stringify(f.script)}, [], { silent: true, detached: true, execArgv: [] })`)
  const parent = fork(host, [], { silent: true, execArgv: [] })
  t.after(() => { if (!parent.killed) parent.kill() })
  await eventually(() => existsSync(f.info))
  const { pid, dir } = f.state()
  assert.ok(existsSync(dir))
  process.kill(pid, 0)
  const exited = once(parent, 'exit')
  parent.kill('SIGKILL')
  await exited
  await eventually(() => !existsSync(dir))
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' })
})
