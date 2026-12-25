import { check, field } from './cobot-ledger.ts'
import type { Agent, Host } from './host.ts'
import type { ModelRoute } from './model.ts'

export const executionFields = {
  provider: { type: 'string', description: 'Provider ID for the selected project model.' },
  model: { type: 'string', description: 'Project model ID from executionModels. Include its provider. Omit both to inherit DSH defaults.' },
  reasoningEffort: { type: 'string', description: 'An effort ID supported by the selected model. Omit to follow its default.' },
  team: { type: 'boolean', description: 'Enable or disable DSH team collaboration for this new session only. Enable only on a direct user assignment with teamAvailable, never on a snapshot.' },
}

export const executionGuide = 'Use list to see executionModels and teamAvailable. Prefer models from preferredProvider (this bot’s provider) unless the user requests another provider. Providers may bill separately even for the same model ID. Choose the model, reasoningEffort and team for each assignment based on complexity, cost and parallelism. Honor explicit preferences and use exact IDs. Leave unspecified choices to DSH.'

type Catalog = Awaited<ReturnType<typeof listModels>>

export async function executionCapabilities(ctx: Host, signal?: AbortSignal, preferredProvider?: string, page?: Catalog) {
  const teams = ctx.get('agentTeams')
  const choices = await executionModels(ctx, signal, page ?? await listModels(ctx, preferredProvider))
  return { teamAvailable: !!(teams?.setEnabled && teams.isEnabled), ...(preferredProvider && { preferredProvider }), executionModels: choices }
}

// Adapter metadata can contain private settings. Only share route IDs and labels.
export async function listModels(ctx: Host, preferredProvider?: string) {
  const llm = ctx.get('llm')
  const providers: { id: string }[] = llm?.listProviders?.() ?? []
  const choices = await Promise.all(providers.map(async ({ id: provider }) => {
    try {
      const models: { id: string; name?: string }[] = await llm.listModels(provider)
      return models.map(({ id: model, name }) => ({ provider, model, name }))
    } catch {
      return []
    }
  }))
  const models = choices.flat()
  if (preferredProvider) models.sort((a, b) => Number(b.provider === preferredProvider) - Number(a.provider === preferredProvider))
  return models
}

// Only the exact model lookup knows its adapter-specific effort IDs.
export async function executionModels(ctx: Host, signal?: AbortSignal, page?: Catalog) {
  const llm = ctx.get('llm')
  const models = page ?? await listModels(ctx)
  const choices = await Promise.all(models.map(async route => {
    try {
      const info = await llm.resolveModelInfo?.(route.provider, route.model, signal)
      const efforts: { id: string }[] | undefined = info?.reasoning?.efforts
      return { ...route, ...(efforts?.length && { reasoningEfforts: efforts.map(e => e.id) }) }
    } catch {
      // A stale model should not hide the rest of this provider's catalog.
      return undefined
    }
  }))
  return choices.filter(choice => choice !== undefined)
}

export async function modelProvider(ctx: Host, model: string, preferredProvider?: string) {
  const matches = (await listModels(ctx)).filter(entry => entry.model === model)
  const match = matches.find(entry => entry.provider === preferredProvider) ?? (matches.length === 1 ? matches[0] : undefined)
  check(match, 'model_unavailable')
  return match.provider
}

export async function resolveExecution(ctx: Host, args: Record<string, unknown>, signal?: AbortSignal, preferredProvider?: string) {
  let { provider, model, reasoningEffort } = args
  if (provider === undefined && model === undefined) {
    if (reasoningEffort === undefined) return
    const current = ctx.get('agentDefaultModel')?.currentSelection?.()
    check(current, 'model_unavailable')
    provider = current.provider
    model = current.model
  } else if (provider === undefined) {
    provider = await modelProvider(ctx, field(model, 512), preferredProvider)
  }
  const route = {
    provider: field(provider, 512), model: field(model, 512),
    ...(reasoningEffort !== undefined && { reasoningEffort: field(reasoningEffort) }),
  }
  const llm = ctx.get('llm')
  try {
    check(await llm.isModelInCatalog(route.provider, route.model), 'model_unavailable')
    // Validate like DSH's picker. Let the adapter apply any defaults at request time.
    await llm.resolveCallConfig({ ...route }, signal)
  } catch (error: any) {
    throw Error(error?.code === 'UNSUPPORTED_REASONING_EFFORT' ? 'unsupported_reasoning_effort' : 'model_unavailable')
  }
  return route
}

// sessionController.selectModel also changes the desktop default.
export function selectExecution(target: Agent, route: ModelRoute) {
  check(target.model?.select, 'model_unavailable')
  target.model.select(route)
  const selected = target.model.current()
  check(selected?.provider === route.provider && selected.model === route.model &&
    selected.reasoningEffort === route.reasoningEffort, 'model_unavailable')
}
