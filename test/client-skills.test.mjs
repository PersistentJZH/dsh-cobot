import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { createSkills } from '../client/skills.js'
import { createHub } from '../client/settings.js'
import { bundledSkillNames } from '../src/bundled-skills.ts'

const name = 'cobot-learned-review'
const source = { time: 1, sessionId: 'chat', start: 2, end: 7 }
const revision = { name, description: 'Review a patch', body: 'Check the tests.', time: 2, sources: [source] }
const target = { workspaceId: 'a', path: '/project' }
const receipt = { workspaceId: 'a', workspacePath: target.path, entry: name, scopeId: 'project', proposal: false }

function panel(language, item, initial) {
  const dict = JSON.parse(readFileSync(new URL('../locale/' + language + '.json', import.meta.url))).ui
  const data = { scope: 'project', available: true, enabled: true, readOnly: false,
    items: [{ name, version: 'v1', mode: 'auto', uses: 0, history: [], ...item }] }
  const settings = { enabled: true, skillsEnabled: true, readOnly: false, bundledSkills: bundledSkillNames,
    workspaces: [{ id: 'a', title: 'A', path: target.path }] }
  const counts = { total: 1, rows: [{ scope: 'project', workspaceId: 'a', count: 1 }] }
  const ui = { data, settings, calls: [] }
  const hooks = new Map()
  let state = [], index
  const Skills = createHub({
    createLibrary: createSkills,
    React: {
      useEffect() {},
      useId: () => 'skill-editor-body',
      useState(initial) {
        const key = index++
        if (!(key in state)) state[key] = typeof initial === 'function' ? initial() : initial
        const current = state
        return [current[key], value => { current[key] = value }]
      },
    },
    t: (key, args) => dict[key].replace(/\{(\w+)\}/g, (_, key) => args[key]),
    icon: () => '', Text: ({ body }) => body, Source: ({ sessionId }) => sessionId,
    date: at => 'time-' + at, Problem: () => '',
    useView(method, args) {
      ui.view = method && args
      if (args.op === 'scanLocal') return { data: args.preview ? { body: 'Preview steps' } : ui.local }
      return { data: !method ? undefined : args.op === 'catalog' ?
        { rows: ui.catalog || [{ scope: data.scope, workspaceId: 'a', workspacePath: target.path, items: data.items }] } : data }
    },
    useAction: () => ({ busy: false, run(method, args) {
      if (typeof method === 'function') return method(args).then(() => true)
      ui.calls.push([method, args])
      return true
    } }),
    call: async (method, args) => {
      if (['installLocal', 'pickFolder', 'linkFolder'].includes(args.op)) ui.calls.push([method, args])
      return ui.latest
    },
    h(type, props, ...children) {
      if (typeof type === 'function') {
        // The bundled list and editor occupy different React component trees.
        const parent = state, offset = index
        if (!hooks.has(type)) hooks.set(type, [])
        state = hooks.get(type)
        index = 0
        const result = type({ ...props, children })
        state = parent
        index = offset
        return result
      }
      const key = props?.['data-memory']
      if (key) ui.controls[key.replace(/^skill-/, '')] = props
      if (type === 'input' && props.type === 'checkbox' && !key) ui.checks.push(props)
      if (type === 'summary' && props?.onClick) ui.previews.push(props)
      return children.flat(Infinity).filter(Boolean).join(' ')
    },
  })
  ui.render = () => {
    index = 0
    ui.controls = {}
    ui.checks = []
    ui.previews = []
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

test('The Skills page owns the learning switch and lists bundled commands independently of memory', () => {
  const ui = panel('en')
  ui.data.items = []
  assert.match(ui.render(), /Enable skill learning.*for your review.*Built-in skills/)
  assert.equal(ui.controls.skillsEnabled.role, 'switch')
  assert.ok(ui.controls.skillsEnabled.checked && !ui.controls.skillsEnabled.disabled)
  ui.change('skillsEnabled', false)
  assert.deepEqual(ui.calls, [['configure', { setting: 'skillsEnabled', value: false }]])
  ui.settings.skillsEnabled = false
  ui.settings.cobotEnabled = false
  assert.match(ui.render(), /Built-in skills.*\/cobot-avatar-creator.*\/cobot-relay-deploy/)
  assert.ok(!ui.controls.skillsEnabled.disabled)
  assert.equal(ui.controls.install.disabled, false)
  ui.change('skillsEnabled', true)
  assert.deepEqual(ui.calls.at(-1), ['configure', { setting: 'skillsEnabled', value: true }])
  for (const key of ['enabled', 'readOnly']) {
    ui.settings[key] = !ui.settings[key]
    assert.match(ui.render(), /Built-in skills.*\/cobot-avatar-creator.*\/cobot-relay-deploy/)
    assert.ok(ui.controls.skillsEnabled.disabled && !ui.controls.skillsEnabled.checked)
    ui.settings[key] = !ui.settings[key]
  }
})

test('Turning off learning preserves the library, draft review, editing and exports', () => {
  const ui = panel('zh', { active: revision, draft: { ...revision, body: 'New steps.' } })
  ui.settings.skillsEnabled = false
  assert.match(ui.render(), /待更新.*制作头像与桌宠.*部署手机访问中继/)
  assert.deepEqual(ui.view, { op: 'catalog' })
  assert.match(ui.click('proposal'), /New steps/)
  assert.deepEqual(ui.view, { ...target, op: 'list' })
  for (const key of ['edit', 'approve', 'dismiss', 'mode']) assert.equal(ui.controls[key].disabled, false)
  ui.click('back')
  assert.match(ui.click('open'), /Check the tests/)
  for (const key of ['remove', 'export', 'mode']) assert.equal(ui.controls[key].disabled, false)
  ui.click('back')
  ui.change('scope', 0)
  assert.deepEqual(ui.view, { scope: 'global', op: 'list' })
  ui.data.enabled = false
  assert.doesNotMatch(ui.render(), /Review a patch/)
  ui.click('settings')
  assert.equal(ui.tab, 'workspaces')
  assert.deepEqual(ui.calls, [])
})

test('Search and source filters combine personal and accessible project entries', () => {
  const ui = panel('en')
  ui.catalog = [
    { scope: 'global', items: [{ name: 'weekly', mode: 'auto', active: revision, origin: 'installed' }] },
    { scope: 'project', workspaceId: 'a', workspacePath: target.path,
      items: [{ name: 'report', mode: 'auto', active: { description: 'Team update' }, origin: 'learned' }] },
    { scope: 'old', workspaceId: 'a', workspacePath: '/old', items: [{ name: 'stale', active: revision }] },
  ]
  assert.match(ui.render(), /weekly.*report.*cobot-avatar-creator/)
  assert.doesNotMatch(ui.render(), /stale/)
  assert.doesNotMatch(ui.click('filter-installed'), /report|cobot-avatar-creator/)
  assert.match(ui.click('filter-learned'), /report/)
  assert.doesNotMatch(ui.change('search', 'patch'), /weekly|report/)
  assert.match(ui.click('filter-all'), /weekly/)
  assert.doesNotMatch(ui.render(), /report/)
  assert.deepEqual(ui.calls, [])
})

const markdown = "---\r\nname: 'publish'\r\ndescription: >-\r\n  Check the\r\n  preview\r\n---\r\n\r\nConfirm access.\r\n"

test('Deleting from the list confirms the exact saved version and retains the current search and filter', async () => {
  const ui = panel('zh', { active: revision, origin: 'installed' })
  ui.click('filter-installed')
  ui.change('search', 'review')
  assert.match(ui.controls.delete['aria-label'], /删除技能.*review.*A/)
  assert.match(ui.click('delete'), /review.*所有助手.*永久删除.*原始文件/)
  assert.equal(ui.controls.open['data-skill'], name)
  assert.equal(ui.controls.remove, undefined)
  ui.click('cancel')
  assert.equal(ui.controls.confirm, undefined)
  ui.click('delete')
  ui.data.items[0].version = 'v2'
  ui.render()
  assert.equal(ui.controls.confirm, undefined)
  ui.click('delete')
  ui.change('search', 'patch')
  assert.equal(ui.controls.confirm, undefined)
  assert.deepEqual(ui.calls, [])
  ui.click('delete')
  await ui.controls.confirm.onClick()
  assert.deepEqual(ui.calls, [['skills', { ...target, scope: 'project', name, version: 'v2', op: 'remove' }]])
  ui.data.items = []
  assert.match(ui.render(), /技能已删除/)
  assert.equal(ui.controls.search.value, 'patch')
  assert.equal(ui.controls['filter-installed']['aria-pressed'], true)
  assert.equal(ui.controls.delete, undefined)
})

test('Only writable saved skills offer deletion and identical personal and project names stay distinct', async () => {
  const ui = panel('en', { draft: revision })
  assert.ok(ui.controls.proposal && ui.controls.bundled)
  assert.equal(ui.controls.delete, undefined)
  ui.catalog = [
    { scope: 'project', workspaceId: 'a', workspacePath: target.path,
      items: [{ name, version: 'project-v1', mode: 'auto', active: revision, origin: 'installed' }] },
    { scope: 'global', items: [{ name, version: 'personal-v1', mode: 'auto', active: revision, origin: 'installed' }] },
  ]
  ui.settings.readOnly = true
  ui.render()
  assert.ok(ui.controls.open && !ui.controls.delete)
  ui.settings.readOnly = false
  ui.render()
  const view = ui.click('delete')
  assert.equal(view.match(/This cannot be undone/g)?.length, 1)
  await ui.controls.confirm.onClick()
  assert.deepEqual(ui.calls, [['skills', { scope: 'global', name, version: 'personal-v1', op: 'remove' }]])
})

test('Add skill opens local discovery on desktop and installs only selected IDs across source filters', async () => {
  const ui = panel('zh', { active: revision })
  ui.settings.localSkillScan = true
  ui.settings.skillsEnabled = false
  ui.local = { items: [
    { id: 'one', name: 'release', description: 'Publish', linked: true, source: 'agents', path: 'a',
      aliases: [{ source: 'claude', path: 'b' }] },
    { id: 'other', name: 'release', description: 'Alternative', source: 'codex', path: 'c' },
    { id: 'two', name: 'build', description: 'Build app', source: 'project', path: 'd' },
    { id: 'saved', name: 'review', description: 'Review', source: 'agents', path: 'e' },
    { id: 'unsupported', name: 'long', description: '', source: 'dsh', path: 'f', issue: 'tooLong' },
  ] }
  ui.change('scope', 1)
  assert.equal(ui.controls.create, undefined)
  assert.match(ui.click('install'), /本地技能.*文件导入.*GitHub.*手动创建.*引用.*当前项目.*仅导入文本/)
  assert.equal(ui.controls['tab-local']['aria-pressed'], true)
  assert.equal(ui.controls['add-local'].disabled, true)
  assert.deepEqual(ui.checks.map(row => row.disabled), [false, false, false, true, true])
  ui.change('local-source', 'claude')
  assert.equal(ui.checks.length, 1)
  ui.previews[0].onClick({ preventDefault() {} })
  assert.match(ui.render(), /Preview steps/)
  assert.equal(ui.view.preview, 'one')
  ui.checks[0].onChange({ target: { checked: true } })
  ui.change('local-source', 'all')
  assert.equal(ui.checks[1].disabled, true)
  ui.change('local-search', 'BUILD')
  assert.equal(ui.checks.length, 1)
  ui.checks[0].onChange({ target: { checked: true } })
  assert.match(ui.render(), /添加技能（2）/)
  assert.deepEqual(ui.calls, [])
  ui.latest = { added: 2, failed: [] }
  await ui.controls['add-local'].onClick()
  assert.deepEqual(ui.calls, [['skills', { ...target, scope: 'project', op: 'installLocal', ids: ['one', 'two'] }]])
  assert.match(ui.render(), /已添加 2 项技能/)
})

test('the desktop folder preview is read-only and only sends a host selection token for confirmation', async () => {
  const ui = panel('zh')
  ui.settings.localSkillScan = ui.settings.localSkillFolder = true
  ui.data.scope = 'global'
  ui.local = { items: [] }
  ui.click('install')
  assert.match(ui.click('tab-file'), /选择 SKILL.md.*引用文件夹/)
  ui.latest = { name: 'plan', description: 'A trip', body: 'Plan first.', path: 'plan/SKILL.md', token: 'selection' }
  await ui.controls.directory.onClick()
  assert.match(ui.render(), /plan\/SKILL.md.*Plan first.*确认引用/)
  assert.ok(!ui.controls.edit && !ui.controls.name)
  ui.click('cancel')
  assert.ok(ui.controls.directory && !ui.controls.link)
  await ui.controls.directory.onClick()
  ui.render()
  ui.latest = { added: 1, failed: [] }
  await ui.controls.link.onClick()
  assert.deepEqual(ui.calls.at(-1), ['skills', { scope: 'global', op: 'linkFolder', token: 'selection' }])
})

test('linked skills retain controls to unlink when unavailable and cannot be edited in place', async () => {
  const ui = panel('zh', { active: revision, origin: 'installed', linked: true })
  assert.match(ui.render(), /本机引用/)
  assert.match(ui.click('open'), /请在原目录编辑/)
  assert.ok(ui.controls.mode && !ui.controls.edit)
  ui.click('back')
  ui.data.items[0].unavailable = true
  delete ui.data.items[0].active
  assert.match(ui.render(), /源文件不可用/)
  assert.match(ui.click('open'), /恢复原文件/)
  assert.ok(!ui.controls.mode && !ui.controls.export && !ui.controls.edit)
  assert.match(ui.click('remove'), /所有助手.*原目录和文件会保留/)
  await ui.controls.confirm.onClick()
  assert.equal(ui.calls.at(-1)[1].op, 'remove')
})

test('Rescanning invalidates changed selections, cancelling and manual tabs do not install', () => {
  const ui = panel('en')
  ui.settings.localSkillScan = true
  ui.data.scope = 'global'
  ui.local = { items: [{ id: 'old', name: 'release', description: 'Ship', source: 'codex', path: 'a' }] }
  ui.render()
  ui.click('install')
  ui.checks[0].onChange({ target: { checked: true } })
  ui.render()
  assert.equal(ui.controls['add-local'].disabled, false)
  ui.local.items[0].id = 'new'
  ui.click('rescan')
  assert.equal(ui.view.revision, 1)
  assert.equal(ui.controls['add-local'].disabled, true)
  ui.click('tab-file')
  assert.ok(ui.controls.file && ui.controls.directory && !ui.controls.url)
  ui.click('tab-github')
  assert.ok(ui.controls.url && !ui.controls.file)
  ui.click('cancel')
  assert.deepEqual(ui.calls, [])
  assert.ok(ui.controls.install)
})

test('Manual edits and file review keep separate drafts under the same Add skill tabs', async () => {
  const ui = panel('zh')
  ui.settings.localSkillScan = true
  ui.data.scope = 'global'
  ui.local = { items: [] }
  ui.click('install')
  assert.match(ui.click('tab-create'), /添加技能.*本地技能.*文件导入.*GitHub.*手动创建.*技能名称/)
  for (const id of ['local', 'file', 'github', 'create'])
    assert.equal(ui.controls['tab-' + id]['aria-pressed'], id === 'create')
  ui.change('name', 'manual-test')
  ui.change('description', '手动填写')
  ui.change('body', '核对版本')
  ui.change('mode', 'manual')
  ui.click('tab-file')
  await ui.controls.file.onChange({ target: { files: [{ text: async () => markdown }] } })
  assert.match(ui.render(), /添加技能.*本地技能.*文件导入.*GitHub.*手动创建.*检查技能内容/)
  assert.equal(ui.controls['tab-file']['aria-pressed'], true)
  assert.equal(ui.controls.name.value, 'publish')
  assert.equal(ui.controls.mode.value, 'auto')
  ui.change('body', '编辑导入的文件')
  ui.click('tab-github')
  assert.ok(ui.controls.url && !ui.controls.editor)
  ui.click('tab-local')
  assert.ok(ui.controls.rescan && !ui.controls.editor)
  ui.click('tab-create')
  assert.equal(ui.controls.name.value, 'manual-test')
  assert.equal(ui.controls.description.value, '手动填写')
  assert.equal(ui.controls.body.value, '核对版本')
  assert.equal(ui.controls.mode.value, 'manual')
  ui.click('tab-file')
  assert.equal(ui.controls.body.value, '编辑导入的文件')
  assert.deepEqual(ui.calls, [])
})

test('Local imports stay editable and require explicit confirmation with learning off', async () => {
  const ui = panel('en')
  ui.settings.skillsEnabled = false
  ui.data.scope = null
  ui.data.cwd = target.path
  ui.data.items = []
  ui.change('scope', 1)
  ui.click('install')
  async function load(input, files) {
    await ui.controls[input].onChange({ target: { files } })
    return ui.render()
  }
  assert.match(await load('file', [{ size: 66000 }]), /64 KB/)
  assert.match(await load('file', [{ text: async () => 'bad' }]), /starts with a header/)
  const nested = { webkitRelativePath: 'group/nested/SKILL.md' }
  assert.match(await load('directory', [nested]), /at its root/)
  await load('directory', [nested, { webkitRelativePath: 'group/SKILL.md', text: async () => markdown }])
  assert.equal(ui.controls.name.value, 'publish')
  assert.equal(ui.controls.description.value, 'Check the preview')
  assert.match(ui.change('body', '字'.repeat(22000)), /64 KB/)
  assert.equal(ui.controls.save.disabled, true)
  ui.change('body', 'Review access.')
  assert.equal(ui.controls.save.disabled, false)
  assert.deepEqual(ui.calls, [])
  await ui.controls.save.onClick()
  assert.deepEqual(ui.calls, [['skills', { ...target, scope: null, cwd: target.path, op: 'install', mode: 'auto',
    name: 'cobot-learned-publish', description: 'Check the preview', body: 'Review access.' }]])
})

test('Only explicit public GitHub file links fetch a preview, with no credentials or redirects', async t => {
  const ui = panel('en')
  const requests = []
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    requests.push({ url, options })
    return new Response(markdown)
  })
  ui.click('install')
  ui.click('tab-github')
  ui.change('url', 'https://example.org/owner/demo/blob/main/SKILL.md')
  await ui.controls.fetch.onClick()
  assert.match(ui.render(), /public SKILL.md file/)
  assert.equal(requests.length, 0)
  ui.change('url', 'https://github.com/owner/demo/blob/main/skill/SKILL.md')
  await ui.controls.fetch.onClick()
  ui.render()
  assert.equal(requests[0].url, 'https://raw.githubusercontent.com/owner/demo/main/skill/SKILL.md')
  assert.equal(requests[0].options.credentials, 'omit')
  assert.equal(requests[0].options.redirect, 'error')
  assert.equal(ui.controls.body.value, 'Confirm access.')
  assert.deepEqual(ui.calls, [])
})

test('A built-in command can be copied without enabling learning or invoking the skill', async t => {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  let copied
  Object.defineProperty(globalThis, 'navigator', { configurable: true,
    value: { clipboard: { writeText: value => { copied = value } } } })
  t.after(() => {
    if (original) Object.defineProperty(globalThis, 'navigator', original)
    else delete globalThis.navigator
  })
  const ui = panel('zh')
  ui.settings.skillsEnabled = false
  for (const name of bundledSkillNames) {
    ui.settings.bundledSkills = [name]
    ui.render()
    await ui.controls.copy.onClick()
    ui.render()
    assert.equal(copied, '/' + name)
    assert.equal(ui.controls.copy['aria-label'], '已复制')
  }
  navigator.clipboard = undefined
  await ui.controls.copy.onClick()
  assert.match(ui.render(), /无法自动复制/)
  assert.deepEqual(ui.calls, [])
})

test('The skill editor creates a skill in the selected scope and keeps preview and mode local until save', async () => {
  const ui = panel('zh', { draft: revision })
  ui.change('scope', 1)
  ui.click('install')
  assert.match(ui.click('tab-create'), /添加技能.*A.*文件导入.*GitHub.*手动创建.*技能名称.*取消 保存/)
  assert.equal(ui.controls.scope, undefined)
  assert.equal(ui.controls.preview.disabled, true)
  assert.equal(ui.controls.save.disabled, true)
  ui.change('description', '发布前')
  ui.change('body', '检查构建产物')
  ui.change('name', 'not valid')
  assert.equal(ui.controls.save.disabled, true)
  assert.match(ui.change('name', 'review'), /同名/)
  assert.equal(ui.controls.save.disabled, true)
  ui.change('name', 'release-check')
  assert.match(ui.change('mode', 'manual'), /\/cobot-learned-release-check/)
  assert.match(ui.click('preview'), /检查构建产物/)
  assert.equal(ui.controls.description.value, '发布前')
  assert.equal(ui.controls.body, undefined)
  ui.click('preview')
  assert.equal(ui.controls.body.value, '检查构建产物')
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
  ui.click('install')
  ui.click('tab-create')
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
  assert.equal(ui.controls.install.disabled, true)
})

test('Cancelling an edit from preview returns to the saved revision without applying changes', () => {
  const ui = panel('en', { active: revision }, receipt)
  ui.click('edit')
  ui.change('body', 'Temporary instructions')
  ui.click('preview')
  ui.change('description', 'Temporary description')
  assert.match(ui.render(), /Temporary instructions.*Cancel Save/)
  const saved = ui.click('cancel')
  assert.match(saved, /Review a patch.*Check the tests/)
  assert.doesNotMatch(saved, /Temporary/)
  assert.deepEqual(ui.calls, [])
})

test('Approval is explicit, versioned and can promote a reviewed project draft to a personal skill', async () => {
  const ui = panel('zh', { canPromote: true, draft: { ...revision, automatic: true } })
  assert.deepEqual(ui.view, { op: 'catalog' })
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
  assert.equal(ui.controls.approve, undefined)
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
  assert.match(ui.render(), /开启记忆服务后/)
  ui.click('settings')
  assert.equal(ui.tab, 'models')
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
