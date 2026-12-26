import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { createRunLog } from '../client/run-log.js'

const date = '2026-12-26'
const at = Date.parse('2026-12-25T16:03:00Z')
const row = (id, options = {}) => ({
  id, at, date, kind: 'chat', room: 'CoBot', roomType: 'direct', bot: 'CoBot', run: id,
  calls: 1, reports: 1, input: 100, output: 20, durationMs: 1000,
  failed: 0, cancelled: 0, journal: true, legacy: false, ...options,
})

function panel(entries, allEntries = entries, lang = 'zh') {
  const dict = JSON.parse(readFileSync(new URL('../locale/' + lang + '.json', import.meta.url))).ui
  const state = []
  let index
  const ui = { filters: { days: 7 }, controls: {} }
  const RunLog = createRunLog({
    React: {
      useState(init) {
        const n = index++
        if (!(n in state)) state[n] = init
        return [state[n], value => { state[n] = value }]
      },
      useRef: initial => state[index++] ??= { current: initial },
      useEffect: fn => ui.effects.push(fn),
      useMemo: fn => fn(),
    },
    t: (key, args) => dict[key].replace(/\{(\w+)\}/g, (_, name) => args[name]),
    icon: () => '',
    h(tag, props, ...children) {
      const text = children.flat(Infinity).filter(v => v || v === 0).join(' ').replace(/\s+/g, ' ').trim()
      if (props?.ref) props.ref.current = {
        focus: () => { ui.focus = text }, scrollIntoView: () => { ui.scrolled = true },
      }
      const key = props?.['data-memory']?.slice('run-'.length)
      if (key) (ui.controls[key] ??= []).push({ ...props, text })
      return text
    },
  })
  ui.render = () => {
    index = 0
    ui.effects = []
    ui.controls = {}
    const text = RunLog({
      data: { today: date, timeZone: 'Asia/Shanghai' }, entries, allEntries, filters: ui.filters,
      setFilters: values => Object.assign(ui.filters, values),
      face: () => '', label: (key, row) => key === 'task' ? 'Task ' + row.run : row[key],
      open: options => { ui.opened = options }, openRoom: room => { ui.room = room },
    })
    ui.effects.forEach(fn => fn())
    return text
  }
  ui.click = (name, i = 0) => { ui.controls[name][i].onClick(); return ui.render() }
  ui.status = key => ui.click('status', ui.controls.status.findIndex(item => item['data-status'] === key))
  ui.order = value => { ui.controls.order[0].onChange({ target: { value } }); return ui.render() }
  ui.render()
  return ui
}

test('Group model calls by host day and run, keeping non-journal and legacy rows out of the entire activity', () => {
  const base = { run: 'crew', roomType: 'group', chatTarget: 'room-id' }
  const start = row('1', { ...base, bot: 'system', kind: 'coord' })
  const answer = row('2', { ...base, bot: 'QA', at: at + 2000, durationMs: 9000 })
  const end = row('3', { ...base, bot: 'PM', at: at + 5000, reports: 0, failed: 1, input: 99999 })
  const history = row('4', { legacy: true }), privateCall = row('5', { ...base, journal: false })
  const ui = panel([end, answer, history, start, privateCall])
  assert.match(ui.render(), /今天 · 12\/26 1 条活动 · 240 token/)
  assert.match(ui.controls.toggle[0].text, /00:03 Task crew 部分失败 CoBot · 2 位助手 · 3 次调用 11 秒 240 token/)
  assert.deepEqual(ui.controls.step.map(s => s.text.split(' ')[0]), ['system', 'QA', 'PM'])
  assert.match(ui.controls.step.at(-1).text, /失败.*未回报/)
  assert.match(ui.render(), /1 次未回报/)
  assert.doesNotMatch(ui.render(), /99,999|NaN|重试成功/)
  assert.equal(ui.controls.full, undefined)
  ui.click('room')
  assert.equal(ui.room, 'room-id')
  ui.click('step', 1)
  assert.deepEqual(ui.opened, { title: 'QA · chat', entries: [answer], group: 'step', key: answer.id })
  ui.click('usage')
  assert.deepEqual(ui.opened.entries, [start, answer, end])
  assert.equal(ui.opened.key, 'crew')
  assert.equal(ui.opened.group, 'task')
  const subset = panel([answer], [end, answer, history, start, privateCall])
  assert.match(subset.render(), /部分失败.*筛选内 1\/3 次调用.*9 秒 120 token/)
  assert.match(subset.status('done'), /暂无符合/)
  assert.match(subset.status('partial'), /1 条活动 · 120 token/)
  assert.equal(subset.controls.step.length, 1)
  assert.doesNotMatch(subset.controls.step[0].text, /失败/)
  subset.click('usage')
  assert.deepEqual(subset.opened.entries, [answer])
  subset.click('full')
  assert.deepEqual(subset.opened.entries, [start, answer, end])
})

test('Status counts, sorting and folding operate on activities and preserve unknown versus zero usage', () => {
  const ui = panel([
    row('a', { failed: 1, cancelled: 1, reports: 0, at: at + 2000 }),
    row('b', { failed: 1, input: 0, output: 0, at: at + 1000, durationMs: 61000 }),
    row('c', { input: 4000 }), row('d', { input: 0, run: 'c' }),
  ])
  assert.equal(ui.controls.room, undefined)
  assert.deepEqual(ui.controls.status.map(s => s.text), ['全部 3', '已完成 1', '部分失败 0', '失败 1', '已取消 1'])
  assert.match(ui.controls.toggle[0].text, /已取消.*未回报/)
  assert.match(ui.controls.toggle[1].text, /失败.*1 分 1 秒 0 token/)
  ui.click('fold')
  assert.equal(ui.controls.step.length, 4)
  ui.click('fold')
  assert.equal(ui.controls.step, undefined)
  ui.click('toggle', 2)
  assert.equal(ui.controls.step.length, 2)
  ui.order('total')
  assert.deepEqual(ui.controls.toggle.map(item => item.text.match(/Task (\w+)/)[1]), ['c', 'b', 'a'])
  ui.order('duration')
  assert.match(ui.controls.toggle[0].text, /Task b/)
  assert.match(ui.status('failed'), /1 条活动 · 0 token/)
  assert.match(ui.status('cancelled'), /1 条活动 · 未回报/)
  assert.match(ui.status('partial'), /暂无符合/)
})

test('Daily totals use only that date, even for one run spanning midnight', () => {
  const first = row('1', { run: 'midnight', at: at - 240000, date: '2026-12-25', input: 10 })
  const second = row('2', { run: 'midnight' })
  const ui = panel([first, second], [first, second], 'en')
  assert.match(ui.render(), /Today · 12\/26 Activities 1 · 120 token.*Yesterday · 12\/25 Activities 1 · 30 token/)
  ui.click('full')
  assert.deepEqual(ui.opened.entries, [first, second])
})

test('Focus from usage opens and scrolls to a run beyond the first page even after a status filter', () => {
  const rows = Array.from({ length: 64 }, (_, i) => row(String(i), { at: at + i * 1000 }))
  const ui = panel(rows)
  assert.equal(ui.controls.toggle.length, 60)
  assert.match(ui.render(), /64 条活动 · 7,680 token/)
  ui.status('failed')
  ui.filters.focus = '1'
  ui.render()
  assert.equal(ui.scrolled, true)
  assert.match(ui.focus, /Task 1 /)
  assert.equal(ui.filters.focus, '')
  ui.render()
  assert.equal(ui.controls.toggle.at(-1)['aria-expanded'], true)
  ui.click('more')
  assert.equal(ui.controls.toggle.length, 64)
  ui.filters.focus = 'no-longer-visible'
  assert.match(ui.status('failed'), /暂无符合/)
})
