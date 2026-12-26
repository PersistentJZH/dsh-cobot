import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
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

async function until(check) {
  for (let n = 0; n < 250; n++) {
    if (await check()) return
    await delay(20)
  }
  assert.fail('Timed out waiting for the isolated relay')
}

async function desktop(t, webOrigin) {
  const directory = mkdtempSync(join(tmpdir(), 'cobot-web-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const token = randomBytes(32).toString('hex')
  const relay = createRelay({ token, webOrigin })
  relay.listen(0, '127.0.0.1')
  await once(relay, 'listening')
  const loopback = 'ws://127.0.0.1:' + relay.address().port + '/v1/link'
  const writes = []
  const conversation = { id: randomUUID(), title: '接着检查项目', running: false }
  const tasks = [
    { id: randomUUID(), title: '核对发布清单', status: 'waiting', workspaceIds: [workspaces[1].id] },
    { id: randomUUID(), title: '合并发布分支', status: 'complete', workspaceIds: [workspaces[1].id] },
  ]
  let running = true
  let views = 0
  const runtime = new MobileRuntime({
    binding: () => ({ version: 'test', workspaces: 3, control: true, apps: [] }),
    async view({ cursor }, _guard, _signal, device) {
      views++
      if (cursor) return { cursor: randomUUID(), append: views === 2 ? '增量' : '' }
      return { cursor: randomUUID(), draft: running ? (views === 1 ? '草稿' : '草稿增量') : '', running, tasks, avatar,
        ...(device.shareStats && { stats: { workspaces: 3 } }),
        ...(device.shareWorkspaces && { workspaces }),
        ...(device.shareSessions && { sessionsEnabled: true }),
        messages: [{ role: 'assistant', text: '来自本机的对话' }] }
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
  }, { directory, dial(address) { assert.equal(address, url); return new WebSocket(loopback) } })
  t.after(async () => {
    await runtime.close()
    await new Promise(resolve => relay.close(resolve))
  })
  const cmd = (op, data = {}) => runtime.manage({ kind: 'relay', op, ...data })
  const status = async () => (await cmd('status')).relay
  await cmd('start', { token, url, confirmed: true })
  await until(async () => (await status()).state === 'ready')
  const { relayOffer, qr } = await cmd('invite')
  const known = async id => {
    await cmd('start', { token, url, confirmed: true, trustedId: id })
    await until(async () => (await status()).state === 'ready')
  }
  return { loopback, cmd, status, relayOffer, qr, writes, conversation, known, views: () => views, finishReply: () => { running = false } }
}

for (const [engine, executablePath] of [[webkit, webkit.executablePath()], [chromium, chrome]]) {
  const split = engine === webkit
  const origin = split ? 'https://phone.cobot.test:8443' : 'https://' + host
  test(engine.name() + ' relay PWA checks the origin, waits for consent and pairs through a local relay', {
    skip: !existsSync(executablePath) && 'Install the corresponding Playwright browser or set CHROME_BIN',
    timeout: 30000,
  }, async t => {
    const browser = await engine.launch({ executablePath, headless: true })
    t.after(() => browser.close())
    const page = await browser.newPage({ locale: 'zh-CN', isMobile: true, hasTouch: true,
      viewport: { width: 390, height: 844 }, serviceWorkers: 'block' })
    page.setDefaultTimeout(6000)
    const files = assets(new URL('../dist/relay-web/', import.meta.url))
    const { loopback, cmd, status, relayOffer, qr, writes, conversation, known, views, finishReply } = await desktop(t, origin)
    const remember = split && process.platform !== 'win32'
    const calls = [], errors = []
    let transport
    page.on('pageerror', error => errors.push(error.message))
    await page.route('**/*', route => {
      const req = route.request()
      const address = new URL(req.url())
      const file = files.get(address.pathname)
      if (address.origin !== origin || !file || req.method() !== 'GET' || (address.search && address.pathname !== '/')) {
        errors.push('Unexpected HTTP request')
        return route.abort()
      }
      const body = split && address.pathname === '/' ?
        file.data.toString().replace('</head>', '<meta name="cobot-relay" content="' + url + '"></head>') : file.data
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
      const socket = transport = new WebSocket(loopback, { origin })
      socket.on('error', error => errors.push(error.message))
      socket.on('message', (data, binary) => route.send(binary ? data : data.toString()))
      socket.on('close', code => route.close({ code: code === 1008 ? 1008 : 1000 }))
      route.onClose(() => socket.close())
      await once(socket, 'open')
      route.onMessage(message => socket.send(message))
    })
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
      scopes: { cobot: true, sendCoBot: true, sendSession: true, cancelReply: false, cancelTask: false } })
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
    }
    const oldTransport = transport
    await changeVisibility(true)
    assert.equal(await page.textContent('#root'), '')
    await until(() => oldTransport.readyState === WebSocket.CLOSED)
    await checkDevice()
    assert.equal((await status()).devices[0].expiresAt, device.expiresAt)
    await changeVisibility(false)
    await page.locator('#chat').waitFor()
    await checkDevice()
    assert.equal((await status()).devices[0].expiresAt, device.expiresAt)
    assert.equal(calls.length, 2)
    const stored = await page.evaluate(() => [JSON.stringify(sessionStorage), localStorage.length])
    assert.equal(stored[1], 0)
    for (const secret of [relayOffer, '来自本机的对话', '草稿', relayOffer.split('|').at(-1)]) {
      assert.ok(!stored[0].includes(secret))
    }
    await page.tap('#workspaces')
    await page.getByText('已共享 3 个', { exact: true }).waitFor()
    for (const { name } of workspaces) await page.getByText(name, { exact: true }).first().waitFor()
    assert.equal(await page.locator('#dshSessions').count(), 0)
    await page.tap('#chat')
    assert.equal(await page.textContent('#tasks #pendingCount'), '1')
    await page.tap('#primaryChat')
    await page.getByText('草稿增量').waitFor()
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
    assert.equal(writes.length, 0)
    await page.tap('#send')
    await page.getByText('电脑已受理').waitFor()
    // A lost radio, page lifecycle suspension and a tab reload all use the
    // approved grant, without repeating pairing or the previous send.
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
    await page.reload()
    await page.tap('#primaryChat')
    await page.locator('#lastReply').waitFor()
    assert.ok(await page.isHidden('#code'))
    assert.ok(await page.isHidden('#draft') && await page.isHidden('#list'))
    assert.doesNotMatch(await page.textContent('#session'), /全部任务|核对发布清单|合并发布分支|查看待确认项|查看任务进度|生成日报/)
    await checkDevice()
    // An ordinary DSH session is a different target than a CoBot topic.
    await page.tap('#back')
    await page.tap('#workspaces')
    await page.getByText(workspaces[0].name, { exact: true }).first().tap()
    await page.tap('#dshSession-0')
    await page.locator('#dshSession').getByText('原会话记录').waitFor()
    await page.fill('#input', '继续这个项目会话')
    await changeVisibility(true)
    assert.equal(await page.textContent('#root'), '')
    await changeVisibility(false)
    await page.locator('#dshSession #input').waitFor()
    assert.equal(await page.inputValue('#input'), '继续这个项目会话')
    await page.tap('#send')
    await page.getByText('收到原会话的要求').waitFor()
    assert.equal(await page.inputValue('#input'), '')
    assert.equal(writes[1].action, 'sendSession')
    assert.equal(writes[1].sessionId, conversation.id)
    assert.equal(writes[1].workspaceId, workspaces[0].id)
    assert.equal(writes[1].text, '继续这个项目会话')
    assert.ok(!writes[1].context)
    assert.doesNotMatch(await page.evaluate(() => JSON.stringify(sessionStorage)), /原会话记录|继续这个项目会话/)
    await page.tap('#dshBack')
    await page.locator('#dshSessions').waitFor()
    await page.tap('#back')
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
    assert.deepEqual(await page.evaluate(() => [sessionStorage.length, localStorage.length]), [0, 0])
    assert.equal(writes.length, 2)
    const [op] = writes
    assert.equal(op.action, 'send')
    assert.equal(op.text, '从手机发出')
    assert.deepEqual(Object.keys(op.context).sort(), ['threadId', 'workspaceId'])
    assert.equal(op.context.workspaceId, workspaces[1].id)
    assert.match(op.context.threadId, /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/)
    assert.ok(calls.length >= 6 && calls.every(call => call === url))
    if (remember) {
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
}
