import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import type { Handoff } from '../src/cobot-ledger.ts'
import { compactResults, projectAnswer, projectAnswerPage, reportView, taskReport, type Project } from '../src/cobot-reports.ts'
import type { Agent } from '../src/host.ts'
import type { ProjectMemory } from '../src/service.ts'

const row: Handoff = {
  sessionId: 'worker', taskId: 'task', workspace: 'app', path: '/app', status: 'complete',
  goalId: null, messageId: 'dispatch', pending: 0, language: 'zh', owner: 1, reported: 0, revision: 1,
}
const head = 'a'.repeat(40)

function evidence(text: string) {
  const memory = { hidden: () => false } as unknown as ProjectMemory
  const events = [
    { type: 'turn/start', seq: 0, data: {} },
    { type: 'user/message', seq: 1, data: { source: { kind: 'cobot' }, id: row.messageId } },
    { type: 'assistant/message', seq: 2, data: { message: { content: [{ type: 'text', text }] } } },
    { type: 'turn/end', seq: 3, data: { reason: { kind: 'completed' } } },
    { type: 'assistant/message', seq: 4, data: { message: { content: [{ type: 'text', text: 'private response' }] } } },
  ]
  const agent = { id: row.sessionId, session: { id: row.sessionId, snapshotEvents: () => events } } as unknown as Agent
  return { memory, agent }
}

test('a long receipt preserves the conclusion and pages the bound answer without splitting characters or secrets', () => {
  const prefix = '✅' + '🎬'.repeat(3990)
  const suffix = '。' + '汉'.repeat(4200) + '暂缓上线'
  const { memory, agent } = evidence(prefix + ' token=secret-value' + suffix)
  const receipt = projectAnswer(memory, row, agent)!
  assert.equal(receipt.truncated, true)
  assert.match(receipt.text, /^✅🎬+\n\[…\]\n汉+暂缓上线$/u)
  const first = projectAnswerPage(memory, row, agent)!
  assert.equal(first.seq, 2)
  assert.equal(first.nextOffset, 4000)
  const second = projectAnswerPage(memory, row, agent, first.nextOffset)!
  const third = projectAnswerPage(memory, row, agent, second.nextOffset)!
  assert.equal(third.nextOffset, undefined)
  assert.equal(first.text + second.text + third.text, prefix + ' token=[REDACTED]' + suffix)
  assert.throws(() => projectAnswerPage(memory, row, agent, -1), /invalid_input/)
  assert.throws(() => projectAnswerPage(memory, row, agent, 1e8), /invalid_input/)
  assert.equal(projectAnswerPage(memory, { ...row, sessionId: 'other' }, agent), undefined)
  assert.equal(projectAnswerPage(memory, { ...row, messageId: 'other' }, agent), undefined)
  memory.hidden = () => true
  assert.equal(projectAnswerPage(memory, row, agent, first.nextOffset), undefined)
})

test('a paged integration uses offsets in the actual report after removing the protocol header once', () => {
  const header = 'COBOT_TEST passed ' + head + '\n'
  const { memory, agent } = evidence(header + 'Y'.repeat(4000) + '\nCOBOT_TEST unknown')
  const first = projectAnswerPage(memory, row, agent, 0, true)!
  assert.equal(first.text, 'Y'.repeat(4000))
  assert.deepEqual(projectAnswerPage(memory, row, agent, first.nextOffset, true), { seq: 2, text: '\nCOBOT_TEST unknown' })
  assert.ok(projectAnswerPage(memory, row, agent)!.text.startsWith(header))
})

test('batch summaries retain every project ref and keep long answers available for a full read', () => {
  const short = [{ ref: 'a', answer: 'Short report' }, { ref: 'b', answer: undefined }]
  assert.equal(compactResults(short), short)
  const long = Array.from({ length: 96 }, (_, i) => ({ ref: 'p' + i, answer: '开始' + '🎬'.repeat(1100) + '暂缓' }))
  const results = compactResults([...short, ...long])
  assert.deepEqual(results.map(r => r.ref), [...short, ...long].map(r => r.ref))
  assert.deepEqual(results.slice(0, short.length), short)
  assert.ok(results.slice(short.length).every(r => r.truncated && /^开始🎬+\n\[…\]\n🎬+暂缓$/u.test(r.answer)))
  assert.ok(results.reduce((total, r) => total + Buffer.byteLength(JSON.stringify(r.answer ?? '')), 0) <= 24000)
})

function project(outcome?: string): Project {
  return {
    sessionId: row.sessionId, taskId: row.taskId, workspace: row.workspace, title: '电影筛选与排序',
    status: outcome === 'failed' ? 'failed' : outcome === 'unknown' ? 'ended' : 'complete',
    worktree: { branch: 'dsh-test', baseCommit: head, ...(outcome && { integration: { count: 2, outcome } }) },
  }
}

test('quota failures identify the execution provider and tell the owner how to resume', () => {
  for (const language of ['zh', 'en'] as const) {
    const handoff = { ...row, status: 'failed' as const, language }
    const result = taskReport(handoff, project('failed'), false, undefined, 'model_quota', 'project-provider')!
    assert.equal(result.report.kind, 'failed')
    assert.match(result.text, /project-provider/)
    assert.match(result.text, language === 'zh' ? /额度不足.*停止自动重试.*恢复/ : /insufficient credits.*stopped.*resume/)
  }
})

test('a marker-only integration still reports the host verdict without exposing the protocol', () => {
  for (const [line, outcome, kind, expected] of [
    ['passed ' + head, 'passed', 'complete', /测试已通过/],
    ['failed', 'failed', 'failed', /检查未通过/],
    ['unknown', 'unknown', 'attention', /尚未确认/],
    ['passed ' + head, 'unknown', 'attention', /尚未确认/],
  ] as const) {
    const { text, report } = taskReport(row, project(outcome), false, { seq: 9, text: 'COBOT_TEST ' + line })!
    assert.equal(report.kind, kind)
    assert.equal(report.resultSeq, 9)
    assert.doesNotMatch(text, /COBOT_TEST/)
    assert.match(reportView({ text, ...report })?.summary ?? text, expected)
  }
})

test('integration receipts leave verification open and distinguish a review from a test pass', () => {
  const target = project('reviewed')
  const reason = 'Only the headings changed. Both translations match.'
  for (const language of ['zh', 'en'] as const) {
    const handoff = { ...row, language }
    const scheduled = taskReport(handoff, target, true)!
    assert.doesNotMatch(scheduled.text, /测试|\btests?\b/i)
    assert.doesNotMatch(scheduled.text, /确认|approval/)
    const answer = { seq: 9, text: 'COBOT_TEST reviewed ' + head + '\n' + reason }
    const { report, text } = taskReport(handoff, target, false, answer)!
    assert.equal(report.kind, 'complete')
    const summary = reportView({ ...report, text })!.summary
    assert.match(summary, /无需运行测试|no applicable tests/)
    assert.ok(summary.endsWith(reason))
    assert.doesNotMatch(summary, /COBOT_TEST|测试已通过|passing tests/)
    const blocked = taskReport(handoff, project('unknown'), false, answer)!
    assert.equal(blocked.report.kind, 'attention')
    assert.doesNotMatch(blocked.text, /COBOT_TEST|无需运行测试|no applicable tests|重新测试|test again/)
  }
})

test('integration summaries preserve the test result, commands and outstanding checks', () => {
  const commands = '### Commands run\n\n```bash\nnpm test\n```'
  const answer = 'Sorting works.\n\n' + commands + '\n\nMobile coverage is pending.'
  const { text, report } = taskReport({ ...row, language: 'en' }, project('passed'), false,
    { seq: 8, text: 'COBOT_TEST passed ' + head + '\r\n' + answer })!
  const view = reportView({ ...report, text })!
  assert.match(view.summary, /reported passing tests.*Sorting works.*Mobile coverage is pending/s)
  assert.equal(view.details, commands)
  assert.ok(text.endsWith(answer))
  assert.doesNotMatch(text, /COBOT_TEST/)
})

test('only one exact integration header is removed, leaving examples and failure evidence intact', () => {
  const example = 'COBOT_TEST unknown\nThe fixture reported an unexpected verdict.\nExit code 1.'
  const failed = taskReport(row, project('failed'), false, { seq: 2, text: 'COBOT_TEST failed\n' + example })!
  assert.ok(failed.text.endsWith(example))
  assert.equal(failed.report.kind, 'failed')
  for (const [target, text] of [
    [project(), example],
    [project('unknown'), 'COBOT_TEST passed abc1234\nThe checkout could not be verified.'],
    [project('unknown'), 'Example output\n' + example],
  ] as const) {
    const receipt = taskReport(row, target, false, { seq: 5, text })!
    assert.ok(receipt.text.endsWith(text))
  }
})
