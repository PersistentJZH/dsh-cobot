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
    'mobile/src/MessageBody.tsx', 'mobile/src/MessageActivity.tsx',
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
      if (input.op === 'choices') return { data: { choices: rpc.choices(input.project, input.extendedSessions) } }
      assert.equal(input.op, 'status')
      return { data }
    },
    useAction: () => ({ busy: rpc.busy, error: rpc.error,
      run: (method, args) => typeof method === 'function' ? method() : call(method, args) }),
  })
  function render(surface = false, mode) {
    effects = []
    controls = {}
    const header = surface === true
    slot = { name: header ? 'Monitor/' : surface === 'power' ? 'PowerSettings/' : 'Settings/', index: 0 }
    const content = header ? mobile.Monitor() : surface === 'power' ? mobile.PowerSettings({ disabled: rpc.readOnly }) :
      mobile.Settings({ mode, onSettings: tab => visits.push(tab) })
    for (const effect of effects) effect()
    if (header) {
      assert.equal(content, null)
      mobile.Status()
      mobile.SidebarStatus()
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
  assert.ok(current.startRelay && current.approveControl && current.revoke && current.stopAll)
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
  device.scopes = { cobot: false, projects: 2, sessions: 3, sendSession: true, fullAccess: true, extendedSessions: true }
  const limited = render()
  assert.ok(limited.details.includes(label('selection', { projects: 2, sessions: 3 })))
  assert.ok(limited.details.includes(label('extendedSessionsTag')))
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

test('mobile access links from the connection status to shared sleep controls on a separate tab', () => {
  for (const language of ['zh', 'en']) {
    const { data, render, writes, rpc, label, visits } = desktop(language)
    const power = () => render('power')
    assert.ok(!power().awakeMode && power().content.includes(label('unavailable')))
    data.awake = { mode: 'always', acOnly: true, power: 'unknown', state: 'waiting', saved: true }
    assert.ok(!render().powerStatus && !render().awakeMode && !render().acOnly)
    const initial = power()
    assert.equal(initial.awakeMode.value, 'always')
    assert.equal(initial.acOnly.checked, true)
    assert.equal(initial.acOnly.role, 'switch')
    for (const key of ['awakeStatus', 'awakeState.idle', 'awakeHelp', 'awakeAlways', 'awakeLimit'])
      assert.ok(initial.content.includes(label(key)))
    assert.ok(!initial.content.includes(label('powerUnknown')))
    data.lan.state = 'starting'
    assert.ok(power().content.includes(label('awakeState.idle')))
    initial.awakeMode.onChange({ target: { value: 'running' } })
    assert.deepEqual(writes.pop(), { op: 'awake', mode: 'running', acOnly: true })
    data.awake.mode = 'running'
    data.lan.state = 'ready'
    data.awake.power = 'ac'
    render()['mode-tunnel'].onClick()
    const mobile = render()
    assert.ok(!mobile.awakeMode && !mobile.acOnly && !mobile.content.includes(label('awakeHelp')))
    for (const key of ['power.ac', 'awakeState.waiting']) assert.ok(mobile.powerStatus['aria-label'].includes(label(key)))
    mobile.powerStatus.onClick()
    assert.deepEqual(visits, ['power'])
    for (const key of ['awakeRunning', 'power.ac', 'awakeState.waiting']) assert.ok(power().content.includes(label(key)))
    data.awake.power = 'battery'
    data.awake.state = 'battery'
    const battery = power()
    assert.ok(battery.content.includes(label('power.battery')) && battery.content.includes(label('awakeState.battery')))
    battery.acOnly.onChange({ target: { checked: false } })
    assert.deepEqual(writes.pop(), { op: 'awake', mode: 'running', acOnly: false })
    data.awake.acOnly = false
    for (const state of ['starting', 'active', 'unavailable']) {
      data.awake.state = state
      assert.ok(power().content.includes(label('awakeState.' + state)))
    }
    assert.ok(power().content.includes(label('awakeUnavailable')))
    Object.assign(data.awake, { state: 'unknown', power: 'unknown', acOnly: true, saved: false })
    for (const key of ['power.unknown', 'powerUnknown', 'awakeNotSaved']) assert.ok(power().content.includes(label(key)))
    rpc.busy = true
    assert.ok(power().awakeMode.disabled && power().acOnly.disabled)
    rpc.busy = false
    rpc.readOnly = true
    assert.ok(power().awakeMode.disabled && power().acOnly.disabled)
    power().awakeMode.onChange({ target: { value: 'off' } })
    rpc.readOnly = false
    rpc.error = Error('private detail')
    assert.ok(power().content.includes(label('awakeFailed')) && !power().content.includes('private detail'))
    Object.assign(data.awake, { state: 'off', mode: 'off' })
    assert.ok(power().acOnly.disabled)
    assert.equal(writes.length, 0)
  }
})

test('desktop distinguishes a phone away from relay loss and retains grant controls while reconnecting', () => {
  for (const language of ['zh', 'en']) {
    const { data, render, writes, label } = desktop(language)
    data.relay = { state: 'off', devices: [] }
    render()['mode-relay'].onClick()
    assert.ok(render().content.includes(label('relayTokenMemory')))
    const device = { id: '1234abcd-private', lastActive: Date.now(), scopes: { sendCoBot: true } }
    Object.assign(data.relay, { state: 'ready', devices: [device], phoneConnected: true, autoReconnect: true })
    assert.ok(render().content.includes(label('phoneOnline')) && render().content.includes(label('autoReconnect')))
    assert.equal(render(true).status['data-state'], 'connected')
    data.relay.phoneConnected = false
    assert.ok(render().content.includes(label('phoneAway')))
    assert.equal(render(true).status['data-state'], 'phoneAway')
    render().permissions.onClick()
    const until = Date.now() + 600000
    Object.assign(data.relay, { state: 'reconnecting', reconnectUntil: until })
    const resuming = render()
    assert.ok(resuming.content.includes(label('reconnecting')))
    assert.ok(resuming.content.includes(label('retryUntil', { time: new Date(until).toLocaleTimeString(language) })))
    assert.ok(resuming.details.includes(label('sendCoBot')))
    assert.ok(!resuming.startRelay && !resuming.invite && !resuming.qr && !resuming.relayToken)
    const status = render(true).status
    assert.equal(status['data-state'], 'reconnecting')
    assert.ok(status.title.includes(label('reconnecting')) && !status.title.includes(device.id))
    assert.ok(!resuming.stop && !resuming.stopAll)
    resuming.revoke.onClick()
    assert.deepEqual(writes, [{ op: 'revoke', kind: 'relay', id: device.id }])
    Object.assign(data.relay, { state: 'ready', autoReconnect: false, phoneConnected: true })
    assert.ok(render().content.includes(label('updateRelay')) && !render().content.includes(label('autoReconnect')))
    data.relay = { state: 'error', error: 'relay_lost', devices: [] }
    assert.ok(render().content.includes(label('relay_lost')) && !render().revoke && render().startRelay.disabled)
  }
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
  assert.ok(render().approveControl.disabled)
  for (const value of ['0012', '1234567', '123abc456']) {
    render().code.onChange({ target: { value } })
    assert.ok(render().approveControl.disabled)
    render().approveControl.onClick()
  }
  render().code.onChange({ target: { value: ' 00 1-234 ' } })
  const initial = render()
  assert.equal(initial.code.value, '001234')
  assert.ok(initial.code.required && !initial.code.maxLength)
  assert.equal(initial.approveControl.className, 'mb-solid')
  assert.equal(initial.adjustPermissions['aria-expanded'], false)
  assert.ok(!initial.preset && !initial.range && !initial.shareWorkspaces && !initial.control && !initial.idle)
  assert.ok(!initial.fullAccess && !initial.remember && !initial.approveView)
  assert.deepEqual(writes, [])
  initial.approveControl.onClick()
  assert.deepEqual(writes.pop(), { op: 'approve', kind: 'tunnel', id: 'phone', code: '001234', role: 'control',
    shareStats: true, shareSessions: true, shareWorkspaces: true,
    scopes: { cobot: true, crew: true, sendCoBot: true, sendSession: true, cancelReply: true, cancelTask: true,
      fullAccess: false } })
  data.tunnel.pending.expiresAt = now - 1
  assert.ok(render().approveControl.disabled)
  render().approveControl.onClick()
  assert.deepEqual(writes, [])
  render().stopAll.onClick()
  assert.deepEqual(writes.pop(), { op: 'stopAll' })
})

test('desktop shows the effective grant up front and can remove all writes without hiding shared data', () => {
  for (const language of ['zh', 'en']) {
    const { data, render, writes, label } = desktop(language)
    data.lan = { state: 'ready', devices: [], pending: { id: 'phone', createdAt: Date.now(), expiresAt: Date.now() + 60000 } }
    const approve = { op: 'approve', kind: 'lan', id: 'phone', code: '001234',
      shareWorkspaces: true, shareStats: true, shareSessions: true }
    const scopes = { cobot: true, crew: true, sendCoBot: true, sendSession: true,
      cancelReply: true, cancelTask: true, fullAccess: false }
    render().code.onChange({ target: { value: approve.code } })
    const initial = render()
    for (const key of ['cobotData', 'sharedTeam', 'sharedSessions', 'statsTag', 'controlHelp', 'sendTeam', 'sendSession', 'createTeam',
      'cancelReply', 'cancelTask', 'adjustPermissions', 'viewOnly']) assert.ok(initial.content.includes(label(key)), key)
    assert.ok(initial.content.includes(label('sharedProjects', { count: data.binding.workspaces })))
    assert.ok(!initial.content.includes(label('fullAccessHelp')))
    initial.approveControl.onClick()
    assert.deepEqual(writes.pop(), { ...approve, role: 'control', scopes })
    initial.adjustPermissions.onClick()
    const expanded = render()
    assert.equal(expanded.adjustPermissions['aria-expanded'], true)
    for (const key of ['control', 'shareWorkspaces', 'crew', 'shareStats', 'shareSessions', 'sendSession', 'cancelTask', 'cancelReply'])
      assert.equal(expanded[key].checked, true, key)
    assert.equal(expanded.range.checked, false)
    assert.equal(expanded.fullAccess.checked, false)
    expanded.fullAccess.onChange({ target: { checked: true } })
    render().adjustPermissions.onClick()
    const collapsed = render()
    assert.ok(!collapsed.fullAccess && collapsed.content.includes(label('fullAccessHelp')))
    collapsed.approveControl.onClick()
    assert.deepEqual(writes.pop(), { ...approve, role: 'control', scopes: { ...scopes, fullAccess: true } })
    collapsed.viewOnly.onClick()
    const readOnly = render()
    assert.ok(!readOnly.approveControl && !readOnly.content.includes(label('controlHelp')))
    for (const key of ['sendTeam', 'sendSession', 'createTeam', 'cancelReply', 'cancelTask', 'fullAccessHelp'])
      assert.ok(!readOnly.content.includes(label(key)), key)
    assert.ok(readOnly.content.includes(label('view')) && readOnly.content.includes(label('allowActions')))
    readOnly.approveView.onClick()
    assert.deepEqual(writes.pop(), { ...approve, role: 'view', scopes: { ...scopes, sendCoBot: false, sendSession: false,
      cancelReply: false, cancelTask: false } })
    readOnly.viewOnly.onClick()
    render().approveControl.onClick()
    assert.deepEqual(writes.pop(), { ...approve, role: 'control', scopes })
    render().deny.onClick()
    assert.deepEqual(writes.pop(), { op: 'deny', kind: 'lan', id: 'phone' })
  }
})

test('desktop read-only policy suppresses writes immediately and never silently restores them', () => {
  const { data, render, writes } = desktop('en')
  data.lan = { state: 'ready', devices: [], pending: { id: 'phone', createdAt: Date.now(), expiresAt: Date.now() + 60000 } }
  const view = { op: 'approve', kind: 'lan', id: 'phone', code: '001234', role: 'view',
    shareStats: true, shareWorkspaces: true, shareSessions: true,
    scopes: { cobot: true, crew: true, sendCoBot: false, sendSession: false, cancelReply: false, cancelTask: false, fullAccess: false } }
  render().code.onChange({ target: { value: view.code } })
  render().adjustPermissions.onClick()
  render().fullAccess.onChange({ target: { checked: true } })
  data.binding.control = false
  const downgraded = render()
  assert.ok(!downgraded.viewOnly && !downgraded.approveControl && !downgraded.fullAccess)
  for (const key of ['control', 'sendSession', 'cancelReply', 'cancelTask']) {
    assert.ok(downgraded[key].disabled && !downgraded[key].checked)
    downgraded[key].onChange({ target: { checked: true } })
  }
  downgraded.approveView.onClick()
  assert.deepEqual(writes.pop(), view)
  data.binding.control = true
  assert.ok(!render().approveControl && !render().fullAccess)
  data.binding.control = false
  render().crew.onChange({ target: { checked: false } })
  render().shareStats.onChange({ target: { checked: false } })
  render().approveView.onClick()
  const { scopes, shareStats, ...limited } = view
  assert.deepEqual(writes.pop(), limited)
  data.lan.pending.id = 'read-only'
  assert.equal(render().code.value, '')
  assert.ok(!render().approveControl && render().approveView.disabled)
})

test('desktop assignment sharing is opt-in and scoped to the selected DSH sessions', () => {
  for (const language of ['zh', 'en']) {
    const { data, render, writes, label, rpc } = desktop(language)
    const project = 'a'.repeat(64), session = 'b'.repeat(64), assigned = 'c'.repeat(64)
    data.lan = { state: 'ready', devices: [], pending: { id: 'phone', createdAt: Date.now(), expiresAt: Date.now() + 60000 } }
    rpc.choices = (key, extended) => key ? { sessions: [
      { id: session, title: 'Regular' },
      ...(extended ? [{ id: assigned, title: 'Delegated', source: 'cobot', worktree: true, archived: true, readOnly: true }] : []),
    ] } : { projects: [{ id: project, name: 'Work' }] }
    const toggle = (key, checked = true) => render()[key].onChange({ target: { checked } })
    render().code.onChange({ target: { value: '001234' } })
    assert.equal(render().extendedSessions.checked, false)
    assert.ok(render().content.includes(label('extendedSessionsHelp')))
    toggle('extendedSessions')
    render().viewOnly.onClick()
    render().adjustPermissions.onClick()
    toggle('crew', false)
    render().approveView.onClick()
    const view = writes.pop()
    assert.equal(view.scopes.extendedSessions, true)
    assert.equal(view.scopes.sendSession, false)
    toggle('shareWorkspaces', false)
    assert.equal(render().extendedSessions, undefined)
    toggle('shareWorkspaces')
    toggle('shareSessions')
    assert.equal(render().extendedSessions.checked, false)
    toggle('range')
    toggle('shareSessions')
    toggle('project-' + project)
    assert.equal(render()['session-' + assigned], undefined)
    toggle('session-' + session)
    toggle('extendedSessions')
    assert.equal(render()['session-' + session].checked, false)
    assert.equal(render().approveView.disabled, true)
    for (const key of ['extendedSessionsTag', 'worktree']) assert.ok(render().content.includes(label(key)))
    toggle('session-' + assigned)
    render().approveView.onClick()
    const { scopes } = writes.pop()
    assert.equal(scopes.extendedSessions, true)
    assert.deepEqual(scopes.sessions, [assigned])
    toggle('extendedSessions', false)
    assert.equal(render()['session-' + assigned], undefined)
    assert.equal(render().approveView.disabled, true)
  }
})

test('desktop custom sharing keeps CoBot and DSH writes independent and clears dependent grants', () => {
  const { data, render, writes, label } = desktop('zh')
  data.tunnel = { state: 'ready', devices: [], pending: { id: 'phone', createdAt: Date.now(), expiresAt: Date.now() + 60000 } }
  const view = { op: 'approve', kind: 'tunnel', id: 'phone', code: '001234', role: 'view' }
  const scopes = { cobot: true, sendCoBot: false, sendSession: false, cancelReply: false, cancelTask: false, fullAccess: false }
  const chat = { ...view, role: 'control', scopes: { ...scopes, sendCoBot: true } }
  const toggle = (key, checked = true) => render()[key].onChange({ target: { checked } })
  render().code.onChange({ target: { value: view.code } })
  render().viewOnly.onClick()
  render().adjustPermissions.onClick()
  toggle('shareStats', false)
  toggle('shareWorkspaces', false)
  assert.equal(render().shareStats.checked, false)
  assert.equal(render().shareWorkspaces.checked, false)
  assert.equal(render().range.checked, false)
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

test('relay deployment skill is linked only in saved and manual relay setup', () => {
  for (const language of ['zh', 'en']) {
    const { data, render, label, writes } = desktop(language)
    data.relay = { state: 'off', devices: [] }
    data.configuredRelayUrl = 'wss://relay.example.org/v1/link'
    const saved = render()
    assert.ok(!saved.content.includes(label('relayHelp')))
    saved.relayEnterManually.onClick()
    const manual = render()
    assert.ok(manual.content.includes(label('relayHelp')))
    for (const view of [saved, manual]) {
      assert.equal(view.content.split('/cobot-relay-deploy').length, 2)
      assert.ok(view.content.includes(label('relaySkill')))
      assert.equal(view.relaySkill.href, 'https://github.com/PersistentJZH/dsh-cobot/blob/main/skills/cobot-relay-deploy/SKILL.md')
      assert.equal(view.relaySkill.target, '_blank')
      assert.equal(view.relaySkill.rel, 'noopener noreferrer')
    }
    manual['mode-lan'].onClick()
    assert.equal(render().relaySkill, undefined)
    assert.deepEqual(writes, [])
  }
})

test('saved relay is selected on first open, and only the explicit connect action submits its displayed address', async () => {
  const { data, render, writes, label, rpc } = desktop('zh')
  data.relay = { state: 'off', devices: [] }
  data.configuredRelayUrl = 'wss://relay.example.org/v1/link'
  const initial = render()
  assert.ok(initial['mode-relay']['aria-pressed'])
  assert.ok(initial.content.includes(label('relayConfigured')))
  assert.ok(initial.content.includes(data.configuredRelayUrl))
  assert.ok(!initial.relayUrl && !initial.relayToken && !initial.relayConsent && !initial.startRelay.disabled)
  assert.deepEqual(writes, [])
  rpc.busy = true
  render().startRelay.onClick()
  assert.deepEqual(writes, [])
  rpc.busy = false
  data.configuredRelayUrl = 'wss://other.example.org/v1/link'
  assert.ok(render().content.includes(data.configuredRelayUrl))
  assert.deepEqual(writes, [])
  assert.equal(render().relayMinutes, undefined)
  await render().startRelay.onClick()
  assert.deepEqual(writes, [{ op: 'start', kind: 'relay', url: data.configuredRelayUrl,
    configured: true, confirmed: true }])
  assert.ok(!render().relayConsent)
})

test('a pending request or open listener takes priority over a saved relay without submitting anything', () => {
  for (const state of ['active', 'pending', 'explicit']) {
    const { data, render, writes } = desktop('en')
    data.configuredRelayUrl = 'wss://relay.example.org/v1/link'
    data.relay = { state: 'off', devices: [] }
    if (state !== 'explicit') data.lan.state = 'ready'
    if (state === 'pending') data.tunnel = { state: 'ready', devices: [],
      pending: { id: 'pending', createdAt: Date.now(), expiresAt: Date.now() + 60000 } }
    const screen = render(false, state === 'explicit' ? 'tunnel' : undefined)
    assert.ok(screen[state === 'active' ? 'mode-lan' : 'mode-tunnel']['aria-pressed'])
    assert.equal(Boolean(screen.code), state === 'pending')
    assert.deepEqual(writes, [])
  }
})

test('an incoming phone request preserves the active form and stays limited across mode changes', () => {
  const { data, render, writes } = desktop('zh')
  data.configuredRelayUrl = 'wss://relay.example.org/v1/link'
  data.relay = { state: 'off', devices: [] }
  render().relayEnterManually.onClick()
  const manual = 'wss://manual.example.org/v1/link'
  render().relayUrl.onChange({ target: { value: manual } })
  data.lan = { state: 'ready', devices: [],
    pending: { id: 'phone-one', createdAt: Date.now(), expiresAt: Date.now() + 60000 } }
  assert.equal(render().relayUrl.value, manual)
  render().code.onChange({ target: { value: '123-456' } })
  render().viewOnly.onClick()
  render()['mode-lan'].onClick()
  assert.equal(render().code.value, '123456')
  assert.equal(render().approveView.disabled, false)
  render()['mode-tunnel'].onClick()
  assert.ok(!render().approveControl)
  data.lan.pending.id = 'phone-two'
  assert.equal(render().code.value, '')
  assert.ok(render().approveControl.disabled)
  assert.deepEqual(writes, [])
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
  render().relayEnterManually.onClick()
  assert.ok(!render().relayConsent.checked && render().startRelay.disabled)
  fill()
  render().relayUseLocal.onClick()
  assert.ok(!render().relayConsent && !render().relayToken && !render().startRelay.disabled)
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
    if (kind === 'tunnel') render().consent.onChange({ target: { checked: true } })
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
  const { data, render, writes, rpc, label } = desktop('zh')
  const project = 'a'.repeat(64), other = 'b'.repeat(64), session = 'c'.repeat(64)
  const pending = { id: 'new', createdAt: Date.now(), expiresAt: Date.now() + 60000 }
  data.relay = { state: 'ready', devices: [], pending, identity: { fingerprint: '1234567890abcdef' } }
  data.trustAvailable = true
  rpc.choices = key => key ? { sessions: [{ id: session, title: 'Only this conversation' }] }
    : { projects: [{ id: project, name: 'First' }, { id: other, name: 'Other' }] }
  const enable = (key, checked = true) => render()[key].onChange({ target: { checked } })
  render().code.onChange({ target: { value: '123456' } })
  assert.equal(render().remember.checked, false)
  assert.ok(!render().content.includes(label('cancelReply')) && !render().content.includes(label('cancelTask')))
  render().approveControl.onClick()
  const first = writes.pop()
  assert.equal(first.remember, undefined)
  assert.equal(first.scopes.fullAccess, false)
  enable('remember')
  render().approveControl.onClick()
  assert.deepEqual(writes.pop(), { kind: 'relay', op: 'approve', role: 'control', remember: true,
    id: pending.id, code: '123456', shareWorkspaces: true, shareSessions: true, shareStats: true,
    scopes: { cobot: true, crew: true, sendCoBot: true, sendSession: true,
      cancelTask: false, cancelReply: false, fullAccess: false } })
  render().adjustPermissions.onClick()
  enable('fullAccess')
  assert.equal(render().cancelTask, undefined)
  assert.equal(render().cancelReply, undefined)
  enable('range')
  assert.ok(render().approveView.disabled)
  assert.ok(render().content.includes(label('needProject')))
  assert.ok(!render().shareStats && !render().control && !render().crew && !render().fullAccess)
  enable('project-' + project)
  render().approveView.onClick()
  assert.deepEqual(writes.pop(), { kind: 'relay', op: 'approve', role: 'view', remember: true,
    id: pending.id, code: '123456', shareWorkspaces: true,
    scopes: { projects: [project], cobot: false, sendCoBot: false, sendSession: false,
      cancelTask: false, cancelReply: false, fullAccess: false } })
  enable('shareSessions')
  assert.ok(render().approveView.disabled)
  assert.ok(render().content.includes(label('needSession')))
  enable('session-' + session)
  assert.equal(render().approveView.disabled, false)
  enable('sendSession')
  assert.equal(render().fullAccess.checked, false)
  render().approveControl.onClick()
  assert.deepEqual(writes.pop(), { kind: 'relay', op: 'approve', role: 'control', remember: true,
    id: pending.id, code: '123456', shareWorkspaces: true, shareSessions: true,
    scopes: { projects: [project], sessions: [session], sendSession: true, fullAccess: false,
      cobot: false, sendCoBot: false, cancelTask: false, cancelReply: false } })
  enable('fullAccess')
  enable('project-' + project, false)
  assert.equal(render().fullAccess.checked, false)
  assert.equal(render().approveControl.disabled, true)
  enable('range', false)
  assert.equal(render().control.checked, false)
  assert.equal(render().shareStats.checked, false)
  assert.equal(render().shareWorkspaces.checked, false)
  assert.equal(render().sendSession, undefined)
  assert.equal(render().remember.checked, true)
})

test('desktop offers one explicit automatic grant for a new eligible phone, without upgrading ordinary trust', () => {
  for (const language of ['zh', 'en']) {
    const { data, render, writes, label } = desktop(language)
    const pending = { id: 'new', createdAt: Date.now(), expiresAt: Date.now() + 60000 }
    const identity = { fingerprint: '1234567890abcdef', autoRequested: true }
    data.relay = { state: 'ready', devices: [], pending, identity }
    data.trustAvailable = true
    const initial = render()
    assert.equal(initial.remember.checked, false)
    assert.ok(initial.content.includes(label('autoTrust')) && initial.content.includes(label('autoTrustHelp')))
    assert.ok(!initial.content.includes(label('remember')) && !initial.auto)
    initial.code.onChange({ target: { value: '001-234' } })
    render().approveControl.onClick()
    const once = writes.pop()
    assert.equal(once.remember, undefined)
    assert.equal(once.auto, undefined)
    render().remember.onChange({ target: { checked: true } })
    assert.equal(writes.length, 0)
    render().approveControl.onClick()
    assert.deepEqual(writes.pop(), { ...once, remember: true, auto: true })
    render().viewOnly.onClick()
    render().approveView.onClick()
    const view = writes.pop()
    assert.ok(view.remember && view.auto && !view.scopes.sendCoBot && !view.scopes.sendSession)
    render().adjustPermissions.onClick()
    render().shareWorkspaces.onChange({ target: { checked: false } })
    render().approveView.onClick()
    assert.deepEqual(writes.pop(), { kind: 'relay', op: 'approve', id: 'new', code: '001234',
      role: 'view', remember: true, auto: true, shareStats: true,
      scopes: { cobot: true, sendCoBot: false, sendSession: false, cancelReply: false, cancelTask: false, fullAccess: false } })
    identity.fingerprint = 'fedcba0987654321'
    assert.equal(render().remember.checked, false)
    delete identity.autoRequested
    assert.ok(render().content.includes(label('remember')) && !render().content.includes(label('autoTrust')))
    render().remember.onChange({ target: { checked: true } })
    render().approveView.onClick()
    const manual = writes.pop()
    assert.ok(manual.remember && !('auto' in manual))
    identity.autoRequested = true
    assert.equal(render().remember.checked, false)
    data.trustAvailable = false
    assert.ok(!render().remember)
    data.trustAvailable = true
    identity.id = 'already-verified'
    assert.ok(!render().remember)
  }
})

test('desktop separates automatic grants from manual relay targets and shows how to revoke them', () => {
  for (const language of ['zh', 'en']) {
    const { data, render, writes, label } = desktop(language)
    const url = 'wss://relay.example.org/v1/link'
    const lastSeen = Date.now(), expiresAt = lastSeen + 86400000
    const active = { id: 'automatic', auto: true, url, fingerprint: '1234567890abcdef', lastSeen, expiresAt }
    const until = new Date(expiresAt).toISOString()
    data.relay = { state: 'off', devices: [] }
    data.configuredRelayUrl = url
    data.trusted = [active]
    const saved = render()
    assert.ok(!saved.trustedId && !saved.content.includes(label('trustedHelp')))
    assert.ok(saved.content.includes(label('autoDates', { last: new Date(lastSeen).toISOString(), until })))
    assert.ok(saved.content.includes(label('forgetAuto')))
    saved.forget.onClick()
    assert.equal(writes.length, 0)
    render().confirmForget.onClick()
    assert.deepEqual(writes.pop(), { kind: 'relay', op: 'forget', id: active.id })
    data.trusted.unshift({ id: 'manual', url, fingerprint: '9876543210123456', lastSeen, expiresAt })
    assert.deepEqual(render().options, ['', 'manual'])
    const device = { id: 'relay-device', lastActive: lastSeen, role: 'view' }
    data.relay = { state: 'ready', devices: [device], identity: { id: active.id, fingerprint: active.fingerprint } }
    const paired = render()
    assert.ok(paired.content.includes(label('autoUntil', { until })))
    assert.ok(paired.content.includes(label('disconnectAuto')))
    paired.revoke.onClick()
    assert.deepEqual(writes.pop(), { op: 'revoke', kind: 'relay', id: device.id })
    data.relay.identity = active
    data.trusted = []
    data.relay.state = 'reconnecting'
    data.relay.reconnectUntil = lastSeen + 600000
    assert.ok(render().content.includes(label('autoUntil', { until })) && render().content.includes(label('retryHelp')))
    data.relay.state = 'ready'
    data.relay.devices = []
    const waiting = render()
    assert.ok(waiting.content.includes(label('waitingAuto', active)) && !waiting.invite)
    assert.ok(waiting.content.includes(label('autoUntil', { until })))
    waiting.stop.onClick()
    assert.deepEqual(writes.pop(), { op: 'stop', kind: 'relay' })
  }
})

test('saved relay targets a trusted phone only on explicit connect, and can forget it while disconnected', () => {
  const { data, render, writes } = desktop('en')
  const url = 'wss://relay.example.org/v1/link'
  data.relay = { state: 'off', devices: [] }
  data.configuredRelayUrl = url
  data.trusted = [{ id: 'device', url, fingerprint: '1234567890abcdef', lastSeen: Date.now(), expiresAt: Date.now() + 3600000 }]
  render()['mode-relay'].onClick()
  render().trustedId.onChange({ target: { value: 'device' } })
  assert.equal(writes.length, 0)
  assert.ok(!render().startRelay.disabled && !render().relayConsent)
  data.trusted = []
  assert.ok(render().startRelay.disabled)
  data.trusted = [{ id: 'device', url, fingerprint: '1234567890abcdef', lastSeen: Date.now(), expiresAt: Date.now() + 3600000 }]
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

test('sidebar shows only live phones and opens their route independently of header alerts', () => {
  for (const language of ['zh', 'en']) {
    const { data, render, visits, label } = desktop(language)
    const phone = () => render(true).connected
    const devices = [{ id: 'private-device' }]
    assert.equal(phone(), undefined)
    data.lan = { state: 'ready', devices, polling: false }
    data.tunnel = { state: 'ready', devices: [], pending: { id: 'pending' } }
    data.relay = { state: 'ready', devices, phoneConnected: false }
    assert.equal(phone(), undefined)
    data.relay.phoneConnected = true
    const { connected, status } = render(true)
    assert.equal(status['data-state'], 'waiting')
    assert.equal(connected.title, label('phoneOnline') + ' · ' + label('mode.relay'))
    assert.equal(connected['aria-label'], connected.title)
    connected.onClick()
    assert.deepEqual(visits, [['assistant', { tab: 'mobile', mode: 'relay' }]])
    data.relay.state = 'reconnecting'
    assert.equal(phone(), undefined)
    data.lan.polling = true
    assert.ok(phone().title.includes(label('mode.lan')))
    data.lan.polling = false
    data.tunnel = { state: 'ready', devices, polling: true }
    assert.ok(phone().title.includes(label('mode.tunnel')))
    data.tunnel.state = 'paused'
    assert.equal(phone(), undefined)
  }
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

// Exercise the same touch path in WebKit and Chromium. Keep the original
// target even when the finger moves outside its bounds.
async function swipe(locator, moves = [[24, 1], [138, 4]], finish = 'touchend') {
  await locator.evaluate((target, { moves, finish }) => {
    const { left, top } = target.getBoundingClientRect()
    const emit = (type, [dx, dy], fingers = 1) => {
      const event = new Event(type, { bubbles: true, cancelable: true })
      const points = Array.from({ length: fingers }, (_, identifier) => ({
        target, identifier, clientX: left + 28 + dx, pageX: left + 28 + dx,
        clientY: top + 12 + dy, pageY: top + 12 + dy,
      }))
      const touches = type === 'touchend' || type === 'touchcancel' ? [] : points
      target.dispatchEvent(Object.assign(event, { touches, targetTouches: touches, changedTouches: points }))
    }
    emit('touchstart', [0, 0])
    for (const point of moves) emit('touchmove', point, point[2])
    emit(finish, moves.at(-1))
  }, { moves, finish })
}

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
    return ok(await answer(action, body, expiresAt))
  })
  await page.goto(origin + '/#invite=' + 'a'.repeat(43))
  await page.click('#connect')
  t.after(() => assert.deepEqual(errors, []))
  return page
}

for (const [engine, executablePath] of [[webkit, webkit.executablePath()], [chromium, chrome]]) {
  test(engine.name() + ' direct access keeps a read-only inbox only until the next snapshot or tab reload', {
    timeout: 20000, skip: !existsSync(executablePath) && 'Install browser to run this check',
  }, async t => {
    let gate, name = '项目助手'
    const page = await pairedPage(t, engine, executablePath, async (action, body, expiresAt) => {
      assert.equal(action, 'view')
      if (!body.wait && gate) {
        gate.waiting.resolve()
        await gate.resume.promise
      }
      return { cursor: 'live', role: 'control', expiresAt, permissions: { cobot: true, crew: true },
        avatar: { name: '小青' }, rooms: [{ id: 'private-room', name, type: 'direct', preview: '消息预览', at: Date.now() }],
        messages: [{ role: 'assistant', text: '会话正文' }], draft: '未完成的草稿', running: true,
        tasks: [{ id: 'hidden-task', title: '任务标题', status: 'running' }] }
    })
    const hold = () => { gate = { waiting: Promise.withResolvers(), resume: Promise.withResolvers() } }
    const release = () => { gate?.resume.resolve(); gate = undefined }
    t.after(release)
    const visibility = hidden => page.evaluate(hidden => {
      Object.defineProperty(document, 'hidden', { value: hidden, configurable: true })
      document.dispatchEvent(new Event('visibilitychange'))
    }, hidden)
    await page.locator('#room-0').getByText(name).waitFor()
    hold()
    await visibility(true)
    assert.equal(await page.textContent('#root'), '')
    name = '新项目助手'
    await visibility(false)
    await gate.waiting.promise
    const inbox = page.locator('#cachedInbox')
    await inbox.getByText('项目助手', { exact: true }).waitFor()
    await inbox.getByText('小青').waitFor()
    assert.doesNotMatch(await page.textContent('#root'), /会话正文|消息预览|草稿|任务标题|新项目助手/)
    assert.equal(await inbox.locator('button, [role=button], input, textarea, a').count(), 0)
    assert.deepEqual(await page.evaluate(() => [Object.values(sessionStorage), Object.values(localStorage)]), [['token'], []])
    release()
    await page.locator('#room-0').getByText(name).waitFor()
    assert.equal(await inbox.count(), 0)
    hold()
    await page.evaluate(() => { delete document.hidden })
    await page.reload()
    await gate.waiting.promise
    await page.locator('#reconnecting').waitFor()
    assert.equal(await inbox.count(), 0)
    assert.doesNotMatch(await page.textContent('#root'), /小青|项目助手|会话正文|消息预览|草稿|任务标题/)
    release()
    await page.locator('#room-0').getByText(name).waitFor()
  })

  test(engine.name() + ' highlights the entire rounded search field while focused', {
    timeout: 20000, skip: !existsSync(executablePath) && 'Install browser to run this check',
  }, async t => {
    const page = await pairedPage(t, engine, executablePath, (_action, _body, expiresAt) => ({
      cursor: 'snapshot', role: 'view', expiresAt, messages: [], running: false, draft: '', tasks: [],
      workspaces: [{ id: 'atlas', name: 'Atlas' }, { id: 'comet', name: 'Comet' }],
    }), 'reduce')
    await page.click('#search')
    await page.locator('#query:focus').waitFor()
    const shadow = selector => page.locator(selector).evaluate(el => getComputedStyle(el).boxShadow)
    assert.equal(await page.locator('#query').evaluate(el => getComputedStyle(el).outlineStyle), 'none')
    assert.match(await shadow('#queryField'), /inset/)
    await page.fill('#query', 'atlas')
    assert.ok(await page.getByText('Atlas').isVisible())
    assert.ok(await page.getByText('Comet').isHidden())
    await page.locator('#query').blur()
    assert.equal(await shadow('#queryField'), 'none')
    await page.getByText('取消', { exact: true }).click()
    await page.click('#tabBar #tasks')
    await page.click('#taskSearch')
    await page.locator('#taskQuery:focus').waitFor()
    assert.match(await shadow('#taskQuery'), /inset/)
    assert.equal(await page.locator('#taskQuery').evaluate(el => getComputedStyle(el).fontSize), '16px')
  })

  test(engine.name() + ' keeps the chat tab unread until each new assistant reply is read', {
    timeout: 25000, skip: !existsSync(executablePath) && 'Install browser to run this check',
  }, async t => {
    let at = Date.now() - 1000
    const messages = [{ role: 'assistant', text: '原会话记录', at }]
    const bot = { id: 'review', name: '审查助手', type: 'direct', preview: '原审查记录', previewRole: 'assistant', at }
    const page = await pairedPage(t, engine, executablePath, (_action, _body, expiresAt) => ({
      cursor: 'snapshot', role: 'view', expiresAt, permissions: { cobot: true, crew: true },
      messages, rooms: [bot], running: false, draft: '', tasks: [],
    }))
    const dot = page.locator('#chatUnread')
    await page.locator('#room-0').waitFor()
    assert.ok(await dot.isHidden())
    await page.click('#mine')
    messages.push({ role: 'assistant', text: '第一条新回复', at: ++at })
    await dot.waitFor()
    await page.click('#chat')
    await page.locator('#primaryChat').getByText('第一条新回复').waitFor()
    assert.ok(await dot.isVisible())
    await page.click('#primaryChat')
    await page.locator('#history').getByText('第一条新回复').waitFor()
    await page.click('#back')
    await page.locator('#room-0').waitFor()
    assert.ok(await dot.isHidden())

    messages.push({ role: 'user', text: '我的问题', at: ++at })
    Object.assign(bot, { preview: '我的审查请求', previewRole: 'user', at: ++at })
    await page.locator('#room-0').getByText(bot.preview).waitFor()
    assert.ok(await dot.isHidden())
    messages.push({ role: 'assistant', text: '第二条新回复', at: ++at })
    Object.assign(bot, { preview: '审查完毕', previewRole: 'assistant', at: ++at })
    await page.locator('#room-0').getByText(bot.preview).waitFor()
    await page.click('#primaryChat')
    await page.locator('#history').getByText('第二条新回复').waitFor()
    await page.click('#back')
    await page.locator('#room-0 [aria-label="未读"]').waitFor()
    assert.ok(await dot.isVisible())
    assert.ok(await page.isHidden('#primaryChat [aria-label="未读"]'))
    await page.click('#filter')
    await page.getByText('全部标为已读', { exact: true }).click()
    await dot.waitFor({ state: 'hidden' })
    assert.ok(await page.isHidden('#room-0 [aria-label="未读"]'))
  })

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
    await page.locator('#workspace-0').waitFor()
    assert.equal(await page.getByText('CoBot 对话').count(), 0)
  })

  test(engine.name() + ' expands workspace sessions on demand and opens the selected conversation in its own project', {
    timeout: 25000, skip: !existsSync(executablePath) && 'Install browser to run this check',
  }, async t => {
    const workspaces = [{ id: 'a', name: 'Atlas' }, { id: 'b', name: 'Comet' }]
    const lists = [], reads = []
    const page = await pairedPage(t, engine, executablePath, (action, body, expiresAt) => {
      if (action === 'view') return { cursor: 'snapshot', role: 'view', expiresAt, workspaces, sessionsEnabled: true,
        messages: [], running: false, draft: '', tasks: [] }
      if (action === 'sessions') {
        lists.push(body.workspaceId)
        return { sessions: [{ id: 'session-' + body.workspaceId, title: 'Review ' + body.workspaceId, running: false }] }
      }
      reads.push({ action, ...body })
      return { title: 'Review ' + body.workspaceId, running: false, writable: false,
        messages: [{ role: 'assistant', text: 'Opened ' + body.sessionId }] }
    })
    await page.click('#mine')
    const dot = page.locator('#workspacesUnread')
    assert.ok(await dot.isHidden())
    workspaces[0].activity = 'new-reply'
    await dot.waitFor()
    await page.click('#workspaces')
    await page.locator('#workspace-1').waitFor()
    await page.locator('#workspace-0 [aria-label="未读"]').waitFor()
    assert.ok(await dot.isVisible())
    assert.deepEqual(lists, [])
    assert.equal(await page.locator('#dshSessions').count(), 0)
    await page.click('#workspace-0')
    await page.locator('#dshSessions #dshSession-0').getByText('Review a').waitFor()
    await dot.waitFor({ state: 'hidden' })
    assert.deepEqual(lists, ['a'])
    assert.ok(await page.isVisible('#workspace-1'))
    await page.click('#workspace-1')
    await page.locator('#dshSession-1-0').getByText('Review b').waitFor()
    assert.deepEqual(lists, ['a', 'b'])
    assert.ok(await page.isVisible('#dshSession-0'))
    assert.deepEqual(reads, [])
    await page.click('#workspace-0')
    await page.locator('#dshSession-0').waitFor({ state: 'hidden' })
    assert.ok(await page.isVisible('#dshSession-1-0'))
    await page.click('#dshSession-1-0')
    await page.locator('#dshSession').getByText('Opened session-b').waitFor()
    assert.deepEqual(reads[0], { action: 'session', workspaceId: 'b', sessionId: 'session-b' })
    await page.click('#dshBack')
    await page.locator('#workspace-0').waitFor()
    assert.ok(await page.isHidden('#dshSession-0'))
    assert.ok(await page.isVisible('#dshSession-1-0'))
    await page.click('#workspace-detail-0')
    await page.getByText('项目任务', { exact: true }).waitFor()
    assert.match(await page.textContent('#dshSession-0'), /Review a/)
    await page.click('#back')
    await page.locator('#workspace-1').waitFor()
  })

  test(engine.name() + ' pages through CoBot assignments, toggles archives and keeps the session read only', {
    timeout: 25000, skip: !existsSync(executablePath) && 'Install browser to run this check',
  }, async t => {
    const cursors = [], reads = []
    const assigned = { id: 'delegated', title: '接口联调', running: false, readOnly: true, source: 'cobot', worktree: true }
    const archived = { ...assigned, id: 'archived', title: '历史派发', archived: true }
    const ordinary = { id: 'manual', title: '普通对话', running: false }
    const permissions = { cobot: true, extendedSessions: true, sendSession: true }
    const page = await pairedPage(t, engine, executablePath, (action, body, expiresAt) => {
      if (action === 'view') return { cursor: 'snapshot', role: 'control', expiresAt, sessionsEnabled: true,
        permissions,
        workspaces: [{ id: 'a', name: 'Atlas' }], messages: [], running: false, draft: '', tasks: [] }
      if (action === 'sessions') {
        cursors.push(body.cursor)
        if (!body.cursor) return { sessions: [], next: 'page2' }
        if (body.cursor === 'page2') return { sessions: [assigned, archived], next: 'page3' }
        return { sessions: [assigned, ordinary] }
      }
      reads.push({ action, ...body })
      return { title: assigned.title, running: false, writable: false, messages: [{ role: 'assistant', text: '已完成联调' }] }
    })
    await page.click('#workspaces')
    await page.click('#workspace-0')
    const list = page.locator('#dshSessions')
    await list.getByText('CoBot 派发 · 工作树 · 只读').waitFor()
    assert.equal(await list.getByText(archived.title).count(), 0)
    await list.getByText('显示更多会话').click()
    await list.getByText(ordinary.title).waitFor()
    assert.deepEqual(cursors, [undefined, 'page2', 'page3'])
    assert.equal(await list.getByText(assigned.title).count(), 1)
    await list.getByText('显示已归档').click()
    await list.getByText(archived.title).waitFor()
    await list.getByText('CoBot 派发 · 工作树 · 已归档 · 只读').waitFor()
    await list.getByText('隐藏已归档').click()
    await list.getByText(archived.title).waitFor({ state: 'hidden' })
    await list.getByText(assigned.title).click()
    const session = page.locator('#dshSession')
    await session.getByText('已完成联调').waitFor()
    await session.getByText('CoBot 派发 · 工作树 · 只读').waitFor()
    assert.equal(await session.locator('#input, #send').count(), 0)
    assert.doesNotMatch(await session.textContent(), /授权发送/)
    assert.deepEqual(reads[0], { action: 'session', workspaceId: 'a', sessionId: assigned.id })
    delete permissions.extendedSessions
    await page.getByText('内容暂不可用').waitFor()
    assert.equal(await page.getByText('已完成联调').count(), 0)
  })

  test(engine.name() + ' explains how to share CoBot assignments on existing regular-only grants', {
    timeout: 20000, skip: !existsSync(executablePath) && 'Install browser to run this check',
  }, async t => {
    const page = await pairedPage(t, engine, executablePath, (action, _body, expiresAt) =>
      action === 'view' ? { cursor: 'snapshot', role: 'view', expiresAt, sessionsEnabled: true,
        workspaces: [{ id: 'a', name: 'Atlas' }], messages: [], running: false, draft: '', tasks: [] } : { sessions: [] })
    await page.click('#workspaces')
    await page.click('#workspace-0')
    await page.locator('#dshSessions').getByText(/重新配对.*同时共享 CoBot 派发的会话/).waitFor()
  })

  test(engine.name() + ' opens project details without requesting sessions when session sharing is off', {
    timeout: 25000, skip: !existsSync(executablePath) && 'Install browser to run this check',
  }, async t => {
    const requests = []
    const page = await pairedPage(t, engine, executablePath, (action, _body, expiresAt) => {
      if (action === 'view') return { cursor: 'snapshot', role: 'view', expiresAt, workspaces: [{ id: 'a', name: 'Atlas' }],
        messages: [], running: false, draft: '', tasks: [{ id: 'plan', title: '核对计划', status: 'waiting', workspaceIds: ['a'] }] }
      requests.push(action)
      return { sessions: [] }
    })
    await page.click('#workspaces')
    await page.click('#workspace-0')
    await page.getByText('核对计划', { exact: true }).waitFor()
    assert.ok(await page.isVisible('#back'))
    assert.equal(await page.locator('#dshSessions').count(), 0)
    await page.click('#back')
    await page.locator('#workspace-0').waitFor()
    assert.deepEqual(requests, [])
  })

  test(engine.name() + ' inspects tool calls and references a CoBot task without replacing the draft', {
    timeout: 25000, skip: !existsSync(executablePath) && 'Install browser to run this check',
  }, async t => {
    const previous = { id: 'prior', title: '核对上次交付', status: 'complete' }
    const task = { id: 'launch', title: '整理发布清单', status: 'running', canReference: true }
    const messages = [
      { role: 'user', text: '继续准备发布', referenceTaskId: previous.id },
      { role: 'assistant', text: '我已检查发布说明。', taskId: task.id, projectSteps: [
        { title: 'Atlas', stepCount: 70, steps: [
          { name: 'exec_command', status: 'failed' },
          { name: 'apply_patch', status: 'complete', detail: 'edit' },
        ] },
      ] },
    ]
    const writes = []
    const page = await pairedPage(t, engine, executablePath, (action, body, expiresAt) => {
      if (action === 'view') return { cursor: 'snapshot', role: 'control', expiresAt,
        permissions: { cobot: true, sendCoBot: true }, tasks: [previous, task], messages, running: false, draft: '' }
      writes.push({ action, ...body })
      return { status: 'accepted' }
    })
    await page.click('#primaryChat')
    const history = page.locator('#history')
    const tools = history.getByRole('button', { name: '70 次工具调用' })
    const reference = history.getByRole('button', { name: '引用任务', exact: true })
    const remove = page.getByRole('button', { name: '取消任务引用', exact: true })
    await tools.waitFor()
    const summary = await history.innerText()
    assert.ok(summary.includes(previous.title) && summary.includes(task.title))
    assert.match(summary, /进行中/)
    assert.doesNotMatch(summary, /apply_patch/)
    await tools.click()
    await history.getByText('apply_patch').waitFor()
    const expanded = await history.innerText()
    for (const label of ['apply_patch', '已完成', 'exec_command', '失败'])
      assert.ok(expanded.includes(label), 'Missing tool information: ' + label)
    await tools.click()
    await history.getByText('apply_patch').waitFor({ state: 'hidden' })
    await history.getByRole('button', { name: '查看任务', exact: true }).last().click()
    await page.locator('#taskBack').waitFor()
    await page.getByText(task.title, { exact: true }).waitFor()
    await page.click('#taskBack')
    const draft = '先保留现有版本'
    await page.fill('#input', draft)
    await reference.click()
    await remove.waitFor()
    assert.equal(await page.inputValue('#input'), draft)
    await remove.click()
    await remove.waitFor({ state: 'hidden' })
    assert.equal(await page.inputValue('#input'), draft)
    assert.deepEqual(writes, [])
    await reference.click()
    await remove.waitFor()
    await page.fill('#input', draft + '，再检查一次')
    await page.click('#send')
    await page.waitForFunction(() => document.querySelector('#input')?.value === '')
    await remove.waitFor({ state: 'hidden' })
    assert.equal(writes.length, 1)
    assert.equal(writes[0].action, 'send')
    assert.equal(writes[0].taskId, task.id)
    assert.equal(writes[0].text, draft + '，再检查一次')
    assert.ok(!writes[0].saveTask)
    // Earlier desktops can show a CoBot task without supporting task references.
    delete task.canReference
    task.status = 'waiting'
    await history.getByText('待我处理').waitFor()
    assert.equal(await reference.count(), 0)
    assert.ok(await history.getByRole('button', { name: '查看任务', exact: true }).last().isVisible())
  })

  test(engine.name() + ' follows an aggregate task to its bot and creates a new bot and group in the same inbox', {
    timeout: 25000, skip: !existsSync(executablePath) && 'Install browser to run this check',
  }, async t => {
    const workspaces = [{ id: 'shared-project', name: 'Atlas' }]
    const rooms = [{ id: 'reviewer', name: '审查助手', type: 'direct', avatar: 1 }]
    const tasks = [{ id: 'review', title: '确认文档改动', roomId: 'reviewer', status: 'waiting', workspaceIds: ['shared-project'] }]
    const permissions = { cobot: true, crew: true, sendCoBot: true, sendSession: false, cancelTask: true, cancelReply: false }
    const userText = '请保留 **用户原文**'
    const html = '<img src="https://invalid.test/pixel">'
    const groupMessages = [
      { role: 'user', text: userText },
      { role: 'assistant', senderId: 'created-1', text: [
        '你好，我是 **CoBot-Dev** 👋', '', '- 检查中文', '- 查看代码 `**原样**`', '',
        html, '', '![图示](https://invalid.test/markdown.png)',
      ].join('\n') },
    ]
    const writes = []
    const page = await pairedPage(t, engine, executablePath, (action, body, expiresAt) => {
      if (action === 'view') return { cursor: 'snapshot', role: 'control', expiresAt,
        permissions, workspaces, rooms, tasks, messages: [], running: false, draft: '' }
      if (action === 'room') return { messages: body.roomId === 'reviewer' ? [
        { role: 'user', text: '确认文档改动', taskId: 'review' },
        { role: 'assistant', senderId: 'reviewer', text: '文档已经整理好',
          steps: [{ name: 'cobot_task', detail: 'list', status: 'complete' }] },
      ] : body.roomId === 'created-2' ? groupMessages : [], running: false }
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
    const history = page.locator('#history')
    await history.getByText('待我处理').waitFor()
    await history.getByRole('button', { name: '1 次工具调用' }).click()
    await history.getByText('cobot_task').waitFor()
    assert.match(await history.innerText(), /查看任务列表/)
    await page.fill('#input', '继续')
    // Direct Bot references predate the canReference flag.
    await history.getByRole('button', { name: '引用任务', exact: true }).click()
    await page.getByRole('button', { name: '取消任务引用', exact: true }).waitFor()
    assert.equal(await page.inputValue('#input'), '继续')
    await page.click('#send')
    await page.waitForFunction(() => document.querySelector('#input')?.value === '')
    assert.equal(writes[0].roomId, rooms[0].id)
    assert.equal(writes[0].taskId, tasks[0].id)
    assert.equal(writes[0].text, '继续')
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
    const external = []
    page.on('request', request => {
      if (new URL(request.url()).hostname === 'invalid.test') external.push(request.url())
    })
    await page.click('#publish')
    await page.locator('#mention').waitFor()
    assert.deepEqual(writes[2].members, ['reviewer', 'created-1'])
    await page.locator('#history').getByText(userText, { exact: true }).waitFor()
    const reply = page.locator('#lastReply')
    const text = await reply.innerText()
    assert.match(text, /你好，我是\s*CoBot-Dev\s*👋/)
    if (await reply.locator('li').count()) {
      assert.deepEqual(await reply.locator('li').allInnerTexts(), ['检查中文', '查看代码 **原样**'])
    } else assert.match(text, /[•●]\s*检查中文\s*[•●]\s*查看代码\s*\*\*原样\*\*/)
    assert.doesNotMatch(text.replace('**原样**', ''), /\*\*|`/)
    assert.ok(text.includes(html))
    assert.equal(await reply.locator('img,iframe,script').count(), 0)
    const [normal, strong] = await reply.evaluate(node => {
      const walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT)
      const weights = {}
      while (walker.nextNode()) {
        const { textContent, parentElement } = walker.currentNode
        if (textContent.includes('你好')) weights.normal = getComputedStyle(parentElement).fontWeight
        if (textContent.includes('CoBot-Dev')) weights.strong = getComputedStyle(parentElement).fontWeight
      }
      return [Number(weights.normal), Number(weights.strong)]
    })
    assert.ok(strong > normal, 'The bot name should be bolder than the surrounding Chinese text')
    await page.click('#announceOnly')
    await page.fill('#input', '周五发布')
    await page.click('#send')
    await page.waitForFunction(() => document.querySelector('#input')?.value === '')
    assert.equal(writes[3].announceOnly, true)
    assert.equal(writes[3].roomId, 'created-2')
    await page.getByRole('button', { name: '仅公告', exact: true }).waitFor()
    await page.fill('#input', '大家怎么看？')
    await page.click('#send')
    await page.waitForFunction(() => document.querySelector('#input')?.value === '')
    assert.equal(writes[4].announceOnly, undefined)
    await page.click('#back')
    await page.click('#create')
    await page.click('#newTask')
    await page.getByLabel('任务目标').fill('明天核对')
    await page.click('#saveTask')
    await page.locator('#taskSources').waitFor()
    assert.deepEqual(writes.map(w => w.action), ['sendRoom', 'createBot', 'createGroup', 'sendRoom', 'sendRoom', 'send'])
    assert.ok(writes[5].saveTask)
    assert.equal(writes[5].text, '明天核对')
    assert.deepEqual(external, [], 'HTML and Markdown in a message must never load external images')
  })

  test(engine.name() + ' swipes back one level from chats and search without losing the query or draft', {
    timeout: 25000, skip: !existsSync(executablePath) && 'Install browser to run this check',
  }, async t => {
    const writes = []
    const page = await pairedPage(t, engine, executablePath, (action, body, expiresAt) => {
      if (action === 'view') return {
        cursor: 'snapshot', role: 'control', expiresAt, tasks: [], running: false, draft: '',
        messages: [{ role: 'assistant', text: 'Atlas update\n\n|Column|B|C|D|\n|---|---|---|---|\n|1|2|3|4|' }],
      }
      writes.push({ action, ...body })
      return { status: 'accepted' }
    }, 'reduce')
    await page.click('#search')
    await page.fill('#query', 'Atlas')
    await swipe(page.locator('#query'))
    await page.click('#primaryChat')
    await page.fill('#input', 'keep this draft')
    const reply = page.locator('#lastReply').getByText('Atlas update')
    await swipe(page.locator('#input'))
    await swipe(page.locator('#lastReply').getByText('Column'))
    await reply.evaluate(el => window.getSelection().selectAllChildren(el))
    await swipe(reply)
    await page.evaluate(() => window.getSelection().removeAllRanges())
    await page.evaluate(() => { Object.defineProperty(visualViewport, 'scale', { value: 2, configurable: true }) })
    await swipe(reply)
    await page.evaluate(() => { delete visualViewport.scale })
    await swipe(reply, [[5, 22], [140, 29]]) // a scroll that turns sideways
    await swipe(reply, [[-22, 0], [130, 0]]) // a leftward start
    await swipe(reply, [[22, 0], [39, 0]]) // too short
    await swipe(reply, [[130, 0], [24, 0]]) // pulled back
    await swipe(reply, [[24, 0], [140, 0, 2]]) // second finger
    await swipe(reply, [[22, 0], [140, 0]], 'touchcancel')
    await page.click('#more')
    await swipe(page.locator('#dailyReport'))
    await page.click('#closeSheet')
    await page.locator('#closeSheet').waitFor({ state: 'hidden' })
    await swipe(reply)
    assert.equal(await page.inputValue('#query'), 'Atlas')
    await swipe(page.locator('#primaryChat'))
    await page.locator('#tabBar').waitFor()
    await swipe(page.locator('#primaryChat'))
    await page.click('#primaryChat')
    assert.equal(await page.inputValue('#input'), 'keep this draft')
    await swipe(reply)
    await page.click('#search')
    assert.equal(await page.inputValue('#query'), '')
    await page.getByText('取消', { exact: true }).click()
    await page.click('#create')
    await page.click('#newTask')
    await page.getByLabel('任务目标').fill('unsaved task')
    await swipe(page.getByText('新建任务', { exact: true }))
    assert.equal(await page.getByLabel('任务目标').inputValue(), 'unsaved task')
    assert.deepEqual(writes, [])
  })

  test(engine.name() + ' swipes back through nested task and workspace pages and preserves expanded folders', {
    timeout: 25000, skip: !existsSync(executablePath) && 'Install browser to run this check',
  }, async t => {
    const page = await pairedPage(t, engine, executablePath, (action, _body, expiresAt) => {
      if (action === 'view') return {
        cursor: 'snapshot', role: 'view', expiresAt, running: false, messages: [], draft: '',
        tasks: [{ id: 'review', title: 'Check the release', status: 'waiting' }],
        workspaces: [{ id: 'atlas', name: 'Atlas' }], sessionsEnabled: true,
      }
      if (action === 'sessions') return { sessions: [{ id: 'chat', title: 'Build', running: false }] }
      return { title: 'Build', running: false, writable: false, messages: [{ role: 'assistant', text: 'Ready' }] }
    })
    await page.click('#primaryChat')
    await page.click('#tasks')
    await page.click('#taskSources')
    await swipe(page.locator('#closeSheet'))
    await page.click('#closeSheet')
    await page.click('#task-0')
    await swipe(page.getByText('Check the release', { exact: true }))
    await swipe(page.locator('#task-0'))
    await swipe(page.locator('#history'))
    await page.click('#tabBar #workspaces')
    await page.click('#workspace-0')
    await page.click('#dshSession-0')
    await swipe(page.locator('#dshSession').getByText('Ready'))
    await page.locator('#dshSession-0').waitFor()
    await page.click('#workspace-detail-0')
    await swipe(page.getByText('项目任务', { exact: true }))
    await page.locator('#workspace-0').waitFor()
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
