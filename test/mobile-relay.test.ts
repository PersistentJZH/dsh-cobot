import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { EventEmitter, once } from 'node:events'
import { chmodSync, linkSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import WebSocket from 'ws'
import nacl from 'tweetnacl'
import { createRelay } from '../relay/server.js'
import { openPhone } from '../mobile/src/relay-client.ts'
import { relaySocket } from '../src/mobile/access/relay-socket.ts'
import { MobileAwake } from '../src/mobile/access/awake.ts'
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

async function fixture(t: TestContext, directory?: string, dialErrors: string[] = [], awake?: MobileAwake) {
  const token = randomBytes(32).toString('hex')
  let relay = createRelay({ token })
  relay.listen(0, '127.0.0.1')
  await once(relay, 'listening')
  const port = relay.address().port
  const local = 'ws://127.0.0.1:' + port + '/v1/link'
  async function restart(newToken = token) {
    await new Promise(resolve => relay.close(resolve))
    relay = createRelay({ token: newToken })
    relay.listen(port, '127.0.0.1')
    await once(relay, 'listening')
  }
  const binding = { version: 'one', workspaces: 1, control: true, apps: [] }
  let now = Date.now(), dials = 0, writes = 0, views = 0, disconnected = 0
  let detached = 0, saved: Resume | undefined
  const phones: WebSocket[] = [], hosts: WebSocket[] = []
  const stop = new AbortController()
  const desktop = { running: false, text: '只在两端显示的对话', pending: undefined as Promise<void> | undefined }
  const received: Buffer[] = []
  // Exercise the real mobile projection and permission checks, using a
  // synthetic host conversation rather than an actual DSH workspace.
  const target = { project: 'private-project', id: randomUUID(), key: randomUUID() }
  const room = randomUUID(), taskId = randomUUID(), mainTask = randomUUID()
  const title = '检查项目的启动配置'
  const history = [{ role: 'assistant', text: '工作区配置已检查' }]
  const deliveries: object[] = []
  const sessionService = new MobileService({ mobile: {
    frame: () => ({ seq: 1, draft: views > 1 ? '新内容' : '' }),
    canSend: () => true,
    snapshot: (_workspaces, _cobot, _selection, crew) => ({
      rooms: crew ? [{ id: room, name: 'Reviewer', avatar: 2, type: 'direct', workspaceIds: [target.project] }] : undefined,
      tasks: crew ? [{ id: taskId, title: 'Verify docs', room, phase: 'running', status: 'active', canCancel: false,
        projects: [{ workspace: 'private-workspace', status: 'running' }] },
        { id: mainTask, title: 'Follow up', status: 'active', canReference: true,
          projects: [{ workspace: 'private-workspace', status: 'waiting' }] }] : [],
      messages: [{ role: 'assistant', text: desktop.text, ...(crew && { taskId: mainTask,
        steps: [{ name: 'cobot_task', status: 'complete', detail: 'list', output: 'private-result' }] }) }],
      projects: [{ project: target.project, workspace: 'private-workspace', name: 'Demo' }] }),
    room: selected => {
      assert.equal(selected, room)
      return { messages: [{ sender: 'user', text: 'Verify docs', taskId,
        projectSteps: [{ status: 'running', steps: [{ tool: 'read_file', kind: 'read', state: 'running', seq: 42 }] }] },
        { sender: 'user', text: 'Status?', referenceTaskId: taskId }], running: false }
    },
    send: async (text, guard, _signal, _topic, _fullAccess, _save, _requestId, id) => {
      guard()
      assert.equal(id, mainTask)
      deliveries.push({ text })
      return { accepted: true }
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
      return { rows: [{ id: target.id, key: target.key, title, running: false }] }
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
    running: () => desktop.running,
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
      if (op.action === 'sendSession' || op.action === 'sendRoom' || op.action === 'send' && op.taskId)
        return sessionService.write(op, guard, signal, device)
      writes++
      if (desktop.pending) await desktop.pending
      return { status: 'accepted' }
    },
  }
  const boot = (autoRestore = false) => new MobileRuntime(service, {
    directory, awake, autoRestore,
    now: () => now,
    dial(address) {
      dials++
      assert.equal(address, url)
      const code = dialErrors[dials - 1]
      if (code) return new WebSocket(local, {
        finishRequest: request => request.destroy(Object.assign(Error('failed before upgrade'), { code })),
      })
      const socket = new WebSocket(local)
      hosts.push(socket)
      socket.on('message', (msg, binary) => {
        if (binary) received.push(Buffer.from(msg))
        else if (JSON.parse(msg.toString()).type === 'detached') detached++
      })
      return socket
    },
  })
  let runtime = boot()
  async function reboot(error?: string) {
    await runtime.close()
    if (error) dialErrors[dials] = error
    runtime = boot(true)
  }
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
  return { status, cmd, start, startRelay, phone, pair, binding, phones, hosts, restart, reboot, desktop, saved: () => saved,
    target, title, deliveries, received,
    advance: ms => now += ms, counts: () => ({ dials, views, writes, disconnected, detached }) }
}

test('the desktop relay profile pins a destination and only supplies credentials after consent', {
  skip: process.platform === 'win32',
}, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'cobot-relay-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const path = join(dir, 'mobile-relay.json')
  const { cmd, status, counts, start, hosts } = await fixture(t, dir)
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
  assert.equal(hosts[0].readyState, WebSocket.CLOSED)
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
  const [room] = snapshot.rooms, [task, main] = snapshot.tasks
  assert.equal(room.id, task.roomId)
  assert.equal(task.phase, 'running')
  assert.equal(task.canReference, true)
  assert.equal(main.canReference, true)
  assert.equal(snapshot.messages[0].taskId, main.id)
  assert.deepEqual(snapshot.messages[0].steps, [{ name: 'cobot_task', status: 'complete', detail: 'list' }])
  assert.ok(!('cancellable' in task))
  const { messages } = await client.request('room', { roomId: room.id })
  assert.equal(messages[0].taskId, task.id)
  assert.equal(messages[1].referenceTaskId, task.id)
  assert.deepEqual(messages[0].projectSteps[0].steps, [{ name: 'read_file', detail: 'read', status: 'running' }])
  const input = { requestId: randomUUID(), roomId: room.id, taskId: task.id, text: 'Show progress' }
  assert.equal((await client.request('sendRoom', input)).status, 'accepted')
  assert.equal((await client.request('sendRoom', input)).status, 'accepted')
  const follow = { requestId: randomUUID(), taskId: main.id, text: 'Next?' }
  assert.equal((await client.request('send', follow)).status, 'accepted')
  assert.equal((await client.request('send', follow)).status, 'accepted')
  await assert.rejects(client.request('send', { ...follow, taskId: task.id }), { code: 'conflict' })
  assert.deepEqual(deliveries, [{ text: input.text }, { text: follow.text }])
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

async function rememberedFixture(t: TestContext, remember = true, auto = false) {
  const dir = mkdtempSync(join(tmpdir(), 'cobot-remembered-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const f = await fixture(t, dir)
  const pair = await crypto.subtle.generateKey('Ed25519', false, ['sign', 'verify'])
  assert.equal(pair.privateKey.extractable, false)
  let contact: Contact | undefined
  const identity: PhoneIdentity = {
    ...(auto && { auto: true as const }),
    publicKey: hex(new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey))),
    async save(value) { contact = value },
    async sign(message) { return new Uint8Array(await crypto.subtle.sign('Ed25519', pair.privateKey, message)) },
  }
  let code, offer
  if (auto) {
    writeFileSync(join(dir, 'mobile-relay.json'), JSON.stringify(f.start), { mode: 0o600 })
    await f.cmd('start', { configured: true, url, confirmed: true })
    await until(async () => (await f.status()).state === 'ready')
    offer = (await f.cmd('invite')).relayOffer!
  } else offer = await f.startRelay()
  const opening = f.phone(offer, value => { code = value }, identity)
  await until(() => code)
  const { pending, identity: requested } = await f.status()
  assert.match(requested!.fingerprint, /^[a-f0-9]{16}$/)
  assert.equal(requested!.id, undefined)
  assert.deepEqual((await f.cmd('status')).trusted, [])
  const scopes = { cobot: true, sendCoBot: true, sendSession: false, cancelReply: false, cancelTask: false }
  assert.equal(requested!.autoRequested, auto || undefined)
  await f.cmd('approve', { id: pending!.id, code, role: 'control', scopes, remember, ...(auto && { auto }) })
  const client = await opening
  assert.equal(client.role, 'control')
  await until(() => f.counts().views)
  if (auto) {
    client.close()
    await until(() => f.counts().detached)
  } else {
    await f.cmd('stop')
    await until(() => f.counts().disconnected)
  }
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
  assert.deepEqual(Object.keys(JSON.parse(file)).sort(), [...(auto ? ['auto'] : []), 'createdAt', 'publicKey', 'room', 'seed', 'url'])
  assert.equal(record.auto, auto || undefined)
  assert.equal(contact.auto, auto || undefined)
  assert.ok(!file.includes(f.start.token))
  for (const value of [contact.hostKey, contact.room, identity.publicKey, JSON.parse(file).seed]) {
    assert.ok(!JSON.stringify(status).includes(value))
    assert.ok(!Buffer.concat(f.received).includes(value))
  }
  const known = { ...f.start, trustedId: record.id }
  return { ...f, known, dir, record, contact, identity }
}

test('automatic desktop recovery retries the first dial and requires valid phone proof before streaming', {
  skip: process.platform === 'win32',
}, async t => {
  const f = (await rememberedFixture(t, true, true))!
  const before = f.counts()
  await f.reboot('ECONNREFUSED')
  await until(async () => (await f.status()).state === 'ready')
  assert.equal(f.counts().dials, before.dials + 2)
  const pages = []
  let asked = false
  const show = () => { asked = true }
  const invalid = await f.phone(f.contact, show, { ...f.identity, sign: async () => new Uint8Array(64) })
  invalid.subscribe(page => pages.push(page))
  await until(() => f.counts().detached > before.detached)
  invalid.close()
  assert.equal(f.counts().views, before.views)
  assert.deepEqual(pages, [])
  assert.equal((await f.status()).phoneConnected, false)
  f.desktop.text = 'after reboot'
  const valid = await f.phone(f.contact, show, f.identity)
  valid.subscribe(page => pages.push(page))
  await until(() => pages.length)
  assert.equal(asked, false)
  assert.equal(pages[0].messages[0].text, f.desktop.text)
  assert.equal(pages[0].expiresAt, f.record.expiresAt)
  assert.equal(valid.role, 'control')
  assert.equal((await f.status()).pending, undefined)
  await f.cmd('stop')
  valid.close()
  const dials = f.counts().dials
  await f.reboot()
  assert.equal((await f.status()).state, 'off')
  assert.deepEqual((await f.cmd('status')).trusted, [])
  assert.equal(f.counts().dials, dials)
})

test('automatic desktop recovery never dials with expired trust or a changed permission binding', {
  skip: process.platform === 'win32',
}, async t => {
  const f = (await rememberedFixture(t, true, true))!
  const before = f.counts()
  f.binding.control = false
  await f.reboot()
  assert.equal((await f.status()).state, 'off')
  f.binding.control = true
  f.binding.version = 'different'
  await f.reboot()
  assert.equal((await f.status()).state, 'off')
  f.binding.version = 'one'
  f.advance(30 * 86400000)
  await f.reboot()
  assert.equal((await f.status()).state, 'off')
  assert.deepEqual((await f.cmd('status')).trusted, [])
  assert.equal(f.counts().dials, before.dials)
  assert.equal(f.counts().views, before.views)
})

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

test('a desktop outage preserves receipts and restores a fresh snapshot without replay or a second approval', async t => {
  const { pair, cmd, status, counts, saved, desktop, hosts, start } = await fixture(t)
  const client = await pair('control')
  const before = await status()
  assert.ok(before.autoReconnect && before.phoneConnected)
  const input = { text: 'only once', requestId: randomUUID() }
  const pending = Promise.withResolvers<void>()
  desktop.pending = pending.promise
  const sent = assert.rejects(client.request('send', input), /closed/)
  await until(() => counts().writes === 1)
  const snapshots = []
  client.subscribe(data => snapshots.push(data))
  hosts[0].terminate()
  await sent
  const paused = await status()
  assert.equal(paused.state, 'reconnecting')
  assert.equal(paused.phoneConnected, false)
  assert.ok(paused.reconnectUntil)
  assert.equal(paused.devices[0].id, before.devices[0].id)
  assert.equal((await cmd('status', { compact: true })).relay.state, 'reconnecting')
  await assert.rejects(cmd('invite'), /conflict/)
  await assert.rejects(client.request('activity', {}))
  snapshots.length = 0
  desktop.text = '桌面恢复后的内容'
  await until(() => snapshots.length)
  assert.equal(snapshots[0].messages[0].text, desktop.text)
  const after = await status()
  assert.equal(after.state, 'ready')
  assert.equal(after.phoneConnected, true)
  assert.equal(after.reconnectUntil, undefined)
  assert.equal(after.devices[0].id, before.devices[0].id)
  const receipt = async () => (await client.request('result', { requestId: input.requestId })).status
  assert.equal(await receipt(), 'pending')
  pending.resolve()
  await until(async () => (await receipt()) === 'accepted')
  assert.equal((await client.request('send', input)).status, 'accepted')
  assert.equal(counts().writes, 1)
  assert.equal(counts().dials, 2)
  const report = await cmd('status')
  for (const secret of [start.token, saved().key, saved().room, input.text]) assert.ok(!JSON.stringify(report).includes(secret))
  assert.deepEqual(report.audit.filter(row => ['pause', 'resume'].includes(row.action)).map(row => row.action), ['resume', 'pause'])
})

test('a fresh relay process recovers the approved desktop while the phone is parked and honors a downgrade', async t => {
  const { pair, restart, counts, status, binding, desktop } = await fixture(t)
  const client = await pair('control')
  const before = await status()
  client.setActive(false)
  await until(() => counts().detached === 1)
  const views = counts().views
  await restart()
  await until(async () => (await status()).state === 'reconnecting')
  binding.control = false
  desktop.text = 'after restart'
  await until(async () => (await status()).state === 'ready')
  assert.equal(counts().views, views)
  assert.equal((await status()).phoneConnected, false)
  const updates = []
  client.subscribe(v => updates.push(v))
  client.setActive(true)
  await until(() => updates.length)
  assert.equal(updates[0].role, 'view')
  assert.equal(updates[0].messages[0].text, desktop.text)
  assert.equal((await status()).devices[0].id, before.devices[0].id)
  await assert.rejects(client.request('send', { requestId: randomUUID(), text: 'blocked' }), { code: 'forbidden' })
  assert.equal(counts().writes, 0)
})

test('failed restore authentication and TLS verification are terminal, even with a valid local grant', async t => {
  for (const tls of [false, true]) {
    const { pair, status, counts, hosts, restart } = await fixture(t, undefined, tls ? ['', 'CERT_HAS_EXPIRED'] : [])
    const client = await pair('control')
    client.setActive(false)
    if (tls) hosts[0].terminate()
    else await restart(randomBytes(32).toString('hex'))
    await until(async () => (await status()).state === 'error')
    assert.equal((await status()).error, tls ? 'relay_certificate' : 'relay_lost')
    assert.deepEqual((await status()).devices, [])
    assert.equal(counts().dials, 2)
  }
})

test('desktop recovery never revives a stopped, revoked, invalidated or expired grant', async t => {
  for (const ending of ['stop', 'revoke', 'binding', 'timeout', 'idle']) {
    const { pair, cmd, status, binding, hosts, phones, counts, advance } = await fixture(t)
    const client = await pair('view', false, ending === 'idle' ? { idleMinutes: 1 } : {})
    const parked = once(phones[0], 'close')
    client.setActive(false)
    await parked
    t.mock.timers.enable({ apis: ['setTimeout'] })
    hosts[0].terminate()
    await until(async () => (await status()).state === 'reconnecting')
    const { devices } = await status()
    if (ending === 'stop') await cmd('stop')
    if (ending === 'revoke') await cmd('revoke', { id: devices[0].id })
    if (ending === 'binding') binding.version = 'different'
    if (ending === 'idle') advance(60_001)
    if (ending === 'timeout') advance(600_001)
    t.mock.timers.tick(2000)
    await until(async () => (await status()).state === (ending === 'timeout' ? 'error' : 'off'))
    assert.deepEqual((await status()).devices, [])
    assert.equal(counts().dials, 1)
    t.mock.timers.reset()
  }
})

test('an unapproved host does not reconnect, even with a pending invitation', async t => {
  const { startRelay, hosts, status, counts } = await fixture(t)
  await startRelay()
  assert.equal((await status()).autoReconnect, false)
  hosts[0].terminate()
  await until(async () => (await status()).state === 'error')
  assert.equal((await status()).error, 'relay_lost')
  assert.equal(counts().dials, 1)
})

test('mobile access holds one idle inhibitor across sleep, desktop retries and mode changes', async t => {
  const locks: AbortSignal[] = []
  const awake = new MobileAwake(undefined, {
    power: async () => 'ac',
    hold(signal, ready) { locks.push(signal); ready() },
  })
  const { pair, status, cmd, counts, desktop, hosts } = await fixture(t, undefined, [], awake)
  const state = async () => (await cmd('status')).awake?.state
  assert.equal(await state(), 'waiting')
  await assert.rejects(cmd('awake', { mode: 'invalid', acOnly: true }), /invalid_input/)
  await assert.rejects(cmd('awake', { mode: 'off', acOnly: 'true' }), /invalid_input/)
  const phone = await pair('control')
  phone.setActive(false)
  await until(() => counts().detached === 1)
  assert.equal(await state(), 'active')
  hosts[0].terminate()
  await until(async () => (await status()).state === 'reconnecting')
  assert.equal(await state(), 'active')
  assert.equal(locks.length, 1)
  assert.equal(locks[0].aborted, false)
  await cmd('awake', { mode: 'running', acOnly: true })
  assert.equal(await state(), 'waiting')
  assert.ok(locks[0].aborted)
  desktop.running = true
  await until(async () => (await state()) === 'active')
  assert.equal(locks.length, 2)
  await cmd('stopAll')
  assert.ok(locks[1].aborted)
  assert.equal(await state(), 'waiting')
})

test('a desktop retries a transient network error or occupied slot, resets backoff and ignores old sockets', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: Date.now() })
  const events = []
  const calls = []
  const registrations = []
  const sockets = []
  const token = randomBytes(32).toString('hex')
  const room = randomBytes(32).toString('base64url')
  const begin = Date.now()
  const dial = address => {
    assert.equal(address, url)
    calls.push(Date.now() - begin)
    const ws = Object.assign(new EventEmitter(), {
      readyState: WebSocket.OPEN, bufferedAmount: 0, close() {}, terminate() {}, ping() {},
      send(value) { registrations.push(JSON.parse(value)) },
    })
    sockets.push(ws)
    return ws
  }
  const first = dial(url)
  const socket = relaySocket(first, { url, token }, room, {
    dial, now: () => Date.now(), checkGrant() {}, message() { assert.fail('unexpected frame') },
    disconnected: () => events.push('lost'), restored: () => events.push('restored'), failed: err => events.push(err),
  })
  t.after(() => socket.close())
  const ready = ws => {
    ws.emit('open')
    ws.emit('message', JSON.stringify({ type: 'ready', resume: true, restore: true }), false)
  }
  ready(first)
  await socket.ready
  socket.approve()
  first.emit('close', 1006)
  t.mock.timers.tick(1000)
  sockets[1].emit('error', Object.assign(Error(), { code: 'ECONNREFUSED' }))
  t.mock.timers.tick(2000)
  sockets[2].emit('open')
  sockets[2].emit('close', 4009)
  t.mock.timers.tick(4000)
  ready(sockets[3])
  first.emit('message', Buffer.from('stale'), true)
  sockets[2].emit('close', 1008)
  assert.equal(socket.reconnectUntil, undefined)
  sockets[3].emit('close', 1006)
  t.mock.timers.tick(1000)
  ready(sockets[4])
  assert.deepEqual(calls, [0, 1000, 3000, 7000, 8000])
  assert.deepEqual(events, ['lost', 'restored', 'lost', 'restored'])
  assert.equal(registrations.length, 4)
  assert.deepEqual(registrations[0], { type: 'host', room, token, resume: true })
  for (const data of registrations.slice(1)) assert.deepEqual(data, { ...registrations[0], restore: true })
  sockets[4].emit('close', 1006)
  socket.close()
  t.mock.timers.tick(600_000)
  assert.equal(calls.length, 5)
})

test('old relays still accept an initial connection without enabling desktop redial', async () => {
  const first = Object.assign(new EventEmitter(), { send() {}, terminate() {}, close() {} })
  let error
  const socket = relaySocket(first, { url, token: randomBytes(32).toString('hex') }, randomBytes(32).toString('base64url'), {
    dial: () => assert.fail('legacy relay redial'), now: Date.now, checkGrant() {}, message() {},
    disconnected: () => assert.fail('legacy recovery'), restored() {}, failed: code => { error = code },
  })
  first.emit('open')
  first.emit('message', JSON.stringify({ type: 'ready', resume: true }), false)
  await socket.ready
  socket.approve()
  assert.equal(socket.autoReconnect, false)
  first.emit('close', 1006)
  assert.equal(error, 'relay_lost')
})
