import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import { executionModels, listModels, resolveExecution, selectExecution, selectOwnerRequest } from '../src/cobot-execution.ts'
import type { Agent, Host } from '../src/host.ts'
import type { ModelRoute } from '../src/model.ts'

const route = { provider: 'local', model: 'fast' }
const selected = { ...route, reasoningEffort: 'deep' }

function host() {
  const llm = {
    listProviders: () => [{ id: 'local' }, { id: 'other' }, { id: 'offline' }],
    listModels(provider: string) {
      if (provider === 'offline') throw Error('private')
      return (provider === 'local' ? ['fast', 'shared', 'stale'] : ['shared'])
        .map(id => ({ id, name: id.toUpperCase(), options: 'private' }))
    },
    resolveModelInfo(provider: string, model: string) {
      if (model === 'stale') throw Error('private')
      return model === 'fast' ? { reasoning: { efforts: [{ id: 'deep', description: 'private' }] },
        inputModalities: ['text', 'image'] } : {}
    },
    isModelInCatalog: (provider: string, model: string) => provider === route.provider && model === route.model,
    resolveCallConfig(config: ModelRoute) {
      if (config.reasoningEffort && config.reasoningEffort !== 'deep')
        throw Object.assign(Error('private'), { code: 'UNSUPPORTED_REASONING_EFFORT' })
      return { ...config, reasoningEffort: 'deep', options: 'private' }
    },
  }
  const services = { llm, agentDefaultModel: { currentSelection: () => ({ ...route, reasoningEffort: 'default' }) } }
  return { get: (key: keyof typeof services) => services[key] } as Host
}

test('handoff options select only current content and never fall back to excluded content', () => {
  const owner = { text: 'Private instructions' }
  const brief = 'Scoped check'
  assert.deepEqual(selectOwnerRequest({ brief, includeRequest: true }, owner), { ...owner, images: undefined })
  assert.equal(selectOwnerRequest({ brief, images: ['forged'] }, owner), undefined)
  assert.throws(() => selectOwnerRequest({ includeImages: true }, owner), /image_unavailable/)
  assert.throws(() => selectOwnerRequest({ includeImages: 'false' }, owner), /invalid_input/)
  assert.throws(() => selectOwnerRequest({ includeRequest: 1 }, owner), /invalid_input/)
  assert.throws(() => selectOwnerRequest({ includeRequest: false, includeImages: false }, owner), /scoped_brief_required/)
})

test('catalog publishes only available routes and exact effort IDs without adapter options', async () => {
  const ctx = host()
  const choices = await listModels(ctx)
  assert.deepEqual(choices[0], { ...route, name: 'FAST' })
  assert.deepEqual(await executionModels(ctx), [
    { ...route, name: 'FAST', reasoningEfforts: ['deep'], supportsImages: true },
    { provider: 'local', model: 'shared', name: 'SHARED' },
    { provider: 'other', model: 'shared', name: 'SHARED' },
  ])
  assert.deepEqual(await executionModels({ ...ctx, get: () => undefined }), [])
})

test('omitted options leave DSH alone, effort-only uses the desktop model, explicit options are checked', async () => {
  const ctx = host()
  assert.equal(await resolveExecution({ ...ctx, get: () => assert.fail() }, { team: true }), undefined)
  assert.deepEqual(await resolveExecution(ctx, { reasoningEffort: 'deep' }), selected)
  assert.deepEqual(await resolveExecution(ctx, { model: 'fast' }), route)
  assert.deepEqual(await resolveExecution(ctx, selected), selected)
  await assert.rejects(resolveExecution(ctx, { model: 'shared' }), /model_unavailable/)
  await assert.rejects(resolveExecution(ctx, { ...route, provider: 'other' }), /model_unavailable/)
  await assert.rejects(resolveExecution(ctx, { ...route, reasoningEffort: 'high' }), /unsupported_reasoning_effort/)
  await assert.rejects(resolveExecution(ctx, { provider: 'local' }), /invalid_input/)
  await assert.rejects(resolveExecution(ctx, { ...route, reasoningEffort: false }), /invalid_input/)
})

test('selects on the new agent and rejects an absent or ignored session selection', () => {
  let current: ModelRoute = route
  const target = { model: { current: () => current, select: (model: ModelRoute) => { current = model } } } as Agent
  selectExecution(target, selected)
  assert.deepEqual(current, selected)
  assert.throws(() => selectExecution({} as Agent, selected), /model_unavailable/)
  target.model!.select = () => {}
  assert.throws(() => selectExecution(target, route), /model_unavailable/)
})
