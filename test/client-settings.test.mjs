import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { createHub } from '../client/settings.js'
import { createDashboard } from '../client/dashboard.js'

test('Workspace memory only changes project memory, and General links to independent main permissions', () => {
  const controls = {}, writes = []
  const row = { id: 'one', title: 'One', path: '/one', granted: false }
  const settings = { enabled: true, cobotEnabled: false, readOnly: false, workspaces: [row] }
  const Preferences = createHub({
    createLibrary: ({ Preferences }) => Preferences,
    React: { useState: initial => [initial, () => {}], useRef: () => ({}), useEffect() {} },
    Problem: () => '',
    AssistantPermissions: ({ onPermissions }) => { controls['main-permissions'] = { onClick: onPermissions } },
    t: key => key,
    useView: (method, input) => input.op === 'projects' ? { data: [{ ...row, enabled: true, scope: 'shared' }] } : {},
    useAction: () => ({ busy: false, run: (...args) => writes.push(args) }),
    h(type, props, ...children) {
      if (typeof type === 'function') return type({ ...props, children })
      if (props?.['data-memory']) controls[props['data-memory']] = props
      return children.flat(Infinity).filter(Boolean).join(' ')
    },
  })
  const render = tab => Preferences({ settings, request: { tab }, onPermissions: () => writes.push('main') })
  assert.doesNotMatch(render('workspaces'), /prefs.cobotOff|prefs.cobotAccess/)
  assert.equal(controls['workspace-grant'], undefined)
  assert.equal(controls.project.disabled, false)
  controls.project.onChange({ target: { checked: false } })
  assert.deepEqual(writes, [['project', { workspaceId: 'one', path: '/one', scope: 'shared', cwd: '/one', enabled: false }]])
  render('power')
  assert.equal(controls['tab-power'], undefined, 'web has no desktop sleep settings')
  assert.equal(controls['tab-general']['aria-pressed'], true)
  assert.equal(controls['main-permissions'], undefined)
  settings.cobotEnabled = true
  settings.enabled = false
  render('workspaces')
  assert.equal(controls.project.disabled, true)
  assert.equal(controls['workspace-grant'], undefined)
  render('general')
  controls['main-permissions'].onClick()
  assert.equal(writes.at(-1), 'main')
})

test('The dashboard counts accessible main assistant workspaces independently of project memory', () => {
  const stats = {}, opened = []
  const settings = { enabled: true, cobotEnabled: true, workspaces: [
    { id: 'enabled', path: '/enabled', granted: true },
    { id: 'unavailable', granted: true },
    { id: 'other', path: '/other', granted: false },
  ] }
  const { Overview } = createDashboard({
    React: { useState: value => [value, () => {}] },
    Problem: () => '', icon: () => '', t: key => key === 'language' ? 'en' : key,
    avatars: { useAvatar() {}, Avatar: () => '' },
    useView: method => method === 'scope' ? { data: [{ ...settings.workspaces[2], enabled: true }] } : {},
    h(type, props, ...children) {
      const text = children.flat(Infinity).filter(Boolean).join(' ')
      if (props?.className === 'mb-stat') stats[props['data-memory']] = { ...props, text }
      return text
    },
  })
  Overview({ settings, onPermissions: () => opened.push('main'), onSettings: tab => opened.push(tab) })
  assert.match(stats['overview-cobot'].text, /1 hub.grant mainPermissions/)
  stats['overview-cobot'].onClick()
  stats['overview-memory'].onClick()
  assert.deepEqual(opened, ['main', 'workspaces'])
})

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

test('The shelf owns settings navigation, and each group only shows its own controls', () => {
  const settings = { enabled: true, cobotEnabled: true, readOnly: false, workspaces: [], skillsEnabled: true,
    dailyBudget: 24, taskBudget: 12 }
  const transitions = []
  let controls
  const { Preferences, ActivitySetting } = createHub({
    createLibrary: ui => ui,
    React: { useState: initial => [initial, () => {}], useRef: () => ({}), useEffect() {} },
    h(type, props, ...children) {
      if (typeof type === 'function') return type({ ...props, children })
      if (props?.['data-memory']) controls[props['data-memory']] = props
      return children.flat(Infinity).filter(Boolean).join(' ')
    },
    t: key => key, Problem: () => '', AssistantPermissions: () => 'permissions',
    avatars: { Settings: ({ active }) => active && 'pet' },
    mobile: {
      Settings: ({ mode, onSettings }) => {
        controls.powerStatus = { onClick: () => onSettings('power') }
        return 'phone-' + mode
      },
      PowerSettings: ({ disabled }) => disabled ? 'sleep-locked' : 'sleep-settings',
    },
    useAction: () => ({ busy: false }),
    useView(method) {
      if (method === 'models') return { data: [] }
      if (method === 'activity') return { data: { enabled: true } }
      return {}
    },
  })
  function render(tab, mode) {
    controls = {}
    return Preferences({ request: { tab, mode }, settings, onSettings: next => transitions.push(next) })
  }
  const tabs = () => Object.keys(controls).filter(name => name.startsWith('tab-'))
  assert.match(render(), /prefs.assistant.*prefs.assistantHint.*permissions/)
  assert.deepEqual(tabs(), ['tab-general', 'tab-limits', 'tab-appearance'])
  assert.equal(controls['tab-general']['aria-pressed'], true)
  assert.equal(controls.enabled, undefined)
  controls['tab-limits'].onClick()
  assert.deepEqual(transitions, ['limits'])
  assert.match(render('limits'), /budgetHint.*dailyBudget.*taskBudget/)
  assert.match(render('appearance'), /pet/)
  assert.match(render('mobile', 'tunnel'), /mobile.title.*mobile.connections.*mobile.awake.*phone-tunnel/)
  assert.deepEqual(tabs(), ['tab-mobile', 'tab-power'])
  assert.equal(controls['tab-mobile']['aria-pressed'], true)
  controls['tab-power'].onClick()
  assert.equal(transitions.at(-1), 'power')
  assert.match(render('power'), /mobile.title.*mobile.awake.*sleep-settings/)
  assert.deepEqual(tabs(), ['tab-mobile', 'tab-power'])
  assert.equal(controls['tab-power']['aria-pressed'], true)
  assert.equal(controls.cobotEnabled, undefined)
  assert.equal(controls.powerStatus, undefined)
  controls['tab-mobile'].onClick()
  assert.equal(transitions.at(-1), 'mobile')
  render('mobile')
  controls.powerStatus.onClick()
  assert.equal(transitions.at(-1), 'power')
  settings.readOnly = true
  assert.match(render('power'), /sleep-locked/)
  settings.readOnly = false
  assert.match(render('models'), /modelsAndLimits.*enabled.*memoryModel/)
  assert.deepEqual(tabs(), ['tab-models', 'tab-workspaces'])
  assert.equal(controls['tab-models']['aria-pressed'], true)
  assert.equal(controls.cobotEnabled, undefined)
  assert.equal(controls.skillsEnabled, undefined)
  assert.equal(controls['prefs-activity-enabled'], undefined)
  assert.match(ActivitySetting({}), /journal.record/)
  assert.equal(controls['prefs-activity-enabled'].checked, true)
})

test('Workspace search matches names and paths while retaining duplicate-name disambiguation', () => {
  const workspaces = [
    { id: 'a', path: '/alpha', title: 'API' }, { id: 'b', path: '/beta', title: 'API' },
    { id: 'c', path: '/gamma', title: 'Docs' },
  ]
  let filter, projects, index
  const state = []
  const Preferences = createHub({
    createLibrary: ({ Preferences }) => Preferences,
    React: {
      useState(initial) {
        const i = index++
        if (!(i in state)) state[i] = initial
        return [state[i], value => { state[i] = value }]
      },
      useEffect() {}, useRef: () => ({}),
    },
    h(type, props, ...children) {
      if (typeof type === 'function') return type({ ...props, children })
      if (props?.['data-memory'] === 'workspace-search') filter = props
      if (props?.['data-memory'] === 'project') projects.push(props['aria-label'])
      return children.flat(Infinity).filter(Boolean).join(' ')
    },
    t: key => key, Problem: () => '', useAction: () => ({}),
    useView: (_method, request) => request.op === 'projects' ?
      { data: workspaces.map(row => ({ ...row, enabled: true })) } : {},
  })
  const render = () => {
    projects = []
    index = 0
    return Preferences({ request: { tab: 'workspaces' }, settings: { enabled: true, currentWorkspace: 'b', workspaces } })
  }
  render()
  assert.deepEqual(projects, ['prefs.useMemory · API · /beta', 'prefs.useMemory · API · /alpha', 'prefs.useMemory · Docs'])
  filter.onChange({ target: { value: ' BETA ' } })
  render()
  assert.deepEqual(projects, ['prefs.useMemory · API · /beta'])
  filter.onChange({ target: { value: 'docs' } })
  render()
  assert.deepEqual(projects, ['prefs.useMemory · Docs'])
  filter.onChange({ target: { value: 'not-here' } })
  assert.match(render(), /prefs.noWorkspacesFound/)
  assert.deepEqual(projects, [])
})
