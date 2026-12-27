import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { createChat, createReplyText } from '../client/chat.js'
import { createCrew } from '../client/crew.js'
import { createTaskCenter } from '../client/task-center.js'
import { parseReviewDiff } from '../client/review-diff.js'
import { createTimeline } from '../client/timeline.js'

function assertPassiveTree(ui) {
  for (const name of ['select', 'pick', 'integrate', 'existing', 'related', 'stop', 'clean', 'cleanConfirm'])
    assert.equal(ui.controls(name).length, 0, name)
}

// Render the chat with the same project in both the dispatch receipt and
// the completion notice. Only visible projects should request Git status.
async function panel(t, reports, language = 'zh') {
  const dict = JSON.parse(readFileSync(new URL('../locale/' + language + '.json', import.meta.url))).ui
  const projects = Object.entries(reports).map(([sessionId, report]) => ({
    taskId: 'task', workspace: 'app', title: sessionId, sessionId, status: report.status ?? 'complete',
    worktree: { baseBranch: 'feature', baseCommit: '123456789', branch: 'work/' + sessionId, ...report.tree },
  }))
  const messages = [...projects, projects[0]].map((project, id) => ({
    role: 'notification', kind: id === projects.length ? 'complete' : 'delegated', project, id, at: Date.now(), text: '',
  }))
  const ui = { visible: false, checks: [], actions: [], projects, requests: [],
    data: { enabled: true, messages, tasks: [{ projects, id: 'task', source: 'user', remaining: 4, status: 'active' }] } }
  const prior = globalThis.document
  globalThis.document = { activeElement: {} }
  t.after(() => { globalThis.document = prior })
  const previous = globalThis.IntersectionObserver
  globalThis.IntersectionObserver = class {
    constructor(callback) { this.callback = callback }
    observe() { this.callback([{ isIntersecting: ui.visible }]) }
    disconnect() {}
  }
  t.after(() => { globalThis.IntersectionObserver = previous })
  const hooks = new Map()
  const mounted = new Set()
  const scopes = new Set(['Overview', 'OverviewTasks', 'DispatchTree', 'DispatchPolicy', 'TaskCenter', 'Archive', 'Assignment', 'Review'])
  let scope = 'chat'
  let index, effects, controls
  function slot() {
    const key = scope + ':' + index++
    mounted.add(key)
    return key
  }
  const props = {
    createReplyText,
    openHub: tab => { ui.hub = tab },
    openCrew: (page, room, target) => { ui.page = page; ui.destination = { room, target } },
    ctx: {
      uiWorkspace: { openSession(id) { ui.opened = id } },
      sessions: {
        list: { getSnapshot: () => ({ byId: {} }) },
        refresh() { ui.refreshed = true },
        using(id, _, fn) { assert.ok(ui.refreshed); return fn({ binding: { sessionId: id } }) },
      },
      get: name => name === 'conversation' ? { input: {
        requestDraftInitialization(binding, options) {
          ui.initialized = { ...binding, ...options }
          return ui.initialization || 'applied'
        },
        for: () => ({ state: {
          getSnapshot: () => ui.input,
          subscribe(fn) {
            ui.change = input => { ui.input = input; fn() }
            return () => { ui.change = undefined }
          },
        } }),
      } } : undefined,
    },
    React: {
      createContext: () => ({ Provider: ({ children }) => children }),
      useState(initial) {
        const key = slot()
        if (!hooks.has(key)) hooks.set(key, initial)
        return [hooks.get(key), update => { hooks.set(key, typeof update === 'function' ? update(hooks.get(key)) : update) }]
      },
      useRef(initial) {
        const key = slot()
        if (!hooks.has(key)) hooks.set(key, { current: initial })
        return hooks.get(key)
      },
      useId: slot,
      useEffect: fn => effects.push(fn),
      useLayoutEffect() {},
      useMemo: fn => fn(),
      useCallback: fn => fn,
      memo: fn => fn,
    },
    createTaskCenter, createTimeline, parseReviewDiff,
    createComposer: () => props => { ui.composer = props; return '' }, date: at => at ? String(at) : '',
    avatars: { useAvatar: () => ({}), useMood: () => ({}), Avatar: () => '' },
    Markdown: ({ text }) => text, Problem: () => '',
    t: (key, args) => dict[key].replace(/\{(\w+)\}/g, (_, field) => args[field]),
    useView(method, args, interval, merge) {
      if (merge) ui.merge = merge
      if (!method) return {}
      if (method === 'models') return { data: ui.models }
      ui.requests.push(args)
      assert.equal(args.room, ui.room || 'cobot')
      if (args.action === 'dispatchPolicy') return { data: { policy: ui.dispatchPolicy ?? null } }
      if (args.op === 'taskOverview') return { data: ui.summaries }
      if (args.op === 'taskHistory') return { data: ui.history(args) }
      if (args.op === 'taskWorkspaces') return { data: { workspaces: ui.workspaces || [], bots: ui.bots } }
      return { data: args.op === 'view' ? ui.data : ui.review }
    },
    useAction: () => ({ busy: false, run: async (method, args) => {
      if (typeof method === 'function') {
        try { await method(args) } catch (error) { ui.failed = error.code; return false }
      } else ui.actions.push(args)
      return true
    } }),
    async call(method, args) {
      assert.equal(args.room, ui.room || 'cobot')
      const { op, sessionId } = args
      if (op === 'archiveSessions' || op === 'restoreSessions' || op === 'cleanupTask') {
        ui.actions.push(args)
        return ui.sessionResult
      }
      if (op === 'prepareTaskDraft' || op === 'discardTaskDraft') {
        ui.actions.push(args)
        return { sessionId: 'fresh' }
      }
      ui.checks.push([method, op, sessionId])
      return { head: 'head-' + sessionId, ...reports[sessionId] }
    },
    h(type, props, ...children) {
      // The inline list and dispatch tree are siblings. Each keeps its own
      // hooks even as the other mounts a detail view or an archive search.
      if (scopes.has(type?.name)) {
        const parent = scope, offset = index
        scope += '/' + type.name + ':' + (props?.key ?? '')
        index = 0
        const text = type({ ...props, children })
        scope = parent
        index = offset
        return text
      }
      if (type?.name === 'StreamingReply') ui.waiting = props.key
      if (typeof type === 'function') return type({ ...props, children })
      if (props?.id) ui.regions.set(props.id, props)
      if (props?.hidden) return ''
      if (props?.ref) props.ref.current = { closest() {}, showModal() {}, focus() {}, scrollIntoView() {},
        querySelectorAll() { return [] } }
      if (type === 'aside' && props?.role === 'dialog') ui.drawer = props
      if (props?.className === 'mb-activity-layer') ui.layer = props
      if (props?.className === 'mb-activity mb-inline-tasks') ui.inline = props
      if (props?.className === 'mb-center-empty') ui.empty = props
      if (props?.className === 'mb-room-board') ui.board = true
      if (props?.className === 'mb mb-chat') ui.shell = props
      if (props?.className === 'mb-overview-current') ui.tree = children.flat(Infinity).join(' ')
      const key = props?.['data-memory']
      if (key) (controls[key] ??= []).push(props)
      const content = children.flat(Infinity).filter(Boolean).join(' ')
      if (props?.className === 'mb-dispatch') ui.dispatchTrees.push(content)
      return content
    },
  }
  const crew = createCrew({ ...props, createCrewForms: () => ({ Access: () => '' }),
    createMentions: () => ({}), createComposerMenus: () => ({}) })
  const Chat = createChat({ ...props, crewIcon: crew.icon, Overview: crew.Overview,
    useSidebar: crew.useSidebar, Automations: { Inline: () => '' } })
  ui.render = async () => {
    index = 0
    mounted.clear()
    effects = []
    controls = {}
    ui.dispatchTrees = []
    ui.regions = new Map()
    ui.drawer = ui.layer = ui.inline = ui.empty = undefined
    ui.waiting = undefined
    ui.board = false
    const roomTasks = ui.room && Chat.useRoomTasks({
      room: ui.room, name: 'Review group', target: ui.target,
      privateRoom: ui.privateRoom, visible: ui.privateRoom && !ui.target, readOnly: ui.readOnly,
      reference: (task, options) => {
        ui.reference = task.id; ui.locate = options?.locate; ui.project = options?.project
      }, running: ui.running,
      locateTask: ui.selected && { id: ui.selected }, selectTask: id => { ui.selected = id },
      back: () => { ui.target = false; ui.returned = true },
      showTasks: target => { ui.target = target },
      close: () => { ui.target = false },
      origin: task => { ui.origin = task.origin },
      dispatch: () => { ui.dispatch = ui.room },
    })
    ui.all = roomTasks?.overview?.all
    ui.reviewLinks = roomTasks?.reviewLinks
    const sidebar = roomTasks?.overview && props.h(crew.Overview, { room: { id: ui.room, name: 'Review group' },
      data: ui.data, open: {}, overview: roomTasks.overview, Automations: { Inline: () => '' } })
    const text = ui.room ? [sidebar, roomTasks.panel].filter(Boolean).join(' ') : Chat({})
    for (const key of hooks.keys()) if (!mounted.has(key)) hooks.delete(key)
    for (const fn of effects) fn()
    await new Promise(resolve => setImmediate(resolve))
    return text
  }
  ui.control = (key, index = 0) => controls[key]?.[index]
  ui.enterRoom = (room, target = true, privateRoom = false) => {
    hooks.clear()
    ui.room = room
    ui.target = target
    ui.privateRoom = privateRoom
    ui.requests = []
    return ui.render()
  }
  ui.overview = (room, selected) => {
    ui.selected = selected
    return ui.enterRoom(room, false, true)
  }
  ui.overviewButton = (name, index) => ui.control('crew-overview-' + name, index)
  ui.menu = async (key = 'task-more', index = 0) => {
    ui.control(key, index).onClick({ currentTarget: { focus() {} } })
    return ui.render()
  }
  ui.controls = key => controls['tree-' + key] || []
  ui.row = (key, id) => ui.controls(key).find(button => button['data-session-id'] === id)
  ui.expand = async id => {
    const row = ui.row('toggle', id)
    assert.ok(row, id)
    if (!row['aria-expanded']) row.onClick()
    return ui.render()
  }
  ui.remount = async () => {
    hooks.clear()
    await ui.render()
    ui.control('task-open').onClick()
    return ui.render()
  }
  ui.click = async (key, id) => {
    const button = id ? ui.row(key, id) : ui.controls(key)[0]
    assert.ok(button && !button.disabled, key)
    await button.onClick()
    return ui.render()
  }
  await ui.render()
  assert.deepEqual(ui.checks, [])
  assertPassiveTree(ui)
  assert.equal(ui.controls('review').length, 0)
  assert.equal(ui.control('activity-project'), undefined)
  ui.control('task-open').onClick()
  ui.visible = true
  await ui.render()
  return ui
}

test('main chat uses the bot overview and opens the full task center for proposals and assignments', async t => {
  const ui = await panel(t, { worker: { status: 'running' } })
  ui.data.tasks.push({ id: 'proposal', title: '确认上线', status: 'ended', stage: 'proposed' },
    { id: 'done', title: '完成评审', status: 'ended' })
  ui.control('chat-back').onClick()
  await ui.render()
  assert.equal(ui.control('chat-connectors'), undefined)
  assert.equal(ui.control('chat-automations'), undefined)
  assert.equal(ui.control('chat-info')['aria-expanded'], false)
  ui.control('chat-rooms').onClick()
  assert.equal(ui.page, 'list')
  ui.control('chat-info').onClick()
  await ui.render()
  assert.equal(ui.shell['data-narrow-detail'], true)
  ui.control('chat-settings').onClick()
  assert.equal(ui.hub, 'assistant')
  assert.match(ui.tree, /1 项进行中.*worker/)
  assert.doesNotMatch(ui.tree, /确认上线|待处理|完成评审/)
  ui.overviewButton('all').onClick()
  assert.match(await ui.render(), /全部任务.*确认上线.*worker.*完成评审/)
  assert.ok(ui.inline)
  assert.equal(ui.requests.at(-1).op, 'view')
  ui.control('task-toggle').onClick()
  await ui.render()
  assert.ok(ui.drawer)
  assert.ok(ui.control('task-new'))
  assert.equal(ui.shell['data-narrow-detail'], undefined)
  ui.control('chat-back').onClick()
  await ui.render()
  assert.equal(ui.overviewButton('all')['aria-expanded'], true)
  ui.overviewButton('detail').onClick()
  await ui.render()
  assert.ok(ui.drawer)
  ui.control('chat-back').onClick()
  await ui.render()
  ui.control('crew-close').onClick()
  await ui.render()
  assert.equal(ui.control('chat-info')['aria-expanded'], false)
  ui.data.enabled = false
  await ui.render()
  assert.equal(ui.control('chat-info'), undefined)
  assert.ok(ui.control('chat-settings'))
})

test('empty dispatch trees keep manual model choices separate from the chat model and group tasks', async t => {
  const ui = await panel(t, { worker: {} })
  ui.control('chat-back').onClick()
  await ui.render()
  ui.data.tasks = []
  ui.data.cobotModel = { provider: 'other', model: 'chat' }
  const first = { provider: 'a', model: 'fast' }
  const second = { provider: 'b', model: 'fast' }
  ui.models = [{ ...first, name: 'Fast' }, { ...second, name: 'Other' }]
  ui.control('chat-info').onClick()
  assert.match(await ui.render(), /暂无正在调度的会话/)
  assert.equal(ui.requests.some(r => r.action === 'dispatchPolicy'), false)
  const field = (key, index) => ui.control('dispatch-' + key, index)
  field('policy').onClick()
  const settings = await ui.render()
  assert.match(settings, /调度偏好.*节省.*智能.*质量.*可用模型.*已选 2 个/)
  assert.doesNotMatch(settings, /Fast|Other|均衡|按需选择|质量优先|推理强度|自动升级|先询问你|暂无正在调度的会话/)
  assert.deepEqual(ui.requests.at(-1), { op: 'crew', action: 'dispatchPolicy', room: 'cobot' })
  assert.equal(field('auto')['aria-pressed'], true)
  assert.equal(field('balanced')['aria-pressed'], true)
  assert.equal(field('upgrade'), undefined)
  const pool = () => ui.regions.get(field('pool')['aria-controls'])
  assert.equal(field('pool')['aria-expanded'], false)
  assert.equal(pool().hidden, true)
  field('pool').onClick()
  assert.match(await ui.render(), /Fast.*Other/)
  assert.equal(field('pool')['aria-expanded'], true)
  assert.equal(pool().hidden, false)
  assert.equal(field('model').checked, true)
  assert.equal(field('model', 1).checked, true)
  assert.equal(field('save').disabled, false)
  field('model').onChange()
  assert.match(await ui.render(), /已选 1 个/)
  field('pool').onClick()
  const collapsed = await ui.render()
  assert.match(collapsed, /可用模型.*已选 1 个/)
  assert.doesNotMatch(collapsed, /Fast|Other/)
  field('pool').onClick()
  await ui.render()
  assert.equal(field('model').checked, false)
  assert.equal(field('model', 1).checked, true)
  field('model').onChange()
  await ui.render()
  field('economy').onClick()
  assert.match(await ui.render(), /已选 2 个/)
  assert.equal(field('save').disabled, false)
  await field('save').onClick()
  await ui.render()
  assert.equal(field('panel'), undefined)
  assert.deepEqual(ui.actions, [{ op: 'crew', room: 'cobot', action: 'saveDispatchPolicy', policy: {
    mode: 'auto', models: [second, first], preference: 'economy',
  } }])
  assert.deepEqual(ui.composer.model, ui.data.cobotModel)

  ui.dispatchPolicy = { mode: 'auto', models: [second], preference: 'quality' }
  await ui.overview('qa')
  field('policy').onClick()
  await ui.render()
  assert.equal(field('panel')['data-owner'], 'qa')
  assert.equal(field('quality')['aria-pressed'], true)
  assert.equal(field('pool')['aria-expanded'], false)
  field('pool').onClick()
  await ui.render()
  assert.equal(field('model').checked, false)
  assert.equal(field('model', 1).checked, true)
  field('fixed').onClick()
  await ui.render()
  for (const key of ['pool', 'model', 'balanced', 'quality', 'economy']) assert.equal(field(key), undefined)
  assert.equal(field('save').disabled, true)
  field('single').onChange({ target: { value: JSON.stringify(['a', 'fast']) } })
  await ui.render()
  await field('save').onClick()
  assert.deepEqual(ui.actions.at(-1), { op: 'crew', room: 'qa', action: 'saveDispatchPolicy', policy: {
    mode: 'fixed', models: [first], preference: 'balanced',
  } })
  await ui.enterRoom('group')
  assert.equal(field('policy'), undefined)
})

test('smart dispatch follows the whole catalog until edited, including beyond 64 models', async t => {
  const ui = await panel(t, { worker: {} })
  ui.models = []
  await ui.overview('qa')
  const field = (key, index) => ui.control('dispatch-' + key, index)
  field('policy').onClick()
  await ui.render()
  assert.equal(field('save').disabled, true)
  const routes = Array.from({ length: 66 }, (_, i) => ({ provider: 'local', model: 'model-' + i }))
  ui.models = [...routes, routes[0]].map(route => ({ ...route, name: 'Label' }))
  assert.match(await ui.render(), /已选 66 个/)
  field('pool').onClick()
  await ui.render()
  assert.ok(routes.every((_, i) => field('model', i).checked))
  field('model', 65).onChange()
  assert.match(await ui.render(), /已选 65 个/)
  assert.equal(field('model', 65).disabled, false)
  field('model', 65).onChange()
  await ui.render()
  await field('save').onClick()
  assert.deepEqual(ui.actions.at(-1).policy, { mode: 'auto', preference: 'balanced', models: routes })
})

test('an unavailable dispatch model can be replaced or reset without silently falling back', async t => {
  const ui = await panel(t, { worker: {} }, 'en')
  ui.dispatchPolicy = { mode: 'fixed', models: [{ provider: 'old', model: 'gone' }], preference: 'balanced' }
  ui.models = [{ provider: 'other', model: 'gone' }]
  await ui.overview('qa')
  ui.control('dispatch-policy').onClick()
  assert.match(await ui.render(), /old.*gone.*A selected model is unavailable/)
  assert.equal(ui.control('dispatch-save').disabled, true)
  ui.control('dispatch-cancel').onClick()
  await ui.render()
  assert.deepEqual(ui.actions, [])
  ui.models = []
  ui.control('dispatch-policy').onClick()
  assert.match(await ui.render(), /No models available/)
  assert.equal(ui.control('dispatch-save').disabled, true)
  await ui.control('dispatch-reset').onClick()
  assert.deepEqual(ui.actions, [{ op: 'crew', action: 'saveDispatchPolicy', room: 'qa', policy: null }])
  ui.readOnly = true
  await ui.render()
  assert.equal(ui.control('dispatch-policy').disabled, true)
})

test('Only the owner board aggregates room summaries and opens the original chat without exposing actions', async t => {
  const ui = await panel(t, { worker: { status: 'running' } })
  ui.data.sessionId = 'owner'
  const dm = { id: 'dm', room: 'qa', roomName: '小测', roomType: 'direct', origin: '7', title: '验证付款',
    status: 'active', phase: 'awaiting_user', projects: [{ sessionId: 'ds', workspace: 'web', status: 'complete' }] }
  const team = { ...dm, room: 'team', roomName: '发布群', roomType: 'group', id: 'team-work', title: '发布报告',
    phase: 'delivered', status: 'ended' }
  ui.summaries = { tasks: [dm, dm, team, { ...dm, id: 'task', title: '碰撞' }], hasArchive: true }
  ui.control('task-back').onClick()
  const initial = await ui.render()
  assert.equal(initial.match(/验证付款/g)?.length, 1)
  assert.match(initial, /小测.*验证付款.*查看原对话/)
  assert.doesNotMatch(initial, /碰撞|发布报告/)
  assert.equal(ui.control('chat-activity').title, '任务中心 · 1 项进行中 · 1 项待处理')
  assert.equal(ui.control('task-more', 1), undefined)
  assert.ok(!ui.checks.some(row => row.includes('ds')))
  await ui.menu('task-filter')
  ui.control('task-filter-direct').onClick()
  assert.match(await ui.render(), /Bot 私聊.*验证付款/)
  assert.equal(ui.control('task-more'), undefined)
  ui.control('task-toggle').onClick()
  assert.deepEqual(ui.destination, { room: 'qa', target: { id: 'dm', origin: '7' } })
  ui.control('task-unfilter').onClick()
  ui.control('task-ended').onClick()
  await ui.render()
  ui.control('task-search').onChange({ target: { value: '发布群' } })
  assert.match(await ui.render(), /发布群.*发布报告/)
  ui.control('task-toggle').onClick()
  assert.deepEqual(ui.destination, { room: 'team', target: { id: 'team-work', origin: '7' } })
  ui.history = args => {
    assert.equal(args.overview, true)
    return { tasks: [{ ...team, title: '历史报告' }] }
  }
  ui.control('task-archived').onClick()
  assert.match(await ui.render(), /发布群.*历史报告/)
  assert.equal(ui.control('task-more'), undefined)
  ui.control('task-toggle').onClick()
  assert.equal(ui.control('task-restore'), undefined)
  ui.control('chat-back').onClick()
  await ui.render()
  ui.control('chat-info').onClick()
  await ui.render()
  ui.overviewButton('all').onClick()
  assert.doesNotMatch(await ui.render(), /小测|发布群|验证付款|发布报告|历史报告/)
  assert.deepEqual(ui.actions, [])
})

test('Bot overview opens and resumes the assignment requiring attention in this room', async t => {
  const ui = await panel(t, { worker: { status: 'running' }, paused: { status: 'paused' } })
  ui.data.tasks[0].room = 'qa'
  ui.projects[1].canResume = true
  ui.readOnly = true
  assert.match(await ui.overview('qa'), /调度树.*已暂停.*paused/)
  assert.equal(ui.overviewButton('resume').disabled, true)
  assert.equal(ui.overviewButton('open').disabled, false)
  await ui.overviewButton('open').onClick()
  assert.equal(ui.opened, 'paused')
  ui.readOnly = false
  await ui.render()
  assert.equal(ui.overviewButton('resume').disabled, false)
  await ui.overviewButton('resume').onClick()
  assert.deepEqual(ui.actions, [{ op: 'resumeProject', sessionId: 'paused', room: 'qa' }])

  ui.projects[1].status = 'waiting'
  delete ui.projects[1].canResume
  await ui.render()
  assert.equal(ui.overviewButton('resume'), undefined)
  assert.equal(ui.overviewButton('review'), undefined)
  ui.overviewButton('inspect').onClick()
  assert.equal(ui.target, 'task')
})

test('Bot overview keeps Git checks in task details and drops the review when access is lost', async t => {
  const ui = await panel(t, { safe: { state: 'changes' }, edited: { state: 'uncommitted' } })
  ui.data.tasks[0].room = 'qa'
  ui.data.tasks[0].phase = 'summarizing'
  ui.data.readOnly = true
  ui.review = { canMerge: false, diff: '+private-change', revision: 'abc' }
  const checks = ui.checks.length
  await ui.overview('qa', 'task')
  await ui.render()
  assert.equal(ui.checks.length, checks)
  assert.equal(ui.overviewButton('review'), undefined)
  ui.data.readOnly = false
  await ui.render()
  await ui.render()
  assert.equal(ui.overviewButton('review'), undefined)
  assert.doesNotMatch(ui.tree, /未提交|查看变更|审阅|有变更/)
  assert.match(ui.tree, /正在汇总结果.*edited 已完成/)
  ui.overviewButton('detail').onClick()
  assert.match(await ui.render(), /执行结果.*edited 未提交.*查看变更/)
  assert.match(await ui.click('review', 'edited'), /private-change/)
  assert.deepEqual(ui.requests.at(-1), { op: 'review', room: 'qa', sessionId: 'edited' })

  ui.target = false
  ui.data.tasks = [{ ...ui.data.tasks[0], room: 'other' },
    { room: 'qa', id: 'other', title: 'Replacement', status: 'active', projects: [] }]
  const missing = await ui.render()
  assert.match(missing, /任务或原对话已不可用/)
  assert.doesNotMatch(missing, /edited|private-change|Replacement/)
  assert.equal(ui.overviewButton('review'), undefined)
  assert.equal(ui.overviewButton('detail'), undefined)
  assert.deepEqual(ui.requests.at(-1), { op: 'view', room: 'qa' })
})

test('Bot overview counts only completed assignments and names only fully visible integration sources', async t => {
  const integration = { count: 2, outcome: 'passed', sourceSessionIds: ['receipt', 'discount'] }
  const ui = await panel(t, {
    discount: { state: 'changes' }, receipt: { state: 'changes' },
    joined: { state: 'changes', tree: { integration } }, screen: { status: 'ended' },
  })
  ui.data.tasks[0].room = 'qa'
  ui.projects[3].workspace = 'board'
  delete ui.projects[3].worktree
  const combined = ui.projects.splice(2, 1)[0]
  ui.projects.unshift(combined)
  ui.data.tasks[0].phase = 'summarizing'
  await ui.overview('qa')
  const partial = await ui.render()
  assert.match(partial, /正在汇总结果.*工作区 app 3 个会话.*会话 discount 已完成 工作树 work\/discount/)
  assert.match(partial, /会话 joined 已完成 集成工作树 work\/joined 来源 receipt \+ discount/)
  assert.match(partial, /工作区 board 会话 screen 结果待核验 工作区原目录/)
  assert.deepEqual(ui.controls('workspace').map(b => b.title), ['会话已完成 3/3', '会话已完成 0/1'])
  assert.doesNotMatch(partial, /目标分支|打开会话/)
  const joined = await ui.expand('joined')
  assert.match(joined, /目标分支 feature.*打开会话/)
  assert.doesNotMatch(joined, /未合入|已提交|测试通过|查看变更/)
  assert.equal(ui.controls('review').length, 0)
  assert.equal(ui.controls('refresh').length, 0)
  assert.match(await ui.expand('screen'), /工作区原目录.*打开会话/)
  await ui.control('activity-project').onClick()
  assert.equal(ui.opened, 'screen')
  assert.doesNotMatch(partial, /待你确认/)
  assert.equal(ui.controls('workspace').length, 2)
  assert.deepEqual(ui.controls('toggle').map(row => row['data-session-id']), ['discount', 'receipt', 'joined', 'screen'])
  assert.equal(ui.projects[0], combined)
  assertPassiveTree(ui)
  ui.projects[3].status = 'complete'
  assert.match(await ui.render(), /正在汇总结果.*board/)
  assert.equal(ui.controls('workspace')[1].title, '会话已完成 1/1')
  ui.data.tasks[0].phase = 'executing'
  assert.match(await ui.render(), /4\/4 已完成/)
  ui.projects[3].status = 'ended'
  assert.match(await ui.render(), /3\/4 已完成/)
  for (const ids of [['receipt'], ['receipt', 'screen'], ['receipt', 'hidden-id'], undefined]) {
    integration.sourceSessionIds = ids
    const hidden = await ui.render()
    assert.match(hidden, /来源 集成 2 个分支/)
    assert.doesNotMatch(hidden, /receipt \+|hidden-id/)
  }
})

test('Private workspace rows count their sessions and keep dependent worktrees attached to the real parent', async t => {
  const ui = await panel(t, { base: { state: 'changes' }, queued: { status: 'queued' },
    setup: { status: 'creating' }, child: { status: 'running', tree: { dependsOn: ['work/base'] } } })
  Object.assign(ui.data.tasks[0], { room: 'qa', phase: 'executing', title: 'Review' })
  const [, queued, setup] = ui.projects
  queued.execution = { model: 'flash', pending: true, team: false }
  Object.assign(setup, { workspace: 'other', workspaceTitle: 'app' })
  delete setup.worktree
  const text = await ui.overview('qa')
  assert.deepEqual(ui.controls('toggle').map(row => row['data-session-id']), ['base', 'child', 'queued', 'setup'])
  assert.equal(ui.controls('workspace').length, 2)
  assert.match(text, /工作区 app 3 个会话.*会话 queued 已排队 工作树 work\/queued.*工作区 app 会话 setup 正在创建/)
  assert.doesNotMatch(text, /原目录|待使用|基于分支/)
  ui.controls('workspace')[1].onClick()
  assert.match(await ui.render(), /工作区 app 1 个会话/)
  assert.equal(ui.row('toggle', 'setup'), undefined)
  const dependent = await ui.expand('child')
  assert.match(dependent, /基于分支 work\/base.*依赖.*work\/base/)
  const planned = await ui.expand('queued')
  assert.match(planned, /基于分支 feature.*待使用.*模型 flash.*打开会话/)
  assert.equal(ui.row('toggle', 'child')['aria-expanded'], false)
  assertPassiveTree(ui)
})

test('The compact integration row shows a target without suggesting it has landed', async t => {
  const integration = { count: 2, sourceSessionIds: ['links', 'style'] }
  const ui = await panel(t, { links: { state: 'changes' }, style: { state: 'changes' },
    check: { status: 'running', state: 'included', tree: { integration } } }, 'en')
  Object.assign(ui.data.tasks[0], { room: 'qa', phase: 'integrating' })
  const text = await ui.overview('qa')
  assert.match(text, /Workspace app 3 sessions.*Session check.*Integration worktree work\/check Sources links \+ style/)
  assert.doesNotMatch(text, /Target branch|Tests passed|Merged into/)
  assert.match(await ui.expand('check'), /Target branch feature/)
  ui.projects[2].status = 'complete'
  integration.outcome = 'passed'
  ui.projects[2].worktree.decision = 'merged'
  const result = await ui.render()
  assert.match(result, /Session check Done Integration worktree work\/check/)
  assert.doesNotMatch(result, /Not merged|Merged into|Tests passed/)
})

test('An explicit refresh invalidates the cached success before checking a changed integration', async t => {
  const joined = { state: 'changes', tree: { integration: { count: 2, outcome: 'passed' } } }
  const ui = await panel(t, { joined })
  ui.data.tasks[0].room = 'qa'
  ui.data.tasks[0].phase = 'summarizing'
  await ui.overview('qa')
  ui.overviewButton('detail').onClick()
  assert.match(await ui.render(), /执行结果.*测试通过/)
  joined.retest = true
  const checking = await ui.click('refresh')
  assert.match(checking, /检查中/)
  assert.doesNotMatch(checking, /测试通过|未合入 feature/)
  const updated = await ui.render()
  assert.match(updated, /需重新核验/)
  assert.doesNotMatch(updated, /测试通过/)
})

test('All tasks expands inline and keeps filters, details and board width independent of the dispatch tree', async t => {
  const ui = await panel(t, { seed: { status: 'running' } })
  const task = (id, updated, status) => ({ id, title: id, room: 'qa', status: 'active', updated,
    projects: [{ sessionId: id, status, workspace: 'app' }] })
  ui.data.tasks = [task('Paused', 1, 'paused'), task('Running', 2, 'running'), task('Finished', 3, 'complete'),
    { ...task('Archived', 4, 'complete'), archived: true }, { ...task('Foreign', 5, 'waiting'), room: 'other' }]
  const initial = await ui.overview('qa')
  assert.match(initial, /全部任务.*调度树.*1 项进行中 · 1 项待处理.*Paused.*已暂停.*Running/)
  assert.equal(initial.match(/调度树/g).length, 1)
  assert.doesNotMatch(initial, /新建任务|Finished|Archived|Foreign/)
  assert.equal(ui.overviewButton('new'), undefined)
  const tree = ui.tree
  const toggle = ui.overviewButton('all')
  const region = toggle['aria-controls']
  assert.ok(region)
  assert.equal(toggle['aria-expanded'], false)
  assert.equal(toggle['aria-haspopup'], undefined)
  assert.equal(ui.regions.get(region).hidden, true)
  assert.equal(ui.inline, undefined)
  toggle.onClick()
  const list = await ui.render()
  assert.match(ui.all, /全部任务.*待我处理 1.*Paused.*进行中 1.*Running.*已结束 1.*Finished/)
  assert.doesNotMatch(list, /Archived|Foreign/)
  assert.equal(ui.overviewButton('all')['aria-expanded'], true)
  assert.equal(ui.overviewButton('all')['aria-controls'], region)
  assert.equal(ui.regions.get(region).hidden, false)
  assert.equal(ui.target, false)
  assert.equal(ui.tree, tree)
  assert.equal(ui.layer, undefined)
  assert.equal(ui.drawer, undefined)
  assert.equal(ui.inline['data-room'], 'qa')
  assert.equal(ui.inline['data-expanded'], undefined)
  for (const action of ['task-new', 'task-back', 'chat-back', 'task-list', 'task-board', 'task-organize', 'task-archived'])
    assert.equal(ui.control(action), undefined, action)
  assert.equal(ui.board, false)
  ui.control('task-filter').onClick()
  await ui.render()
  ui.control('task-filter-status').onChange({ target: { value: 'ended' } })
  ui.control('task-search').onChange({ target: { value: 'Finish' } })
  const filtered = await ui.render()
  assert.match(ui.all, /Finished/)
  assert.doesNotMatch(ui.all, /Paused|Running/)
  assert.equal(ui.tree, tree)
  ui.control('task-toggle').onClick()
  assert.match(await ui.render(), /任务详情.*Finished.*调度树/)
  assert.equal(ui.tree, tree)
  assert.equal(ui.drawer, undefined)
  assert.equal(ui.control('task-search'), undefined)
  ui.control('task-back').onClick()
  assert.equal(await ui.render(), filtered)
  assert.equal(ui.control('task-search').value, 'Finish')
  assert.equal(ui.control('task-filter-status').value, 'ended')
  ui.control('task-clear').onClick()
  assert.equal(await ui.render(), list)
  ui.control('task-expand').onClick()
  await ui.render()
  assert.equal(ui.inline['data-expanded'], true)
  assert.equal(ui.tree, tree)
  assert.equal(ui.drawer, undefined)
  assert.equal(ui.board, true)
  ui.control('task-list').onClick()
  await ui.render()
  assert.equal(ui.board, false)
  ui.control('task-board').onClick()
  await ui.render()
  assert.equal(ui.board, true)
  ui.control('task-expand').onClick()
  assert.equal(await ui.render(), list)
  assert.equal(ui.inline['data-expanded'], undefined)
  assert.equal(ui.board, false)
  ui.overviewButton('all').onClick()
  assert.equal(await ui.render(), initial)
  assert.equal(ui.inline, undefined)
  assert.equal(ui.overviewButton('all')['aria-expanded'], false)
  assert.equal(ui.control('task-search'), undefined)
})

test('private list filters authorized tasks and opens history and cleanup only when available', async t => {
  const ui = await panel(t, { seed: { status: 'running' } })
  const task = (id, workspace, status, updated) => ({ id, title: id, room: 'qa', updated,
    projects: [{ sessionId: id, status, workspace, workspaceTitle: workspace.toUpperCase() }] })
  ui.data.tasks = [task('Price', 'shop', 'running', 1), task('Tax', 'shop', 'running', 2),
    task('Screenshot', 'app', 'running', 3), task('Receipts', 'shop', 'complete', 4),
    { ...task('Private', 'foreign', 'running', 5), room: 'other' }]
  const list = await ui.enterRoom('qa', true, true)
  assert.match(list, /Screenshot.*Tax.*Price.*Receipts/)
  assert.equal(ui.control('task-organize'), undefined)
  ui.control('task-filter').onClick()
  const filters = await ui.render()
  assert.doesNotMatch(filters, /Private|FOREIGN/)
  ui.control('task-filter-status').onChange({ target: { value: 'active' } })
  ui.control('task-filter-workspace').onChange({ target: { value: 'shop' } })
  ui.control('task-filter-sort').onChange({ target: { value: 'oldest' } })
  const filtered = await ui.render()
  assert.match(filtered, /Price.*Tax/)
  assert.doesNotMatch(filtered, /Screenshot|Receipts/)
  ui.control('task-search').onChange({ target: { value: 'Price' } })
  assert.doesNotMatch(await ui.render(), /Tax/)
  ui.control('task-toggle').onClick()
  await ui.render()
  ui.control('task-back').onClick()
  await ui.render()
  assert.equal(ui.control('task-search').value, 'Price')
  assert.equal(ui.control('task-filter-status').value, 'active')
  ui.control('task-search').onChange({ target: { value: 'Private' } })
  assert.match(await ui.render(), /没有匹配的任务/)
  assert.equal(ui.control('task-clear', 1), undefined)
  ui.control('task-clear').onClick()
  assert.equal(await ui.render(), list)
  ui.data.tasks[3].canCleanup = true
  ui.data.hasArchive = true
  ui.history = () => ({ tasks: [task('Archived', 'shop', 'complete', 6), ui.data.tasks[4]] })
  await ui.render()
  ui.control('task-organize').onClick()
  const tidy = await ui.render()
  assert.match(tidy, /整理工作区.*Receipts/)
  assert.doesNotMatch(tidy, /Tax|Price|Screenshot/)
  ui.control('task-back').onClick()
  await ui.render()
  ui.control('task-archived').onClick()
  const archive = await ui.render()
  assert.match(archive, /已归档.*Archived/)
  assert.doesNotMatch(archive, /Private|Price/)
  assert.deepEqual(ui.requests.at(-1), { op: 'taskHistory', room: 'qa', page: 0, query: '' })
  assert.equal(ui.control('task-filter'), undefined)
  ui.control('task-back').onClick()
  assert.match(await ui.render(), /全部任务.*Price/)
  ui.control('chat-back').onClick()
  assert.equal(ui.returned, undefined)
  assert.equal(ui.target, false)
})

test('private dispatch trees have independent controls even with identical task and workspace names', async t => {
  const ui = await panel(t, { seed: { status: 'running' } })
  const task = (id, title) => ({ id, title: '请新建任务「夜航咖啡」，使用同一工作区', room: 'qa', status: 'active',
    projects: [{ sessionId: id, title, status: 'running', workspace: 'shop' }] })
  ui.data.tasks = [task('a', '取餐屏'), task('b', '小票打印')]
  ui.data.tasks[0].phase = 'executing'
  ui.data.tasks[1].phase = 'dispatching'
  const initial = await ui.overview('qa', 'b')
  assert.match(initial, /调度树.*1 · 夜航咖啡.*取餐屏.*2 · 夜航咖啡.*正在分派任务.*小票打印/)
  assert.equal(ui.controls('workspace').length, 2)
  assert.equal(ui.overviewButton('fold', 0)['aria-expanded'], true)
  assert.equal(ui.overviewButton('fold', 1)['aria-expanded'], true)
  ui.overviewButton('fold', 0).onClick()
  const folded = await ui.render()
  assert.doesNotMatch(folded, /取餐屏/)
  assert.match(folded, /调度树.*小票打印/)
  assert.equal(ui.overviewButton('fold', 0)['aria-expanded'], false)
  assert.equal(ui.overviewButton('fold', 1)['aria-expanded'], true)
  ui.overviewButton('fold', 0).onClick()
  assert.equal(await ui.render(), initial)
  ui.controls('workspace')[1].onClick()
  const workspace = await ui.render()
  assert.match(workspace, /取餐屏/)
  assert.doesNotMatch(workspace, /小票打印/)
  const tree = ui.tree
  ui.overviewButton('all').onClick()
  await ui.render()
  assert.equal(ui.tree, tree)
  assert.equal(ui.controls('workspace')[1]['aria-expanded'], false)
  ui.overviewButton('detail', 1).onClick()
  assert.equal(ui.target, 'b')
  assert.match(await ui.render(), /任务详情.*小票打印/)
  assert.equal(ui.drawer['data-room'], 'qa')
  assert.equal(ui.layer['data-private'], true)
  assert.equal(ui.inline, undefined)
  assert.equal(ui.overviewButton('all'), undefined)
})

test('the overview marks parallel execution only while all listed sessions are running', async t => {
  const ui = await panel(t, { first: { status: 'running' }, second: { status: 'running' } })
  const task = ui.data.tasks[0]
  Object.assign(task, { room: 'qa', phase: 'executing' })
  assert.match(await ui.overview('qa'), /2 个会话并行/)
  task.projects[1].status = 'queued'
  assert.doesNotMatch(await ui.render(), /个会话并行/)
  task.projects[1].status = 'complete'
  assert.match(await ui.render(), /1\/2 已完成/)
  task.phase = 'integrating'
  assert.match(await ui.render(), /正在集成验证/)
})

test('a delivered task leaves the running sibling visible through integration and reporting', async t => {
  const ui = await panel(t, { seed: { status: 'running' } })
  const task = id => ({ id, title: id, room: 'qa', status: 'active',
    projects: [{ sessionId: id, status: 'complete', workspace: 'shop' }] })
  ui.data.tasks = [task('Board'), task('Checkout')]
  ui.data.tasks[0].phase = 'summarizing'
  ui.data.tasks[1].phase = 'integrating'
  assert.match(await ui.overview('qa', 'Board'), /调度树.*Board.*正在汇总结果.*Checkout.*正在集成验证/)
  ui.data.tasks[0].phase = 'delivered'
  const single = await ui.render()
  assert.doesNotMatch(single, /Board/)
  assert.match(single, /调度树.*Checkout.*正在集成验证/)
  assert.equal(ui.overviewButton('fold')['aria-expanded'], true)
  ui.overviewButton('fold').onClick()
  assert.doesNotMatch(await ui.render(), /shop/)
  ui.overviewButton('fold').onClick()
  await ui.render()
  assert.equal(ui.controls('workspace').length, 1)
  ui.data.tasks[1].phase = 'summarizing'
  assert.match(await ui.render(), /调度树.*Checkout.*正在汇总结果/)
  ui.data.tasks[1].phase = 'delivered'
  assert.match(await ui.render(), /全部任务.*调度树.*暂无正在调度的会话/)
  assert.ok(ui.overviewButton('all'))
  assert.equal(ui.overviewButton('new'), undefined)
})

test('new dispatches join the overview without replacing an existing task or redirecting a stale link', async t => {
  const ui = await panel(t, { seed: { status: 'running' } }, 'en')
  const task = id => ({ id, room: 'qa', title: id, status: 'active',
    projects: [{ sessionId: id, title: 'Check ' + id, status: 'queued', workspace: 'app' }] })
  ui.data.tasks = [task('Receipt')]
  const initial = await ui.overview('qa', 'Receipt')
  assert.match(initial, /Dispatch tree.*Check Receipt/)
  ui.data.tasks.unshift(task('Menu'))
  assert.match(await ui.render(), /Dispatch tree.*Check Menu.*Check Receipt/)
  ui.data.tasks.pop()
  const remaining = await ui.render()
  assert.match(remaining, /Check Menu/)
  assert.doesNotMatch(remaining, /Receipt/)
  assert.match(remaining, /no longer available/)
  ui.overviewButton('detail').onClick()
  assert.equal(ui.target, 'Menu')
})

test('a private delivery leaves the overview when the final report lands and keeps its tree in history', async t => {
  const ui = await panel(t, { pricing: { state: 'changes' }, ticket: { state: 'uncommitted' } })
  const task = ui.data.tasks[0]
  Object.assign(task, { room: 'qa', title: 'Coffee' })
  task.phase = 'summarizing'
  await ui.overview('qa', task.id)
  assert.match(await ui.render(), /调度树.*Coffee/)
  ui.data.tasks[0].phase = 'delivered'
  const done = await ui.render()
  assert.match(done, /全部任务.*调度树.*暂无正在调度的会话/)
  assert.doesNotMatch(done, /新建任务|Coffee|待你确认/)
  assert.equal(ui.overviewButton('detail'), undefined)
  ui.data.tasks[0].phase = 'complete'
  assert.equal(await ui.render(), done)
  delete task.phase
  assert.equal(await ui.render(), done)
  task.status = 'ended'
  assert.equal(await ui.render(), done)
  ui.overviewButton('all').onClick()
  const history = await ui.render()
  assert.match(history, /已结束 1.*Coffee/)
  ui.control('task-toggle').onClick()
  assert.match(await ui.render(), /Coffee.*调度树.*pricing.*ticket/)
  assert.match(ui.tree, /暂无正在调度的会话/)
  assert.equal(ui.control('chat-back'), undefined)
  ui.control('task-back').onClick()
  assert.equal(await ui.render(), history)
  ui.overviewButton('all').onClick()
  assert.equal(await ui.render(), done)
})

test('An idle private overview expands to the empty state without any task commands', async t => {
  const ui = await panel(t, { seed: { status: 'complete' } })
  for (const readOnly of [true, false]) {
    ui.readOnly = readOnly
    const overview = await ui.overview('qa')
    assert.match(overview, /全部任务.*调度树.*暂无正在调度的会话/)
    assert.doesNotMatch(overview, /新建任务/)
    assert.equal(ui.overviewButton('new'), undefined)
    assert.equal(ui.overviewButton('all', 1), undefined)
    const all = ui.overviewButton('all')
    assert.ok(!all.disabled)
    all.onClick()
    assert.match(await ui.render(), /全部任务.*暂无任务.*调度树.*暂无正在调度的会话/)
    assert.ok(ui.inline)
    assert.equal(ui.empty.role, 'status')
    assert.equal(ui.drawer, undefined)
    for (const action of ['task-new', 'task-search', 'task-filter', 'task-expand', 'task-toggle', 'task-back', 'chat-back'])
      assert.equal(ui.control(action), undefined, action)
    ui.overviewButton('all').onClick()
    assert.equal(await ui.render(), overview)
  }
})

test('The standalone private task panel still allows creating a task in a writable room', async t => {
  const ui = await panel(t, { seed: { status: 'complete' } })
  for (const readOnly of [true, false]) {
    ui.readOnly = readOnly
    assert.match(await ui.enterRoom('qa', true, true), /全部任务.*本会话/)
    assert.equal(ui.layer['data-private'], true)
    assert.equal(ui.inline, undefined)
    const create = ui.control('task-new')
    assert.equal(create.disabled, readOnly)
    if (!readOnly) {
      create.onClick()
      assert.equal(ui.dispatch, 'qa')
    }
    ui.control('task-back').onClick()
    assert.match(await ui.render(), /全部任务.*调度树.*暂无正在调度的会话/)
    assert.equal(ui.returned, true)
  }
})

test('An archive-only room loads history on demand and closing All tasks unmounts its expanded detail', async t => {
  const ui = await panel(t, { seed: { status: 'complete' } })
  ui.data.hasArchive = true
  const archived = { room: 'qa', id: 'old', title: 'Prior', status: 'ended', projects: [] }
  ui.history = () => ({ tasks: [archived, { ...archived, room: 'other', id: 'foreign', title: 'Foreign' }] })
  const initial = await ui.overview('qa')
  ui.overviewButton('all').onClick()
  const list = await ui.render()
  assert.ok(ui.control('task-archived'))
  assert.ok(!ui.requests.some(request => request.op === 'taskHistory'))
  ui.control('task-expand').onClick()
  await ui.render()
  ui.control('task-archived').onClick()
  assert.match(await ui.render(), /已归档.*Prior.*调度树/)
  assert.doesNotMatch(ui.all, /Foreign/)
  assert.deepEqual(ui.requests.at(-1), { op: 'taskHistory', room: 'qa', page: 0, query: '' })
  ui.control('task-toggle').onClick()
  assert.match(await ui.render(), /任务详情.*Prior.*调度树/)
  assert.equal(ui.inline['data-expanded'], true)
  ui.overviewButton('all').onClick()
  assert.equal(await ui.render(), initial)
  ui.overviewButton('all').onClick()
  assert.equal(await ui.render(), list)
  assert.equal(ui.inline['data-expanded'], undefined)
  assert.ok(ui.control('task-archived'))
})

test('empty and old completed private tasks do not occupy the overview or displace ongoing work', async t => {
  const ui = await panel(t, { seed: { status: 'complete' } })
  const old = { id: 'old', room: 'qa', title: 'Prior', status: 'active',
    projects: [{ sessionId: 's1', status: 'complete', workspaceTitle: 'app' }] }
  assert.match(await ui.overview('qa'), /全部任务.*调度树.*暂无正在调度的会话/)
  ui.data.tasks = [old]
  ui.selected = old.id
  assert.doesNotMatch(await ui.render(), /Prior/)
  ui.data.tasks.push({ id: 'new', room: 'qa', title: 'Next', status: 'active',
    projects: [{ sessionId: 's2', status: 'waiting', workspaceTitle: 'app' }] })
  assert.match(await ui.render(), /调度树.*Next.*等待输入/)
})

test('session archive and restore are scoped to private tasks and independent of workspace cleanup', async t => {
  const ui = await panel(t, { pricing: { state: 'included' } })
  const task = ui.data.tasks[0]
  Object.assign(task, { room: 'qa', status: 'ended', canArchiveSessions: true, canCleanup: true })
  await ui.enterRoom('qa', task.id, true)
  await ui.render()
  assert.equal(ui.control('task-archive-sessions'), undefined)
  assert.equal(ui.control('task-cleanup'), undefined)
  assert.match(await ui.menu(), /归档执行会话.*清理开发资源/)
  ui.sessionResult = { archivedSessions: 0 }
  await ui.control('task-archive-sessions').onClick()
  assert.match(await ui.render(), /没有可归档/)
  await ui.menu()
  ui.sessionResult = { archivedSessions: 1 }
  await ui.control('task-archive-sessions').onClick()
  delete task.canArchiveSessions
  task.archivedSessions = 1
  assert.match(await ui.render(), /已归档 1 个执行会话.*调度树/)
  ui.readOnly = true
  assert.match(await ui.menu(), /恢复执行会话/)
  assert.equal(ui.control('task-archive-sessions'), undefined)
  assert.equal(ui.control('task-restore-sessions').disabled, true)
  ui.readOnly = false
  await ui.render()
  ui.sessionResult = { restoredSessions: 1 }
  await ui.control('task-restore-sessions').onClick()
  assert.match(await ui.render(), /已恢复 1 个执行会话/)
  assert.deepEqual(ui.actions, ['archiveSessions', 'archiveSessions', 'restoreSessions'].map(op =>
    ({ op, room: 'qa', taskId: task.id })))
  await ui.enterRoom('qa', task.id)
  assert.equal(ui.control('task-more'), undefined)
  assert.ok(ui.control('task-cleanup'))
})

test('private task cleanup shows progress, a protected child and the result after archival', async t => {
  const ui = await panel(t, { pricing: { state: 'included' } })
  const task = ui.data.tasks[0]
  Object.assign(task, { room: 'qa', status: 'ended', archivedSessions: 1, canCleanup: true })
  delete task.projects[0].worktree
  await ui.overview('qa')
  ui.overviewButton('all').onClick()
  await ui.render()
  ui.control('task-toggle').onClick()
  await ui.render()
  async function confirm() {
    await ui.menu()
    ui.control('task-cleanup').onClick()
    await ui.render()
    return ui.control('task-cleanup-confirm')
  }
  let finish
  ui.sessionResult = new Promise(resolve => { finish = resolve })
  const pending = (await confirm()).onClick()
  assert.match(await ui.render(), /正在检查会话和开发资源/)
  finish({ archived: false, reason: 'child_session', text: '执行会话下还有子会话，任务未归档。' })
  await pending
  assert.match(await ui.render(), /子会话.*任务未归档/)
  assert.equal(ui.control('task-session-result').role, 'status')
  assert.ok(ui.control('task-back'))
  assert.deepEqual(ui.actions, [{ room: 'qa', op: 'cleanupTask', taskId: task.id }])

  const retry = await confirm()
  ui.sessionResult = Promise.reject({ code: 'still_running' })
  assert.equal(await retry.onClick(), false)
  await ui.render()
  assert.equal(ui.failed, 'still_running')
  assert.equal(ui.control('task-session-result'), undefined)

  ui.sessionResult = { archived: true, text: '任务已归档，对话和任务记录已保留。' }
  await (await confirm()).onClick()
  ui.data.tasks = []
  ui.data.hasArchive = true
  assert.match(await ui.render(), /任务已归档/)
  assert.equal(ui.control('task-back'), undefined)
  assert.ok(ui.control('task-archived'))
})

test('Room task centers isolate counts, search, references, controls and archives', async t => {
  const ui = await panel(t, { seed: { status: 'running' } })
  const group = { id: 'group-task', room: 'team', title: 'Check forms', origin: '18', status: 'active',
    projects: [{ sessionId: 'work', status: 'running', canPause: true }] }
  ui.data.messages = []
  ui.data.tasks = [group, { ...group, id: 'main-task', room: undefined, title: 'Main only' },
    { ...group, id: 'private-task', room: 'qa', title: 'Private only' }]
  ui.data.hasArchive = true
  ui.data.skillSuggestions = [{ name: 'main-suggestion' }]
  const list = await ui.enterRoom('team')
  assert.equal(ui.drawer['data-room'], 'team')
  assert.match(list, /Review group.*Check forms/)
  assert.doesNotMatch(list, /Main only|Private only|main-suggestion|CoBot 对话/)
  assert.equal(ui.control('task-toggle', 1), undefined)
  assert.deepEqual(ui.requests, [{ op: 'view', room: 'team' }])
  assert.equal(ui.control('chat-journal'), undefined)
  ui.control('task-new').onClick()
  assert.equal(ui.dispatch, 'team')
  ui.control('task-search').onChange({ target: { value: 'private' } })
  assert.doesNotMatch(await ui.render(), /Check forms|Private only/)
  ui.control('task-search').onChange({ target: { value: '' } })
  await ui.render()
  ui.control('task-toggle').onClick()
  await ui.render()
  for (const button of ['task-follow', 'task-resolve', 'task-assign-cobot', 'task-assign-workspace'])
    assert.equal(ui.control(button), undefined)
  ui.control('task-origin').onClick()
  assert.equal(ui.origin, '18')
  await ui.control('task-pause').onClick()
  assert.deepEqual(ui.actions, [{ op: 'pauseProject', room: 'team', sessionId: 'work' }])
  ui.control('task-back').onClick()
  await ui.render()
  ui.history = () => ({ tasks: ui.data.tasks })
  ui.control('task-archived').onClick()
  const archive = await ui.render()
  assert.match(archive, /Check forms/)
  assert.doesNotMatch(archive, /Private only|Main only/)
  assert.deepEqual(ui.requests.at(-1), { op: 'taskHistory', room: 'team', page: 0, query: '' })
  ui.control('task-toggle').onClick()
  await ui.render()
  await ui.control('task-restore').onClick()
  assert.deepEqual(ui.actions.at(-1), { room: 'team', op: 'restoreTask', taskId: 'group-task' })
  const bot = await ui.enterRoom('qa')
  assert.match(bot, /Private only/)
  assert.doesNotMatch(bot, /Check forms|Main only/)
  ui.data.hasArchive = false
  const empty = await ui.enterRoom('empty')
  assert.match(empty, /仅展示本会话/)
  assert.equal(ui.control('task-toggle'), undefined)
  ui.data.skillSuggestions = []
  await ui.enterRoom()
  ui.control('chat-activity').onClick()
  const main = await ui.render()
  assert.match(main, /Main only/)
  assert.doesNotMatch(main, /Check forms|Private only/)
})

test('private task cards, details and the overview distinguish merge blockers from questions', async t => {
  const ui = await panel(t, { check: { state: 'clean' } })
  const task = ui.data.tasks[0]
  Object.assign(task, { room: 'qa', title: 'Check forms', phase: 'awaiting_user', canReference: true,
    question: 'Which form?', reviewReason: 'conflict' })
  for (const view of [() => ui.overview('qa'), () => ui.enterRoom('qa', true, true), () => ui.enterRoom('qa', task.id, true)]) {
    const text = await view()
    assert.match(text, /合并受阻.*合并会产生冲突/)
    assert.doesNotMatch(text, /等你回复|回到聊天|Which form/)
    assert.equal(ui.overviewButton('answer'), undefined)
  }
  task.reviewReason = 'wrongBranch'
  assert.match(await ui.render(), /核对任务工作树的 work\/check 分支和原工作区的 feature 分支/)
  Object.assign(task, { phase: 'executing', resuming: true })
  assert.match(await ui.render(), /继续执行中/)
  assert.doesNotMatch(await ui.overview('qa'), /合并受阻|核对任务工作树/)
  assert.match(ui.tree, /继续执行中/)
})

test('mark complete is confirmed only for an eligible private task and never merges or cleans it', async t => {
  const ui = await panel(t, { check: { state: 'changes' } })
  const task = ui.data.tasks[0]
  Object.assign(task, { room: 'qa', title: 'Check forms', phase: 'awaiting_user', canReference: true })
  await ui.enterRoom('qa', task.id, true)
  assert.equal(ui.control('task-finish'), undefined)
  task.canFinish = true
  await ui.enterRoom('qa', task.id, false)
  assert.equal(ui.control('task-finish'), undefined)
  await ui.enterRoom('qa', true, true)
  await ui.menu()
  assert.equal(ui.control('task-finish'), undefined)
  assert.match(await ui.enterRoom('qa', task.id, true), /标记已完成/)
  ui.control('task-finish').onClick()
  assert.match(await ui.render(), /分支、工作树和对话都会保留，不会合并代码.*确认完成/)
  ui.control('task-dismiss').onClick()
  await ui.render()
  assert.equal(ui.control('task-finish-confirm'), undefined)
  assert.deepEqual(ui.actions, [])
  ui.control('task-finish').onClick()
  task.canFinish = false
  await ui.render()
  assert.equal(ui.control('task-finish-confirm'), undefined)
  task.canFinish = true
  await ui.enterRoom('qa', task.id, true)
  ui.control('task-finish').onClick()
  await ui.render()
  await ui.control('task-finish-confirm').onClick()
  assert.deepEqual(ui.actions, [{ op: 'crew', action: 'finishTask', taskId: task.id, room: 'qa' }])
})

test('task center and private overview share explicit reply and report retry capabilities', async t => {
  const ui = await panel(t, { check: { state: 'clean' } })
  const task = ui.data.tasks[0]
  Object.assign(task, { room: 'qa', title: 'Check forms', phase: 'awaiting_user', canReference: true })
  assert.match(await ui.overview('qa'), /调度树.*等你回复/)
  assert.equal(ui.overviewButton('answer'), undefined, 'a removed question has no chat anchor')
  Object.assign(task, { question: '保留哪个表单？', requestId: 1, replyId: 3 })
  const overview = await ui.render()
  assert.match(overview, /任务.*Check forms.*等你回复/)
  assert.doesNotMatch(overview, /保留哪个表单|回复此任务/)
  assert.equal(ui.overviewButton('answer')['aria-label'], '在聊天中回复 · Check forms')
  ui.overviewButton('answer').onClick()
  assert.equal(ui.reference, task.id)
  assert.equal(ui.locate, true)
  ui.readOnly = true
  await ui.render()
  assert.equal(ui.overviewButton('answer').disabled, true)
  ui.readOnly = false
  task.canReference = false
  assert.match(await ui.render(), /等你回复/)
  assert.equal(ui.overviewButton('answer'), undefined)
  task.canReference = true
  const list = await ui.enterRoom('qa', true, true)
  assert.match(list, /Check forms.*等你回复/)
  assert.doesNotMatch(list, /保留哪个表单|回复此任务/)
  const detail = await ui.enterRoom('qa', task.id, true)
  assert.match(detail, /回到聊天/)
  assert.doesNotMatch(detail, /保留哪个表单|回复此任务/)
  ui.reference = ui.locate = undefined
  ui.control('task-reference').onClick()
  assert.equal(ui.reference, task.id)
  assert.equal(ui.locate, true)
  Object.assign(task, { phase: 'report_failed', canRetryReport: true })
  const failure = await ui.render()
  assert.match(failure, /汇总失败.*不会重跑已完成的会话.*仅重试汇总/)
  assert.doesNotMatch(failure, /保留哪个表单？/)
  await ui.control('task-retry-report').onClick()
  assert.deepEqual(ui.actions, [{ op: 'crew', action: 'retryReport', room: 'qa', taskId: 'task' }])
  await ui.overview('qa')
  await ui.overviewButton('retry').onClick()
  assert.deepEqual(ui.actions.at(-1), ui.actions[0])
  assert.equal(ui.actions.length, 2)
  ui.running = true
  await ui.render()
  assert.equal(ui.overviewButton('retry'), undefined)
  ui.running = false
  Object.assign(task, { status: 'ended', phase: 'delivered', canRetryReport: false })
  await ui.enterRoom('qa', task.id, true)
  ui.control('task-reference').onClick()
  assert.equal(ui.reference, task.id)
  assert.equal(ui.locate, undefined)
  ui.control('tree-toggle').onClick()
  await ui.render()
  ui.control('tree-reference').onClick()
  assert.equal(ui.project.sessionId, task.projects[0].sessionId)
})

test('a group task remains active during integration and summarization without a chat-page link', async t => {
  const ui = await panel(t, { check: { state: 'clean' } })
  const task = ui.data.tasks[0]
  Object.assign(task, { room: 'team', phase: 'integrating' })
  assert.match(await ui.enterRoom('team', task.id), /正在集成验证/)
  assert.equal(ui.control('task-reference'), undefined)
  task.phase = 'summarizing'
  assert.match(await ui.render(), /正在汇总结果/)
  task.projects[0].status = 'ended'
  task.phase = 'failed'
  assert.match(await ui.render(), /结果待核验/)
})

test('A change of room drops cached tree status and scopes review and confirmation to the new room', async t => {
  const ui = await panel(t, { feature: { state: 'changes' } })
  await ui.expand('feature')
  assert.equal(ui.controls('review')[0].disabled, false)
  ui.data.tasks[0].room = 'team'
  ui.data.tasks[0].phase = 'complete'
  assert.match(await ui.enterRoom('team', 'task'), /已完成 · 检查中/)
  assert.equal(ui.controls('review').length, 0)
  await ui.expand('feature')
  ui.review = { canMerge: true, diff: '+done', revision: 'group-revision' }
  await ui.click('review')
  assert.deepEqual(ui.requests.at(-1), { op: 'review', room: 'team', sessionId: 'feature' })
  await ui.click('merge')
  await ui.click('confirm')
  assert.deepEqual(ui.actions, [
    { op: 'merge', room: 'team', sessionId: 'feature', revision: 'group-revision', viaChat: false },
  ])
  assert.doesNotMatch(await ui.enterRoom('qa', 'task'), /feature|group-revision/)
  assert.equal(ui.controls('review').length, 0)
})

test('Reopening shows cached worktree status while new checks run, scoped to the current grants', async t => {
  const reports = { a: { state: 'changes' }, b: { state: 'changes' } }
  const ui = await panel(t, reports)
  assert.match(await ui.render(), /有变更/)
  assert.match(await ui.remount(), /有变更/)
  assert.equal(ui.checks.length, 4)
  await ui.render()
  reports.b.state = 'clean'
  await ui.remount()
  assert.match(await ui.render(), /无变更/)
  assert.equal(ui.controls('integrate').length, 0)
  ui.data.cursor = { grants: 'new' }
  assert.match(await ui.render(), /检查中/)
  assertPassiveTree(ui)
  await ui.render()
  assert.equal(ui.checks.length, 8)
  assert.match(await ui.render(), /无变更/)
  ui.data.cursor.access = 'different'
  assert.match(await ui.remount(), /检查中/)
})

test('Review defaults to numbered changes with counts and keeps the exact raw patch available', async t => {
  const ui = await panel(t, { edit: { state: 'changes' } })
  const diff = 'diff --git a/a.js b/a.js\n@@ -2 +2 @@\n-old\n+new\n'
  ui.review = { canMerge: true, diff, revision: 'abc' }
  await ui.expand('edit')
  const view = await ui.click('review')
  assert.match(view, /1 个文件.*\+1.*−1.*a\.js.*2 − old.*2 \+ new/)
  assert.doesNotMatch(view, /diff --git/)
  assert.ok((await ui.click('raw')).includes(diff))
  assert.doesNotMatch(await ui.click('diff'), /diff --git/)
  ui.review.truncated = true
  assert.match(await ui.render(), /仅显示部分变更/)
  assert.equal(ui.controls('merge').length, 0)
  assert.equal(ui.controls('diff').length, 0)
})

test('Tool calls and retries keep one waiting row without stale text or background placeholders', async t => {
  const ui = await panel(t, { edit: { status: 'running' } })
  ui.data.running = true
  ui.data.draft = { key: 1, text: 'First attempt' }
  assert.match(await ui.render(), /First attempt/)
  const row = ui.waiting
  assert.ok(row)
  for (const draft of [undefined, { key: 3, text: '' }, undefined, { key: 5, text: '' }]) {
    ui.data.draft = draft
    assert.doesNotMatch(await ui.render(), /First attempt/)
    assert.equal(ui.waiting, row)
  }
  ui.data.running = false
  ui.data.cursor = { running: true }
  await ui.render()
  assert.equal(ui.waiting, undefined)
})

test('The workspace directory and its worktrees share progress without requiring user action', async t => {
  const ui = await panel(t, { a: { state: 'changes' }, b: { state: 'changes' } })
  const check = { taskId: 'task', workspace: 'app', sessionId: 'verify', title: 'Read-only verification', status: 'complete' }
  ui.projects.push(check)
  ui.data.messages.push({ role: 'notification', kind: 'complete', id: 4, at: Date.now(), project: check,
    text: 'Verified the changes', details: 'npm test' })
  const text = await ui.render()
  assert.match(text, /Verified the changes.*Read-only verification.*工作区原目录/)
  assert.equal(ui.controls('workspace').length, 1)
  assertPassiveTree(ui)
  assert.deepEqual(ui.actions, [])
})

test('Execution settings belong to the expanded session and distinguish planned, missing and disabled values', async t => {
  const ui = await panel(t, { inspect: { status: 'running' }, code: { status: 'running' }, archive: { state: 'clean' } })
  const [inspect, code] = ui.projects
  delete inspect.worktree
  inspect.execution = { provider: 'offline', model: 'flash', team: false, pending: true }
  code.execution = { model: 'pro', reasoningEffort: 'high', team: true }
  assert.doesNotMatch(await ui.render(), /模型|推理等级|团队协作/)
  const planned = await ui.expand('inspect')
  assert.match(planned, /待使用.*模型 flash.*推理等级 默认.*团队协作 关闭/)
  assert.doesNotMatch(planned, /high/)
  inspect.execution = { model: 'flash', reasoningEffort: 'low' }
  const active = await ui.render()
  assert.match(active, /模型 flash.*推理等级 low.*团队协作 未记录/i)
  assert.doesNotMatch(active, /待使用|团队协作 关闭/)
  const next = await ui.expand('code')
  assert.match(next, /工作树.*模型 pro.*推理等级 high.*团队协作 开启/i)
  assert.doesNotMatch(next, /flash/)
  const past = await ui.expand('archive')
  assert.match(past, /未记录/)
  assert.doesNotMatch(past, /团队协作 关闭|flash|high/)
  assert.deepEqual(ui.actions, [])
})

test('Workspaces fold independently and group dependent branches', async t => {
  const ui = await panel(t, { base: { state: 'changes' }, web: { state: 'changes' }, more: { state: 'changes' },
    child: { state: 'changes', tree: { dependsOn: ['work/base'] } } })
  Object.assign(ui.projects[1], { workspace: 'other', workspaceTitle: 'Portal' })
  const view = await ui.render()
  assert.match(view, /工作区 app.*工作区 Portal/)
  const order = () => ui.controls('toggle').map(row => row['data-session-id'])
  assert.deepEqual(order(), ['base', 'child', 'more', 'web'])
  await ui.click('workspace')
  assert.deepEqual(order(), ['web'])
  assert.equal(ui.controls('pick').length, 0)
  await ui.click('workspace')
  assert.match(await ui.expand('child'), /依赖.*work\/base/)
  assertPassiveTree(ui)
})

test('Dispatch trees keep execution and location separate from review and file details', async t => {
  const ui = await panel(t, { edit: { state: 'changes', path: '/lab/worktrees/a', sourceDirty: true, stats: {
    files: 1, additions: 3, deletions: 1, entries: [{ name: 'src/ui.js', additions: 3, deletions: 1 }],
  } } })
  const row = await ui.render()
  assert.match(row, /执行结果.*edit 有变更.*查看变更/)
  assert.doesNotMatch(row, /src\/ui\.js|\/lab\/worktrees|个文件|\+3|−1/)
  await ui.expand('edit')
  const [tree] = ui.dispatchTrees
  assert.match(tree, /工作区 app.*工作树 work\/edit 已完成.*\/lab\/worktrees\/a/)
  assert.doesNotMatch(tree, /查看变更|有变更|个文件|\+3|−1|src\/ui\.js|未提交|最新提交/)
  assert.equal(ui.controls('file').length, 0)
  ui.review = { canMerge: true, diff: '+change', revision: 'abc' }
  await ui.click('review', 'edit')
  assert.deepEqual(ui.requests.at(-1), { op: 'review', room: 'cobot', sessionId: 'edit' })
  await ui.click('merge')
  assert.deepEqual(ui.actions, [])

  Object.assign(ui.data.tasks[0], { room: 'qa', phase: 'awaiting_user' })
  await ui.overview('qa')
  await ui.expand('edit')
  assert.match(ui.tree, /等你回复.*工作区 app.*会话 edit 已完成 工作树 work\/edit/)
  assert.doesNotMatch(ui.tree, /查看变更|有变更|个文件|\+3|−1|src\/ui\.js|未提交|最新提交/)
  assert.equal(ui.controls('review').length, 0)
  assert.equal(ui.controls('file').length, 0)
  assert.equal(ui.controls('refresh').length, 0)
})

test('Read-only worktrees share checks and open their report without management controls', async t => {
  const ui = await panel(t, { search: { state: 'clean', canClean: true, sourceDirty: true }, pet: { state: 'clean' } })
  const card = await ui.render()
  assert.match(card, /工作树 work\/search 已完成.*执行结果.*无变更/)
  assert.doesNotMatch(card, /原工作区有未提交的修改|待审阅|查看变更|集成所选变更/)
  await ui.expand('search')
  await ui.click('report')
  assert.equal(ui.opened, 'search')
  assertPassiveTree(ui)
  assert.deepEqual(ui.actions, [])
  assert.deepEqual(ui.checks, [['cobot', 'treeStatus', 'search'], ['cobot', 'treeStatus', 'pet']])
  await ui.click('refresh')
  await ui.render()
  assert.equal(ui.checks.length, 4)
})

test('Completed and running worktrees show their status without branch controls', async t => {
  const ui = await panel(t, {
    a: { state: 'changes' }, b: { state: 'changes' }, c: { state: 'changes', tree: { dependsOn: ['work/a'] } },
    local: { state: 'uncommitted' }, snapshot: { state: 'changes', tree: { snapshot: true } },
    included: { state: 'included' }, other: { state: 'unavailable' },
    active: { status: 'running' }, old: { tree: { cleaned: true } },
  }, 'en')
  assert.match(await ui.expand('snapshot'), /Local snapshot/)
  assert.match(await ui.expand('c'), /Depends on.*work\/a.*Results.*Uncommitted changes.*In original branch.*Status unavailable.*Worktree removed/)
  assert.doesNotMatch(ui.dispatchTrees[0], /Uncommitted changes|Status unavailable|Worktree removed|View changes/)
  assert.equal(ui.checks.length, 7)
  await ui.expand('active')
  assertPassiveTree(ui)
  assert.deepEqual(ui.actions, [])
})

test('A steer can hide a summary without hiding the reviewed commit or splitting the task at a reminder', async t => {
  const ui = await panel(t, { mail: { state: 'changes' }, csv: { state: 'changes', status: 'ended' } })
  ui.data.messages.splice(1, 0, { role: 'user', text: '提醒我明天检查', at: Date.now(), id: 3 })
  ui.data.messages.push({ role: 'notification', project: ui.projects[1], kind: 'attention', at: Date.now(),
    text: '请打开任务会话查看。', id: 4 })
  const view = await ui.render()
  assert.match(view, /提醒我明天检查.*请打开任务会话查看。.*会话已完成 1\/2/)
  ui.review = { canMerge: true, diff: '+csv', revision: 'reviewed' }
  await ui.expand('csv')
  await ui.click('review', 'csv')
  await ui.click('merge')
  assert.equal(ui.actions.length, 0)
  await ui.click('confirm')
  assert.deepEqual(ui.actions[0], { room: 'cobot', op: 'merge', sessionId: 'csv', revision: 'reviewed', viaChat: false })
})

test('Missing evidence never bypasses Git status or the reviewed merge verdict', async t => {
  const ui = await panel(t, { mail: { state: 'changes' }, csv: { state: 'wrongBranch', status: 'ended' } })
  assert.match(await ui.render(), /执行结果.*csv 分支不一致/)
  assert.doesNotMatch(ui.dispatchTrees[0], /分支不一致|查看变更|请先保存改动/)
  assert.equal(ui.controls('integrate').length, 0)
  ui.review = { canMerge: false, reason: 'wrongBranch' }
  await ui.expand('csv')
  assert.match(await ui.click('review', 'csv'), /请先保存改动.*work\/csv.*feature.*恢复.*刷新/)
  assert.equal(ui.controls('merge').length, 0)
})

test('Historical integration metadata does not bring back manual branch selection or cross-task prompts', async t => {
  const ui = await panel(t, { a: { state: 'changes' }, b: { state: 'changes' },
    result: { state: 'changes', tree: { integration: { count: 2, outcome: 'passed' } } } })
  const taskId = 'integration'
  const result = { ...ui.projects.pop(), taskId, execution: { model: 'integration-model', team: false } }
  ui.data.tasks.push({ id: taskId, title: 'Combined tests', status: 'ended', projects: [result],
    integrations: [{ sessionId: result.sessionId, sourceTaskId: 'task', inputs: [
      { sessionId: 'a', head: 'abcd123456789' }, { sessionId: 'b', head: 'efab567890123' },
    ] }] })
  assert.doesNotMatch(await ui.render(), /关联任务|集成来源|审阅已有结果|待审阅|待我处理/)
  assertPassiveTree(ui)
  assert.deepEqual(ui.actions, [])
})

test('The integration result retains its test provenance and merges only after review and confirmation', async t => {
  const ui = await panel(t, { result: { state: 'changes', tree: { integration: { count: 2, outcome: 'passed' } } } })
  const card = await ui.expand('result')
  assert.match(card, /任务会话报告测试通过.*查看变更/)
  assert.doesNotMatch(card, /待审阅|核对测试命令|审阅并合并/)
  ui.review = { canMerge: true, diff: '+done', revision: 'exact' }
  await ui.click('review')
  await ui.click('merge')
  assert.deepEqual(ui.actions, [])
  await ui.click('confirm')
  assert.deepEqual(ui.actions, [{ room: 'cobot', op: 'merge', sessionId: 'result', revision: 'exact', viaChat: false }])
  const project = ui.projects[0]
  ui.projects[0] = { ...project, worktree: { ...project.worktree, decision: 'merged' } }
  assert.match(await ui.render(), /已合并到 feature/)
  assert.equal(ui.controls('review').length, 0)
})

test('Document integrations report review without implying a test run and still need confirmation', async t => {
  const ui = await panel(t, { docs: { state: 'changes', tree: { integration: { count: 2, outcome: 'reviewed' } } } })
  const card = await ui.expand('docs')
  assert.match(card, /已核对变更，未运行测试.*查看变更/)
  assert.doesNotMatch(card, /测试通过|测试命令|需重新核验/)
  ui.review = { canMerge: true, diff: '+docs', revision: 'docs-rev' }
  await ui.click('review')
  await ui.click('merge')
  assert.deepEqual(ui.actions, [])
  await ui.click('confirm')
  assert.deepEqual(ui.actions, [{ room: 'cobot', op: 'merge', sessionId: 'docs', revision: 'docs-rev', viaChat: false }])
})

for (const outcome of ['passed', 'reviewed']) test('A changed ' + outcome + ' result needs verification and keeps the conversation accessible', async t => {
  const ui = await panel(t, { result: { state: 'changes', retest: true, tree: { integration: { count: 2, outcome } } } })
  const card = await ui.expand('result')
  assert.match(card, /需重新核验/)
  assert.doesNotMatch(card, /测试通过|无需测试|已核对变更|审阅并合并/)
  ui.review = { canMerge: false, diff: '+changed', reason: 'retest' }
  assert.match(await ui.click('review'), /当前版本尚未通过核验/)
  assert.equal(ui.controls('merge').length, 0)
  await ui.click('keep')
  await ui.click('report')
  assert.equal(ui.opened, 'result')
})

test('A review without tests cannot satisfy an explicit test requirement', async t => {
  const integration = { count: 2, outcome: 'reviewed', requireTests: true }
  const ui = await panel(t, { result: { state: 'changes', tree: { integration } } })
  const card = await ui.expand('result')
  assert.match(card, /集成结果需重新核验/)
  assert.doesNotMatch(card, /已核对变更|测试通过/)
  ui.review = { canMerge: true, diff: '+changed', revision: 'new' }
  await ui.click('review')
  assert.equal(ui.controls('merge').length, 0)
})

test('A failing integration remains inspectable without prompting for manual integration', async t => {
  const ui = await panel(t, {
    a: { state: 'changes' }, b: { state: 'changes' },
    result: { state: 'changes', tree: { integration: { count: 2, outcome: 'failed' } } },
  })
  assert.match(await ui.render(), /任务会话报告检查未通过/)
  assertPassiveTree(ui)
  ui.review = { canMerge: false, reason: 'retest' }
  await ui.expand('result')
  await ui.click('review', 'result')
  assert.equal(ui.controls('merge').length, 0)
})

test('Merging refreshes sibling status and identifies already included work', async t => {
  const reports = { a: { state: 'changes' }, b: { state: 'changes' } }
  const ui = await panel(t, reports)
  await ui.render()
  const a = ui.projects[0]
  ui.projects[0] = { ...a, worktree: { ...a.worktree, decision: 'merged' } }
  reports.a = reports.b = { state: 'included', canClean: true }
  await ui.render()
  await ui.render()
  const updated = await ui.render()
  assert.match(updated, /已合并.*已纳入原分支/)
  assert.equal(ui.controls('integrate').length, 0)
  assert.equal(ui.controls('review').length, 0)
  assert.equal(ui.checks.length, 4)
})

test('Fresh replies and receipts reveal only unseen text, without replaying history or reduced-motion views', async t => {
  const ui = await panel(t, { edit: { status: 'running' } })
  const original = globalThis.matchMedia
  t.after(() => { globalThis.matchMedia = original })
  globalThis.matchMedia = () => ({ matches: true })
  t.mock.method(performance, 'now', () => 100)
  const user = { id: 3, role: 'user', at: Date.now(), text: '请并行开发' }
  const base = { ...ui.data, messages: [...ui.data.messages, user], cursor: { key: 1 } }
  const reply = { id: 4, role: 'assistant', at: Date.now(), text: '🎬 已经安排三个任务' }
  const page = { ...base, messages: [reply] }
  ui.data = ui.merge(base, page)
  const first = await ui.render()
  assert.match(first, /🎬/)
  assert.doesNotMatch(first, /已经安排/)
  const receipt = { ...reply, role: 'notification', kind: 'delegated' }
  assert.equal(ui.merge(base, { ...page, messages: [receipt] }).messages.at(-1).reveal.from, 0)
  const prefix = ui.merge(base, { cursor: base.cursor, patch: { offset: 0, text: '🎬 ' } })
  assert.equal(prefix.draft.reveal, undefined)
  const chunk = ui.merge(prefix, { cursor: base.cursor, patch: { offset: 3, text: '已经安排三个任务' } })
  assert.equal(chunk.draft.text, reply.text)
  assert.equal(chunk.draft.reveal.from, 3)
  assert.equal(ui.merge(chunk, page).messages.at(-1).reveal, chunk.draft.reveal)
  assert.equal(ui.merge(prefix, { ...page, reset: true }).messages[0].reveal, undefined)
  assert.equal(ui.merge(base, page, true).messages[0].reveal, undefined)
  assert.equal(ui.merge(undefined, page).messages[0].reveal, undefined)
  globalThis.matchMedia = () => ({ matches: false })
  ui.data = ui.merge(base, page)
  assert.match(await ui.render(), /🎬 已经安排三个任务/)
})

test('Partial changes do not hide failed work from the owner', async t => {
  const ui = await panel(t, { partial: { status: 'failed', state: 'changes' } })
  await ui.expand('partial')
  assert.equal(ui.control('chat-activity')['aria-label'], '任务中心 · 1 项待处理')
  assertPassiveTree(ui)
  ui.review = { canMerge: false, diff: '+partial', revision: 'reviewed' }
  await ui.click('review')
  assert.equal(ui.controls('merge').length, 0)
  await ui.click('discard')
  assert.deepEqual(ui.actions, [])
  await ui.click('confirm')
  assert.deepEqual(ui.actions, [{ room: 'cobot', op: 'discard', sessionId: 'partial', revision: 'reviewed', viaChat: false }])
})

test('The task center counts requests and keeps cancelled results reviewable in Finished only', async t => {
  const ui = await panel(t, {
    a: { state: 'changes' }, b: { state: 'changes' }, c: { state: 'changes' },
    test: { status: 'ended', state: 'changes', tree: { integration: { outcome: 'unknown', count: 3 } } },
    previous: { state: 'included' }, closed: { state: 'clean' },
  })
  const [a, b, c, integration, included, clean] = ui.projects
  const task = (id, status, ...members) => ({ id, status, source: 'user', title: 'Task ' + id,
    projects: members.map(member => ({ ...member, taskId: id })) })
  ui.data.tasks = [
    task('task', 'ended', a, b, c), task('test', 'cancelled', integration),
    task('included', 'ended', included), task('clean', 'cancelled', clean),
    task('run', 'active', { sessionId: 'run', status: 'running', title: 'Running' }),
    task('blocked', 'active', { sessionId: 'permission', status: 'waiting', title: 'Approval' }),
  ]
  await ui.render()
  assert.equal(ui.control('chat-activity')['aria-label'], '任务中心 · 1 项进行中 · 1 项待处理')
  ui.control('task-back').onClick()
  const view = await ui.render()
  assert.match(view, /当前任务 2.*已结束 4.*待我处理 1.*Task blocked.*等待输入.*进行中 1.*Task run/)
  assert.doesNotMatch(view, /Task task|Task test|Task included|Task clean/)
  assert.equal(ui.control('task-cancelled'), undefined)
  ui.control('task-ended').onClick()
  assert.match(await ui.render(), /Task task.*Task test.*已取消.*Task included.*Task clean.*已取消/)
  ui.control('task-toggle', 1).onClick()
  await ui.render()
  assert.match(await ui.expand('test'), /Task test.*已有结果和改动会保留.*需重新核验.*查看变更/)
  assert.ok(ui.control('tree-review'))
  ui.data.tasks[0].projects.forEach(p => { p.worktree = { ...p.worktree, decision: 'merged' } })
  ui.data.tasks[1].projects[0].worktree = { ...integration.worktree, decision: 'discarded' }
  ui.data.tasks.pop()
  await ui.render()
  assert.equal(ui.control('chat-activity')['aria-label'], '任务中心 · 1 项进行中')
  ui.data.tasks.pop()
  await ui.render()
  assert.equal(ui.control('chat-activity')['aria-label'], '任务中心')
})

test('Board and list share search, ordering, source filters and the task index', async t => {
  const ui = await panel(t, { seed: { status: 'running' } })
  ui.control('task-back').onClick()
  const github = { app: 'github', label: 'Release issue' }
  const feishu = { app: 'feishu', label: '需求评审记录' }
  ui.data.tasks = [
    { id: 'a', title: '旧消息', status: 'ended', stage: 'proposed', updated: 1, evidence: [github, feishu] },
    { id: 'b', title: '新消息', status: 'ended', stage: 'proposed', updated: 2, evidence: [github] },
    { id: 'c', title: '另一个来源', status: 'ended', stage: 'following', evidence: [feishu] },
  ]
  assert.match(await ui.render(), /新消息.*旧消息.*另一个来源/)
  assert.equal(ui.control('task-board')['aria-pressed'], true)
  assert.equal(ui.control('task-resize').role, 'separator')
  ui.control('task-expand').onClick()
  await ui.render()
  assert.equal(ui.drawer['aria-modal'], true)
  assert.equal(ui.control('task-resize'), undefined)
  ui.control('task-expand').onClick()
  ui.control('task-lane-following').onClick()
  await ui.render()
  assert.equal(ui.control('task-lane-following')['aria-pressed'], true)
  ui.control('task-list').onClick()
  await ui.menu('task-filter')
  ui.control('task-filter-github').onClick()
  const filtered = await ui.render()
  assert.match(filtered, /新消息.*旧消息/)
  assert.doesNotMatch(filtered, /另一个来源/)
  await ui.menu('task-filter')
  assert.equal(ui.control('task-filter-github')['aria-checked'], true)
  ui.control('task-filter-oldest').onClick()
  assert.match(await ui.render(), /旧消息.*新消息/)
  ui.control('task-toggle').onClick()
  assert.match(await ui.render(), /返回列表.*旧消息.*需求评审记录/)
  assert.ok(ui.control('task-prev-item').disabled)
  ui.control('task-next-item').onClick()
  await ui.render()
  assert.equal(ui.control('task-index', 1)['aria-current'], 'true')
  assert.ok(ui.control('task-next-item').disabled)
  ui.drawer.onKeyDown({ key: 'Escape', stopPropagation() {}, preventDefault() {} })
  await ui.render()
  assert.equal(ui.control('task-list')['aria-pressed'], true)
  ui.control('task-search').onChange({ target: { value: '评审记录' } })
  const matched = await ui.render()
  assert.match(matched, /旧消息/)
  assert.doesNotMatch(matched, /新消息/)
  ui.control('task-search').onChange({ target: { value: '无此消息' } })
  assert.match(await ui.render(), /没有匹配的任务/)
  ui.control('task-clear').onClick()
  assert.match(await ui.render(), /新消息.*旧消息.*另一个来源/)
  assert.deepEqual(ui.actions, [])
})

test('The card menu uses per-project controls, confirms cancellation and removes actions while stopping', async t => {
  const ui = await panel(t, { build: { status: 'running' }, docs: { status: 'paused' }, other: { status: 'running' } })
  const [task] = ui.data.tasks
  Object.assign(task, { title: '交付新版', canCancel: true })
  task.projects[0].canPause = true
  task.projects[1].canResume = true
  ui.control('task-back').onClick()
  await ui.render()
  assert.equal(ui.control('task-more')['aria-haspopup'], 'menu')
  assert.match(await ui.menu(), /暂停 · build.*继续执行 · docs/)
  assert.equal(ui.control('task-pause', 1), undefined)
  assert.equal(ui.control('task-pause').role, 'menuitem')
  await ui.control('task-pause').onClick()
  await ui.render()
  assert.equal(ui.control('task-pause'), undefined)
  ui.control('task-toggle').onClick()
  await ui.render()
  await ui.control('task-resume').onClick()
  ui.control('task-back').onClick()
  await ui.render()
  await ui.menu()
  ui.control('task-cancel').onClick()
  assert.match(await ui.render(), /任务会移到「已结束」.*结果和改动会保留.*保留任务.*确认取消任务/)
  ui.control('task-dismiss').onClick()
  await ui.render()
  assert.deepEqual(ui.actions, [
    { room: 'cobot', op: 'pauseProject', sessionId: 'build' }, { room: 'cobot', op: 'resumeProject', sessionId: 'docs' },
  ])
  await ui.menu()
  ui.control('task-cancel').onClick()
  await ui.render()
  await ui.control('task-cancel-confirm').onClick()
  assert.deepEqual(ui.actions.at(-1), { room: 'cobot', op: 'cancelTask', taskId: 'task' })
  task.status = 'stopping'
  assert.match(await ui.render(), /进行中 1.*交付新版.*停止中/)
  assert.equal(ui.control('chat-activity')['aria-label'], '任务中心 · 1 项进行中')
  await ui.menu()
  for (const name of ['pause', 'resume', 'cancel']) assert.equal(ui.control('task-' + name), undefined)
})

test('The card menu offers tracking and stopping follow-up without starting a project', async t => {
  const ui = await panel(t, { seed: { status: 'running' } })
  ui.control('task-back').onClick()
  const suggestion = { id: 'item', title: '确认上线', status: 'ended', stage: 'proposed' }
  ui.data.tasks = [suggestion]
  await ui.render()
  await ui.menu()
  assert.ok(ui.control('task-later'))
  ui.drawer.onKeyDown({ key: 'Escape', stopPropagation() {}, preventDefault() {} })
  await ui.render()
  assert.equal(ui.control('task-more')['aria-expanded'], false)
  await ui.menu()
  await ui.control('task-track').onClick()
  suggestion.stage = 'following'
  await ui.render()
  assert.match(await ui.menu(), /停止跟进/)
  assert.equal(ui.control('task-track'), undefined)
  await ui.control('task-ignore').onClick()
  assert.deepEqual(ui.actions, ['follow', 'ignore'].map(decision => ({ room: 'cobot', op: 'taskDecision', taskId: 'item', decision })))
})

test('A proposed item can be discussed with its sources and a removable reference before any work starts', async t => {
  const ui = await panel(t, { seed: { status: 'running' } })
  ui.data.tasks = [{
    id: 'task', origin: '1', stage: 'proposed', status: 'active', title: '确认评审时间',
    summary: '请核对周三的时间。<b>请回复</b>',
    evidence: [
      { app: 'feishu', label: '评审记录', url: 'https://team.feishu.cn/doc/123' },
      { app: 'github', label: 'Issue 42', url: 'https://github.com/example/demo/issues/42' },
      { app: 'feishu', label: '仅提供标题' },
      { app: 'feishu', label: '非来源域名', url: 'https://fakefeishu.cn/doc/123' },
      { app: 'github', label: '其他端口', url: 'https://github.com:8123/example' },
      { app: 'github', label: '带用户信息', url: 'https://user@github.com/example' },
      { app: 'github', label: '不安全链接', url: 'javascript:void(0)' },
    ],
  }]
  const view = await ui.render()
  assert.match(view, /待我处理 1.*确认评审时间.*飞书 · GitHub.*待确认.*请核对周三的时间。<b>请回复<\/b>.*仅提供标题/)
  assert.equal(ui.control('task-source').href, 'https://team.feishu.cn/doc/123')
  assert.equal(ui.control('task-source', 1).href, 'https://github.com/example/demo/issues/42')
  assert.equal(ui.control('task-source', 1).rel, 'noopener noreferrer')
  assert.equal(ui.control('task-source', 2), undefined)
  assert.ok(ui.control('task-origin'))
  assert.equal(ui.control('task-cancel'), undefined)
  assert.equal(ui.control('activity-project'), undefined)
  ui.composer.write('这次先分析风险')
  await ui.render()
  const frame = globalThis.requestAnimationFrame
  t.after(() => { globalThis.requestAnimationFrame = frame })
  globalThis.requestAnimationFrame = fn => fn()
  ui.control('task-follow').onClick()
  await ui.render()
  assert.equal(ui.composer.task, '确认评审时间')
  assert.equal(ui.composer.draft.taskId, 'task')
  assert.equal(ui.composer.draft.text, '这次先分析风险')
  ui.composer.removeTask()
  await ui.render()
  assert.equal(ui.composer.draft.taskId, null)
  assert.equal(ui.composer.draft.text, '这次先分析风险')
  assert.deepEqual(ui.actions, [])
})

test('A shared notice links each visible task to its own details, even without a project assignment', async t => {
  const ui = await panel(t, { seed: { status: 'running' } })
  ui.control('chat-back').onClick()
  ui.data.tasks = ['first', 'second'].map(id => ({
    id, status: 'ended', stage: 'proposed', title: '事项 ' + id, summary: '详情 ' + id, origin: '42',
  }))
  ui.data.messages = [{ id: '42', role: 'notification', at: Date.now(), text: '两项新进展',
    taskIds: ['first', 'unavailable', 'second'] }]
  assert.match(await ui.render(), /两项新进展.*事项 first.*事项 second/)
  assert.equal(ui.control('task-open', 2), undefined)
  ui.control('task-open', 1).onClick()
  const view = await ui.render()
  assert.match(view, /待我处理 2.*详情 second/)
  assert.doesNotMatch(view, /详情 first|unavailable/)
  assert.equal(ui.control('task-index', 1)['aria-current'], 'true')
  ui.control('chat-back').onClick()
  // Old chat pages can arrive before the host has registered the tasks.
  delete ui.data.messages[0].taskIds
  ui.data.tasks = [{ ...ui.data.tasks[0], notices: [42] }]
  assert.match(await ui.render(), /两项新进展.*事项 first/)
  assert.ok(ui.control('task-open'))
  assert.equal(ui.control('task-open', 1), undefined)
})

test('Related PRs use a compact status link and an expandable list of stopped tasks', async t => {
  const ui = await panel(t, { seed: { status: 'running' } })
  ui.control('chat-back').onClick()
  const ids = ['1456', '1455', '1434']
  ui.data.tasks = ids.map((id, i) => ({ id, title: 'Review org/repo #' + id + ' · 完整标题',
    status: 'ended', stage: i ? 'ignored' : 'proposed', origin: '42', notices: [42], projects: [],
    evidence: [{ app: 'github', label: 'org/repo #' + id }] }))
  ui.data.messages = [{ id: '42', role: 'notification', at: Date.now() - 1800000, text: '三个 PR 有更新' },
    ...ids.slice(1).map(id => ({ id, role: 'notification', at: Date.now(), text: '已停止跟进。',
      taskAction: { action: 'ignore', source: 'panel', status: 'ignored', taskId: id } }))]
  const inline = await ui.render()
  assert.match(inline, /关联任务.*#1456.*待确认.*2 项已停止跟进/)
  assert.doesNotMatch(inline, /完整标题|#1455|#1434/)
  assert.equal(ui.control('task-event'), undefined)
  assert.match(ui.control('task-open')['aria-label'], /#1456 · 完整标题/)
  assert.equal(ui.control('task-stopped-toggle')['aria-expanded'], false)
  ui.control('task-stopped-toggle').onClick()
  assert.match(await ui.render(), /#1455 · 完整标题.*#1434 · 完整标题/)
  ui.control('task-open', 2).onClick()
  await ui.render()
  assert.equal(ui.control('task-index', 1)['aria-current'], 'true')
  ui.control('chat-back').onClick()
  ui.data.tasks.pop()
  ui.data.messages.pop()
  const reduced = await ui.render()
  assert.doesNotMatch(reduced, /1434/)
  assert.match(reduced, /1 项已停止跟进/)
  ui.data.messages[1].taskAction.wasFollowing = false
  assert.match(await ui.render(), /1 项已忽略/)
})

test('Related items disambiguate identical PR numbers and expose overflow without guessing numbers from titles', async t => {
  const ui = await panel(t, { seed: { status: 'running' } }, 'en')
  ui.control('chat-back').onClick()
  ui.data.tasks = ['one', 'two', 'three'].map((id, i) => ({
    id, title: 'Handle #' + i, stage: 'proposed', status: 'ended', origin: '1', notices: [1], projects: [],
    evidence: i < 2 ? [{ app: 'github', label: id + '/repo #99' }] : [],
  }))
  ui.data.messages = [{ role: 'notification', id: '1', text: 'Update', at: Date.now() }]
  assert.match(await ui.render(), /one\/repo #99.*two\/repo #99.*1 more/)
  ui.control('task-stopped-toggle').onClick()
  assert.match(await ui.render(), /Handle #2/)
})

test('Follow-ups defer attention for one day and keep local decisions separate from active assignments', async t => {
  const ui = await panel(t, { check: { status: 'running' } }, 'en')
  const [task] = ui.data.tasks
  const projects = task.projects
  Object.assign(task, { title: 'Release review', stage: 'proposed', projects: [] })
  ui.data.readOnly = true
  await ui.render()
  await ui.menu()
  assert.ok(ui.control('task-later').disabled && ui.control('task-resolve').disabled && ui.control('task-ignore').disabled)
  ui.data.readOnly = false
  await ui.render()
  await ui.control('task-later').onClick()
  const now = Date.now()
  task.stage = 'following'
  task.snoozeUntil = now + 86_400_000
  assert.match(await ui.render(), /Following up 1.*Release review.*Snoozed until/)
  assert.equal(ui.control('chat-activity')['aria-label'], 'Task center')
  t.mock.method(Date, 'now', () => now + 86_400_001)
  assert.match(await ui.render(), /Needs your attention 1.*Awaiting confirmation/)
  delete task.snoozeUntil
  assert.match(await ui.render(), /Following up 1.*Monitoring/)
  await ui.menu()
  await ui.control('task-ignore').onClick()
  task.stage = 'ignored'
  assert.match(await ui.render(), /Finished 1.*Release review.*Ignored/)
  assert.equal(ui.control('task-ignore'), undefined)
  task.stage = 'proposed'
  await ui.render()
  await ui.menu()
  await ui.control('task-resolve').onClick()
  task.stage = 'resolved'
  assert.match(await ui.render(), /Finished 1.*Release review.*Resolved/)
  assert.deepEqual(ui.actions, ['later', 'ignore', 'resolve'].map(decision => ({ room: 'cobot', op: 'taskDecision', taskId: 'task', decision })))
  task.stage = 'following'
  task.projects = projects
  assert.match(await ui.render(), /In progress 1.*Release review/)
  assert.equal(ui.control('task-later'), undefined)
  assert.equal(ui.control('task-ignore'), undefined)
  assert.equal(ui.control('task-resolve'), undefined)
})

test('Unmerged changes quietly prevent early cleanup without creating an attention item', async t => {
  const ui = await panel(t, { code: { state: 'changes' } })
  const [task] = ui.data.tasks
  Object.assign(task, { status: 'ended', title: '检查部署', stage: 'ignored', canCleanup: true })
  const card = await ui.render()
  assert.match(card, /检查部署.*有变更/)
  assert.doesNotMatch(card, /待我处理|待审阅/)
  await ui.expand('code')
  assert.ok(ui.control('tree-review'))
  assert.equal(ui.control('task-cleanup'), undefined)
  task.projects[0].worktree.decision = 'merged'
  task.retained = true
  assert.match(await ui.render(), /待我处理 1.*已保留，仍有资源待核对/)
  ui.control('task-cleanup').onClick()
  assert.match(await ui.render(), /任务记录和对话会保留.*无法还原.*确认整理/)
  assert.deepEqual(ui.actions, [])
  ui.sessionResult = { archived: false, text: '未能确认所有资源都可以安全清理，任务未归档。' }
  await ui.control('task-cleanup-confirm').onClick()
  assert.deepEqual(ui.actions, [{ room: 'cobot', op: 'cleanupTask', taskId: 'task' }])
  assert.match(await ui.render(), /任务未归档/)
  delete task.retained
  assert.match(await ui.render(), /已结束 1.*整理任务/)
  assert.equal(ui.control('task-cleanup-confirm'), undefined)
  ui.control('task-back').onClick()
  await ui.render()
  ui.control('task-ended').onClick()
  assert.match(await ui.render(), /已结束 1.*交付 7 天后/)
  ui.data.tasks.push({ id: 'old', status: 'cancelled', title: '保留现场', canCleanup: true })
  ui.control('task-organize').onClick()
  const candidates = await ui.render()
  assert.match(candidates, /逐项确认整理.*整理工作区 1.*检查部署/)
  assert.doesNotMatch(candidates, /保留现场/)
  assert.equal(ui.actions.length, 1)
  ui.control('task-toggle').onClick()
  await ui.render()
  assert.ok(ui.control('task-cleanup'))
})

test('Archive search is lazy and paginated, with restoration required before following up', async t => {
  const ui = await panel(t, { seed: { status: 'running' } })
  const calls = []
  ui.data.tasks = []
  ui.data.hasArchive = true
  ui.history = args => {
    calls.push(args)
    const title = args.query ? '销售周报' : '设计方案 ' + args.page
    const archived = args.query ? { projects: [{ sessionId: 'sales', workspace: 'sales', status: 'complete',
      worktree: { cleaned: true, branchRemoved: true } }] } : { stage: 'resolved' }
    return { tasks: [{ id: 'past' + args.page, title, origin: '2', status: 'ended', summary: '已提交汇总', ...archived }],
      more: !args.page }
  }
  assert.doesNotMatch(await ui.render(), /设计方案|暂无任务/)
  assert.deepEqual(calls, [])
  ui.control('task-archived').onClick()
  assert.match(await ui.render(), /已归档.*设计方案 0.*第 1 页/)
  assert.deepEqual(calls.at(-1), { room: 'cobot', op: 'taskHistory', query: '', page: 0 })
  assert.equal(ui.control('task-search').maxLength, 160)
  assert.ok(ui.control('task-previous').disabled)
  ui.control('task-toggle').onClick()
  assert.match(await ui.render(), /设计方案 0.*已解决.*查看原对话.*恢复任务/)
  ui.control('task-back').onClick()
  await ui.render()
  ui.control('task-next').onClick()
  assert.match(await ui.render(), /设计方案 1.*第 2 页/)
  assert.deepEqual(calls.at(-1), { room: 'cobot', op: 'taskHistory', query: '', page: 1 })
  assert.ok(ui.control('task-next').disabled)
  ui.control('task-search').onChange({ target: { value: ' 周报 ' } })
  t.mock.timers.enable({ apis: ['setTimeout'] })
  assert.doesNotMatch(await ui.render(), /设计方案/)
  t.mock.timers.tick(250)
  assert.match(await ui.render(), /销售周报.*第 1 页/)
  assert.deepEqual(calls.at(-1), { room: 'cobot', op: 'taskHistory', query: '周报', page: 0 })
  ui.control('task-toggle').onClick()
  assert.match(await ui.render(), /已提交汇总.*临时分支已回收.*查看原对话.*移回工作区/)
  assert.ok(ui.control('task-origin'))
  assert.equal(ui.control('task-follow'), undefined)
  assert.equal(ui.control('task-cleanup'), undefined)
  await ui.control('task-restore').onClick()
  assert.deepEqual(ui.actions, [{ room: 'cobot', op: 'restoreTask', taskId: 'past0' }])
})

test('owner can review a chat request, inspect and explicitly approve without the task drawer', async t => {
  const ui = await panel(t, { filter: { state: 'changes' } })
  await ui.render()
  ui.control('chat-back').onClick()
  ui.data.taskPrompt = { id: 'request', taskId: 'task', sessionId: 'filter' }
  ui.review = { canMerge: true, diff: '+filter', revision: 'rev' }
  await ui.render()
  assert.equal(ui.control('task-toggle'), undefined)
  assert.equal(ui.control('tree-merge'), undefined)
  assert.ok(ui.control('chat-review'))
  ui.control('chat-confirm').onClick()
  await ui.render()
  assert.match(await ui.click('merge'), /feature/)
  assert.deepEqual(ui.actions, [])
  await ui.click('confirm')
  assert.deepEqual(ui.actions, [{ room: 'cobot', op: 'merge', sessionId: 'filter', revision: 'rev', viaChat: true }])
})

test('private chat links review local or incoming changes without opening or confirming automatically', async t => {
  const ui = await panel(t, { filter: { state: 'changes', sourceDirty: true } })
  ui.data.room = 'bot'
  const task = ui.data.tasks[0]
  Object.assign(task, { room: 'bot', canReference: true })
  ui.review = { canMerge: true, diff: '+filter', sourceDiff: '+local', sourceChangeCount: 1, revision: 'v1' }
  await ui.overview('bot')
  await new Promise(resolve => setTimeout(resolve, 10))
  await ui.render()
  assert.equal(ui.reviewLinks({ ...task, id: 'another' }), undefined)
  assert.equal(ui.reviewLinks({ ...task, canReference: false }), undefined)
  assert.match(ui.reviewLinks(task), /查看本次变更.*查看原工作区改动/)
  assert.equal(ui.control('tree-merge'), undefined)
  ui.control('crew-review-source').onClick()
  assert.match(await ui.render(), /\+local/)
  assert.equal(ui.control('tree-merge'), undefined)
  assert.equal(ui.control('tree-discard'), undefined)
  assert.match(await ui.click('taskChanges'), /\+filter.*保留这些改动/)
  await ui.click('keep')
  assert.equal(ui.control('tree-merge'), undefined)
  ui.reviewLinks(task)
  ui.control('crew-review').onClick()
  await ui.render()
  await ui.click('merge')
  assert.deepEqual(ui.actions, [])
  await ui.click('confirm')
  assert.deepEqual(ui.actions, [{ room: 'bot', op: 'merge', sessionId: 'filter', revision: 'v1', viaChat: true }])
  ui.projects[0].worktree.decision = 'merged'
  await ui.render()
  assert.equal(ui.reviewLinks(task), undefined)
})

test('private review links favor the verified combination and honor a specific session request', async t => {
  const integration = { count: 2, outcome: 'passed', sourceSessionIds: ['first', 'second'] }
  const ui = await panel(t, { first: { state: 'changes' }, second: { state: 'changes' },
    combined: { state: 'changes', tree: { integration } } })
  const task = ui.data.tasks[0]
  Object.assign(task, { room: 'bot', canReference: true })
  await ui.overview('bot')
  assert.equal(ui.reviewLinks(task).match(/查看本次变更/g).length, 1)
  assert.equal(ui.control('crew-review')['data-session-id'], 'combined')
  ui.reviewLinks(task, 'second')
  assert.equal(ui.control('crew-review', 1)['data-session-id'], 'second')
  assert.equal(ui.reviewLinks(task, 'unrelated'), undefined)
})

test('early cleanup is a separate owner confirmation in the main chat', async t => {
  const ui = await panel(t, { docs: { state: 'clean' } })
  await ui.render()
  ui.control('chat-back').onClick()
  ui.data.taskPrompt = { id: 'cleanup', taskId: 'task' }
  assert.match(await ui.render(), /移回会话无法还原/)
  assert.equal(ui.control('task-toggle'), undefined)
  assert.deepEqual(ui.actions, [])
  await ui.control('chat-confirm').onClick()
  assert.deepEqual(ui.actions, [{ room: 'cobot', op: 'cleanupTask', taskId: 'task', promptId: 'cleanup' }])
  ui.data.readOnly = true
  await ui.render()
  assert.equal(ui.control('chat-confirm'), undefined)
})

test('Completed sessions keep their own links and pending branch checks stay in results', async t => {
  const ui = await panel(t, {
    pet: { state: 'wrongBranch', sourceDirty: true },
    search: { state: 'wrongBranch', sourceDirty: true },
  })
  Object.assign(ui.data.tasks[0], { status: 'ended', title: 'pet' })
  Object.assign(ui.data.messages.at(-1), { summary: '已核对启动流程。', details: '检查日志' })
  const card = (await ui.expand('pet')).split('返回看板').at(-1)
  assert.match(card, /已完成 2\/2.*pet等 2 项工作.*pet.*查看结果.*search.*执行结果.*pet 分支不一致.*结果摘要.*已核对启动流程。.*检查日志.*search 分支不一致/)
  assert.equal(card.match(/结果摘要/g).length, 1)
  assert.doesNotMatch(ui.dispatchTrees[0], /结果摘要|分支不一致|查看变更|请先保存改动|原工作区有未提交的修改/)
  assert.doesNotMatch(card, /无变更|原工作区有未提交的修改/)
  assert.equal(ui.control('chat-activity')['aria-label'], '任务中心 · 1 项待处理')
  assert.deepEqual(ui.controls('review').map(b => b['data-session-id']), ['pet', 'search'])
  assert.equal(ui.controls('clean').length, 0)
  assert.equal(ui.controls('integrate').length, 0)
  await ui.control('tree-report').onClick()
  assert.equal(ui.opened, 'pet')
  assert.match(await ui.expand('search'), /search.*查看结果/)
  assert.equal(ui.controls('review').length, 2)
  await ui.control('tree-report').onClick()
  assert.equal(ui.opened, 'search')
  assert.deepEqual(ui.actions, [])
  ui.control('task-back').onClick()
  assert.match(await ui.render(), /已完成 · 分支待核对/)
})

test('A direct assignment shows its available summary and never presents it as a later unverified result', async t => {
  const ui = await panel(t, { docs: { state: 'clean' } }, 'en')
  delete ui.projects[0].worktree
  ui.data.messages.at(-1).summary = 'Checked the guide.'
  await ui.expand('docs')
  const detail = async () => (await ui.render()).split('Back to board').at(-1)
  assert.match(await detail(), /View result.*Results.*Result summary.*Checked the guide\./)
  await ui.control('activity-project').onClick()
  assert.equal(ui.opened, 'docs')
  ui.projects[0].status = 'ended'
  const ended = await detail()
  assert.match(ended, /Open chat/)
  assert.doesNotMatch(ended, /View result|Result summary|Checked the guide/)
  assert.deepEqual(ui.actions, [])
})

test('New tasks can be saved without starting work, and switching destinations keeps the brief', async t => {
  const ui = await panel(t, { seed: { status: 'running' } })
  ui.control('task-back').onClick()
  ui.composer.write('尚未发送的聊天草稿')
  await ui.render()
  ui.control('task-new').onClick()
  await ui.render()
  assert.ok(ui.control('task-save').disabled && ui.control('task-submit').disabled)
  ui.control('task-brief').onChange({ target: { value: '检查文档' } })
  ui.control('task-mode-workspace').onClick()
  await ui.render()
  assert.equal(ui.control('task-brief').value, '检查文档')
  assert.ok(ui.control('task-workspace').disabled && ui.control('task-submit').disabled)
  await ui.control('task-save').onClick()
  await ui.render()
  assert.equal(ui.actions.length, 1)
  assert.equal(ui.actions[0].op, 'saveTask')
  assert.equal(ui.actions[0].text, '检查文档')
  assert.equal(ui.composer.draft.text, '尚未发送的聊天草稿')
  assert.equal(ui.control('task-brief'), undefined)
})

test('Pending work can go to CoBot or a workspace without copying chat drafts or external evidence', async t => {
  const ui = await panel(t, { seed: { status: 'running' } })
  ui.data.tasks = [{ id: 'task', origin: '2', stage: 'proposed', status: 'ended', title: '查看日志',
    evidence: [{ app: 'github', label: 'Issue' }], summary: '外部摘要', updated: 10, projects: [] }]
  ui.workspaces = [{ id: 'app', title: 'App' }, { id: 'web', title: 'Web' }]
  ui.control('task-back').onClick()
  await ui.render()
  ui.control('task-assign-workspace').onClick()
  await ui.render()
  assert.equal(ui.control('task-submit'), undefined)
  assert.equal(ui.control('task-brief'), undefined)
  await ui.control('task-workspace', 1).onClick()
  await ui.render()
  assert.deepEqual(ui.actions, [{ room: 'cobot', op: 'prepareTaskDraft', taskId: 'task', workspace: 'web', updated: 10 }])
  assert.deepEqual(ui.initialized, { sessionId: 'fresh', prompt: '查看日志', whenDraftExists: 'keep' })
  assert.equal(ui.opened, 'fresh')
  ui.change({ phase: 'sending', draft: '只读检查' })
  ui.change({ phase: 'plain', draft: '' })
  assert.equal(ui.change, undefined)
  ui.control('chat-activity').onClick()
  await ui.render()
  ui.control('task-assign-cobot').onClick()
  await ui.render()
  await ui.control('task-submit').onClick()
  await ui.render()
  assert.equal(ui.control('chat-back'), undefined)
  assert.equal(ui.actions[1].taskId, 'task')
  assert.equal(ui.actions[1].op, 'send')
  assert.doesNotMatch(ui.actions[1].text, /外部摘要/)
})

test('a single workspace opens a personal task directly, clearing the input unlinks the draft', async t => {
  const ui = await panel(t, { seed: { status: 'running' } })
  ui.data.tasks = [{ id: 'task', origin: '2', stage: 'proposed', status: 'ended', title: '查看日志',
    summary: '查看日志\n只读检查', updated: 10, projects: [] }]
  ui.workspaces = [{ id: 'app', title: 'App' }]
  ui.composer.write('私聊草稿')
  await ui.render()
  await ui.control('task-assign-workspace').onClick()
  assert.equal(ui.initialized.prompt, '查看日志\n只读检查')
  assert.equal(ui.opened, 'fresh')
  assert.equal(ui.composer.draft.text, '私聊草稿')
  ui.change({ phase: 'plain', draft: '' })
  assert.deepEqual(ui.actions[1], { room: 'cobot', op: 'discardTaskDraft', sessionId: 'fresh' })
})

test('a blocked native draft leaves the new task editable and never falls back to sending', async t => {
  const ui = await panel(t, { seed: { status: 'running' } })
  ui.workspaces = [{ id: 'app', title: 'App' }]
  ui.control('task-back').onClick()
  await ui.render()
  ui.control('task-new').onClick()
  await ui.render()
  ui.control('task-mode-workspace').onClick()
  ui.control('task-brief').onChange({ target: { value: 'Check the docs' } })
  await ui.render()
  ui.initialization = 'preserved'
  await ui.control('task-submit').onClick()
  await ui.render()
  assert.equal(ui.opened, undefined)
  assert.equal(ui.failed, 'draft_unavailable')
  assert.equal(ui.control('task-brief').value, 'Check the docs')
  assert.deepEqual(ui.actions, [{ room: 'cobot', op: 'prepareTaskDraft', workspace: 'app' }, { room: 'cobot', op: 'discardTaskDraft', sessionId: 'fresh' }])
})

test('Finished work without an original chat can start a new brief, without guessing a reference', async t => {
  const ui = await panel(t, { docs: { state: 'clean' } })
  ui.workspaces = [{ id: 'app', title: 'App' }]
  ui.control('task-assign-cobot').onClick()
  assert.match(await ui.render(), /找不到可引用的原对话/)
  assert.ok(ui.control('task-submit').disabled)
  assert.equal(ui.control('task-workspace').value, 'app')
  ui.control('task-workspace').onChange({ target: { value: '' } })
  ui.control('task-brief').onChange({ target: { value: '检查帮助文档' } })
  await ui.render()
  await ui.control('task-submit').onClick()
  assert.equal(ui.actions[0].op, 'send')
  assert.equal(ui.actions[0].taskId, undefined)
})

test('A handoff links to its session and can be reassigned without copying its transcript into the request', async t => {
  const ui = await panel(t, { seed: { status: 'running' } })
  ui.data.tasks = [{ id: 'task', origin: '2', stage: 'proposed', status: 'ended', title: '下载名单',
    summary: '目标：实现 CSV 下载\n已尝试：接口已通过测试', updated: 10, projects: [],
    handoff: { sessionId: 'original', workspace: 'api' } }]
  ui.workspaces = [{ id: 'api', title: 'Backend' }, { id: 'web', title: 'Frontend' }]
  ui.bots = [{ id: 'designer', name: '设计助手', workspaces: [ui.workspaces[1]] }]
  assert.match(await ui.render(), /打开原会话/)
  await ui.control('task-origin').onClick()
  assert.equal(ui.opened, 'original')
  ui.control('task-assign-cobot').onClick()
  await ui.render()
  assert.equal(ui.control('task-assignee').value, '')
  assert.equal(ui.control('task-workspace').value, 'api')
  assert.ok(!ui.control('task-submit').disabled)
  ui.control('task-assignee').onChange({ target: { value: 'designer' } })
  const dialog = (await ui.render()).split('执行助手').at(-1)
  assert.match(dialog, /Frontend/)
  assert.doesNotMatch(dialog, /Backend/)
  assert.ok(ui.control('task-submit').disabled)
  await ui.control('task-submit').onClick()
  assert.deepEqual(ui.actions, [])
  ui.control('task-workspace').onChange({ target: { value: 'web' } })
  await ui.render()
  assert.ok(!ui.control('task-submit').disabled)
  await ui.control('task-submit').onClick()
  const [{ requestId, ...request }] = ui.actions
  assert.ok(requestId)
  assert.deepEqual(request, { room: 'cobot', op: 'delegateTask', taskId: 'task', updated: 10,
    botId: 'designer', workspace: 'web', text: '' })
  assert.match(await ui.render(), /已委派给 设计助手/)
})

test('New tasks can target a Bot with automatic workspace selection, preserving the brief when switching modes', async t => {
  const ui = await panel(t, { seed: { status: 'running' } }, 'en')
  ui.workspaces = [{ id: 'app', title: 'App' }]
  ui.bots = [{ id: 'review', name: 'Reviewer', workspaces: ui.workspaces }]
  ui.control('task-new').onClick()
  await ui.render()
  ui.control('task-brief').onChange({ target: { value: 'Check the docs' } })
  ui.control('task-assignee').onChange({ target: { value: 'review' } })
  ui.control('task-mode-workspace').onClick()
  await ui.render()
  assert.equal(ui.control('task-workspace').value, 'app')
  assert.equal(ui.control('task-assignee'), undefined)
  ui.control('task-mode-cobot').onClick()
  await ui.render()
  assert.equal(ui.control('task-workspace').value, '')
  assert.equal(ui.control('task-assignee').value, 'review')
  await ui.control('task-submit').onClick()
  const [{ requestId, ...request }] = ui.actions
  assert.ok(requestId)
  assert.deepEqual(request, { room: 'cobot', op: 'delegateTask', botId: 'review', text: 'Check the docs' })
})

test('A failed task can target a new workspace, but an active assignment only accepts supplements', async t => {
  const ui = await panel(t, { docs: { status: 'running' } })
  ui.workspaces = [{ id: 'app', title: 'App' }, { id: 'web', title: 'Web' }]
  Object.assign(ui.data.tasks[0], { origin: '0', updated: 20 })
  await ui.render()
  ui.control('task-assign-cobot').onClick()
  await ui.render()
  assert.equal(ui.control('task-workspace'), undefined)
  ui.control('task-dismiss').onClick()
  ui.projects[0].status = 'failed'
  await ui.render()
  ui.control('task-assign-cobot').onClick()
  await ui.render()
  assert.equal(ui.control('task-workspace').value, 'app')
  assert.ok(ui.control('task-submit').disabled)
  ui.control('task-brief').onChange({ target: { value: '请重试' } })
  ui.control('task-workspace').onChange({ target: { value: 'web' } })
  await ui.render()
  await ui.control('task-submit').onClick()
  const [{ requestId, ...request }] = ui.actions
  assert.ok(requestId)
  assert.deepEqual(request, { room: 'cobot', op: 'delegateTask', taskId: 'task', updated: 20,
    workspace: 'web', text: '请重试' })
})
