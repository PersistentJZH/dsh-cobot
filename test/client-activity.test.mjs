import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { createActivity } from '../client/activity.js'
import { createHub } from '../client/settings.js'

const now = new Date(2026, 11, 18, 15).getTime()
const cobot = (id, props = {}) => ({
  id, kind: 'followup', source: 'cobot', started: now, ended: now + 25000,
  status: 'complete', notified: false, ...props,
})
const memory = (id, props = {}) => ({
  id, kind: 'organize', source: 'memory', project: 'Books', status: 'complete',
  started: now - 86400000, ended: now - 86397000, ...props,
})

// Exercise the same components and localized controls as the bundled renderer.
function panel(language, rows, source = 'all') {
  const dict = JSON.parse(readFileSync(new URL('../locale/' + language + '.json', import.meta.url))).ui
  const t = (key, args) => dict[key].replace(/\{(\w+)\}/g, (_, field) => args[field])
  const memoryIssue = createHub({ t, React: {}, createLibrary: ui => ui.memoryIssue })
  const props = { initialSource: source, cobotEnabled: true, canLeave: () => true,
    onSettings: page => { ui.settings = page }, openLibrary: target => { ui.opened = target } }
  const ui = { data: { today: '2026-12-18', enabled: true, rows, limit: 20, offset: 0, total: rows.length,
    counts: { all: rows.length, memory: rows.filter(r => r.source === 'memory').length,
      cobot: rows.filter(r => r.source === 'cobot').length } }, props }
  const state = []
  let index
  const Activity = createActivity({
    React: {
      useState(initial) {
        const slot = index++
        if (!(slot in state)) state[slot] = initial
        return [state[slot], value => { state[slot] = value }]
      },
      useRef: initial => state[index++] ??= { current: initial },
      useEffect: fn => fn(),
      useLayoutEffect() {},
    },
    avatars: {
      useAvatar: active => { ui.avatarCalls.push(active); return { id: 'selected' } },
      Avatar({ avatar, still }) {
        assert.equal(still, true)
        return 'avatar-' + avatar.id
      },
    },
    useView(method, args, interval) {
      if (args.id) {
        ui.lookup = args
        return { data: ui.detail ?? ui.data, error: ui.error }
      }
      ui.view = { method, args, interval }
      return { data: ui.data, error: ui.error }
    },
    useAction: () => ({ busy: false, run: (...args) => { ui.action = args } }),
    call: async (method, args) => { ui.request = [method, args]; return ui.target },
    openCoBot() { ui.chat = true },
    icon: name => name === 'projects' ? 'stack' : '',
    t, memoryIssue,
    Problem: ({ error }) => error?.code,
    h(type, attrs, ...children) {
      if (typeof type === 'function') return type({ ...attrs, children })
      const text = children.flat(Infinity).filter(v => v || v === 0).join(' ').replace(/\s+/g, ' ').trim()
      const name = attrs?.['data-memory']?.slice('activity-'.length)
      if (name) ui.controls[name === 'entry' ? 'row' + attrs['data-id'] : name] = { ...attrs, text }
      return text
    },
  })
  ui.render = (active = true) => {
    index = 0
    ui.controls = {}
    ui.avatarCalls = []
    return Activity({ active, ...props })
  }
  ui.click = name => {
    ui.controls[name].onClick()
    return ui.render()
  }
  ui.change = (name, value) => {
    ui.controls[name].onChange({ target: { value } })
    return ui.render()
  }
  ui.render()
  return ui
}

test('Host calendar boundaries and timestamps stay aligned for a remote viewer', () => {
  const at = Date.parse('2026-12-17T16:03:00Z')
  const ui = panel('zh', [cobot(1, { started: at, ended: at })])
  ui.data.timeZone = 'Asia/Shanghai'
  assert.match(ui.render(), /今天.*00:03/)
  ui.click('row1')
  assert.doesNotMatch(ui.controls.detail.text, /00:03:00.*–.*00:03:00/)
})

test('Memory issues show the attempted route, safe cause and distinct retry actions in the feed and drawer', () => {
  const route = { provider: 'studio', model: 'text-mini' }
  const ui = panel('zh', [
    memory(4, { kind: 'extract', status: 'failed', code: 'model_not_configured', route, paused: true, retry: 0 }),
    memory(3, { status: 'failed', code: 'model_output_limit', route, retry: now }),
    memory(2, { status: 'failed', code: 'PRIVATE', error: 'private provider data' }),
    memory(1, { status: 'failed', retry: now }),
  ])
  assert.match(ui.controls.row4.text, /模型服务商未配置.*studio \/ text-mini.*自动重试已暂停/)
  ui.click('row4')
  assert.match(ui.controls.detail.text, /模型服务商未配置.*本次使用的模型 · studio \/ text-mini.*暂停了自动重试.*在 DSH 中配置/)
  assert.doesNotMatch(ui.controls.detail.text, /计划重试|1970|model_not_configured/)
  ui.click('models')
  assert.equal(ui.settings, 'models')
  ui.click('row3')
  assert.match(ui.controls.detail.text, /达到输出上限.*输出长度限制.*计划重试时间/)
  assert.doesNotMatch(ui.controls.detail.text, /暂停/)
  ui.click('row2')
  assert.match(ui.controls.detail.text, /没有可显示的具体原因/)
  assert.doesNotMatch(ui.render(), /PRIVATE|private provider data/)
  ui.click('row1')
  assert.match(ui.controls.detail.text, /没有可显示的具体原因.*计划重试时间/)
  assert.doesNotMatch(ui.controls.detail.text, /studio|配置该服务商/)
  assert.equal(ui.controls.models, undefined)
  const en = panel('en', [memory(5, { kind: 'clean', status: 'failed', code: 'model_auth', route, paused: true })])
  en.click('row5')
  assert.match(en.controls.detail.text, /authentication failed.*studio \/ text-mini.*Automatic retries paused.*Sign in again/)
  en.click('go-settings')
  assert.equal(en.settings, 'workspaces')
})

test('One review can show distinct failures and retry plans for several providers', () => {
  const ui = panel('zh', [memory(1, { status: 'partial', changed: true, retry: now, issues: [
    { code: 'model_auth', route: { provider: 'a', model: 'mini' }, paused: true },
    { code: 'model_timeout', route: { provider: 'b', model: 'pro' }, retry: now },
  ] })])
  assert.match(ui.controls.row1.text, /身份验证失败.*模型请求超时/)
  ui.click('row1')
  const { text } = ui.controls.detail
  assert.match(text, /身份验证失败.*a \/ mini.*暂停了自动重试.*重新登录.*模型请求超时.*b \/ pro.*计划重试时间/)
  assert.equal(text.match(/计划重试时间/g).length, 1)
  assert.doesNotMatch(ui.render(), /没有可显示的具体原因/)
  ui.click('models')
  assert.equal(ui.settings, 'models')
})

test('Activity uses the selected static portrait for every CoBot row and groups authorized reads by run', () => {
  const ui = panel('zh', [
    cobot(7, { notified: true, reads: [
      { app: 'feishu', at: now + 2000, operation: 'messages', status: 'ok', from: now - 3600000, to: now },
      { app: 'feishu', at: now + 6000, operation: 'thread', status: 'ok' },
      { app: 'feishu', at: now + 9000, operation: 'doc', status: 'ok', text: 'PRIVATE' },
    ] }),
    cobot(6, { kind: 'reminder', notified: true }),
    cobot(5, { kind: 'task', report: 'attention', notified: true }),
    memory(4, { personal: true, project: '', changed: false, candidates: 2, adopted: 0 }),
  ])
  assert.deepEqual(ui.avatarCalls, [true])
  assert.ok(!ui.controls.detail)
  ui.click('row7')
  for (const key of ['row7', 'row6', 'row5', 'detail']) assert.match(ui.controls[key].text, /avatar-selected/)
  assert.match(ui.controls.row7.text, /15:00.*查询飞书的消息和文档/)
  assert.match(ui.controls.row5.text, /需要你确认/)
  assert.match(ui.controls.detail.text, /15:00:02.*搜索消息.*14:00:00.*15:00:06.*话题回复.*15:00:09.*查阅文档/)
  assert.doesNotMatch(ui.render(), /PRIVATE/)
  ui.click('go-settings')
  assert.equal(ui.settings, 'apps')
  ui.click('row7')
  ui.click('chat')
  assert.equal(ui.chat, true)
  assert.match(ui.click('row4'), /今天.*昨天/)
  assert.match(ui.controls.detail.text, /stack.*总摘要未变.*2 条待定偏好.*其中 0 条/)
  assert.ok(!ui.controls.chat)
  ui.data.rows = [cobot(2, { kind: 'briefing' })]
  assert.doesNotMatch(ui.render(), /总摘要未变|飞书|查阅文档/)
  assert.ok(!ui.controls.detail)
  ui.click('close')
  ui.click('row2')
  assert.match(ui.controls.detail.text, /定时简报.*本次未发送消息/)
})

test('Repository lookups are named in the activity list and the read details', () => {
  const rows = [cobot(1, { reads: [{ app: 'github', at: now, operation: 'repos', status: 'ok' }] })]
  for (const [language, title, operation] of [['zh', /查询GitHub的仓库/, /搜索仓库/],
    ['en', /Check GitHub repositories/, /Search repositories/]]) {
    const ui = panel(language, rows)
    assert.match(ui.controls.row1.text, title)
    ui.click('row1')
    assert.match(ui.controls.detail.text, operation)
  }
})

test('Filters and paging are server-side, reset expired offsets and stop polling outside the activity page', () => {
  const ui = panel('en', [cobot(1)], 'cobot')
  const fields = { op: 'view', source: 'cobot', offset: 0, status: 'all', query: '' }
  assert.deepEqual(ui.view, { method: 'activity', args: { ...fields, days: 7 }, interval: 10000 })
  ui.data.total = 45
  ui.render()
  ui.click('next')
  assert.equal(ui.view.args.offset, 20)
  ui.change('days', '30')
  assert.deepEqual(ui.view.args, { ...fields, days: 30 })
  ui.click('next')
  ui.data.total = 2
  ui.render()
  ui.render()
  assert.equal(ui.view.args.offset, 0)
  ui.change('source', 'memory')
  ui.change('days', '1')
  assert.deepEqual(ui.view.args, { ...fields, days: 1, source: 'memory' })
  assert.equal(ui.render(false), null)
  assert.equal(ui.view.method, null)
  assert.deepEqual(ui.avatarCalls, [false])
  ui.data.rows = []
  assert.match(ui.render(), /No activity/)
  ui.data = undefined
  ui.error = { code: 'unavailable' }
  assert.match(ui.render(), /unavailable/)
  assert.ok(!ui.controls.enabled)
})

test('Search, attention and deep links use the server projection and respect each new navigation request', () => {
  const ui = panel('zh', [cobot(9), memory(4)])
  ui.change('status', 'partial')
  ui.change('search', '  Books ')
  ui.controls.search.onKeyDown({ key: 'Enter' })
  ui.render()
  assert.equal(ui.view.args.query, 'Books')
  assert.equal(ui.view.args.status, 'partial')
  ui.props.request = { status: 'attention' }
  ui.render()
  ui.render()
  assert.equal(ui.view.args.status, 'attention')
  assert.equal(ui.controls.search.value, '')
  ui.change('status', 'failed')
  assert.equal(ui.view.args.status, 'failed')
  ui.click('reset')
  assert.equal(ui.view.args.status, 'all')
  ui.detail = { ...ui.data, rows: [memory(900, { project: 'Books', changed: true })] }
  ui.props.request = { id: '900' }
  ui.render()
  ui.render()
  assert.deepEqual(ui.lookup, { op: 'view', id: 900, days: 30 })
  assert.match(ui.controls.detail.text, /Books/)
  ui.click('go-settings')
  assert.equal(ui.settings, 'workspaces')
  ui.props.request = { source: 'cobot' }
  ui.render()
  ui.render()
  assert.equal(ui.view.args.source, 'cobot')
  assert.ok(!ui.controls.detail)
  ui.click('settings')
  assert.equal(ui.settings, 'recording')
})

test('Pausing only affects logging and leaves partial results and retry details readable', () => {
  const ui = panel('en', [
    cobot(9, { status: 'partial', reads: [
      { app: 'github', operation: 'reviews', at: now + 1000, status: 'ok' },
      { app: 'github', operation: 'logs', at: now + 4000, status: 'truncated' },
      { app: 'feishu', operation: 'PRIVATE', at: now + 8000, status: 'failed' },
    ] }),
    memory(8, { status: 'partial', notes: 1, changed: true, retry: now }),
    memory(7, { kind: 'clean' }),
  ])
  ui.click('row9')
  assert.match(ui.controls.detail.text, /Partially completed.*Read review comments.*Response truncated.*Query failed/)
  assert.doesNotMatch(ui.render(), /PRIVATE/)
  ui.controls.enabled.onChange({ target: { checked: false } })
  assert.deepEqual(ui.action, ['activity', { op: 'set', enabled: false }])
  Object.assign(ui.data, { enabled: false, readOnly: true })
  assert.match(ui.click('row8'), /Activity logging is off.*Notes processed.*Summary updated.*Retry scheduled/)
  assert.equal(ui.controls.enabled.disabled, true)
  assert.match(ui.click('help'), /Permissions and erasures/)
  assert.match(ui.click('row7'), /original DSH chat/)
})

test('Memory links revalidate targets on click and empty extractions do not claim a write', async () => {
  const row = memory(3, { kind: 'extract', turns: 3, summaries: 1, candidates: 1, library: true })
  const ui = panel('zh', [row, memory(2, { kind: 'extract', turns: 1, summaries: 0, candidates: 0 })])
  assert.match(ui.controls.row2.text, /未生成新记录/)
  ui.click('row3')
  assert.match(ui.controls.detail.text, /生成了 1 份会话摘要.*新增 1 条待定偏好.*处理了 3 轮对话/)
  assert.equal(ui.request, undefined)
  ui.target = { scopeId: 'scope', entry: 'sessions/item.md' }
  await ui.controls.library.onClick()
  assert.deepEqual(ui.request, ['activity', { op: 'target', id: 3 }])
  assert.deepEqual(ui.opened, ui.target)
  const denied = panel('zh', [row])
  denied.click('row3')
  await denied.controls.library.onClick()
  assert.match(denied.render(), /已无法访问/)
  assert.equal(denied.opened, undefined)
  assert.ok(!denied.controls.library)
  const draft = panel('zh', [row])
  draft.click('row3')
  draft.target = ui.target
  draft.props.openLibrary = () => false
  draft.render()
  await draft.controls.library.onClick()
  assert.match(draft.render(), /保存或取消当前编辑/)
})

test('Bot and group activity shows the room outcome and navigates to that room in the library', async () => {
  const ui = panel('zh', [
    memory(2, { project: undefined, crew: '研发群', turns: 4, changed: true, library: true }),
    memory(1, { project: undefined, crew: '小研', changed: false }),
  ])
  assert.match(ui.controls.row1.text, /整理记忆 · 小研.*未生成新记录/)
  ui.click('row2')
  assert.match(ui.controls.detail.text, /整理记忆 · 研发群.*已保存记忆.*处理了 4 轮对话/)
  assert.doesNotMatch(ui.controls.detail.text, /总摘要|工作区|项目记忆|个人记忆/)
  ui.target = { room: 'team' }
  await ui.controls.library.onClick()
  assert.deepEqual(ui.request, ['activity', { op: 'target', id: 2 }])
  assert.deepEqual(ui.opened, ui.target)
})

test('Same-second project reports show the outcome separately from delivery and guard unsaved edits', () => {
  const ui = panel('zh', [cobot(4, { kind: 'task', report: 'failed', status: 'failed', notified: true,
    project: 'Example', ended: now + 150 })])
  ui.click('row4')
  assert.match(ui.controls.detail.text, /已汇报.*汇报项目任务进展 · Example.*项目任务执行失败/)
  assert.doesNotMatch(ui.controls.detail.text, /15:00:00 – 15:00:00/)
  ui.props.canLeave = () => false
  ui.render()
  assert.match(ui.click('chat'), /保存或取消当前编辑/)
  assert.equal(ui.chat, undefined)
})
