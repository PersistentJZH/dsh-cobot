import { digest } from './domain.ts'
import type { Agent, Host, Message } from './host.ts'
import type { Experiments } from './cobot-context.ts'
import { learnedSkillFrame } from './learned-skills.ts'
import { tokens } from './material.ts'
import { instructions } from './prompts.ts'

export type StreamRequest = {
  messages: (Omit<Message, 'content'> & {
    content: { type: string; text?: string; id?: string; name?: string }[]
    toolCallId?: string
    isError?: boolean
  })[]
  sessionId?: string
  provider: string
  model: string
  reasoningEffort?: string
  system?: string
  tools?: { name: string }[]
  purpose?: string
  signal?: AbortSignal
}

const nonnegative = (x: unknown): x is number => Number.isSafeInteger(x) && Number(x) >= 0

// DSH input excludes both cache buckets; reasoning is already in output.
// Optional cache metadata can be absent even for an otherwise valid total.
export function report(value: Record<string, unknown> | undefined) {
  if (!value) return
  const { inputTokens: base, outputTokens: output, cacheReadTokens, cacheWriteTokens, totalTokens } = value
  const hit = cacheReadTokens ?? 0
  const write = cacheWriteTokens ?? 0
  if (![base, output, hit, write].every(nonnegative)) return
  const minimum = Number(base) + Number(write) + Number(hit) + Number(output)
  const total = totalTokens ?? minimum
  if (!total || !nonnegative(total) || total < minimum) return
  const readKnown = nonnegative(cacheReadTokens), writeKnown = nonnegative(cacheWriteTokens)
  if (readKnown && writeKnown && total !== minimum) return
  // DSH adapters may omit zero buckets. An exact total proves an omitted
  // bucket is zero, but a positive residual with both missing has no split.
  const input = total - Number(output)
  const known = totalTokens != null ? readKnown || writeKnown || total === minimum : readKnown && writeKnown
  const read = readKnown ? cacheReadTokens : total - minimum
  return {
    input, output: Number(output), reports: 1, cacheReports: Number(known),
    hit: known ? read : 0, miss: known ? input - read : 0,
  }
}

const tools = new Set(['memory_read', 'memory_search', 'memory_note', 'conversation_search'])
type Region = 'system' | 'tools' | 'memory' | 'retrieval' | 'checkpoint' | 'history' | 'skill'
type Part = { region: Region; key: string; size: number }
type Prefix = { at: number; route: string; parts: Part[] }

// Only the rows actually sent to the model count. Shared catalog instructions
// and other providers' rows are outside the learned skills estimate.
function catalogTokens(text: string, entries: NonNullable<Message['source']>['entries']) {
  if (!Array.isArray(entries) || !text.includes('cobot-learned-')) return 0
  const names = new Set(entries.map(entry => entry?.name))
  let total = 0
  for (const line of text.split('\n')) {
    const name = /^- `(cobot-learned-[a-z0-9-]+)`: /.exec(line)?.[1]
    if (name && names.delete(name)) total += tokens(line + '\n')
  }
  return total
}

type Policy = {
  thresholdRatio?: number
  headroomTokens?: number
  retainTail?: boolean
  retainTokens?: number
  retainRatio?: number
}
type Engine = {
  config?: Policy & {
    auto?: boolean
    modelPolicies?: (Policy & { provider: string; model: string })[]
  }
}

// Read the agent's live, isolated engine rather than assuming a newly
// configured preset has already replaced the one attached to a hot session.
function compression(host: Host, agent: Agent, request: StreamRequest) {
  try {
    // DSH isolates preset services. A root lookup can return a different
    // engine, and presetForSession only reports the id, not its revision.
    const presets = host.get('agentPresets')
    const ctx = agent.ctx as { compaction?: Engine; get?(name: string): Engine | undefined } | undefined
    const engine: Engine | undefined = presets?.serviceFor
      ? presets.serviceFor(agent, 'compaction')
      : ctx?.get?.('compaction') ?? ctx?.compaction
    const rules = engine?.config
    if (rules?.auto === false) return 'disabled'
    if (!rules?.auto || !Array.isArray(rules.modelPolicies)) return 'unconfirmed'
    const policy = rules.modelPolicies.find(p => p.provider === request.provider && p.model === request.model)
    const ratio = policy?.thresholdRatio ?? rules.thresholdRatio
    const retention = policy?.retainTokens !== undefined || policy?.retainRatio !== undefined ? policy : rules
    const headroom = policy?.headroomTokens ?? rules.headroomTokens
    const retainTail = policy?.retainTail ?? rules.retainTail
    // DSH 0.4 changed the trigger and headroom together. Match each pair
    // exactly so a partial route override stays unconfirmed.
    if (retention.retainRatio === 0.16 && retention.retainTokens === undefined) {
      if (ratio === 0.9 && headroom === 32768 && retainTail !== true) return 'default'
      if (ratio === 0.8 && headroom === 65536 && retainTail === undefined) return 'default'
    }
    if (headroom !== 65536) return 'unconfirmed'
    if (policy) {
      if (ratio === 256000 / 1048576 && retention.retainTokens === 48000) return 'conservative'
      if (ratio === 128000 / 1048576 && retention.retainTokens === 32000) return 'balanced'
      if (ratio === 5 / 64 && retention.retainRatio === 0.03 && retention.retainTokens === undefined) return 'early'
    }
  } catch {
    // An old or unavailable compaction service has no trustworthy policy.
  }
  return 'unconfirmed'
}

export function policyOf(host: Host, agent: Agent, request: StreamRequest, settings: Experiments) {
  const mode = settings.compression
  const requested = mode === 'early' || mode === 'balanced' || mode === 'conservative' ? mode : 'default'
  let references = settings.references === true ? 'enabled' : 'off'
  let prune = settings.prune === true ? 'enabled' : 'off'
  for (const message of request.messages) {
    if (message.role !== 'tool' || !message.toolCallId || message.isError) continue
    const text = message.content.length === 1 && message.content[0].text
    if (!text || !text.startsWith('{') || !text.includes('"version"') ||
      (!text.includes('"sameAsCall"') && !text.includes('"omitted"'))) continue
    try {
      const result = JSON.parse(text)
      if (typeof result?.version !== 'string' || !/^[a-f0-9]{64}$/.test(result.version)) continue
      if (typeof result.sameAsCall === 'string' && result.sameAsCall) references = 'visible'
      if (result.omitted === true && typeof result.conversation_search?.sessionRef === 'string' &&
        nonnegative(result.conversation_search.eventSeq)) prune = 'visible'
    } catch { /* Ordinary tool output. */ }
  }
  return { requested, compression: compression(host, agent, request), references, prune }
}

// Compare host-visible blocks, not the provider's private tokenizer or serialized
// prefix. Only lengths and section names reach disk. Never hold message text.
export function measure(request: StreamRequest, previous: Prefix | undefined, at: number) {
  const parts: Part[] = []
  const route = digest(JSON.stringify([request.provider, request.model, request.reasoningEffort]))
  const estimates = { prompt: 0, context: 0, retrieval: 0 }
  const skills = { skillCatalog: 0, skillBody: 0, skillTools: 0 }
  const append = (region: Region, text: string) => {
    const size = tokens(text)
    parts.push({ region, key: digest(text), size })
    return size
  }
  const system = (text: string) => {
    append('system', text)
    if (text.includes(instructions)) estimates.prompt += tokens(instructions)
  }
  if (request.system) system(request.system)
  const pending = new Map<string, string>()
  for (const tool of request.tools ?? []) {
    const size = append('tools', JSON.stringify(tool))
    if (tools.has(tool.name)) estimates.prompt += size
    if (tool.name === 'memory_skill') skills.skillTools += size
  }
  for (const message of request.messages) {
    const origin = message.source?.kind
    const call = message.toolCallId ?? message.source?.callId
    const lookup = message.role === 'tool' && call && pending.get(call)
    if (message.role === 'tool' && call) pending.delete(call)
    for (const block of message.content) {
      const text = block.type === 'text' ? block.text ?? '' : JSON.stringify(block)
      if (message.role === 'system' || origin === 'system-prompt') system(text)
      else if (origin === 'cobot-memory-context') estimates.context += append('memory', text)
      else if (lookup === 'memory_skill') skills.skillTools += append('skill', text)
      else if (lookup && tools.has(lookup)) estimates.retrieval += append('retrieval', text)
      else if (origin === 'skill-catalog' && message.role === 'user') {
        skills.skillCatalog += catalogTokens(text, message.source?.entries)
        append('skill', text)
      } else if ((lookup === 'skill' && !message.isError || origin === 'skill-invocation' && message.role === 'user')
        && learnedSkillFrame(text)) skills.skillBody += append('skill', text)
      else append(origin === 'compact-checkpoint' ? 'checkpoint' : 'history', text)
      if (message.role === 'assistant' && block.type === 'tool-call' && block.id) {
        pending.delete(block.id)
        if (block.name && (tools.has(block.name) || block.name === 'memory_skill' || block.name === 'skill'))
          pending.set(block.id, block.name)
      }
    }
  }
  const current = { at, route, parts }
  let change: string = 'first'
  let prefixTokens = 0
  if (previous && previous.route !== route) change = 'route'
  else if (previous) {
    let i = 0
    while (i < parts.length && parts[i].key === previous.parts[i]?.key && parts[i].region === previous.parts[i].region) {
      prefixTokens += parts[i++].size
    }
    if (i === previous.parts.length) change = i === parts.length ? 'unchanged' : 'append'
    else change = parts[i]?.region ?? previous.parts[i].region
  }
  return {
    current, change, prefixTokens, estimates, skills,
    intervalMs: previous ? Math.max(0, at - previous.at) : 0,
  }
}
