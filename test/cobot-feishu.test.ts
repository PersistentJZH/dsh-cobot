import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import { feishuRead } from '../src/cobot-feishu.ts'

const command = async (args: string[]) => args
const user = ['--as', 'user', '--format', 'json']

test('Feishu follows individual messages and the latest replies as the signed-in user', async () => {
  assert.deepEqual(await feishuRead('message', { messageId: 'om_1' }, command),
    ['im', '+messages-mget', ...user, '--message-ids', 'om_1'])
  for (const threadId of ['om_1', 'omt_1']) {
    assert.deepEqual(await feishuRead('thread', { threadId, limit: 3 }, command),
      ['im', '+threads-messages-list', ...user, '--page-size', '3', '--thread', threadId, '--order', 'desc'])
  }
})

test('Feishu resolves a linked wiki node and can read relevant sections of the document', async () => {
  assert.deepEqual(await feishuRead('wiki', { token: 'Node1' }, command),
    ['wiki', '+node-get', ...user, '--node-token', 'Node1'])
  const doc = ['docs', '+fetch', '--as', 'user', '--doc', 'Doc1', '--doc-format', 'markdown']
  assert.deepEqual(await feishuRead('doc', { token: 'Doc1' }, command), doc)
  assert.deepEqual(await feishuRead('doc', { token: 'Doc1', keyword: '--as=bot' }, command),
    [...doc, '--scope', 'keyword', '--keyword=--as=bot', '--context-before', '1', '--context-after', '1'])
})

test('Feishu rejects extra flags, invalid identifiers, raw URLs and write operations before dispatch', async () => {
  const cases: [string, Record<string, unknown>][] = [
    ['message', { messageId: 'om_1,om_2' }], ['message', { messageId: 'omt_1' }],
    ['thread', { threadId: 'oc_1' }], ['thread', { threadId: 'omt_1', limit: 31 }],
    ['thread', { threadId: 'om_1', download: true }], ['wiki', { token: '--as=bot' }],
    ['wiki', { token: 'Node1', path: '/tmp' }], ['doc', { token: 'https://example.org/docx/Doc1' }],
    ['doc', { token: '../relative' }], ['doc', { token: 'Doc1', keyword: ' ' }],
    ['doc', { token: 'Doc1', as: 'bot' }], ['reply', {}], ['update', {}],
  ]
  for (const [op, params] of cases)
    await assert.rejects(feishuRead(op, params, async () => assert.fail('unexpected call')), /invalid_input|invalid_operation/)
})
