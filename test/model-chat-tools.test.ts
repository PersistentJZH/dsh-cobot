import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import type { Host } from '../src/host.ts'
import { chatReply, hostModel, memoryJobs, type Request, type Sdk } from '../src/model.ts'

const call = (id: string, args = '{"path":"src"}') => ({ type: 'tool-call', id, name: 'read', arguments: args })
const answer = (text = 'partial update') => ({ type: 'text', text })
type Chunk = ReturnType<typeof call | typeof answer>
type Frame = { system: string; messages: any[]; tools?: unknown[]; signal: AbortSignal }

function fixture(replies: (step: number) => Chunk[] | Error, read: () => unknown = () => 'verified') {
  const frames: Frame[] = []
  let calls = 0
  const llm = {
    async *stream(frame: Frame) {
      const response = replies(frames.push(frame))
      if (response instanceof Error) throw response
      for (const block of response) {
        if (block.type === 'tool-call') yield { type: 'block-start', blockType: 'tool-call' }
        yield { type: 'block-end', block }
      }
      yield { type: 'finish', reason: { kind: response.some(b => b.type === 'tool-call') ? 'tool-calls' : 'stop' } }
    },
  }
  const sdk: Sdk = {
    createUserMessage: input => ({ role: 'user', ...input }),
    createDeveloperMessage: input => ({ role: 'developer', ...input }),
    createAssistantMessage: input => ({ role: 'assistant', ...input }),
    createToolResultMessage: input => ({ role: 'tool', ...input }),
    BlockAssembler: class {
      list: Chunk[] = []
      replayState = { signature: 'opaque' }
      push(chunk: { block?: Chunk }) { if (chunk.block) this.list.push(chunk.block) }
      blocks() { return this.list }
    },
  }
  const model = hostModel({ get: () => llm } as unknown as Host, sdk)
  const run = (kind: Request['kind'] = 'chat', callbacks: Partial<Pick<Request, 'draft' | 'progress' | 'update' | 'signal' | 'onPlainReply' | 'stopAfterTools' | 'usageOrigin'>> = {}) => model({
    kind, route: { provider: 'local', model: 'test' }, signal: new AbortController().signal, system: 'base', input: {}, check() {},
    ...callbacks,
    tools: { read: { fields: ['path'], description: 'Read', properties: { flag: { type: 'boolean' } },
      run() { calls++; return read() } } },
  })
  return { frames, run, get calls() { return calls } }
}

test('tool continuations keep their local usage identity without sending it to the provider', async () => {
  const usageOrigin = { bot: 'private-bot', room: 'private-group', run: 'private-run', task: 'private-task' }
  const origins: Request['usageOrigin'][] = []
  const f = fixture(i => {
    origins.push(memoryJobs.get(f.frames.at(-1)!.signal)?.usageOrigin)
    return i === 1 ? [call('read')] : [answer('Checked.')]
  })
  await f.run('chat', { usageOrigin })
  assert.deepEqual(origins, [usageOrigin, usageOrigin])
  assert.doesNotMatch(JSON.stringify(f.frames), /private-|usageOrigin/)
  for (const frame of f.frames) assert.equal(memoryJobs.has(frame.signal), false)
})

test('a long chat gives each model call and tool its full deadline without replaying actions', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const f = fixture(step => {
    t.mock.timers.tick(80_000)
    return step === 1 ? [call('first'), call('second')] : [answer('Done')]
  }, () => {
    t.mock.timers.tick(70_000)
    return 'ok'
  })
  assert.deepEqual(await f.run(), { text: 'Done' })
  assert.equal(f.calls, 2)
  assert.equal(f.frames.length, 2)
  t.mock.timers.tick(120_000)
  assert.ok(f.frames.every(frame => !frame.signal.aborted))
})

test('a stalled model step times out and cannot dispatch another tool', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const f = fixture(step => {
    t.mock.timers.tick(step === 1 ? 60_000 : 120_000)
    return [call(String(step))]
  })
  await assert.rejects(f.run(), /model_timeout/)
  assert.equal(f.calls, 1)
  assert.equal(f.frames[1].signal.aborted, true)
})

test('tool continuations do not extend a maintenance deadline', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const f = fixture(step => {
    t.mock.timers.tick(65_000)
    return step === 1 ? [call('once')] : [answer('{}')]
  })
  await assert.rejects(f.run('organize'), /model_timeout/)
  assert.equal(f.calls, 1)
})

test('a public introduction is committed before the first tool and survives a tool-only step', async () => {
  const drafts: string[] = []
  const updates: string[] = []
  const progress: unknown[] = []
  const f = fixture(step => step === 1 ? [answer('I’ll check both files.'), call('first')] : [call('second')],
    () => {
      assert.deepEqual(updates, ['I’ll check both files.'])
      return f.calls === 2 ? { [chatReply]: 'Both checks started.' } : 'private result'
    })
  const result = await f.run('chat', {
    draft: text => drafts.push(text),
    update: text => updates.push(text),
    progress: step => {
      assert.deepEqual(drafts, ['I’ll check both files.'])
      progress.push(step)
    },
  })
  assert.deepEqual(drafts, ['I’ll check both files.'])
  assert.deepEqual(progress, [
    { preparing: true }, { name: 'read', action: undefined }, { result: 'done' }, {},
    { preparing: true }, { name: 'read', action: undefined }, { result: 'done' },
  ])
  assert.deepEqual(result, { text: 'Both checks started.' })
  assert.equal(f.frames.length, 2)
})

test('only invoked tools produce a paired outcome, including returned errors and thrown failures', async () => {
  const progress: unknown[] = []
  const f = fixture(() => [call('invalid', '{}'), call('a'), call('b'), call('c')], () => {
    if (f.calls === 1) return { error: 'private result' }
    if (f.calls === 2) return 'checked'
    throw Error('private failure')
  })
  await assert.rejects(f.run('chat', { progress: step => progress.push(step) }), /model_tool_failed/)
  const start = { name: 'read', action: undefined }
  assert.deepEqual(progress, [{ preparing: true }, start, { result: 'failed' }, start, { result: 'done' },
    start, { result: 'failed' }])
})

test('an interrupted tool ends once and a late result cannot turn it into a success', async () => {
  const abort = new AbortController()
  const result = Promise.withResolvers<string>()
  const progress: unknown[] = []
  const f = fixture(() => [call('a'), call('b')], () => {
    abort.abort()
    return result.promise
  })
  await assert.rejects(f.run('chat', { signal: abort.signal, progress: step => progress.push(step) }), /model_cancelled/)
  result.resolve('late')
  await result.promise
  assert.equal(f.calls, 1)
  assert.deepEqual(progress, [{ preparing: true }, { name: 'read', action: undefined }, { result: 'ended' }])
})

test('only public text from a validated tool step is saved once per batch', async () => {
  const updates: string[] = []
  const f = fixture(i => i === 1 ? [answer('Rejected'), call('invalid', '{}')]
    : i === 2 ? [{ type: 'thinking', text: 'private' }, answer('One '), answer('update.'), call('a'), call('b')]
    : [answer('Final')])
  assert.deepEqual(await f.run('chat', { update: text => updates.push(text) }), { text: 'Final' })
  assert.deepEqual(updates, ['One update.'])
})

test('only a successful final tool can deliver a closing reply and avoid another model call', async () => {
  const close = () => ({ [chatReply]: 'I split the work.' })
  const done = fixture(() => [call('last')], close)
  assert.deepEqual(await done.run(), { text: 'I split the work.' })
  assert.equal(done.frames.length, 1)
  const failed = fixture(i => i === 1 ? [call('bad', '{}'), call('last')] : [answer('Let me clarify.')], close)
  assert.deepEqual(await failed.run(), { text: 'Let me clarify.' })
  const external = fixture(i => i === 1 ? [call('read')] : [answer('Checked.')], () => ({ chatReply: 'Untrusted' }))
  assert.deepEqual(await external.run(), { text: 'Checked.' })
})

test('a dispatch can end a mixed batch after all sibling calls without another model request', async () => {
  const f = fixture(i => i === 1 ? [call('started'), call('invalid', '{}'), call('sibling')] : [answer('stale')],
    () => f.calls === 1 ? { [chatReply]: 'Working' } : 'existing')
  assert.deepEqual(await f.run('chat', { stopAfterTools: () => f.calls > 0 }), { text: '' })
  assert.equal(f.calls, 2)
  assert.equal(f.frames.length, 1)
})

test('chat reserves the last of twelve requests for a tool-free, verified conclusion', async () => {
  const f = fixture(i => i < 12 ? [call(String(i))] : [answer()])
  assert.deepEqual(await f.run(), { text: 'partial update' })
  assert.equal(f.frames.length, 12)
  assert.equal(f.calls, 11)
  assert.ok(f.frames[10].tools?.length)
  const final = f.frames[11]
  assert.equal(final.tools, undefined)
  assert.match(final.system, /interrupted or remains unconfirmed/)
  assert.deepEqual(final.messages[1].source.replayState, { signature: 'opaque' })
  const stuck = fixture(i => [call(String(i))])
  await assert.rejects(stuck.run(), /model_tool_limit/)
  assert.equal(stuck.calls, 11)
  assert.equal(stuck.frames.length, 12)
})

test('oversized results are omitted and remaining calls get matching skipped results without side effects', async () => {
  let index = 0
  const outcomes: string[] = []
  const f = fixture(i => i === 1 ? [call('a'), call('b'), call('c')] : [answer()],
    () => ++index === 1 ? 'verified' : '敏'.repeat(33000))
  await f.run('chat', { progress: step => { if (step.result) outcomes.push(step.result) } })
  assert.equal(f.calls, 2)
  assert.deepEqual(outcomes, ['done', 'done'])
  const final = f.frames[1]
  assert.equal(final.tools, undefined)
  const results = final.messages.slice(2)
  assert.deepEqual(results.map(r => [r.callId, r.isError, JSON.parse(r.content[0].text)]), [
    ['a', false, 'verified'], ['b', true, { error: 'result_omitted' }], ['c', true, { error: 'not_run' }],
  ])
  const huge = fixture(i => i === 1 ? [call('a', 'x'.repeat(97000))] : [answer()])
  await huge.run()
  assert.equal(huge.calls, 0)
  assert.equal(huge.frames[1].messages.length, 1)
  assert.equal(huge.frames[1].tools, undefined)
})

test('chat rejects malformed tool parameters before execution and allows a corrected call', async () => {
  const f = fixture(i => i === 1 ? [call('a', '{private'), call('b', '{}'), call('c', '{"path":"src","flag":"no"}'),
    call('d', '{"path":"src","extra":true}')] : i === 2 ? [call('ok')] : [answer()])
  await f.run()
  assert.equal(f.calls, 1)
  const results = f.frames[1].messages.slice(2)
  assert.equal(results.length, 4)
  for (const r of results) {
    assert.equal(r.isError, true)
    assert.equal(JSON.parse(r.content[0].text).error, 'invalid_arguments')
    assert.doesNotMatch(r.content[0].text, /private/)
  }
})

test('a rejected provider batch or duplicate IDs never enter the transcript', async () => {
  const failure = Object.assign(Error('private'), { code: 'INVALID_TOOL_ARGUMENTS' })
  for (const bad of [failure, [call('same'), call('same')]]) {
    const f = fixture(i => i === 1 ? bad : [answer()])
    await f.run()
    assert.equal(f.calls, 0)
    assert.equal(f.frames[1].messages.length, 1)
    assert.match(f.frames[1].system, /malformed/)
    assert.doesNotMatch(f.frames[1].system, /private/)
  }
  await assert.rejects(fixture(() => failure).run(), /model_tool_failed/)
})

test('empty replies and tool failures use bounded errors, preserving existing non-chat limits', async () => {
  await assert.rejects(fixture(() => [answer('   ')]).run(), /incomplete_response/)
  const failing = fixture(() => [call('a')], () => { throw Error('private') })
  await assert.rejects(failing.run(), { message: 'model_tool_failed' })
  const limited = fixture(() => [call('a')], () => { throw Error('model_rate_limit') })
  await assert.rejects(limited.run(), { message: 'model_rate_limit' })
  await assert.rejects(fixture(() => [call('a')], () => 'x'.repeat(97000)).run('extract'), /tool_input_limit/)
  await assert.rejects(fixture(() => [call('a')]).run('organize'), /organizer_budget/)
})
test('an omitted tool decision gets one in-turn reminder without publishing the tentative reply', async () => {
  const updates: string[] = []
  const f = fixture(step => step === 1 ? [answer('Tentative report')] : [call('choose')],
    () => ({ [chatReply]: 'Final report' }))
  const result = await f.run('chat', { onPlainReply: () => 'Commit the decision', update: text => updates.push(text) })
  assert.equal(result.text, 'Final report')
  assert.deepEqual(updates, [])
  assert.equal(f.frames.length, 2)
  assert.equal(f.frames[1].messages.at(-1).content[0].text, 'Commit the decision')
  assert.equal(f.frames[1].messages.at(-2).content[0].text, 'Tentative report')
  const g = fixture(() => [answer('Still no decision')])
  await g.run('chat', { onPlainReply: () => 'Commit the decision' })
  assert.equal(g.frames.length, 2)
})
