import type { Host } from './host.ts'

// This experiment is calibrated for a specific window and output reservation.
// DeepSeek's catalog can replace either under an otherwise identical model id.
const windowTokens = 1_048_576
const outputTokens = 256_000
const policies = {
  conservative: { thresholdRatio: 256_000 / windowTokens, retainTokens: 48_000 },
  balanced: { thresholdRatio: 128_000 / windowTokens, retainTokens: 32_000 },
  early: { thresholdRatio: 5 / 64, retainRatio: 0.03 },
}

// Only used inside CoBot's isolated compaction-basic preset. The default path
// performs no discovery or model call and passes no policy to DSH.
export async function compressionPolicies(ctx: Host, compression?: unknown) {
  if (compression !== 'conservative' && compression !== 'balanced' && compression !== 'early') return {}
  const llm = ctx.get('llm')
  if (typeof llm?.resolveModelInfo !== 'function') return {}
  const signal = AbortSignal.timeout(2000)
  const routes = ['deepseek-account', 'deepseek-official'].flatMap(provider =>
    ['deepseek-flash', 'deepseek-v4-pro'].map(async model => {
      try {
        const info = await llm.resolveModelInfo(provider, model, signal)
        if (signal.aborted || info?.provider !== provider || info.id !== model ||
          info.context?.contextWindow !== windowTokens || info.defaultMaxTokens !== outputTokens) return
        return { provider, model, ...policies[compression] }
      } catch {
        // An unavailable adapter must not prevent the main session from opening.
        return
      }
    })
  )
  const modelPolicies = (await Promise.all(routes)).filter(entry => entry !== undefined)
  return modelPolicies.length ? { config: { modelPolicies } } : {}
}
