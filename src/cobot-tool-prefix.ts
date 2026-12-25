import type { Agent } from './host.ts'

// DSH captures the tool list before agent/pre-step and orders it itself.
// Hide inherited tools that CoBot's execution guard would reject before that
// first capture, including after a cold restore. Never cache declarations:
// connectors, web search and memory still follow their live providers.
export function cobotToolPrefix(allowed: ReadonlySet<string>) {
  const masks = new Map<Agent, { names: Set<string>; dispose: () => void }>()

  function prepare(agent: Agent) {
    const tools = agent.ctx?.tools
    if (!tools?.restrict || !tools.getAll) return
    const prior = masks.get(agent)
    const names = new Set(prior?.names)
    for (const tool of tools.getAll(agent)) {
      // DSH reserves run_code for its PTC root and rejects it in filters.
      // CoBot selects a native root and independently guards every execution.
      if (tool.name !== 'run_code' && !allowed.has(tool.name)) names.add(tool.name)
    }
    if (names.size === (prior?.names.size ?? 0)) return
    // getAll excludes already masked tools. Preserve those names when a
    // plugin loads later, and install the union before lifting the old mask.
    const dispose = tools.restrict({ deny: [...names] })
    masks.set(agent, { names, dispose })
    prior?.dispose()
  }

  function release(agent: Agent) {
    const prior = masks.get(agent)
    masks.delete(agent)
    prior?.dispose()
  }

  function close() {
    for (const agent of masks.keys()) release(agent)
  }

  return { prepare, release, close }
}
