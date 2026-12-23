import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { createChat } from '../client/chat.js'
import { createTaskCenter } from '../client/task-center.js'
import { parseReviewDiff } from '../client/review-diff.js'
import { createTimeline } from '../client/timeline.js'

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
  const ui = { visible: false, checks: [], actions: [], projects,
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
  const hooks = []
  let index, effects, controls
  const Chat = createChat({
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
      useState(initial) {
        const i = index++
        if (!(i in hooks)) hooks[i] = initial
        return [hooks[i], update => { hooks[i] = typeof update === 'function' ? update(hooks[i]) : update }]
      },
      useRef: initial => hooks[index++] ??= { current: initial },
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
      if (args.op === 'taskHistory') return { data: ui.history(args) }
      if (args.op === 'taskWorkspaces') return { data: { workspaces: ui.workspaces || [] } }
      return { data: args.op === 'view' ? ui.data : ui.review }
    },
    useAction: () => ({ busy: false, run: async (method, args) => {
      if (typeof method === 'function') {
        try { await method(args) } catch (error) { ui.failed = error.code; return false }
      } else ui.actions.push(args)
      return true
    } }),
    async call(method, args) {
      const { op, sessionId } = args
      if (op === 'prepareTaskDraft' || op === 'discardTaskDraft') {
        ui.actions.push(args)
        return { sessionId: 'fresh' }
      }
      ui.checks.push([method, op, sessionId])
      return { head: 'head-' + sessionId, ...reports[sessionId] }
    },
    h(type, props, ...children) {
      // Keep drawer hooks independent of the number of chat messages.
      if (type?.name === 'TaskCenter') index = 500
      if (type?.name === 'Archive') index = 800
      if (type?.name === 'Assignment') index = 900
      if (type?.name === 'Review') index = 1000
      if (type?.name === 'StreamingReply') ui.waiting = props.key
      if (typeof type === 'function') return type({ ...props, children })
      if (props?.ref) props.ref.current = { closest() {}, showModal() {}, focus() {}, scrollIntoView() {},
        querySelectorAll() { return [] } }
      if (type === 'aside' && props?.role === 'dialog') ui.drawer = props
      const key = props?.['data-memory']
      if (key) (controls[key] ??= []).push(props)
      return children.flat(Infinity).filter(Boolean).join(' ')
    },
  })
  ui.render = async () => {
    index = 0
    effects = []
    controls = {}
    ui.waiting = undefined
    const text = Chat({})
    if (!controls['task-brief']) for (let key = 900; key < Math.min(hooks.length, 1000); key++) delete hooks[key]
    // Closing the drawer unmounts its local selection and archive search.
    if (!controls['chat-back']) for (let key = 500; key < Math.min(hooks.length, 1000); key++) delete hooks[key]
    for (const fn of effects) fn()
    await new Promise(resolve => setImmediate(resolve))
    return text
  }
  ui.control = (key, index = 0) => controls[key]?.[index]
  ui.menu = async (key = 'task-more', index = 0) => {
    ui.control(key, index).onClick({ currentTarget: { focus() {} } })
    return ui.render()
  }
  ui.controls = key => controls['tree-' + key] || []
  ui.remount = async () => {
    hooks.length = 0
    await ui.render()
    ui.control('task-open').onClick()
    return ui.render()
  }
  ui.click = async key => {
    const [button] = ui.controls(key)
    assert.ok(button && !button.disabled, key)
    await button.onClick()
    return ui.render()
  }
  await ui.render()
  assert.deepEqual(ui.checks, [])
  assert.equal(ui.controls('select').length, 0)
  assert.equal(ui.controls('review').length, 0)
  assert.equal(ui.controls('integrate').length, 0)
  assert.equal(ui.control('activity-project'), undefined)
  ui.control('task-open').onClick()
  ui.visible = true
  await ui.render()
  return ui
}

test('Reopening shows cached tree controls while new checks run, scoped to the current grants', async t => {
  const reports = { a: { state: 'changes' }, b: { state: 'changes' } }
  const ui = await panel(t, reports)
  assert.ok(ui.controls('integrate')[0].disabled)
  await ui.render()
  assert.equal(ui.controls('integrate')[0].disabled, false)
  ui.controls('select')[1].onChange({ target: { checked: false } })
  await ui.render()
  assert.match(await ui.remount(), /已选 1 项/)
  assert.equal(ui.checks.length, 4)
  await ui.render()
  assert.equal(ui.controls('select')[1].checked, false)
  reports.b.state = 'clean'
  await ui.remount()
  assert.match(await ui.render(), /无变更/)
  assert.equal(ui.controls('integrate').length, 0)
  ui.data.cursor = { grants: 'new' }
  assert.match(await ui.render(), /正在检查变更/)
  assert.ok(ui.controls('integrate')[0].disabled)
  await ui.render()
  assert.equal(ui.checks.length, 8)
  assert.match(await ui.render(), /无变更/)
  ui.data.cursor.access = 'different'
  assert.match(await ui.remount(), /正在检查变更/)
})

test('Review defaults to numbered changes with counts and keeps the exact raw patch available', async t => {
  const ui = await panel(t, { edit: { state: 'changes' } })
  const diff = 'diff --git a/a.js b/a.js\n@@ -2 +2 @@\n-old\n+new\n'
  ui.review = { canMerge: true, diff, revision: 'abc' }
  await ui.render()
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

test('The ordinary verification stays readable above one set of worktree actions', async t => {
  const ui = await panel(t, { a: { state: 'changes' }, b: { state: 'changes' } })
  const check = { taskId: 'task', workspace: 'app', sessionId: 'verify', title: 'Read-only verification', status: 'complete' }
  ui.projects.push(check)
  ui.data.messages.push({ role: 'notification', kind: 'complete', id: 4, at: Date.now(), project: check,
    text: 'Verified the changes', details: 'npm test' })
  const text = await ui.render()
  assert.match(text, /Verified the changes.*Read-only verification.*集成并测试/)
  assert.equal(ui.controls('integrate').length, 1)
  assert.equal(ui.controls('select').length, 2)
  await ui.click('integrate')
  assert.deepEqual(ui.actions[0].sessionIds, ['a', 'b'])
})

test('Visible read-only worktrees share checks, open their report and require explicit cleanup confirmation', async t => {
  const ui = await panel(t, { search: { state: 'clean', canClean: true, sourceDirty: true }, pet: { state: 'clean' } })
  const card = await ui.render()
  assert.match(card, /原工作区有未提交的修改.*无变更/)
  assert.doesNotMatch(card, /待审阅|查看变更|集成并测试/)
  await ui.click('report')
  assert.equal(ui.opened, 'search')
  assert.match(await ui.click('clean'), /保留/)
  assert.deepEqual(ui.actions, [])
  await ui.click('cleanConfirm')
  assert.deepEqual(ui.actions, [{ op: 'cleanTree', sessionId: 'search', head: 'head-search' }])
  assert.deepEqual(ui.checks, [['bond', 'treeStatus', 'search'], ['bond', 'treeStatus', 'pet']])
  await ui.click('refresh')
  await ui.render()
  assert.equal(ui.checks.length, 4)
})

test('Integration sends only selected committed work with matching heads and no chat draft', async t => {
  const ui = await panel(t, {
    a: { state: 'changes' }, b: { state: 'changes' }, c: { state: 'changes', tree: { dependsOn: ['work/a'] } },
    local: { state: 'uncommitted' }, snapshot: { state: 'changes', tree: { snapshot: true } },
    included: { state: 'included' }, other: { state: 'unavailable' },
    active: { status: 'running' }, old: { tree: { cleaned: true } },
  }, 'en')
  const text = await ui.render()
  assert.match(text, /Local snapshot/)
  assert.match(text, /Depends on.*work\/a.*Uncommitted changes.*In original branch.*Status unavailable/)
  assert.equal(ui.checks.length, 7)
  const choices = ui.controls('select')
  assert.equal(choices.length, 3)
  assert.ok(choices.every(c => c.checked))
  choices[1].onChange({ target: { checked: false } })
  await ui.render()
  ui.controls('select')[0].onChange({ target: { checked: false } })
  await ui.render()
  assert.equal(ui.controls('integrate')[0].disabled, true)
  ui.controls('select')[0].onChange({ target: { checked: true } })
  await ui.render()
  await ui.click('integrate')
  const [request] = ui.actions
  assert.ok(request.requestId)
  assert.deepEqual(ui.actions, [{ op: 'integrate', sessionIds: ['a', 'c'], heads: ['head-a', 'head-c'], requestId: request.requestId }])
})

test('A steer can hide a summary without hiding the reviewed commit or splitting the task at a reminder', async t => {
  const ui = await panel(t, { mail: { state: 'changes' }, csv: { state: 'changes', status: 'ended' } })
  ui.data.messages.splice(1, 0, { role: 'user', text: '提醒我明天检查', at: Date.now(), id: 3 })
  ui.data.messages.push({ role: 'notification', project: ui.projects[1], kind: 'attention', at: Date.now(),
    text: '请打开任务会话查看。', id: 4 })
  const view = await ui.render()
  assert.match(view, /提醒我明天检查.*请打开任务会话查看。.*已完成 2\/2/)
  assert.equal(ui.controls('integrate').length, 1)
  assert.equal(ui.controls('select').length, 2)
  await ui.click('integrate')
  assert.deepEqual(ui.actions[0].sessionIds, ['mail', 'csv'])
  assert.deepEqual(ui.actions[0].heads, ['head-mail', 'head-csv'])
  ui.review = { canMerge: true, diff: '+csv', revision: 'reviewed' }
  ui.controls('review')[1].onClick()
  await ui.render()
  await ui.click('merge')
  assert.equal(ui.actions.length, 1)
  await ui.click('confirm')
  assert.deepEqual(ui.actions[1], { op: 'merge', sessionId: 'csv', revision: 'reviewed', viaChat: false })
})

test('Missing evidence never bypasses Git status or the reviewed merge verdict', async t => {
  const ui = await panel(t, { mail: { state: 'changes' }, csv: { state: 'wrongBranch', status: 'ended' } })
  assert.match(await ui.render(), /分支不一致.*保存改动.*work\/csv.*feature.*恢复.*刷新/)
  assert.equal(ui.controls('integrate').length, 0)
  ui.review = { canMerge: false, reason: 'wrongBranch' }
  ui.controls('review')[1].onClick()
  assert.match(await ui.render(), /请先保存改动/)
  assert.equal(ui.controls('merge').length, 0)
})

test('The integration result retains its test provenance and merges only after review and confirmation', async t => {
  const ui = await panel(t, { result: { state: 'changes', tree: { integration: { count: 2, outcome: 'passed' } } } })
  assert.match(await ui.render(), /任务会话报告测试通过.*核对测试命令和覆盖范围.*确认后才会合并到 feature.*审阅并合并到 feature/)
  ui.review = { canMerge: true, diff: '+done', revision: 'exact' }
  await ui.click('review')
  await ui.click('merge')
  assert.deepEqual(ui.actions, [])
  await ui.click('confirm')
  assert.deepEqual(ui.actions, [{ op: 'merge', sessionId: 'result', revision: 'exact', viaChat: false }])
  const project = ui.projects[0]
  ui.projects[0] = { ...project, worktree: { ...project.worktree, decision: 'merged' } }
  assert.match(await ui.render(), /已合并到 feature/)
  assert.equal(ui.controls('review').length, 0)
})

test('A changed integration result needs another test run and keeps the conversation accessible', async t => {
  const ui = await panel(t, { result: { state: 'changes', retest: true, tree: { integration: { count: 2, outcome: 'passed' } } } })
  assert.match(await ui.render(), /需复测/)
  ui.review = { canMerge: false, diff: '+changed', reason: 'retest' }
  assert.match(await ui.click('review'), /当前版本缺少通过测试的记录/)
  assert.equal(ui.controls('merge').length, 0)
  await ui.click('keep')
  await ui.click('report')
  assert.equal(ui.opened, 'result')
})

test('A failing integration remains inspectable and the original branches remain eligible for retry', async t => {
  const ui = await panel(t, {
    a: { state: 'changes' }, b: { state: 'changes' },
    result: { state: 'changes', tree: { integration: { count: 2, outcome: 'failed' } } },
  })
  assert.match(await ui.render(), /任务会话报告测试失败/)
  assert.equal(ui.controls('select').length, 2)
  assert.equal(ui.controls('integrate')[0].disabled, false)
  ui.review = { canMerge: false, reason: 'retest' }
  ui.controls('review')[2].onClick()
  await ui.render()
  assert.equal(ui.controls('merge').length, 0)
})

test('Merging refreshes sibling status and removes already included work from the selection', async t => {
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
  assert.equal(ui.control('chat-activity')['aria-label'], '任务中心 · 2 项待处理')
  ui.control('task-back').onClick()
  const view = await ui.render()
  assert.match(view, /当前任务 3.*已结束 3.*待我处理 2.*Task blocked.*等待输入.*Task task.*3 项变更待审阅.*进行中 1.*Task run/)
  assert.doesNotMatch(view, /Task test|Task included|Task clean/)
  assert.equal(ui.control('task-cancelled'), undefined)
  ui.control('task-ended').onClick()
  assert.match(await ui.render(), /Task test.*已取消.*Task included.*Task clean.*已取消/)
  ui.control('task-toggle').onClick()
  assert.match(await ui.render(), /Task test.*已有结果和改动会保留.*需复测.*查看变更/)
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
    { op: 'pauseProject', sessionId: 'build' }, { op: 'resumeProject', sessionId: 'docs' },
  ])
  await ui.menu()
  ui.control('task-cancel').onClick()
  await ui.render()
  await ui.control('task-cancel-confirm').onClick()
  assert.deepEqual(ui.actions.at(-1), { op: 'cancelTask', taskId: 'task' })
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
  assert.deepEqual(ui.actions, ['follow', 'ignore'].map(decision => ({ op: 'taskDecision', taskId: 'item', decision })))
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
  assert.deepEqual(ui.actions, ['later', 'ignore', 'resolve'].map(decision => ({ op: 'taskDecision', taskId: 'task', decision })))
  task.stage = 'following'
  task.projects = projects
  assert.match(await ui.render(), /In progress 1.*Release review/)
  assert.equal(ui.control('task-later'), undefined)
  assert.equal(ui.control('task-ignore'), undefined)
  assert.equal(ui.control('task-resolve'), undefined)
})

test('An unresolved Git review takes priority over an external stage or a cleanup candidate', async t => {
  const ui = await panel(t, { code: { state: 'changes' } })
  const [task] = ui.data.tasks
  Object.assign(task, { status: 'ended', title: '检查部署', stage: 'ignored', canCleanup: true })
  assert.match(await ui.render(), /待我处理 1.*检查部署.*1 项变更待审阅/)
  assert.ok(ui.control('tree-review'))
  assert.equal(ui.control('task-cleanup'), undefined)
  task.projects[0].worktree.decision = 'merged'
  task.retained = true
  assert.match(await ui.render(), /待我处理 1.*已保留，仍有资源待核对/)
  ui.control('task-cleanup').onClick()
  assert.match(await ui.render(), /任务记录和对话会保留.*无法还原.*确认整理/)
  assert.deepEqual(ui.actions, [])
  await ui.control('task-cleanup-confirm').onClick()
  assert.deepEqual(ui.actions, [{ op: 'cleanupTask', taskId: 'task' }])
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
  assert.deepEqual(calls.at(-1), { op: 'taskHistory', query: '', page: 0 })
  assert.equal(ui.control('task-search').maxLength, 160)
  assert.ok(ui.control('task-previous').disabled)
  ui.control('task-toggle').onClick()
  assert.match(await ui.render(), /设计方案 0.*已解决.*查看原对话.*恢复任务/)
  ui.control('task-back').onClick()
  await ui.render()
  ui.control('task-next').onClick()
  assert.match(await ui.render(), /设计方案 1.*第 2 页/)
  assert.deepEqual(calls.at(-1), { op: 'taskHistory', query: '', page: 1 })
  assert.ok(ui.control('task-next').disabled)
  ui.control('task-search').onChange({ target: { value: ' 周报 ' } })
  t.mock.timers.enable({ apis: ['setTimeout'] })
  assert.doesNotMatch(await ui.render(), /设计方案/)
  t.mock.timers.tick(250)
  assert.match(await ui.render(), /销售周报.*第 1 页/)
  assert.deepEqual(calls.at(-1), { op: 'taskHistory', query: '周报', page: 0 })
  ui.control('task-toggle').onClick()
  assert.match(await ui.render(), /已提交汇总.*临时分支已回收.*查看原对话.*移回工作区/)
  assert.ok(ui.control('task-origin'))
  assert.equal(ui.control('task-follow'), undefined)
  assert.equal(ui.control('task-cleanup'), undefined)
  await ui.control('task-restore').onClick()
  assert.deepEqual(ui.actions, [{ op: 'restoreTask', taskId: 'past0' }])
})

test('A live branch selection outlasts the five-minute remount cache', async t => {
  const ui = await panel(t, { a: { state: 'changes' }, b: { state: 'changes' }, c: { state: 'changes' } })
  await ui.render()
  ui.controls('select')[1].onChange({ target: { checked: false } })
  const later = Date.now() + 301_000
  t.mock.method(Date, 'now', () => later)
  await ui.render()
  await ui.render()
  assert.deepEqual(ui.controls('select').map(c => c.checked), [true, false, true])
  ui.controls('select')[0].onChange({ target: { checked: false } })
  await ui.render()
  assert.equal(ui.control('tree-integrate').disabled, true)
  ui.controls('select')[1].onChange({ target: { checked: true } })
  await ui.render()
  await ui.click('integrate')
  assert.deepEqual(ui.actions[0].sessionIds, ['b', 'c'])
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
  assert.deepEqual(ui.actions, [{ op: 'merge', sessionId: 'filter', revision: 'rev', viaChat: true }])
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
  assert.deepEqual(ui.actions, [{ op: 'cleanupTask', taskId: 'task', promptId: 'cleanup' }])
  ui.data.readOnly = true
  await ui.render()
  assert.equal(ui.control('chat-confirm'), undefined)
})

test('Completed results open their own sessions and share one branch warning without clearing the pending check', async t => {
  const ui = await panel(t, {
    pet: { state: 'wrongBranch', sourceDirty: true },
    search: { state: 'wrongBranch', sourceDirty: true },
  })
  Object.assign(ui.data.tasks[0], { status: 'ended', title: 'pet' })
  Object.assign(ui.data.messages.at(-1), { summary: '已核对启动流程。', details: '检查日志' })
  const card = (await ui.render()).split('返回看板').at(-1)
  assert.match(card, /已完成 2\/2.*pet等 2 项工作.*执行结果.*pet.*查看结果.*结果摘要.*已核对启动流程。.*检查日志.*search.*查看结果/)
  assert.equal(card.match(/结果摘要/g).length, 1)
  assert.equal(card.match(/请先保存改动/g).length, 1)
  assert.equal(card.match(/原工作区有未提交的修改/g).length, 1)
  assert.match(card, /2 项工作分支不一致.*work\/pet.*work\/search.*恢复分支后刷新/)
  assert.doesNotMatch(card, /无变更/)
  assert.equal(ui.control('chat-activity')['aria-label'], '任务中心 · 1 项待处理')
  assert.equal(ui.controls('review').length, 2)
  assert.equal(ui.controls('clean').length, 0)
  assert.equal(ui.controls('integrate').length, 0)
  await ui.control('tree-report', 1).onClick()
  assert.equal(ui.opened, 'search')
  await ui.control('tree-report').onClick()
  assert.equal(ui.opened, 'pet')
  assert.deepEqual(ui.actions, [])
  ui.control('task-back').onClick()
  assert.match(await ui.render(), /已完成 · 分支待核对/)
})

test('A direct assignment shows its available summary and never presents it as a later unverified result', async t => {
  const ui = await panel(t, { docs: { state: 'clean' } }, 'en')
  delete ui.projects[0].worktree
  ui.data.messages.at(-1).summary = 'Checked the guide.'
  const detail = async () => (await ui.render()).split('Back to board').at(-1)
  assert.match(await detail(), /View result.*Result summary.*Checked the guide\./)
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

test('Pending work can go to Bond or a workspace without copying chat drafts or external evidence', async t => {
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
  assert.deepEqual(ui.actions, [{ op: 'prepareTaskDraft', taskId: 'task', workspace: 'web', updated: 10 }])
  assert.deepEqual(ui.initialized, { sessionId: 'fresh', prompt: '查看日志', whenDraftExists: 'keep' })
  assert.equal(ui.opened, 'fresh')
  ui.change({ phase: 'sending', draft: '只读检查' })
  ui.change({ phase: 'plain', draft: '' })
  assert.equal(ui.change, undefined)
  ui.control('chat-activity').onClick()
  await ui.render()
  ui.control('task-assign-bond').onClick()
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
  assert.deepEqual(ui.actions[1], { op: 'discardTaskDraft', sessionId: 'fresh' })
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
  assert.deepEqual(ui.actions, [{ op: 'prepareTaskDraft', workspace: 'app' }, { op: 'discardTaskDraft', sessionId: 'fresh' }])
})

test('Finished work without an original chat can start a new brief, without guessing a reference', async t => {
  const ui = await panel(t, { docs: { state: 'clean' } })
  ui.workspaces = [{ id: 'app', title: 'App' }]
  ui.control('task-assign-bond').onClick()
  assert.match(await ui.render(), /找不到可引用的原对话/)
  assert.ok(ui.control('task-submit').disabled)
  ui.control('task-brief').onChange({ target: { value: '检查帮助文档' } })
  await ui.render()
  await ui.control('task-submit').onClick()
  assert.equal(ui.actions[0].op, 'send')
  assert.equal(ui.actions[0].taskId, undefined)
})
