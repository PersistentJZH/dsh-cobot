import { createRequire } from 'node:module'
const sideRequests = new Map([
  ['cobot-extract', 'extract'],
  ['cobot-organize', 'organize'],
  ['cobot-clean', 'clean'],
])
const queryTools = new Map([
  ['conversation_search', 'searchCalled'],
  ['memory_search', 'searchCalled'],
  ['memory_read', 'readCalled'],
])
const finishKinds = new Set(['stop', 'tool-calls', 'max-tokens', 'error', 'aborted', 'content-filter'])
const count = (value) => Number.isSafeInteger(value) && value >= 0
const textOf = (message) =>
  (message.content ?? [])
    .filter((block) => block.type === 'text')
    .map((block) => block.text)
    .join('\n')

function usageOf(value) {
  if (!value || !count(value.inputTokens) || !count(value.outputTokens)) return null
  const cacheReadTokens = value.cacheReadTokens ?? 0
  const cacheWriteTokens = value.cacheWriteTokens ?? 0
  if (!count(cacheReadTokens) || !count(cacheWriteTokens)) return null
  // DSH normalized input excludes both cache fields. Output already includes reasoning.
  const cacheMissTokens = value.inputTokens + cacheWriteTokens
  const inputTokens = cacheMissTokens + cacheReadTokens
  const totalTokens = inputTokens + value.outputTokens
  if (!totalTokens || (value.totalTokens != null && value.totalTokens !== totalTokens)) return null
  return {
    inputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    cacheMissTokens,
    outputTokens: value.outputTokens,
    reasoningTokens: count(value.reasoningTokens) ? value.reasoningTokens : null,
  }
}

// Optional synthetic markers stay local. Inspect only delivered memory text,
// excluding the question, answer options, tool arguments and source locators.
export function exposure(request, targets, toolCalls, markers) {
  let indexBody = false,
    hint = false,
    lookupBody = false,
    writtenFileRead = false
  const evidence = {}
  for (const name of Object.keys(markers ?? {})) evidence[name] = { index: false, lookup: false }
  function body(text, source) {
    if (typeof text !== 'string' || !text.trim()) return
    if (source === 'index') indexBody = true
    else lookupBody = true
    for (const name of Object.keys(evidence)) evidence[name][source] ||= text.includes(markers[name])
  }
  for (const message of request.messages) {
    if (message.source?.kind === 'cobot-memory-context') {
      let sections
      try {
        sections = JSON.parse(textOf(message).split('\n').at(-1))
      } catch {
        continue
      }
      if (!Array.isArray(sections)) continue
      for (const section of sections) {
        body(section.summary, 'index')
        for (const note of section.pendingNotes ?? []) body(note, 'index')
        hint ||= !!section.recent?.length
      }
    } else if (message.role === 'tool' && !message.isError) {
      const name = toolCalls?.get(message.toolCallId)
      if (!queryTools.has(name)) continue
      let result
      try {
        result = JSON.parse(textOf(message))
      } catch {
        continue
      }
      if (name === 'memory_read') {
        body(result.content, 'lookup')
        if (targets?.has(result.path) && result.content) writtenFileRead = true
      } else if (Array.isArray(result.records)) {
        for (const record of result.records) {
          hint = true
          if (name === 'memory_search') body(record.excerpt, 'lookup')
          if (name === 'conversation_search')
            for (const passage of record.passages ?? []) body(passage.text, 'lookup')
        }
      }
    }
  }
  return { indexBody, hint, lookupBody, writtenFileRead, ...(markers && { evidence }) }
}

export function writeState(files, session) {
  if (!files) return []
  return files.scopes().flatMap((scope) =>
    files
      .view(scope)
      .entries.filter((entry) => entry.source.sessionId === session)
      .map(({ path, kind }) => ({ path, kind, scope: scope === 'global' ? 'global' : 'project' }))
  )
}

// One observer per isolated question/arm. Export counts and booleans only, never prompts,
// tool arguments, raw provider responses, credentials, or local paths.
export function observeUsage(ctx, markers) {
  const hostRequire = createRequire(ctx.get('profileContext').installAnchor)
  const { isAgentLoopRequest } = hostRequire('@deepseek-ai/dsh-llm')
  const calls = [],
    targets = new Set(),
    toolsBySession = new Map()
  const trace = {
    requests: 0,
    firstRequestBody: false,
    indexBodyDelivered: false,
    bodyDelivered: false,
    lookupBodyDelivered: false,
    writtenFileRead: false,
    hintDelivered: false,
    searchCalled: false,
    readCalled: false,
  }
  if (markers) {
    trace.evidence = {}
    for (const name of Object.keys(markers))
      trace.evidence[name] = { firstRequest: false, index: false, lookup: false }
  }
  let phase = 'write'
  ctx.on('session/event', (session, event) => {
    if (phase !== 'query' || event.type !== 'tool/call' || !queryTools.has(event.data.name)) return
    let toolCalls = toolsBySession.get(session.id)
    if (!toolCalls) toolsBySession.set(session.id, (toolCalls = new Map()))
    toolCalls.set(event.data.callId, event.data.name)
    trace[queryTools.get(event.data.name)] = true
  })
  ctx.on('llm/stream', (request, next) => {
    const agent = isAgentLoopRequest(request)
    const kind = agent ? 'agent' : (sideRequests.get(request.messages[0]?.source?.kind) ?? 'auxiliary')
    const call = { phase, kind, startedAt: new Date().toISOString(), finish: 'pending', usage: null, complete: false }
    calls.push(call)
    if (phase === 'query' && agent) {
      const { indexBody, hint, lookupBody, writtenFileRead, evidence } = exposure(
        request, targets, toolsBySession.get(request.sessionId), markers
      )
      const body = indexBody || lookupBody
      if (!trace.requests) trace.firstRequestBody = body
      for (const [name, match] of Object.entries(evidence ?? {})) {
        const observed = trace.evidence[name]
        if (!trace.requests) observed.firstRequest = match.index || match.lookup
        observed.index ||= match.index
        observed.lookup ||= match.lookup
      }
      trace.requests++
      trace.indexBodyDelivered ||= indexBody
      trace.lookupBodyDelivered ||= lookupBody
      trace.writtenFileRead ||= writtenFileRead
      trace.bodyDelivered ||= body
      trace.hintDelivered ||= hint
    }
    return (async function* () {
      try {
        for await (const chunk of next()) {
          if (chunk.type === 'usage') call.usage = usageOf(chunk.usage)
          if (chunk.type === 'finish') {
            call.finish = finishKinds.has(chunk.reason?.kind) ? chunk.reason.kind : 'other'
            call.complete = call.usage !== null
          }
          yield chunk
        }
      } finally {
        if (call.finish === 'pending') call.finish = 'interrupted'
      }
    })()
  })
  return {
    setPhase(nextPhase) {
      if (nextPhase !== 'write' && nextPhase !== 'query') throw Error('Unknown PrefEval phase')
      phase = nextPhase
    },
    setTargets(refs) {
      targets.clear()
      for (const ref of refs) targets.add(ref.path)
    },
    snapshot() {
      return structuredClone({ calls, trace })
    },
  }
}
