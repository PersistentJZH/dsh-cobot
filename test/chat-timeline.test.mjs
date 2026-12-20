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
  const { rows, events } = timeline(messages, now)
  assert.deepEqual(events, [messages[6]])
  assert.deepEqual(rows.map(row => row.separator).filter(Boolean),
    ['chatYesterday 23:59', 'chatToday 00:01', '00:20'])
  assert.deepEqual(rows.filter(row => row.continued).map(row => row.message), [messages[2]])
})

test('Worktree receipts share one card per task and workspace, even if a result arrives early', () => {
  const receipt = (sessionId, taskId = 'develop', workspace = 'app') => ({
    role: 'notification', at: at(18, 8, 0), kind: 'delegated',
    project: { taskId, workspace, sessionId, worktree: { branch: 'bond/' + sessionId } },
  })
  const messages = [receipt('search'), receipt('pet'), { ...receipt('search'), kind: 'complete' },
    receipt('settings'), { role: 'user', at: at(18, 8, 1) }, receipt('tests'), receipt('lint', 'other'),
    receipt('worker', 'other', 'server'), { ...receipt('review'), project: { taskId: 'other', workspace: 'server' } }]
  const { rows } = timeline(messages, now)
  assert.deepEqual(rows.map(r => r.worktrees?.map(p => p.sessionId)),
    [undefined, undefined, ['search', 'pet', 'settings', 'tests'], ['lint'], ['worker'], undefined])
  assert.equal(rows[0].shortcut, rows[2].worktrees)
  assert.equal(rows[1].message, messages[4])
  assert.equal(rows[2].message, messages[5])
  assert.equal(rows[2].reports.get('search'), messages[2])
})

const tree = (sessionId, kind = 'delegated', extra = {}) => ({
  role: 'notification', kind, at: at(17, 8, 0), text: kind + sessionId,
  project: { taskId: 'lab', workspace: 'movies', sessionId, worktree: { branch: sessionId, ...extra } },
})

test('The action card follows out-of-order results past other turns without losing reports or warnings', () => {
  const reply = { role: 'assistant', text: 'One task needs attention.', lookup: true, at: at(17, 8, 1) }
  const user = { role: 'user', at: at(17, 8, 32), text: 'another question' }
  const receipts = [tree('a'), tree('b'), tree('c')]
  const start = timeline([...receipts, reply], now).rows
  assert.equal(start.length, 1)
  assert.equal(start[0].message, reply)
  assert.equal(start[0].worktrees.length, 3)
  const b = { ...tree('b', 'complete'), summary: 'tested', details: 'npm test' }
  const a = { ...tree('a', 'complete'), at: at(17, 9, 15) }
  const attention = tree('c', 'attention')
  const failure = tree('c', 'failed')
  const messages = [...receipts, reply, b, user, attention, failure, a]
  const { rows } = timeline(messages, now)
  assert.deepEqual(rows.map(r => r.message), [receipts[0], reply, user, attention, failure, a])
  assert.equal(rows.filter(row => row.worktrees).length, 1)
  assert.equal(rows[0].shortcut, rows.at(-1).worktrees)
  assert.deepEqual(rows.at(-1).worktrees.map(p => p.sessionId), ['a', 'b', 'c'])
  assert.equal(rows.at(-1).reports.get('b'), b)
  assert.equal(rows.at(-1).reports.get('a'), a)
  assert.equal(rows.at(-1).separator, '09:15')
})

test('Integration gets its own review card even when planned in the same batch', () => {
  const combined = { integration: { count: 2 } }
  const { rows } = timeline([tree('a'), tree('b'), tree('a', 'complete'), tree('b', 'complete'),
    tree('test', 'delegated', combined), tree('test', 'complete', combined)], now)
  assert.deepEqual(rows.map(row => row.worktrees.map(p => p.sessionId)), [['a', 'b'], ['test']])
  assert.deepEqual(rows.map(row => row.reports.size), [2, 1])
})

test('An older receipt page is optional and missing permissions never reuse an earlier group', () => {
  const a = tree('a'), b = tree('b')
  const result = tree('b', 'complete')
  const projects = new Map([a, b, tree('snapshot', 'delegated', { snapshot: true })].map(m => [m.project.sessionId, m.project]))
  const latest = timeline([result], now, projects).rows
  assert.deepEqual(latest[0].worktrees, [a.project, b.project])
  const partial = timeline([b, { ...a, kind: 'complete', at: at(18, 10, 0) }, result], now, projects).rows
  assert.equal(partial.length, 1)
  assert.deepEqual(partial[0].worktrees, [a.project, b.project])
  assert.equal(partial[0].reports.size, 2)
  assert.equal(timeline([a, b, result], now, projects).rows.length, 1)
  assert.equal(timeline([result], now, new Map()).rows[0].worktrees, undefined)
  assert.deepEqual(timeline([], now, new Map()).rows, [])
})

test('Continued work keeps the earlier answer and surfaces the current report once', () => {
  const earlier = tree('a', 'complete')
  const updated = { ...tree('a', 'complete'), text: 'revised' }
  const { rows } = timeline([tree('a'), earlier, updated], now)
  assert.ok(rows.some(r => r.message === earlier))
  assert.equal(rows.at(-1).reports.get('a'), updated)
  assert.equal(rows.filter(r => r.worktrees).length, 1)
})

test('A check in the source checkout keeps the batch below its report, without joining the selected branches', () => {
  const work = ['search', 'filter', 'sort']
  const receipts = work.map(id => tree(id))
  const check = { taskId: 'lab', workspace: 'movies', sessionId: 'verification' }
  const notice = { role: 'notification', kind: 'delegated', project: check, at: at(17, 9, 0) }
  const report = { ...notice, kind: 'complete', at: at(17, 9, 30), text: 'Verified', details: 'git status' }
  const messages = [...receipts, ...work.map(id => tree(id, 'complete')), notice, report]
  const { rows } = timeline(messages, now)
  assert.equal(rows.filter(row => row.worktrees).length, 1)
  assert.equal(rows.at(-1).message, report)
  assert.deepEqual(rows.at(-1).worktrees, receipts.map(m => m.project))
  assert.deepEqual([...rows.at(-1).reports.keys()], work)
  const live = new Map([...receipts, notice].map(m => [m.project.sessionId, m.project]))
  assert.deepEqual(timeline([report], now, live).rows[0].worktrees, rows.at(-1).worktrees)
  for (const change of [{ taskId: 'other' }, { workspace: 'other' }]) {
    const unrelated = { ...report, project: { ...check, ...change } }
    assert.equal(timeline([...messages, unrelated], now).rows.at(-1).worktrees, undefined)
  }
  const reply = { role: 'assistant', text: 'Other information', at: report.at }
  assert.ok(timeline([...messages, reply], now).rows.some(r => r.message === report))
})

test('a foreground caveat replaces only the generic handoff and retains the project link', () => {
  const project = { taskId: 't', sessionId: 'one', workspace: 'docs' }
  const receipt = { role: 'notification', kind: 'delegated', at: now.getTime(), project, text: 'Sent' }
  const caveat = { role: 'assistant', at: now.getTime(), text: 'The second assignment failed.' }
  const { rows } = timeline([receipt, caveat], now)
  assert.equal(rows.length, 1)
  assert.deepEqual(rows[0].message, { ...caveat, project })
  assert.equal(timeline([receipt, { role: 'user', at: now.getTime() }, caveat], now).rows.length, 3)
})
