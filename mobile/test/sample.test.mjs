import assert from 'node:assert/strict'
import { test } from 'node:test'
import { periods, projectUsage, tasks, usage, workspaces } from '../src/sample.ts'

const sum = (values) => values.reduce((a, b) => a + b, 0)

test('each period reconciles trend, workspaces and CoBot usage without counting delegated work', () => {
  const expected = {
    今天: { total: 48600, delegated: 18000, projects: [24300, 14580, 9720] },
    '近 7 天': { total: 248900, delegated: 99600, projects: [124450, 74670, 49780] },
    '近 30 天': { total: 877300, delegated: 373900, projects: [438650, 263190, 175460] },
  }
  assert.deepEqual(periods, Object.keys(expected))
  for (const period of periods) {
    const { total, points, byProject, memory, assistant, delegated } = usage(period)
    assert.equal(total, expected[period].total, period)
    assert.equal(sum(points), total, period)
    assert.equal(memory + assistant, total, period)
    assert.equal(delegated, expected[period].delegated, period)
    assert.equal(byProject.length, workspaces.length, period)
    assert.deepEqual(byProject, expected[period].projects, period)
    assert.equal(sum(byProject), total, period)
  }
  assert.deepEqual(usage('今天').byProject, projectUsage)
})

test('hourly observations and rolling days agree across the November–December boundary', () => {
  const [today, week, month] = periods.map(usage)
  assert.deepEqual(
    today.labels,
    Array.from({ length: 10 }, (_, i) => i + ' 时'),
  )
  assert.deepEqual(today.points, [3100, 400, 0, 0, 0, 0, 900, 4200, 16400, 23600])
  const dates = Array.from({ length: 30 }, (_, i) => {
    const date = new Date(Date.UTC(2026, 10, 24 + i))
    return date.getUTCMonth() + 1 + '/' + date.getUTCDate()
  })
  assert.deepEqual(month.labels, dates)
  assert.equal(month.points.length, dates.length)
  assert.deepEqual(week.labels, dates.slice(-7))
  assert.deepEqual(week.points, [21900, 37300, 25600, 42800, 32200, 40500, today.total])
  assert.deepEqual(month.points.slice(-7), week.points)
})

test('task IDs identify the same workspace in the task and workspace views', () => {
  assert.equal(new Set(tasks.map((task) => task.id)).size, tasks.length)
  assert.deepEqual(
    workspaces.map(({ name }, i) => [
      name,
      tasks.filter((task) => task.workspace === i).map((task) => task.id),
    ]),
    [
      ['CoBot', [1, 4]],
      ['Pocket Notes', [2, 5]],
      ['Studio Web', [3]],
    ],
  )
  for (const task of tasks) assert.ok(workspaces[task.workspace], task.title)
})
