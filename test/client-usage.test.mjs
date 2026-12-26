import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { createUsage } from '../client/usage.js'

const dates = ['2026-12-16', '2026-12-17']
const today = dates.at(-1)
const scopes = [{ id: 'global', title: '' }, { id: 'a', title: 'Alpha' }, { id: 'b', title: 'Beta' }]
const row = (kind, fields) => ({ date: today, kind, scope: 'global', calls: 1, reports: 1, ...fields })

// Render the actual components and run their event handlers without a browser.
function panel(language, rows, rounds = []) {
  const dict = JSON.parse(readFileSync(new URL('../locale/' + language + '.json', import.meta.url))).ui
  const state = []
  let index
  const ui = { view: { data: { dates, today, scopes, rows, rounds } } }
  const Usage = createUsage({
    React: {
      useState(initial) {
        const slot = index++
        if (!(slot in state)) state[slot] = typeof initial === 'function' ? initial() : initial
        return [state[slot], value => { state[slot] = typeof value === 'function' ? value(state[slot]) : value }]
      },
      useId: () => 'detail',
      useRef: initial => state[index++] ??= { current: initial },
      useEffect(fn, deps) { if (deps.length) fn() },
    },
    useView(method, args) {
      ui.method = method
      ui.args = args
      return ui.view
    },
    t: (key, args) => dict[key].replace(/\{(\w+)\}/g, (_, field) => args[field]),
    icon: () => '',
    Problem: ({ error }) => error,
    h(type, props, ...children) {
      if (typeof type === 'function') return type({ ...props, children })
      const text = children.flat(Infinity).filter(v => v || v === 0).join(' ').replace(/\s+/g, ' ').trim()
      const name = props?.['data-memory']
      if (name) ui.controls[name.slice('usage-'.length)] = { ...props, text }
      const classes = props?.className?.split(' ') ?? []
      if (classes.includes('mb-use-day')) ui.chart.push(props['aria-label'])
      if (classes.includes('mb-use-donut')) ui.donut = text
      if (type === 'circle') ui.arcs.push(props)
      return text
    },
  })
  ui.render = (active = true) => {
    index = 0
    ui.controls = {}
    ui.chart = []
    ui.arcs = []
    ui.donut = undefined
    return Usage({ active, request: ui.request })
  }
  ui.text = name => ui.controls[name].text
  ui.click = name => {
    ui.controls[name].onClick()
    return ui.render()
  }
  ui.change = (name, value) => {
    ui.controls[name].onChange({ target: { value } })
    ui.render()
  }
  ui.render()
  return ui
}

test('Memory combines project estimates and maintenance, with shares based on matched reported input', () => {
  const ui = panel('zh', [
    row('project', { scope: 'a', context: 70, retrieval: 20, prompt: 10, input: 2000, estimateReported: 100 }),
    row('project', { scope: 'b', reports: 0, context: 60, failed: 1 }),
    row('extract', { scope: 'a', input: 150, output: 2 }),
  ])
  assert.match(ui.text('memory'), /≈\s*312/)
  assert.match(ui.text('project'), /160/)
  assert.match(ui.text('maintenance'), /152/)
  assert.equal(ui.chart.length, 2)
  assert.match(ui.chart[1], /312/)
  ui.click('project')
  assert.match(ui.text('drawer'), /记忆背景 130 .*检索.*20 .*提示.*10/)
  assert.match(ui.text('drawer'), /2,000/)
  assert.match(ui.text('drawer'), /5(?:\.0+)?%/)
  assert.match(ui.text('drawer'), /1 次未回报/)
  ui.change('scope', 'b')
  assert.match(ui.text('drawer'), /记忆背景 60/)
  assert.match(ui.text('drawer'), /失败 1 次/)
  assert.doesNotMatch(ui.text('drawer'), /5(?:\.0+)?%/)
  assert.match(ui.text('project'), /160/)
  ui.click('close')
  ui.click('maintenance')
  assert.equal(ui.controls.scope.value, '')
  assert.match(ui.text('drawer'), /152/)
  ui.click('close')
  ui.click('project')
  assert.equal(ui.controls.scope.value, 'b')
  ui.view.data.scopes = scopes.slice(0, 2)
  ui.view.data.rows = ui.view.data.rows.filter(r => r.scope !== 'b')
  assert.doesNotMatch(ui.render(), /Beta/)
  assert.equal(ui.controls.scope.value, '')
})

test('skill details separate repeated inputs from the additive chart and respect the chosen day', () => {
  const ui = panel('zh', [
    row('project', { scope: 'a', context: 80, input: 2000, skillCatalog: 36, skillBody: 540 }),
    row('delegated', { scope: 'b', input: 1010, skillCatalog: 48, skillBody: 200 }),
    row('chat', { input: 480, output: 20, skillTools: 100 }),
    row('project', { date: dates[0], scope: 'a', input: 100, skillCatalog: 20 }),
  ])
  assert.match(ui.text('sum'), /580/)
  assert.match(ui.text('skillInput'), /944/)
  ui.click('day-' + today)
  ui.click('skillInput')
  assert.match(ui.text('drawer'), /924 token .*目录条目 84 .*技能正文 740 .*管理工具.*100/)
  assert.match(ui.text('drawer'), /Alpha ≈ 576.*Beta ≈ 248/)
  assert.match(ui.text('sum'), /580/)
  assert.equal(panel('en', [row('chat', { input: 30 })]).controls.skillInput, undefined)
})

test('The selected series sets a common denominator for the chart, category shares and drilldown', () => {
  const ui = panel('zh', [
    row('project', { context: 150, input: 6000, estimateReported: 150 }),
    row('extract', { input: 45, output: 5 }),
    row('chat', { input: 245, output: 5 }),
    row('followup', { input: 670, output: 30 }),
    row('compaction', { input: 35, output: 15 }),
  ])
  assert.match(ui.text('sum'), /估算合计.*1,200/)
  assert.match(ui.text('memory'), /近 7 天.*记忆开销.*200/)
  assert.match(ui.text('cobot'), /近 7 天.*助手开销.*1,000/)
  assert.match(ui.text('project'), /12\.5%/)
  assert.match(ui.text('chat'), /20\.8%/)
  assert.equal(ui.arcs.length, 5)
  assert.equal(new Set(ui.arcs.map(arc => arc.stroke)).size, 5)
  assert.match(ui.chart[1], /200.*1,000/)
  ui.click('memory')
  assert.equal(ui.controls.memory['aria-pressed'], true)
  assert.ok(!ui.controls.chat)
  assert.match(ui.text('project'), /75(?:\.0+)?%/)
  assert.match(ui.text('maintenance'), /25(?:\.0+)?%/)
  assert.deepEqual(ui.arcs.map(arc => parseFloat(arc.strokeDasharray)), [.75, .25])
  assert.equal(ui.arcs[1].strokeDashoffset, -.75)
  assert.match(ui.chart[1], /200/)
  assert.doesNotMatch(ui.chart[1], /1,000/)
  ui.click('maintenance')
  assert.match(ui.text('drawer'), /50 token/)
  ui.click('close')
  ui.click('cobot')
  assert.ok(!ui.controls.project)
  assert.match(ui.text('followup'), /70(?:\.0+)?%/)
  assert.match(ui.text('chat'), /25(?:\.0+)?%/)
  assert.match(ui.text('compaction'), /5(?:\.0+)?%/)
  assert.deepEqual(ui.arcs.map(arc => parseFloat(arc.strokeDasharray)), [.7, .25, .05])
  ui.click('sum')
  assert.match(ui.chart[1], /200.*1,000/)
  ui.click('help')
  assert.match(ui.text('drawer'), /1,200/)
  ui.click('close')
  assert.ok(!ui.controls.drawer)
})

test('Partial shares compare recorded amounts only and the ring opens the same details as the table', () => {
  const ui = panel('zh', [
    row('extract', { input: 982, output: 375 }),
    row('chat', { input: 500 }),
    row('followup', { reports: 0 }),
  ])
  assert.match(ui.text('memory'), /1,357.*仅后台维护/)
  assert.match(ui.text('cobot'), /500.*回报不全/)
  assert.match(ui.text('sum'), /已记录小计.*1,857/)
  assert.match(ui.donut, /已记录小计.*1,857/)
  assert.match(ui.text('project'), /—.*暂无样本/)
  assert.match(ui.text('followup'), /—.*未知/)
  assert.match(ui.text('maintenance'), /73\.1%/)
  assert.match(ui.text('chat'), /26\.9%/)
  assert.equal(ui.arcs.length, 2)
  ui.controls.chat.onFocus()
  ui.render()
  assert.match(ui.donut, /日常对话.*26\.9%/)
  assert.equal(ui.arcs[0]['data-muted'], true)
  ui.controls.chat.onBlur()
  ui.arcs[0].onPointerEnter()
  ui.render()
  assert.equal(ui.controls.maintenance['data-highlight'], true)
  ui.arcs[0].onClick()
  ui.render()
  assert.match(ui.text('drawer'), /后台维护.*1,357 token/)
  ui.click('close')
  assert.doesNotMatch(ui.render(), /100%/)
  ui.click('help')
  assert.match(ui.text('drawer'), /已记录小计 1,857/)
})

test('A single known amount cannot imply 100% when a category is missing', () => {
  const ui = panel('en', [row('chat', { input: 500 })])
  assert.equal(ui.donut, undefined)
  assert.doesNotMatch(ui.text('chat'), /100%/)
  ui.click('cobot')
  assert.equal(ui.arcs.length, 1)
  assert.match(ui.text('chat'), /100%/)
  ui.click('sum')
  ui.view.data.rows = [row('project', { context: 0 })]
  ui.render()
  assert.equal(ui.donut, undefined)
  assert.doesNotMatch(ui.text('project'), /%/)
})

test('Date selection scopes details and round history without changing the full-period totals', () => {
  const earlier = dates[0]
  const ui = panel('zh', [
    row('project', { date: earlier, scope: 'a', context: 140, input: 200 }),
    row('chat', { date: earlier, input: 50, output: 1 }),
    row('project', { scope: 'b', context: 320, input: 550 }),
    row('chat', { input: 200, output: 2 }),
  ], [
    row('chat', { date: earlier, at: Date.parse(earlier + 'T11:00'), input: 50, output: 1, connectorCalls: 0 }),
    row('chat', { at: Date.parse(today + 'T13:00'), input: 200, output: 2, connectorCalls: 0 }),
  ])
  ui.click('day-' + earlier)
  assert.equal(ui.controls['day-' + earlier]['aria-pressed'], true)
  assert.match(ui.text('sum'), /713/)
  assert.match(ui.text('project'), /140/)
  assert.match(ui.text('chat'), /51/)
  assert.match(ui.donut, /191/)
  ui.click('chat')
  assert.match(ui.text('drawer'), /2026-12-16.*51 token/)
  assert.doesNotMatch(ui.text('drawer'), /13:00|2026-12-17/)
  ui.click('close')
  ui.click('by-day')
  assert.equal(ui.donut, undefined)
  assert.match(ui.text('date-' + today), /320.*202.*522/)
  ui.click('date-' + today)
  ui.click('project')
  assert.match(ui.text('drawer'), /320.*Beta/)
  assert.doesNotMatch(ui.text('drawer'), /Alpha/)
  ui.click('close')
  ui.click('clear-day')
  assert.match(ui.text('project'), /460/)
  ui.click(30)
  ui.click('cobot')
  ui.request = { days: 7 }
  ui.render()
  ui.render()
  assert.equal(ui.args.days, 7)
  assert.equal(ui.controls.sum['aria-pressed'], true)
  ui.click(1)
  assert.equal(ui.args.days, 1)
})

test('Per-day views never subtract a cross-midnight turn exceeding the selected daily bucket', () => {
  const previous = dates[0]
  const ui = panel('en', [
    row('chat', { date: previous, input: 50, output: 1 }),
    row('chat', { input: 200, output: 2 }),
  ], [row('chat', { date: previous, at: Date.parse(previous + 'T23:59'), calls: 2, reports: 2, input: 250, output: 3 })])
  ui.click('day-' + previous)
  ui.click('chat')
  assert.match(ui.text('drawer'), /51 token/)
  assert.doesNotMatch(ui.text('drawer'), /23:59|253|-20[02]/)
})

test('Tiny positive shares remain distinguishable from zero', () => {
  const ui = panel('zh', [
    row('project', { input: 100000, context: 1, estimateReported: 1 }),
    row('chat', { input: 1 }),
    row('followup', { input: 9999 }),
  ])
  assert.match(ui.text('memory'), /<0\.01%/)
  assert.match(ui.text('chat'), /<0\.1%/)
  assert.match(ui.text('followup'), />99\.9%/)
  assert.match(ui.text('compaction'), / 0%/)
})

test('Separate delegated, unknown and idle work from assistant totals and cache coverage', () => {
  const ui = panel('en', [
    row('chat', { input: 1000, output: 15, cacheReports: 1, hit: 400, miss: 600 }),
    row('followup', { input: 400, output: 6, skipped: 7 }),
    row('compaction', { input: 600, output: 3, cacheReports: 1, hit: 200, miss: 400 }),
    row('extract', { input: 200, output: 20 }),
    row('organize', { input: 100, output: 6 }),
    row('clean', { reports: 0 }),
    row('delegated', { scope: 'b', input: 12000, output: 345 }),
    row('unknown', { input: 5678 }),
  ])
  assert.match(ui.text('cobot'), /2,024/)
  assert.match(ui.text('memory'), /326/)
  assert.doesNotMatch(ui.text('memory'), /100(?:\.0+)?%/)
  assert.doesNotMatch(ui.chart[1], /12,345|5,678/)
  ui.click('maintenance')
  assert.match(ui.text('drawer'), /2\/3 reported/)
  assert.match(ui.text('drawer'), /Erasure Unknown/)
  ui.click('close')
  ui.click('tokens')
  assert.match(ui.text('drawer'), /Cached input 600 Uncached input 1,000 Input with unknown cache status 400 Output 24/)
  assert.match(ui.text('drawer'), /37\.50?%/)
  assert.match(ui.text('drawer'), /3\/3 reported/)
  assert.match(ui.text('drawer'), /Skipped idle checks .*7/)
  ui.click('close')
  ui.click('other')
  assert.match(ui.text('drawer'), /12,345/)
  assert.match(ui.text('drawer'), /Beta/)
  assert.match(ui.text('drawer'), /5,678/)
})

test('Round filters count a connected turn once and leave historical aggregates in assistant usage', () => {
  const ui = panel('zh', [
    row('chat', { calls: 3, reports: 3, input: 1100, output: 30 }),
    row('followup', { calls: 2, reports: 2, input: 290, output: 30 }),
    row('compaction', { input: 89, output: 1 }),
  ], [
    row('chat', { at: Date.parse(today + 'T08:00'), connectorCalls: 3, calls: 2, reports: 2, input: 800, output: 20 }),
    row('chat', { at: Date.parse(today + 'T09:00'), connectorCalls: 0, input: 300, output: 10 }),
    row('followup', { at: Date.parse(today + 'T10:00'), connectorCalls: 1, input: 100, output: 10 }),
  ])
  assert.match(ui.text('cobot'), /1,540/)
  ui.click('followup')
  assert.equal(ui.controls.purpose.value, 'followup')
  assert.match(ui.text('drawer'), /320/)
  assert.match(ui.text('drawer'), /210/)
  ui.change('origin', 'used')
  assert.match(ui.text('drawer'), /110/)
  assert.doesNotMatch(ui.text('drawer'), /210|320/)
  ui.change('purpose', 'all')
  assert.match(ui.text('drawer'), /930 token.*2 轮.*3 次模型调用/)
  assert.doesNotMatch(ui.text('drawer'), /310/)
  assert.match(ui.text('cobot'), /1,540/)
})

test('Usage requests only while active, with distinct pending, empty, error and unreported states', () => {
  const ui = panel('zh', [])
  assert.equal(ui.method, 'usage')
  assert.deepEqual(ui.args, { days: 7 })
  assert.match(ui.render(), /此时段暂无用量记录/)
  assert.equal(ui.render(false), null)
  assert.equal(ui.method, null)
  ui.view.data.rows = [row('chat', { reports: 0 })]
  ui.render()
  assert.match(ui.text('cobot'), /未知/)
  assert.match(ui.chart[1], /未知/)
  ui.click('tokens')
  assert.match(ui.text('drawer'), /1 次未回报/)
  assert.match(ui.text('drawer'), /暂无可用的缓存明细/)
  ui.click('close')
  ui.click('help')
  assert.match(ui.text('drawer'), /字符数/)
  assert.match(ui.text('drawer'), /已记录小计 未知/)
  ui.click('close')
  ui.view.data.dates = [today]
  ui.click(1)
  assert.deepEqual(ui.args, { days: 1 })
  assert.match(ui.text('memory'), /今日记忆开销/)
  assert.equal(ui.chart.length, 0)
  ui.view = {}
  assert.match(ui.click(30), /加载/)
  assert.deepEqual(ui.args, { days: 30 })
  ui.view = { error: 'unavailable' }
  assert.match(ui.render(), /unavailable/)
})

test('Long ranges show only the recorded days and retain every project in the drawer', () => {
  const ui = panel('en', [])
  const days = Array.from({ length: 9 }, (_, i) => '2026-12-' + String(9 + i).padStart(2, '0'))
  ui.view.data.dates = days
  ui.view.data.scopes = ['App', 'App', '', 'Extra'].map((title, i) => ({ title, id: 'scope-' + i }))
  ui.view.data.rows = ui.view.data.scopes.map(({ id }, i) =>
    row('project', { scope: id, date: days[2 * i], prompt: 40 - 10 * i, reports: 0 }))
  ui.click(30)
  assert.match(ui.text('memory'), /Last 30 days/)
  assert.equal(ui.chart.length, days.length)
  assert.match(ui.chart[0], /2026-12-09.*40/)
  assert.match(ui.chart[2], /2026-12-11.*30/)
  ui.click('project')
  assert.doesNotMatch(ui.text('drawer'), /scope-\d/)
  assert.match(ui.text('scope'), /App App \(2\) Untitled project Extra/)
})

test('overview uses the reported subtotal including coordination and project work, with no estimated or unknown inputs', () => {
  const Usage = createUsage({})
  const data = ['chat', 'followup', 'coord', 'compaction', 'delegated', 'extract', 'organize', 'clean', 'unknown', 'project']
    .map(kind => row(kind, { input: 90, output: 10, context: 12 }))
  assert.deepEqual(Usage.measured(data), { combined: 800, estimated: false, partial: false })
  assert.deepEqual(Usage.measured([row('chat', { reports: 0 })]), { combined: null, estimated: false, partial: true })
})
