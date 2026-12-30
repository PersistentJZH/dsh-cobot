import { connectorOrigin } from './cobot-ledger.ts'
import { exposed, human, sourceRef } from './conversation-search.ts'
import { overlaps } from './files.ts'
import { workspaceRegistry, messageText, registerConditionalTool, type Agent, type Execution } from './host.ts'
import { skillRequest } from './learned-skills.ts'
import { unmarkedSummary } from './material.ts'
import { redact } from './redact.ts'
import type { ProjectMemory } from './service.ts'

const string = { type: 'string' }
const number = { type: 'integer', minimum: 0 }
const scope = { type: 'string', enum: ['project', 'global'] }
const workspace = { type: 'string', description: 'CoBot only. Currently granted workspace ID.' }
type Args = Record<string, unknown>

function input(value: unknown, max = 2048) {
  if (typeof value !== 'string' || !value.trim() || value.length > max) throw Error('invalid_input')
  return value.trim()
}
function position(value: unknown) {
  if (typeof value !== 'number' || value < 0 || !Number.isSafeInteger(value)) throw Error('invalid_input')
  return value
}

export function noteBody(action: unknown, text: string) {
  return (action === 'correct' ? 'Correction: ' : '') + redact(text.trim())
}

async function note(
  memory: ProjectMemory,
  agent: Agent,
  project: string,
  target: string,
  args: Args,
  track: () => void
) {
  if (!memory.writable(agent.session)) throw Error('read_only')
  const events = agent.session.snapshotEvents()
  const start = events.findLastIndex((e) => e.type === 'turn/start' || e.type === 'turn/end')
  const turn = events.slice(start)
  const request = turn.findLast(human)
  if (turn[0]?.type !== 'turn/start' || !request) throw Error('direct_user_required')
  const { source, route } = memory.history.provenance(agent.id, turn)
  const mixed = (start: number) =>
    source.cobot &&
    memory.cobot!.origins(agent.id, start, source.end).some((root) => connectorOrigin(root) || memory.project(root)?.id !== project)
  if (args.action === 'private' || args.action === 'forget') {
    const range = { sessionId: agent.id, start: source.start, end: Number.MAX_SAFE_INTEGER, openAt: source.start }
    const count = position(args.previousTurns ?? 0)
    if (count) {
      const earlier = events.filter((e) => e.type === 'turn/start').at(-1 - count)
      if (
        !earlier ||
        earlier.seq < agent.session.inheritedEventCount ||
        events.some((e) => e.seq >= earlier.seq && e.type === 'workspace-root/change')
      )
        throw Error('invalid_range')
      if (mixed(earlier.seq)) throw Error('mixed_sources')
      range.start = earlier.seq
    }
    const forget = args.action === 'forget'
    const description = forget && args.description !== undefined ? redact(input(args.description, 512)) : undefined
    const coverage = () => ({
      scopes: [...new Set(['global', project])].map(id => ({
        scope: id === 'global' ? 'global' : 'project',
        state: memory.files.pending(id) ? 'blocked_pending'
          : memory.pipeline.jobs.status(id).some(j => j.kind === 'organize') ||
            memory.pipeline.jobs.working(id).includes('organize') ? 'rebuild_pending' : 'complete',
      })),
      otherProjects: 'matching_source_ranges_blocked_only',
      hostHistory: 'unchanged',
    })
    let timer: NodeJS.Timeout | undefined
    try {
      // Blocking is synchronous. A slow cleanup continues beyond the tool call.
      const done = memory.pipeline.forget(project, [range], forget ? [source] : [], {
        route,
        description,
        restateMissing: forget && args.restateMissing === true,
      })
      await Promise.race([
        done,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(Error('cleanup_pending')), 2000)
        }),
      ])
      return { status: forget ? 'forgotten' : 'private', coverage: coverage() }
    } catch (error) {
      if (!memory.files.pending(project) && !memory.files.pending('global')) {
        if (error instanceof Error && error.message === 'cleanup_pending')
          return { status: forget ? 'forgotten' : 'private', coverage: coverage() }
        throw error
      }
      const missing = [project, 'global'].some((scope) =>
        memory.pipeline.jobs.status(scope).some((j) => j.kind === 'clean' && j.code === 'request_unavailable')
      )
      return {
        status: 'cleanup_pending',
        coverage: coverage(),
        guidance: missing
          ? 'Ask the user to restate all missing erasure requests in the original project. Keep them blocked until then.'
          : 'Report pending cleanup and stop. Do not retry or query memory. Memory settings shows progress.',
      }
    } finally {
      clearTimeout(timer)
    }
  }
  if (args.action !== 'remember' && args.action !== 'correct') throw Error('invalid_action')
  const text = input(args.text, 4000)
  if (source.cobot) {
    if (project !== target || mixed(source.start)) throw Error('mixed_sources')
    // A later turn can paraphrase an earlier workspace read without calling any tools.
    if (exposed(memory, agent.id, events, target, source.end)) {
      if (!redact(messageText(request.data)).includes(redact(text))) throw Error('direct_quote_required')
    }
  }
  if (memory.ranges(project).some((r) => overlaps(r, source))) throw Error('source_blocked')
  memory.state.write(() => {
    track()
    const projectId = project === 'global' ? undefined : project
    const author = { ...source, origin: 'user' as const, time: request.time ?? Date.now(), project: projectId }
    memory.files.append(target, 'note', author, noteBody(args.action, text))
  })
  if (route) memory.rememberRoute(target, route)
  memory.pipeline.schedule(target)
  return { status: 'saved' }
}

// Main CoBot can still offer its assigned packaged skills without memory.
// mainSkill rechecks the trusted preset and the live selection on every call.
function bundledOnly(memory: ProjectMemory, agent: Agent) {
  const settings = memory.settings()
  return !settings.enabled && settings.cobotEnabled && memory.cobot?.isCoBot(agent.id) &&
    memory.permissions(agent) && !memory.foreignTurn.has(agent)
}

export async function invoke(memory: ProjectMemory, agent: Agent, name: string, args: Args) {
  if (name === 'memory_skill' && args.action !== 'read' && (args.path !== undefined || args.offset !== undefined))
    throw Error('invalid_input')
  const workspaceId = args.workspace === undefined ? undefined : input(args.workspace)
  const current = memory.scope(agent, workspaceId)
  if (!current && name === 'memory_skill' && (args.action === 'list' || args.action === 'read') &&
    args.scope === undefined && bundledOnly(memory, agent) &&
    (!workspaceId || memory.settings().workspaces.includes(workspaceId)))
    return skillRequest(memory, agent, undefined, args, () => {})
  if (!current) throw Error('unavailable')
  const target = args.scope === 'global' ? 'global' : current
  if (
    (args.scope === 'project' && target === 'global') ||
    (args.scope !== undefined && !scope.enum.includes(String(args.scope)))
  )
    throw Error('invalid_scope')
  // Checking a grant or missing a lookup must not assign the turn to a project.
  const track = () => {
    if (!workspaceId || target === 'global') return
    const root = workspaceRegistry(memory.ctx)?.get(workspaceId)?.path
    if (!root || !memory.cobot) throw Error('access_changed')
    memory.cobot.track(agent, root)
  }
  if (name === 'memory_note') return note(memory, agent, current, target, args, track)
  if (name === 'memory_skill') {
    if (current !== target) throw Error('invalid_scope')
    return skillRequest(memory, agent, current, args, track)
  }
  const offset = position(args.offset ?? 0)
  const query = args.query === undefined ? '' : input(args.query)
  if (name === 'conversation_search') {
    if (memory.files.pending(target)) throw Error('cleanup_pending')
    if (args.userOnly !== undefined && typeof args.userOnly !== 'boolean') throw Error('invalid_input')
    const result = await memory.history.search(
      target,
      query,
      args.sessionRef === undefined ? undefined : input(args.sessionRef),
      offset,
      agent.id,
      args.userOnly,
      args.eventSeq === undefined ? undefined : position(args.eventSeq),
      args.eventVersion === undefined ? undefined : input(args.eventVersion)
    )
    if (memory.scope(agent, workspaceId) !== current) throw Error('access_changed')
    if (result.records.length) track()
    return result
  }
  return memory.readMemory(allowed => {
    if (name === 'memory_read') {
      const path = input(args.path)
      const view = path === 'SUMMARY.md' ? memory.files.context(target, allowed, true) : undefined
      const entry = view ? undefined : memory.files.read(target, path, true)
      const body = view ? unmarkedSummary(view.summary) : entry?.body
      if (body === undefined) return { status: 'not_found' }
      const text = redact(body)
      const sourceOffset = position(args.sourceOffset ?? 0)
      const locators = view?.summary && offset === 0 ? Object.entries(view.sources ?? {})
        .filter(([path, s]) => path.startsWith('sessions/') && (!s.cobot || s.sessionId === agent.id) && !view.isHeartbeat?.(path))
        .sort(([, a], [, b]) => b.time - a.time) : []
      const sources = locators.slice(sourceOffset, sourceOffset + 8)
        .map(([, s]) => ({ sourceRef: sourceRef(target, s), at: s.time }))
      if (offset < text.length) {
        track()
        memory.trackSources?.(agent.id, target, entry ? [entry.source] : [], false, false,
          view ? Object.values(view.sources ?? {}) : undefined)
      }
      return {
        path,
        ...(sources.length && { sources }),
        ...(sourceOffset + 8 < locators.length && { nextSourceOffset: sourceOffset + 8 }),
        ...(entry?.kind === 'session' && (!entry.source.cobot || entry.source.sessionId === agent.id)
          && { sourceRef: sourceRef(target, entry.source) }),
        content: sourceOffset ? '' : text.slice(offset, offset + 24000),
        nextOffset: text.length > offset + 24000 ? offset + 24000 : undefined,
      }
    }
    if (name !== 'memory_search') throw Error('invalid_tool')
    const matches = memory.files.search(target, query, offset, allowed)
    const page = matches.slice(0, 12)
    if (page.length) {
      track()
      const published = page.find(e => e.kind === 'summary')
      memory.trackSources?.(agent.id, target, page.flatMap(e => e.kind === 'summary' ? [] : [e.source]),
        false, false, published?.sources)
    }
    return {
      records: page.map(hit => ({
        path: hit.path,
        ...(hit.kind === 'session' && (!hit.source.cobot || hit.source.sessionId === agent.id)
          && { sourceRef: sourceRef(target, hit.source) }),
        time: hit.time,
        excerpt: hit.excerpt,
      })),
      nextOffset: matches.length > 12 ? offset + 12 : undefined,
    }
  })
}

export function registerMemoryTools(memory: ProjectMemory) {
  function tool(name: string, description: string, properties: object, required: string[] = []) {
    registerConditionalTool(
      memory.ctx,
      {
        name,
        description,
        parameters: {
          type: 'object',
          properties: { ...(name !== 'memory_skill' && { scope }), workspace, ...properties },
          required,
          additionalProperties: false,
        },
        output: {
          schema: { type: 'string' },
          render: (_args: unknown, value: string) => [{ type: 'text', text: value }],
        },
        async execute(args: Args, exec: Execution) {
          try {
            exec.signal?.throwIfAborted()
            if (!exec.agent) throw Error('unavailable')
            return JSON.stringify(await invoke(memory, exec.agent, name, args))
          } catch (error) {
            const status = error instanceof Error && /^[a-z_]+$/.test(error.message) ? error.message : 'unavailable'
            if (status === 'direct_quote_required')
              return JSON.stringify({
                status,
                guidance: 'Quote the current user message exactly. Keep project details in their own workspace.',
              })
            return JSON.stringify({ status })
          }
        },
      },
      (agent) => {
        try {
          if (name === 'memory_skill' && agent && bundledOnly(memory, agent)) return true
          return !!agent && !!memory.scope(agent) && (name !== 'memory_note' || memory.writable(agent.session))
        } catch {
          return false
        }
      }
    )
  }
  tool(
    'memory_read',
    'Read SUMMARY.md, a session or note by path. Page older sources via nextSourceOffset.',
    { path: string, offset: number, sourceOffset: number },
    ['path']
  )
  tool(
    'memory_search',
    'Literal search of session summaries, notes and SUMMARY.md. Omit query for recent sessions and notes.',
    { query: string, offset: number }
  )
  tool(
    'memory_note',
    'Save explicit requests and directly stated lasting identity facts. Use correct immediately when the user replaces a known standing default. Exclude temporary exceptions. Use global for personal facts and cross-project defaults, project for local rules. private (chat only) and forget (erase) cover personal and current project. Require explicit privacy intent, not code/log changes. Omit previousTurns unless the user includes earlier turns. Avoid sensitive values in description.',
    {
      action: { type: 'string', enum: ['remember', 'correct', 'private', 'forget'] },
      text: string,
      previousTurns: number,
      restateMissing: {
        type: 'boolean',
        description:
          'Only for explicit restatement of all missing erasure requests.',
      },
      description: string,
    },
    ['action']
  )
  tool(
    'memory_skill',
    'List workflows. In main CoBot, read steps and resource paths by id. Add a relative path to read text. Continue with nextOffset. When learning is on, propose a draft only on user request with kebab-case name, trigger description, Markdown steps/checks and previousTurns count. No secrets or new authority.',
    {
      action: { type: 'string', enum: ['list', 'read', 'propose'] },
      id: string, name: string, path: string, offset: number, description: string, body: string, previousTurns: number,
    },
    ['action']
  )
  tool(
    'conversation_search',
    'Read sessionRef or search literal text newest first. sourceRef also works. userOnly selects user words. Continue via nextOffset even on empty pages.',
    { sessionRef: string, eventSeq: number, eventVersion: string, query: string, userOnly: { type: 'boolean' }, offset: number }
  )
}
