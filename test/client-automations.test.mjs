import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { createAutomations } from '../client/automations.js'

function panel(owner, language = 'en', group = false) {
  const dict = JSON.parse(readFileSync(new URL('../locale/' + language + '.json', import.meta.url))).ui
  const data = { enabled: true, available: true, rows: [] }
  const ui = { data, calls: [] }
  let index, state
  const frames = new Map()
  function Section(props) {
    ui.section = props
    return props.children.join(' ')
  }
  function render(type, props) {
    const key = props.key || type
    if (!frames.has(key)) frames.set(key, [])
    state = frames.get(key)
    index = 0
    return type(props)
  }
  const Automations = createAutomations({
    React: {
      useState(initial) {
        const i = index++
        const hooks = state
        if (!(i in hooks)) hooks[i] = initial
        return [hooks[i], value => { hooks[i] = value }]
      },
      memo: fn => fn, useRef: () => ({}), useLayoutEffect() {},
    },
    icon: () => '', Problem: () => '', date: value => String(value),
    t: (key, args) => dict[key].replace(/\{(\w+)\}/g, (_, name) => args[name]),
    explain: error => dict['memoryFailure.' + error.code],
    useView(method, args, interval) {
      ui.views.push([args.action, interval])
      if (args.action === 'history') {
        assert.deepEqual(args, { op: 'automations', action: 'history', owner, id: 'daily' })
        return { data: { records: [{ deliveredAt: '2026-10-05T09:00:00Z' }] } }
      }
      assert.deepEqual([method, args], ['cobot', { op: 'automations', action: 'list', owner }])
      return { data }
    },
    useAction: () => ({ run: (...args) => ui.calls.push(args) }),
    h(type, props, ...children) {
      if (typeof type === 'function') return render(type, { ...props, children })
      if (type === 'dialog') ui.dialog = true
      if (props?.['data-memory']) ui.controls[props['data-memory']] = props
      if (props?.name) ui.controls[props.name] = props
      return children.flat(Infinity).filter(Boolean).join(' ')
    },
  })
  ui.summary = () => { ui.render(); return ui.section.summary }
  ui.render = () => {
    ui.views = []
    ui.dialog = false
    ui.controls = {}
    return group || owner === 'cobot' ? render(Automations, { owner, name: 'QA', group }) :
      render(Automations.Inline, { owner, name: 'QA', Section, readOnly: ui.readOnly })
  }
  ui.expand = value => { ui.section.onExpand(value); return ui.render() }
  ui.render()
  return ui
}

test('The overview uses the next active trigger in this room, localized to the viewer’s day', t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date(2026, 11, 31, 23, 0) })
  const ui = panel('qa', 'zh')
  const soon = { owner: 'qa', status: 'active', title: '开店前巡检', scheduledAt: new Date(2027, 0, 1, 9, 0).toISOString() }
  ui.data.rows = [
    { ...soon, owner: 'group', title: 'Private', executionActive: true },
    { ...soon, status: 'paused', title: 'Paused' },
    { ...soon, title: 'Daily', scheduledAt: new Date(2027, 0, 1, 15, 0).toISOString() },
    soon,
  ]
  assert.equal(ui.summary(), '明天 09:00')
  assert.deepEqual(ui.views, [['list', 60000]])
  assert.equal(ui.controls['auto-row'], undefined)
  t.mock.timers.tick(3600_000)
  assert.equal(ui.summary(), '今天 09:00')
  soon.status = 'paused'
  assert.equal(ui.summary(), '今天 15:00')
  soon.executionActive = true
  assert.equal(ui.summary(), '执行中')
})

test('The overview drops deleted, disabled, and other rooms’ automations and avoids stale dates', () => {
  const ui = panel('qa')
  const row = { owner: 'qa', title: 'Countdown', status: 'active', scheduledAt: 'bad', kind: 'every', everySeconds: 3600 }
  ui.data.rows = [row, { ...row, owner: 'group', title: 'Private' }]
  assert.equal(ui.summary(), 'Hourly')
  row.status = 'paused'
  assert.equal(ui.summary(), 'Paused')
  row.status = 'ended'
  assert.equal(ui.summary(), 'Ended')
  ui.data.rows.shift()
  assert.equal(ui.summary(), 'Not set')
  ui.data.available = false
  assert.equal(ui.summary(), 'DSH scheduling is unavailable.')
})

test('The same briefing command is a scheduled bot task in private chat and unavailable to groups', () => {
  for (const [owner, text, group] of [['cobot', /Generate a briefing/], ['bot', /查阅并汇报/], ['group', /提醒内容/, true]]) {
    const ui = panel(owner, owner === 'cobot' ? 'en' : 'zh', group)
    if (owner === 'bot') ui.expand(true)
    assert.equal(ui.dialog, owner !== 'bot')
    ui.controls['auto-new'].onClick()
    const form = ui.render()
    assert.equal(ui.controls.owner, undefined)
    assert.match(form, text)
    if (group) {
      assert.equal(ui.controls.type, undefined)
      assert.doesNotMatch(form, /查阅并汇报|生成简报/)
    } else {
      ui.controls.type.onChange({ target: { value: 'briefing' } })
      assert.match(ui.render(), owner === 'cobot' ? /Briefing instructions/ : /汇报要求.*只读查阅已授权的应用.*不会派发项目任务/)
    }
  }
})

test('A bot can stop the current run independently from pausing its schedule and exposes the last outcome', () => {
  const ui = panel('qa')
  const row = { owner: 'qa', id: 'daily', title: 'Review', type: 'briefing', kind: 'daily',
    time: '09:00:00', status: 'active', updatedAt: 'v1', lastStatus: 'running', runId: 'run' }
  ui.data.rows = [row, { ...row, owner: 'other', title: 'Private' }]
  assert.doesNotMatch(ui.expand(true), /Private/)
  assert.deepEqual(ui.views, [['list', 10000]])
  assert.equal(ui.controls['auto-edit'].disabled, true)
  assert.match(ui.controls['auto-pause'].title, /Pause future runs/)
  ui.controls['auto-stop'].onClick()
  ui.controls['auto-pause'].onClick()
  assert.deepEqual(ui.calls, [
    ['cobot', { op: 'automations', action: 'stop', owner: 'qa', id: 'daily', runId: 'run' }],
    ['cobot', { op: 'automations', action: 'pause', owner: 'qa', id: 'daily', updatedAt: 'v1' }],
  ])
  Object.assign(row, { runId: undefined, lastStatus: 'failed', lastError: 'model_auth' })
  assert.match(ui.render(), /Last run.*authentication failed/)
  assert.equal(ui.controls['auto-stop'], undefined)
  ui.controls['auto-expand'].onClick()
  const detail = ui.render()
  assert.match(detail, /Recent triggers.*Triggered/)
  assert.doesNotMatch(detail, /Delivered/)
  assert.deepEqual(ui.views, [['list', 10000], ['history', 10000]])
  ui.expand(false)
  assert.deepEqual(ui.views, [['list', 60000]])
  ui.data.readOnly = true
  ui.expand(true)
  assert.equal(ui.controls['auto-pause'], undefined)
  assert.equal(ui.controls['auto-new'], undefined)
})

test('Bot plans edit in place, preserve drafts while folded and update only the original schedule', async t => {
  t.mock.method(globalThis, 'FormData', function (target) { return target })
  const ui = panel('qa', 'zh')
  const row = { owner: 'qa', id: 'daily', title: '日报', type: 'briefing', text: '检查问题',
    kind: 'daily', time: '09:00:00', status: 'active', updatedAt: 'v1', scheduledAt: new Date().toISOString() }
  ui.data.rows = [row]
  const list = ui.expand(true)
  assert.match(list, /日报 每天 · 查阅并汇报/)
  assert.equal(ui.section.id, 'automations')
  assert.equal(ui.controls['auto-edit']['aria-label'], '编辑计划 · 日报')
  ui.controls['auto-edit'].onClick()
  assert.match(ui.render(), /编辑计划/)
  assert.equal(ui.controls['auto-row'], undefined)
  assert.equal(ui.controls.type.value, 'briefing')
  assert.equal(ui.controls.type.disabled, true)
  assert.equal(ui.controls.text.defaultValue, row.text)
  assert.equal(ui.controls.timing.value, 'keep')
  ui.controls.timing.onChange({ target: { value: 'weekly' } })
  ui.expand(false)
  assert.equal(ui.section.summary, '编辑中')
  assert.equal(ui.controls.timing.value, 'weekly')
  ui.expand(true)
  assert.equal(ui.dialog, false)
  assert.equal(ui.controls.timing.value, 'weekly')
  ui.data.rows = [{ ...row, updatedAt: 'v2' }]
  ui.render()
  await ui.controls['auto-form'].onSubmit({ preventDefault() {},
    currentTarget: new Map(Object.entries({ timing: 'weekly', time: '09:00', day: '1', title: ' 周报 ', text: ' 进展 ' })) })
  assert.deepEqual(ui.calls, [['cobot', { op: 'automations', owner: 'qa', action: 'update', id: 'daily',
    updatedAt: 'v1', timing: { kind: 'weekly', weekly: { time: '09:00:00', weekdays: [1],
      time_zone: Intl.DateTimeFormat().resolvedOptions().timeZone } }, title: '周报', text: '进展' }]])
  ui.render()
  assert.equal(ui.controls['auto-form'], undefined)
  assert.ok(ui.controls['auto-new'])
})

test('Read-only bots can inspect delivery history, and deletion requires confirmation at the selected version', () => {
  const ui = panel('qa')
  const row = { owner: 'qa', id: 'daily', title: 'Standup', type: 'reminder',
    kind: 'daily', time: '09:00:00', status: 'paused', updatedAt: 'v1' }
  ui.data.rows = [row]
  ui.readOnly = true
  ui.expand(true)
  ui.controls['auto-expand'].onClick()
  assert.match(ui.render(), /Recent deliveries.*Delivered/)
  for (const control of ['new', 'resume', 'edit', 'delete']) assert.equal(ui.controls['auto-' + control], undefined)
  ui.readOnly = false
  ui.render()
  ui.controls['auto-resume'].onClick()
  ui.controls['auto-delete'].onClick()
  assert.equal(ui.calls.length, 1)
  row.updatedAt = 'v2'
  ui.render()
  ui.controls['auto-confirm'].onClick()
  assert.deepEqual(ui.calls, ['resume', 'delete'].map(action =>
    ['cobot', { op: 'automations', owner: 'qa', action, id: 'daily', updatedAt: 'v1' }]))
})
