import assert from 'node:assert/strict'
import { test } from 'node:test'
import { summarizeHandoff } from '../src/cobot-handoff.ts'
import { fileReferenceHeader, type HostEvent } from '../src/host.ts'

const options = { route: { provider: 'local', model: 'test' }, signal: new AbortController().signal, check() {} }
const user = (seq: number, text: string, kind = 'user'): HostEvent => ({
  type: 'user/message', seq, data: { source: { kind }, content: [{ type: 'text', text }] },
})
const reply = (seq: number, text: string): HostEvent => ({
  type: 'assistant/message', seq, data: { message: { content: [{ type: 'text', text }] } },
})
const answer = { text: JSON.stringify({ title: '修复下载', summary: '目标：修复下载\n尝试：清缓存无效\n下一步：排查权限' }) }

test('one tool-free handoff uses only public text from sparse events and masks input and output', async () => {
  const goal = user(8, '修复下载 password=hidden')
  goal.data.content!.push({ type: 'text', text: fileReferenceHeader + 'hidden' })
  const result = reply(16, '清缓存无效')
  result.data.message!.content!.push({ type: 'reasoning', text: 'hidden' }, { type: 'tool-call', arguments: 'hidden' })
  const foreign = user(17, 'hidden')
  foreign.data.source!.principal = 'other'
  const events = [
    goal, user(9, 'hidden', 'cobot-memory-context'), { ...reply(10, 'hidden'), type: 'tool/result' },
    { ...reply(11, 'hidden'), type: 'assistant/attempt' }, { ...user(12, 'hidden'), sourceEventSeqs: [8] },
    result, foreign, user(21, '请先检查权限'),
  ]
  let calls = 0
  const task = await summarizeHandoff(events, async req => {
    calls++
    assert.equal(req.kind, 'chat')
    assert.equal(req.tools, undefined)
    assert.equal(req.route, options.route)
    assert.deepEqual(req.input, { messages: [
      { role: 'user', text: '修复下载 password=[REDACTED]' },
      { role: 'assistant', text: '清缓存无效' },
      { role: 'user', text: '请先检查权限' },
    ], omitted: 0 })
    return { text: JSON.stringify({ title: '修复\n下载', summary: '清缓存无效\n令牌：hidden' }) }
  }, options)
  assert.equal(calls, 1)
  assert.deepEqual(task, { title: '修复 下载', summary: '清缓存无效\n令牌：[REDACTED]' })
})

test('large handoffs preserve the original assignment, latest correction and visible outcome', async () => {
  const events = [user(1, 'original ' + '字'.repeat(30000), 'cobot')]
  for (let i = 2; i < 802; i++) events.push(i % 2 ? reply(i, 'progress') : user(i, 'go on'))
  events.push(user(802, '字'.repeat(30000) + ' correction'), reply(803, '字'.repeat(30000) + ' outcome'))
  const task = await summarizeHandoff(events, async ({ input }) => {
    const text = JSON.stringify(input)
    assert.ok(Buffer.byteLength(text) < 128000)
    assert.match(text, /original.*correction.*outcome/)
    return answer
  }, options)
  assert.deepEqual(task, JSON.parse(answer.text))
})

test('empty sessions never call the model, revoked access and invalid output yield no task', async () => {
  await assert.rejects(summarizeHandoff([reply(1, 'orphan')], async () => assert.fail(), options), /handoff_empty/)
  const events = [user(5, '修复下载', 'goal')]
  for (const text of ['bad json', '{}', '{"title":"修复","summary":" "}']) {
    await assert.rejects(summarizeHandoff(events, async () => ({ text }), options), /incomplete_response/)
  }
  let allowed = true
  await assert.rejects(summarizeHandoff(events, async () => {
    allowed = false
    return answer
  }, { ...options, check() { if (!allowed) throw Error('task_unavailable') } }), /task_unavailable/)
})
