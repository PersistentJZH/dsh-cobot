import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { chmodSync, linkSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import WebSocket from 'ws'
import nacl from 'tweetnacl'
import { createRelay } from '../relay/server.js'
import { openPhone } from '../mobile/src/relay-client.ts'
import { MobileRuntime } from '../src/mobile/runtime.ts'
import { MobileService } from '../src/mobile/service.ts'
import { channel, parseOffer, relayURL } from '../src/mobile/protocol/link.ts'
import { hex, type Contact, type PhoneIdentity } from '../src/mobile/protocol/identity.ts'
import { TrustedDevices } from '../src/mobile/trust.ts'
import { grantKey, type Resume } from '../src/mobile/protocol/resume.ts'

const url = 'wss://relay.cobot.test/v1/link'

async function until<T>(get: () => T | undefined | Promise<T | undefined>) {
  for (let i = 0; i < 300; i++) {
    const value = await get()
    if (value) return value
    await delay(10)
  }
  assert.fail('Local relay timed out')
}

async function fixture(t: TestContext, directory?: string, dialErrors: string[] = []) {
  const token = randomBytes(32).toString('hex')
  const relay = createRelay({ token })
  relay.listen(0, '127.0.0.1')
  await once(relay, 'listening')
  const local = 'ws://127.0.0.1:' + relay.address().port + '/v1/link'
  const binding = { version: 'one', workspaces: 1, control: true, apps: [] }
  let now = Date.now(), dials = 0, writes = 0, views = 0, disconnected = 0
  let detached = 0, saved: Resume | undefined
  const phones: WebSocket[] = []
  const stop = new AbortController()
  const desktop = { text: '只在两端显示的对话', pending: undefined as Promise<void> | undefined }
  const received: Buffer[] = []
  // Exercise the real mobile projection and permission checks, using a
  // synthetic host conversation rather than an actual DSH workspace.
  const target = { project: 'private-project', id: randomUUID(), key: randomUUID() }
  const room = randomUUID(), taskId = randomUUID()
  const title = '检查项目的启动配置'
  const history = [{ role: 'assistant', text: '工作区配置已检查' }]
  const deliveries: object[] = []
  const sessionService = new MobileService({ mobile: {
    frame: () => ({ seq: 1, draft: views > 1 ? '新内容' : '' }),
    canSend: () => true,
    snapshot: (_workspaces, _cobot, _selection, crew) => ({
      rooms: crew ? [{ id: room, name: 'Reviewer', avatar: 2, type: 'direct', workspaceIds: [target.project] }] : undefined,
      tasks: crew ? [{ id: taskId, title: 'Verify docs', room, phase: 'running', status: 'active', canCancel: false,
        projects: [{ workspace: 'private-workspace', status: 'running' }] }] : [],
      messages: [{ role: 'assistant', text: desktop.text }],
      projects: [{ project: target.project, workspace: 'private-workspace', name: 'Demo' }] }),
    room: selected => {
      assert.equal(selected, room)
      return { messages: [{ sender: 'user', text: 'Verify docs', taskId }], running: false }
    },
    sendRoom: async (selected, text, id, guard) => {
      guard()
      assert.equal(selected, room)
      assert.equal(id, taskId)
      deliveries.push({ text })
      return { accepted: true }
    },
    sessions: async project => {
      assert.equal(project, target.project)
      return [{ id: target.id, key: target.key, title, running: false }]
    },
    session: async selected => {
      assert.deepEqual(selected, target)
      return { messages: history, title, running: false, writable: true }
    },
    sendSession: async (selected, text, requestId, guard) => {
      guard()
      deliveries.push({ selected, text, requestId })
      history.push({ role: 'user', text }, { role: 'assistant', text: '已在原会话继续' })
      return { accepted: true }
    },
  } }, {})
  const service = {
    binding: () => binding,
    async view({cursor}, _guard, _signal, device) {
      views++
      if (device.shareWorkspaces) return sessionService.view({ cursor }, _guard, _signal, device)
      if (cursor) return { cursor: randomUUID(), append: views === 2 ? '新内容' : '' }
      return { cursor: randomUUID(), draft: '', running: true, tasks: [],
        ...(device.shareStats && { stats: { workspaces: binding.workspaces } }),
        messages: [{ role: 'assistant', text: desktop.text }] }
    },
    readSession: sessionService.readSession.bind(sessionService),
    async write(op, guard, signal, device) {
      if (op.action === 'sendSession' || op.action === 'sendRoom') return sessionService.write(op, guard, signal, device)
      writes++
      if (desktop.pending) await desktop.pending
      return { status: 'accepted' }
    },
  }
  const runtime = new MobileRuntime(service, {
    directory,
    now: () => now,
    dial(address) {
      dials++
      assert.equal(address, url)
      const code = dialErrors[dials - 1]
      if (code) return new WebSocket(local, {
        finishRequest: request => request.destroy(Object.assign(Error('failed before upgrade'), { code })),
      })
      const socket = new WebSocket(local)
      socket.on('message', (msg, binary) => {
        if (binary) received.push(Buffer.from(msg))
        else if (JSON.parse(msg.toString()).type === 'detached') detached++
      })
      return socket
    },
  })
  t.after(async () => {
    stop.abort()
    await runtime.close()
    await new Promise(resolve => relay.close(resolve))
  })
  const cmd = (op, data = {}) => runtime.manage({ kind: 'relay', op, ...data })
  const status = async () => (await cmd('status')).relay
  const start = { token, url, confirmed: true }
  const startRelay = async () => {
    await cmd('start', start)
    await until(async () => (await status()).state === 'ready')
    return (await cmd('invite')).relayOffer!
  }
  const phone = (raw, show, identity?: PhoneIdentity) => openPhone(raw, show, () => disconnected++, stop.signal,
    () => randomBytes(32), address => {
      assert.equal(address, url)
      const socket = new WebSocket(local)
      phones.push(socket)
      socket.on('message', (msg, binary) => { if (binary) received.push(Buffer.from(msg)) })
      return socket
    }, grant => { saved = grant }, identity)
  async function pair(role = 'view', shareStats?: boolean,
    grants: { shareWorkspaces?: boolean; shareSessions?: boolean; idleMinutes?: number } = {}, crew = false) {
    const raw = await startRelay()
    const info = parseOffer(raw)
    assert.equal(info.url, url)
    assert.ok(!raw.includes(token))
    let code
    const opening = phone(raw, text => { code = text })
    await until(() => code)
    assert.match(code, /^\d{6}$/)
    const { pending } = await status()
    assert.ok(pending)
    assert.equal(views, 0)
    const scopes = { cobot: true, crew, sendCoBot: role === 'control', sendSession: role === 'control' && !!grants.shareSessions,
      cancelReply: false, cancelTask: false }
    const payload = { id: pending.id, role, code, shareStats, ...grants, scopes }
    await assert.rejects(cmd('approve', { ...payload, code: code === '123456' ? '123457' : '123456' }), /forbidden/)
    await assert.rejects(cmd('invite'), /conflict/)
    await cmd('approve', payload)
    const client = await opening
    const snapshots = []
    client.subscribe(v => snapshots.push(v))
    await until(() => snapshots.length >= 2)
    assert.equal(snapshots[0].messages[0].text, '只在两端显示的对话')
    assert.equal(snapshots[1].draft, '新内容')
    for (const page of snapshots) assert.deepEqual(page.stats, shareStats ? { workspaces: binding.workspaces } : undefined)
    assert.equal(client.role, role)
    const report = JSON.stringify(await cmd('status'))
    assert.ok(saved && saved.expiresAt === snapshots[0].expiresAt)
    for (const secret of [info.invite, token, info.room, raw, saved.key]) assert.ok(!report.includes(secret))
    for (const secret of [info.invite, token, saved.key, '只在两端显示的对话', '新内容']) {
      assert.ok(!Buffer.concat(received).includes(secret))
    }
    return client
  }
  return { status, cmd, start, startRelay, phone, pair, binding, phones, desktop, saved: () => saved,
    target, title, deliveries, received,
    advance: ms => now += ms, counts: () => ({ dials, views, writes, disconnected, detached }) }
}

test('the desktop relay profile pins a destination and only supplies credentials after consent', {
  skip: process.platform === 'win32',
}, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'cobot-relay-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const path = join(dir, 'mobile-relay.json')
  const { cmd, status, counts, start } = await fixture(t, dir)
  const save = (url: string) => writeFileSync(path, JSON.stringify({ url, token: start.token }), { mode: 0o600 })
  const request = { configured: true, url, confirmed: true }
  const other = 'wss://other.cobot.test/v1/link'
  await assert.rejects(cmd('start', request), /relay_config/)
  save(url)
  const initial = await cmd('status')
  assert.equal(initial.configuredRelayUrl, url)
  assert.equal(initial.relay.state, 'off')
  assert.ok(!JSON.stringify(initial).includes(start.token))
  assert.equal((await cmd('status', { compact: true })).configuredRelayUrl, undefined)
  await assert.rejects(cmd('start', { ...request, confirmed: false }), /forbidden/)
  await assert.rejects(cmd('start', { ...request, url: other }), /relay_config/)
  await assert.rejects(cmd('start', { ...request, token: start.token }), /relay_config/)
  await assert.rejects(cmd('start', { url, confirmed: true }), /relay_config/)
  save(other)
  await assert.rejects(cmd('start', request), /relay_config/)
  save(url)
  chmodSync(path, 0o644)
  await assert.rejects(cmd('start', request), /relay_config/)
  chmodSync(path, 0o600)
  const linked = join(dir, 'linked')
  linkSync(path, linked)
  await assert.rejects(cmd('start', request), /relay_config/)
  rmSync(path)
  symlinkSync(linked, path)
  await assert.rejects(cmd('start', request), /relay_config/)
  rmSync(path)
  save(url)
  assert.equal(counts().dials, 0)
  await cmd('start', request)
  await until(async () => (await status()).state === 'ready')
  assert.ok(!JSON.stringify(await cmd('invite')).includes(start.token))
  await cmd('stop')
  rmSync(path)
  assert.equal((await cmd('status')).configuredRelayUrl, undefined)
  await cmd('start', start)
  await until(async () => (await status()).state === 'ready')
})

test('a relay requires an explicit WSS destination, consent and token, with no default or fallback', async t => {
  const { status, cmd, counts, start } = await fixture(t)
  assert.equal((await status()).state, 'off')
  await assert.rejects(cmd('start', { ...start, confirmed: false }), /forbidden/)
  await assert.rejects(cmd('start', { ...start, token: '' }), /relay_config/)
  for (const value of [undefined, '', 'ws://cobot.test/v1/link', url + '?key=1',
    url + '#invite', 'wss://key@cobot.test/v1/link', url + '/../link', url.replace('link', 'other')]) {
    await assert.rejects(cmd('start', { ...start, url: value }), /relay_config/)
  }
  assert.equal(counts().dials, 0)
  await cmd('start', { ...start, token: randomBytes(32).toString('hex') })
  await until(async () => (await status()).error === 'relay_connect')
  assert.equal(counts().dials, 1)
  assert.equal((await cmd('status')).tunnel.state, 'off')
})

test('a transient desktop handshake failure retries once and registers with the original relay', async t => {
  const { startRelay, counts } = await fixture(t, undefined, ['ECONNRESET'])
  const offer = await startRelay()
  assert.equal(parseOffer(offer).url, url)
  assert.equal(counts().dials, 2)
})

test('a relay can issue a first invitation only for its current empty instance', async t => {
  const { cmd, status, start } = await fixture(t)
  await cmd('start', start)
  await until(async () => (await status()).state === 'ready')
  const { instanceId, expiresAt } = await status()
  assert.equal(expiresAt, null)
  await assert.rejects(cmd('invite', { ifEmpty: randomUUID() }), /conflict/)
  assert.ok((await cmd('invite', { ifEmpty: instanceId })).relayOffer)
  await assert.rejects(cmd('invite', { ifEmpty: instanceId }), /conflict/)
})

test('repeated desktop handshake failures exhaust one retry and report a network error', async t => {
  const { cmd, start, status, counts } = await fixture(t, undefined, ['ECONNRESET', 'ECONNRESET'])
  await cmd('start', start)
  await until(async () => (await status()).state === 'error')
  assert.equal((await status()).error, 'relay_network')
  assert.equal(counts().dials, 2)
})

test('a desktop certificate failure stops without retrying', async t => {
  const { cmd, start, status, counts } = await fixture(t, undefined, ['CERT_HAS_EXPIRED'])
  await cmd('start', start)
  await until(async () => (await status()).state === 'error')
  assert.equal((await status()).error, 'relay_certificate')
  assert.equal(counts().dials, 1)
})

test('stopping the desktop relay during backoff cancels the pending handshake retry', async t => {
  const { cmd, start, status, counts } = await fixture(t, undefined, ['ECONNRESET'])
  t.mock.timers.enable({ apis: ['setTimeout'] })
  await cmd('start', start)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal((await status()).state, 'starting')
  assert.equal(counts().dials, 1)
  await cmd('stop')
  t.mock.timers.tick(2000)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal((await status()).state, 'off')
  assert.equal(counts().dials, 1)
})

test('native pairing binds the code to the encrypted socket, streams changes and enforces read-only access', async t => {
  const { pair, counts, cmd, status } = await fixture(t)
  const client = await pair('view', true)
  await assert.rejects(client.request('send', { requestId: randomUUID(), text: 'demo' }), { code: 'forbidden' })
  assert.equal(counts().writes, 0)
  await cmd('revoke', { id: (await status()).devices[0].id })
  await until(() => counts().disconnected)
  await assert.rejects(client.request('activity', {}))
  assert.equal((await status()).devices.length, 0)
})

test('relay control and workspace access alone do not expose DSH conversations', async t => {
  const { pair, deliveries, counts } = await fixture(t)
  const client = await pair('control', false, { shareWorkspaces: true })
  let snapshot
  client.subscribe(view => { snapshot = view })
  assert.ok(!snapshot.sessionsEnabled)
  assert.ok(!snapshot.rooms)
  await assert.rejects(client.request('room', { roomId: randomUUID() }), { code: 'forbidden' })
  const workspaceId = snapshot.workspaces[0].id
  const context = { workspaceId, sessionId: randomUUID() }
  await assert.rejects(client.request('sessions', { workspaceId }), { code: 'forbidden' })
  await assert.rejects(client.request('session', context), { code: 'forbidden' })
  await assert.rejects(client.request('sendSession', { ...context, requestId: randomUUID(), text: 'demo' }), { code: 'forbidden' })
  assert.equal(counts().writes, 0)
  assert.deepEqual(deliveries, [])
})

test('relay forwards a shared crew source without DSH admission or desktop cancellation', async t => {
  const { pair, deliveries } = await fixture(t)
  const client = await pair('control', false, { shareWorkspaces: true }, true)
  let snapshot
  client.subscribe(view => { snapshot = view })
  assert.ok(snapshot.permissions.crew && !snapshot.sessionsEnabled)
  const [room] = snapshot.rooms, [task] = snapshot.tasks
  assert.equal(room.id, task.roomId)
  assert.equal(task.phase, 'running')
  assert.ok(!('cancellable' in task))
  const { messages } = await client.request('room', { roomId: room.id })
  assert.equal(messages[0].taskId, task.id)
  const input = { requestId: randomUUID(), roomId: room.id, taskId: task.id, text: 'Show progress' }
  assert.equal((await client.request('sendRoom', input)).status, 'accepted')
  assert.equal((await client.request('sendRoom', input)).status, 'accepted')
  assert.deepEqual(deliveries, [{ text: input.text }])
})

for (const role of ['view', 'control']) {
  test('relay opens the selected DSH conversation with ' + role + ' permissions', async t => {
    const { pair, deliveries, target, title, received, counts, binding } = await fixture(t)
    const client = await pair(role, false, { shareWorkspaces: true, shareSessions: true })
    let snapshot
    client.subscribe(view => { snapshot = view })
    assert.equal(snapshot.sessionsEnabled, true)
    assert.ok(!JSON.stringify(snapshot).includes(title))
    const workspaceId = snapshot.workspaces[0].id
    const { sessions } = await client.request('sessions', { workspaceId })
    assert.equal(sessions.length, 1)
    const sessionId = sessions[0].id
    assert.notEqual(sessionId, target.id)
    assert.deepEqual(sessions[0], { id: sessionId, title, running: false })
    const context = { workspaceId, sessionId }
    const before = await client.request('session', context)
    assert.equal(before.writable, role === 'control')
    assert.deepEqual(before.messages, [{ role: 'assistant', text: '工作区配置已检查' }])
    const input = { ...context, requestId: randomUUID(), text: '请继续检查依赖' }
    if (role === 'view') {
      await assert.rejects(client.request('sendSession', input), { code: 'forbidden' })
      assert.deepEqual(deliveries, [])
    } else {
      await assert.rejects(client.request('sendSession', { ...input, requestId: randomUUID(), workspaceId: randomUUID() }),
        { code: 'conflict' })
      assert.equal((await client.request('sendSession', input)).status, 'accepted')
      assert.equal((await client.request('result', { requestId: input.requestId })).status, 'accepted')
      assert.equal((await client.request('sendSession', input)).status, 'accepted')
      await assert.rejects(client.request('sendSession', { ...input, sessionId: randomUUID() }), { code: 'conflict' })
      const after = await client.request('session', context)
      assert.deepEqual(after.messages, [...before.messages, { role: 'user', text: input.text },
        { role: 'assistant', text: '已在原会话继续' }])
      binding.control = false
      assert.equal((await client.request('session', context)).writable, false)
      await assert.rejects(client.request('sendSession', { ...input, requestId: randomUUID() }), { code: 'forbidden' })
      assert.deepEqual(deliveries, [{ selected: target, text: input.text, requestId: input.requestId }])
    }
    assert.equal(counts().writes, 0)
    for (const value of [title, sessionId, input.text, '工作区配置已检查', '已在原会话继续'])
      assert.ok(!Buffer.concat(received).includes(value))
  })
}

test('relay control uses per-device receipts, observes policy downgrades and honors an explicit idle timeout', async t => {
  const { pair, counts, advance, binding, status } = await fixture(t)
  const client = await pair('control', false, { idleMinutes: 15 })
  const input = { requestId: randomUUID(), text: '不要重复提交' }
  for (let i = 0; i < 2; i++) assert.equal((await client.request('send', input)).status, 'accepted')
  assert.equal((await client.request('result', { requestId: input.requestId })).status, 'accepted')
  await assert.rejects(client.request('send', { ...input, text: 'another' }), { code: 'conflict' })
  binding.control = false
  await assert.rejects(client.request('send', { ...input, requestId: randomUUID() }), { code: 'forbidden' })
  assert.equal(counts().writes, 1)
  advance(16 * 60_000)
  assert.equal((await status()).devices.length, 0)
  await until(() => counts().disconnected)
  assert.equal(counts().dials, 1)
})

test('expired relay invitations never grant access', async t => {
  const { phone, startRelay, advance, counts, status } = await fixture(t)
  const raw = await startRelay()
  advance(91_000)
  await assert.rejects(phone(raw, () => assert.fail('unexpected code')))
  assert.equal((await status()).devices.length, 0)
  assert.equal(counts().views, 0)
})

test('denying a phone ends the pair without delivering a snapshot', async t => {
  const { phone, startRelay, cmd, status, counts } = await fixture(t)
  let displayed = false
  const failed = assert.rejects(phone(await startRelay(), () => { displayed = true }))
  await until(() => displayed)
  const pending = (await status()).pending
  await cmd('deny', { id: pending.id })
  await failed
  assert.equal((await status()).state, 'off')
  assert.equal(counts().views, 0)
})

test('explicit phone logout invalidates the grant without redialing from the desktop', async t => {
  const { pair, counts, status, cmd } = await fixture(t)
  const phone = await pair('control')
  for (let i = 0; i < 12; i++) await phone.request('activity', {})
  await assert.rejects(phone.request('activity', {}), { code: 'rate_limit' })
  await phone.request('logout', {})
  await until(async () => (await status()).state === 'off')
  assert.deepEqual((await status()).devices, [])
  assert.equal(counts().dials, 1)
  assert.equal((await cmd('status')).tunnel.state, 'off')
})

test('a resume credential accepts explicit null or a future deadline and rejects missing or expired deadlines', () => {
  const key = randomBytes(32).toString('hex')
  assert.deepEqual(grantKey(key, null), grantKey(key, Date.now() + 60_000))
  assert.throws(() => grantKey(key, Date.now()), /expired/)
  assert.throws(() => grantKey(key, Infinity), /expired/)
  assert.throws(() => grantKey(key, undefined), /expired/)
})

test('unlock after prolonged inactivity restores a full snapshot and receipts on the original grant', async t => {
  const { pair, counts, status, cmd, desktop, advance, saved } = await fixture(t)
  const client = await pair('control', true)
  const input = { requestId: randomUUID(), text: '检查进度' }
  assert.equal((await client.request('send', input)).status, 'accepted')
  const before = await status()
  assert.equal(before.expiresAt, null)
  assert.equal(before.devices[0].expiresAt, null)
  assert.equal(saved()?.expiresAt, null)
  const states = []
  client.onReconnect(value => states.push(value))
  client.setActive(false)
  await until(() => counts().detached === 1)
  const snapshots = []
  client.subscribe(view => snapshots.push(view))
  await assert.rejects(client.request('activity', {}))
  await assert.rejects(cmd('invite'), /conflict/)
  assert.equal(snapshots.length, 0)
  advance(31 * 86_400_000)
  desktop.text = '电脑在手机息屏时更新了对话'
  client.setActive(true)
  await until(() => snapshots.length)
  assert.deepEqual(states, [false, true, false])
  assert.equal(snapshots[0].messages[0].text, desktop.text)
  assert.equal(snapshots[0].expiresAt, null)
  assert.equal(snapshots[0].draft, '')
  assert.deepEqual(snapshots[0].stats, { workspaces: 1 })
  assert.deepEqual((await status()).devices, before.devices)
  assert.equal((await client.request('result', { requestId: input.requestId })).status, 'accepted')
  assert.equal(counts().writes, 1)
  assert.equal(counts().dials, 1)
  assert.equal(counts().disconnected, 0)
})

test('an immediate background and foreground transition respects a control downgrade', async t => {
  const { pair, counts, binding, status } = await fixture(t)
  const client = await pair('control')
  const id = (await status()).devices[0].id
  const states = []
  client.onReconnect(value => states.push(value))
  binding.control = false
  client.setActive(false)
  client.setActive(true)
  await until(() => states.length >= 3)
  assert.deepEqual(states, [false, true, false])
  assert.equal(client.role, 'view')
  binding.control = true
  assert.equal((await status()).devices[0].id, id)
  await assert.rejects(client.request('send', { requestId: randomUUID(), text: 'demo' }), { code: 'forbidden' })
  assert.equal(counts().writes, 0)
  assert.equal(counts().disconnected, 0)
})

test('a reloaded page waits for the old transport to leave and resumes with no new code', async t => {
  const { pair, saved, phone, counts, status, phones } = await fixture(t)
  const old = await pair('control')
  const [original] = (await status()).devices
  const next = await phone(structuredClone(saved()), () => assert.fail('unexpected code'))
  const snapshots = []
  next.subscribe(view => snapshots.push(view))
  assert.equal((await once(phones.at(-1), 'close'))[0], 4009)
  assert.equal(snapshots.length, 0)
  await assert.rejects(next.request('activity', {}))
  await old.request('activity', {})
  old.close()
  await until(() => snapshots.length)
  assert.equal(next.role, 'control')
  assert.equal((await status()).devices[0].id, original.id)
  assert.equal(counts().disconnected, 0)
  assert.equal(counts().dials, 1)
})

test('unrelated recovery data cannot read a snapshot or displace the approved device', async t => {
  const { pair, counts, saved, phone, status } = await fixture(t)
  const original = await pair('view')
  const [before] = (await status()).devices
  original.setActive(false)
  await until(() => counts().detached === 1)
  const views = counts().views
  const other = await phone({ ...saved(), key: randomBytes(32).toString('hex') }, () => assert.fail('unexpected code'))
  let updates = 0
  other.subscribe(() => updates++)
  await until(() => counts().disconnected && counts().detached === 2)
  assert.equal(updates, 0)
  assert.equal(counts().views, views)
  assert.deepEqual((await status()).devices, [before])
  original.subscribe(() => updates++)
  original.setActive(true)
  await until(() => updates > 0)
  assert.deepEqual((await status()).devices, [before])
})

for (const reason of ['revocation', 'idle expiry', 'binding change']) {
  test('offline ' + reason + ' prevents recovery and reveals no cached view', async t => {
    const { pair, counts, cmd, status, advance, binding } = await fixture(t)
    const client = await pair('control', false, reason === 'idle expiry' ? { idleMinutes: 15 } : {})
    const [device] = (await status()).devices
    client.setActive(false)
    await until(() => counts().detached)
    const snapshots = []
    client.subscribe(view => snapshots.push(view))
    if (reason === 'revocation') await cmd('revoke', { id: device.id })
    else if (reason === 'idle expiry') advance(device.idleMinutes * 60_000)
    else binding.version = 'two'
    assert.deepEqual((await status()).devices, [])
    const reads = counts().views
    client.setActive(true)
    await until(() => counts().disconnected)
    assert.equal(counts().views, reads)
    assert.equal(snapshots.length, 0)
    await assert.rejects(client.request('activity', {}))
  })
}

test('a network loss during a write restores the stream without resending the message', async t => {
  const { pair, counts, cmd, desktop, phones } = await fixture(t)
  const client = await pair('control')
  const states = []
  client.onReconnect(value => states.push(value))
  const input = { requestId: randomUUID(), text: '单次操作' }
  const pending = Promise.withResolvers<void>()
  desktop.pending = pending.promise
  const interrupted = assert.rejects(client.request('send', input), /closed/)
  await until(() => counts().writes === 1)
  phones.at(-1).terminate()
  await interrupted
  await until(() => states.length >= 3)
  assert.deepEqual(states, [false, true, false])
  const receipt = async () => (await client.request('result', { requestId: input.requestId })).status
  assert.equal(await receipt(), 'pending')
  pending.resolve()
  await until(async () => (await receipt()) === 'accepted')
  assert.equal((await cmd('status')).audit.filter(item => item.action === 'send').length, 1)
  assert.equal(counts().writes, 1)
  assert.equal(counts().disconnected, 0)
  assert.equal(counts().dials, 1)
})

test('the shared ordered codec keeps directions distinct and rejects duplicate frames', () => {
  const a = nacl.box.keyPair(), b = nacl.box.keyPair()
  const host = channel(nacl, 'host', a.secretKey, b.publicKey)
  const phone = channel(nacl, 'phone', b.secretKey, a.publicKey)
  const frame = host.seal({ hello: '手机' })
  assert.deepEqual(phone.open(frame), { hello: '手机' })
  assert.throws(() => phone.open(frame))
  assert.throws(() => host.open(frame))
  host.close()
  assert.throws(() => host.seal({ hello: 2 }))
  assert.throws(() => parseOffer('cobot1|garbage'))
  assert.equal(relayURL(url), url)
})

test('relay destinations support canonical public IPv4 over WSS and retain strict URL checks', () => {
  for (const host of ['8.8.8.8', '1.1.1.1:8443', 'relay.mydomain.org']) {
    const value = 'wss://' + host + '/v1/link'
    assert.equal(relayURL(value), value)
  }
  for (const host of ['8.8.8', '127.1', '0x7f000001', '008.8.8.8', '127.0.0.1', '169.254.1.17',
    '192.168.1.1', '100.68.0.1', '172.17.2.1', '10.1.2.3', '0.0.0.0', '255.255.255.255', '8.8.8.8:65536']) {
    assert.throws(() => relayURL('wss://' + host + '/v1/link'))
  }
})

async function rememberedFixture(t: TestContext, remember = true) {
  const dir = mkdtempSync(join(tmpdir(), 'cobot-remembered-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const f = await fixture(t, dir)
  const pair = await crypto.subtle.generateKey('Ed25519', false, ['sign', 'verify'])
  assert.equal(pair.privateKey.extractable, false)
  let contact: Contact | undefined
  const identity: PhoneIdentity = {
    publicKey: hex(new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey))),
    async save(value) { contact = value },
    async sign(message) { return new Uint8Array(await crypto.subtle.sign('Ed25519', pair.privateKey, message)) },
  }
  let code
  const opening = f.phone(await f.startRelay(), value => { code = value }, identity)
  await until(() => code)
  const { pending, identity: requested } = await f.status()
  assert.match(requested!.fingerprint, /^[a-f0-9]{16}$/)
  assert.equal(requested!.id, undefined)
  assert.deepEqual((await f.cmd('status')).trusted, [])
  const scopes = { cobot: true, sendCoBot: true, sendSession: false, cancelReply: false, cancelTask: false }
  await f.cmd('approve', { id: pending!.id, code, role: 'control', scopes, remember })
  const client = await opening
  assert.equal(client.role, 'control')
  await until(() => f.counts().views)
  await f.cmd('stop')
  await until(() => f.counts().disconnected)
  const status = await f.cmd('status')
  if (!remember) {
    assert.deepEqual(status.trusted, [])
    assert.equal(contact, undefined)
    return
  }
  assert.ok(contact)
  const [record] = status.trusted!
  assert.equal(record.fingerprint, requested!.fingerprint)
  assert.equal(record.expiresAt, record.createdAt + 30 * 86400000)
  const path = join(dir, 'mobile-trust', record.id)
  const file = readFileSync(path, 'utf8')
  assert.equal(statSync(path).mode & 0o777, 0o600)
  assert.deepEqual(Object.keys(JSON.parse(file)).sort(), ['createdAt', 'publicKey', 'room', 'seed', 'url'])
  for (const value of [contact.hostKey, contact.room, identity.publicKey, JSON.parse(file).seed]) {
    assert.ok(!JSON.stringify(status).includes(value))
    assert.ok(!Buffer.concat(f.received).includes(value))
  }
  const known = { ...f.start, trustedId: record.id }
  return { ...f, known, dir, record, contact, identity }
}

test('an enrollment request alone never persists a device', { skip: process.platform === 'win32' }, async t => {
  await rememberedFixture(t, false)
})

test('a known device skips scanning but needs fresh approval with fresh scopes, and can be forgotten', {
  skip: process.platform === 'win32',
}, async t => {
  const { cmd, status, known, dir, contact, identity, record, phone, counts } = (await rememberedFixture(t))!
  assert.equal(new TrustedDevices(dir).list()[0].id, record.id)
  await assert.rejects(cmd('start', { ...known, url: 'wss://other.cobot.test/v1/link' }), /forbidden/)
  await cmd('start', known)
  await until(async () => (await status()).state === 'ready')
  assert.equal((await status()).identity!.id, record.id)
  await assert.rejects(cmd('invite', { ifEmpty: (await status()).instanceId }), /conflict/)
  await assert.rejects(cmd('invite'), /conflict/)
  const first = counts().views
  let code
  const opening = phone(contact, value => { code = value }, identity)
  await until(() => code)
  const { pending } = await status()
  assert.equal(counts().views, first)
  assert.equal((await status()).devices.length, 0)
  await cmd('approve', { id: pending!.id, code })
  const client = await opening
  assert.equal(client.role, 'view')
  // Starting the desktop read does not mean the phone has received it.
  let synced = false
  const unsubscribe = client.subscribe(() => { synced = true })
  await until(() => synced)
  unsubscribe()
  assert.ok(counts().views > first)
  await assert.rejects(client.request('send', { requestId: randomUUID(), text: 'demo' }), { code: 'forbidden' })
  await cmd('forget', { id: record.id })
  await until(() => counts().disconnected === 2)
  assert.deepEqual(new TrustedDevices(dir).list(), [])
  assert.equal((await status()).state, 'off')
  await assert.rejects(cmd('start', known), /forbidden/)
})

test('remembered devices expire without extending their lifetime and respect desktop revocation across processes', {
  skip: process.platform === 'win32',
}, async t => {
  for (const cause of ['expiry', 'revocation']) {
    const { cmd, status, known, dir, record, advance } = (await rememberedFixture(t))!
    await cmd('start', known)
    await until(async () => (await status()).state === 'ready')
    if (cause === 'expiry') {
      // Advance the trust clock independently of the current listener.
      assert.deepEqual(new TrustedDevices(dir, () => record.expiresAt).list(), [])
    } else new TrustedDevices(dir).revoke(record.id)
    await until(async () => (await status()).state === 'off')
    assert.deepEqual((await cmd('status')).trusted, [])
    await assert.rejects(cmd('start', known), /forbidden/)
  }
})

test('an unrecognized signing identity cannot present a remembered connection request', {
  skip: process.platform === 'win32',
}, async t => {
  const { cmd, status, known, contact, identity, phone, counts } = (await rememberedFixture(t))!
  const first = counts().views
  await cmd('start', known)
  await until(async () => (await status()).state === 'ready')
  const fresh = nacl.sign.keyPair()
  const other = { ...identity, publicKey: hex(fresh.publicKey), async sign(message) { return nacl.sign.detached(message, fresh.secretKey) } }
  let requested = false
  await assert.rejects(phone(contact, () => { requested = true }, other), /closed/)
  assert.equal(requested, false)
  assert.equal(counts().views, first)
})
