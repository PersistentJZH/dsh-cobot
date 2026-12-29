import assert from 'node:assert/strict'
import { cpSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'
import { createReceipts } from '../client/receipts.js'
import { registerAssignments } from '../client/assignments.js'
import { createMentions } from '../client/mentions.js'
import { hasFileMention } from '../src/cobot-mentions.ts'
import { loadMemoryClient } from '../client/index.js'
import { createAvatars } from '../client/avatars.js'
import { createCrew } from '../client/crew.js'
import { createHub } from '../client/settings.js'
import { ProjectMemory } from '../src/service.ts'
import { registerUI, uiDispatcher } from '../src/ui.ts'
import { tempDirectory } from './temp-directory.ts'

test('File mentions respect the caret, Chinese text, quoted paths and email addresses', () => {
  const { match, insert, serialize } = createMentions({ hasFileMention })
  const parse = (value, pos = value.length, files = []) =>
    match({ value, selectionStart: pos, selectionEnd: pos }, files)
  assert.equal(parse('联系 me+test@example.com'), undefined)
  assert.equal(parse('@@test'), undefined)
  assert.equal(parse('帮我看@read me'), undefined)
  assert.equal(parse('@readme', 4), undefined)
  assert.equal(parse('请看@"My docs/a b').query, 'My docs/a b')
  assert.equal(parse('message\n@').query, '')
  assert.equal(parse('@文档/简介').query, '文档/简介')
  assert.equal(match({ value: '@file', selectionStart: 1, selectionEnd: 5 }, []), undefined)
  const text = '请看@read 和附件'
  const target = parse(text, text.indexOf(' '))
  assert.deepEqual(target, { start: 2, end: 7, query: 'read' })
  const file = { token: '@"我的项目/docs/Read Me.md"' }
  const result = insert({ text, files: [] }, target, file)
  assert.equal(result.text, '请看 和附件')
  assert.equal(result.text.slice(result.caret), ' 和附件')
  assert.deepEqual(result.files, [{ ...file, at: 2 }])
  assert.deepEqual(serialize(result), { text: '请看 ' + file.token + ' 和附件', files: [file] })
  assert.equal(parse('请看' + file.token, 2 + file.token.length, result.files), undefined)
})

test('File mentions keep source and destination in place through edits and remove local chip offsets on send', () => {
  const { insert, edit, serialize } = createMentions({ hasFileMention })
  const source = { token: '@blog/README.md', workspace: 'a', path: 'README.md' }
  const target = { token: '@"docs/Read me.md"', workspace: 'b', path: 'Read me.md' }
  const text = 'copy @src to @dst'
  const last = insert({ text, files: [] }, { start: text.indexOf('@dst'), end: text.length }, target)
  const draft = insert(last, { start: 5, end: 9 }, source)
  assert.equal(draft.text, 'copy  to ')
  const edited = 'Please ' + draft.text
  const files = edit(draft, edited, 7)
  assert.deepEqual(serialize({ text: edited, files }), {
    text: 'Please copy @blog/README.md to @"docs/Read me.md"', files: [source, target],
  })
  assert.deepEqual(serialize({ text: '', files: edit(draft, '', 0) }), {
    text: '@blog/README.md @"docs/Read me.md"', files: [source, target],
  })
  const replaced = 'Explain the differences'
  assert.equal(serialize({ text: replaced, files: edit(draft, replaced, replaced.length) }).text,
    '@blog/README.md Explain the differences @"docs/Read me.md"')
})

test('File mentions require explicit selection and do not duplicate manually typed tokens', () => {
  const { insert, serialize } = createMentions({ hasFileMention })
  const file = { token: '@blog/README.md', workspace: 'a', path: 'README.md' }
  const typed = { text: 'Read @blog/README.md', files: [] }
  assert.deepEqual(serialize(typed), typed)
  const selected = insert(typed, { start: 0, end: 0 }, file)
  assert.deepEqual(serialize(selected), { ...typed, files: [file] })
  assert.deepEqual(serialize({ ...selected, files: [] }), typed)
  const duplicate = insert(selected, { start: 0, end: 0 }, file)
  assert.equal(duplicate.files.length, 1)
  assert.equal(serialize({ ...selected, text: '请检查' }).text, '@blog/README.md 请检查')
})

test('File mentions only bind complete tokens while keeping other occurrences', () => {
  const token = '@blog/报告'
  for (const suffix of ['草稿', '+v2', '.md', '/index.md', '1'])
    assert.ok(!hasFileMention(token + suffix, token))
  for (const suffix of ['', ' ', '\n继续', '，', '。', '. '])
    assert.ok(hasFileMention('查看' + token + suffix, token))
  assert.ok(hasFileMention('mail' + token + ' ' + token, token))
  assert.ok(!hasFileMention('mail' + token, token))
  assert.ok(!hasFileMention('查看', token))
})

function example(t) {
  const ws = { id: 'workspace', path: tempDirectory('workspace-'), title: 'Example' }
  const workspaces = [ws]
  const services = {
    workspaceRegistry: { list: () => workspaces, get: (id) => workspaces.find(row => row.id === id) },
    llm: {
      listProviders: () => [{ id: 'other', token: 'secret' }],
      listModels: () => [{ id: 'small', name: 'Small', private: 'secret' }],
      isModelInCatalog: (provider, model) => provider === 'other' && model === 'small',
      resolveCallConfig: () => ({ token: 'secret' }),
    },
  }
  const ctx = { get: (name) => services[name] }
  const profile = tempDirectory('client-profile-')
  function open() {
    const memory = new ProjectMemory(ctx, profile, async () => assert.fail())
    t.after(async () => {
      if (memory.state.db.isOpen) await memory.close()
    })
    const dispatch = uiDispatcher(ctx, memory, { call: async () => ({ running: false }) })
    const call = (method, args = {}, signal = new AbortController().signal) => dispatch(method, args, signal)
    return { call, memory }
  }
  return { ctx, services, ws, workspaces, open, ...open() }
}

test('the browser bundle loads offline with matching English and Chinese dictionaries', () => {
  let plugin
  const read = (path) => readFileSync(new URL('../' + path, import.meta.url), 'utf8')
  runInNewContext(read('dist/client.js'), {
    window: {
      __ModuleLoader__: {
        load: (value) => {
          plugin = value
        },
      },
    },
  })
  assert.equal(plugin.id, 'dsh-cobot')
  const english = JSON.parse(read('locale/en.json')).ui
  const chinese = JSON.parse(read('locale/zh.json')).ui
  assert.deepEqual(Object.keys(english).sort(), Object.keys(chinese).sort())
  for (const key of Object.keys(english)) {
    assert.ok(english[key] && chinese[key])
    assert.deepEqual(english[key].match(/\{\w+\}/g), chinese[key].match(/\{\w+\}/g), key)
  }
})

test('CoBot owns a native panel between automation and review, separate from CoBot chat', () => {
  let plugin
  runInNewContext(readFileSync(new URL('../dist/client.js', import.meta.url), 'utf8'), {
    window: { __ModuleLoader__: { load: value => { plugin = value } } }, EventTarget,
  })
  const slots = new Map()
  const ctx = {
    effect() {},
    inject: (_, mount) => mount(ctx),
    locale: { bind: () => key => key },
    slots: {
      inject: (_, mount) => mount(),
      register(options, component) {
        slots.set(options.name + '/' + (options.key || options.id), { component, ...options })
      },
    },
  }
  plugin.factory(() => ({
    createElement: (type, props, ...children) => ({ type, props, children }),
    memo: component => component, createContext: () => ({}),
  })).apply(ctx)
  const panel = slots.get('sidebar.panellist/dsh-cobot/hub')
  assert.ok(panel.order > 10 && panel.order < 20)
  const icon = panel.component({ size: 18 })
  assert.equal(icon.type, 'svg')
  assert.equal(icon.props.stroke, 'currentColor')
  assert.equal(icon.props.fill, 'none')
  assert.equal(icon.props.width, 18)
  assert.equal(icon.props.height, 18)
  assert.ok(slots.has('main/' + panel.id))
  assert.ok(slots.has('sidebar.session.action/dsh-cobot/cobot'))
  for (const slot of ['sidebar.session.row.trailing', 'sidebar.session.row.hover', 'conversation.input.dock'])
    assert.ok(slots.has(slot + '/dsh-cobot/assignment'))
  assert.ok(!slots.has('sidebar.session.row.leading/dsh-cobot/assignment'))
  assert.ok(slots.has('main/dsh-cobot/cobot'))
  assert.ok(!Array.from(slots.values()).some(entry => entry.name.startsWith('settings.section')))
  const action = slots.get('plugins.detail.actions/' + panel.id).component
  assert.equal(action({ subject: { kind: 'bundle', pkg: { name: 'another-plugin' } } }), null)
  assert.equal(action({ subject: { kind: 'item', id: 'another-plugin' } }), null)
  assert.ok(action({ subject: { kind: 'bundle', pkg: { name: plugin.id } } }))
})

test('The sidebar and chat follow saved pet nicknames without sharing other pet settings', async t => {
  const { services, call } = example(t)
  services.desktopFrameReceiver = {}
  for (const nickname of [' JZH ', '小蓝', '   ', '']) {
    await call('pet', { op: 'options', value: { nickname, size: 128 } })
    for (const op of ['status', 'view']) {
      const data = await call('cobot', { op })
      assert.equal(data.nickname, nickname.trim())
      assert.equal(data.options, undefined)
      assert.equal(data.size, undefined)
    }
    assert.equal((await call('cobot', { op: 'assignments', sessionIds: [] })).nickname, undefined)
  }
})

test('desktop task bubbles route once to the selected room even before the chat mounts', async t => {
  let plugin, Assistant, selected
  const window = { dshDesktop: {}, __ModuleLoader__: { load: value => { plugin = value } } }
  runInNewContext('(' + loadMemoryClient + ')({}, "", () => ({}), () => ({}), null, () => {}, () => {}, null, null, ' +
    createAvatars + ', ...Array(12), () => ({ Panel: "crew" }), null, null, () => {})', {
    window, EventTarget, Event, AbortController, clearTimeout, setTimeout,
  })
  const ctx = {
    effect() {}, inject: ([name], mount) => mount(name === 'layout' ? { ...ctx, effect: fn => t.after(fn()) } : ctx),
    connection: { rpc: { call: async (_, method, args) => {
      assert.equal(method, 'cobot/pet')
      return { ok: true, value: args.op === 'sync' ? { available: true, enabled: true } :
        { enabled: false, open: true, target: 'task', room: 'team', taskId: 'task-2' } }
    } } },
    layout: { selectPanel: id => { selected = id } },
    locale: { bind: () => key => key },
    slots: {
      inject: (_, mount) => mount(),
      register({ name, key }, component) { if (name === 'main' && key === 'dsh-cobot/cobot') Assistant = component },
    },
  }
  plugin.factory(() => ({
    createElement: (type, props) => ({ type, props }),
    useSyncExternalStore: (_, read) => read(),
  })).apply(ctx)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(selected, 'dsh-cobot/cobot')
  const { type, props } = Assistant({})
  assert.equal(type, 'crew')
  assert.equal(props.page, 'chat')
  assert.equal(props.room, 'team')
  assert.equal(props.takeTask(), 'task-2')
  assert.equal(Assistant({}).props.takeTask(), undefined)
})

test('CoBot alerts only once in the background, use generic copy and return to the chat', () => {
  let plugin, Launcher, selected, focused = false, generation = 1
  const alerts = []
  class Notification {
    static permission = 'granted'
    constructor(title, options) {
      alerts.push(Object.assign(this, { title, ...options }))
    }
    close() { this.closed = true }
  }
  const window = Object.assign(new EventTarget(), {
    __ModuleLoader__: { load: value => { plugin = value } }, dshDesktop: {}, Notification,
    focus() { focused = true; window.dispatchEvent(new Event('focus')) },
  })
  const document = Object.assign(new EventTarget(), { hasFocus: () => focused })
  runInNewContext('(' + loadMemoryClient + ')({}, "", () => ({}), () => {}, null, () => {}, () => {}, null, null, ' +
    '() => ({}), ...Array(12), () => ({}), null, null, () => {})', {
    window, document, EventTarget, CSS: { escape: s => s },
  })
  const ctx = {
    effect() {}, inject: (_, mount) => mount(ctx),
    connection: { generation: { getSnapshot: () => generation } },
    layout: { selectPanel: id => { selected = id } },
    locale: { bind: () => key => key },
    slots: {
      inject: (_, mount) => mount(),
      register({ name }, component) { if (name === 'sidebar.session.action') Launcher = component },
    },
  }
  // Feed the launcher status snapshots, leaving the RPC subscription unmounted.
  const refs = []
  let index, data, cleanup, seen = 0
  plugin.factory(() => ({
    createElement: (type, props, ...children) => ({ type, props, children }),
    useRef: () => refs[index++] ??= {},
    useSyncExternalStore: (_, read) => read(),
    useState: initial => typeof initial === 'object'
      ? [{ key: '{"op":"status"}', data }] : [seen, value => { seen = value }],
    useEffect(run, deps) { if (deps.includes(data)) cleanup = run() },
  })).apply(ctx)
  function update(latest, kind = 'complete') {
    cleanup?.()
    data = { sessionId: 'private', nickname: 'private name', enabled: true, latest,
      notification: kind && { at: latest, kind, text: 'secret' } }
    index = 0
    return Launcher({ usePanelInfo: () => selected }).children
      .find(row => row?.props?.['data-memory'] === 'cobot-launch').children.at(-1)
  }
  update(1)
  generation++
  update(2)
  focused = true
  assert.equal(update(3).props.role, 'status')
  focused = false
  update(3)
  assert.equal(alerts.length, 0)
  update(4, 'attention')
  update(4, 'attention')
  assert.equal(alerts.length, 1)
  assert.equal(alerts[0].body, 'notice.attention')
  assert.doesNotMatch(JSON.stringify(alerts), /private|secret/)
  alerts[0].onclick()
  assert.equal(selected, 'dsh-cobot/cobot')
  assert.ok(focused && alerts[0].closed)
  update(4)
  assert.equal(seen, 4)
  focused = false
  update(5, 'failed')
  assert.equal(seen, 4)
  window.focus()
  assert.equal(seen, 5)
  assert.ok(alerts[1].closed)
  focused = false
  update(6, null)
  update(6)
  Notification.permission = 'denied'
  update(7)
  Notification.permission = 'granted'
  delete window.dshDesktop
  update(8)
  assert.equal(alerts.length, 2)
  cleanup?.()
})

function sidebar(language, localStorage, mobile) {
  let plugin, Launcher, index, wide
  const dict = language ? JSON.parse(readFileSync(new URL('../locale/' + language + '.json', import.meta.url), 'utf8')).ui
    : { language: 'zh' }
  const buttons = [], calls = [], hooks = []
  const bot = { id: 'qa', name: 'Reviewer' }
  const recent = [
    { room: 'team', group: { name: 'Team', members: ['qa'] }, bots: [bot], tags: ['QA', '研发'], pinned: true },
    { room: 'qa', bots: [bot], tags: ['ｑａ'], inGroup: true },
    { room: 'writer', bots: [{ name: 'Writer' }] },
  ]
  const data = { enabled: true, crew: { count: 4, recent } }
  runInNewContext('(' + loadMemoryClient + ')({}, "", () => ({}), () => {}, null, () => {}, () => {}, () => ({}), null, ' +
    '() => ({ Sidebar: "avatar" }), null, null, () => ({}), ...Array(6), () => mobile, null, null, ' +
    'createCrew, () => ({}), null, () => {}, {}, () => ({}))', {
    window: { __ModuleLoader__: { load: value => { plugin = value } }, localStorage, ...(mobile && { dshDesktop: {} }) },
    EventTarget, Event, CustomEvent, createCrew, mobile,
  })
  const ctx = {
    effect() {}, inject: (_, mount) => mount(ctx),
    connection: { rpc: { call: async (_, method, args) => {
      calls.push([method, args.op, args.action, args.room, args.pinned])
      return { ok: true }
    } } },
    locale: { bind: () => (key, args) => (dict[key] ?? key).replace(/\{(\w+)\}/g, (_, field) => args[field]) },
    slots: {
      inject: (_, mount) => mount(),
      register({ name }, component) { if (name === 'sidebar.session.action') Launcher = component },
    },
  }
  plugin.factory(() => ({
    memo: component => component, createContext: () => ({}),
    createElement(type, props, ...children) {
      if (typeof type === 'function') return type(props)
      const node = { type, ...props, children: children.flat() }
      if (type === 'button') buttons.push(node)
      return node
    },
    useRef: current => ({ current }), useId: () => 'create-menu', useLayoutEffect() {}, useSyncExternalStore: (_, read) => read(),
    useEffect(run, deps) { if (typeof deps[0] === 'boolean') run() },
    useState(initial) {
      if (typeof initial === 'object') return [{ key: JSON.stringify({ op: 'status', crew: wide || undefined }), data }]
      const i = index++
      if (!(i in hooks)) hooks[i] = typeof initial === 'function' ? initial() : initial
      return [hooks[i], value => { hooks[i] = value }]
    },
  })).apply(ctx)
  function render(full = true) {
    index = buttons.length = 0
    wide = full
    return Launcher({ wide, usePanelInfo: () => null })
  }
  const all = action => buttons.filter(b => b['data-memory'] === action)
  return { all, render, data, recent, calls, buttons }
}

test('desktop phone indicator sits beside the assistant toggle even when the list is folded', () => {
  const { render, all, calls } = sidebar('zh', undefined, { SidebarStatus: 'phone-indicator' })
  const heading = wide => render(wide).children.find(row => row?.className === 'mb mb-launch-label')
  const [toggle, phone, search] = heading(true).children
  assert.equal(toggle['aria-expanded'], true)
  assert.equal(phone.type, 'phone-indicator')
  assert.equal(search['data-memory'], 'crew-list')
  toggle.onClick()
  const folded = heading(true)
  assert.equal(folded.children[0]['aria-expanded'], false)
  assert.equal(folded.children[1].type, phone.type)
  assert.equal(all('crew-launch').length, 0)
  assert.equal(heading(false), undefined)
  assert.deepEqual(calls, [])
})

test('quick access remembers its own fold state independently of the assistant list and compact rail', () => {
  const values = new Map()
  const storage = { getItem: key => values.get(key), setItem: (key, value) => values.set(key, value) }
  for (const localStorage of [storage, undefined]) {
    const { all, render, calls } = sidebar('zh', localStorage)
    const toggle = () => all('toggle-panels')[0]
    render()
    assert.equal(toggle()['aria-expanded'], true)
    toggle().onClick()
    render()
    assert.equal(toggle()['aria-expanded'], false)
    assert.equal(all('cobot-launch').length, 1)
    assert.equal(all('crew-launch').length, 3)
    render(false)
    assert.equal(toggle(), undefined)
    render()
    assert.equal(toggle()['aria-expanded'], false)
    assert.deepEqual(calls, [])
  }
  const restored = sidebar('en', storage)
  restored.render()
  assert.equal(restored.all('toggle-panels')[0]['aria-expanded'], false)
  restored.all('toggle-panels')[0].onClick()
  restored.render()
  assert.equal(restored.all('toggle-panels')[0]['aria-expanded'], true)
})

test('the wide sidebar identifies the main assistant without changing its name and cleans all room previews', () => {
  function find(row, className) {
    const nodes = [row]
    for (const node of nodes) {
      if (node?.className?.split(' ').includes(className)) return node
      if (node?.children) nodes.push(...node.children)
    }
  }
  const text = '## 标题 **粗体** `code` #123 C# foo_bar'
  const plain = '标题 粗体 code #123 C# foo_bar'
  for (const [language, badge] of [['zh', '主助手'], ['en', 'Main']]) {
    const { all, render, data, recent } = sidebar(language)
    data.nickname = 'Blue'
    data.preview = { at: Date.now(), text }
    recent[0].author = 'Reviewer'
    recent[0].text = recent[1].text = text
    render()
    const main = all('cobot-launch')[0]
    assert.equal(main.title, 'Blue')
    assert.equal(main['aria-label'], 'Blue')
    assert.ok(main['aria-description'].includes(badge))
    assert.ok(main['aria-description'].includes(plain))
    assert.deepEqual(find(main, 'mb-main-badge').children, [badge])
    assert.deepEqual(find(main, 'mb-chat-snippet').children, [plain])
    assert.equal(main.children[0].size, 32)
    for (const row of all('crew-launch').slice(0, 2)) {
      const summary = row['data-room'] === 'team' ? 'Reviewer · ' + plain : plain
      assert.deepEqual(find(row, 'mb-chat-snippet').children, [summary])
      assert.ok(row['aria-description'].includes(summary))
      assert.equal(find(row, 'mb-main-badge'), undefined)
      assert.equal(row.children[0].style.width, 32)
    }
    assert.equal(data.preview.text, text)
    assert.equal(recent[1].text, text)
    delete data.preview
    render()
    assert.deepEqual(find(all('cobot-launch')[0], 'mb-main-badge').children, [badge])
    render(false)
    assert.equal(find(all('cobot-launch')[0], 'mb-main-badge'), undefined)
    assert.equal(all('crew-launch').length, 0)
  }
})

test('sidebar shows the current private task before chat previews and restores the preview on completion', () => {
  const { all, render, recent } = sidebar('zh')
  const entry = recent[1]
  const summary = () => {
    render()
    return all('crew-launch')[1]['aria-description']
  }
  Object.assign(entry, { text: '最近的消息', attentionCount: 2 })
  assert.match(summary(), /2 项待处理$/)
  Object.assign(entry, { taskState: 'blocked', reviewReason: 'conflict', attentionCount: 1 })
  assert.match(summary(), /合并受阻 · 合并会产生冲突/)
  entry.taskState = 'waiting'
  assert.match(summary(), /等你确认$/)
  Object.assign(entry, { taskState: 'resuming', attentionCount: 0 })
  assert.match(summary(), /继续执行中$/)
  entry.taskState = 'running'
  assert.match(summary(), / · 执行中$/)
  delete entry.taskState
  assert.match(summary(), /最近的消息$/)
})

test('Bot search filters chats in the sidebar and restores the previous tag when closed', () => {
  const { all, render, calls, data } = sidebar('zh')
  const rooms = () => all('crew-launch').map(entry => entry['data-room'])
  const section = () => render().children.find(node => node?.className === 'mb mb-launch-search')
  const field = () => section()?.children[0].children.find(node => node?.type === 'search')
  const hasPrimary = () => section().children.some(node => node?.className === 'mb mb-launch-room')
  render()
  all('crew-tag').find(tag => tag['data-tag'] === 'QA').onClick()
  render()
  assert.deepEqual(rooms(), ['team', 'qa'])
  all('crew-list')[0].onClick()
  assert.equal(field().autoFocus, true)
  assert.equal(hasPrimary(), true)
  assert.deepEqual(rooms(), ['team', 'qa', 'writer'])
  for (const [value, expected] of [['＃ｑａ', ['team', 'qa']], ['Team', ['team']], ['WRITER', ['writer']], ['none', []]]) {
    field().onChange({ target: { value } })
    assert.equal(hasPrimary(), false)
    assert.deepEqual(rooms(), expected)
  }
  data.readOnly = true
  field().onChange({ target: { value: 'writer' } })
  render()
  assert.deepEqual(rooms(), ['writer'])
  assert.equal(all('crew-pin').length, 0)
  all('crew-search-close')[0].onClick()
  assert.equal(field(), undefined)
  assert.deepEqual(rooms(), ['team', 'qa'])
  assert.deepEqual(calls, [])
})

test('sidebar filters bots and groups by tag and pins rooms without switching chats', async () => {
  const { all, render, data, recent, calls, buttons } = sidebar()
  const rooms = () => all('crew-launch').map(b => b['data-room'])
  render()
  assert.deepEqual(all('crew-launch').map(b => b.title), ['Team', 'Reviewer · ｑａ', 'Writer'])
  const reviewer = all('crew-launch')[1]
  assert.equal(reviewer['aria-label'], 'Reviewer')
  assert.match(reviewer['aria-description'], /ｑａ/)
  recent[1].attentionCount = 1
  recent[1].text = 'Previous answer'
  render()
  assert.match(all('crew-launch')[1]['aria-description'], /ｑａ.*center.attentionCount/)
  delete recent[1].attentionCount
  render()
  assert.match(all('crew-launch')[1]['aria-description'], /ｑａ.*Previous answer/)
  assert.deepEqual(all('crew-tag').map(b => b['data-tag']).sort(), ['', 'QA', '研发'])
  all('crew-tag').find(b => b['data-tag'] === 'QA').onClick()
  render()
  assert.deepEqual(rooms(), ['team', 'qa'])
  assert.equal(all('cobot-launch').length, 1)
  assert.equal(all('crew-list').length, 1)
  all('crew-tag').find(b => b['aria-pressed']).onClick()
  render()
  assert.deepEqual(rooms(), ['team', 'qa', 'writer'])
  all('crew-tag').find(b => b['data-tag'] === 'QA').onClick()
  render()
  for (const pin of all('crew-pin')) await pin.onClick()
  assert.deepEqual(calls, [
    ['cobot/cobot', 'crew', 'pin', 'team', false],
    ['cobot/cobot', 'crew', 'pin', 'qa', true],
  ])
  data.readOnly = true
  recent[0].tags = ['研发']
  recent[1].tags = []
  render()
  assert.equal(all('crew-pin').length, 0)
  assert.equal(all('crew-tag')[0]['aria-pressed'], true)
  assert.deepEqual(rooms(), ['team', 'qa', 'writer'])
  recent[1].tags = ['QA']
  render()
  assert.equal(all('crew-tag')[0]['aria-pressed'], true)
  const fold = () => buttons.find(b => !b['data-memory'] && typeof b['aria-expanded'] === 'boolean')
  fold().onClick()
  render()
  assert.equal(all('crew-tag').length, 0)
  assert.equal(all('cobot-launch').length, 0)
  fold().onClick()
  render(false)
  assert.equal(all('crew-tag').length, 0)
  recent[0].tags = recent[1].tags = []
  render()
  assert.equal(all('crew-tag').length, 0)
  assert.equal(rooms().length, 3)
})

test('multi-select is only offered for visible bots on a writable wide sidebar', () => {
  const { all, render, data, calls } = sidebar('zh')
  const select = () => all('crew-select')[0]
  render()
  assert.equal(select()['aria-label'], '多选 Bot')
  assert.equal(select().title, select()['aria-label'])
  assert.deepEqual(select().children.map(child => child.type), ['svg'])
  assert.equal(select().children[0].stroke, all('crew-list')[0].children[0].stroke)
  all('crew-tag').find(tag => tag['data-tag'] === '研发').onClick()
  render()
  assert.equal(select(), undefined, 'the current tag only contains a group')
  all('crew-tag').find(tag => tag['data-tag'] === 'QA').onClick()
  render()
  assert.ok(select(), 'group membership does not prevent creating another group')
  render(false)
  assert.equal(select(), undefined)
  data.readOnly = true
  render()
  assert.equal(select(), undefined)
  assert.deepEqual(calls, [])
})

test('only Bot rows expose settings and deletion, including protected and read-only Bots', () => {
  const { all, render, data, recent, calls } = sidebar()
  render()
  assert.deepEqual(all('crew-room-actions').map(b => b['data-room']), ['cobot', 'qa', 'writer'])
  assert.ok(all('crew-room-actions').every(b => b['aria-haspopup'] === 'menu' && b['aria-expanded'] === false))
  assert.ok(all('crew-room-actions')[1]['aria-label'].includes('crew.rowActions'))
  assert.equal(all('crew-row-settings').length, 3)
  assert.deepEqual(all('crew-row-remove').map(b => b['aria-description']), ['crew.mainRemoveBlocked', 'crew.inGroup', undefined])
  for (const item of all('crew-row-remove').slice(0, 2)) item.onClick()
  assert.equal(calls.length, 0)
  recent[2].running = true
  render()
  assert.equal(all('crew-row-remove')[2]['aria-description'], 'crew.replying')
  data.readOnly = true
  render()
  assert.deepEqual(all('crew-row-remove').slice(1).map(b => b['aria-description']), ['error.read_only', 'error.read_only'])
  render(false)
  assert.equal(all('crew-room-actions').length, 0)
})

test('the sidebar batches visible sessions and retries only a pending delivery without reading task text', async () => {
  const calls = []
  let Badge, load
  registerAssignments({
    ctx: { slots: { inject: (_, mount) => mount(), register({ name }, component) {
      if (name === 'sidebar.session.row.trailing') Badge = component
    } } },
    useView(method) { load = method; return {} },
    async call(method, args) {
      calls.push([method, args])
      return calls.length === 1 ? { sessionIds: ['assigned'], pending: ['early', 'hidden'],
        sources: { assigned: '小研', ordinary: 'unavailable' } } : { sessionIds: ['early'] }
    },
  })
  assert.equal(Badge({ sessionId: 'assigned' }), null)
  const active = new AbortController().signal
  const hidden = new AbortController()
  const early = load({ sessionId: 'early' }, active)
  const closing = load({ sessionId: 'hidden' }, hidden.signal)
  const delegated = { archived: false, source: '小研' }
  assert.deepEqual(await Promise.all([
    load({ sessionId: 'assigned' }, active), load({ sessionId: 'ordinary' }, active),
    load({ sessionId: 'gone' }, AbortSignal.abort()), load({ sessionId: 'assigned' }, active),
  ]), [delegated, false, false, delegated])
  hidden.abort()
  assert.deepEqual(await Promise.all([early, closing]), [{ archived: false, source: undefined }, false])
  assert.deepEqual(calls, [
    ['cobot', { op: 'assignments', sessionIds: ['early', 'hidden', 'assigned', 'ordinary'] }],
    ['cobot', { op: 'assignments', sessionIds: ['early'] }],
  ])
})

test('sidebar hides only archived assignments and drops the style on restore or lookup failure', async t => {
  const css = globalThis.CSS
  globalThis.CSS = { escape: value => value.replaceAll('"', '\\"') }
  t.after(() => { if (css) globalThis.CSS = css; else delete globalThis.CSS })
  let Badge, Hover, data
  const id = 'delegated"row'
  let result = { sessionIds: [id], archived: [id, 'other'] }
  const lookup = registerAssignments({
    ctx: { slots: { inject: (_, mount) => mount(), register({ name }, component) {
      if (name === 'sidebar.session.row.trailing') Badge = component
      if (name === 'sidebar.session.row.hover') Hover = component
    } } },
    h: (type, props, ...children) => ({ type, props, children }),
    t: (key, args) => args ? key + ' ' + args.name : key, icon: (name, size) => ({ name, size }),
    useView: () => ({ data }),
    async call() { if (!result) throw Error('unavailable'); return result },
  })
  const signal = new AbortController().signal
  async function render(sessionId) {
    data = await lookup({ sessionId }, signal)
    return Badge({ sessionId })
  }
  const suppressed = await render(id)
  assert.equal(suppressed.type, 'style')
  assert.ok(suppressed.children[0].includes('session:delegated\\"row'))
  assert.match(suppressed.children[0], /:not\(\[aria-selected="true"\]\)/)
  assert.equal(Hover({ sessionId: id }), null)
  assert.equal(await render('other'), null)
  result = { sessionIds: [id], archived: [] }
  const badge = await render(id)
  assert.equal(badge.props['data-memory'], 'assignment-badge')
  assert.equal(badge.props['aria-label'], 'assignment')
  assert.deepEqual(badge.children, [{ name: 'tree', size: 16 }])
  result.sources = { [id]: '研发群' }
  const named = await render(id)
  assert.equal(named.props.title, 'assignmentFrom 研发群')
  assert.equal(named.props['aria-label'], named.props.title)
  assert.equal(Hover({ sessionId: id }).children[1].children[0], named.props.title)
  result = null
  assert.equal(await render(id), null)
  assert.equal(Hover({ sessionId: id }), null)
})

test('the turn tail batches completed turns including automatic context and drops unmounted replies', async () => {
  const calls = []
  let Tail, load
  createReceipts({
    ctx: {
      slots: {
        inject: (_, mount) => mount(),
        register: ({ name }, component) => {
          assert.equal(name, 'conversation.chat.turnTail')
          Tail = component
        },
      },
    },
    React: { useState: (initial) => [initial] },
    h: (component, props) => component(props),
    useView: (method) => {
      load = method
      return {}
    },
    call: async (method, { sessionId, sequences }) => {
      assert.equal(method, 'receipts')
      calls.push([sessionId, sequences])
      return { receipts: { 6: ['first'] } }
    },
  })
  const tail = (name) => {
    const data = new Map([['assistant-step', { blocks: [{ kind: 'tool-call', name }] }]])
    Tail({ sessionId: 'A', seq: 6, turn: { end: { seq: 8 }, steps: [{ data }] } })
  }
  Tail({ sessionId: 'A', seq: 6, turn: { steps: [] } })
  assert.equal(load, undefined)
  Tail({ sessionId: 'A', seq: 6, turn: { end: { seq: 8 }, steps: [] } })
  assert.equal(typeof load, 'function')
  load = undefined
  tail('skill')
  assert.equal(typeof load, 'function')
  load = undefined
  tail('memory_note')
  assert.equal(typeof load, 'function')
  tail('memory_search')
  const active = new AbortController().signal
  const pages = await Promise.all([
    load({ sessionId: 'A', seq: 6 }, active),
    load({ sessionId: 'A', seq: 7 }, AbortSignal.abort()),
    load({ sessionId: 'A', seq: 8 }, active),
    load({ sessionId: 'B', seq: 3 }, active),
  ])
  assert.deepEqual(calls, [
    ['A', [6, 8]],
    ['B', [3]],
  ])
  assert.deepEqual(pages, [['first'], [], [], []])
})

test('note lookups count as reads in both the receipt title and source list', () => {
  const data = [
    { scopeId: 'global', kind: 'note', entry: 'notes/a.md', read: true },
    { scopeId: 'global', kind: 'note', entry: 'notes/b.md', read: false },
    { scopeId: 'global', kind: 'note', entry: 'notes/c.md', action: 'correct' },
    { scopeId: 'global', kind: 'summary', entry: 'SUMMARY.md', automatic: true },
  ]
  const Receipt = createReceipts({
    ctx: { slots: { inject() {} } },
    React: { useState: initial => [initial === '' ? 'opened' : initial] },
    h: (_, __, ...children) => children.flat().filter(Boolean).join(' '),
    useView: () => ({ data }),
    t: (key, args) => key + (args?.count || ''),
  })
  const text = Receipt({ sessionId: 'A', seq: 3 })
  assert.match(text, /lookupMany2 · receiptIncluded1 · receiptCorrected/)
  assert.match(text, /summary.*receiptAutomatic/)
  assert.match(text, /readBody.*searchHit.*receiptCorrected/)
  assert.doesNotMatch(text, /receiptSaved/)
})

test('a loaded skill opens the approved version after rechecking the receipt', async () => {
  const skill = { scope: 'project', scopeId: 'p', kind: 'skill', entry: 'cobot-learned-test', read: true }
  const data = [skill, { scopeId: 'global', kind: 'note', entry: 'notes/a.md', read: true }]
  let open
  const targets = []
  const Receipt = createReceipts({
    ctx: { slots: { inject() {} } },
    React: { useState: initial => [initial === '' ? 'opened' : initial, () => {}] },
    h: (_, props, ...children) => {
      if (props?.key === skill.entry) open = props.onClick
      return children.flat().filter(Boolean).join(' ')
    },
    useView: () => ({ data }),
    t: (key, args) => key + (args?.count || ''),
    call: async () => ({ receipts: { 3: data } }),
    openSkills: target => targets.push(target),
  })
  const text = Receipt({ sessionId: 'A', seq: 3 })
  assert.match(text, /skillLoadedOne1 · lookupOne1/)
  assert.match(text, /cobot-learned-test.*receiptSkill/)
  await open()
  assert.equal(targets[0].entry, skill.entry)
  assert.equal(targets[0].sessionId, 'A')
  assert.equal(targets[0].proposal, false)
  data.shift()
  await open()
  assert.equal(targets.length, 1)
})

test('skill review rechecks workspace, session, scope and read-only access independently of learning', async t => {
  const { ctx, services, ws, call, memory } = example(t)
  const sessionId = 'owner'
  ctx.agents = new Map([[sessionId, { session: { id: sessionId, header: { cwd: ws.path } } }]])
  ctx.workingDirectory = { get: session => session.header.cwd }
  const target = { workspaceId: ws.id, path: ws.path }
  const scope = memory.project(ws.path).id
  const name = 'cobot-learned-release'
  await call('configure', { setting: 'skillsEnabled', value: true })
  memory.skills.propose(scope, { name, description: 'Release', body: 'Run checks.' },
    { sessionId, start: 1, end: 4, time: 7, origin: 'user' }, false)
  const { items: [draft] } = await call('skills', { op: 'list', sessionId })
  const approve = { ...target, op: 'approve', scope, name, version: draft.version }
  assert.equal((await call('skills', { op: 'counts' })).total, 1)
  await assert.rejects(call('skills', { ...approve, scope: 'global' }))
  services.remoteAccess = { allows: grant => grant.kind !== 'workspace' }
  assert.equal((await call('skills', { op: 'counts' })).total, 0)
  await assert.rejects(call('skills', { op: 'list', sessionId }))
  await assert.rejects(call('skills', approve))
  delete services.remoteAccess
  services.sandboxPolicy = { resolve: () => ({ mode: 'read-only' }) }
  await assert.rejects(call('skills', approve))
  delete services.sandboxPolicy
  assert.ok((await call('skills', approve)).items[0].active)
  memory.skills.propose(scope, { name, description: 'Release', body: 'Run extra checks.' },
    { sessionId, start: 5, end: 7, time: 10, origin: 'user' }, false)
  await call('configure', { setting: 'skillsEnabled', value: false })
  const list = () => call('skills', { ...target, op: 'list' })
  const paused = await list()
  assert.equal(paused.enabled, true)
  assert.equal(paused.readOnly, false)
  assert.equal(paused.items[0].origin, 'learned')
  assert.equal(paused.items[0].active.body, 'Run checks.')
  assert.equal(paused.items[0].draft.body, 'Run extra checks.')
  assert.equal(memory.skills.list(scope, true)[0].active.body, 'Run checks.')
  assert.equal((await call('skills', { op: 'counts' })).total, 0)
  const reviewed = await call('skills', { ...approve, version: paused.items[0].version })
  assert.equal(reviewed.items[0].active.body, 'Run extra checks.')
  services.remoteAccess = { allows: grant => grant.kind !== 'session' }
  assert.deepEqual((await list()).items, [])
  services.remoteAccess = { allows: grant => grant.kind !== 'workspace' }
  await assert.rejects(list(), /project_unavailable/)
  delete services.remoteAccess
  memory.enable(scope, false)
  const disabled = await list()
  assert.equal(disabled.enabled, false)
  assert.deepEqual(disabled.items, [])
  await assert.rejects(call('skills', { ...approve, version: reviewed.items[0].version }), /project_unavailable/)
})

test('the skills page shows bundled and personal skills and binds fresh projects only on save', async t => {
  const { ws, call, memory } = example(t)
  const settings = await call('settings')
  assert.equal(settings.skillsEnabled, false)
  assert.deepEqual(settings.bundledSkills, ['cobot-avatar-creator', 'cobot-relay-deploy'])
  const target = { workspaceId: ws.id, path: ws.path }
  const list = await call('skills', { ...target, op: 'list' })
  assert.equal(list.scope, null)
  assert.equal(list.cwd, ws.path)
  assert.equal(list.enabled, true)
  assert.equal(list.readOnly, false)
  assert.deepEqual(list.items, [])
  assert.equal(memory.projects.boundId(ws.path), undefined)
  const install = { ...target, scope: null, cwd: list.cwd, op: 'install',
    name: 'review', description: 'Review', body: 'Run checks.' }
  await assert.rejects(call('skills', { ...install, cwd: '/moved' }), /project_unavailable/)
  await assert.rejects(call('skills', { ...install, name: '../escape' }), /invalid_input/)
  assert.equal(memory.projects.boundId(ws.path), undefined)
  const saved = await call('skills', install)
  assert.equal(saved.scope, memory.projects.boundId(ws.path))
  assert.equal(saved.items[0].origin, 'installed')
  assert.equal(saved.items[0].active.body, 'Run checks.')
  await assert.rejects(call('skills', install), /project_unavailable/)

  const personal = { scope: 'global', op: 'list' }
  await call('skills', { scope: 'global', op: 'create', name: 'release', description: 'Release', body: 'Test.' })
  const created = (await call('skills', personal)).items[0]
  assert.equal(created.origin, 'created')
  assert.equal(created.active.body, 'Test.')
  await call('configure', { setting: 'enabled', value: false })
  const disabled = await call('skills', personal)
  assert.equal(disabled.enabled, false)
  assert.deepEqual(disabled.items, [])
})

test('the skill catalog exposes only summaries from accessible bound scopes and rechecks source access', async t => {
  const { ctx, call, memory, services, ws, workspaces } = example(t)
  ctx.agents = new Map()
  const fresh = { id: 'fresh', title: 'Fresh', path: tempDirectory('fresh-') }
  workspaces.push({ ...ws, id: 'duplicate' }, fresh)
  const scope = memory.project(ws.path).id
  const name = 'cobot-learned-release'
  memory.skills.change('global', { op: 'create', name, description: 'Personal', body: 'Private personal steps.' })
  memory.skills.change(scope, { op: 'install', name, description: 'Project', body: 'Private project steps.' })
  await memory.update({ skillsEnabled: true })
  memory.skills.propose(scope, { name, description: 'Update', body: 'Private new steps.' },
    { sessionId: 'writer', start: 1, end: 4, time: 7, origin: 'user' }, false)
  await memory.update({ skillsEnabled: false })
  const catalog = async () => (await call('skills', { op: 'catalog' })).rows
  const [personal] = memory.skills.list('global')
  const [project] = memory.skills.list(scope)
  const rows = await catalog()
  assert.deepEqual(rows, [
    { scope: 'global', items: [{ id: personal.id, version: personal.version, name, mode: 'auto',
      origin: 'created', active: { description: 'Personal' } }] },
    { scope, workspaceId: ws.id, workspacePath: ws.path, items: [{ id: project.id, version: project.version,
      name, mode: 'auto', origin: 'installed', active: { description: 'Project' }, draft: { description: 'Update' } }] },
  ])
  assert.equal(memory.projects.boundId(fresh.path), undefined)
  services.remoteAccess = { allows: grant => grant.id !== 'writer' }
  const [item] = (await catalog())[1].items
  assert.equal(item.draft, undefined)
  assert.deepEqual(item.active, { description: 'Project' })
  services.remoteAccess = { allows: grant => grant.kind !== 'workspace' }
  assert.deepEqual(await catalog(), [rows[0]])
  delete services.remoteAccess
  memory.enable(scope, false)
  assert.deepEqual(await catalog(), [rows[0]])
  await memory.update({ enabled: false })
  assert.deepEqual(await catalog(), [])
})

function localSkillsFixture(t) {
  const { ctx, memory, services, ws } = example(t)
  const home = tempDirectory('skill-home-')
  const key = process.platform === 'win32' ? 'USERPROFILE' : 'HOME'
  const previous = process.env[key]
  process.env[key] = home
  t.after(() => {
    if (previous === undefined) delete process.env[key]
    else process.env[key] = previous
  })
  const dispatch = uiDispatcher(ctx, memory, {})
  const local = args => dispatch('skills', args, new AbortController().signal, true)
  function write(root, name, body, folder = name) {
    const dir = join(root, '.claude', 'skills', folder)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'SKILL.md'), `---\nname: ${name}\ndescription: Check ${name}\n---\n${body}`)
  }
  return { memory, ws, services, home, local, write, dispatch }
}

test('desktop local import previews by identity and validates the whole selection before binding', async t => {
  const { ws, home, memory, write, local } = localSkillsFixture(t)
  write(home, 'release', 'Private release steps.')
  write(ws.path, 'review', 'Private review steps.')
  const target = { workspaceId: ws.id, path: ws.path, scope: null, cwd: ws.path }
  const scan = extra => local({ ...target, op: 'scanLocal', ...extra })
  const install = ids => local({ ...target, op: 'installLocal', ids })
  assert.equal(memory.settings().skillsEnabled, false)
  const { items } = await scan()
  assert.deepEqual(items.map(row => row.source), ['claude', 'project'])
  assert.ok(items.every(row => !('body' in row)))
  assert.ok(!JSON.stringify(items).includes(home) && !JSON.stringify(items).includes(ws.path))
  const [first, second] = items.map(row => row.id)
  assert.deepEqual(await scan({ preview: second }), { body: 'Private review steps.' })
  await assert.rejects(scan({ path: home }), /project_unavailable/)
  await assert.rejects(scan({ preview: join(home, 'SKILL.md') }), /conflict/)
  for (const ids of [[], [first, first], Array.from({ length: 401 }, (_, i) => String(i))])
    await assert.rejects(install(ids), /invalid_input/)
  write(ws.path, 'review', 'Revised steps.')
  await assert.rejects(scan({ preview: second }), /conflict/)
  await assert.rejects(install([first, second]), /conflict/)
  assert.equal(memory.projects.boundId(ws.path), undefined)
  const revised = (await scan()).items[1].id
  assert.deepEqual(await install([revised]), { added: 1, failed: [] })
  const saved = memory.skills.list(memory.projects.boundId(ws.path))
  assert.equal(saved.length, 1)
  assert.equal(saved[0].origin, 'installed')
  assert.equal(saved[0].active.body, 'Revised steps.')
  assert.equal(saved[0].linked, true)
  write(ws.path, 'review', 'Latest steps.')
  assert.equal(memory.skills.list(memory.projects.boundId(ws.path))[0].active.body, 'Latest steps.')
})

test('the desktop picker grants only the reviewed folder and shows unavailable links without exposing paths', async t => {
  const { services, local, dispatch, memory, ws } = localSkillsFixture(t)
  const folder = tempDirectory('picker-')
  const file = join(folder, 'SKILL.md')
  const write = body => writeFileSync(file, '---\nname: travel\ndescription: A trip\n---\n' + body)
  write('Plan first.')
  let selected = folder
  services.directoryPicker = { capability: () => ({ kind: 'native', pick: async () => selected }) }
  const pick = { scope: 'global', op: 'pickFolder' }
  const add = { scope: 'global', op: 'linkFolder' }
  await assert.rejects(dispatch('skills', pick, new AbortController().signal, false), /unavailable/)
  await assert.rejects(local({ ...add, folder, token: file }), /conflict/)
  const first = await local(pick)
  assert.equal(first.body, 'Plan first.')
  assert.ok(!JSON.stringify(first).includes(folder))
  write('Revised plan.')
  await assert.rejects(local({ ...add, token: first.token }), /conflict/)
  const { token } = await local(pick)
  await assert.rejects(local({ op: 'linkFolder', workspaceId: ws.id, path: ws.path, scope: null, cwd: ws.path, token }), /conflict/)
  assert.deepEqual(await local({ ...add, token }), { added: 1, failed: [] })
  await assert.rejects(local({ ...add, token }), /conflict/)
  selected = null
  assert.equal(await local(pick), null)
  const catalog = async () => (await local({ op: 'catalog' })).rows[0].items[0]
  const item = await catalog()
  assert.ok(item.linked && item.active && !item.unavailable)
  const detail = { op: 'list', scope: 'global', detail: item.name }
  assert.match((await local(detail)).items[0].sourcePath, /picker-.*\/SKILL.md$/)
  const web = await dispatch('skills', detail, new AbortController().signal, false)
  assert.equal(web.items[0].sourcePath, undefined)
  assert.ok(!JSON.stringify(await local({ scope: 'global', op: 'list' })).includes(folder))
  renameSync(file, file + '.old')
  const missing = await catalog()
  assert.ok(missing.linked && missing.unavailable && !missing.active)
  assert.equal(memory.skills.list('global', true).length, 0)
  renameSync(file + '.old', file)
  assert.equal((await catalog()).id, item.id)
  await local({ scope: 'global', name: item.name, version: item.version, op: 'remove' })
  assert.match(readFileSync(file, 'utf8'), /Revised plan/)
})

test('desktop imports refuse same-name selections, preserve existing files and report partial success', async t => {
  const { home, local, memory, write } = localSkillsFixture(t)
  write(home, 'release', 'Replacement.')
  write(home, 'release', 'Different source.', 'other')
  write(home, 'review', 'New steps.')
  memory.skills.change('global', { op: 'create', name: 'release', description: 'Keep', body: 'Original.' })
  const { items } = await local({ scope: 'global', op: 'scanLocal' })
  const install = ids => local({ scope: 'global', op: 'installLocal', ids })
  await assert.rejects(install(items.map(row => row.id)), /conflict/)
  assert.equal(memory.skills.list('global').length, 1)
  assert.deepEqual(await install([items[2].id, items[0].id]), { added: 1, failed: ['release'] })
  assert.deepEqual(memory.skills.list('global').map(item => item.active.body), ['Original.', 'New steps.'])
})

test('desktop imports recheck workspace access after scanning and disallow read-only operations', async t => {
  const { ws, memory, write, local, services } = localSkillsFixture(t)
  write(ws.path, 'review', 'Review steps.')
  const scan = { op: 'scanLocal', workspaceId: ws.id, path: ws.path, scope: null, cwd: ws.path }
  const install = { ...scan, op: 'installLocal', ids: [(await local(scan)).items[0].id] }
  services.sandboxPolicy = { resolve: () => ({ mode: 'read-only' }) }
  await assert.rejects(local(scan), /read_only/)
  await assert.rejects(local(install), /read_only/)
  delete services.sandboxPolicy
  services.skills = { list() {
    services.remoteAccess = { allows: grant => grant.kind !== 'workspace' }
    return []
  } }
  await assert.rejects(local(install), /project_unavailable/)
  await assert.rejects(local(scan), /project_unavailable/)
  assert.equal(memory.projects.boundId(ws.path), undefined)
})

test('model routes require explicit cross-provider consent and never return adapter options', async (t) => {
  const { call, memory, services } = example(t)
  assert.deepEqual(await call('models'), [{ provider: 'other', model: 'small', name: 'Small' }])
  const source = { provider: 'chat', model: 'default' }
  const route = { provider: 'other', model: 'small' }
  await call('configure', { setting: 'memory', ...route })
  assert.deepEqual(memory.route('memory', source), source)
  await call('configure', { setting: 'memory', ...route, allowCrossProvider: true })
  assert.deepEqual(memory.route('memory', source), route)
  await call('configure', { setting: 'memory' })
  assert.equal(memory.settings().allowCrossProvider, false)
  await assert.rejects(call('configure', { setting: 'memory', allowCrossProvider: true }))
  await assert.rejects(call('configure', { setting: 'cobot', ...route, allowCrossProvider: true }))
  await assert.rejects(call('configure', { setting: 'memory', ...route, model: 'other' }))
  services.llm.resolveCallConfig = () => {
    services.remoteAccess = { allows: () => false }
  }
  await assert.rejects(call('configure', { setting: 'memory', ...route, allowCrossProvider: true }))
  assert.equal(memory.settings().allowCrossProvider, false)
})

test('the CoBot composer follows DSH or a saved override independently of memory', async t => {
  const { call, services, memory } = example(t)
  const host = { provider: 'primary', model: 'large' }
  const small = { provider: 'other', model: 'small' }
  services.agentDefaultModel = { currentSelection: () => ({ ...host, token: 'private' }) }
  const view = async () => (await call('cobot', { op: 'view' })).cobotModel
  assert.equal((await call('cobot', { op: 'status' })).cobotModel, undefined)
  assert.deepEqual(await view(), { ...host, isDefault: true })
  await call('configure', { setting: 'cobot', ...small })
  assert.deepEqual(await view(), { ...small, isDefault: false })
  assert.deepEqual(memory.route('cobot'), small)
  assert.deepEqual(memory.route('memory'), host)
  await assert.rejects(call('configure', { setting: 'cobot', ...small, model: 'missing' }), { code: 'model_unavailable' })
  assert.deepEqual(await view(), { ...small, isDefault: false })
  await call('configure', { setting: 'cobot' })
  host.model = 'updated'
  assert.deepEqual(await view(), { ...host, isDefault: true })
  assert.deepEqual(memory.route('cobot'), host)
  await call('configure', { setting: 'cobotEnabled', value: false })
  assert.equal(await view(), undefined)
})

test('the main composer shows the host effort, validates changes and discards provider metadata', async t => {
  const { call, memory, services } = example(t)
  const route = { provider: 'other', model: 'small' }
  services.agentDefaultModel = { currentSelection: () => ({ ...route, reasoningEffort: 'low', private: 'hidden' }) }
  services.llm.resolveModelInfo = (provider, model) => {
    assert.deepEqual({ provider, model }, route)
    return { reasoning: { defaultEffort: 'low', efforts: [{ id: 'high', name: 'High', private: 'hidden' },
      { id: 'low' }] }, private: 'hidden' }
  }
  services.llm.resolveCallConfig = config => {
    if (config.reasoningEffort === 'bad') throw { code: 'UNSUPPORTED_REASONING_EFFORT' }
    return { ...config, reasoningEffort: config.reasoningEffort || 'low', private: 'hidden' }
  }
  const view = async () => (await call('cobot', { op: 'view' })).cobotModel
  assert.deepEqual(await view(), { ...route, reasoningEffort: 'low', isDefault: true })
  assert.deepEqual(await call('modelEfforts', route), {
    defaultEffort: 'low', efforts: [{ id: 'high', name: 'High' }, { id: 'low', name: 'low' }],
  })
  await call('configure', { setting: 'cobot', ...route, reasoningEffort: 'high' })
  assert.deepEqual(await view(), { ...route, reasoningEffort: 'high', isDefault: false })
  await assert.rejects(call('configure', { setting: 'cobot', ...route, reasoningEffort: 'bad' }),
    { code: 'unsupported_reasoning_effort' })
  assert.equal(memory.route('cobot').reasoningEffort, 'high')
  await call('configure', { setting: 'cobot', ...route })
  assert.deepEqual(await view(), { ...route, isDefault: false })
  await assert.rejects(call('configure', { setting: 'memory', ...route, reasoningEffort: 'high' }))
})

test('scope diagnostics list only a bounded set of invalid filenames, including during cleanup', async (t) => {
  const { call, memory, ws } = example(t)
  const names = Array.from({ length: 10 }, (_, i) => 'notes/draft-' + i + '.md')
  for (const name of names) writeFileSync(join(memory.state.directory, 'global', name), 'private draft content')
  const personal = { scope: 'global' }
  assert.deepEqual((await call('scope', personal)).skipped, names.slice(0, 8))
  memory.files.forget('global', [{ sessionId: 'private-session', start: 1, end: 2 }])
  const status = await call('scope', personal)
  assert.equal(status.pending, true)
  assert.deepEqual(status.skipped, names.slice(0, 8))
  assert.doesNotMatch(JSON.stringify(status), /private draft content|private-session/)
  const project = await call('scope', { workspaceId: ws.id, path: ws.path })
  assert.equal(project.pending, false)
  assert.deepEqual(project.skipped, [])
})

test('settings report backoff and slow retries and only retry the authorized scope', async (t) => {
  const { call, memory, ws, services } = example(t)
  const workspace = { workspaceId: ws.id, path: ws.path }
  const { scope, cwd } = await call('scope', workspace)
  const target = { ...workspace, scope, cwd }
  const { jobs } = memory.pipeline
  const extraction = { scope, kind: 'extract', session: 'private-session' }
  const cleanup = { scope: 'global', kind: 'clean', session: '' }
  const fail = (job) =>
    assert.rejects(
      jobs.run(job, false, async () => {
        throw new SyntaxError('private content')
      })
    )
  const started = Date.now()
  await fail(extraction)
  const [waiting] = (await call('scope', workspace)).errors
  assert.ok(waiting.retry >= started + 60_000)
  assert.deepEqual(waiting, { kind: 'extract', code: 'invalid_json', failures: 1, retry: waiting.retry })
  for (let i = 1; i < 4; i++) await fail(extraction)
  await fail(cleanup)
  const [delayed] = (await call('scope', workspace)).errors
  assert.equal(delayed.failures, 4)
  assert.ok(delayed.retry >= started + 6 * 60 * 60_000)
  await assert.rejects(call('retry', { ...target, scope: 'global' }), /project_unavailable/)
  await assert.rejects(call('retry', { ...target, cwd: '/changed' }), /project_unavailable/)
  services.sandboxPolicy = { resolve: () => ({ mode: 'read-only' }) }
  await assert.rejects(call('retry', target), /read_only/)
  assert.equal(jobs.ready(extraction), false)
  delete services.sandboxPolicy
  await call('retry', target)
  assert.equal(jobs.ready(extraction), true)
  assert.deepEqual((await call('scope', workspace)).errors, [])
  assert.equal(jobs.ready(cleanup), false)
  assert.equal((await call('scope', { scope: 'global' })).errors[0].kind, 'clean')
})

test('the settings panel localizes job status, filenames and the retry action in both languages', async (t) => {
  const { call } = example(t)
  const settings = await call('settings')
  const scope = await call('scope', { scope: 'global' })
  scope.pending = true
  scope.skipped = ['notes/draft.md']
  scope.errors = [
    { kind: 'clean', code: 'provider_unavailable', failures: 4, retry: null },
    { kind: 'organize', code: 'invalid_json', failures: 1, retry: 123 },
    { kind: 'extract', code: 'model_auth', failures: 1, paused: true, route: { provider: 'studio', model: 'mini' } },
  ]
  for (const language of ['zh', 'en']) {
    const dict = JSON.parse(readFileSync(new URL('../locale/' + language + '.json', import.meta.url), 'utf8')).ui
    const translate = (key, args) => dict[key].replace(/\{(\w+)\}/g, (_, name) => args[name])
    const actions = []
    let retry
    // Render the actual settings components without starting a browser.
    const Page = createHub({
      getRequest: () => ({ tab: 'preferences' }),
      consume: () => {},
      createLibrary: ({ Preferences }) => (request, overrides) => Preferences({ request, settings: { ...settings, ...overrides } }),
      Mark: () => '',
      React: { useState: (initial) => [typeof initial === 'function' ? initial() : initial, () => {}], useEffect: fn => fn(),
        useRef: () => ({ current: null }) },
      h(type, props, ...children) {
        if (typeof type === 'function') return type({ ...props, children })
        if (type === 'button' && children[0] === dict.retry) retry = props
        return children.flat(Infinity).filter(Boolean).join(' ')
      },
      t: translate,
      date: (value) => 'date-' + value,
      Problem: () => '',
      useView: (key, input) => ({ data: input?.op === 'projects' ? [] : { settings, scope, models: [] }[key] }),
      useAction: () => ({ busy: false, run: (...args) => actions.push(args) }),
    })
    const render = () => Page({ tab: 'workspaces' })
    scope.readOnly = false
    const text = render()
    for (const key of ['cleaning', 'job.clean', 'job.organize', 'job.extract', 'providerMissing', 'retry',
      'memoryFailure.invalid_json', 'memoryFailure.model_auth', 'memoryAdvice.auth', 'memoryPaused'])
      assert.ok(text.includes(dict[key]), key)
    assert.match(text, /studio \/ mini/)
    assert.ok(text.includes(translate('invalidFiles', { files: 'notes/draft.md' })))
    assert.ok(text.includes(translate('pausedAfter', { count: 4 })))
    assert.ok(text.includes(translate('retryAt', { date: 'date-123' })))
    assert.doesNotMatch(text, /provider_unavailable|\{(files|date|count)\}/)
    assert.equal(retry.disabled, false)
    retry.onClick()
    assert.deepEqual(actions, [['retry', { scope: 'global', cwd: undefined }]])
    scope.readOnly = true
    render()
    assert.equal(retry.disabled, true)
    const models = (memory, allowCrossProvider = false) =>
      Page({ tab: 'models' }, { enabled: true, cobotEnabled: false, memory, allowCrossProvider })
    const chosen = { provider: 'studio', model: 'mini' }
    assert.ok(models().includes(dict.memoryFollowChat))
    assert.ok(models(chosen).includes(dict.memorySameProvider))
    assert.ok(!models(chosen, true).includes(dict.memorySameProvider))
    assert.ok(models(chosen, true).includes(dict.crossHint))
    assert.ok(!Page({ tab: 'models' }, { enabled: true, cobotEnabled: true }).includes(dict.dailyBudget))
    const limits = Page({ tab: 'limits' }, { enabled: false, cobotEnabled: true })
    assert.ok(limits.includes(dict.budgetHint))
    assert.ok(limits.includes(translate('dailyBudgetHint', { count: 24 })))
    assert.ok(limits.includes(translate('taskBudgetHint', { count: 12 })))
    assert.ok(!limits.includes(dict.memoryModel))
    assert.ok(Page({ tab: 'limits' }, { cobotEnabled: false }).includes(dict['prefs.enableLimits']))
    assert.ok(Page({ tab: 'models' }, { enabled: false, cobotEnabled: true }).includes(dict.enableForModels))
  }
})

async function workspaceGrants(call) {
  const { workspaces } = await call('settings')
  return Object.fromEntries(workspaces.map(({ id, granted }) => [id, granted]))
}

test('CoBot grants current and future workspaces by default and remembers individual exclusions by ID', async t => {
  const { call, memory, open, ws, workspaces } = example(t)
  assert.deepEqual(await workspaceGrants(call), { workspace: true })
  await call('configure', { setting: 'memory', provider: 'other', model: 'small' })
  workspaces.push({ id: 'second', path: tempDirectory('second-'), title: ws.title })
  assert.deepEqual(await workspaceGrants(call), { workspace: true, second: true })
  await call('configure', { setting: 'workspace', workspaceId: ws.id, path: ws.path, value: false })
  assert.deepEqual(await workspaceGrants(call), { workspace: false, second: true })
  await memory.close()
  ws.path = tempDirectory('moved-')
  workspaces.push({ id: 'third', path: tempDirectory('third-'), title: ws.title })
  const reopened = open()
  assert.deepEqual(await workspaceGrants(reopened.call), { workspace: false, second: true, third: true })
})

test('existing CoBot workspace lists stay explicit, including an empty list', async t => {
  for (const ids of [[], ['workspace']]) {
    const { call, memory, ws, workspaces } = example(t)
    memory.state.set('preferences', { workspaces: ids })
    await call('configure', { setting: 'cobotEnabled', value: true })
    workspaces.push({ id: 'new', path: tempDirectory('new-'), title: 'New' })
    assert.deepEqual(await workspaceGrants(call), { workspace: ids.includes('workspace'), new: false })
    const value = !ids.includes(ws.id)
    await call('configure', { setting: 'workspace', workspaceId: ws.id, path: ws.path, value })
    assert.deepEqual(await workspaceGrants(call), { workspace: value, new: false })
  }
})

test('project checkboxes preview visible workspaces without creating bindings or changing CoBot grants', async (t) => {
  const { call, memory, services, ws, workspaces } = example(t)
  const other = { id: 'other', path: tempDirectory('other-'), title: ws.title }
  const missing = { id: 'missing', path: join(ws.path, 'missing'), title: 'Missing' }
  workspaces.push(other, missing)
  const grants = await workspaceGrants(call)
  const preview = () => call('scope', { op: 'projects' })
  const fresh = { workspaceId: ws.id, cwd: ws.path, path: ws.path, scope: null, enabled: false }
  const rows = await preview()
  assert.deepEqual(rows.map(r => r.enabled), [true, true, undefined])
  assert.equal(rows[0].scope, null)
  const details = await call('scope', { op: 'details', workspaceId: ws.id, path: ws.path })
  assert.equal(details.scope, null)
  assert.deepEqual(details.unbound, [])
  await assert.rejects(call('bind', { ...fresh, projectId: 'absent' }), /project_unavailable/)
  assert.equal(memory.projects.boundId(ws.path), undefined)
  services.sandboxPolicy = { resolve: () => ({ mode: 'read-only' }) }
  await assert.rejects(call('project', fresh), /read_only/)
  delete services.sandboxPolicy
  await assert.rejects(call('project', { ...fresh, cwd: other.path }), /project_unavailable/)
  assert.equal(memory.projects.boundId(ws.path), undefined)
  await call('project', fresh)
  assert.deepEqual((await preview()).map(r => r.enabled), [false, true, undefined])
  assert.equal((await preview())[0].scope, memory.projects.boundId(ws.path))
  assert.equal(memory.projects.boundId(other.path), undefined)
  assert.deepEqual(await workspaceGrants(call), grants)
  await assert.rejects(call('project', { ...fresh, enabled: true }), /project_unavailable/)
  services.remoteAccess = { allows: ({ kind, id }) => kind !== 'workspace' || id === other.id }
  assert.deepEqual((await preview()).map(r => r.id), [other.id])
})

test('a copied memory folder can be reconnected directly from an unbound project’s details', async (t) => {
  const original = example(t)
  const { memory, call, ws } = example(t)
  const { id } = original.memory.project(original.ws.path)
  original.memory.files.publish(original.memory.files.view(id), 'Saved before moving')
  cpSync(join(original.memory.state.directory, 'projects'), join(memory.state.directory, 'projects'), { recursive: true })
  const target = { workspaceId: ws.id, path: ws.path }
  const details = await call('scope', { ...target, op: 'details' })
  assert.deepEqual(details.unbound, [id])
  assert.equal(memory.projects.boundId(ws.path), undefined)
  await call('bind', { ...target, scope: details.scope, cwd: details.cwd, projectId: id })
  assert.equal(memory.projects.boundId(ws.path), id)
  assert.equal(memory.files.view(id).summary, 'Saved before moving')
})

test('project, snapshot and delegation controls validate the live workspace independently', async (t) => {
  const { call, memory, services, ws } = example(t)
  const workspace = { workspaceId: ws.id, path: ws.path }
  const { scope, cwd } = await call('scope', workspace)
  const target = { ...workspace, scope, cwd }
  await call('project', { ...target, enabled: false })
  assert.equal(memory.enabled(scope), false)
  assert.equal(memory.enabled('global'), true)
  await assert.rejects(call('project', { ...target, enabled: true, scope: 'global' }))
  assert.deepEqual(await workspaceGrants(call), { workspace: true })
  const grant = { setting: 'workspace', ...workspace, value: true }
  await call('configure', { ...grant, value: false })
  assert.deepEqual(await workspaceGrants(call), { workspace: false })
  await call('configure', grant)
  assert.deepEqual(await workspaceGrants(call), { workspace: true })
  memory.files.publish(memory.files.view(scope), 'published')
  const [snapshot] = (await call('scope', workspace)).snapshots
  await assert.rejects(call('restore', { ...target, snapshot: '../../file' }))
  await assert.rejects(call('restore', { ...target, snapshot, cwd: '/other' }))
  await call('restore', { ...target, snapshot })
  assert.equal(memory.files.view(scope).summary, '')
  ws.path = tempDirectory('new-project-')
  await assert.rejects(call('configure', grant))
  await assert.rejects(call('project', { ...target, enabled: true }))
  services.remoteAccess = { allows: ({ kind }) => kind !== 'workspace' }
  assert.deepEqual((await call('settings')).workspaces, [])
  await assert.rejects(call('configure', { ...grant, path: ws.path }))
})

test('limits and permissions fail closed for mutations', async (t) => {
  const { call, services } = example(t)
  const limits = { setting: 'limits', dailyBudget: 23, taskBudget: 4 }
  const saved = await call('configure', limits)
  assert.equal(saved.dailyBudget, 23)
  assert.equal(saved.taskBudget, 4)
  for (const invalid of [{ dailyBudget: 0 }, { dailyBudget: 1001 }, { taskBudget: 257 }, { taskBudget: 2.5 }])
    await assert.rejects(call('configure', { ...limits, ...invalid }))
  services.sandboxPolicy = { resolve: () => ({ mode: 'read-only' }) }
  assert.equal((await call('settings')).readOnly, true)
  for (const op of ['assignments', 'assignment', 'taskOverview']) assert.equal((await call('cobot', { op })).readOnly, true)
  await assert.rejects(call('configure', limits))
  await assert.rejects(call('cobot', { op: 'send' }))
  await assert.rejects(call('cobot', { op: 'cancelTask' }))
  await assert.rejects(call('settings', {}, AbortSignal.abort()))
})

test('only owner devices may use the interactive DSH RPC', async (t) => {
  const { ctx, memory, services } = example(t)
  const routes = new Map()
  const principal = { kind: 'owner' }
  ctx.inject = (_, apply) => apply(ctx)
  ctx.connection = {
    fetch: { register: (route) => routes.set(route.path, route.fetch) },
    admit: () => ({ peer: { principal } }),
  }
  ctx.deviceHub = { lookup: () => undefined }
  registerUI(ctx, memory, {})
  assert.ok(routes.has('/api/cobot/retry'))
  const request = (method = 'cobot/settings', path = 'settings', payload = {}) =>
    routes.get('/api/cobot/' + path)(
      new Request('http://example', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ type: 'client-request', method, rpcId: 'request', payload }),
      })
    )
  const readLibrary = () => request('cobot/library', 'library', { op: 'overview', scope: 'global' })
  const readReceipts = () => request('cobot/receipts', 'receipts', { sessionId: 'owner', sequences: [1] })
  const manage = () => request('cobot/mobile', 'mobile', { op: 'status' })
  memory.mobile = { manage: () => ({ lan: { state: 'off' } }), close() {} }
  assert.equal((await manage()).status, 403)
  services.desktopFrameReceiver = {}
  assert.equal((await (await manage()).json()).result.value.lan.state, 'off')
  assert.equal((await (await request()).json()).result.value.localSkillScan, true)
  for (const kind of ['desktop', 'browser', 'phone']) {
    ctx.deviceHub.lookup = () => ({ kind })
    assert.equal((await manage()).status, 403)
    assert.equal((await (await request()).json()).result.value.localSkillScan, undefined)
    for (const op of ['scanLocal', 'installLocal']) {
      const response = await request('cobot/skills', 'skills', { op })
      assert.equal((await response.json()).result.error.code, 'unavailable')
    }
  }
  ctx.deviceHub.lookup = () => undefined
  delete services.desktopFrameReceiver
  assert.equal((await request()).status, 403)
  assert.equal((await readLibrary()).status, 403)
  assert.equal((await readReceipts()).status, 403)
  ctx.deviceHub.lookup = () => ({ kind: 'browser' })
  assert.equal((await request('cobot/pet', 'pet', { op: 'set', value: true, lang: 'en' })).status, 403)
  assert.equal((await (await readLibrary()).json()).result.value.scope, 'global')
  assert.equal((await request('cobot/configure')).status, 400)
  const response = await request()
  assert.equal(response.headers.get('cache-control'), 'no-store')
  assert.equal((await response.json()).result.ok, true)
  principal.kind = 'guest'
  assert.equal((await request()).status, 403)
  assert.equal((await readLibrary()).status, 403)
  assert.equal((await readReceipts()).status, 403)
})
