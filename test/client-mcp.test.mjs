import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { createHub } from '../client/settings.js'

function panel(language) {
  const dict = JSON.parse(readFileSync(new URL('../locale/' + language + '.json', import.meta.url))).ui
  const settings = { enabled: true, mcpEnabled: false, cobotEnabled: false, readOnly: false }
  const data = { enabled: false, ready: false, readOnly: false, targets: [
    { available: true, granted: false },
    { workspaceId: 'app', title: 'App', path: '/app', available: true, granted: false },
    { workspaceId: 'old', title: 'App', path: '/old', available: false, granted: true },
  ] }
  const ui = { settings, data, writes: [], views: [] }
  const state = []
  let index
  const Preferences = createHub({
    createLibrary: ({ Preferences }) => Preferences,
    React: {
      useState(initial) {
        const key = index++
        if (!(key in state)) state[key] = initial
        return [state[key], value => { state[key] = typeof value === 'function' ? value(state[key]) : value }]
      },
      useRef: () => ({ current: null }), useEffect() {},
    },
    t: key => { assert.ok(dict[key], key); return dict[key] },
    useView(...args) { ui.views.push(args); return { data } },
    useAction: () => ({ busy: false, run: (...args) => ui.writes.push(args) }),
    Problem: () => '',
    h(type, props, ...children) {
      if (typeof type === 'function') return type({ ...props, children })
      const name = props?.['data-memory']
      if (name === 'mcp-access') ui.grants.push(props)
      else if (name) ui.controls[name] = props
      return children.flat(Infinity).filter(Boolean).join(' ')
    },
  })
  ui.render = (active = true) => {
    index = 0
    ui.controls = {}
    ui.grants = []
    return Preferences({ settings, request: { tab: 'mcp' }, active })
  }
  ui.enable = () => { data.enabled = data.ready = settings.mcpEnabled = true }
  return ui
}

test('MCP controls request data only in the visible tab and keep revocation independent of service availability', () => {
  const ui = panel('zh')
  ui.render(false)
  assert.deepEqual(ui.views, [])
  assert.match(ui.render(), /MCP 只读访问.*会话摘要.*原始对话.*Node.js 22.18.*个人记忆/)
  assert.deepEqual(ui.views, [['mcp', {}, 15000]])
  assert.equal(ui.controls['tab-mcp'], undefined, 'MCP has no redundant settings tabs')
  assert.deepEqual(ui.grants.map(g => g.disabled), [true, true, false])
  ui.grants[2].onChange({ target: { checked: false } })
  ui.controls.mcpEnabled.onChange({ target: { checked: true } })
  ui.enable()
  ui.render()
  assert.match(ui.grants[1]['aria-label'], /App.*\/app/)
  ui.grants[0].onChange({ target: { checked: true } })
  ui.grants[1].onChange({ target: { checked: true } })
  assert.deepEqual(ui.writes, [
    ['configure', { setting: 'mcpAccess', value: false, workspaceId: 'old' }],
    ['configure', { setting: 'mcpEnabled', value: true }],
    ['configure', { setting: 'mcpAccess', value: true }],
    ['configure', { setting: 'mcpAccess', value: true, workspaceId: 'app', path: '/app' }],
  ])
  ui.data.readOnly = true
  ui.render()
  assert.ok(ui.grants.every(g => g.disabled) && ui.controls.mcpEnabled.disabled)
})

test('MCP copies exact JSON for a live grant and hides stale configuration on revocation, downtime or memory pause', async t => {
  const ui = panel('en')
  const config = JSON.stringify({ mcpServers: { example: { command: 'node' } } }, null, 2)
  ui.enable()
  const target = ui.data.targets[1]
  Object.assign(target, { granted: true, config })
  assert.match(ui.render(), /local read-only credential.*Authorized/)
  assert.doesNotMatch(ui.render(), /mcpServers/)
  ui.controls['mcp-show'].onClick()
  assert.ok(ui.render().includes(config))
  ui.controls['mcp-show'].onClick()
  assert.doesNotMatch(ui.render(), /mcpServers/)
  const original = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  let copied
  Object.defineProperty(globalThis, 'navigator', { configurable: true,
    value: { clipboard: { writeText: value => { copied = value } } } })
  t.after(() => {
    if (original) Object.defineProperty(globalThis, 'navigator', original)
    else delete globalThis.navigator
  })
  await ui.controls['mcp-copy'].onClick()
  assert.equal(copied, config)
  assert.match(ui.render(), /Copied/)
  navigator.clipboard = undefined
  await ui.controls['mcp-copy'].onClick()
  assert.match(ui.render(), /Open the JSON configuration/)
  assert.doesNotMatch(ui.render(), /mcpServers/)
  ui.controls['mcp-show'].onClick()
  assert.ok(ui.render().includes(config))
  for (const [row, key] of [[target, 'granted'], [target, 'available'], [ui.data, 'ready'],
    [ui.settings, 'mcpEnabled'], [ui.settings, 'enabled']]) {
    row[key] = false
    assert.doesNotMatch(ui.render(), /mcpServers/)
    assert.equal(ui.controls['mcp-copy'], undefined)
    row[key] = true
  }
})
