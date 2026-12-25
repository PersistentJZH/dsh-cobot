import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import type { Host } from '../src/host.ts'
import type { Model } from '../src/model.ts'
import { ProjectMemory } from '../src/service.ts'
import { tempDirectory } from './temp-directory.ts'

function fixture(t: TestContext, model: Model) {
  const route = { provider: 'local', model: 'fixture' }
  const ctx = {
    agents: new Map(), logger: { warn() {} },
    get: (name: string) => name === 'agentDefaultModel' ? { currentSelection: () => route } : undefined,
  } as unknown as Host
  const m = new ProjectMemory(ctx, tempDirectory('organize-'), model)
  t.after(() => m.close())
  const scope = m.project(tempDirectory('project-'))!.id
  const append = (id: string, time: number, body: string) => m.files.append(id, id === 'global' ? 'note' : 'session',
    { sessionId: 'writer-' + time, time, start: 0, end: 3, origin: 'user' }, body)
  return { m, scope, append }
}

test('output limits split the next scheduled publication once, keeping all pages and archives atomic', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const seen: string[][] = []
  const { m, scope, append } = fixture(t, async ({ input }) => {
    const { summary, changed } = input as any
    seen.push(changed.map(item => item.body))
    if (seen.length === 1 || seen.length === 3) throw Error('model_output_limit')
    return { summary: summary + seen.at(-1)!.join(''), archive: [changed[0].path] }
  })
  const run = () => m.pipeline.organize(scope, true)
  const items = ['A', 'B', 'C', 'D']
  items.forEach((item, i) => append(scope, i, item))
  await assert.rejects(run(), /model_output_limit/)
  await run()
  assert.deepEqual(seen, [items])
  t.mock.timers.tick(6 * 60 * 60_000)
  await assert.rejects(run(), /model_output_limit/)
  assert.deepEqual(seen.slice(1), [['A', 'B'], ['C', 'D']])
  const pending = m.files.view(scope)
  assert.equal(pending.summary, '')
  assert.equal(pending.changed.length, 4)
  assert.ok(pending.entries.every(e => !e.archived))

  m.pipeline.retry(scope)
  assert.deepEqual(m.pipeline.jobs.status(scope), [])
  await run()
  assert.deepEqual(seen.slice(3), [['A', 'B'], ['C', 'D']])
  const done = m.files.view(scope)
  assert.equal(done.summary, 'ABCD')
  assert.deepEqual(done.changed, [])
  assert.deepEqual(done.entries.filter(e => e.archived).map(e => e.body).sort(), ['A', 'C'])
  items.forEach((item, i) => append(scope, i + 4, item + '2'))
  await run()
  assert.deepEqual(seen.slice(5), [['A2', 'B2', 'C2', 'D2']])
})

test('a manually edited personal summary keeps its original until a concise single-record retry succeeds', async t => {
  const prompts: string[] = []
  const { m, append } = fixture(t, async ({ input, system }) => {
    prompts.push(system)
    if (prompts.length === 1) return { summary: 'Initial' }
    const { summary, changed } = input as any
    assert.equal(summary, 'Owner edit')
    assert.equal(changed.length, 1)
    assert.equal(changed[0].body, note)
    if (prompts.length === 2) throw Error('model_output_limit')
    return { summary: 'Owner edit with correction' }
  })
  const view = () => m.files.view('global')
  append('global', 1, 'Initial')
  await m.organize('global')
  m.files.edit('global', view().version, 'SUMMARY.md', 'Owner edit')
  const note = '字'.repeat(3900) + '最终更正'
  append('global', 2, note)
  await assert.rejects(m.organize('global'), /model_output_limit/)
  assert.equal(view().summary, 'Owner edit')
  m.pipeline.retry('global')
  await m.pipeline.organize('global', true)
  assert.equal(prompts.length, 3)
  assert.match(prompts[2], /concise/)
  assert.equal(view().summary, 'Owner edit with correction')
  assert.deepEqual(view().changed, [])
})
