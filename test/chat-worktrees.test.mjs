import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { createChat } from '../client/chat.js'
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
    data: { enabled: true, messages, tasks: [{ projects }] } }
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
    ctx: { uiWorkspace: { async openSession(id) { ui.opened = id } } },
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
    createTimeline, parseReviewDiff, createComposer: () => () => '', date: () => '',
    avatars: { useAvatar: () => ({}), useMood: () => ({}), Avatar: () => '' },
    Markdown: ({ text }) => text, Problem: () => '',
    t: (key, args) => dict[key].replace(/\{(\w+)\}/g, (_, field) => args[field]),
    useView(_, args, interval, merge) {
      if (merge) ui.merge = merge
      return { data: args.op === 'view' ? ui.data : ui.review }
    },
    useAction: () => ({ busy: false, run: async (_, args) => { ui.actions.push(args); return true } }),
    async call(method, { op, sessionId }) {
      ui.checks.push([method, op, sessionId])
      return { head: 'head-' + sessionId, ...reports[sessionId] }
    },
    h(type, props, ...children) {
      if (type?.name === 'StreamingReply') ui.waiting = props.key
      if (typeof type === 'function') return type({ ...props, children })
      if (props?.ref) props.ref.current = { closest() {}, showModal() {} }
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
    for (const fn of effects) fn()
    await new Promise(resolve => setImmediate(resolve))
    return text
  }
  ui.controls = key => controls['tree-' + key] || []
  ui.remount = async () => {
    hooks.length = 0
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
  assert.deepEqual(ui.actions[1], { op: 'merge', sessionId: 'csv', revision: 'reviewed' })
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
  assert.deepEqual(ui.actions, [{ op: 'merge', sessionId: 'result', revision: 'exact' }])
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
