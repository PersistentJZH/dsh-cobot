import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import WebSocket from 'ws'
import { createRelay } from '../server.js'

const randomToken = () => randomBytes(32).toString('hex')
const randomRoom = () => randomBytes(32).toString('base64url')

const webOrigin = 'https://mobile.invalid'
const nativeOrigin = 'https://relay.invalid'
async function setup(t, options = { webOrigin, nativeOrigin }) {
  const token = randomToken()
  const room = randomRoom()
  const server = createRelay({ token, ...options })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(async () => {
    if (server.listening) await new Promise(resolve => server.close(resolve))
  })
  const address = '127.0.0.1:' + server.address().port
  const url = 'ws://' + address + '/v1/link'
  async function open(options) {
    const ws = new WebSocket(url, options)
    await once(ws, 'open')
    return ws
  }
  async function ready(message, options) {
    const ws = await open(options)
    ws.send(JSON.stringify(message))
    const [packet, binary] = await once(ws, 'message')
    assert.equal(binary, false)
    assert.deepEqual(JSON.parse(packet), message.type === 'host' && message.resume ?
      { type: 'ready', resume: true, restore: true } : { type: 'ready' })
    return ws
  }
  async function reject(message, expected = 1008) {
    const ws = await open()
    ws.send(Buffer.isBuffer(message) || typeof message === 'string' ? message : JSON.stringify(message))
    const [code, reason] = await once(ws, 'close')
    assert.equal(code, expected)
    assert.equal(reason.length, 0)
  }
  const host = { type: 'host', token, room }
  const phone = { type: 'phone', room }
  async function pair() {
    return [await ready(host), await ready(phone, { origin: webOrigin })]
  }
  async function retained(options, hostOptions) {
    const computer = await ready({ ...host, resume: true }, hostOptions)
    const mobile = await ready(phone, options)
    await forward(mobile, computer, 60)
    computer.send('{"type":"retain"}')
    await forward(computer, mobile, 40)
    return [computer, mobile]
  }
  return { server, open, ready, pair, retained, reject, host, phone, url, http: 'http://' + address }
}

async function forward(sender, receiver, size) {
  const bytes = randomBytes(size)
  sender.send(bytes)
  const [received, binary] = await once(receiver, 'message')
  assert.equal(binary, true)
  assert.deepEqual(received, bytes)
}

async function detached(computer, generation) {
  const [packet, binary] = await once(computer, 'message')
  assert.equal(binary, false)
  assert.deepEqual(JSON.parse(packet), { type: 'detached', generation })
}

test('requires a 32-byte token in lowercase hex and rejects placeholders', () => {
  for (const token of [undefined, '', 'change-me', '0'.repeat(64), 'abcd'.repeat(16),
    randomToken().slice(1), randomToken().toUpperCase()]) {
    assert.throws(() => createRelay({ token }), /COBOT_RELAY_TOKEN/)
  }
})

test('invalid deployment values fail before binding and never echo credentials', () => {
  const main = fileURLToPath(new URL('../main.js', import.meta.url))
  for (const domain of ['https://host.demo.org', 'relay.example.com', '127.0.0.1', 'server.demo.org']) {
    const token = 'invalid-private-value'
    const result = spawnSync(process.execPath, [main], {
      env: { COBOT_DOMAIN: domain, COBOT_RELAY_TOKEN: token },
      encoding: 'utf8', timeout: 3000,
    })
    assert.equal(result.status, 1)
    assert.match(result.stderr, domain === 'server.demo.org' ? /COBOT_RELAY_TOKEN/ : /COBOT_DOMAIN/)
    assert.ok(!result.stderr.includes(token))
  }
})

test('only exposes health and upgrades the exact link path', async t => {
  const { http, url } = await setup(t)
  const response = await fetch(http + '/healthz')
  assert.equal(response.status, 200)
  assert.equal(await response.text(), 'ok\n')
  assert.equal((await fetch(http + '/v1/link')).status, 404)
  for (const path of ['/', '/index.html', '/app.js', '/icon.png', '/manifest.webmanifest']) {
    assert.equal((await fetch(http + path)).status, 404)
  }
  assert.equal((await fetch(http + '/healthz', { method: 'POST' })).status, 404)
  await assert.rejects(once(new WebSocket(url + '?room=invalid'), 'open'), /404/)
})

test('only a configured HTTPS site may open browser sockets, and only as a phone', async t => {
  const token = randomToken()
  for (const origin of ['*', 'null', 'http://mobile.invalid', 'https://mobile.invalid/', 'https://u@mobile.invalid']) {
    assert.throws(() => createRelay({ token, webOrigin: origin }), /COBOT_WEB_ORIGIN/)
  }
  const { open, host, pair } = await setup(t)
  for (const origin of ['http://mobile.invalid', nativeOrigin, 'null', webOrigin + ':444', webOrigin + '.other.invalid']) {
    await assert.rejects(open({ origin }), /403/)
  }
  const browser = await open({ origin: webOrigin })
  browser.send(JSON.stringify(host))
  assert.equal((await once(browser, 'close'))[0], 1008)
  const [desktop, phone] = await pair()
  await forward(desktop, phone, 50)
})

test('native-only deployments refuse browser origins and support the native stack Origin', async t => {
  const { open, ready, host, phone } = await setup(t, { nativeOrigin })
  for (const origin of [nativeOrigin, webOrigin]) await assert.rejects(open({ origin }), /403/)
  const headers = { 'X-CoBot-Native': '1' }
  await assert.rejects(open({ origin: webOrigin, headers }), /403/)
  const desktop = await ready(host)
  const mobile = await ready(phone, { origin: nativeOrigin, headers })
  await forward(mobile, desktop, 50)
})

test('denies malformed, unauthorized and out-of-order registration', async t => {
  const { host, phone, reject, ready } = await setup(t)
  for (const invalid of ['{', 'null', Buffer.from(JSON.stringify(host)), ' '.repeat(513),
    { ...host, room: 'bad' }, { ...host, token: randomToken() }, { ...host, type: 'other' },
    { ...phone, extra: true }, phone]) {
    await reject(invalid)
  }
  const computer = await ready(host)
  computer.send(Buffer.from('unpaired'))
  assert.equal((await once(computer, 'close'))[0], 1008)
})

test('preserves binary bytes in both directions and never evicts an existing pair', async t => {
  const { host, phone, reject, ready } = await setup(t)
  const computer = await ready(host)
  await reject({ ...host, room: randomRoom() })
  await reject({ ...phone, room: randomRoom() })
  const mobile = await ready(phone, { origin: webOrigin })
  await reject(phone)
  await reject(host)
  await forward(mobile, computer, 32 * 1024)
  await forward(computer, mobile, 2 * 1024 * 1024)
})

test('either endpoint leaving closes the other and releases the slot', async t => {
  const { pair, phone, reject } = await setup(t)
  for (const leaving of [0, 1]) {
    const peers = await pair()
    const closed = Promise.all(peers.map(ws => once(ws, 'close')))
    peers[leaving].close()
    await closed
    await reject(phone)
  }
})

test('resume negotiation alone cannot retain a room before approval', { timeout: 3000 }, async t => {
  const { host, phone, ready, reject } = await setup(t)
  await reject({ ...host, resume: 'true' })
  const computer = await ready({ ...host, resume: true })
  await reject({ ...phone, resume: true })
  const mobile = await ready(phone)
  await forward(computer, mobile, 100)
  const closed = once(computer, 'close')
  mobile.close()
  await closed
  await reject({ ...phone, resume: true })
})

test('after a restart only authenticated non-browser desktops can restore a room', { timeout: 3000 }, async t => {
  const { host, phone, open, ready, reject } = await setup(t)
  const restore = { ...host, resume: true, restore: true }
  const resume = { ...phone, resume: true }
  await reject(resume, 4010)
  for (const invalid of [phone, { ...resume, restore: true }, { ...host, restore: true },
    { ...restore, resume: false }, { ...restore, restore: 'true' }, { ...restore, extra: 0 },
    { ...restore, token: randomToken() }, { ...restore, room: 'bad' }]) await reject(invalid)
  const browser = await open({ origin: webOrigin })
  browser.send(JSON.stringify(restore))
  assert.equal((await once(browser, 'close'))[0], 1008)
  const computer = await ready(restore)
  await reject(phone)
  await reject({ ...resume, room: randomRoom() })
  const mobile = await ready(resume)
  await forward(mobile, computer, 77)
  computer.send('{"type":"attached","generation":1}')
  await forward(computer, mobile, 73)
})

test('an interrupted approved desktop can restore without eviction, replay or premature attachment', { timeout: 3000 }, async t => {
  const { host, phone, ready, retained, reject } = await setup(t)
  const [computer, mobile] = await retained()
  const restore = { ...host, resume: true, restore: true }
  const resume = { ...phone, resume: true }
  await reject({ ...restore, token: randomToken() })
  await reject(restore, 4009)
  await forward(computer, mobile, 40)
  const closed = once(mobile, 'close')
  computer.terminate()
  assert.equal((await closed)[0], 4010)
  await reject(resume, 4010)
  await reject(phone)
  const replacement = await ready(restore)
  replacement.send(randomBytes(48))
  const candidate = await ready(resume)
  const packets = []
  candidate.on('message', message => packets.push(message))
  await forward(candidate, replacement, 80)
  replacement.send(randomBytes(44))
  const detachedPair = Promise.all([detached(replacement, 2), once(candidate, 'close')])
  replacement.send('{"type":"drop","generation":1}')
  assert.equal((await detachedPair)[1][0], 1008)
  assert.deepEqual(packets, [])
  const active = await ready(resume)
  await forward(active, replacement, 55)
  replacement.send('{"type":"attached","generation":1}')
  replacement.send(randomBytes(32))
  replacement.send('{"type":"attached","generation":2}')
  await forward(replacement, active, 45)
  const end = once(active, 'close')
  replacement.close(1000)
  assert.equal((await end)[0], 1000)
  await reject(resume)
})

test('retry hints exclude policy violations, clean closes and unapproved desktops', { timeout: 3000 }, async t => {
  const { host, phone, ready, retained, reject } = await setup(t)
  const resume = { ...phone, resume: true }
  const computer = await ready({ ...host, resume: true })
  const mobile = await ready(phone)
  await reject(resume)
  const closed = once(mobile, 'close')
  computer.terminate()
  assert.notEqual((await closed)[0], 4010)
  await reject(resume)
  for (const code of [1000, 1008, undefined]) {
    const [desktop, handset] = await retained()
    const end = once(handset, 'close')
    desktop.close(code)
    assert.notEqual((await end)[0], 4010)
    await reject(resume)
  }
})

test('missed desktop heartbeats permit restore, but an unverified replacement phone still times out', { timeout: 3000 }, async t => {
  const { host, phone, ready, retained, reject } = await setup(t)
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] })
  const [computer, mobile] = await retained(undefined, { autoPong: false })
  const ping = Promise.all([once(computer, 'ping'), once(mobile, 'ping')])
  t.mock.timers.tick(20000)
  await ping
  await forward(mobile, computer, 16)
  const end = once(mobile, 'close')
  t.mock.timers.tick(20000)
  assert.equal((await end)[0], 4010)
  const resume = { ...phone, resume: true }
  await reject(resume, 4010)
  const replacement = await ready({ ...host, resume: true, restore: true })
  const stalled = await ready(resume)
  const expired = Promise.all([detached(replacement, 2), once(stalled, 'close')])
  t.mock.timers.tick(15000)
  assert.equal((await expired)[1][0], 1008)
  const active = await ready(resume)
  await forward(active, replacement, 44)
  replacement.send('{"type":"attached","generation":2}')
  await forward(replacement, active, 46)
})

test('a retained room drops snapshots until the desktop accepts the replacement phone', { timeout: 3000 }, async t => {
  const { host, phone, ready, retained, reject } = await setup(t)
  const [computer, mobile] = await retained()
  const resume = { ...phone, resume: true }
  await reject(resume, 4009)
  await reject(phone)
  await reject({ ...resume, room: randomRoom() })
  const left = detached(computer, 1)
  mobile.terminate()
  await left
  await reject(host)
  computer.send(randomBytes(123))
  const candidate = await ready(resume)
  const sizes = []
  candidate.on('message', packet => sizes.push(packet.length))
  await forward(candidate, computer, 100)
  computer.send(randomBytes(456))
  computer.send('{"type":"attached","generation":1}')
  await forward(computer, candidate, 200)
  assert.deepEqual(sizes, [200])
  await forward(candidate, computer, 150)
  const closed = once(candidate, 'close')
  computer.close()
  await closed
  await reject(resume)
  await ready(host)
})

test('dropping an invalid candidate leaves later connections untouched by stale decisions', { timeout: 3000 }, async t => {
  const { phone, ready, retained } = await setup(t)
  const [computer, mobile] = await retained()
  const resume = { ...phone, resume: true }
  const left = detached(computer, 1)
  mobile.close()
  await left
  const first = await ready(resume)
  await forward(first, computer, 55)
  const dropped = Promise.all([detached(computer, 2), once(first, 'close')])
  computer.send('{"type":"drop","generation":1}')
  await dropped
  const second = await ready(resume)
  await forward(second, computer, 33)
  computer.send('{"type":"drop","generation":1}')
  computer.send('{"type":"attached","generation":1}')
  computer.send(randomBytes(54))
  computer.send('{"type":"attached","generation":2}')
  await forward(computer, second, 32)
  const gone = detached(computer, 3)
  second.send('{"type":"retain"}')
  await gone
  computer.send('{"type":"attached","generation":3}')
  const third = await ready(resume)
  computer.send(randomBytes(61))
  computer.send('{"type":"attached","generation":3}')
  await forward(computer, third, 37)
})

test('a sleeping phone and a stalled recovery free only the phone slot', { timeout: 3000 }, async t => {
  const { phone, ready, retained } = await setup(t)
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] })
  const [computer, mobile] = await retained({ autoPong: false })
  const ping = Promise.all([once(computer, 'ping'), once(mobile, 'ping')])
  t.mock.timers.tick(20000)
  await ping
  await forward(computer, mobile, 16)
  const asleep = detached(computer, 1)
  t.mock.timers.tick(20000)
  await asleep
  const resume = { ...phone, resume: true }
  await ready(resume)
  const stalled = detached(computer, 2)
  t.mock.timers.tick(15000)
  await stalled
  const active = await ready(resume)
  await forward(active, computer, 55)
  computer.send('{"type":"attached","generation":2}')
  await forward(computer, active, 42)
})

test('rejects text, empty and oversized application messages and releases both peers', async t => {
  const { pair } = await setup(t)
  for (const [side, payload, code] of [
    [0, 'plaintext', 1008], [1, Buffer.alloc(0), 1008],
    [1, Buffer.alloc(32 * 1024 + 1), 1008], [0, Buffer.alloc(2 * 1024 * 1024 + 1), 1009],
  ]) {
    const peers = await pair()
    const closed = Promise.all(peers.map(ws => once(ws, 'close')))
    peers[side].send(payload)
    assert.equal((await closed)[side][0], code)
  }
})

test('limits bursts on an authenticated connection', async t => {
  const { pair } = await setup(t)
  const [computer, mobile] = await pair()
  const closed = Promise.all([once(computer, 'close'), once(mobile, 'close')])
  for (let i = 0; i < 150; i++) mobile.send(Buffer.of(1))
  assert.equal((await closed)[1][0], 1008)
})

test('bounds pending registrations and shuts down with open upgraded sockets', async t => {
  const { server, open } = await setup(t)
  const pending = await Promise.all(Array.from({ length: 8 }, () => open()))
  await assert.rejects(open(), /429/)
  const closed = Promise.all(pending.map(ws => once(ws, 'close')))
  await new Promise(resolve => server.close(resolve))
  await closed
})

test('ends an unauthenticated socket after the registration deadline', { timeout: 8000 }, async t => {
  const { open } = await setup(t)
  const ws = await open()
  assert.equal((await once(ws, 'close'))[0], 1008)
})

test('a missed pong drops the pair and allows a new registration', { timeout: 3000 }, async t => {
  const { ready, host, phone } = await setup(t)
  t.mock.timers.enable({ apis: ['setInterval'] })
  const computer = await ready(host)
  const mobile = await ready(phone, { autoPong: false })
  const ping = Promise.all([once(computer, 'ping'), once(mobile, 'ping')])
  const closed = Promise.all([once(computer, 'close'), once(mobile, 'close')])
  t.mock.timers.tick(20000)
  await ping
  await forward(computer, mobile, 16)
  t.mock.timers.tick(20000)
  const [hostClose, phoneClose] = await closed
  assert.equal(hostClose[0], 1000)
  assert.equal(phoneClose[0], 1006)
  await ready(host)
})
