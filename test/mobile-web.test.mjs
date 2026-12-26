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
    'mobile/src/LiveSheet.tsx', 'mobile/src/LiveThreads.ts', 'mobile/src/LiveUsage.tsx',
    'mobile/src/LiveTasks.tsx', 'mobile/src/LiveProfile.tsx', 'mobile/src/LiveCreate.tsx'])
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
  const t = (key, args) => dict[key].replace(/\{(\w+)\}/g, (_, name) => args[name])
  const data = {
    addresses: ['192.168.10.41'], tunnelSupported: true,
    binding: { control: true, workspaces: 2, apps: ['GitHub'] }, audit: [],
    lan: { state: 'off', devices: [] }, tunnel: { state: 'off', devices: [] },
  }
  let slot, controls, effects
  const slots = new Map(), writes = [], visits = []
  const rpc = { busy: false, answer: undefined }
  function call(method, args) {
    assert.equal(method, 'mobile')
    writes.push(args)
    return rpc.answer
  }
  const mobile = createMobile({
    relayURL,
    call,
    openHub: (...args) => visits.push(args),
    date: at => new Date(at).toISOString(),
    React: {
      useState(value) {
        const i = slot.name + slot.index++
        if (!slots.has(i)) slots.set(i, value)
        return [slots.get(i), next => slots.set(i, next)]
      },
      useRef() { return this.useState({})[0] },
      useSyncExternalStore: (_, snapshot) => snapshot(),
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
      if (type === 'option') (controls.options ??= []).push(props.value)
      if (type === 'dl') controls.details = children.join(' ')
      return children.flat(Infinity).filter(Boolean).join(' ')
    },
    t,
    useView(method, input) {
      assert.equal(method, 'mobile')
      if (input.op === 'choices') return { data: { choices: rpc.choices(input.project) } }
      assert.equal(input.op, 'status')
      return { data }
    },
    useAction: () => ({ busy: rpc.busy,
      run: (method, args) => typeof method === 'function' ? method() : call(method, args) }),
  })
  function render(header = false) {
    effects = []
    controls = {}
    const content = header ? mobile.Monitor() : mobile.Settings()
    for (const effect of effects) effect()
    if (header) {
      assert.equal(content, null)
      mobile.Status()
    }
    return { content, ...controls }
  }
  return { data, render, writes, rpc, visits, label: (key, args) => t('mobile.' + key, args) }
}

test('connection modes isolate forms without hiding other devices or approvals', () => {
  const { data, render, writes, label } = desktop('zh')
  data.relay = { state: 'off', devices: [] }
  const first = render()
  assert.ok(first['mode-lan']['aria-pressed'])
  assert.ok(first.startLan && !first.startTunnel && !first.startRelay)
  first['mode-relay'].onClick()
  const id = '1234abcd-private'
  data.lan = { state: 'ready', devices: [{ id, lastActive: Date.now(), role: 'view',
    shareStats: true, shareWorkspaces: true, shareSessions: true }] }
  data.tunnel = { state: 'ready', devices: [], pending: { id: 'new', createdAt: Date.now(), expiresAt: Date.now() + 60000 } }
  const current = render()
  assert.ok(current['mode-relay']['aria-pressed'])
  assert.ok(current.startRelay && current.approveView && current.revoke && current.stopAll)
  assert.ok(current.content.includes(label('pending')))
  assert.ok(current.content.includes(id.slice(0, 8)) && !current.content.includes(id))
  assert.equal(current.permissions['aria-expanded'], false)
  assert.ok(current.permissions['aria-label'].includes(label('view')))
  assert.equal(current.details, undefined)
  current.permissions.onClick()
  const expanded = render()
  assert.equal(expanded.permissions['aria-expanded'], true)
  for (const key of ['cobotData', 'workspacesTag', 'sessionsTag', 'statsTag', 'view'])
    assert.ok(expanded.details.includes(label(key)), key)
  expanded.permissions.onClick()
  assert.equal(render().details, undefined)
  current.revoke.onClick()
  assert.deepEqual(writes, [{ op: 'revoke', kind: 'lan', id }])
  data.lan = { state: 'error', devices: [], error: 'lan_port_busy' }
  current['mode-lan'].onClick()
  assert.ok(render().content.includes(label('lan_port_busy')))
})

test('desktop device details reflect individual grants, including DSH sending and full access', () => {
  const { data, render, writes, label } = desktop('en')
  const scopes = { cobot: true, crew: true, sendCoBot: true, sendSession: false, cancelReply: true, cancelTask: false }
  const device = { id: 'a1b2c3d4-full', role: 'control', lastActive: Date.now(), shareWorkspaces: true,
    shareSessions: true, scopes }
  data.tunnel = { state: 'ready', devices: [device] }
  const row = render().permissions
  assert.ok(row['aria-label'].includes(label('messaging')))
  assert.ok(!row.className)
  row.onClick()
  const { details } = render()
  for (const key of ['sessionsTag', 'sendCoBot', 'teamActions', 'cancelReply'])
    assert.ok(details.includes(label(key)), key)
  for (const key of ['sendSession', 'cancelTask', 'fullAccessHelp'])
    assert.ok(!details.includes(label(key)), key)
  device.scopes = { cobot: false, projects: 2, sessions: 3, sendSession: true, fullAccess: true }
  const limited = render()
  assert.ok(limited.details.includes(label('selection', { projects: 2, sessions: 3 })))
  assert.ok(!limited.details.includes(label('cobotData')) && !limited.details.includes(label('sendCoBot')))
  for (const key of ['sendSession', 'fullAccess', 'fullAccessHelp'])
    assert.ok(limited.details.includes(label(key)), key)
  limited.permissions.onClick()
  const collapsed = render()
  assert.equal(collapsed.details, undefined)
  assert.ok(collapsed.permissions['aria-label'].includes(label('includesFullAccess')))
  assert.equal(collapsed.permissions.className, 'mb-mobile-risk')
  collapsed.revoke.onClick()
  assert.deepEqual(writes, [{ op: 'revoke', kind: 'tunnel', id: device.id }])
})

test('desktop requires fresh public consent without a duration and approves only the pending phone', () => {
  const { data, render, writes, label } = desktop('zh')
  render()['mode-tunnel'].onClick()
  assert.ok(render().startTunnel.disabled)
  render().consent.onChange({ target: { checked: true } })
  assert.ok(!render().startTunnel.disabled)
  assert.equal(render().minutes, undefined)
  assert.ok(render().content.includes(label('disclosure')))
  render().startTunnel.onClick()
  assert.ok(render().startTunnel.disabled)
  assert.deepEqual(writes.pop(), { op: 'start', kind: 'tunnel', confirmed: true })

  const now = Date.now()
  data.tunnel = { state: 'ready', devices: [], expiresAt: now + 60000,
    pending: { id: 'phone', createdAt: now, expiresAt: now + 30000, approved: false } }
  assert.ok(render().content.includes(label('pending')))
  assert.ok(render().approveView.disabled)
  render().code.onChange({ target: { value: '001234' } })
  const initial = render()
  assert.equal(initial.preset.value, 'view')
  assert.deepEqual(initial.options, ['view', 'chat', 'team', 'custom'])
  assert.ok(!initial.range && !initial.shareWorkspaces && !initial.control && !initial.idle)
  initial.approveView.onClick()
  assert.deepEqual(writes.pop(), { op: 'approve', kind: 'tunnel', id: 'phone', code: '001234', role: 'view' })
  data.tunnel.pending.expiresAt = now - 1
  assert.ok(render().approveView.disabled)
  render().approveView.onClick()
  assert.deepEqual(writes, [])
  render().stopAll.onClick()
  assert.deepEqual(writes.pop(), { op: 'stopAll' })
})

test('desktop presets replace grants and only custom carries the selected permissions forward', () => {
  const { data, render, writes, label } = desktop('en')
  data.lan = { state: 'ready', devices: [], pending: { id: 'phone', createdAt: Date.now(), expiresAt: Date.now() + 60000 } }
  const approve = { op: 'approve', kind: 'lan', id: 'phone', code: '001234' }
  const scopes = { cobot: true, sendCoBot: true, sendSession: false, cancelReply: false, cancelTask: false, fullAccess: false }
  const chat = { ...approve, role: 'control', scopes }
  const team = { ...chat, shareWorkspaces: true, scopes: { ...scopes, crew: true } }
  const choose = value => render().preset.onChange({ target: { value } })
  const enable = key => render()[key].onChange({ target: { checked: true } })
  render().code.onChange({ target: { value: approve.code } })
  choose('chat')
  assert.ok(render().content.includes(label('controlHelp')))
  render().approveControl.onClick()
  assert.deepEqual(writes.pop(), chat)
  choose('team')
  assert.ok(render().content.includes(label('teamHelp', { count: data.binding.workspaces })))
  render().approveControl.onClick()
  assert.deepEqual(writes.pop(), team)
  choose('custom')
  for (const key of ['control', 'shareWorkspaces', 'crew']) assert.equal(render()[key].checked, true)
  for (const key of ['shareStats', 'shareSessions', 'cancelTask', 'cancelReply', 'fullAccess'])
    assert.equal(render()[key].checked, false)
  for (const key of ['shareStats', 'shareSessions', 'sendSession', 'cancelTask', 'cancelReply', 'fullAccess']) enable(key)
  render().approveControl.onClick()
  assert.deepEqual(writes.pop(), { ...team, shareStats: true, shareSessions: true,
    scopes: { ...team.scopes, sendSession: true, cancelTask: true, cancelReply: true, fullAccess: true } })
  choose('chat')
  render().approveControl.onClick()
  assert.deepEqual(writes.pop(), chat)
  choose('view')
  render().approveView.onClick()
  assert.deepEqual(writes.pop(), { ...approve, role: 'view' })
  choose('custom')
  assert.equal(render().control.checked, false)
  assert.equal(render().shareWorkspaces.checked, false)
  assert.equal(render().fullAccess, undefined)
})

test('desktop read-only binding rejects sending presets and allows custom read grants', () => {
  const { data, render, writes } = desktop('en')
  data.lan = { state: 'ready', devices: [], pending: { id: 'phone', createdAt: Date.now(), expiresAt: Date.now() + 60000 } }
  const view = { op: 'approve', kind: 'lan', id: 'phone', code: '001234', role: 'view' }
  const choose = value => render().preset.onChange({ target: { value } })
  render().code.onChange({ target: { value: view.code } })
  choose('team')
  data.binding.control = false
  assert.deepEqual(render().options, ['view', 'custom'])
  for (const mode of ['chat', 'team']) {
    choose(mode)
    assert.equal(render().preset.value, 'view')
    assert.equal(render().approveControl, undefined)
  }
  render().approveView.onClick()
  assert.deepEqual(writes.pop(), view)
  data.binding.control = true
  assert.equal(render().preset.value, 'view')
  assert.ok(!render().approveControl)
  data.binding.control = false
  choose('custom')
  render().shareWorkspaces.onChange({ target: { checked: true } })
  render().shareSessions.onChange({ target: { checked: true } })
  for (const key of ['control', 'sendSession', 'cancelReply', 'cancelTask']) assert.ok(render()[key].disabled)
  assert.equal(render().fullAccess, undefined)
  render().approveView.onClick()
  assert.deepEqual(writes.pop(), { ...view, shareWorkspaces: true, shareSessions: true })
})

test('desktop custom sharing keeps CoBot and DSH writes independent and clears dependent grants', () => {
  const { data, render, writes, label } = desktop('zh')
  data.tunnel = { state: 'ready', devices: [], pending: { id: 'phone', createdAt: Date.now(), expiresAt: Date.now() + 60000 } }
  const view = { op: 'approve', kind: 'tunnel', id: 'phone', code: '001234', role: 'view' }
  const scopes = { cobot: true, sendCoBot: false, sendSession: false, cancelReply: false, cancelTask: false, fullAccess: false }
  const chat = { ...view, role: 'control', scopes: { ...scopes, sendCoBot: true } }
  const toggle = (key, checked = true) => render()[key].onChange({ target: { checked } })
  render().code.onChange({ target: { value: view.code } })
  render().preset.onChange({ target: { value: 'custom' } })
  assert.equal(render().shareStats.checked, false)
  assert.equal(render().shareWorkspaces.checked, false)
  assert.equal(render().range.value, 'global')
  assert.equal(render().crew, undefined)
  assert.equal(render().shareSessions, undefined)
  render().approveView.onClick()
  assert.deepEqual(writes.pop(), view)
  for (const key of ['cancelReply', 'cancelTask']) {
    toggle(key)
    assert.equal(render().fullAccess, undefined)
    render().approveControl.onClick()
    assert.deepEqual(writes.pop(), { ...view, role: 'control', scopes: { ...scopes, [key]: true } })
    toggle(key, false)
  }
  toggle('shareStats')
  render().approveView.onClick()
  assert.deepEqual(writes.pop(), { ...view, shareStats: true })
  toggle('shareStats', false)
  toggle('shareWorkspaces')
  assert.ok(render().content.includes(label('scope', { count: data.binding.workspaces })))
  assert.ok(render().content.includes(data.binding.apps[0]))
  render().approveView.onClick()
  assert.deepEqual(writes.pop(), { ...view, shareWorkspaces: true })
  assert.equal(render().crew.disabled, false)
  toggle('crew')
  render().approveView.onClick()
  assert.deepEqual(writes.pop(), { ...view, shareWorkspaces: true, scopes: { ...scopes, crew: true } })
  toggle('crew', false)
  assert.equal(render().shareSessions.disabled, false)
  toggle('shareSessions')
  assert.ok(render().content.includes(label('sessionsView')))
  render().approveView.onClick()
  assert.deepEqual(writes.pop(), { ...view, shareWorkspaces: true, shareSessions: true })
  toggle('control')
  assert.ok(render().content.includes(label('sessionsView')))
  assert.ok(!render().content.includes(label('sessionsControl')))
  assert.equal(render().sendSession.checked, false)
  render().approveControl.onClick()
  assert.deepEqual(writes.pop(), { ...chat, shareWorkspaces: true, shareSessions: true })
  toggle('crew')
  render().approveControl.onClick()
  assert.deepEqual(writes.pop().scopes, { ...chat.scopes, crew: true })
  toggle('sendSession')
  assert.ok(render().content.includes(label('sessionsControl')))
  toggle('fullAccess')
  toggle('shareWorkspaces', false)
  assert.equal(render().crew, undefined)
  assert.equal(render().shareSessions, undefined)
  assert.equal(render().sendSession, undefined)
  assert.equal(render().fullAccess.checked, false)
  toggle('shareWorkspaces')
  assert.equal(render().crew.checked, false)
  assert.equal(render().shareSessions.checked, false)
  toggle('shareWorkspaces', false)
  assert.ok(render().content.includes(label('controlHelp')))
  assert.equal(render().idle, undefined)
  render().approveControl.onClick()
  assert.deepEqual(writes.pop(), chat)
  data.binding.control = false
  assert.ok(render().control.disabled && !render().approveControl)
  render().approveView.onClick()
  assert.deepEqual(writes.pop(), view)
  data.binding.control = true
  assert.equal(render().control.checked, false)
  assert.ok(!render().approveControl)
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
  assert.equal(render().relayMinutes, undefined)
  assert.ok(!render().startRelay.disabled)
  await render().startRelay.onClick()
  assert.deepEqual(writes, [{ op: 'start', kind: 'relay', url, token, confirmed: true }])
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
  assert.equal(render().relayMinutes, undefined)
  render().startRelay.onClick()
  assert.deepEqual(writes, [{ op: 'start', kind: 'relay', url: data.configuredRelayUrl,
    configured: true, confirmed: true }])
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
  assert.deepEqual(writes, [{ op: 'start', kind: 'relay', url, token, confirmed: true }])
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
    data.relay = { state: 'error', devices: [], expiresAt: Date.now() + 3600000 }
    render()['mode-relay'].onClick()
    for (const [error, message] of [
      ['relay_network', /重试后|after retrying/], ['relay_certificate', /证书|certificate/],
      ['relay_connect', /其他电脑|another connected desktop/],
    ]) {
      data.relay.error = error
      const view = render()
      assert.match(view.content, message)
      assert.doesNotMatch(view.content, /剩余 60 分钟|60 min left/)
      assert.ok(view.startRelay.disabled)
    }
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

test('new tunnel and relay connections automatically offer a single pairing QR after consent', async () => {
  for (const kind of ['tunnel', 'relay']) {
    const { data, render, rpc, writes } = desktop('zh')
    data.relay = { state: 'off', devices: [] }
    data.configuredRelayUrl = 'wss://relay.example.org/v1/link'
    render()['mode-' + kind].onClick()
    render()[kind === 'relay' ? 'relayConsent' : 'consent'].onChange({ target: { checked: true } })
    rpc.answer = { [kind]: { state: 'starting', instanceId: 'connection', devices: [] } }
    await render()[kind === 'relay' ? 'startRelay' : 'startTunnel'].onClick()
    data[kind] = rpc.answer[kind]
    render()
    data[kind].state = 'ready'
    rpc.answer = { [kind]: { inviteUntil: Date.now() + 90000 }, qr: 'code' }
    render()
    render()
    assert.deepEqual(writes.slice(1), [{ op: 'invite', kind, ifEmpty: 'connection' }])
  }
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
  test(engine.name() + ' pairs into the inbox, syncs portraits, hides on background and looks up an interrupted submission', {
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
      assert.ok(await page.isHidden('#taskSources') && await page.isHidden('#tabBar'))
      await page.click('#tasks')
      await page.locator('#taskSources').waitFor()
      await page.locator('#lane-1').getByText('进行中', { exact: true }).waitFor()
      await page.locator('#task-0').getByText('A', { exact: true }).click()
      await page.getByText('任务详情', { exact: true }).waitFor()
    }
    const returnToChat = async () => {
      await page.click('#taskBack')
      await page.locator('#task-0').getByText('A', { exact: true }).waitFor()
      await page.click('#back')
      await page.locator('#history').waitFor()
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
    await page.locator('#primaryChat').waitFor()
    assert.ok(await page.isHidden('#device') && await page.isHidden('#create'))
    assert.equal(await page.evaluate(() => document.body.scrollWidth <= window.innerWidth), true)
    assert.deepEqual(await page.locator('#tabBar [role="tab"]').evaluateAll(tabs => tabs.map(t => t.id)),
      ['chat', 'tasks', 'workspaces', 'mine'])
    const tab = await page.locator('#chat').boundingBox()
    assert.ok(tab.height >= 44 && tab.height <= 60, 'Keep controls compact without shrinking their tap area')
    const bar = await page.locator('#tabBar').boundingBox()
    assert.ok(bar.x === 0 && bar.height <= 68 && bar.y + bar.height >= page.viewportSize().height - 10)
    const tasks = await page.locator('#tasks').boundingBox()
    assert.ok(tasks.x > tab.x && tasks.y === tab.y)
    assert.ok(await page.isHidden('#pendingCount'), 'Running tasks alone do not require attention')
    await page.click('#mine')
    await page.locator('#device').waitFor()
    await page.click('#usage')
    await page.getByText('未共享', { exact: true }).waitFor()
    await page.click('#back')
    await page.click('#workspaces')
    await page.getByText('未共享', { exact: true }).waitFor()
    await page.click('#chat')
    await page.click('#primaryChat')
    await page.getByText('草稿增量').waitFor()
    assert.equal(await page.textContent('#lastReply'), html)
    assert.equal(await page.locator('#history img').count(), 0)
    assert.ok(await page.isHidden('#compose') && await page.isHidden('#stop'))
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
    await page.click('#primaryChat')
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
    assert.ok(await page.isHidden('#tabBar'))
    await openTask()
    await page.locator('#cancelTask').waitFor()
    await returnToChat()
    assert.equal(await input.inputValue(), 'hello')
    assert.ok(!calls.some(c => c.action === 'send'))
    await page.click('#back')
    await page.click('#workspaces')
    await page.getByText('3', { exact: true }).waitFor()
    await page.click('#mine')
    await page.click('#usage')
    await page.getByText('今日 Token 用量', { exact: true }).waitFor()
    assert.equal(await page.textContent('#usageTotal'), '1,240')
    await page.getByText('近 7 天', { exact: true }).click()
    assert.equal(await page.textContent('#usageTotal'), '8,680')
    await page.getByText('10日', { exact: true }).click()
    assert.equal(await page.textContent('#usageTotal'), '1,240')
    await page.click('#back')
    assert.equal(calls[at].action, 'view')
    assert.deepEqual(calls[at].body, {})
    // A public proxy can retain a cancelled upstream request. Do not start
    // another view while this one is waiting, even on a manual refresh.
    await held.promise
    const count = calls.filter(c => c.action === 'view').length
    await page.click('#device')
    await page.click('#refresh')
    await page.locator('#closeSheet').waitFor({ state: 'hidden' })
    await page.click('#chat')
    await page.click('#primaryChat')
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
  render().preset.onChange({ target: { value: 'team' } })
  render().preset.onChange({ target: { value: 'custom' } })
  enable('fullAccess')
  enable('shareStats')
  assert.equal(render().cancelTask, undefined)
  assert.equal(render().cancelReply, undefined)
  render().range.onChange({ target: { value: 'limited' } })
  assert.ok(render().approveView.disabled)
  assert.ok(!render().shareStats && !render().control && !render().crew && !render().fullAccess)
  enable('project-' + project)
  render().approveView.onClick()
  assert.deepEqual(writes.pop(), { kind: 'relay', op: 'approve', role: 'view', remember: true,
    id: pending.id, code: '123456', shareWorkspaces: true,
    scopes: { projects: [project], cobot: false, sendCoBot: false, sendSession: false,
      cancelTask: false, cancelReply: false, fullAccess: false } })
  enable('shareSessions')
  assert.ok(render().approveView.disabled)
  enable('session-' + session)
  assert.equal(render().approveView.disabled, false)
  enable('sendSession')
  assert.equal(render().fullAccess.checked, false)
  render().approveControl.onClick()
  assert.deepEqual(writes.pop(), { kind: 'relay', op: 'approve', role: 'control', remember: true,
    id: pending.id, code: '123456', shareWorkspaces: true, shareSessions: true,
    scopes: { projects: [project], sessions: [session], sendSession: true, fullAccess: false,
      cobot: false, sendCoBot: false, cancelTask: false, cancelReply: false } })
  enable('project-' + project, false)
  assert.equal(render().approveControl.disabled, true)
  render().range.onChange({ target: { value: 'global' } })
  assert.equal(render().control.checked, false)
  assert.equal(render().shareStats.checked, false)
  assert.equal(render().shareWorkspaces.checked, false)
  assert.equal(render().sendSession, undefined)
  assert.equal(render().remember.checked, true)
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

test('chat header shows only active mobile access and prioritizes pending approvals', () => {
  const { data, render, visits } = desktop('zh')
  const status = () => render(true).status
  assert.equal(status(), undefined)
  data.relay = { state: 'ready', devices: [{ id: 'private-device' }] }
  assert.equal(status()['data-state'], 'connected')
  assert.match(status().title, /手机访问 · 1 台设备.*自建中继/)
  assert.doesNotMatch(status().title, /private-device/)
  status().onClick()
  data.tunnel = { state: 'ready', devices: [], pending: { id: 'pending' } }
  assert.equal(status()['data-state'], 'waiting')
  status().onClick()
  assert.deepEqual(visits, [['assistant', { tab: 'mobile', mode: 'relay' }], ['assistant', { tab: 'mobile', mode: 'tunnel' }]])
  data.tunnel = { state: 'off', devices: [] }
  data.relay = { state: 'off', devices: [] }
  assert.equal(status(), undefined)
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
  assert.match(render(true).status['aria-label'], /等待核对手机/)
  assert.equal(notices.length, 0)
  Notification.permission = 'granted'
  render(true)
  assert.equal(notices.length, 1)
  assert.match(notices[0].body, /请求访问/)
  assert.doesNotMatch(JSON.stringify(notices), /private-ticket|192\.168|GitHub/)
})

async function pairedPage(t, engine, executablePath, answer, reducedMotion) {
  const browser = await engine.launch({ executablePath, headless: true })
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport: { width: 375, height: 760 }, isMobile: true, locale: 'zh-CN', reducedMotion })
  page.setDefaultTimeout(5500)
  const origin = 'https://cobot.test', errors = []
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
    const body = request.postDataJSON()
    if (action === 'view' && body.wait) await new Promise(resolve => setTimeout(resolve, 250))
    return ok(answer(action, body, expiresAt))
  })
  await page.goto(origin + '/#invite=' + 'a'.repeat(43))
  await page.click('#connect')
  t.after(() => assert.deepEqual(errors, []))
  return page
}

for (const [engine, executablePath] of [[webkit, webkit.executablePath()], [chromium, chrome]]) {
  test(engine.name() + ' opens a scoped phone in workspaces, allows only the selected DSH reply and hides global controls', {
    timeout: 25000, skip: !existsSync(executablePath) && 'Install browser to run this check',
  }, async t => {
    const writes = []
    const workspaceId = 'authorized-project', sessionId = 'authorized-session'
    const permissions = { cobot: false, sendCoBot: false, sendSession: true, cancelTask: false, cancelReply: false }
    const page = await pairedPage(t, engine, executablePath, (action, body, expiresAt) => {
      if (action === 'view') {
        return { cursor: 'scope', role: 'control', expiresAt, permissions, workspaces: [{ id: workspaceId, name: 'Project A' }],
          sessionsEnabled: true, messages: [], running: false, draft: '', tasks: [] }
      }
      if (action === 'sessions') return { sessions: [{ id: sessionId, title: 'Shared DSH', running: false }] }
      if (action === 'session') return { title: 'Shared DSH', running: false, writable: true,
        messages: [{ role: 'assistant', text: 'Allowed content' }] }
      writes.push([action, body])
      return { status: 'accepted' }
    })
    await page.getByText('仅显示电脑为此设备选择的内容').waitFor()
    assert.equal(await page.locator('#tabBar,#openWorkspace,#chat,#usage,#input').count(), 0)
    assert.equal(await page.locator('#dshSessions').count(), 0)
    await page.click('#workspace-0')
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
  })

  test(engine.name() + ' follows an aggregate task to its bot and creates a new bot and group in the same inbox', {
    timeout: 25000, skip: !existsSync(executablePath) && 'Install browser to run this check',
  }, async t => {
    const workspaces = [{ id: 'shared-project', name: 'Atlas' }]
    const rooms = [{ id: 'reviewer', name: '审查助手', type: 'direct', avatar: 1 }]
    const tasks = [{ id: 'review', title: '确认文档改动', roomId: 'reviewer', status: 'waiting', workspaceIds: ['shared-project'] }]
    const permissions = { cobot: true, crew: true, sendCoBot: true, sendSession: false, cancelTask: true, cancelReply: false }
    const writes = []
    const page = await pairedPage(t, engine, executablePath, (action, body, expiresAt) => {
      if (action === 'view') return { cursor: 'snapshot', role: 'control', expiresAt,
        permissions, workspaces, rooms, tasks, messages: [], running: false, draft: '' }
      if (action === 'room') return { messages: body.roomId === 'reviewer' ? [
        { role: 'user', text: '确认文档改动', taskId: 'review' },
        { role: 'assistant', senderId: 'reviewer', text: '文档已经整理好' },
      ] : [], running: false }
      writes.push({ action, ...body })
      if (action === 'createBot' || action === 'createGroup') {
        const id = 'created-' + rooms.length
        rooms.push({ id, type: action === 'createGroup' ? 'group' : 'direct',
          name: body.name, avatar: body.avatar, members: body.members })
        return { status: 'accepted', roomId: id }
      }
      return { status: 'accepted' }
    })
    await page.locator('#room-0').waitFor()
    assert.equal(await page.textContent('#pendingCount'), '1')
    await page.click('#tasks')
    assert.equal(await page.textContent('#source-0'), '审查助手')
    await page.click('#task-0')
    assert.ok(await page.isHidden('#cancelTask') && await page.isHidden('#followTask'))
    await page.click('#taskSource')
    await page.getByText('文档已经整理好').waitFor()
    await page.fill('#input', '继续')
    await page.click('#send')
    await page.waitForFunction(() => document.querySelector('#input')?.value === '')
    assert.equal(writes[0].roomId, rooms[0].id)
    await page.click('#back')
    await page.click('#taskBack')
    await page.click('#chat')
    await page.click('#create')
    await page.click('#newBot')
    const name = page.getByLabel('Bot 名称')
    await name.fill('审查助手')
    await page.getByRole('alert').waitFor()
    await name.fill('研发助手')
    await page.getByLabel('岗位 · 选填').fill('开发')
    await page.getByText('关联工作区', { exact: true }).click()
    await page.getByText('Atlas', { exact: true }).click()
    await page.getByText('完成', { exact: true }).click()
    await page.click('#publish')
    await page.locator('#input').waitFor()
    assert.deepEqual(writes[1].workspaceIds, ['shared-project'])
    assert.equal(writes[1].name, '研发助手')
    assert.equal(writes[1].role, '开发')
    await page.click('#back')
    await page.locator('#room-1').waitFor()
    await page.click('#create')
    await page.click('#newGroup')
    await page.getByLabel('群聊名称').fill('发布小组')
    await page.getByText('审查助手', { exact: true }).click()
    await page.getByText('研发助手', { exact: true }).click()
    await page.click('#publish')
    await page.locator('#mention').waitFor()
    assert.deepEqual(writes[2].members, ['reviewer', 'created-1'])
    await page.click('#back')
    await page.click('#create')
    await page.click('#newTask')
    await page.getByLabel('任务目标').fill('明天核对')
    await page.click('#saveTask')
    await page.locator('#taskSources').waitFor()
    assert.deepEqual(writes.map(w => w.action), ['sendRoom', 'createBot', 'createGroup', 'send'])
    assert.ok(writes[3].saveTask)
    assert.equal(writes[3].text, '明天核对')
  })

  test(engine.name() + ' respects reduced motion and settles rapid tab, sheet and task transitions', {
    timeout: 25000, skip: !existsSync(executablePath) && 'Install browser to run this check',
  }, async t => {
    const tasks = [
      { id: 'review', title: '确认发布计划', status: 'waiting' },
      { id: 'build', title: '运行构建', status: 'running' },
    ]
    const page = await pairedPage(t, engine, executablePath, (_action, _body, expiresAt) => ({
      cursor: 'snapshot', role: 'view', expiresAt, tasks, messages: [], running: false, draft: '',
    }), 'reduce')
    await page.click('#tasks')
    // Reduced motion should render at the resting position on the first paint.
    const [first, next] = await page.locator('#task-0').evaluate(async card => {
      function measure() {
        const { x, y, width, height } = card.getBoundingClientRect()
        let opacity = 1
        for (let node = card; node; node = node.parentElement) opacity *= Number(getComputedStyle(node).opacity)
        return { x, y, width, height, opacity }
      }
      const first = measure()
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
      return [first, measure()]
    })
    assert.deepEqual(first, next)
    assert.ok(first.opacity > 0 && first.y >= 0 && first.y + first.height <= page.viewportSize().height)
    await page.emulateMedia({ reducedMotion: 'no-preference' })
    for (const id of ['mine', 'chat', 'tasks', 'workspaces', 'chat', 'tasks']) await page.click('#tabBar #' + id)
    await page.locator('#tasks[aria-selected=true]').waitFor()
    assert.equal(await page.locator('#tabBar [aria-selected=true]').count(), 1)
    await page.click('#taskSources')
    await page.click('#closeSheet')
    await page.locator('#closeSheet').waitFor({ state: 'hidden' })
    await page.click('#lane-0')
    await page.locator('#task-0').waitFor({ state: 'hidden' })
    assert.ok(await page.isVisible('#task-1'))
    await page.click('#lane-0')
    await page.locator('#task-0').waitFor()
    for (const task of tasks) assert.equal(await page.getByText(task.title, { exact: true }).count(), 1)
    await page.click('#task-0')
    await page.locator('#taskBack').waitFor()
    await page.getByText(tasks[0].title, { exact: true }).waitFor()
  })
}
