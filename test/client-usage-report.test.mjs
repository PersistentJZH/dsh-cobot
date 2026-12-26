import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readFileSync } from 'node:fs'
import { createUsageReport } from '../client/usage-report.js'

const today = '2026-12-26', yesterday = '2026-12-25'
const row = (id, props = {}) => ({
  id, date: today, at: Date.parse(today + 'T07:00:00Z'), kind: 'chat', bot: 'cobot', room: 'team', roomType: 'group',
  run: id, calls: 1, reports: 1, input: 90, output: 10, cacheReports: 1, hit: 81, miss: 9, ...props,
})

// Exercise the same self-contained factory used by the offline client.
function render(entries, overrides = {}, language = 'zh') {
  const dict = JSON.parse(readFileSync(new URL('../locale/' + language + '.json', import.meta.url))).ui
  const filters = { days: 7, scope: 'all', day: '', hours: '', kind: '', bot: '', room: '', ...overrides }
  const ui = { filters }
  const state = new Map()
  let slot
  const UsageReport = createUsageReport({
    React: { useState(initial) {
      const key = slot++
      if (!state.has(key)) state.set(key, initial)
      return [state.get(key), value => state.set(key, value)]
    } },
    t: (key, args) => dict[key].replace(/\{(\w+)\}/g, (_, k) => args[k]),
    icon: () => '',
    h(type, props, ...children) {
      if (typeof type === 'function') return type(props)
      const text = children.flat(Infinity).filter(c => c || c === 0).join(' ').replace(/\s+/g, ' ').trim()
      const key = props?.['data-memory']?.slice('report-'.length)
      if (key === 'detail') ui.rows.push({ ...props, text })
      else if (key) ui.controls[key] = { ...props, text }
      if (props?.className === 'mb-report-stack') ui.stacks.push(children.flat().filter(Boolean))
      return type === 'i' && props?.style?.flex ? props.style.flex : text
    },
  })
  ui.draw = () => {
    slot = 0
    ui.controls = {}
    ui.rows = []
    ui.stacks = []
    const dates = filters.days === 1 ? [today] : [yesterday, today]
    ui.text = UsageReport({
      data: { dates, today, timeZone: 'Asia/Shanghai', entries }, filters,
      entries: entries.filter(r => dates.includes(r.date) && (!filters.bot || filters.bot === r.bot)),
      setFilters: patch => Object.assign(filters, patch), open: detail => { ui.detail = detail },
      label: (mode, row) => mode === 'task' ? row.task || row.run : row[mode], face: () => '',
      goLogs: () => { ui.logs = { ...filters } },
    })
  }
  ui.click = key => {
    ui.controls[key].onClick()
    ui.draw()
  }
  ui.draw()
  return ui
}

test('the four cards partition reported input and output, including delegated work once', () => {
  const ui = render([
    row('a'), row('b', { kind: 'coord' }), row('c', { kind: 'compaction' }), row('d', { kind: 'followup' }),
    row('e', { kind: 'delegated' }), row('f', { kind: 'extract' }), row('g', { kind: 'organize' }), row('h', { kind: 'clean' }),
  ])
  assert.match(ui.controls['scope-all'].text, /800 8 次模型调用/)
  assert.match(ui.controls['scope-assistant'].text, /400 4 次调用 · 50%/)
  assert.match(ui.controls['scope-memory'].text, /300 3 次调用 · 37.5%/)
  assert.match(ui.controls['scope-delegate'].text, /100 1 次调用 · 12.5%/)
  ui.click('scope-memory')
  assert.deepEqual(ui.stacks, [[], [300]])
  assert.equal(ui.controls['scope-memory']['aria-pressed'], true)
  ui.click('by-kind')
  assert.equal(ui.rows.length, 3)
  ui.click('scope-memory')
  assert.equal(ui.filters.scope, 'all')
})

test('cache rate uses only known hit and miss tokens, while missing usage remains unknown', () => {
  const ui = render([
    row('a'), row('b', { bot: 'dev', input: 10, hit: 0, miss: 10 }),
    row('c', { input: 9000, cacheReports: 0, hit: 0, miss: 0 }),
    row('d', { bot: 'qa', reports: 0, cacheReports: 0, input: 0, output: 0, hit: 0, miss: 0 }),
  ])
  assert.match(ui.text, /输入缓存命中率 81%，按 2\/4 次/)
  assert.match(ui.text, /1 次调用未回报/)
  assert.match(ui.rows[0].text, /90% \*/)
  assert.match(ui.rows.at(-1).text, /qa .*未回报$/)
  ui.click('sort-rate')
  ui.click('sort-rate')
  assert.match(ui.rows[0].text, /^dev .*0%/)
  assert.match(ui.rows.at(-1).text, /^qa /)
  ui.click('bot-qa')
  assert.match(ui.controls['scope-all'].text, /已记录用量 未回报/)
  assert.doesNotMatch(ui.text, /NaN|Infinity/)
})

test('day and assistant selections narrow the detail drawer and related activity, preserving chart context', () => {
  const ui = render([row('a', { date: yesterday }), row('b', { bot: 'dev', input: 190 }), row('c')])
  assert.deepEqual(ui.stacks, [[100], [100, 200]])
  ui.click('day-' + today)
  assert.deepEqual(ui.stacks, [[100], [100, 200]])
  assert.match(ui.controls['scope-all'].text, /400/)
  ui.click('bot-dev')
  ui.rows[0].onClick()
  assert.equal(ui.detail.group, 'bot')
  assert.deepEqual(ui.detail.entries.map(r => r.id), ['b'])
  ui.click('logs')
  assert.equal(ui.logs.day, today)
  assert.equal(ui.logs.bot, 'dev')
  ui.click('day-' + today)
  assert.equal(ui.filters.day, '')
})

test('tasks join multiple runs, rooms span bots, and historical totals never invent tasks or times', () => {
  const ui = render([
    row('a', { task: 'build' }), row('b', { task: 'build', bot: 'dev' }),
    row('c', { run: '', legacy: true }), row('d', { run: '', legacy: true }),
  ], { days: 1 })
  ui.click('by-room')
  assert.equal(ui.rows.length, 1)
  ui.click('by-task')
  assert.equal(ui.rows.length, 3)
  ui.rows[0].onClick()
  assert.equal(ui.detail.key, 'build')
  assert.deepEqual(ui.detail.entries.map(r => r.id), ['a', 'b'])
  assert.equal(ui.rows.filter(r => r.text.includes('历史汇总')).length, 2)
  ui.click('hours-unknown')
  assert.deepEqual(ui.detail.entries.map(r => r.id), ['c', 'd'])
  ui.click('hours-2')
  assert.equal(ui.filters.hours, '2')
  assert.equal(ui.rows.length, 1)
  ui.click('hours-2')
  assert.equal(ui.rows.length, 3)
})

test('empty selections clear without fabricating usage or losing the selected period', () => {
  const ui = render([row('a')], { days: 30, kind: 'coord' }, 'en')
  assert.match(ui.text, /No matching records/)
  ui.click('reset')
  assert.equal(ui.filters.days, 30)
  assert.match(ui.text, /Recorded days 2/)
  assert.equal(ui.rows.length, 1)
})

test('task attribution follows an unambiguous delegation, even across filters, without guessing between tasks', () => {
  const ui = render([
    row('start', { run: 'a' }), row('project', { bot: 'dev', kind: 'delegated', run: 'a', task: 'build' }),
    row('followup', { kind: 'followup', task: 'build' }), row('mixed', { run: 'b' }),
    row('one', { run: 'b', task: 'one' }), row('two', { run: 'b', task: 'two' }),
  ])
  ui.click('by-task')
  assert.equal(ui.rows.length, 4)
  ui.rows[0].onClick()
  assert.equal(ui.detail.key, 'build')
  assert.deepEqual(ui.detail.entries.map(r => r.id), ['start', 'project', 'followup'])
  ui.click('bot-cobot')
  ui.rows[0].onClick()
  assert.equal(ui.detail.key, 'build')
  assert.equal(ui.detail.title, 'build')
  assert.deepEqual(ui.detail.entries.map(r => r.id), ['start', 'followup'])
})
