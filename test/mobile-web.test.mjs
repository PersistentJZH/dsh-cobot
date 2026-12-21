import assert from 'node:assert/strict'
import { once } from 'node:events'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { createServer } from 'node:http'
import { test } from 'node:test'
import { chromium, webkit } from 'playwright-core'
import { createMobile } from '../client/mobile.js'

const read = path => readFileSync(new URL('../' + path, import.meta.url), 'utf8')
const bundle = 'dist/mobile-web/'
test('mobile build ships only the offline page and its own stylesheet and script', () => {
  assert.deepEqual(readdirSync(new URL('../' + bundle, import.meta.url)).sort(), ['app.css', 'app.js', 'index.html'])
  const html = read(bundle + 'index.html')
  assert.deepEqual([...html.matchAll(/(?:src|href)="([^"]+)"/gu)].map(m => m[1]), ['/app.js', '/app.css'])
  for (const file of ['index.html', 'app.css', 'app.js']) {
    const built = read(bundle + file)
    assert.equal(built, read('mobile-web/' + file))
    assert.doesNotMatch(built, /__ModuleLoader__|innerHTML|localStorage|serviceWorker|https?:\/\//)
  }
})

function desktop(language) {
  const dict = JSON.parse(read('locale/' + language + '.json')).ui
  const data = {
    addresses: ['192.168.10.41'], tunnelSupported: true,
    binding: { control: true, workspaces: 2, apps: ['GitHub'] }, audit: [],
    lan: { state: 'off', devices: [] }, tunnel: { state: 'off', devices: [] },
  }
  let slot, controls, effects
  const slots = new Map(), writes = []
  const rpc = { busy: false, answer: undefined }
  function call(method, args) {
    assert.equal(method, 'mobile')
    writes.push(args)
    return rpc.answer
  }
  const mobile = createMobile({
    call,
    date: at => new Date(at).toISOString(),
    React: {
      useState(value) {
        const i = slot.name + slot.index++
        if (!slots.has(i)) slots.set(i, value)
        return [slots.get(i), next => slots.set(i, next)]
      },
      useRef() { return this.useState({})[0] },
      useEffect(fn) { effects.push(fn) },
    },
    h(type, props, ...children) {
      if (typeof type === 'function') {
        const parent = slot
        slot = { name: type.name + '/' + (props?.key || '') + '/', index: 0 }
        const value = type({ ...props, children })
        slot = parent
        return value
      }
      if (props?.['data-memory']) controls[props['data-memory'].slice(7)] = props
      return children.flat(Infinity).filter(Boolean).join(' ')
    },
    t: (key, args) => dict[key].replace(/\{(\w+)\}/g, (_, name) => args[name]),
    useView(method, input) {
      assert.equal(method, 'mobile')
      assert.equal(input.op, 'status')
      return { data }
    },
    useAction: () => ({ busy: rpc.busy,
      run: (method, args) => typeof method === 'function' ? method() : call(method, args) }),
  })
  function render() {
    effects = []
    controls = {}
    const content = mobile.Settings()
    for (const effect of effects) effect()
    return { content, ...controls }
  }
  return { data, render, writes, rpc }
}

test('desktop requires fresh public consent for the exact duration and approves only the pending phone', () => {
  const { data, render, writes } = desktop('zh')
  assert.ok(render().startTunnel.disabled)
  render().consent.onChange({ target: { checked: true } })
  assert.ok(!render().startTunnel.disabled)
  render().minutes.onChange({ target: { value: '240' } })
  assert.ok(render().startTunnel.disabled)
  assert.match(render().content, /Cloudflare.*240 分钟/)
  render().consent.onChange({ target: { checked: true } })
  render().startTunnel.onClick()
  assert.ok(render().startTunnel.disabled)
  assert.deepEqual(writes.pop(), { op: 'start', kind: 'tunnel', confirmed: true, minutes: 240 })

  const now = Date.now()
  data.tunnel = { state: 'ready', devices: [], expiresAt: now + 60000,
    pending: { id: 'phone', createdAt: now, expiresAt: now + 30000, approved: false } }
  assert.match(render().content, /等待核对手机.*2 个工作区.*GitHub/)
  assert.ok(render().approveView.disabled)
  render().code.onChange({ target: { value: '001234' } })
  render().approveView.onClick()
  assert.deepEqual(writes.pop(), { op: 'approve', kind: 'tunnel', id: 'phone', code: '001234', idleMinutes: 15, role: 'view' })
  render().control.onChange({ target: { checked: true } })
  assert.match(render().content, /模型计费.*工具调用.*委派/)
  render().idle.onChange({ target: { value: '30' } })
  render().approveControl.onClick()
  assert.deepEqual(writes.pop(), { op: 'approve', kind: 'tunnel', id: 'phone', code: '001234', idleMinutes: 30, role: 'control' })
  data.binding.control = false
  assert.ok(render().control.disabled && !render().approveControl)
  render().stopAll.onClick()
  assert.deepEqual(writes.pop(), { op: 'stopAll' })
})

test('startup failures show localized guidance and retry still requires consent', () => {
  for (const language of ['zh', 'en']) {
    const { data, render } = desktop(language)
    for (const [error, expected] of [
      ['tunnel_rate_limited', /429/], ['tunnel_denied', /403/], ['tunnel_service', /5xx/], ['tunnel_network', /DNS/],
    ]) {
      data.tunnel = { state: 'error', error, devices: [] }
      assert.match(render().content, expected)
      assert.ok(render().startTunnel.disabled)
    }
    data.tunnel.error = 'unexpected secret'
    assert.doesNotMatch(render().content, /unexpected secret/)
  }
})

test('LAN defaults to the first address and only auto-invites once for the instance this panel started', async () => {
  const { data, render, writes, rpc } = desktop('zh')
  data.addresses.push('10.1.2.3')
  assert.ok(render().content.includes('仅监听本机地址 ' + data.addresses[0]))
  assert.equal(render().certPath, undefined)
  assert.equal(render().keyPath, undefined)
  assert.equal(render().startLan.disabled, false)
  rpc.answer = { lan: { state: 'starting', instanceId: 'one', devices: [] } }
  await render().startLan.onClick()
  assert.deepEqual(writes.pop(), { op: 'start', kind: 'lan', address: data.addresses[0], automatic: true })
  data.lan = rpc.answer.lan
  render()
  assert.deepEqual(writes, [])
  data.lan.state = 'ready'
  rpc.busy = true
  render()
  assert.deepEqual(writes, [])
  rpc.busy = false
  rpc.answer = { lan: { inviteUntil: Date.now() + 90000 }, qr: 'image' }
  render()
  render()
  assert.deepEqual(writes, [{ op: 'invite', kind: 'lan', ifEmpty: 'one' }])
  data.lan.inviteUntil = rpc.answer.lan.inviteUntil
  await render().replace.onClick({ type: 'click' })
  assert.deepEqual(writes.pop(), { op: 'invite', kind: 'lan' })
})

test('automatic invitations cannot replace another session, a pending phone or an active pairing code', async () => {
  for (const change of [{ instanceId: 'different' }, { pending: { approved: true, expiresAt: Date.now() + 30000 } },
    { inviteUntil: Date.now() + 30000 }, { devices: [{ id: 'device', role: 'view' }] }]) {
    const { data, render, writes, rpc } = desktop('en')
    rpc.answer = { lan: { state: 'starting', instanceId: 'one' } }
    await render().startLan.onClick()
    data.lan = { state: 'ready', instanceId: 'one', devices: [], ...change }
    render()
    data.lan = { state: 'ready', instanceId: data.lan.instanceId, devices: [] }
    render()
    assert.deepEqual(writes.map(w => w.op), ['start'])
  }
})

test('LAN first use only reveals the public certificate locally and reopening settings does not issue a code', () => {
  for (const language of ['zh', 'en']) {
    const { data, render, writes } = desktop(language)
    const fingerprint = 'AB:CD:EF'
    const expiresAt = Date.now() + 3600000
    data.lan = { state: 'ready', instanceId: 'open', certificate: { fingerprint, expiresAt }, devices: [] }
    const view = render()
    assert.deepEqual(writes, [])
    assert.match(view.content, /AirDrop.*USB.*\.cer.*SHA-256.*AB:CD:EF.*iOS.*Android/)
    assert.ok(view.content.includes(new Date(expiresAt).toISOString()))
    view.revealCertificate.onClick()
    assert.deepEqual(writes.pop(), { op: 'revealCertificate', kind: 'lan' })
    delete data.lan.certificate
    assert.equal(render().revealCertificate, undefined)
    assert.ok(render().invite)
    for (const [error, hint] of [['lan_automatic', /高级设置|Advanced settings/], ['lan_reveal', /文件管理器|file manager/]]) {
      data.lan = { state: 'error', error, devices: [] }
      assert.match(render().content, hint)
    }
  }
})

test('LAN advanced settings can switch adapters or use an existing certificate without silent fallback', () => {
  const { data, render, writes } = desktop('en')
  data.tunnelSupported = false
  assert.equal(render().startTunnel, undefined)
  data.addresses.push('10.1.2.3')
  render().address.onChange({ target: { value: '10.1.2.3' } })
  assert.match(render().content, /Listen only on 10\.1\.2\.3/)
  data.addresses.pop()
  assert.ok(render().startLan.disabled)
  render().address.onChange({ target: { value: data.addresses[0] } })
  render().manual.onChange({ target: { checked: true } })
  assert.ok(render().startLan.disabled)
  render().certPath.onChange({ target: { value: '/local/chain.pem' } })
  assert.ok(render().startLan.disabled)
  render().keyPath.onChange({ target: { value: '/local/tls.key' } })
  assert.ok(!render().startLan.disabled)
  render().startLan.onClick()
  assert.deepEqual(writes.pop(), { op: 'start', kind: 'lan', address: data.addresses[0], hostname: data.addresses[0],
    certPath: '/local/chain.pem', keyPath: '/local/tls.key' })
  data.addresses = []
  assert.equal(render().startLan, undefined)
})

const chrome = process.env.CHROME_BIN || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
// Intercepted requests can hide the Origin that WebKit puts on the wire.
// Run the packaged page against a loopback fixture with the real page policy.
for (const [engine, executablePath] of [[webkit, webkit.executablePath()], [chromium, chrome]]) {
  test(engine.name() + ' preserves exact POST origin without forwarding the invite', {
    skip: !existsSync(executablePath) && 'Install the corresponding Playwright browser or set CHROME_BIN',
    timeout: 20000,
  }, async t => {
    const received = []
    let status = 401
    const server = createServer((req, res) => {
      res.setHeader('Referrer-Policy', 'no-referrer')
      res.setHeader('Cache-Control', 'no-store')
      if (req.url === '/mobile/v1/pair/start') {
        received.push(req.headers)
        req.resume()
        return res.writeHead(status, { 'Content-Type': 'application/json' }).end('{}')
      }
      const asset = new Map([['/', ['index.html', 'text/html']], ['/app.js', ['app.js', 'text/javascript']],
        ['/app.css', ['app.css', 'text/css']]]).get(req.url)
      if (!asset) return res.writeHead(404).end()
      res.writeHead(200, { 'Content-Type': asset[1] + '; charset=utf-8' }).end(read(bundle + asset[0]))
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const origin = 'http://127.0.0.1:' + server.address().port
    t.after(() => { server.close(); server.closeAllConnections() })
    const browser = await engine.launch({ headless: true, executablePath })
    t.after(() => browser.close())
    const page = await browser.newPage({ locale: 'zh-CN', isMobile: true })
    page.setDefaultTimeout(5000)
    for (const [code, title] of [[401, '配对码已失效'], [403, '无法验证网页来源']]) {
      status = code
      await page.goto('about:blank')
      await page.goto(origin + '/#invite=' + 'a'.repeat(43))
      await page.click('#connect')
      await page.getByText(title).waitFor()
      assert.equal(received.length, 1)
      const headers = received.pop()
      assert.equal(headers.origin, origin)
      assert.ok(!headers.referer || headers.referer === origin + '/')
      assert.equal(page.url(), origin + '/')
      assert.ok(await page.isHidden('#connect'))
    }
  })
}

// The session flow below uses mocked endpoints only.
test('mobile browser pairs once, renders only text, hides on background, and looks up an interrupted submission', {
  timeout: 30000, skip: !existsSync(chrome) && 'Set CHROME_BIN to run browser checks',
}, async t => {
  const browser = await chromium.launch({ executablePath: chrome, headless: true })
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport: { width: 375, height: 667 }, isMobile: true, locale: 'zh-CN' })
  page.setDefaultTimeout(5000)
  const errors = [], calls = []
  let approved = false, role = 'view', revoked = false
  const held = Promise.withResolvers(), finish = Promise.withResolvers()
  t.after(() => finish.resolve())
  const origin = 'https://bond.test'
  const invite = 'a'.repeat(43)
  const html = '<img src="https://invalid.test/tracker" onerror="alert(1)">'
  page.on('pageerror', e => errors.push(e.message))
  await page.route('**/*', async route => {
    const request = route.request()
    const path = request.url().slice(origin.length)
    const file = { '/': ['index.html', 'text/html'], '/app.js': ['app.js', 'text/javascript'], '/app.css': ['app.css', 'text/css'] }[path]
    if (file) return route.fulfill({
      headers: { 'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'" },
      contentType: file[1] + '; charset=utf-8', body: read(bundle + file[0]),
    })
    if (!request.url().startsWith(origin + '/mobile/v1/')) {
      errors.push(request.url())
      return route.abort()
    }
    const action = path.slice('/mobile/v1/'.length)
    const body = request.postDataJSON()
    calls.push({ action, body, csrf: request.headers()['x-bond-csrf'] })
    const expiresAt = Date.now() + 60000
    if (action === 'pair/start') return route.fulfill({ json: { expiresAt, claim: 'claim', code: '001234' } })
    if (action === 'pair/finish') return approved
      ? route.fulfill({ json: { csrf: 'token', expiresAt, role } })
      : route.fulfill({ status: 202, json: { retryAfter: 0.1 } })
    if (action === 'view' && revoked) return route.fulfill({ status: 401, json: { code: 'unauthorized', id: 'opaque' } })
    if (action === 'view' && role === 'control' && body.wait) {
      held.resolve()
      await finish.promise
    }
    if (action === 'view') return route.fulfill({ json: body.cursor
      ? { cursor: 'next', append: '增量', role, expiresAt }
      : { cursor: 'first', role, expiresAt, messages: [{ role: 'assistant', text: html }], draft: '草稿',
        running: true, replyId: 'opaque', tasks: [{ id: 't', title: 'A', status: 'running', cancellable: true }] } })
    if (action === 'send') return route.abort()
    if (action === 'result') return route.fulfill({ json: { status: 'accepted' } })
    return route.abort()
  })
  const visibility = async hidden => page.evaluate(hidden => {
    Object.defineProperty(document, 'hidden', { value: hidden, configurable: true })
    document.dispatchEvent(new Event('visibilitychange'))
  }, hidden)
  await page.goto(origin + '/#invite=' + invite)
  assert.equal(page.url(), origin + '/')
  await visibility(true)
  await visibility(false)
  assert.deepEqual(calls, [])
  await page.click('#connect')
  await page.getByText('001234').waitFor()
  assert.deepEqual(calls[0], { action: 'pair/start', body: { invite }, csrf: undefined })
  assert.ok(calls.every(call => call.action.startsWith('pair/')))
  approved = true
  await page.getByText('草稿增量').waitFor()
  assert.equal(await page.textContent('#history'), html)
  assert.equal(await page.locator('img').count(), 0)
  assert.ok(await page.isHidden('#compose') && await page.isHidden('#stop'))
  await page.click('#tasks')
  assert.equal(await page.locator('#list button').count(), 0)
  await visibility(true)
  assert.equal(await page.textContent('#history'), '')
  assert.equal(await page.textContent('#list'), '')
  const at = calls.length
  role = 'control'
  await visibility(false)
  await page.click('#chat')
  assert.equal(calls[at].action, 'view')
  assert.deepEqual(calls[at].body, {})
  await page.fill('#input', 'hello')
  // A public proxy can retain a cancelled upstream request. Do not start
  // another view while this one is waiting, even on a manual refresh.
  await held.promise
  const count = calls.filter(c => c.action === 'view').length
  await page.click('#refresh')
  await page.click('#send')
  await page.click('#lookup')
  await page.getByText('已受理').waitFor()
  const sends = calls.filter(c => c.action === 'send')
  assert.equal(sends.length, 1)
  assert.equal(calls.find(c => c.action === 'result').body.requestId, sends[0].body.requestId)
  assert.equal(calls.filter(c => c.action === 'view').length, count)
  role = 'view'
  finish.resolve()
  await page.locator('#compose').waitFor({ state: 'hidden' })
  assert.ok(await page.isHidden('#stop'))
  assert.equal(await page.locator('#list button').count(), 0)
  assert.ok(calls.every(c => c.action.startsWith('pair/') || c.csrf === 'token'))
  assert.deepEqual(await page.evaluate(() => [Object.values(sessionStorage), Object.values(localStorage)]), [['token'], []])
  revoked = true
  await page.getByText('连接已失效').waitFor()
  assert.equal(await page.textContent('#history'), '')
  assert.equal(await page.evaluate(() => sessionStorage.length), 0)
  assert.deepEqual(errors, [])
})
