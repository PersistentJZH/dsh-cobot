import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import type { Handoff } from '../src/bond-ledger.ts'
import { reportView, taskReport, type Project } from '../src/bond-reports.ts'

const row: Handoff = {
  sessionId: 'worker', taskId: 'task', workspace: 'app', path: '/app', status: 'complete',
  goalId: null, messageId: 'dispatch', pending: 0, language: 'zh', owner: 1, reported: 0, revision: 1,
}
const head = 'a'.repeat(40)
function project(outcome?: string): Project {
  return {
    sessionId: row.sessionId, taskId: row.taskId, workspace: row.workspace, title: '电影筛选与排序',
    status: outcome === 'failed' ? 'failed' : outcome === 'unknown' ? 'ended' : 'complete',
    worktree: { branch: 'dsh-test', baseCommit: head, ...(outcome && { integration: { count: 2, outcome } }) },
  }
}

test('a marker-only integration still reports the host verdict without exposing the protocol', () => {
  for (const [line, outcome, kind, expected] of [
    ['passed ' + head, 'passed', 'complete', /测试已通过.*是否合并/],
    ['failed', 'failed', 'failed', /测试失败/],
    ['unknown', 'unknown', 'attention', /尚未确认/],
    ['passed ' + head, 'unknown', 'attention', /尚未确认/],
  ] as const) {
    const { text, report } = taskReport(row, project(outcome), false, { seq: 9, text: 'BOND_TEST ' + line })!
    assert.equal(report.kind, kind)
    assert.equal(report.resultSeq, 9)
    assert.doesNotMatch(text, /BOND_TEST/)
    assert.match(reportView({ text, ...report })?.summary ?? text, expected)
  }
})

test('integration summaries preserve the test result, commands and outstanding checks', () => {
  const commands = '### Commands run\n\n```bash\nnpm test\n```'
  const answer = 'Sorting works.\n\n' + commands + '\n\nMobile coverage is pending.'
  const { text, report } = taskReport({ ...row, language: 'en' }, project('passed'), false,
    { seq: 8, text: 'BOND_TEST passed ' + head + '\r\n' + answer })!
  const view = reportView({ ...report, text })!
  assert.match(view.summary, /reported passing integration tests.*Sorting works.*Mobile coverage is pending/s)
  assert.equal(view.details, commands)
  assert.ok(text.endsWith(answer))
  assert.doesNotMatch(text, /BOND_TEST/)
})

test('only one exact integration header is removed, leaving examples and failure evidence intact', () => {
  const example = 'BOND_TEST unknown\nThe fixture reported an unexpected verdict.\nExit code 1.'
  const failed = taskReport(row, project('failed'), false, { seq: 2, text: 'BOND_TEST failed\n' + example })!
  assert.ok(failed.text.endsWith(example))
  assert.equal(failed.report.kind, 'failed')
  for (const [target, text] of [
    [project(), example],
    [project('unknown'), 'BOND_TEST passed abc1234\nThe checkout could not be verified.'],
    [project('unknown'), 'Example output\n' + example],
  ] as const) {
    const receipt = taskReport(row, target, false, { seq: 5, text })!
    assert.ok(receipt.text.endsWith(text))
  }
})
