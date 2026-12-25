import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { createHub } from '../client/settings.js'

// Exercise the actual settings navigation and grants without signed-in apps.
function panel(language, items) {
  const dict = JSON.parse(readFileSync(new URL('../locale/' + language + '.json', import.meta.url))).ui
  const settings = { cobotEnabled: true, workspaces: [] }
  const state = []
  let index, request
  const ui = { data: { items, readOnly: false }, requests: [] }
  const Preferences = createHub({
    createLibrary: ({ Preferences }) => Preferences,
    AssistantPermissions: () => null,
    avatars: { useAvatar: () => ({}), Avatar: () => '' },
    React: {
      useEffect: fn => fn(),
      useRef: () => ({ current: null }),
      useState(initial) {
        const slot = index++
        if (!(slot in state)) state[slot] = typeof initial === 'function' ? initial() : initial
        return [state[slot], value => { state[slot] = typeof value === 'function' ? value(state[slot]) : value }]
      },
    },
    t: (key, args) => dict[key].replace(/\{(\w+)\}/g, (_, name) => args[name]),
    useView(method, args) {
      if (method === 'activity') return { data: { enabled: true } }
      ui.source = [method, args]
      return { data: ui.data }
    },
    useAction: () => ({ run(method, args) { ui.requests.push([method, args]); return true } }),
    Problem: () => '',
    h(type, props, ...children) {
      if (typeof type === 'function') return type({ ...props, children })
      const name = props?.['data-memory']
      if (name) ui.controls[name] = props
      if (name === 'connector-grant') ui.toggles.push(props)
      return props?.hidden ? '' : children.flat(Infinity).filter(Boolean).join(' ')
    },
  })
  ui.render = () => {
    index = 0
    ui.toggles = []
    ui.controls = {}
    return Preferences({ assistant: true, settings, request, onSettings: ui.navigate })
  }
  ui.navigate = tab => { request = { tab } }
  ui.render()
  assert.equal(ui.source, undefined)
  assert.ok(!ui.controls.attention)
  assert.equal(ui.controls['tab-general']['aria-pressed'], true)
  ui.navigate('apps')
  return ui
}

test('Connector readiness stays separate from grants, and stale access can be revoked', () => {
  const ui = panel('zh', [
    { id: 'feishu', source: 'dsh', connected: true, available: true, background: true, enabled: false },
    { id: 'github', source: 'cli', connected: false, available: false, enabled: true },
  ])
  const text = ui.render()
  assert.deepEqual(ui.source, ['cobot', { op: 'connectors', action: 'list' }])
  assert.match(text, /记忆和近期工作.*仅限读取.*模型.*会话/)
  assert.match(text, /飞书.*消息上下文和关联文档.*尚未授权 CoBot.*GitHub.*CI 日志.*未连接.*gh auth login/)
  assert.match(text, /每小时.*每日唤醒次数限制/)
  assert.doesNotMatch(text, /已授权 ·|默认关注|09:00/)
  assert.deepEqual(ui.toggles.map(t => [t.checked, t.disabled]), [[false, false], [true, false]])
  ui.toggles[0].onChange({ target: { checked: true } })
  ui.toggles[1].onChange({ target: { checked: false } })
  assert.deepEqual(ui.requests, [
    ['cobot', { op: 'connectors', action: 'set', id: 'feishu', value: true }],
    ['cobot', { op: 'connectors', action: 'set', id: 'github', value: false }],
  ])
  const [feishu, github] = ui.data.items
  feishu.enabled = true
  github.connected = true
  assert.match(ui.render(), /已授权 · 对话和主动跟进时可用.*账号已变更/)
  assert.equal(ui.toggles[1].disabled, false)
  feishu.background = false
  Object.assign(github, { connected: false, enabled: false })
  assert.match(ui.render(), /已授权 · 未启用例行检查/)
  assert.equal(ui.toggles[1].disabled, true)
  ui.data.readOnly = true
  ui.render()
  assert.ok(ui.toggles.every(t => t.disabled))
})

test('Allowing a connector only changes its grant and keeps its scope visible', () => {
  const github = { id: 'github', source: 'cli', connected: true, available: true, background: true, enabled: false }
  const ui = panel('en', [github])
  const scope = /PR diffs, files, reviews, issues, CI logs and releases/
  assert.match(ui.render(), scope)
  assert.match(ui.toggles[0]['aria-label'], /GitHub.*chat and during follow-ups/)
  ui.toggles[0].onChange({ target: { checked: true } })
  github.enabled = true
  assert.match(ui.render(), /Authorized · Chat and follow-ups/)
  assert.match(ui.render(), scope)
  ui.controls['refresh-connectors'].onClick()
  ui.render()
  assert.deepEqual(ui.requests, [['cobot', { op: 'connectors', action: 'set', id: 'github', value: true }]])
  ui.navigate('general')
  ui.render()
  assert.equal(ui.controls['refresh-connectors'], undefined)
  assert.equal(ui.controls['tab-general']['aria-pressed'], true)
  assert.equal(ui.controls['tab-apps'], undefined, 'Apps are a primary navigation item')
})

test('Write access is separate, scoped to the selected account and revocable offline', () => {
  const app = { id: 'feishu', source: 'dsh', connected: true, available: true, background: true, enabled: false }
  const ui = panel('zh', [app])
  ui.render()
  assert.equal(ui.controls['connector-write'], undefined)
  app.enabled = true
  assert.match(ui.render(), /允许确认后回复飞书消息/)
  assert.equal(ui.controls['connector-write'].checked, false)
  ui.controls['connector-write'].onChange({ target: { checked: true } })
  Object.assign(app, { write: true, connected: false, available: false })
  ui.render()
  assert.equal(ui.controls['connector-write'].disabled, false)
  ui.controls['connector-write'].onChange({ target: { checked: false } })
  assert.deepEqual(ui.requests, [true, false].map(value =>
    ['cobot', { op: 'connectors', action: 'write', id: 'feishu', value }]))
})
