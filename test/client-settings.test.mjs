import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { createHub } from '../client/settings.js'

test('Memory settings control automatic organization independently of CoBot and respect access restrictions', () => {
  let dict = JSON.parse(readFileSync(new URL('../locale/zh.json', import.meta.url))).ui
  const settings = { enabled: false, cobotEnabled: false, readOnly: false }
  const row = { owner: 'memory', id: 'organize', status: 'paused', paused: false }
  const data = { enabled: false, readOnly: false, rows: [row] }
  const reads = [], writes = []
  let toggle
  const Preferences = createHub({
    createLibrary: ({ Preferences }) => Preferences,
    React: { useState: initial => [initial, () => {}], useRef: () => ({}), useEffect() {} },
    Problem: () => '',
    t: key => dict[key],
    useView(method, input) {
      if (method === 'activity') return {}
      if (method === 'models') return { data: [] }
      reads.push([method, input])
      return { data }
    },
    useAction: () => ({ busy: false, run: (...args) => writes.push(args) }),
    h(type, props, ...children) {
      if (typeof type === 'function') return type({ ...props, children })
      if (props?.['data-memory'] === 'auto-organize') toggle = props
      return children.flat(Infinity).filter(Boolean).join(' ')
    },
  })
  const render = (active = true, tab = 'models') => {
    toggle = undefined
    return Preferences({ settings, active, request: { tab } })
  }
  render(true, 'general')
  assert.equal(toggle, undefined)
  render(false)
  assert.deepEqual(reads, [])
  assert.ok(render().includes(dict['auto.memoryHint']))
  assert.deepEqual(reads, [['cobot', { op: 'automations', action: 'list', owner: 'memory' }]])
  assert.equal(toggle['aria-label'], dict['auto.memory'])
  assert.equal(toggle.checked, true)
  assert.equal(toggle.disabled, true)
  settings.enabled = true
  row.status = 'active'
  assert.ok(render().includes(dict.memoryModel))
  assert.equal(toggle.disabled, false)
  toggle.onChange({ target: { checked: false } })
  row.paused = true
  row.status = 'paused'
  dict = JSON.parse(readFileSync(new URL('../locale/en.json', import.meta.url))).ui
  for (const [source, key] of [[settings, 'enabled'], [settings, 'readOnly'], [data, 'readOnly']]) {
    source[key] = !source[key]
    assert.ok(render().includes(dict['auto.memoryHint']))
    assert.equal(toggle.checked, false)
    assert.equal(toggle.disabled, true)
    toggle.onChange({ target: { checked: true } })
    source[key] = !source[key]
  }
  render()
  assert.equal(toggle.disabled, false)
  toggle.onChange({ target: { checked: true } })
  assert.deepEqual(writes, ['pause', 'resume'].map(action =>
    ['cobot', { op: 'automations', action, owner: 'memory', id: 'organize' }]))
})
