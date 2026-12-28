// Run after npm run build, with COBOT_RELAY_URL set and one deployment
// token on stdin. Both endpoints use an isolated, synthetic CoBot service.
import { randomBytes, randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { isDeepStrictEqual } from 'node:util'
import { openPhone } from '../mobile/src/relay-client.ts'
import { relayURL, parseOffer } from '../src/mobile/protocol/link.ts'
import { MobileRuntime } from '../src/mobile/runtime.ts'
import { dial } from '../src/mobile/access/relay-socket.ts'

let stage = 'configuration'
function check(condition: unknown): asserts condition {
  if (!condition) throw Error('failed')
}

async function readToken() {
  check(!process.stdin.isTTY)
  let input = ''
  for await (const chunk of process.stdin) {
    input += chunk
    check(input.length <= 66)
  }
  check(/^[a-f0-9]{64}(?:\r?\n)?$/.test(input))
  return input.trim()
}

async function verify() {
  check(process.argv.length === 2 && process.env.NODE_TLS_REJECT_UNAUTHORIZED !== '0')
  const url = relayURL(process.env.COBOT_RELAY_URL)
  const token = await readToken()
  const binding = { version: randomUUID(), workspaces: 2, control: true, apps: [] }
  const stats = { workspaces: binding.workspaces, days: [{ date: '2026-01-01', input: 32, output: 12, reports: 1 }] }
  const workspaces = ['Synthetic A', 'Synthetic B'].map(name => ({ id: randomUUID(), name }))
  const context = { threadId: randomUUID(), workspaceId: workspaces[0].id }
  const avatar = { name: 'Synthetic assistant' }
  const task = { id: randomUUID(), title: 'Synthetic task', status: 'running', workspaceIds: [context.workspaceId] }
  const message = { role: 'assistant' as const, text: randomUUID(), ...context }
  const delta = randomUUID()
  const input = { requestId: randomUUID(), text: randomUUID(), context }
  const session = { id: randomUUID(), title: 'Synthetic DSH session', running: false }
  const reply = { requestId: randomUUID(), workspaceId: context.workspaceId, sessionId: session.id, text: randomUUID() }
  let replies = 0
  let views = 0, writes = 0, sendDelta = false, streamed = false
  let computer: ReturnType<typeof dial> | undefined
  const runtime = new MobileRuntime({
    binding: () => binding,
    async view({ cursor }, guard, signal, device) {
      guard()
      signal.throwIfAborted()
      views++
      if (cursor) {
        const append = sendDelta && !streamed ? delta : ''
        if (append) streamed = true
        return { cursor: randomUUID(), append }
      }
      return {
        cursor: randomUUID(), messages: [message], tasks: [{ ...task, cancellable: false }],
        draft: streamed ? delta : '', running: true, replyId: undefined, avatar,
        ...(device.shareWorkspaces && { workspaces, activeWorkspaceId: context.workspaceId, activeThreadId: context.threadId }),
        ...(device.shareSessions && { sessionsEnabled: true }),
        ...(device.shareStats && { stats }),
      }
    },
    async readSession(op, guard, signal, device) {
      guard()
      signal.throwIfAborted()
      check(device.shareSessions && op.workspaceId === context.workspaceId)
      if (op.action === 'sessions') return { sessions: [session] }
      check(op.sessionId === session.id)
      return { messages: [{ role: 'assistant' as const, text: message.text }], title: session.title,
        writable: true, running: false, draft: '' }
    },
    async write(op, guard, signal) {
      guard()
      signal.throwIfAborted()
      if (op.action === 'sendSession') {
        check(isDeepStrictEqual(op, { action: 'sendSession', ...reply }))
        replies++
        return { status: 'accepted' }
      }
      check(op.action === 'send' && op.requestId === input.requestId && op.text === input.text &&
        isDeepStrictEqual(op.context, context))
      writes++
      return { status: 'accepted' }
    },
  }, {
    dial(address) {
      check(address === url)
      computer = dial(address)
      return computer
    },
  })
  const command = (op: string, payload = {}) => runtime.manage({ kind: 'relay', op, ...payload })
  const status = async () => (await command('status')).relay
  const phone = new AbortController()
  const deadline = setTimeout(() => phone.abort(), 60_000)
  async function until(ready: () => boolean | Promise<boolean>) {
    const end = performance.now() + 15_000
    while (!await ready()) {
      check(performance.now() < end)
      await delay(40, undefined, { signal: phone.signal })
    }
  }

  try {
    stage = 'desktop WSS registration'
    await command('start', { url, token, confirmed: true })
    await until(async () => {
      const relay = await status()
      check(!('error' in relay && relay.error))
      return relay.state === 'ready'
    })
    stage = 'invitation'
    const { relayOffer } = await command('invite')
    check(relayOffer && parseOffer(relayOffer).url === url && !relayOffer.includes(token))
    stage = 'phone WSS pairing'
    let code = '', disconnected = false
    const opening = openPhone(relayOffer, value => { code = value }, () => { disconnected = true },
      phone.signal, () => randomBytes(32), address => new WebSocket(address))
    // Attach a rejection handler while the approval is still outstanding.
    const paired = opening.catch(() => { phone.abort(); return undefined })
    await until(() => !!code)
    const current = await status()
    const pending = 'pending' in current && current.pending
    check(pending && /^\d{6}$/.test(code) && views === 0)
    stage = 'control approval'
    await command('approve', { id: pending.id, code, role: 'control',
      scopes: { cobot: true, sendCoBot: true, sendSession: true, cancelTask: false, cancelReply: false }, shareStats: true, shareWorkspaces: true, shareSessions: true })
    const client = await paired
    check(client?.role === 'control')

    stage = 'task, conversation and usage snapshot'
    let snapshot = false, appended = false
    client.subscribe(view => {
      if (!snapshot) {
        snapshot = view.expiresAt === null && !!view.sessionsEnabled && view.running && !view.draft && isDeepStrictEqual(view.messages, [message]) &&
          isDeepStrictEqual(view.tasks, [task]) && isDeepStrictEqual(view.stats, stats) &&
          isDeepStrictEqual(view.workspaces, workspaces) && isDeepStrictEqual(view.avatar, avatar) &&
          view.activeWorkspaceId === context.workspaceId && view.activeThreadId === context.threadId
      } else if (view.draft === delta && streamed) appended = true
    })
    await until(() => snapshot)
    stage = 'streaming update'
    sendDelta = true
    await until(() => appended)
    stage = 'phone send and receipt'
    check((await client.request('send', input)).status === 'accepted')
    stage = 'workspace session history and targeted reply'
    check(isDeepStrictEqual(await client.request('sessions', { workspaceId: context.workspaceId }), { sessions: [session] }))
    check(isDeepStrictEqual(await client.request('session', { workspaceId: reply.workspaceId, sessionId: reply.sessionId }),
      { messages: [{ role: 'assistant', text: message.text }], title: session.title, writable: true, running: false, draft: '' }))
    check((await client.request('sendSession', reply)).status === 'accepted')
    stage = 'screen lock and automatic recovery'
    const [before] = (await status()).devices
    client.setActive(false)
    let restored = false
    client.subscribe(view => { restored = view.draft === delta && view.activeThreadId === context.threadId })
    check(!restored)
    await delay(500)
    client.setActive(true)
    await until(() => restored)
    const [after] = (await status()).devices
    check(after.id === before.id && before.expiresAt === null && after.expiresAt === null)
    check((await client.request('result', { requestId: input.requestId })).status === 'accepted' && writes === 1)
    check((await client.request('result', { requestId: reply.requestId })).status === 'accepted' && replies === 1)
    stage = 'desktop reconnect after transport loss'
    const access = await status()
    check(computer && 'autoReconnect' in access && access.autoReconnect && access.phoneConnected)
    const previous = computer
    let interrupted = false, recovered = false
    client.onReconnect(waiting => {
      if (waiting) {
        interrupted = true
        restored = false
      } else if (interrupted) recovered = true
    })
    previous.terminate()
    await until(() => recovered)
    const resumed = await status()
    check(computer !== previous && resumed.state === 'ready' && resumed.devices[0]?.id === before.id && restored)
    check((await client.request('result', { requestId: input.requestId })).status === 'accepted' && writes === 1)
    check((await client.request('result', { requestId: reply.requestId })).status === 'accepted' && replies === 1)
    stage = 'revocation and disconnect'
    const { devices } = await status()
    check(devices.length === 1)
    await command('revoke', { id: devices[0].id })
    await until(() => disconnected)
    const stopped = await status()
    check(stopped.state === 'off' && !stopped.devices.length)
  } finally {
    clearTimeout(deadline)
    phone.abort()
    await runtime.close()
  }
}

try {
  await verify()
  console.log('PASS WSS pairing, control approval, workspaces, DSH session history and reply, topics, avatar, tasks, usage, streaming, send, pause, resume, desktop reconnect, receipt, revocation and disconnect')
} catch {
  // Never forward a raw transport error, assertion payload, URL or pairing material.
  console.error('FAIL relay verification at ' + stage)
  process.exitCode = 1
}
