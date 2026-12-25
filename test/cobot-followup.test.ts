import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import { deploymentReceipt, discover, type Deployment } from '../src/cobot-followup.ts'

test('routine checks isolate failed accounts and bound each lead while retaining its identity', async () => {
  const calls = []
  const result = await discover(['feishu', 'github'], [], async args => {
    calls.push(args)
    if (args.app === 'feishu') throw Error('offline')
    if (args.operation === 'prs') return { text: '[]', truncated: false, skipped: true }
    return { text: JSON.stringify([{ number: 27, title: 'active '.repeat(300), repository: { nameWithOwner: 'a/b' } }]),
      truncated: true }
  })
  assert.deepEqual(calls.map(q => q.params), [{ mentions: true }, { query: 'review-requested:@me' }, { query: 'involves:@me' }])
  const [feishu, prs, issues] = JSON.parse(result.text.split('\n')[1])
  assert.ok(feishu.unavailable && prs.skipped && issues.truncated)
  assert.equal(issues.items[0].number, 27)
  assert.equal(issues.items[0].repo, 'a/b')
  assert.equal(issues.items[0].text.length, 240)
  assert.doesNotMatch(result.text, /offline/)
  await discover([], [], async () => assert.fail('no grant'))
})

test('a queued, mismatched or unavailable run cannot confirm a deployment or starve later repositories', async () => {
  const jobs: Deployment[] = [1, 2, 3, 4].map(runId => ({ repo: 'o/r' + runId, runId }))
  const tick = () => discover(['github'], jobs, async ({ operation, params }) => {
    const id = params.runId
    if (operation !== 'run') return { text: '[]', truncated: false }
    if (id === 3) throw Error('unavailable')
    return { text: JSON.stringify({ databaseId: id === 1 ? 42 : id,
      status: id === 2 ? 'queued' : 'completed', conclusion: id === 4 ? 'failure' : 'success' }), truncated: false }
  })
  const first = await tick()
  assert.deepEqual(first.completed, [])
  for (const job of jobs) {
    if (first.runs.has(job.runId)) job.checkedRun = 10
    if (first.repos.has(job.repo)) job.checkedIssues = 10
  }
  const second = await tick()
  assert.deepEqual([...second.repos], ['o/r3', 'o/r4'])
  assert.deepEqual(second.completed, [{ repo: 'o/r4', runId: 4, conclusion: 'failure' }])
  assert.match(deploymentReceipt(second.completed[0], false), /o\/r4\/actions\/runs\/4.*failure/)
  assert.doesNotMatch(deploymentReceipt(second.completed[0], true), /已通过|关闭/)
})
