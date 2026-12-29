import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { chromium, webkit } from 'playwright-core'
import WebSocket from 'ws'
import { createRelay } from '../relay/server.js'
import { assets } from '../src/mobile/http.ts'
import { MobileRuntime } from '../src/mobile/runtime.ts'

const chrome = process.env.CHROME_BIN || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
const host = 'relay.cobot.test:8443'
const url = 'wss://' + host + '/v1/link'
const workspaces = ['Atlas', 'Comet', 'Luna'].map(name => ({ id: randomUUID(), name }))
const avatar = { name: '小蓝', uri: 'data:image/webp;base64,' +
  readFileSync(new URL('../avatars/whale-girl/portrait/idle.webp', import.meta.url)).toString('base64') }
const at = Date.now() - 60_000
const rooms = [
  { id: randomUUID(), name: '审查助手', type: 'direct', avatar: 2, preview: '未公开的审查记录', role: '仅在线可见', at },
  { id: randomUUID(), name: '发布小组', type: 'group', members: [randomUUID()], pinned: true, preview: '未公开的群聊', at },
]

async function until(check) {
  for (let n = 0; n < 250; n++) {
    if (await check()) return
    await delay(20)
  }
  assert.fail('Timed out waiting for the isolated relay')
}

async function desktop(t, webOrigin, configured = false) {
  const directory = mkdtempSync(join(tmpdir(), 'cobot-web-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const token = randomBytes(32).toString('hex')
  if (configured) writeFileSync(join(directory, 'mobile-relay.json'), JSON.stringify({ url, token }), { mode: 0o600 })
  const relay = createRelay({ token, webOrigin })
  relay.listen(0, '127.0.0.1')
  await once(relay, 'listening')
  const loopback = 'ws://127.0.0.1:' + relay.address().port + '/v1/link'
  const writes = []
  const conversation = { id: randomUUID(), title: '接着检查项目', running: false }
  const tasks = [
    { id: randomUUID(), title: '核对发布清单', status: 'waiting', workspaceIds: [workspaces[1].id], canReference: true },
    { id: randomUUID(), title: '合并发布分支', status: 'complete', workspaceIds: [workspaces[1].id] },
  ]
  let running = true
  let draft = '**草稿', pendingAppend = ''
  let views = 0
  let computer
  const service = {
    binding: () => ({ version: 'test', workspaces: 3, control: true, apps: [] }),
    async view({ cursor }, _guard, _signal, device) {
      views++
      if (cursor) {
        const append = pendingAppend
        pendingAppend = ''
        draft += append
        return { cursor: randomUUID(), append }
      }
      return { cursor: randomUUID(), draft: running ? draft : '', running, tasks, avatar,
        ...(device.scopes?.crew && { rooms, permissions: device.scopes }),
        ...(device.shareStats && { stats: { workspaces: 3 } }),
        ...(device.shareWorkspaces && { workspaces }),
        ...(device.shareSessions && { sessionsEnabled: true }),
        messages: [{ role: 'assistant', text: '来自本机的对话', at }] }
    },
    async readSession(op, guard, _signal, device) {
      guard()
      assert.ok(device.shareSessions)
      assert.equal(op.workspaceId, workspaces[0].id)
      if (op.action === 'sessions') return { sessions: [conversation] }
      assert.equal(op.sessionId, conversation.id)
      return { title: conversation.title, running: false, writable: true, messages: [
        { role: 'assistant', text: writes.some(w => w.sessionId === conversation.id) ? '收到原会话的要求' : '原会话记录' },
      ] }
    },
    async write(op) { writes.push(op); return { status: 'accepted' } },
  }
  const options = { directory, dial(address) {
    assert.equal(address, url)
    computer = new WebSocket(loopback)
    return computer
  } }
  let runtime = new MobileRuntime(service, options)
  t.after(async () => {
    await runtime.close()
    await new Promise(resolve => relay.close(resolve))
  })
  const cmd = (op, data = {}) => runtime.manage({ kind: 'relay', op, ...data })
  const status = async () => (await cmd('status')).relay
  const invite = async () => {
    await cmd('start', { url, confirmed: true, ...(configured ? { configured: true } : { token }) })
    await until(async () => (await status()).state === 'ready')
    return cmd('invite')
  }
  const { relayOffer, qr } = await invite()
  const restart = async () => {
    await runtime.close()
    runtime = new MobileRuntime(service, { ...options, autoRestore: true })
  }
  const known = async id => {
    await cmd('start', { token, url, confirmed: true, trustedId: id })
    await until(async () => (await status()).state === 'ready')
  }
  return { loopback, cmd, status, relayOffer, qr, writes, conversation, known, invite, restart, views: () => views,
    taskId: tasks[0].id, appendReply: () => { pendingAppend = '增量**' },
    finishReply: () => { running = false }, interruptDesktop: () => computer.terminate() }
}

async function routePhone(page, { files, origin, loopback, calls, errors, personal, connected, receive }) {
  const metadata = (personal || origin !== 'https://' + host ? '<meta name="cobot-relay" content="' + url + '">' : '') +
    (personal ? '<meta name="cobot-device-trust" content="personal">' : '')
  page.on('pageerror', error => errors.push(error.message))
  await page.route('**/*', route => {
    const req = route.request()
    const address = new URL(req.url())
    const file = files.get(address.pathname)
    if (address.origin !== origin || !file || req.method() !== 'GET' || (address.search && address.pathname !== '/')) {
      errors.push('Unexpected HTTP request')
      return route.abort()
    }
    const body = metadata && address.pathname === '/' ?
      file.data.toString().replace('</head>', metadata + '</head>') : file.data
    return route.fulfill({ body, contentType: file.mime,
      headers: { 'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; " +
        "img-src 'self' data:; connect-src wss://" + host + "; manifest-src 'self'; base-uri 'none'; " +
        "frame-ancestors 'none'; form-action 'none'" } })
  })
  // No real DNS, TLS or external requests. Only the expected browser socket
  // can reach the test server. Protocol frames pass through unchanged.
  await page.routeWebSocket('**/*', async route => {
    calls.push(route.url())
    if (route.url() !== url) return route.close()
    const socket = new WebSocket(loopback, { origin })
    connected?.(socket)
    const close = () => socket.close()
    page.once('close', close)
    socket.on('error', error => errors.push(error.message))
    socket.on('message', (data, binary) => {
      const forward = () => { if (!page.isClosed()) route.send(binary ? data : data.toString()) }
      if (receive) receive(forward)
      else forward()
    })
    socket.on('close', code => {
      page.off('close', close)
      if (!page.isClosed()) route.close({ code: [1008, 4009, 4010].includes(code) ? code : 1000 })
    })
    route.onClose(close)
    await once(socket, 'open')
    route.onMessage(message => socket.send(message))
  })
}

// Check the isolated test profile without exporting either key. Inspect the
// decrypted allowlist as well as the shape of the persisted contact.
async function checkPhoneStorage(page, mode, session = 0) {
  const automatic = mode === 'automatic'
  const inspect = () => page.evaluate(async address => {
    const database = await new Promise((resolve, reject) => {
      const open = indexedDB.open('cobot.devicetrust')
      open.onsuccess = () => resolve(open.result)
      open.onerror = () => reject(open.error)
    })
    try {
      const entries = await new Promise((resolve, reject) => {
        const tx = database.transaction('contacts')
        const store = tx.objectStore('contacts')
        const keys = store.getAllKeys(), values = store.getAll()
        tx.oncomplete = () => resolve(values.result.map((entry, i) => [keys.result[i], entry]))
        tx.onabort = () => reject(tx.error)
      })
      const records = []
      for (const [origin, entry] of entries) {
        const { privateKey, publicKey, contact, inbox } = entry
        const record = {
          fields: Object.keys(entry).sort(), contact: Object.keys(contact).sort(), automatic: contact.auto === true,
          pinned: origin === address && contact.url === address &&
            Number.isSafeInteger(contact.expiresAt) && contact.expiresAt > Date.now() &&
            /^[A-Za-z0-9_-]{43}$/.test(contact.room) && /^[a-f0-9]{64}$/.test(contact.hostKey) &&
            /^[a-f0-9]{64}$/.test(publicKey),
          signer: privateKey instanceof CryptoKey && privateKey.type === 'private' && !privateKey.extractable &&
            privateKey.algorithm.name === 'Ed25519' && privateKey.usages.join() === 'sign',
        }
        if (inbox) {
          const { key, iv, data } = inbox
          record.sealed = Object.keys(inbox).sort().join() === 'data,iv,key' && iv instanceof Uint8Array &&
            iv.byteLength === 12 && data instanceof ArrayBuffer && data.byteLength > 16 &&
            key instanceof CryptoKey && key.type === 'secret' && !key.extractable && key.algorithm.name === 'AES-GCM' &&
            key.algorithm.length === 256 &&
            [...key.usages].sort().join() === 'decrypt,encrypt'
          const additionalData = new TextEncoder().encode(JSON.stringify(
            ['cobot.inbox.v1', contact.url, contact.room, contact.hostKey, publicKey, contact.expiresAt]))
          const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv, additionalData }, key, data)
          const { savedAt, expiresAt, ...summary } = JSON.parse(new TextDecoder().decode(plain))
          record.fresh = Number.isSafeInteger(savedAt) && savedAt <= Date.now() && expiresAt > Date.now() &&
            expiresAt <= Math.min(savedAt + 86400000, contact.expiresAt)
          record.summary = summary
        }
        records.push(record)
      }
      return { local: localStorage.length, session: sessionStorage.length, stores: Array.from(database.objectStoreNames), records }
    } finally {
      database.close()
    }
  }, url)
  let storage = await inspect()
  if (automatic && !storage.records[0]?.fresh)
    await until(async () => (storage = await inspect()).records[0]?.fresh)
  const expected = {
    pinned: true, signer: true, automatic,
    fields: ['contact', ...(automatic ? ['inbox'] : []), 'privateKey', 'publicKey'],
    contact: [...(automatic ? ['auto'] : []), 'expiresAt', 'hostKey', 'room', 'url'],
    ...(automatic && { sealed: true, fresh: true, summary: {
      workspaces: workspaces.map(w => w.name),
      rooms: [
        { name: avatar.name, type: 'main', pinned: true, at },
        { name: rooms[1].name, type: 'group', pinned: true, at },
        { name: rooms[0].name, type: 'direct', avatar: 2, at },
      ],
    } }),
  }
  assert.deepEqual(storage, { local: 0, session, stores: ['contacts'], records: mode === 'empty' ? [] : [expected] })
  assert.equal((await page.context().cookies()).length, 0)
}

async function checkCachedInbox(page) {
  const inbox = page.locator('#cachedInbox')
  for (const { name } of [avatar, ...rooms]) await inbox.getByText(name, { exact: true }).waitFor()
  assert.match(await inbox.textContent(), /上次同步.*正在更新/)
  assert.match(await inbox.textContent(), /主助手/)
  assert.match(await inbox.textContent(), /群聊/)
  await inbox.getByText('Bot', { exact: true }).waitFor()
  assert.match(await inbox.textContent(), /[0-9]{1,2}:[0-9]{2}/)
  assert.equal(await inbox.locator('button, [role=button], input, textarea, a').count(), 0)
  assert.equal(await page.locator('#pair,#history,#input,#primaryChat,#room-0').count(), 0)
  assert.doesNotMatch(await page.textContent('#root'), /正在恢复连接|请保持网络畅通|来自本机的对话|草稿|核对发布清单|合并发布分支|未公开|仅在线可见/)
  const markup = await inbox.innerHTML()
  for (const { id } of [...rooms, ...workspaces]) assert.ok(!markup.includes(id))
}

for (const [engine, executablePath] of [[webkit, webkit.executablePath()], [chromium, chrome]]) {
  const split = engine === webkit
  const origin = split ? 'https://phone.cobot.test:8443' : 'https://' + host
  test(engine.name() + ' relay PWA checks the origin, waits for consent and pairs through a local relay', {
    skip: !existsSync(executablePath) && 'Install the corresponding Playwright browser or set CHROME_BIN',
    // Pairing and multiple reconnects share this budget. Keep individual UI waits short.
    timeout: 60000,
  }, async t => {
    const started = performance.now()
    const stages = []
    const stage = name => stages.push(`${name} +${Math.round(performance.now() - started)}ms`)
    t.after(() => t.diagnostic(`Relay stage starts: ${stages.join(', ')}`))
    stage('setup')
    const browser = await engine.launch({ executablePath, headless: true })
    t.after(() => browser.close())
    const page = await browser.newPage({ locale: 'zh-CN', isMobile: true, hasTouch: true,
      viewport: { width: 390, height: 844 }, serviceWorkers: 'block' })
    page.setDefaultTimeout(6000)
    const files = assets(new URL('../dist/relay-web/', import.meta.url))
    const { loopback, cmd, status, relayOffer, qr, writes, conversation, known, views,
      taskId, appendReply, finishReply, interruptDesktop } = await desktop(t, origin)
    const remember = split && process.platform !== 'win32'
    const calls = [], errors = []
    let transport, heldFrames
    await routePhone(page, { files, origin, loopback, calls, errors,
      connected: socket => { transport = socket },
      receive: forward => { if (heldFrames) heldFrames.push(forward); else forward() },
    })
    stage('pairing')
    await page.goto(origin + '/?relay=wss%3A%2F%2Fother.test%2Fv1%2Flink')
    for (const id of ['scan', 'photo', 'pastePair']) await page.locator('#' + id).waitFor()
    assert.ok((await page.textContent('#pair')).includes(host))
    const paste = async raw => {
      await page.tap('#pastePair')
      await page.fill('#pairLink', raw)
      await page.tap('#useLink')
    }
    for (const invalid of [relayOffer.replace(host, 'other.test:8443'), relayOffer.replace(':8443', ''),
      relayOffer.replace('wss:', 'ws:'), relayOffer.replace('/v1/link', '/other')]) {
      await paste(invalid)
      await page.getByRole('alert').waitFor()
      assert.ok(await page.isHidden('#connect'))
    }
    // Use the real, longer desktop relay QR in the photo decoder.
    await page.locator('#pairPhoto').setInputFiles({
      name: 'code.gif', mimeType: 'image/gif', buffer: Buffer.from(qr.split(',')[1], 'base64'),
    })
    await page.locator('#connect').waitFor()
    await page.tap('#cancelConnect')
    await paste(relayOffer)
    await page.locator('#connect').waitFor()
    assert.deepEqual(calls, [])
    assert.equal((await status()).pending, undefined)
    assert.equal(page.url(), origin + '/')
    if (!split) assert.equal(await page.locator('#rememberDevice').count(), 0)
    if (remember) {
      const request = page.getByLabel('申请记住此设备')
      assert.equal(await request.isChecked(), false)
      await request.tap()
      assert.equal(await request.isChecked(), true)
    }
    await page.tap('#connect')
    const code = await page.textContent('#code')
    assert.match(code, /^\d{6}$/)
    assert.deepEqual(await page.evaluate(() => [sessionStorage.length, localStorage.length]), [0, 0])
    assert.equal(views(), 0)
    const { pending } = await status()
    if (remember) assert.ok((await page.textContent('#deviceFingerprint')).includes((await status()).identity.fingerprint))
    await cmd('approve', { id: pending.id, role: 'control', code, remember, shareStats: true, shareWorkspaces: true, shareSessions: true,
      scopes: { cobot: true, crew: true, sendCoBot: true, sendSession: true, cancelReply: false, cancelTask: false } })
    await page.locator('#chat[aria-selected=true]').waitFor()
    const changeVisibility = hidden => page.evaluate(hidden => {
      Object.defineProperty(document, 'hidden', { value: hidden, configurable: true })
      document.dispatchEvent(new Event('visibilitychange'))
    }, hidden)
    const device = (await status()).devices[0]
    const checkDevice = async () => {
      const current = await status()
      assert.equal(current.pending, undefined)
      assert.equal(current.devices.length, 1)
      assert.equal(current.devices[0].id, device.id)
      assert.equal(current.devices[0].role, device.role)
      assert.deepEqual(current.devices[0].scopes, device.scopes)
    }
    stage('foreground resume')
    const oldTransport = transport
    await changeVisibility(true)
    assert.equal(await page.textContent('#root'), '')
    await until(() => oldTransport.readyState === WebSocket.CLOSED)
    await checkDevice()
    assert.equal((await status()).devices[0].expiresAt, device.expiresAt)
    // Hold the resume handshake until we have inspected the first foreground paint.
    heldFrames = []
    await changeVisibility(false)
    await until(() => heldFrames.length > 0)
    await page.locator('#reconnecting').waitFor()
    await page.getByText('CoBot', { exact: true }).waitFor()
    await checkCachedInbox(page)
    assert.ok(await page.isHidden('#session'))
    for (const forward of heldFrames) forward()
    heldFrames = undefined
    await page.locator('#chat').waitFor()
    await page.locator('#reconnecting').waitFor({ state: 'hidden' })
    assert.equal(await page.locator('#cachedInbox').count(), 0)
    assert.equal(writes.length, 0)
    await checkDevice()
    assert.equal((await status()).devices[0].expiresAt, device.expiresAt)
    assert.equal(calls.length, 2)
    const stored = await page.evaluate(() => [JSON.stringify(sessionStorage), localStorage.length])
    assert.equal(stored[1], 0)
    for (const secret of [relayOffer, '来自本机的对话', '草稿', relayOffer.split('|').at(-1), avatar.name, ...rooms.map(r => r.name)]) {
      assert.ok(!stored[0].includes(secret))
    }
    if (remember) await checkPhoneStorage(page, 'manual', 1)
    stage('workspaces and tasks')
    await page.tap('#workspaces')
    await page.getByText('已共享 3 个', { exact: true }).waitFor()
    for (const { name } of workspaces) await page.getByText(name, { exact: true }).first().waitFor()
    assert.equal(await page.locator('#dshSessions').count(), 0)
    await page.tap('#chat')
    assert.equal(await page.textContent('#tasks #pendingCount'), '1')
    await page.tap('#primaryChat')
    assert.match(await page.textContent('#draft'), /草稿/)
    appendReply()
    await page.locator('#draft').filter({ hasText: '草稿增量' }).waitFor()
    assert.equal(await page.textContent('#draft'), '草稿增量')
    assert.equal(await page.textContent('#lastReply'), '来自本机的对话')
    await page.locator('#history').getByText(avatar.name, { exact: true }).waitFor()
    await page.waitForFunction(uri => Array.from(document.querySelectorAll('#history img'))
      .some(img => img.src === uri && img.naturalWidth > 0), avatar.uri)

    // Drafts and streaming replies stay in their own conversation when switching projects.
    await page.fill('#input', '全局草稿')
    await page.tap('#switchWorkspace')
    await page.tap('#workspace-1')
    assert.ok((await page.textContent('#switchWorkspace')).includes(workspaces[1].name))
    assert.equal(await page.inputValue('#input'), '')
    assert.ok(await page.isHidden('#lastReply') && await page.isHidden('#draft'))
    // This project has both pending and completed tasks. None should be
    // appended to an empty conversation, even when the keyboard is closed.
    assert.doesNotMatch(await page.textContent('#session'), /核对发布清单|合并发布分支|查看待确认项|查看任务进度|生成日报/)
    await page.tap('#more')
    await page.tap('#dailyReport')
    await page.locator('#closeSheet').waitFor({ state: 'hidden' })
    assert.match(await page.inputValue('#input'), /日报/)
    assert.equal(writes.length, 0)
    await page.fill('#input', '从手机发出')
    await page.tap('#tasks')
    await page.locator('#lane-0').getByText('待我处理', { exact: true }).waitFor()
    await page.tap('#taskTab-1')
    await page.locator('#task-1').getByText('合并发布分支', { exact: true }).waitFor()
    await page.tap('#taskTab-0')
    await page.getByText('合并发布分支', { exact: true }).waitFor({ state: 'hidden' })
    await page.locator('#task-0').getByText('核对发布清单', { exact: true }).tap()
    await page.getByText('任务详情', { exact: true }).waitFor()
    assert.ok(await page.isHidden('#cancelTask'))
    await page.tap('#taskBack')
    await page.locator('#task-0').getByText('核对发布清单', { exact: true }).waitFor()
    assert.ok(await page.getByText('合并发布分支', { exact: true }).isHidden())
    await page.tap('#back')
    await page.locator('#taskSources').waitFor({ state: 'hidden' })
    assert.equal(await page.inputValue('#input'), '从手机发出')
    await page.tap('#switchWorkspace')
    await page.tap('#workspace-global')
    assert.equal(await page.inputValue('#input'), '全局草稿')
    assert.equal(await page.textContent('#draft'), '草稿增量')
    await page.tap('#switchWorkspace')
    await page.tap('#workspace-1')
    assert.equal(await page.inputValue('#input'), '从手机发出')
    await changeVisibility(true)
    assert.equal(await page.textContent('#root'), '')
    await changeVisibility(false)
    await page.locator('#input').waitFor()
    assert.equal(await page.inputValue('#input'), '从手机发出')
    assert.ok((await page.textContent('#switchWorkspace')).includes(workspaces[1].name))
    await page.tap('#more')
    await page.tap('#threads')
    await page.tap('#newThread')
    assert.equal(await page.inputValue('#input'), '')
    await page.tap('#more')
    await page.tap('#threads')
    await page.getByText('从手机发出', { exact: true }).tap()
    assert.equal(await page.inputValue('#input'), '从手机发出')
    await page.tap('#tasks')
    await page.tap('#task-0')
    await page.tap('#followTask')
    await page.getByRole('button', { name: '取消任务引用', exact: true }).waitFor()
    assert.equal(await page.inputValue('#input'), '从手机发出')
    assert.equal(writes.length, 0)
    await page.tap('#send')
    await page.getByText('电脑已受理').waitFor()
    // A lost radio, page lifecycle suspension and a tab reload all use the
    // approved grant, without repeating pairing or the previous send.
    stage('phone reconnect and reload')
    const radio = transport
    radio.terminate()
    await until(() => transport !== radio)
    await page.locator('#input').waitFor()
    assert.ok((await page.textContent('#switchWorkspace')).includes(workspaces[1].name))
    assert.equal(await page.inputValue('#input'), '')
    assert.ok(await page.isHidden('#lastReply'))
    await checkDevice()
    await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true })))
    assert.equal(await page.textContent('#root'), '')
    await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })))
    await page.locator('#input').waitFor()
    assert.ok((await page.textContent('#switchWorkspace')).includes(workspaces[1].name))
    assert.equal(await page.inputValue('#input'), '')
    assert.ok(await page.isHidden('#lastReply'))
    finishReply()
    // An ordinary tab grant can reconnect after reload. Its list is memory-only.
    heldFrames = []
    await page.reload()
    await until(() => heldFrames.length > 0)
    await page.locator('#reconnecting').waitFor()
    assert.equal(await page.locator('#cachedInbox').count(), 0)
    assert.doesNotMatch(await page.textContent('#root'), /小蓝|发布小组|审查助手|草稿/)
    for (const forward of heldFrames) forward()
    heldFrames = undefined
    await page.tap('#primaryChat')
    await page.locator('#lastReply').waitFor()
    assert.ok(await page.isHidden('#code'))
    assert.ok(await page.isHidden('#draft') && await page.isHidden('#list'))
    assert.doesNotMatch(await page.textContent('#session'), /全部任务|核对发布清单|合并发布分支|查看待确认项|查看任务进度|生成日报/)
    await checkDevice()
    stage('DSH session')
    // An ordinary DSH session is a different target than a CoBot topic.
    await page.tap('#back')
    await page.tap('#workspaces')
    await page.tap('#workspace-0')
    await page.tap('#dshSession-0')
    await page.locator('#dshSession').getByText('原会话记录').waitFor()
    await page.fill('#input', '继续这个项目会话')
    await changeVisibility(true)
    assert.equal(await page.textContent('#root'), '')
    await changeVisibility(false)
    await page.locator('#dshSession #input').waitFor()
    assert.equal(await page.inputValue('#input'), '继续这个项目会话')
    // Lose the desktop socket while the PWA is editing a session draft. The
    // relay closes the phone with 4010 and both sides must connect again.
    stage('desktop reconnect')
    const interrupted = transport
    const closed = once(interrupted, 'close', { signal: AbortSignal.timeout(6000) })
    interruptDesktop()
    assert.equal((await closed)[0], 4010)
    await page.getByText('等待电脑重新连接中继…').waitFor()
    assert.ok(await page.isHidden('#dshSession'))
    assert.equal(await page.locator('#pair').count(), 0)
    await until(() => transport !== interrupted)
    await page.locator('#dshSession #input').waitFor()
    await checkDevice()
    assert.equal((await status()).phoneConnected, true)
    assert.ok(await page.isHidden('#code'))
    assert.equal(await page.inputValue('#input'), '继续这个项目会话')
    assert.equal(writes.length, 1)
    await page.tap('#send')
    await page.getByText('收到原会话的要求').waitFor()
    assert.equal(await page.inputValue('#input'), '')
    assert.equal(writes[1].action, 'sendSession')
    assert.equal(writes[1].sessionId, conversation.id)
    assert.equal(writes[1].workspaceId, workspaces[0].id)
    assert.equal(writes[1].text, '继续这个项目会话')
    assert.ok(!writes[1].context)
    assert.doesNotMatch(await page.evaluate(() => JSON.stringify(sessionStorage)), /原会话记录|继续这个项目会话/)
    stage('disconnect')
    await page.tap('#dshBack')
    await page.locator('#workspace-0').waitFor()
    await page.tap('#chat')
    await page.tap('#primaryChat')
    assert.equal(await page.textContent('#lastReply'), '来自本机的对话')
    await page.tap('#back')
    await page.tap('#mine')
    if (split) {
      await page.tap('#device')
      await page.tap('#logout')
    } else await page.tap('#disconnect')
    await page.locator('#scan').waitFor()
    await until(async () => (await status()).devices.length === 0)
    assert.equal(page.url(), origin + '/')
    assert.ok(await page.isHidden('#session'))
    assert.equal(await page.locator('#cachedInbox').count(), 0)
    assert.deepEqual(await page.evaluate(() => [sessionStorage.length, localStorage.length]), [0, 0])
    assert.equal(writes.length, 2)
    const [op] = writes
    assert.equal(op.action, 'send')
    assert.equal(op.text, '从手机发出')
    assert.equal(op.taskId, taskId)
    assert.deepEqual(Object.keys(op.context).sort(), ['threadId', 'workspaceId'])
    assert.equal(op.context.workspaceId, workspaces[1].id)
    assert.match(op.context.threadId, /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/)
    assert.ok(calls.length >= 6 && calls.every(call => call === url))
    if (remember) {
      stage('remembered device')
      await checkPhoneStorage(page, 'manual')
      await until(async () => (await status()).state === 'off')
      const [device] = (await cmd('status')).trusted
      await page.reload()
      await page.locator('#knownDevice').waitFor()
      assert.ok((await page.textContent('#deviceFingerprint')).includes(device.fingerprint))
      const prior = views()
      await known(device.id)
      await page.tap('#knownDevice')
      const code = await page.textContent('#code')
      const { pending } = await status()
      assert.equal(views(), prior)
      await cmd('approve', { id: pending.id, code })
      await page.tap('#primaryChat')
      await page.locator('#lastReply').waitFor()
      assert.equal((await status()).devices[0].role, 'view')
      await cmd('forget', { id: device.id })
      await page.tap('#forgetDevice')
      await page.waitForSelector('#knownDevice', { state: 'hidden' })
      assert.deepEqual((await cmd('status')).trusted, [])
    }
    assert.deepEqual(errors, [])
  })

  test(engine.name() + ' personal relay PWA signs in after tab closure and desktop restart until logout or revocation', {
    skip: process.platform === 'win32' ? 'Private relay profiles require POSIX permissions' :
      !existsSync(executablePath) && 'Install the corresponding Playwright browser or set CHROME_BIN',
    timeout: 45000,
  }, async t => {
    const origin = 'https://' + host
    const browser = await engine.launch({ executablePath, headless: true })
    t.after(() => browser.close())
    // Closing a page loses all JS state and its sessionStorage. The next
    // independent page shares only the persistent browser profile.
    const context = await browser.newContext({ locale: 'zh-CN', isMobile: true, hasTouch: true,
      viewport: { width: 390, height: 844 }, serviceWorkers: 'block' })
    context.setDefaultTimeout(8000)
    const files = assets(new URL('../dist/relay-web/', import.meta.url))
    const { loopback, cmd, status, relayOffer, invite, restart, writes, views } = await desktop(t, origin, true)
    const calls = [], errors = []
    const open = async ({ held, expired } = {}) => {
      const page = await context.newPage()
      if (expired) await page.addInitScript(() => {
        const now = Date.now
        Date.now = () => now() + 25 * 3600000
        window.resetTime = () => { Date.now = now }
      })
      await routePhone(page, { files, origin, loopback, calls, errors, personal: true,
        receive: forward => { if (held) held.push(forward); else forward() },
      })
      await page.goto(origin + '/')
      if (held) {
        await until(() => held.length > 0)
        await page.locator('#reconnecting').waitFor()
        if (expired) {
          assert.equal(await page.locator('#cachedInbox').count(), 0)
          assert.doesNotMatch(await page.textContent('#root'), /小蓝|发布小组|审查助手/)
          await page.evaluate(() => window.resetTime())
        } else await checkCachedInbox(page)
        for (const forward of held) forward()
        held = undefined
      }
      return page
    }
    const scopes = { cobot: true, crew: true, sendCoBot: true, sendSession: false, cancelReply: false, cancelTask: false }
    const approve = async (page, offer) => {
      await page.tap('#pastePair')
      await page.fill('#pairLink', offer)
      await page.tap('#useLink')
      const remember = page.getByLabel('申请记住此设备')
      await page.locator('#rememberDevice').waitFor()
      assert.equal(await remember.isChecked(), false)
      await remember.tap()
      await page.tap('#connect')
      const code = await page.textContent('#code')
      assert.match(code, /^\d{6}$/)
      const { identity, pending } = await status()
      assert.equal(identity.autoRequested, true)
      assert.ok((await page.textContent('#deviceFingerprint')).includes(identity.fingerprint))
      await cmd('approve', { id: pending.id, code, role: 'control', scopes, shareWorkspaces: true,
        remember: true, auto: true })
    }
    const connected = async page => {
      await page.locator('#chat[aria-selected=true]').waitFor()
      assert.equal(await page.locator('#cachedInbox').count(), 0)
      await page.tap('#primaryChat')
      assert.equal(await page.textContent('#lastReply'), '来自本机的对话')
      assert.equal(await page.inputValue('#input'), '')
      assert.equal(await page.locator('#code,#pair').count(), 0)
      assert.equal(page.url(), origin + '/')
      const { relay, trusted } = await cmd('status')
      assert.equal(relay.pending, undefined)
      assert.equal(relay.phoneConnected, true)
      assert.equal(relay.devices.length, 1)
      assert.equal(relay.devices[0].role, 'control')
      assert.equal(relay.devices[0].shareWorkspaces, true)
      assert.equal(relay.devices[0].shareSessions, false)
      assert.equal(relay.devices[0].scopes.sendCoBot, true)
      assert.equal(relay.devices[0].scopes.sendSession, false)
      assert.equal(trusted.length, 1)
      assert.equal(relay.identity.id, trusted[0].id)
      await page.fill('#input', '不应保存的草稿')
      await checkPhoneStorage(page, 'automatic')
      return trusted[0].id
    }
    const close = async page => {
      await page.close()
      await until(async () => (await status()).phoneConnected === false)
    }
    let page = await open()
    await approve(page, relayOffer)
    const remembered = await connected(page)
    await close(page)
    page = await open({ held: [] })
    assert.equal(await connected(page), remembered)
    await close(page)
    const instance = (await status()).instanceId
    await restart()
    await until(async () => (await status()).state === 'ready')
    const restored = await status()
    assert.notEqual(restored.instanceId, instance)
    assert.equal(restored.phoneConnected, false)
    assert.equal(restored.devices.length, 1)
    assert.equal(restored.pending, undefined)
    page = await open({ held: [], expired: true })
    assert.equal(await connected(page), remembered)
    assert.deepEqual(writes, [])

    // Explicit logout revokes both ends. Reopening must not silently
    // reconnect, even though this profile still has a configured relay.
    await page.tap('#back')
    await page.tap('#mine')
    await page.tap('#disconnect')
    await page.locator('#scan').waitFor()
    await until(async () => (await status()).state === 'off')
    assert.deepEqual((await cmd('status')).trusted, [])
    await checkPhoneStorage(page, 'empty')
    await page.close()
    const prior = calls.length
    page = await open()
    await page.locator('#scan').waitFor()
    assert.equal(calls.length, prior)
    assert.equal(await page.locator('#knownDevice,#cachedInbox').count(), 0)

    // Desktop revocation wins even while the PWA and its signer are active.
    await approve(page, (await invite()).relayOffer)
    const replacement = await connected(page)
    assert.notEqual(replacement, remembered)
    await cmd('forget', { id: replacement })
    assert.deepEqual((await cmd('status')).trusted, [])
    assert.equal((await status()).state, 'off')
    const before = views()
    await page.locator('#cancelConnect,#forgetDevice').first().waitFor()
    if (await page.isVisible('#cancelConnect')) await page.tap('#cancelConnect')
    await page.tap('#forgetDevice')
    await page.locator('#knownDevice').waitFor({ state: 'hidden' })
    await checkPhoneStorage(page, 'empty')
    await page.close()
    await restart()
    page = await open()
    await page.locator('#scan').waitFor()
    assert.equal((await status()).state, 'off')
    assert.deepEqual((await status()).devices, [])
    assert.equal(views(), before)
    assert.deepEqual(writes, [])
    assert.ok(calls.length >= 4 && calls.every(call => call === url))
    assert.deepEqual(errors, [])
  })
}
