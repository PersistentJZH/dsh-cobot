import { exposed, human } from './conversation-search.ts'
import { digest, inside } from './domain.ts'
import type { Agent, Host, Message } from './host.ts'
import { workspaceRegistry } from './host.ts'
import { tokens } from './material.ts'
import { bounded } from './redact.ts'
import type { ProjectMemory } from './service.ts'
import type { SkillText } from './skill-store.ts'

export const learnedProvider = 'dsh-cobot-learned'
const prefix = 'cobot-learned-'

// Both the native skill tool and an explicit /name invocation use this
// envelope. Never attribute a same-name project override to our provider.
export function learnedSkillFrame(text: string) {
  const match = /^<skill_content name="(cobot-learned-[a-z0-9]+(?:-[a-z0-9]+)*)">\n<skill_resources>\n/.exec(text)
  if (!match || !text.startsWith('Resources for this skill are managed by provider "' + learnedProvider + '".', match[0].length))
    return
  const start = '\n<skill_instructions>\n'
  const end = '\n</skill_instructions>\n</skill_content>'
  const offset = text.indexOf(start)
  if (offset >= 0 && text.endsWith(end)) return { name: match[1], body: text.slice(offset + start.length, -end.length) }
}

export function skillText(input: Record<string, unknown>): SkillText {
  const { name, description, body } = input
  if (typeof name !== 'string' || typeof description !== 'string' || typeof body !== 'string')
    throw Error('invalid_input')
  return {
    name: name.startsWith(prefix) ? name : prefix + name,
    description, body,
  }
}

// A user asks the current model to draft the procedure it just followed.
// Approval and promotion to a personal skill are owner UI operations only.
export function skillRequest(memory: ProjectMemory, agent: Agent, project: string, args: Record<string, unknown>,
  track: () => void) {
  if (!memory.settings().skillsEnabled || !memory.active(project) || memory.foreignTurn.has(agent)) throw Error('unavailable')
  const events = agent.session.snapshotEvents()
  const start = events.findLastIndex(e => e.type === 'turn/start' || e.type === 'turn/end')
  const turn = events.slice(start)
  const user = turn.findLast(human)
  if (turn[0]?.type !== 'turn/start' || !user || turn.some(e => e.data.source?.principal !== undefined))
    throw Error('direct_user_required')
  if (args.action === 'list') {
    return memory.readMemory(() => {
      const catalog = visible(memory, project).filter(row => row.summary.invocation.modelInvocable)
      const records = catalog.map(({ scope, active, summary }) => {
        memory.trackSkills?.(agent.id, scope, active.sources)
        return { name: summary.name, description: summary.description }
      })
      if (catalog.some(row => row.scope === project)) track()
      return { records }
    })
  }
  if (args.action !== 'propose') throw Error('invalid_action')
  if (!memory.writable(agent.session)) throw Error('read_only')
  const { source } = memory.history.provenance(agent.id, turn)
  if (source.cobot && exposed(memory, agent.id, events, project, source.end)) throw Error('mixed_sources')
  const previous = events.slice(0, start).filter(e => e.type === 'turn/start')
  const count = args.previousTurns ?? Math.min(previous.length, 1)
  if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0 || count > previous.length)
    throw Error('invalid_range')
  // Include source turns, so forgetting the procedure also removes its derivative.
  const first = count ? previous.at(-count)!.seq : source.start
  if (first < agent.session.inheritedEventCount || events.some(e => e.seq >= first &&
    (e.type === 'workspace-root/change' || e.data.source?.principal !== undefined))) throw Error('invalid_range')
  const text = skillText(args)
  track()
  memory.skills.propose(project, text, {
    ...source, start: first, time: user.time ?? Date.now(), origin: 'user',
    ...(project !== 'global' && { project }),
  }, false)
  return { status: 'draft', name: text.name, review: 'CoBot → Skills' }
}

type Lookup = { cwd?: string; host?: string; signal?: AbortSignal; scope?: Agent }

function catalog(memory: ProjectMemory, lookup: Lookup) {
  const { cwd, host, scope: reader } = lookup
  const { ctx } = memory
  if (host || !cwd || !memory.settings().skillsEnabled || !memory.active('global') ||
      inside(memory.state.directory, cwd) || lookup.signal?.aborted) return []
  const live = reader?.session ? reader : undefined
  if (live && (memory.foreignTurn.has(live) || memory.cobot?.isCoBot(live.id) ||
    ctx.workingDirectory.get(live.session) !== cwd)) return []
  const workspace = workspaceRegistry(ctx)?.list()?.find((w: { path: string }) => w.path === cwd)
  if (workspace && ctx.get('remoteAccess')?.allows({ kind: 'workspace', id: workspace.id }) === false) return []
  const project = live ? memory.scope(live) : memory.projects.boundId(cwd)
  if (!project || !memory.active(project)) return []
  return visible(memory, project, live)
}

function visible(memory: ProjectMemory, project: string, reader?: Agent) {
  // Keep the directory stable as usage changes. Manual skills stay callable by
  // slash command even when the automatic catalog budget is exhausted.
  const seen = new Set<string>()
  let budget = 500
  return [...new Set([project, 'global'])].flatMap(scope => memory.skills.list(scope, true).flatMap(item => {
    const { name, active, mode } = item
    if (!active || seen.has(name)) return []
    seen.add(name)
    if (mode === 'off') return []
    const description = bounded(active.description.replace(/\s+/g, ' '), 48).trim()
    const size = tokens(name + description) + 3
    const modelInvocable = mode === 'auto' && size <= budget
    if (modelInvocable) budget -= size
    const summary = { name, description, source: 'cobot', provider: learnedProvider,
      invocation: { modelInvocable, userInvocable: true } }
    return [{ scope, active, summary, reader }]
  }))
}

// Skill descriptions also become part of the session. Register their sources
// only on delivery, never while the owner is browsing a list of slash commands.
export async function trackSkillCatalog(memory: ProjectMemory, agent: Agent, messages: Message[]) {
  const entries = messages.findLast(m => m.source?.kind === 'skill-catalog')?.source?.entries
    ?.filter(e => e.name.startsWith(prefix))
  if (!entries?.length) return
  const cwd = memory.ctx.workingDirectory.get(agent.session)
  // A native export or higher-priority provider may use the very same name.
  const registry = memory.ctx.get('skills')
  const winners: { name: string; provider: string }[] | undefined =
    await registry?.list?.({ cwd, scope: agent })
  const available = catalog(memory, { cwd, scope: agent })
  for (const { name, description } of entries) {
    if (winners?.some(s => s.name === name && s.provider !== learnedProvider)) continue
    const row = available.find(r => r.summary.name === name)
    if (!winners && !row) continue
    // DSH may shorten descriptions according to its catalogDescriptionMaxLength.
    const matches = row && (row.summary.description === description ||
      (description.endsWith('...') && row.summary.description.startsWith(description.slice(0, -3))))
    if (!matches || !row.summary.invocation.modelInvocable) {
      memory.skills.changed?.()
      throw Error('access_changed')
    }
    memory.trackSkills?.(agent.id, row.scope, row.active.sources)
  }
}

export function registerLearnedSkills(ctx: Host, memory: ProjectMemory) {
  ctx.inject(['skills'], ({ skills }) => {
    skills.registerProvider?.(({ invalidate, signal }: { invalidate(): void; signal?: AbortSignal }) => {
      memory.skills.changed = invalidate
      signal?.addEventListener('abort', () => {
        if (memory.skills.changed === invalidate) memory.skills.changed = undefined
      }, { once: true })
      return {
        name: learnedProvider,
        async list(options: Lookup) {
          return catalog(memory, options).map(({ summary, scope, active }) => ({
            ...summary, rank: 550, locator: digest(scope + JSON.stringify(active)),
          }))
        },
        async get(candidate: { name: string; locator: string }, options: Lookup) {
          // A cached candidate confers no authority and carries no body.
          return memory.state.write(() => {
            const entry = catalog(memory, options).find(row => row.summary.name === candidate.name)
            if (!entry || candidate.locator !== digest(entry.scope + JSON.stringify(entry.active))) {
              invalidate()
              return
            }
            const { scope, active, reader, summary } = entry
            if (reader) memory.trackSkills?.(reader.id, scope, active.sources)
            if (memory.writable(reader?.session)) memory.skills.used(scope, summary.name)
            return { ...summary, content: active.body }
          })
        },
      }
    })
  })
}
