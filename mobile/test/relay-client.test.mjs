import assert from 'node:assert/strict'
import { test } from 'node:test'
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
