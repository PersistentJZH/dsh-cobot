import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { createServer } from 'node:http'
import { test } from 'node:test'
import { chromium, webkit } from 'playwright-core'
import { relayURL } from '../src/mobile/protocol/link.ts'
import { createMobile } from '../client/mobile.js'

const read = path => readFileSync(new URL('../' + path, import.meta.url), 'utf8')
const bundle = 'dist/mobile-web/'
test('mobile build serves only local assets and a clean Home Screen start URL', () => {
  assert.deepEqual(readdirSync(new URL('../' + bundle, import.meta.url)).sort(), ['app.css', 'app.js', 'icon.png', 'index.html', 'manifest.webmanifest'])
  const html = read(bundle + 'index.html')
  assert.deepEqual([...html.matchAll(/(?:src|href)="([^"]+)"/gu)].map(m => m[1]),
    ['/manifest.webmanifest', '/icon.png', '/icon.png', '/app.css', '/app.js'])
  for (const rel of ['icon', 'apple-touch-icon']) assert.ok(html.includes('rel="' + rel + '"'))
  const manifest = JSON.parse(read(bundle + 'manifest.webmanifest'))
  assert.equal(manifest.start_url, '/')
  assert.equal(manifest.scope, '/')
  assert.equal(manifest.display, 'standalone')
  assert.equal(manifest.icons[0].src, '/icon.png')
  const { expo } = JSON.parse(read('mobile/app.json'))
  const icon = readFileSync(new URL('../mobile/' + expo.icon, import.meta.url))
  for (const target of ['mobile-web', 'relay-web'])
    assert.deepEqual(readFileSync(new URL('../dist/' + target + '/icon.png', import.meta.url)), icon)
  assert.ok(!JSON.stringify(manifest).includes('invite='))
  for (const file of ['index.html', 'app.css', 'manifest.webmanifest']) {
    const built = read(bundle + file)
    assert.equal(built, read('mobile-web/' + file))
    assert.doesNotMatch(built, /__ModuleLoader__|innerHTML|localStorage|serviceWorker|https?:\/\//)
  }
  // React DOM itself ships namespace URLs and an innerHTML implementation.
  // Check the actual application sources and exercise untrusted text below.
  for (const file of ['mobile-web/session.js', 'mobile-web/scan.js', 'mobile-web/Pairing.jsx', 'mobile-web/index.jsx',
    'mobile/src/LiveScreen.tsx', 'mobile/src/LiveOverview.tsx', 'mobile/src/LiveChat.tsx',
    'mobile/src/LiveSheet.tsx', 'mobile/src/LiveThreads.ts', 'mobile/src/LiveUsage.tsx'])
    assert.doesNotMatch(read(file), /innerHTML|localStorage|serviceWorker|https?:\/\//)
  const js = read(bundle + 'app.js')
  assert.match(js, /扫码配对/)
  assert.match(js, /发消息给/)
  assert.match(js, /今日 Token 用量/)
  assert.doesNotMatch(js, /__ModuleLoader__|localStorage|serviceWorker|Pocket Notes|示例对话|expo-camera/)
  assert.match(read('dist/mobile/web-licenses.txt'), /react-native-web/)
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
    relayURL,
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
      if (type === 'details' && props?.onToggle) controls.toggleOffer = props.onToggle
      if (type === 'img') controls.qr = props.src
      return children.flat(Infinity).filter(Boolean).join(' ')
    },
    t: (key, args) => dict[key].replace(/\{(\w+)\}/g, (_, name) => args[name]),
    useView(method, input) {
      assert.equal(method, 'mobile')
      if (input.op === 'choices') return { data: { choices: rpc.choices(input.project) } }
      assert.equal(input.op, 'status')
      return { data }
    },
    useAction: () => ({ busy: rpc.busy,
      run: (method, args) => typeof method === 'function' ? method() : call(method, args) }),
  })
  function render(sidebar = false) {
    effects = []
    controls = {}
    const content = sidebar ? mobile.Sidebar({ wide: true }) : mobile.Settings()
    for (const effect of effects) effect()
    return { content, ...controls }
  }
  return { data, render, writes, rpc }
}

test('connection modes isolate forms without hiding other devices or approvals', () => {
  const { data, render, writes } = desktop('zh')
  data.relay = { state: 'off', devices: [] }
  const first = render()
  assert.ok(first['mode-lan']['aria-pressed'])
  assert.ok(first.startLan && !first.startTunnel && !first.startRelay)
  first['mode-relay'].onClick()
  data.lan = { state: 'ready', devices: [{ id: '1234abcd', role: 'view', shareStats: true, shareWorkspaces: true, shareSessions: true }] }
  data.tunnel = { state: 'ready', devices: [], pending: { id: 'new', createdAt: Date.now(), expiresAt: Date.now() + 60000 } }
  const current = render()
  assert.ok(current['mode-relay']['aria-pressed'])
  assert.ok(current.startRelay && current.approveView && current.revoke && current.stopAll)
  assert.match(current.content, /等待核对手机.*1234abcd.*共享工作区.*DSH 会话.*共享统计/)
  current.revoke.onClick()
  assert.deepEqual(writes, [{ op: 'revoke', kind: 'lan', id: '1234abcd' }])
  data.lan = { state: 'error', devices: [], error: 'lan_port_busy' }
  current['mode-lan'].onClick()
  assert.match(render().content, /端口正被占用/)
})

test('desktop requires fresh public consent for the exact duration and approves only the pending phone', () => {
  const { data, render, writes } = desktop('zh')
  render()['mode-tunnel'].onClick()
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
  assert.equal(render().shareStats.checked, false)
  assert.equal(render().shareWorkspaces.checked, false)
  assert.equal(render().shareSessions.checked, false)
  assert.equal(render().shareSessions.disabled, true)
  render().approveView.onClick()
  assert.deepEqual(writes.pop(), { op: 'approve', kind: 'tunnel', id: 'phone', code: '001234', idleMinutes: 15, role: 'view' })
  render().shareStats.onChange({ target: { checked: true } })
  render().approveView.onClick()
  assert.deepEqual(writes.pop(), { op: 'approve', kind: 'tunnel', id: 'phone', code: '001234', idleMinutes: 15, role: 'view', shareStats: true })
  render().shareStats.onChange({ target: { checked: false } })
  render().shareWorkspaces.onChange({ target: { checked: true } })
  render().approveView.onClick()
  assert.deepEqual(writes.pop(), { op: 'approve', kind: 'tunnel', id: 'phone', code: '001234', idleMinutes: 15, role: 'view', shareWorkspaces: true })
  assert.equal(render().shareSessions.disabled, false)
  render().shareSessions.onChange({ target: { checked: true } })
  assert.match(render().content, /共享 DSH 会话.*仅可查看/)
  render().approveView.onClick()
  assert.deepEqual(writes.pop(), { op: 'approve', kind: 'tunnel', id: 'phone', code: '001234', idleMinutes: 15, role: 'view',
    shareWorkspaces: true, shareSessions: true })
  render().control.onChange({ target: { checked: true } })
  assert.match(render().content, /直接向原会话发送消息/)
  const scopes = { cobot: true, sendCoBot: true, sendSession: false, cancelReply: false, cancelTask: false, fullAccess: false }
  assert.equal(render().sendSession.checked, false)
  render().approveControl.onClick()
  assert.deepEqual(writes.pop(), { op: 'approve', kind: 'tunnel', id: 'phone', code: '001234', idleMinutes: 15, role: 'control', scopes,
    shareWorkspaces: true, shareSessions: true })
  render().shareWorkspaces.onChange({ target: { checked: false } })
  assert.equal(render().shareSessions.checked, false)
  assert.equal(render().shareSessions.disabled, true)
  assert.match(render().content, /模型计费.*工具调用.*委派/)
  render().idle.onChange({ target: { value: '30' } })
  render().approveControl.onClick()
  assert.deepEqual(writes.pop(), { op: 'approve', kind: 'tunnel', id: 'phone', code: '001234', idleMinutes: 30, role: 'control', scopes })
  data.binding.control = false
  assert.ok(render().control.disabled && !render().approveControl)
  render().stopAll.onClick()
  assert.deepEqual(writes.pop(), { op: 'stopAll' })
})

test('self-hosted relay has no default address, requires fresh consent and clears the deployment token', async () => {
  const { data, render, writes } = desktop('en')
  assert.equal(render().startRelay, undefined) // Older Desktop without relay support
  data.relay = { state: 'off', devices: [] }
  render()['mode-relay'].onClick()
  const url = 'wss://my-relay.example.org/v1/link'
  const token = randomBytes(32).toString('hex')
  const consent = () => render().relayConsent.onChange({ target: { checked: true } })
  assert.equal(render().relayUrl.value, '')
  assert.equal(render().relayToken.type, 'password')
  assert.ok(render().startRelay.disabled)
  render().relayToken.onChange({ target: { value: token } })
  for (const value of [url.replace('wss:', 'ws:'), url.replace('/v1/link', ''), url + '?extra=1', 'wss://127.0.0.1/v1/link']) {
    render().relayUrl.onChange({ target: { value } })
    consent()
    assert.ok(render().startRelay.disabled)
  }
  render().relayUrl.onChange({ target: { value: 'wss://8.8.8.8/v1/link' } })
  consent()
  assert.ok(!render().startRelay.disabled)
  render().relayUrl.onChange({ target: { value: url } })
  assert.ok(render().startRelay.disabled)
  render().relayToken.onChange({ target: { value: token.slice(1) } })
  consent()
  assert.ok(render().startRelay.disabled)
  render().relayToken.onChange({ target: { value: token } })
  consent()
  render().relayMinutes.onChange({ target: { value: '35' } })
  assert.ok(render().startRelay.disabled)
  consent()
  assert.ok(!render().startRelay.disabled)
  await render().startRelay.onClick()
  assert.deepEqual(writes, [{ op: 'start', kind: 'relay', url, token, minutes: 35, confirmed: true }])
  assert.equal(render().relayToken.value, '')
  assert.equal(render().relayConsent.checked, false)
})

test('configured relay needs consent for the displayed address and sends no client token', () => {
  const { data, render, writes } = desktop('zh')
  data.relay = { state: 'off', devices: [] }
  data.configuredRelayUrl = 'wss://relay.example.org/v1/link'
  render()['mode-relay'].onClick()
  const consent = () => render().relayConsent.onChange({ target: { checked: true } })
  const initial = render()
  assert.match(initial.content, /本机已配置部署令牌/)
  assert.ok(initial.content.includes(data.configuredRelayUrl))
  assert.ok(!initial.relayUrl && !initial.relayToken && initial.startRelay.disabled)
  initial.startRelay.onClick()
  consent()
  assert.ok(!render().startRelay.disabled)
  data.configuredRelayUrl = 'wss://other.example.org/v1/link'
  assert.ok(render().startRelay.disabled && !render().relayConsent.checked)
  consent()
  render().relayMinutes.onChange({ target: { value: '90' } })
  assert.ok(render().startRelay.disabled)
  assert.deepEqual(writes, [])
  consent()
  render().startRelay.onClick()
  assert.deepEqual(writes, [{ op: 'start', kind: 'relay', url: data.configuredRelayUrl,
    configured: true, minutes: 90, confirmed: true }])
  assert.ok(!render().relayConsent.checked)
})

test('switching between configured and manual relay clears secrets and consent', () => {
  const { data, render, writes } = desktop('en')
  data.relay = { state: 'off', devices: [] }
  data.configuredRelayUrl = 'wss://relay.example.org/v1/link'
  render()['mode-relay'].onClick()
  const url = 'wss://manual.example.org/v1/link'
  const token = randomBytes(32).toString('hex')
  const consent = () => render().relayConsent.onChange({ target: { checked: true } })
  const fill = () => {
    render().relayUrl.onChange({ target: { value: url } })
    render().relayToken.onChange({ target: { value: token } })
    consent()
  }
  consent()
  render().relayEnterManually.onClick()
  assert.ok(!render().relayConsent.checked && render().startRelay.disabled)
  fill()
  render().relayUseLocal.onClick()
  assert.ok(!render().relayConsent.checked && !render().relayToken && render().startRelay.disabled)
  render().relayEnterManually.onClick()
  assert.equal(render().relayToken.value, '')
  fill()
  render().startRelay.onClick()
  assert.deepEqual(writes, [{ op: 'start', kind: 'relay', url, token, minutes: 60, confirmed: true }])
  assert.equal(render().relayToken.value, '')
  fill()
  delete data.configuredRelayUrl
  assert.ok(!render().relayConsent.checked && !render().relayEnterManually && render().startRelay.disabled)
  assert.equal(render().relayToken.value, '')
})

test('desktop shows and copies the current web QR link only on request', async t => {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  const copied = []
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: {} })
  t.after(() => {
    if (original) Object.defineProperty(globalThis, 'navigator', original)
    else delete globalThis.navigator
  })
  for (const kind of ['lan', 'tunnel']) {
    const { data, render, writes, rpc } = desktop(kind === 'lan' ? 'zh' : 'en')
    const origin = kind === 'lan' ? 'https://192.168.10.41:54321' : 'https://example.trycloudflare.com'
    data[kind] = { state: 'ready', instanceId: 'first', devices: [], origin }
    render()['mode-' + kind].onClick()
    const inviteUntil = Date.now() + 60000
    const pairLink = origin + '/#invite=' + randomBytes(32).toString('base64url')
    rpc.answer = { [kind]: { inviteUntil }, qr: 'private-qr', pairLink }
    navigator.clipboard = { writeText: text => copied.push(text) }
    await render().invite.onClick()
    data[kind].inviteUntil = inviteUntil
    const closed = render()
    assert.equal(closed.qr, rpc.answer.qr)
    assert.ok(!closed.pairLink && !closed.copyLink && !closed.content.includes(pairLink))
    closed.toggleOffer({ currentTarget: { open: true } })
    const opened = render()
    assert.equal(opened.pairLink.value, pairLink)
    assert.ok(opened.pairLink.readOnly)
    assert.deepEqual(copied, [])
    await opened.copyLink.onClick()
    assert.deepEqual(copied.splice(0), [pairLink])
    assert.match(render().content, /已复制|Copied/)
    navigator.clipboard = undefined
    await opened.copyLink.onClick()
    assert.match(render().content, /手动复制|manually/)
    assert.deepEqual(writes, [{ op: 'invite', kind }])
    opened.toggleOffer({ currentTarget: { open: false } })
    assert.equal(render().pairLink, undefined)
  }
})

test('desktop removes the web link and QR together after claim, expiry, replacement or restart', async () => {
  for (const change of [{ pending: { id: 'one', createdAt: Date.now(), expiresAt: Date.now() + 60000 } },
    { inviteUntil: undefined }, { inviteUntil: Date.now() + 90000 }, { instanceId: 'second' }, { state: 'off' }]) {
    const { data, render, rpc } = desktop('zh')
    data.lan = { state: 'ready', instanceId: 'first', devices: [] }
    rpc.answer = { lan: { inviteUntil: Date.now() + 60000 }, qr: 'private-qr', pairLink: 'private-link' }
    await render().invite.onClick()
    data.lan.inviteUntil = rpc.answer.lan.inviteUntil
    render().toggleOffer({ currentTarget: { open: true } })
    assert.equal(render().pairLink.value, rpc.answer.pairLink)
    const previous = data.lan
    data.lan = { ...previous, ...change }
    const closed = render()
    assert.ok(!closed.qr && !closed.toggleOffer && !closed.pairLink && !closed.copyLink)
    data.lan = previous
    assert.equal(render().toggleOffer, undefined)
  }
})

test('relay pairing shows text only on request and discards the QR and text when the invitation ends', async () => {
  for (const change of [{ pending: { id: 'one', createdAt: Date.now(), expiresAt: Date.now() + 60000 } },
    { devices: [{ id: 'one', role: 'view' }] }, { state: 'off' }, { inviteUntil: Date.now() - 1 }]) {
    const { data, render, writes, rpc } = desktop('zh')
    data.relay = { state: 'ready', instanceId: 'relay1', devices: [] }
    render()['mode-relay'].onClick()
    const inviteUntil = Date.now() + 60000
    rpc.answer = { relay: { inviteUntil }, relayOffer: 'private-pairing-text', qr: 'private-qr' }
    const view = render()
    assert.deepEqual(writes, [])
    await view.invite.onClick()
    assert.deepEqual(writes, [{ op: 'invite', kind: 'relay' }])
    data.relay.inviteUntil = inviteUntil
    assert.equal(render().qr, rpc.answer.qr)
    assert.equal(render().relayOffer, undefined)
    render().toggleOffer({ currentTarget: { open: true } })
    assert.equal(render().relayOffer.value, rpc.answer.relayOffer)
    assert.equal(render().copyLink, undefined)
    const previous = data.relay
    data.relay = { ...previous, ...change }
    const closed = render()
    assert.equal(closed.qr, undefined)
    assert.equal(closed.relayOffer, undefined)
    if (change.pending || change.devices) assert.ok(!closed.invite && !closed.replace)
    data.relay = previous
    assert.equal(render().qr, undefined)
    assert.equal(render().toggleOffer, undefined)
  }
})

test('startup failures show localized guidance and retry still requires consent', () => {
  for (const language of ['zh', 'en']) {
    const { data, render } = desktop(language)
    render()['mode-tunnel'].onClick()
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
        ['/app.css', ['app.css', 'text/css']], ['/manifest.webmanifest', ['manifest.webmanifest', 'application/manifest+json']],
        ['/icon.png', ['icon.png', 'image/png']]]).get(req.url)
      if (!asset) return res.writeHead(404).end()
      res.writeHead(200, { 'Content-Type': asset[1] }).end(readFileSync(new URL('../' + bundle + asset[0], import.meta.url)))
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
for (const [engine, executablePath] of [[webkit, webkit.executablePath()], [chromium, chrome]]) {
  test(engine.name() + ' pairs into chat, syncs portraits, hides on background and looks up an interrupted submission', {
    timeout: 30000, skip: !existsSync(executablePath) && 'Install the corresponding browser to run this check',
  }, async t => {
    const browser = await engine.launch({ executablePath, headless: true })
    t.after(() => browser.close())
    const page = await browser.newPage({ viewport: { width: 375, height: 667 }, isMobile: true, locale: 'zh-CN' })
    page.setDefaultTimeout(5000)
    const errors = [], calls = []
    let approved = false, role = 'view', revoked = false, offline = false, stats
    let avatar = { name: 'CoBot', uri: 'https://invalid.test/tracker' }
    await page.addInitScript(() => {
      window.violations = []
      document.addEventListener('securitypolicyviolation', event => window.violations.push(event.violatedDirective))
    })
    const held = Promise.withResolvers(), finish = Promise.withResolvers()
    t.after(() => finish.resolve())
    const origin = 'https://cobot.test'
    const invite = 'a'.repeat(43)
    const html = '<img src="https://invalid.test/tracker" onerror="alert(1)">'
    page.on('pageerror', e => errors.push(e.message))
    await page.route('**/*', async route => {
      const request = route.request()
      const path = request.url().slice(origin.length)
      const file = { '/': ['index.html', 'text/html'], '/app.js': ['app.js', 'text/javascript'], '/app.css': ['app.css', 'text/css'],
        '/manifest.webmanifest': ['manifest.webmanifest', 'application/manifest+json'], '/icon.png': ['icon.png', 'image/png'] }[path]
      if (path === '/app.css') await new Promise(resolve => setTimeout(resolve, 280))
      if (file) return route.fulfill({
        headers: { 'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; manifest-src 'self'" },
        contentType: file[1], body: readFileSync(new URL('../' + bundle + file[0], import.meta.url)),
      })
      if (!request.url().startsWith(origin + '/mobile/v1/')) {
        errors.push(request.url())
        return route.abort()
      }
      const action = path.slice('/mobile/v1/'.length)
      const body = request.postDataJSON()
      calls.push({ action, body, csrf: request.headers()['x-cobot-csrf'] })
      const expiresAt = Date.now() + 60000
      if (action === 'pair/start') return route.fulfill({ json: { expiresAt, claim: 'claim', code: '001234' } })
      if (action === 'pair/finish') return approved
        ? route.fulfill({ json: { csrf: 'token', expiresAt, role } })
        : route.fulfill({ status: 202, json: { retryAfter: 0.1 } })
      if (action === 'view' && offline) return route.abort()
      if (action === 'view' && revoked) return route.fulfill({ status: 401, json: { code: 'unauthorized', id: 'opaque' } })
      if (action === 'view' && role === 'control' && body.wait) {
        held.resolve()
        await finish.promise
      }
      if (action === 'view') return route.fulfill({ json: body.cursor
        ? { cursor: 'next', append: body.cursor === 'first' ? '增量' : '', role, expiresAt }
        : { cursor: 'first', role, expiresAt, stats, avatar, messages: [{ role: 'assistant', text: html }], draft: '草稿',
          running: true, replyId: 'opaque', tasks: [{ id: 't', title: 'A', status: 'running', cancellable: true }] } })
      if (action === 'send') return route.abort()
      if (action === 'result') return route.fulfill({ json: { status: 'accepted' } })
      return route.abort()
    })
    const visibility = async hidden => page.evaluate(hidden => {
      Object.defineProperty(document, 'hidden', { value: hidden, configurable: true })
      document.dispatchEvent(new Event('visibilitychange'))
    }, hidden)
    const checkAvatar = async () => {
      await page.locator('#history').getByText(avatar.name, { exact: true }).first().waitFor()
      await page.waitForFunction(uri => Array.from(document.querySelectorAll('#history img'))
        .some(img => img.src === uri && img.naturalWidth > 0), avatar.uri)
    }
    const openTask = async () => {
      assert.ok(await page.isHidden('#list') && await page.isHidden('#taskCenter'))
      await page.click('#tasks')
      await page.locator('#taskCenter').waitFor()
      await page.locator('#list').getByText('执行中', { exact: true }).waitFor()
      await page.locator('#list').getByText('A', { exact: true }).click()
      await page.getByText('任务详情', { exact: true }).waitFor()
    }
    const returnToChat = async () => {
      await page.click('#back')
      await page.locator('#list').getByText('A', { exact: true }).waitFor()
      await page.click('#back')
      await page.locator('#taskCenter').waitFor({ state: 'hidden' })
      await page.locator('#chat[aria-selected=true]').waitFor()
      assert.ok(await page.getByText('A', { exact: true }).isHidden())
    }
    await page.goto(origin + '/#invite=' + invite)
    assert.equal(page.url(), origin + '/')
    await page.locator('#pair img[src="/icon.png"]').evaluate(img => img.decode())
    await visibility(true)
    await visibility(false)
    assert.deepEqual(calls, [])
    await page.click('#connect')
    await page.getByText('001234').waitFor()
    assert.deepEqual(calls[0], { action: 'pair/start', body: { invite }, csrf: undefined })
    assert.ok(calls.every(call => call.action.startsWith('pair/')))
    approved = true
    await page.locator('#chat[aria-selected=true]').waitFor()
    await page.getByText('草稿增量').waitFor()
    assert.equal(await page.textContent('#lastReply'), html)
    assert.equal(await page.locator('img').count(), 0)
    assert.ok(await page.isHidden('#compose') && await page.isHidden('#stop'))
    assert.equal(await page.evaluate(() => document.body.scrollWidth <= window.innerWidth), true)
    assert.deepEqual(await page.locator('#tabBar [role="tab"]').evaluateAll(tabs => tabs.map(t => t.id)),
      ['chat', 'workspaces', 'usage'])
    const tab = await page.locator('#chat').boundingBox()
    assert.ok(tab.height >= 44 && tab.height <= 50, 'Keep controls compact without shrinking their tap area')
    const bar = await page.locator('#tabBar').boundingBox()
    assert.ok(bar.x >= 10 && bar.height <= 52 && bar.y + bar.height >= page.viewportSize().height - 10)
    assert.ok(await page.locator('#tabBar').evaluate(el => parseFloat(getComputedStyle(el).borderRadius) >= 24))
    const tasks = await page.locator('#tasks').boundingBox()
    assert.ok(tasks.x > page.viewportSize().width / 2 && tasks.y < 80)
    assert.ok(await page.isHidden('#pendingCount'), 'Running tasks alone do not require attention')
    await page.click('#usage')
    await page.getByText('未共享', { exact: true }).waitFor()
    await page.click('#workspaces')
    await page.getByText('未共享', { exact: true }).waitFor()
    await page.click('#chat')
    await openTask()
    assert.ok(await page.isHidden('#cancelTask'))
    await returnToChat()
    // A suspended phone can return via pageshow alone while Wi-Fi is still
    // reconnecting. Recovery is an authenticated read, never user activity.
    const claims = calls.filter(c => c.action.startsWith('pair/')).length
    await page.evaluate(() => window.dispatchEvent(new Event('pagehide')))
    assert.equal(await page.textContent('#root'), '')
    offline = true
    await page.evaluate(() => window.dispatchEvent(new Event('pageshow')))
    await page.getByText('暂时无法连接，正在重试…').waitFor()
    assert.ok(await page.isHidden('#scan') && await page.isHidden('#session'))
    offline = false
    const reads = await page.evaluate(() => {
      const original = window.fetch
      const requests = []
      window.fetch = (url, options) => {
        requests.push([url, JSON.parse(options.body)])
        return original.call(window, url, options)
      }
      try {
        window.dispatchEvent(new Event('online'))
        window.dispatchEvent(new Event('online'))
      } finally {
        window.fetch = original
      }
      return requests
    })
    assert.deepEqual(reads, [['/mobile/v1/view', {}]])
    await page.locator('#lastReply').waitFor()
    assert.equal(await page.textContent('#lastReply'), html)
    // Let WebKit report the real hidden state during navigation.
    await page.evaluate(() => { delete document.hidden })
    await page.reload()
    await page.locator('#lastReply').waitFor()
    assert.equal(calls.filter(c => c.action.startsWith('pair/')).length, claims)
    assert.ok(await page.isHidden('#compose'))
    await visibility(true)
    assert.equal(await page.locator('#root').textContent(), '')
    const at = calls.length
    role = 'control'
    avatar = { name: '小墨', uri: 'data:image/png;base64,' +
      readFileSync(new URL('../avatars/inkdot/portrait/idle.png', import.meta.url)).toString('base64') }
    stats = { workspaces: 3, days: Array.from({ length: 7 }, (_, i) =>
      ({ date: '2026-12-' + (10 + i), input: 1000, output: 240, reports: 1 })) }
    await visibility(false)
    await checkAvatar()
    // The tab bar gives the keyboard room, and the input grows and shrinks
    // with the text. Visiting a task must not clear or submit the draft.
    const input = page.locator('#input')
    await input.fill('hello')
    await page.locator('#tabBar').waitFor({ state: 'hidden' })
    const single = (await input.boundingBox()).height
    await input.fill('第一行\n第二行\n第三行')
    await page.waitForFunction(height => document.querySelector('#input').getBoundingClientRect().height > height, single)
    // Standalone WebKit can move just the visual viewport above the keyboard.
    // The history must scroll to fit without stealing input focus.
    await page.evaluate(() => {
      Object.defineProperty(visualViewport, 'height', { value: 365, configurable: true })
      Object.defineProperty(visualViewport, 'offsetTop', { value: 28, configurable: true })
      visualViewport.dispatchEvent(new Event('resize'))
    })
    await page.waitForFunction(() => document.querySelector('#root').hasAttribute('data-keyboard'))
    await input.fill('第一行\n第二行\n第三行\n第四行\n第五行\n第六行')
    await page.waitForFunction(() => document.querySelector('#input').scrollHeight > document.querySelector('#input').clientHeight)
    const compose = await page.locator('#compose').boundingBox()
    assert.ok(compose.y + compose.height <= 394 && compose.y > 180)
    assert.ok(await input.evaluate(el => el === document.activeElement))
    assert.ok(await page.isHidden('#tabBar'))
    await page.evaluate(() => {
      delete visualViewport.height
      delete visualViewport.offsetTop
      visualViewport.dispatchEvent(new Event('resize'))
    })
    await input.fill('hello')
    await page.waitForFunction(height => document.querySelector('#input').getBoundingClientRect().height <= height, single)
    await input.blur()
    await page.locator('#tabBar').waitFor()
    await openTask()
    await page.locator('#cancelTask').waitFor()
    await returnToChat()
    assert.equal(await input.inputValue(), 'hello')
    assert.ok(!calls.some(c => c.action === 'send'))
    await page.click('#workspaces')
    await page.getByText('3', { exact: true }).waitFor()
    await page.click('#usage')
    await page.getByText('今日 Token 用量', { exact: true }).waitFor()
    assert.equal(await page.textContent('#usageTotal'), '1,240')
    await page.getByText('近 7 天', { exact: true }).click()
    assert.equal(await page.textContent('#usageTotal'), '8,680')
    await page.click('#chat')
    assert.equal(calls[at].action, 'view')
    assert.deepEqual(calls[at].body, {})
    await page.fill('#input', 'hello')
    // A public proxy can retain a cancelled upstream request. Do not start
    // another view while this one is waiting, even on a manual refresh.
    await held.promise
    const count = calls.filter(c => c.action === 'view').length
    await page.click('#device')
    await page.click('#refresh')
    await page.locator('#back').waitFor({ state: 'hidden' })
    assert.equal(await page.inputValue('#input'), 'hello')
    await page.click('#send')
    await page.click('#lookup')
    await page.getByText('已受理').waitFor()
    const sends = calls.filter(c => c.action === 'send')
    assert.equal(sends.length, 1)
    assert.equal(sends[0].body.context, undefined)
    assert.equal(calls.find(c => c.action === 'result').body.requestId, sends[0].body.requestId)
    assert.equal(calls.filter(c => c.action === 'view').length, count)
    role = 'view'
    avatar = { name: '小蓝', uri: 'data:image/webp;base64,' +
      readFileSync(new URL('../avatars/whale-girl/portrait/idle.webp', import.meta.url)).toString('base64') }
    finish.resolve()
    await page.locator('#compose').waitFor({ state: 'hidden' })
    await checkAvatar()
    assert.ok(await page.isHidden('#stop'))
    await openTask()
    assert.ok(await page.isHidden('#cancelTask'))
    await returnToChat()
    assert.ok(calls.every(c => c.action.startsWith('pair/') || c.csrf === 'token'))
    assert.deepEqual(await page.evaluate(() => [Object.values(sessionStorage), Object.values(localStorage)]), [['token'], []])
    revoked = true
    await page.getByText('连接已失效').waitFor()
    assert.equal(await page.locator('#session').count(), 0)
    assert.equal(await page.evaluate(() => sessionStorage.length), 0)
    assert.deepEqual(await page.evaluate(() => window.violations), [])
    assert.deepEqual(errors, [])
  })
}

test('desktop scopes each phone to selected rows, clearing incompatible grants when switching modes', () => {
  const { data, render, writes, rpc } = desktop('zh')
  const project = 'a'.repeat(64), other = 'b'.repeat(64), session = 'c'.repeat(64)
  const pending = { id: 'new', createdAt: Date.now(), expiresAt: Date.now() + 60000 }
  data.relay = { state: 'ready', devices: [], pending, identity: { fingerprint: '1234567890abcdef' } }
  data.trustAvailable = true
  rpc.choices = key => key ? { sessions: [{ id: session, title: 'Only this conversation' }] }
    : { projects: [{ id: project, name: 'First' }, { id: other, name: 'Other' }] }
  const enable = (key, checked = true) => render()[key].onChange({ target: { checked } })
  render().code.onChange({ target: { value: '123456' } })
  assert.equal(render().remember.checked, false)
  enable('remember')
  enable('control')
  enable('fullAccess')
  enable('shareStats')
  assert.equal(render().cancelTask, undefined)
  render().limitedScope.onClick()
  assert.ok(render().approveView.disabled)
  assert.ok(!render().shareStats && !render().control && !render().fullAccess)
  enable('project-' + project)
  enable('shareSessions')
  assert.ok(render().approveView.disabled)
  enable('session-' + session)
  assert.equal(render().approveView.disabled, false)
  enable('sendSession')
  assert.equal(render().fullAccess.checked, false)
  render().approveControl.onClick()
  assert.deepEqual(writes.pop(), { kind: 'relay', op: 'approve', role: 'control', remember: true,
    id: pending.id, code: '123456', idleMinutes: 15, shareWorkspaces: true, shareSessions: true,
    scopes: { projects: [project], sessions: [session], sendSession: true, fullAccess: false,
      cobot: false, sendCoBot: false, cancelTask: false, cancelReply: false } })
  enable('project-' + project, false)
  assert.equal(render().approveControl.disabled, true)
  render().globalScope.onClick()
  assert.equal(render().control.checked, false)
  assert.equal(render().shareStats.checked, false)
  assert.equal(render().shareWorkspaces.checked, false)
})

test('trusted device needs matching relay and fresh consent, can be forgotten while disconnected', () => {
  const { data, render, writes } = desktop('en')
  const url = 'wss://relay.example.org/v1/link'
  data.relay = { state: 'off', devices: [] }
  data.configuredRelayUrl = url
  data.trusted = [{ id: 'device', url, fingerprint: '1234567890abcdef', lastSeen: Date.now(), expiresAt: Date.now() + 3600000 }]
  render()['mode-relay'].onClick()
  const consent = () => render().relayConsent.onChange({ target: { checked: true } })
  consent()
  render().trustedId.onChange({ target: { value: 'device' } })
  assert.ok(render().startRelay.disabled)
  consent()
  render().startRelay.onClick()
  assert.equal(writes.pop().trustedId, 'device')
  render().forget.onClick()
  assert.equal(writes.length, 0)
  render().confirmForget.onClick()
  assert.deepEqual(writes.pop(), { kind: 'relay', op: 'forget', id: 'device' })
  data.relay = { state: 'ready', devices: [], identity: data.trusted[0], origin: url }
  assert.ok(!render().invite)
  assert.match(render().content, /Waiting for 1234567890abcdef/)
})

test('desktop device alert contains no device details and never requests notification permission', t => {
  const { data, render } = desktop('zh')
  const original = Object.getOwnPropertyDescriptor(globalThis, 'window')
  t.after(() => {
    if (original) Object.defineProperty(globalThis, 'window', original)
    else delete globalThis.window
  })
  const notices = []
  class Notification {
    static permission = 'default'
    constructor(title, options) { notices.push({ title, ...options }) }
  }
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { Notification, dshDesktop: {} } })
  data.lan = { state: 'ready', devices: [], pending: { id: 'private-ticket', createdAt: Date.now(), expiresAt: Date.now() + 60000 } }
  assert.match(render(true).content, /等待核对手机/)
  assert.equal(notices.length, 0)
  Notification.permission = 'granted'
  render(true)
  assert.equal(notices.length, 1)
  assert.match(notices[0].body, /请求访问/)
  assert.doesNotMatch(JSON.stringify(notices), /private-ticket|192\.168|GitHub/)
})

for (const [engine, executablePath] of [[webkit, webkit.executablePath()], [chromium, chrome]]) {
  test(engine.name() + ' opens a scoped phone in workspaces, allows only the selected DSH reply and hides global controls', {
    timeout: 25000, skip: !existsSync(executablePath) && 'Install browser to run this check',
  }, async t => {
    const browser = await engine.launch({ executablePath, headless: true })
    t.after(() => browser.close())
    const page = await browser.newPage({ viewport: { width: 375, height: 760 }, isMobile: true, locale: 'zh-CN' })
    page.setDefaultTimeout(5500)
    const origin = 'https://cobot.test', writes = [], errors = []
    const workspaceId = 'authorized-project', sessionId = 'authorized-session'
    const permissions = { cobot: false, sendCoBot: false, sendSession: true, cancelTask: false, cancelReply: false }
    const expiresAt = Date.now() + 120000
    page.on('pageerror', e => errors.push(e.message))
    await page.route('**/*', async route => {
      const request = route.request()
      const { origin: target, pathname: path } = new URL(request.url())
      if (target !== origin) return route.abort()
      const file = { '/': ['index.html', 'text/html'], '/app.css': ['app.css', 'text/css'],
        '/app.js': ['app.js', 'text/javascript'], '/icon.png': ['icon.png', 'image/png'],
        '/manifest.webmanifest': ['manifest.webmanifest', 'application/manifest+json'] }[path]
      if (file) return route.fulfill({ contentType: file[1], body: readFileSync(new URL('../' + bundle + file[0], import.meta.url)) })
      const action = path.split('/').at(-1)
      const ok = json => route.fulfill({ json })
      if (action === 'start') return ok({ code: '112233', expiresAt, claim: 'claim' })
      if (action === 'finish') return ok({ csrf: 'token', expiresAt, role: 'control' })
      if (action === 'view') {
        if (request.postDataJSON().wait) await new Promise(resolve => setTimeout(resolve, 250))
        return ok({ cursor: 'scope', role: 'control', expiresAt, permissions, workspaces: [{ id: workspaceId, name: 'Project A' }],
          sessionsEnabled: true, messages: [], running: false, draft: '', tasks: [] })
      }
      if (action === 'sessions') return ok({ sessions: [{ id: sessionId, title: 'Shared DSH', running: false }] })
      if (action === 'session') return ok({ title: 'Shared DSH', running: false, writable: true,
        messages: [{ role: 'assistant', text: 'Allowed content' }] })
      writes.push([action, request.postDataJSON()])
      return ok({ status: 'accepted' })
    })
    await page.goto(origin + '/#invite=' + 'a'.repeat(43))
    await page.click('#connect')
    await page.getByText('仅显示电脑为此设备选择的内容').waitFor()
    assert.equal(await page.locator('#tabBar,#openWorkspace,#chat,#usage,#input').count(), 0)
    await page.click('#openDshSessions')
    await page.click('#dshSession-0')
    await page.getByText('Allowed content').waitFor()
    await page.fill('#input', 'Reply to A')
    await page.click('#send')
    await page.getByText('已发送到原会话').waitFor()
    assert.equal(writes.length, 1)
    assert.equal(writes[0][0], 'sendSession')
    assert.equal(writes[0][1].sessionId, sessionId)
    assert.equal(writes[0][1].workspaceId, workspaceId)
    await page.click('#dshBack')
    assert.equal(await page.getByText('CoBot 对话').count(), 0)
    assert.deepEqual(errors, [])
  })
}
