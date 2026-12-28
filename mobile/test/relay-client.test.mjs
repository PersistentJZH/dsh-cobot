import assert from 'node:assert/strict'
import { test } from 'node:test'
import nacl from 'tweetnacl'
import { bytes, challenge, hex } from '../../src/mobile/protocol/identity.ts'
import { channel, formatOffer } from '../../src/mobile/protocol/link.ts'
import { disconnectRelay, openPhone } from '../src/relay-client.ts'

async function resume(t, expiresAt) {
  const sockets = []
  const closed = t.mock.fn()
  const grant = {
    url: 'wss://relay.example.org/v1/link',
    room: 'r'.repeat(43),
    key: 'ab'.repeat(32),
    expiresAt,
  }
  const client = await openPhone(
    grant,
    () => assert.fail('A resumed session must not pair again'),
    closed,
    new AbortController().signal,
    () => assert.fail('No handshake is needed in this test'),
    () => {
      const socket = { close() {} }
      sockets.push(socket)
      return socket
    },
  )
  t.after(() => client.close())
  return { client, sockets, closed }
}

test('a permanent grant survives a long suspension but stops reconnecting after desktop revocation', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() })
  const { client, sockets, closed } = await resume(t, null)
  client.setActive(false)
  t.mock.timers.tick(30 * 24 * 60 * 60_000)
  client.setActive(true)
  assert.equal(sockets.length, 2)
  assert.equal(closed.mock.callCount(), 0)
  sockets[1].onclose({ code: 1008 })
  client.setActive(true)
  t.mock.timers.tick(60_000)
  assert.equal(sockets.length, 2)
  assert.equal(closed.mock.callCount(), 1)
})

test('a timed grant still expires while the phone is suspended', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() })
  const { client, sockets, closed } = await resume(t, Date.now() + 60_000)
  client.setActive(false)
  t.mock.timers.tick(60_000)
  client.setActive(true)
  assert.equal(sockets.length, 1)
  assert.equal(closed.mock.callCount(), 1)
})

test('disconnect waits for the logout receipt before closing the channel', async (t) => {
  const receipt = Promise.withResolvers()
  const close = t.mock.fn()
  const request = t.mock.fn(() => receipt.promise)
  const result = disconnectRelay({ request, close })
  assert.deepEqual(request.mock.calls[0].arguments, ['logout', {}])
  assert.equal(close.mock.callCount(), 0)
  receipt.resolve({})
  assert.equal(await result, true)
  assert.equal(close.mock.callCount(), 1)
})

test('offline disconnect stops retries and never reports a confirmed revocation', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { client, sockets } = await resume(t, null)
  sockets[0].onclose({ code: 1000 })
  assert.equal(await disconnectRelay(client), false)
  t.mock.timers.tick(60_000)
  assert.equal(sockets.length, 1)
})

test('an unavailable host has a bounded recovery window and never initiates new pairing', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() })
  const { client, sockets, closed } = await resume(t, null)
  const seen = []
  client.onReconnect((retry, host) => seen.push({ retry, host }))
  sockets[0].onclose({ code: 4010 })
  assert.deepEqual(seen.at(-1), { retry: true, host: true })
  t.mock.timers.tick(400)
  assert.equal(sockets.length, 2)
  sockets[1].onclose({ code: 4010 })
  t.mock.timers.tick(10 * 60_000)
  sockets.at(-1).onclose({ code: 4010 })
  assert.equal(closed.mock.callCount(), 1)
  const count = sockets.length
  t.mock.timers.tick(60_000)
  assert.equal(sockets.length, count)
})

function device(t) {
  const url = 'wss://relay.example.org/v1/link', room = 'r'.repeat(43)
  const phone = nacl.sign.keyPair(), host = nacl.sign.keyPair()
  const expiresAt = Date.now() + 30 * 24 * 60 * 60_000
  const contact = { url, room, hostKey: hex(host.publicKey), expiresAt, auto: true }
  const identity = {
    auto: true, publicKey: hex(phone.publicKey),
    sign: async value => nacl.sign.detached(value, phone.secretKey),
    save: t.mock.fn(async () => {}),
  }
  const sockets = [], code = t.mock.fn(), closed = t.mock.fn(), lease = t.mock.fn()
  function dial() {
    const frames = []
    const socket = { frames, send: frame => frames.push(frame), close() {},
      receive: data => socket.onmessage({ data }),
      start(resume) {
        socket.onopen()
        assert.deepEqual(JSON.parse(frames.shift()), { type: 'phone', room, ...(resume && { resume: true }) })
        socket.receive(JSON.stringify({ type: 'ready' }))
      } }
    sockets.push(socket)
    return socket
  }
  const controller = new AbortController()
  t.after(() => controller.abort())
  const open = raw => openPhone(raw, code, closed, controller.signal, () => nacl.randomBytes(32), dial, lease, identity)
  async function identify(socket) {
    const peer = new Uint8Array(socket.frames.shift())
    const pair = nacl.box.keyPair()
    const signed = challenge('host', url, room, peer, pair.publicKey)
    socket.receive(Uint8Array.from([...pair.publicKey, ...nacl.sign.detached(signed, host.secretKey)]).buffer)
    await Promise.resolve()
    const codec = channel(nacl, 'host', pair.secretKey, peer)
    const proof = codec.open(new Uint8Array(socket.frames.shift()))
    assert.equal(proof.type, 'identify')
    assert.ok(nacl.sign.detached.verify(challenge('phone', url, room, peer, pair.publicKey),
      bytes(proof.signature, 64), phone.publicKey))
    return codec
  }
  return { open, contact, identity, sockets, code, closed, lease, identify }
}

test('opted-in enrollment reconnects with a fresh signed identity proof and no bearer grant', async t => {
  const { open, contact, sockets, identity, lease, code, identify } = device(t)
  const { url, room, expiresAt } = contact
  const host = nacl.box.keyPair()
  const pending = open(formatOffer(url, room, host.publicKey, 'a'.repeat(43)))
  const initial = sockets[0]
  initial.start(false)
  await Promise.resolve()
  const hello = new Uint8Array(initial.frames.shift())
  const codec = channel(nacl, 'host', host.secretKey, hello.subarray(0, 32))
  const request = codec.open(hello.subarray(32))
  assert.equal(request.auto, true)
  assert.equal(request.resume, true)
  assert.equal(request.publicKey, identity.publicKey)
  initial.receive(codec.seal({ type: 'code', code: '123456' }).buffer)
  const paired = { type: 'paired', role: 'control', expiresAt }
  initial.receive(codec.seal({ ...paired, contact }).buffer)
  const client = await pending
  assert.deepEqual(identity.save.mock.calls[0].arguments, [contact])
  client.setActive(false)
  client.setActive(true)
  const next = sockets[1]
  next.start(true)
  const resumed = await identify(next)
  next.receive(resumed.seal(paired).buffer)
  const snapshots = []
  client.subscribe(value => snapshots.push(value))
  next.receive(resumed.seal({ type: 'update', data: { messages: [], tasks: [], role: 'control', expiresAt } }).buffer)
  assert.equal(snapshots.length, 1)
  assert.equal(code.mock.callCount(), 1)
  assert.equal(identity.save.mock.callCount(), 1)
  assert.equal(lease.mock.callCount(), 0)
})

test('a saved signing key waits for its desktop after 1008 but expires even across a 30-day suspension', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() })
  const { open, contact, sockets, closed, code } = device(t)
  const client = await open(contact)
  sockets[0].onclose({ code: 1008 })
  t.mock.timers.tick(400)
  sockets[1].start(true)
  client.setActive(false)
  t.mock.timers.tick(0x7fffffff)
  assert.equal(closed.mock.callCount(), 0)
  t.mock.timers.tick(contact.expiresAt - Date.now())
  client.setActive(true)
  assert.equal(sockets.length, 2)
  assert.equal(closed.mock.callCount(), 1)
  assert.equal(code.mock.callCount(), 0)
})

test('offline logout stops automatic device reconnect attempts', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { open, contact, sockets } = device(t)
  const client = await open(contact)
  sockets[0].onclose({ code: 4010 })
  assert.equal(await disconnectRelay(client), false)
  t.mock.timers.tick(60_000)
  assert.equal(sockets.length, 1)
})

test('legacy contacts still ask for approval and retain a one-time resume grant', async t => {
  const { open, contact, sockets, code, lease, identify } = device(t)
  delete contact.auto
  const pending = open(contact)
  const socket = sockets[0]
  socket.start(false)
  const codec = await identify(socket)
  socket.receive(codec.seal({ type: 'code', code: '987654' }).buffer)
  assert.equal(code.mock.calls[0].arguments[0], '987654')
  const key = 'ab'.repeat(32)
  socket.receive(codec.seal({ type: 'paired', role: 'view', resume: key, expiresAt: null }).buffer)
  await pending
  assert.deepEqual(lease.mock.calls[0].arguments[0], { url: contact.url, room: contact.room, key, expiresAt: null })
})

test('a desktop cannot opt the phone into automatic sign-in by itself', async t => {
  const { open, contact, sockets, identity } = device(t)
  delete identity.auto
  const host = nacl.box.keyPair()
  const pending = open(formatOffer(contact.url, contact.room, host.publicKey, 'a'.repeat(43)))
  const socket = sockets[0]
  socket.start(false)
  await Promise.resolve()
  const hello = new Uint8Array(socket.frames.shift())
  const codec = channel(nacl, 'host', host.secretKey, hello.subarray(0, 32))
  assert.equal(codec.open(hello.subarray(32)).auto, undefined)
  socket.receive(codec.seal({ type: 'code', code: '123456' }).buffer)
  socket.receive(codec.seal({ type: 'paired', role: 'view', contact, expiresAt: contact.expiresAt }).buffer)
  await assert.rejects(pending, /closed/)
  assert.equal(identity.save.mock.callCount(), 0)
})
