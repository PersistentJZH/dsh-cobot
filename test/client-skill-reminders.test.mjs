import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { createChat, createReplyText } from '../client/chat.js'
import { createTaskCenter } from '../client/task-center.js'
import { createHub } from '../client/settings.js'
import { createTimeline } from '../client/timeline.js'

function panel(language, data) {
  const dict = JSON.parse(readFileSync(new URL('../locale/' + language + '.json', import.meta.url))).ui
  const ui = { calls: [], controls: {} }
  const hooks = []
  let index
  const props = {
    createReplyText,
    ctx: {}, React: {
      useState(initial) {
        const key = index++
        if (!(key in hooks)) hooks[key] = initial
        return [hooks[key], value => { hooks[key] = value }]
      },
      useRef: current => ({ current }), useMemo: fn => fn(), memo: fn => fn, useCallback: fn => fn,
      useEffect() {}, useLayoutEffect() {},
    },
    t: (key, args) => dict[key].replace(/\{(\w+)\}/g, (_, key) => args[key]),
    h(type, props, ...children) {
      if (typeof type === 'function') return type({ ...props, children })
      if (props?.['data-memory']) ui.controls[props['data-memory']] = props
      return children.flat(Infinity).filter(Boolean).join(' ')
    },
    Problem: () => '', date: () => '', Markdown: () => assert.fail('Suggestions must be plain text'),
    createTaskCenter, createTimeline, createComposer: () => () => '', createLibrary: ({ Preferences }) => Preferences,
    useSidebar: () => ({ visible: false }), crewIcon: () => '',
    avatars: { useAvatar: () => ({}), useMood: () => ({}), Avatar: () => '' },
    useView: () => ({ data }),
    useAction: () => ({ busy: false, run: (method, args) =>
      typeof method === 'function' ? method() : ui.calls.push([method, args]) }),
    call(method, args) {
      ui.calls.push([method, args])
      return { destination: ui.destination }
    },
    openHub: (...args) => { ui.opened = args },
  }
  const Page = data.messages ? createChat(props) : createHub(props)
  ui.render = () => {
    index = 0
    ui.controls = {}
    return Page({ settings: data, request: { tab: 'learning' } })
  }
  return ui
}

test('CoBot reviews a versioned plain-text suggestion and dismisses it from activity without creating a task', async () => {
  const skill = { id: '1', version: 'v1', name: 'cobot-learned-review', workspaceTitle: 'App',
    description: '[Review](test) <b>changes</b>', update: false }
  const message = { role: 'notification', id: 'notice', at: Date.now(), text: 'preview only', skill }
  const data = { enabled: true, readOnly: true, tasks: [], messages: [message], skillSuggestions: [skill] }
  const ui = panel('zh', data)
  ui.destination = { scopeId: 'app', entry: skill.name, proposal: true, version: skill.version }
  const text = ui.render()
  assert.match(text, /咱们在 App 里做过几次.*要不要让我.*查看建议.*忽略/s)
  assert.doesNotMatch(text, /建议为「App」添加新技能/)
  assert.ok(text.includes(skill.description) && !text.includes(message.text))
  assert.ok(ui.controls['skill-dismiss'].disabled)
  assert.equal(ui.controls['skill-review'].disabled, false)
  await ui.controls['skill-review'].onClick()
  assert.deepEqual(ui.opened, ['skills', ui.destination])
  data.readOnly = false
  skill.update = true
  assert.match(ui.render(), /咱们最近在 App 里又用到了.*我按这次的做法整理了一版/s)
  data.messages = []
  ui.controls['chat-activity'].onClick()
  assert.match(ui.render(), /待审核的技能建议.*建议更新「App」的技能.*暂无任务/)
  await ui.controls['skill-dismiss'].onClick()
  assert.deepEqual(ui.calls, ['review', 'dismiss'].map(action =>
    ['cobot', { op: 'skillSuggestion', room: 'cobot', action, id: skill.id, version: skill.version }]))
  data.skillSuggestions = []
  assert.doesNotMatch(ui.render(), /待审核的技能建议/)
  assert.equal(ui.controls['skill-review'], undefined)
})

test('English chat speaks to the user while activity keeps compact labels', () => {
  const skill = { id: 's', version: 'v', name: 'cobot-learned-checks', workspaceTitle: 'Web',
    description: 'Check access.', update: false }
  const message = { role: 'notification', id: 'n', at: Date.now(), text: 'preview', skill }
  const data = { enabled: true, tasks: [], messages: [message], skillSuggestions: [skill] }
  const ui = panel('en', data)
  assert.match(ui.render(), /In Web, we’ve done “Check access” a few times.*Want me to learn/s)
  skill.update = true
  assert.match(ui.render(), /I drafted an update/)
  data.messages = []
  ui.controls['chat-activity'].onClick()
  assert.match(ui.render(), /A skill update for Web.*Check access\./)
})

test('One skill learning switch controls drafts, reminders and use', () => {
  const settings = { enabled: true, skillsEnabled: true, cobotEnabled: true, readOnly: false }
  const ui = panel('en', settings)
  assert.match(ui.render(), /Enable skill learning.*remind you to review it.*Only approved skills/)
  assert.ok(!Object.values(ui.controls).some(control => control.type === 'time'))
  assert.deepEqual(Object.keys(ui.controls).filter(key => key.startsWith('skill')), ['skillsEnabled'])
  assert.ok(ui.controls.skillsEnabled.checked && !ui.controls.skillsEnabled.disabled)
  ui.controls.skillsEnabled.onChange({ target: { checked: false } })
  assert.deepEqual(ui.calls, [['configure', { setting: 'skillsEnabled', value: false }]])
  settings.skillsEnabled = false
  settings.cobotEnabled = false
  ui.render()
  assert.ok(!ui.controls.skillsEnabled.disabled)
  for (const key of ['enabled', 'readOnly']) {
    settings[key] = !settings[key]
    ui.render()
    assert.ok(ui.controls.skillsEnabled.disabled && !ui.controls.skillsEnabled.checked)
    settings[key] = !settings[key]
  }
})
