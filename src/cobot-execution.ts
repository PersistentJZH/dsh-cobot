import { check, field } from './cobot-ledger.ts'
import type { ImageBlock } from './cobot-images.ts'
import type { Agent, Host } from './host.ts'
import type { ModelRoute } from './model.ts'

export const executionFields = {
  provider: { type: 'string', description: 'Provider ID for the selected project model.' },
  model: { type: 'string', description: 'Use an available model ID with its provider. Omit both to inherit DSH defaults.' },
  reasoningEffort: { type: 'string', description: 'Use a supported effort ID or omit for the model default. Honor user preferences. ' +
    'Use the lightest effort that can reliably do the work. Spend more on real uncertainty or costly mistakes.' },
  team: { type: 'boolean', description: 'Enable or disable DSH team collaboration for this new session only. Enable only on a direct user assignment with teamAvailable, never on a snapshot.' },
}

export const coordinationGuide = [
  'Compare the evidence with the owner’s goal, including delivery and required checks. Advance concrete gaps as soon as their prerequisites are ready. Reuse verified results. Stop when the goal is met.',
  'Respect the requested checkout. Prefer the original directory for ordinary edits. If sourceBusy, coordinate timing or isolate independent work in a worktree. Worktrees start from committed code.',
  'A local commit in a separate checkout is still separate. If delivery needs the original branch, arrange verification and ask for the necessary owner decision in ordinary language. Only report a merge with evidence.',
  'Ask a focused question only when the owner needs to decide. Do not present a fixed menu or ask the owner to orchestrate sessions.',
].join(' ')

export const executionGuide = [
  coordinationGuide,
  'Keep related work together. Split or enable team when independent progress justifies the coordination.',
  'Use known workspaces and models directly. Look up missing options as needed. Check supportsImages for screenshots.',
  'Prefer the current provider unless the owner requests otherwise. Providers may bill separately.',
].join(' ')

export const requestFields = {
  brief: { type: 'string', description: 'For delegate or continue, omit brief, includeRequest and includeImages to forward a self-contained owner request and its images unchanged. ' +
    'Otherwise send only relevant context, constraints and the outcome needed. Only selected content is sent. Leave implementation and checks to the project.' },
  includeRequest: { type: 'boolean', description: 'Include the current owner’s original text on delegate or continue.' },
  includeImages: { type: 'boolean', description: 'Include the current owner’s attached images independently of the text.' },
}

// Only the caller has access to the current owner message. Tool arguments
// can select it, never supply an attachment or point to another message.
export type OwnerRequest = { text: string; images?: ImageBlock[] }
export function selectOwnerRequest(args: Record<string, unknown>, current?: OwnerRequest): OwnerRequest | undefined {
  const { brief, includeRequest, includeImages } = args
  check(includeRequest === undefined || typeof includeRequest === 'boolean', 'invalid_input')
  check(includeImages === undefined || typeof includeImages === 'boolean', 'invalid_input')
  // A bare delegation keeps the original message. Explicit choices opt in separately.
  const whole = brief === undefined && includeRequest === undefined && includeImages === undefined
  if (!whole && !includeRequest && !includeImages) {
    check(brief !== undefined, 'scoped_brief_required')
    return
  }
  check(current, 'scoped_brief_required')
  check(!includeImages || current.images?.length, 'image_unavailable')
  const text = whole || includeRequest ? current.text : ''
  const images = whole || includeImages ? current.images : undefined
  check(text || images?.length || brief !== undefined, 'scoped_brief_required')
  return { text, images }
}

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
export async function executionModel(ctx: Host, { provider, model }: ModelRoute, signal?: AbortSignal) {
  try {
    const info = await ctx.get('llm').resolveModelInfo?.(provider, model, signal)
    const efforts: { id: string }[] | undefined = info?.reasoning?.efforts
    return { provider, model, ...(efforts?.length && { reasoningEfforts: efforts.map(e => e.id) }),
      ...(info?.inputModalities && { supportsImages: info.inputModalities.includes('image') }) }
  } catch {
    // A stale model should not hide the rest of this provider's catalog.
    return undefined
  }
}

export async function executionModels(ctx: Host, signal?: AbortSignal, page?: Catalog) {
  const models = page ?? await listModels(ctx)
  const choices = await Promise.all(models.map(async route => {
    const info = await executionModel(ctx, route, signal)
    return info && { ...route, ...info }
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
