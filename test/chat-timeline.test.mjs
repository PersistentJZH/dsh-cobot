import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createTimeline } from '../client/timeline.js'

const timeline = createTimeline(key => key === 'language' ? 'zh' : key)
const now = new Date(2026, 11, 17, 9, 0)
const at = (day, hour, minute) => new Date(2026, 11, day, hour, minute).getTime()

test('Chat groups nearby replies, separates days and ignores background events for timestamps', () => {
  const messages = [
    { role: 'user', at: at(16, 23, 59) },
    { role: 'assistant', at: at(17, 0, 1) },
    { role: 'notification', at: at(17, 0, 1) },
    { role: 'notification', at: at(17, 0, 1), project: {} },
    { role: 'assistant', at: at(17, 0, 1) },
    { role: 'user', at: at(17, 0, 10) },
    { role: 'activity', at: at(17, 0, 18) },
    { role: 'assistant', at: at(17, 0, 20) },
    { role: 'notification', at: at(17, 0, 20), skill: {} },
    { role: 'assistant', at: at(17, 0, 20) },
  ]
  const { rows } = timeline(messages, now)
  assert.ok(rows.every(row => row.message.role !== 'activity'))
  assert.deepEqual(rows.map(row => row.separator).filter(Boolean),
    ['chatYesterday 23:59', 'chatToday 00:01', '00:20'])
  assert.deepEqual(rows.filter(row => row.continued).map(row => row.message), [messages[2]])
})


const receipt = (id, extra) => ({
  id, role: 'notification', kind: 'delegated', text: 'Assigned ' + id, at: at(17, 8, 0),
  project: { taskId: 'lab', workspace: 'movies', sessionId: id, worktree: { branch: id, ...extra } },
})

test('Adjacent dispatches share a single acknowledgement and yield to the assistant’s reply', () => {
  const batch = [receipt('a'), receipt('b'), receipt('c')]
  const [pending] = timeline(batch, now).rows
  assert.equal(pending.count, 3)
  assert.equal(pending.message.id, 'a')
  const reply = { role: 'assistant', text: 'One task needs attention.', lookup: true, at: at(17, 8, 1) }
  const { rows } = timeline([...batch, reply], now)
  assert.equal(rows.length, 1)
  assert.deepEqual(rows[0].message, { ...reply, project: batch[0].project })
  assert.equal(batch[0].text, 'Assigned a')
  assert.equal(reply.project, undefined)
})

test('a live reply borrows only the last authorized assignment link until saved or interrupted', () => {
  const tasks = new Map([['lab', { task: { id: 'lab' } }]])
  const intro = { role: 'assistant', text: 'I’ll check both.', at: at(17, 8, 0) }
  const messages = [intro, receipt('a'), receipt('b')]
  const live = timeline(messages, now, tasks, true)
  assert.deepEqual(live.rows.map(r => r.message), [intro])
  assert.equal(live.liveTaskId, 'lab')
  assert.equal(timeline(messages, now, tasks, false).rows.at(-1).count, 2)
  assert.equal(timeline(messages, now, new Map(), true).liveTaskId, undefined)
  for (const next of [intro, receipt('review', { snapshot: true }), { ...receipt('panel'), fromPanel: true },
    { ...receipt('failure'), kind: 'failed' }]) {
    assert.equal(timeline([...messages, next], now, tasks, true).liveTaskId, undefined)
  }
})

test('Results stay in order and keep the dispatch link alongside one link per result group', () => {
  const b = { ...receipt('b'), kind: 'complete', summary: 'tested', details: 'npm test' }
  const a = { ...receipt('a'), kind: 'complete', at: at(17, 9, 15) }
  const attention = { ...receipt('c'), kind: 'attention' }
  const failure = { ...receipt('c'), kind: 'failed' }
  const user = { role: 'user', at: at(17, 8, 0), text: 'another question' }
  const messages = [receipt('first'), b, user, attention, failure, a]
  const { rows, reports } = timeline(messages, now)
  assert.deepEqual(rows.map(r => r.message), messages)
  assert.deepEqual(rows.filter(r => !r.hideLink && r.message.project).map(r => r.message), [messages[0], b, failure, a])
  assert.equal(reports.get('b'), b)
  assert.equal(reports.get('a'), a)
  assert.equal(timeline([a], now).reports.has('b'), false)
})

test('A conversational handoff keeps its link after the parallel results arrive', () => {
  const batch = [receipt('a'), receipt('b')]
  const reply = { role: 'assistant', text: 'I’ll check both.', at: at(17, 8, 0) }
  const { rows } = timeline([...batch, reply, ...batch.map(r => ({ ...r, kind: 'complete' }))], now)
  assert.equal(rows[0].message.project.taskId, 'lab')
  assert.deepEqual(rows.map(r => !!r.hideLink), [false, true, false])
  assert.deepEqual(rows.map(r => !!r.continued), [false, false, true])
})

test('One task summary replaces only its visible success reports and preserves the detailed evidence', () => {
  const a = { ...receipt('1'), kind: 'complete' }
  const b = { ...receipt('2'), kind: 'complete' }
  const failed = { ...receipt('3'), kind: 'failed' }
  const summary = { role: 'notification', id: '4', covers: ['1', '2', '3'], taskIds: ['lab'], text: 'Two ready, one blocked.', at: now.getTime() }
  const followUp = { ...b, id: '5', text: 'Corrected the links.' }
  const { rows, reports } = timeline([a, b, failed, summary, followUp], now)
  assert.deepEqual(rows.map(row => row.message), [failed, summary, followUp])
  assert.equal(reports.get('1'), a)
  assert.equal(reports.get('2'), followUp)
  assert.deepEqual(timeline([a, b], now).rows.map(row => row.message), [a, b])
})

test('Snapshot and integration caveats, unrelated tasks and user turns are never folded away', () => {
  const reply = { role: 'assistant', at: at(17, 8, 1), text: 'Done' }
  const next = receipt('other')
  next.project.taskId = 'other'
  const messages = [receipt('a'), next, receipt('b', { snapshot: true }), reply,
    receipt('c', { integration: { count: 2 } }), reply, receipt('d'), { ...reply, role: 'user' },
    { ...receipt('panel'), fromPanel: true }, reply, receipt('e'), { ...reply, at: at(18, 8, 0) }]
  assert.deepEqual(timeline(messages, now).rows.map(r => r.message), messages)
})

test('Owner task actions stay separate from assistant replies even within one minute', () => {
  const reply = { role: 'assistant', text: 'Update', at: at(17, 8, 0) }
  const marker = { role: 'notification', text: 'Cancelled', taskAction: { action: 'cancel' }, at: reply.at }
  const { rows } = timeline([reply, marker, { ...reply }], now)
  assert.equal(rows.length, 3)
  assert.equal(rows[1].message, marker)
  assert.ok(rows.every(row => !row.continued))
})

test('Tracking receipts attach to their visible notice without orphaned timestamps or mutating history', () => {
  const notice = { id: '42', role: 'notification', at: at(17, 8, 0), taskIds: ['a', 'stale'] }
  const action = (action, status, minute) => ({ role: 'notification', at: at(17, 8, minute),
    taskAction: { source: 'panel', taskId: 'a', action, status } })
  const follow = action('follow', 'following', 4)
  const stop = action('ignore', 'ignored', 27)
  const merge = action('merge', 'merged', 31)
  const items = new Map([['a', { task: { id: 'a', notices: [42], stage: 'ignored' } }]])
  const { rows } = timeline([notice, follow, stop, merge], now, items)
  assert.deepEqual(rows.map(r => r.message), [notice, merge])
  assert.equal(rows[0].linked[0].decisionTime, '08:27')
  assert.equal(rows[0].linked[0].decidedAt, stop.at)
  assert.equal(rows[1].separator, '08:31')
  assert.equal(items.get('a').decision, undefined)
  assert.equal(notice.linked, undefined)
  assert.deepEqual(timeline([stop], now, items).rows.map(r => r.message), [stop])
  items.get('a').task.notices = [43]
  const partial = timeline([notice, stop], now, items).rows
  assert.equal(partial[0].linked, undefined)
  assert.equal(partial[1].message, stop)
  items.get('a').task.notices = [42]
  items.get('a').task.stage = 'following'
  assert.equal(timeline([notice, stop], now, items).rows[1].message, stop)
})
