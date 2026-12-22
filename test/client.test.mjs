import assert from 'node:assert/strict'
import { cpSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'
import { createReceipts } from '../client/receipts.js'
import { registerAssignments } from '../client/assignments.js'
import { createMentions } from '../client/mentions.js'
import { hasFileMention } from '../src/bond-mentions.ts'
import { loadMemoryClient } from '../client/index.js'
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
  assert.equal(plugin.id, 'dsh-memory-bond')
  const english = JSON.parse(read('locale/en.json')).ui
  const chinese = JSON.parse(read('locale/zh.json')).ui
  assert.deepEqual(Object.keys(english).sort(), Object.keys(chinese).sort())
  for (const key of Object.keys(english)) {
    assert.ok(english[key] && chinese[key])
    assert.deepEqual(english[key].match(/\{\w+\}/g), chinese[key].match(/\{\w+\}/g), key)
  }
})

test('Memory Bond owns a native panel between automation and review, separate from Bond chat', () => {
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
    memo: component => component,
  })).apply(ctx)
  const panel = slots.get('sidebar.panellist/dsh-memory-bond/hub')
  assert.ok(panel.order > 10 && panel.order < 20)
  assert.ok(slots.has('main/' + panel.id))
  assert.ok(slots.has('sidebar.session.action/dsh-memory-bond/bond'))
  for (const slot of ['sidebar.session.row.trailing', 'sidebar.session.row.hover', 'conversation.input.dock'])
    assert.ok(slots.has(slot + '/dsh-memory-bond/assignment'))
  assert.ok(slots.has('main/dsh-memory-bond/bond'))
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
      const data = await call('bond', { op })
      assert.equal(data.nickname, nickname.trim())
      assert.equal(data.options, undefined)
      assert.equal(data.size, undefined)
    }
    assert.equal((await call('bond', { op: 'assignments', sessionIds: [] })).nickname, undefined)
  }
})

test('Bond alerts only once in the background, use generic copy and return to the chat', () => {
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
  runInNewContext('(' + loadMemoryClient + ')({}, "", () => ({}), () => {}, null, () => {}, () => {}, null, null, () => ({}))', {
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
    useState: initial => typeof initial === 'object'
      ? [{ key: '{"op":"status"}', data }] : [seen, value => { seen = value }],
    useEffect(run, deps) { if (deps.includes(data)) cleanup = run() },
  })).apply(ctx)
  function update(latest, kind = 'complete') {
    cleanup?.()
    data = { sessionId: 'private', nickname: 'private name', enabled: true, latest,
      notification: kind && { at: latest, kind, text: 'secret' } }
    index = 0
    return Launcher({ usePanelInfo: () => selected }).children.at(-1).children.at(-1)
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
  assert.equal(selected, 'dsh-memory-bond/bond')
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
      return calls.length === 1 ? { sessionIds: ['assigned'], pending: ['early', 'hidden'] } : { sessionIds: ['early'] }
    },
  })
  assert.equal(Badge({ sessionId: 'assigned' }), null)
  const active = new AbortController().signal
  const hidden = new AbortController()
  const early = load({ sessionId: 'early' }, active)
  const closing = load({ sessionId: 'hidden' }, hidden.signal)
  assert.deepEqual(await Promise.all([
    load({ sessionId: 'assigned' }, active), load({ sessionId: 'ordinary' }, active),
    load({ sessionId: 'gone' }, AbortSignal.abort()), load({ sessionId: 'assigned' }, active),
  ]), [true, false, false, true])
  hidden.abort()
  assert.deepEqual(await Promise.all([early, closing]), [true, false])
  assert.deepEqual(calls, [
    ['bond', { op: 'assignments', sessionIds: ['early', 'hidden', 'assigned', 'ordinary'] }],
    ['bond', { op: 'assignments', sessionIds: ['early'] }],
  ])
})

test('sidebar hides only archived assignments and drops the style on restore or lookup failure', async t => {
  const css = globalThis.CSS
  globalThis.CSS = { escape: value => value.replaceAll('"', '\\"') }
  t.after(() => { if (css) globalThis.CSS = css; else delete globalThis.CSS })
  let Badge, data
  const id = 'delegated"row'
  let result = { sessionIds: [id], archived: [id, 'other'] }
  const lookup = registerAssignments({
    ctx: { slots: { inject: (_, mount) => mount(), register({ name }, component) {
      if (name === 'sidebar.session.row.trailing') Badge = component
    } } },
    h: (type, props, ...children) => ({ type, props, children }), t: key => key, avatars: {},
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
  assert.equal(await render('other'), null)
  result = { sessionIds: [id], archived: [] }
  assert.equal((await render(id)).props['data-memory'], 'assignment-badge')
  result = null
  assert.equal(await render(id), null)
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
  const skill = { scope: 'project', scopeId: 'p', kind: 'skill', entry: 'bond-learned-test', read: true }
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
  assert.match(text, /bond-learned-test.*receiptSkill/)
  await open()
  assert.equal(targets[0].entry, skill.entry)
  assert.equal(targets[0].sessionId, 'A')
  assert.equal(targets[0].proposal, false)
  data.shift()
  await open()
  assert.equal(targets.length, 1)
})

test('skill review rechecks workspace, session, scope, read-only access and the feature switch', async t => {
  const { ctx, services, ws, call, memory } = example(t)
  const sessionId = 'owner'
  ctx.agents = new Map([[sessionId, { session: { id: sessionId, header: { cwd: ws.path } } }]])
  ctx.workingDirectory = { get: session => session.header.cwd }
  const target = { workspaceId: ws.id, path: ws.path }
  const scope = memory.project(ws.path).id
  const name = 'bond-learned-release'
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
  await call('configure', { setting: 'skillsEnabled', value: false })
  assert.deepEqual((await call('skills', { ...target, op: 'list' })).items, [])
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
  await assert.rejects(call('configure', { setting: 'bond', ...route, allowCrossProvider: true }))
  await assert.rejects(call('configure', { setting: 'memory', ...route, model: 'other' }))
  services.llm.resolveCallConfig = () => {
    services.remoteAccess = { allows: () => false }
  }
  await assert.rejects(call('configure', { setting: 'memory', ...route, allowCrossProvider: true }))
  assert.equal(memory.settings().allowCrossProvider, false)
})

test('the Bond composer follows DSH or a saved override independently of memory', async t => {
  const { call, services, memory } = example(t)
  const host = { provider: 'primary', model: 'large' }
  const small = { provider: 'other', model: 'small' }
  services.agentDefaultModel = { currentSelection: () => ({ ...host, token: 'private' }) }
  const view = async () => (await call('bond', { op: 'view' })).bondModel
  assert.equal((await call('bond', { op: 'status' })).bondModel, undefined)
  assert.deepEqual(await view(), { ...host, isDefault: true })
  await call('configure', { setting: 'bond', ...small })
  assert.deepEqual(await view(), { ...small, isDefault: false })
  assert.deepEqual(memory.route('bond'), small)
  assert.deepEqual(memory.route('memory'), host)
  await assert.rejects(call('configure', { setting: 'bond', ...small, model: 'missing' }), { code: 'model_unavailable' })
  assert.deepEqual(await view(), { ...small, isDefault: false })
  await call('configure', { setting: 'bond' })
  host.model = 'updated'
  assert.deepEqual(await view(), { ...host, isDefault: true })
  assert.deepEqual(memory.route('bond'), host)
  await call('configure', { setting: 'bondEnabled', value: false })
  assert.equal(await view(), undefined)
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
    const render = () => Page()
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
      Page({ tab: 'models' }, { enabled: true, bondEnabled: false, memory, allowCrossProvider })
    const chosen = { provider: 'studio', model: 'mini' }
    assert.ok(models().includes(dict.memoryFollowChat))
    assert.ok(models(chosen).includes(dict.memorySameProvider))
    assert.ok(!models(chosen, true).includes(dict.memorySameProvider))
    assert.ok(models(chosen, true).includes(dict.crossHint))
  }
})

async function workspaceGrants(call) {
  const { workspaces } = await call('settings')
  return Object.fromEntries(workspaces.map(({ id, granted }) => [id, granted]))
}

test('Bond grants current and future workspaces by default and remembers individual exclusions by ID', async t => {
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

test('existing Bond workspace lists stay explicit, including an empty list', async t => {
  for (const ids of [[], ['workspace']]) {
    const { call, memory, ws, workspaces } = example(t)
    memory.state.set('preferences', { workspaces: ids })
    await call('configure', { setting: 'bondEnabled', value: true })
    workspaces.push({ id: 'new', path: tempDirectory('new-'), title: 'New' })
    assert.deepEqual(await workspaceGrants(call), { workspace: ids.includes('workspace'), new: false })
    const value = !ids.includes(ws.id)
    await call('configure', { setting: 'workspace', workspaceId: ws.id, path: ws.path, value })
    assert.deepEqual(await workspaceGrants(call), { workspace: value, new: false })
  }
})

test('project checkboxes preview visible workspaces without creating bindings or changing Bond grants', async (t) => {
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
  const limits = { setting: 'limits', dailyBudget: 23, taskBudget: 4, quietStart: '23:00', quietEnd: '07:30' }
  assert.equal((await call('configure', limits)).taskBudget, 4)
  for (const invalid of [{ dailyBudget: 0 }, { taskBudget: 257 }, { taskBudget: 2.5 }, { quietStart: '24:00' }])
    await assert.rejects(call('configure', { ...limits, ...invalid }))
  services.sandboxPolicy = { resolve: () => ({ mode: 'read-only' }) }
  assert.equal((await call('settings')).readOnly, true)
  for (const op of ['assignments', 'assignment']) assert.equal((await call('bond', { op })).readOnly, true)
  await assert.rejects(call('configure', limits))
  await assert.rejects(call('bond', { op: 'send' }))
  await assert.rejects(call('bond', { op: 'cancelTask' }))
  await assert.rejects(call('settings', {}, AbortSignal.abort()))
})

test('only owner devices may use the interactive DSH RPC', async (t) => {
  const { ctx, memory } = example(t)
  const routes = new Map()
  const principal = { kind: 'owner' }
  ctx.inject = (_, apply) => apply(ctx)
  ctx.connection = {
    fetch: { register: (route) => routes.set(route.path, route.fetch) },
    admit: () => ({ peer: { principal } }),
  }
  ctx.deviceHub = { lookup: () => undefined }
  registerUI(ctx, memory, {})
  assert.ok(routes.has('/api/memory-bond/retry'))
  const request = (method = 'memory-bond/settings', path = 'settings', payload = {}) =>
    routes.get('/api/memory-bond/' + path)(
      new Request('http://example', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ type: 'client-request', method, rpcId: 'request', payload }),
      })
    )
  const readLibrary = () => request('memory-bond/library', 'library', { op: 'overview', scope: 'global' })
  const readReceipts = () => request('memory-bond/receipts', 'receipts', { sessionId: 'owner', sequences: [1] })
  assert.equal((await request()).status, 403)
  assert.equal((await readLibrary()).status, 403)
  assert.equal((await readReceipts()).status, 403)
  ctx.deviceHub.lookup = () => ({ kind: 'browser' })
  assert.equal((await request('memory-bond/pet', 'pet', { op: 'set', value: true, lang: 'en' })).status, 403)
  assert.equal((await (await readLibrary()).json()).result.value.scope, 'global')
  assert.equal((await request('memory-bond/configure')).status, 400)
  const response = await request()
  assert.equal(response.headers.get('cache-control'), 'no-store')
  assert.equal((await response.json()).result.ok, true)
  principal.kind = 'guest'
  assert.equal((await request()).status, 403)
  assert.equal((await readLibrary()).status, 403)
  assert.equal((await readReceipts()).status, 403)
})
