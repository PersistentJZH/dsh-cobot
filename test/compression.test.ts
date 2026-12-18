import assert from 'node:assert/strict'
import { test } from 'node:test'
import { compressionPolicies } from '../src/compression.ts'
import type { Host } from '../src/host.ts'

const route = (provider: string, id: string) => ({
  provider, id, context: { contextWindow: 1_048_576 }, defaultMaxTokens: 256_000,
})
const host = (resolveModelInfo?: (provider: string, model: string, signal: AbortSignal) => unknown) =>
  ({ get: (name: string) => name === 'llm' ? { resolveModelInfo } : undefined }) as Host

test('default and unrecognized policies leave DSH completely untouched', async () => {
  const ctx = { get: () => assert.fail('no metadata lookup by default') } as unknown as Host
  for (const mode of [undefined, 'off', 'default', true, ['early'], '__proto__', 'toString', null])
    assert.deepEqual(await compressionPolicies(ctx, mode), {})
  assert.deepEqual(await compressionPolicies(host(), 'early'), {})
})

test('only exact known capacities and exact registered routes get per-model overrides', async () => {
  const ctx = host((provider, id, signal) => {
    assert.ok(signal instanceof AbortSignal)
    const info = route(provider, id)
    if (provider === 'deepseek-account' && id === 'deepseek-flash') return info
    if (provider === 'deepseek-account') return { ...info, context: { contextWindow: 128000 } }
    if (id === 'deepseek-flash') return { ...info, defaultMaxTokens: 64000 }
    throw Error('disabled provider')
  })
  assert.deepEqual(await compressionPolicies(ctx, 'balanced'), {
    config: { modelPolicies: [
      { provider: 'deepseek-account', model: 'deepseek-flash', thresholdRatio: 128000 / 1048576, retainTokens: 32000 },
    ] },
  })
  for (const override of [{ provider: 'other' }, { id: 'other' }, { context: undefined },
    { defaultMaxTokens: undefined }, { defaultMaxTokens: '256000' }]) {
    const incompatible = host(async (provider, id) => ({ ...route(provider, id), ...override }))
    assert.deepEqual(await compressionPolicies(incompatible, 'early'), {})
  }
})

test('each opt-in arm matches its specified trigger and retention with no conflicting fields', async () => {
  for (const [mode, trigger, retained] of [
    ['conservative', 256000, 48000],
    ['balanced', 128000, 32000],
    ['early', 81920, 23777],
  ] as const) {
    const result = await compressionPolicies(host(route), mode)
    const rules = result.config!.modelPolicies
    assert.deepEqual(rules.map(({ provider, model }) => [provider, model]), [
      ['deepseek-account', 'deepseek-flash'], ['deepseek-account', 'deepseek-v4-pro'],
      ['deepseek-official', 'deepseek-flash'], ['deepseek-official', 'deepseek-v4-pro'],
    ])
    for (const rule of rules) {
      assert.equal(Math.floor(Math.min(1_048_576 * rule.thresholdRatio, 1_048_576 - 256_000 - 65_536)), trigger)
      assert.notEqual('retainTokens' in rule, 'retainRatio' in rule)
      assert.equal('retainTokens' in rule ? rule.retainTokens : Math.floor(792_576 * rule.retainRatio), retained)
    }
  }
})
