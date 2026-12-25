import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { createSkills } from '../client/skills.js'

const name = 'cobot-learned-review'
const source = { time: 1, sessionId: 'chat', start: 2, end: 7 }
const revision = { name, description: 'Review a patch', body: 'Check the tests.', time: 2, sources: [source] }
const target = { workspaceId: 'a', path: '/project' }
const receipt = { workspaceId: 'a', workspacePath: target.path, entry: name, scopeId: 'project', proposal: false }

function panel(language, item, initial) {
  const dict = JSON.parse(readFileSync(new URL('../locale/' + language + '.json', import.meta.url))).ui
  const data = { scope: 'project', available: true, enabled: true, readOnly: false,
    items: [{ name, version: 'v1', mode: 'auto', uses: 0, history: [], ...item }] }
  const settings = { enabled: true, skillsEnabled: true, workspaces: [{ id: 'a', title: 'A', path: target.path }] }
  const counts = { total: 1, rows: [{ scope: 'project', workspaceId: 'a', count: 1 }] }
  const ui = { data, settings, calls: [] }
  const state = []
  let index
  const Skills = createSkills({
    React: {
      useState(initial) {
        const key = index++
        if (!(key in state)) state[key] = typeof initial === 'function' ? initial() : initial
        return [state[key], value => { state[key] = value }]
      },
    },
    t: (key, args) => dict[key].replace(/\{(\w+)\}/g, (_, key) => args[key]),
    icon: () => '', Text: ({ body }) => body, Source: ({ sessionId }) => sessionId,
    date: at => 'time-' + at, Problem: () => '',
    useView(method, args) {
      ui.view = method && args
      return { data: method ? data : undefined }
    },
    useAction: () => ({ busy: false, run(method, args) {
      if (typeof method === 'function') return method(args)
      ui.calls.push([method, args])
      return true
    } }),
    call: async () => ui.latest,
    h(type, props, ...children) {
      if (typeof type === 'function') return type({ ...props, children })
      const key = props?.['data-memory']
      if (key) ui.controls[key.slice('skill-'.length)] = props
      return children.flat(Infinity).filter(Boolean).join(' ')
    },
  })
  ui.render = () => {
    index = 0
    ui.controls = {}
    return Skills({ active: true, initial, settings, counts, onSettings: tab => { ui.tab = tab } })
  }
  ui.click = key => {
    ui.controls[key].onClick({})
    return ui.render()
  }
  ui.change = (key, value) => {
    ui.controls[key].onChange({ target: { value, checked: value } })
    return ui.render()
  }
  ui.render()
  return ui
}

test('The skill editor creates a skill in the selected scope and keeps preview and mode local until save', async () => {
  const ui = panel('zh', { draft: revision })
  ui.click('create')
  assert.equal(ui.controls.scope.disabled, true)
  assert.equal(ui.controls.save.disabled, true)
  ui.change('description', '发布前')
  ui.change('body', '检查构建产物')
  ui.change('name', 'not valid')
  assert.equal(ui.controls.save.disabled, true)
  assert.match(ui.change('name', 'review'), /同名/)
  assert.equal(ui.controls.save.disabled, true)
  ui.change('name', 'release-check')
  assert.match(ui.change('mode', 'manual'), /\/cobot-learned-release-check/)
  assert.match(ui.click('preview'), /发布前.*检查构建产物/)
  assert.equal(ui.controls.save.disabled, false)
  assert.deepEqual(ui.calls, [])
  await ui.controls.save.onClick()
  assert.deepEqual(ui.calls, [['skills', { ...target, scope: 'project', op: 'create', mode: 'manual',
    name: 'cobot-learned-release-check', description: '发布前', body: '检查构建产物' }]])
  assert.match(ui.render(), /技能已保存/)
})

test('Personal skill creation works in an empty list and stops if access changes', async () => {
  const ui = panel('en')
  ui.data.scope = 'global'
  ui.data.items = []
  ui.change('scope', 0)
  ui.click('create')
  ui.change('name', name)
  ui.change('description', revision.description)
  ui.change('body', revision.body)
  ui.data.readOnly = true
  ui.render()
  assert.ok(ui.controls.save.disabled && ui.controls.name.readOnly)
  await ui.controls.save.onClick()
  assert.deepEqual(ui.calls, [])
  ui.data.readOnly = false
  ui.render()
  await ui.controls.save.onClick()
  assert.deepEqual(ui.calls, [['skills', { scope: 'global', op: 'create', mode: 'auto', name,
    description: revision.description, body: revision.body }]])
  ui.data.readOnly = true
  ui.render()
  assert.equal(ui.controls.create.disabled, true)
})

test('Approval is explicit, versioned and can promote a reviewed project draft to a personal skill', async () => {
  const ui = panel('zh', { canPromote: true, draft: { ...revision, automatic: true } })
  assert.deepEqual(ui.view, { ...target, op: 'list' })
  assert.match(ui.render(), /1 项待审核.*待学习/)
  assert.match(ui.click('proposal'), /重复任务.*事件 2–7.*chat/)
  assert.equal(ui.controls.personal.checked, false)
  ui.click('edit')
  ui.change('body', '新的步骤')
  assert.match(ui.click('preview'), /新的步骤/)
  assert.match(ui.change('mode', 'manual'), /首行输入 \/cobot-learned-review/)
  ui.change('personal', true)
  assert.deepEqual(ui.calls, [])
  await ui.controls.approve.onClick()
  assert.deepEqual(ui.calls, [['skills', { ...target, scope: 'project', name, version: 'v1', op: 'approve',
    description: revision.description, body: '新的步骤', mode: 'manual', personal: true }]])
})

test('An update keeps the active version separate and never submits stale edits or pending confirmations', () => {
  const ui = panel('en', { active: revision, draft: { ...revision, body: 'Replacement' } })
  assert.match(ui.click('proposal'), /View current version.*Check the tests.*Replacement/)
  assert.equal(ui.controls.personal, undefined)
  ui.click('dismiss')
  assert.ok(ui.controls.confirm)
  ui.data.items[0].version = 'v2'
  assert.match(ui.render(), /draft has changed/)
  assert.equal(ui.controls.confirm, undefined)
  assert.equal(ui.controls.approve.disabled, true)
  const editor = panel('en', { active: revision }, receipt)
  editor.click('edit')
  editor.change('description', 'Updated')
  editor.data.items[0].version = 'v3'
  assert.match(editor.render(), /Copy edits/)
  assert.equal(editor.controls.approve.disabled, true)
  assert.equal(editor.controls.description.value, 'Updated')
})

test('A usage receipt opens the approved version, rechecks export and respects disabled or inaccessible scopes', async () => {
  const ui = panel('zh', { active: revision, draft: { ...revision, body: 'DRAFT' }, uses: 3, lastUsed: 50 }, receipt)
  assert.match(ui.render(), /已加载 3 次.*time-50.*Check the tests/)
  assert.doesNotMatch(ui.render(), /DRAFT/)
  ui.latest = { ...ui.data, items: [] }
  await assert.rejects(ui.controls.export.onClick(), { code: 'conflict' })
  ui.data.readOnly = true
  ui.render()
  assert.ok(ui.controls.remove.disabled && ui.controls.mode.disabled)
  ui.data.scope = 'different-project'
  assert.doesNotMatch(ui.render(), /Check the tests/)
  ui.settings.workspaces[0].path = '/moved'
  assert.match(ui.render(), /项目已变更/)
  assert.equal(ui.view, null)
  ui.settings.enabled = false
  assert.match(ui.render(), /请先开启记忆服务/)
  ui.click('settings')
  assert.equal(ui.tab, 'general')
})

test('A CoBot suggestion can only open the reviewed draft version, even when a skill name is reused', () => {
  const destination = { ...receipt, proposal: true, version: 'v1' }
  const ui = panel('zh', { version: 'v2', draft: revision }, destination)
  assert.match(ui.render(), /草稿已变更/)
  assert.doesNotMatch(ui.render(), /Check the tests/)
  assert.equal(ui.controls.approve, undefined)
  ui.click('back')
  assert.match(ui.click('proposal'), /Check the tests/)
  const current = panel('zh', { draft: revision }, destination)
  assert.match(current.render(), /Check the tests/)
  current.click('edit')
  current.change('body', 'My edits')
  current.data.items[0].version = 'v3'
  assert.match(current.render(), /技能已变更/)
  assert.equal(current.controls.body.value, 'My edits')
  assert.equal(current.controls.approve.disabled, true)
})
