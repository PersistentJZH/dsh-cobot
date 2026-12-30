import { bundledSkillDescriptions, bundledSkillId, bundledSkillNames } from './bundled-skills.ts'
import { cliHelp } from './cobot-cli.ts'
import type { connectors } from './cobot-connectors.ts'
import type { ActiveTask, CrewSkill } from './cobot-crew-chat.ts'
import type { crewProjects } from './cobot-crew-projects.ts'
import type { CrewBot, CrewStore } from './cobot-crew-store.ts'
import { check, field } from './cobot-ledger.ts'
import {
  executionCapabilities, executionFields, executionGuide, executionModel, listModels, modelProvider, requestFields, selectOwnerRequest, type OwnerRequest,
} from './cobot-execution.ts'
import { allowedModel, dispatchChoice, dispatchGuide, dispatchPolicy } from './cobot-dispatch-policy.ts'
import type { Args } from './cobot-schedule.ts'
import type { crewAutomations } from './crew-automations.ts'
import type { Source } from './files.ts'
import { memoryPage, searchExcerpt, tokens } from './material.ts'
import { chatReply, type Tool } from './model.ts'
import { bounded } from './redact.ts'
import type { PersonalContext, ProjectMemory } from './service.ts'

type Turn = {
  room: string
  bot: CrewBot
  request: OwnerRequest & { id?: number; taskId?: string; referenceSessionId?: string }
  direct: boolean
  personal?: PersonalContext
  groupDelegate?: boolean
  forwarded?: boolean
  files?: { workspace: string; path: string }[]
  onMutation?: () => void
  onSupplement?: (taskId: string) => void
  signal: AbortSignal
  validate: () => void
  report: () => Promise<void>
  access: ReturnType<ReturnType<typeof connectors>['scoped']>
  projects: ReturnType<typeof crewProjects>
  automations: ReturnType<typeof crewAutomations>
}

const string = { type: 'string' }
const flag = { type: 'boolean' }
const object = { type: 'object' }

const privateTasks = ' Use results with a task ref (defaults to selection or latest delivery), then read with project ref and offset for truncated reports. ' +
  'Use supplement with the active task ref to resume coordination after an owner decision, update or request to retry a failed report. ' +
  'For a new report, reuse existing results without repeating completed work. ' +
  'For a concrete change, use continue with continueRef or a project ref marked canContinue. ' +
  'Use review with a project ref to check merge readiness. If ready, point the owner to the attached confirmation. ' +
  'For a clear conflict resolution, continue and test in the isolated worktree. Preserve local edits.'

const delegation = ' For one self-contained assignment, delegate without a brief. Use distinct stable keys and short titles for multiple parts in the same workspace. ' +
  'For isolated worktree integration, request local commits there and set requireTests:true for required tests. ' + executionGuide

// Keep the same assignment contract in the original turn and after a receipt.
// Which workspaces can be used is determined by the caller, never the tool payload.
export const assignmentFields = { workspace: string, key: string, title: string, worktree: flag }
export function assignmentPart(args: Args, fallbackKey?: string) {
  check(args.requireTests === undefined || typeof args.requireTests === 'boolean', 'invalid_input')
  const key = field(args.key === undefined ? fallbackKey : args.key)
  return { key, brief: args.brief === undefined ? undefined : field(args.brief, 16000),
    title: args.title === undefined ? undefined : field(args.title, 128), requireTests: args.requireTests }
}

export async function executionOptions(memory: ProjectMemory, bot: CrewBot, args: Args) {
  check(args.team === undefined || typeof args.team === 'boolean', 'invalid_input')
  const policy = dispatchPolicy(memory.state, bot.id)
  let route
  if (policy) route = dispatchChoice(policy, args)
  else {
    const model = args.model === undefined ? undefined : field(args.model)
    const provider = args.provider === undefined ? model && await modelProvider(memory.ctx, model, bot.model?.provider)
      : field(args.provider)
    route = { model, provider, reasoningEffort: args.reasoningEffort === undefined ? undefined : field(args.reasoningEffort) }
  }
  // Effort IDs belong to one provider and model. An omitted route still uses DSH defaults.
  if (args.reasoningEffort === undefined && bot.model?.reasoningEffort &&
    route.provider === bot.model.provider && route.model === bot.model.model)
    route.reasoningEffort = bot.model.reasoningEffort
  return { ...route, team: args.team }
}

type Workspace = { id: string; path: string; title: string }

// Keep named destinations available across receipts. Only the current owner
// request and workspace lookups in this turn can supply implicit candidates.
function relatedTargets(text: string, rows: Workspace[], seen: Map<string, Workspace>, primary: string) {
  if (rows.length < 2) return
  const names = new Map<string, string | undefined>()
  text = text.toLowerCase()
  for (const { title, id } of rows) {
    const name = title.trim().toLowerCase()
    if (name && text.includes(name)) names.set(name, names.has(name) ? undefined : id)
  }
  // Match whole names, consuming longer titles first (e.g. 计费服务 vs 计费).
  // Han and kana can adjoin a name without separating whitespace.
  const joined = (c = '') => /[\p{L}\p{N}_/-]/u.test(c) && !/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u.test(c)
  const mentioned = new Set<string>()
  for (const name of [...names.keys()].sort((a, b) => b.length - a.length)) {
    const id = names.get(name)
    text = text.replaceAll(name, (_, start) => {
      const end = start + name.length
      if (id && !joined(text[start - 1]) && !joined(text[end]) && text[start - 1] !== '.' &&
        !(text[end] === '.' && joined(text[end + 1]))) mentioned.add(id)
      return ' '
    })
  }
  if (!mentioned.delete(primary)) return
  const related = rows.filter(({ id, title, path }) => {
    const prior = seen.get(id)
    return mentioned.has(id) && prior?.path === path && prior.title === title
  }).map(w => w.id)
  if (related.length && related.length <= 12) return related
}

type SkillChoice = {
  id: string
  name: string
  description: string
  scope: string
  workspace?: Workspace
  version: string
  bundled?: true
  onDemand?: true
  sources: Source[]
}

// Resolve the same approved choices for the owner picker and the current speaker.
// Looking up a skill must never bind a new project.
export function crewSkills(memory: ProjectMemory, workspaces: Workspace[], ids?: string[]): SkillChoice[] {
  const selected = ids && new Set(ids)
  const rows: SkillChoice[] = []
  for (const name of bundledSkillNames) {
    const id = bundledSkillId(name)
    if (!selected || selected.has(id)) rows.push({ id, name, scope: 'bundled', bundled: true,
      description: bundledSkillDescriptions[name], version: id, sources: [] })
  }
  if (selected?.size === rows.length || !memory.active('global')) return rows
  const scopes = new Map<string, Workspace | undefined>([['global', undefined]])
  for (const workspace of workspaces) {
    const scope = memory.projects.boundId(workspace.path)
    if (scope && !scopes.has(scope)) scopes.set(scope, workspace)
  }
  for (const [scope, workspace] of scopes) {
    for (const item of memory.skills.list(scope, true)) {
      if (!item.active || item.unavailable || item.mode !== 'auto' || (selected && !selected.has(item.id))) continue
      rows.push({ scope, workspace, id: item.id, name: item.name, description: item.active.description,
        sources: item.active.sources, version: item.version,
        ...((item.active.body.length > 8000 || item.linked) && { onDemand: true }) })
    }
  }
  return rows
}

// Both chat paths recheck the live skill on every page. Only the native
// DSH provider receives the absolute source directory.
export function readCrewSkill(memory: ProjectMemory, row: SkillChoice, { path, offset }: Args = {}) {
  check(path !== undefined || offset === undefined, 'invalid_input')
  if (row.bundled) {
    check(path === undefined)
    return { body: 'Use /' + row.name + ' in an authorized local DSH workspace for this task. ' +
      'If you cannot run it there, tell the owner how to invoke the command. Do not claim execution without a result.' }
  }
  if (row.workspace) check(memory.projects.boundId(row.workspace.path) === row.scope)
  const current = memory.skills.list(row.scope, true).find(item => item.id === row.id)
  check(current?.active && !current.unavailable && current.mode === 'auto' && current.version === row.version)
  if (path !== undefined) {
    check(typeof path === 'string' && (offset === undefined || typeof offset === 'number'), 'invalid_input')
    // The index is bounded. The store resolves references in the steps
    // against the live link even when they fall outside the listing.
    check(current.linked)
    return memory.skills.readResource(row.scope, row.name, row.version, path, offset)
  }
  const resources = current.linked && memory.skills.resources(row.scope, row.name, row.version)
  memory.skills.used(row.scope, row.name)
  return { body: current.active.body, ...(resources && { resources,
    guidance: 'The resource list may be incomplete. Read text with memory_skill read for this skill and a relative path. ' +
      'Continue with offset set to nextOffset. ' +
      'To run scripts or use binary assets, invoke /' + row.name + ' in an authorized local DSH workspace.' }) }
}

// Bind the actual speaker and destination here. The model never supplies
// an owner, a recipient, an account, or a permission setting.
export function crewTools(memory: ProjectMemory, store: CrewStore, turn: Turn) {
  const { bot, room, request, direct, signal, validate, access, projects, automations } = turn
  const tools: Record<string, Tool> = {}
  let taskId: string | undefined
  let reviewed: Parameters<typeof projects.reviewProject>[2] | undefined
  let currentModel: ReturnType<typeof executionModel> | undefined
  let continueRef: ((id: string) => string | undefined) | undefined
  const activeTasks: ActiveTask[] = []
  const taskRefs = new Map<number, string>()
  let bound = false
  const origins = new Set<string>()
  const allowed = access.origins()
  const privateChat = room === bot.id
  const personal = turn.personal
  if (personal) {
    allowed.push(personal.origin)
    origins.add(personal.origin)
  }
  function tool(name: string, description: string, fields: string[], properties: Record<string, object>,
    run: (args: Args) => unknown) {
    tools[name] = { description, fields, properties, async run(args) {
      validate()
      try {
        const result = await run(args)
        validate()
        return result
      } catch (error) {
        validate()
        const reason = error instanceof Error ? error.message : ''
        // A checkout may have accepted the message before its flush failed.
        // Do not reuse that same owner turn for a different assignment.
        if (name === 'cobot_task' && reason === 'delivery_uncertain') bound = true
        return { error: /^[a-z_]+$/.test(reason) ? reason : 'unavailable' }
      }
    } }
  }

  const apps = access.enabled()
  if (apps.length) tool('cobot_connector',
    'Read-only. Available apps: ' + apps.join(', ') + '. Use operation list or app, operation and params. ' + cliHelp,
    ['operation'], { app: { type: 'string', enum: apps }, params: object }, args => {
      if (args.operation === 'list') return { apps }
      return access.read(args, signal, source => { validate(); origins.add(source) })
    })

  // A consultation is returned to the main assistant. Only expose sources
  // shared by both participants, even when a Bot has broader private access.
  const workspaces = () => projects.workspaces(bot, room === 'cobot')
  const group = !privateChat && room !== 'cobot'
  const files = turn.files ?? []
  const initial = (!group || turn.groupDelegate || files.length) && bot.access === 'work' ? workspaces() : []
  const readable = initial.filter(w => !group || files.some(f => f.workspace === w.id))
  const skills: CrewSkill[] = []
  const assigned: Pick<SkillChoice, 'id' | 'version' | 'workspace'>[] = []
  const skillScopes = new Set<string>()
  if (store.skillIds(bot.id).length) {
    // A consultation exposes no project skills. A group may use only
    // projects shared by all members and explicitly referenced in this turn.
    const choices = () => {
      const live = room === 'cobot' ? [] : workspaces().filter(w =>
        readable.some(initial => w.id === initial.id && w.path === initial.path))
      return crewSkills(memory, live, store.skillIds(bot.id))
    }
    const rows = choices()
    for (const { id, version, workspace } of rows) assigned.push({ id, version, workspace })
    // Put literal matches first, even when only part of the catalog fits.
    const query = request.text.toLowerCase()
    const words = new Set(query.match(/[a-z0-9-]+/g))
    const matches = rows.filter(({ name, description }) => {
      const trigger = description.toLowerCase()
      return words.has(name) || words.has(name.replace(/^cobot-learned-/, '')) ||
        (trigger.length >= 2 && (/^[a-z0-9-]+$/.test(trigger) ? words.has(trigger) : query.includes(trigger)))
    })
    const catalog = new Map<string, typeof rows[number]>()
    let budget = 500
    for (const row of new Set([...matches, ...rows])) {
      const name = catalog.has(row.name) ? row.name + '#' + (catalog.size + 1) : row.name
      const summary = { name, description: bounded(row.description, 48),
        ...(row.workspace && { workspace: bounded(row.workspace.title, 32) }) }
      const size = tokens(JSON.stringify(summary))
      if (size > budget) continue
      budget -= size
      catalog.set(name, row)
      skills.push(summary)
      if (!row.bundled) skillScopes.add(row.scope)
      if (row.workspace) origins.add(row.workspace.path)
    }
    if (skills.length) {
      function read(name: string, args?: Args) {
        const row = catalog.get(name)
        check(row && store.skillIds(bot.id).includes(row.id))
        const { workspace } = row
        if (workspace) check(workspaces().some(w => w.id === workspace.id && w.path === workspace.path))
        return { name, ...readCrewSkill(memory, row, args) }
      }
      // Long steps and skills with linked files load on demand even on an exact match.
      if (matches.length === 1 && !matches[0].onDemand && catalog.get(skills[0].name) === matches[0]) {
        const skill = read(skills[0].name)
        if ('body' in skill) skills[0].body = skill.body
      }
      tool('memory_skill', 'List skills or read steps and resource paths by exact name. Add a relative path to read text. Continue with nextOffset.',
        ['action'], { action: { type: 'string', enum: ['list', 'read'] }, name: string, path: string }, args => {
          if (args.action === 'list') {
            check(args.path === undefined && args.offset === undefined, 'invalid_input')
            const current = new Set(choices().map(item => item.version))
            return skills.flatMap(({ name, description, workspace }) =>
              current.has(catalog.get(name)!.version) ? [{ name, description, workspace }] : [])
          }
          check(args.action === 'read', 'invalid_input')
          return read(field(args.name), args)
        })
      tools.memory_skill.page = true
    }
  }
  if (initial.length) {
    const seen = new Map<string, Workspace>()
    let scopeWarning: string | undefined
    allowed.push(...readable.map(w => w.path))
    function target(id: unknown, sole?: typeof initial[number]) {
      const live = workspaces()
      if (id === undefined && sole) {
        check(live.length === 1 && live[0].id === sole.id && live[0].path === sole.path, 'workspace_unavailable')
        return live[0]
      }
      const workspace = live.find(w => w.id === id)
      check(workspace, 'workspace_unavailable')
      return workspace
    }
    if (!group || files.length) {
      tool('cobot_workspace', group ? 'Read only a file in this message’s files using its exact workspace and path. Continue with nextOffset.'
        : 'Use workspace ID and a relative path to read a file or directory (. for root). Continue with nextOffset.',
        ['workspace', 'path'], {}, args => {
          const workspace = target(args.workspace)
          if (group) check(files.some(f => f.workspace === args.workspace && f.path === args.path), 'file_unavailable')
          return projects.read(args, path => { seen.set(workspace.id, workspace); origins.add(path) }, bot)
        })
      tools.cobot_workspace.page = true
    }
    if (!group || turn.groupDelegate) {
      const selected = direct && privateChat ? request.taskId : undefined
      const session = selected ? request.referenceSessionId : undefined
      const assignments = new Map<string, { taskId: string; requestId: number }>()
      type Row = Parameters<typeof projects.continueDelivery>[3]
      const receipts = new Map<string, { row: Row; canContinue: boolean }>()
      function offer(row: Row, canContinue: boolean) {
        const ref = 'p' + (receipts.size + 1)
        receipts.set(ref, { row, canContinue })
        return ref
      }
      function original(args: Args, workspace: string) {
        const selected = selectOwnerRequest(args, request)
        if (selected?.text) check(files.every(f => f.workspace === workspace), 'scoped_brief_required')
        return selected
      }

      // References are local to this turn. A second list/results lookup must
      // never redirect a previously offered ref to another task or checkout.
      function expose(task: NonNullable<ReturnType<typeof projects.reference>>, query?: string): ActiveTask[] {
        const { taskId, requestId, origins: sources, goal, phase, question, projects: items } = task
        if (sources.some(path => !allowed.includes(path))) return []
        for (const path of sources) origins.add(path)
        const ref = [...assignments].find(([, entry]) => entry.taskId === taskId)?.[0] ?? 't' + (assignments.size + 1)
        assignments.set(ref, { taskId, requestId })
        taskRefs.set(requestId, ref)
        const preview = items.slice(0, 4)
        if (query && items.length > preview.length) {
          const match = items.find(p => p.title?.toLowerCase().includes(query))
          if (match && !preview.includes(match)) preview[preview.length - 1] = match
        }
        const projects = preview.map(item => ({ ...item, workspaceTitle: bounded(item.workspaceTitle, 32),
          ...(item.title && { title: bounded(item.title, 48) }) }))
        const moreProjects = items.length - projects.length
        return [{ ref, goal, phase, ...(question && { question }), ...(task.reviewReason && { reviewReason: task.reviewReason }),
          projects, ...(moreProjects && { moreProjects }),
          ...(selected === taskId && { selected: true }) }]
      }
      function assignment(ref: unknown) {
        const key = ref === undefined && selected ? activeTasks[0]?.ref : field(ref)
        const task = key && assignments.get(key)
        check(task && (!selected || task.taskId === selected), 'task_unavailable')
        return task
      }
      if (direct && privateChat && request.id) {
        const resume = (id: string) => {
          const row = projects.continuation(store, bot, id, session)
          if (!row || !allowed.includes(row.path)) return
          origins.add(row.path)
          return offer(row, true)
        }
        if (selected) {
          const task = projects.reference(store, bot, selected, session)
          check(task, 'task_unavailable')
          const [target] = expose(task)
          check(target, 'task_unavailable')
          target.continueRef = resume(selected)
          activeTasks.push(target)
        } else {
          continueRef = resume
          const recent = projects.activeAssignments(store, bot, request.id)
          // Keep open questions in context even when newer work is running.
          recent.sort((a, b) => Number(b.phase === 'awaiting_user') - Number(a.phase === 'awaiting_user'))
          for (const task of recent.slice(0, 10)) {
            const [item] = expose(task)
            if (!item) continue
            if (task.phase === 'awaiting_user') item.continueRef = resume(task.taskId)
            activeTasks.push(item)
          }
        }
      }
      // No workspace names, paths or IDs in unrelated chat turns. Only an
      // unambiguous private handoff can omit the lookup. Recheck it at use.
      const sole = direct && privateChat && initial.length === 1
        ? initial[0] : undefined
      const policy = direct ? dispatchPolicy(memory.state, bot.id) : null
      const suggested = !policy ? bot.model : policy.models.length === 1 ? policy.models[0] : undefined
      if (direct && suggested && memory.ctx.get('llm')?.resolveModelInfo)
        currentModel = executionModel(memory.ctx, suggested, signal)
      const canListTasks = privateChat && !selected
      const scopes = ['workspaces', ...(canListTasks ? ['tasks'] : []), ...(direct ? ['models'] : [])]
      const lookup = (sole ? 'For work in this Bot’s only workspace, delegate directly without workspace. List to verify a named target. ' :
        direct ? 'Delegate with the authorized workspace ID. ' : '') +
        (direct ? (policy ? 'List scope=models for available models or team/worktree availability. ' :
          'Use executionModel when suitable. List scope=models for alternatives or team/worktree availability. ') : '') +
        'List authorized workspaces' + (canListTasks ? ' or tasks in this chat' : '') +
        ' as needed. Filter with scope and query. To page, repeat with offset set to nextOffset.'
      const guide = lookup + (direct && privateChat ? privateTasks : '') +
        (selected ? ' The reference identifies the subject. Results default to that selection. ' +
          'Reuse it for follow-ups. Delegate separately only when the owner requests distinct work.' : '') +
        (direct ? delegation + dispatchGuide(policy) : '') +
        (direct ? ' Work runs in the background and reports here. Include one short reply on the last successful action, ' +
          'without repeating earlier updates or UI details. Do not poll.' : '')
      let catalog: ReturnType<typeof listModels> | undefined
      const actions = ['list']
      if (direct && privateChat) actions.push('results', 'read', 'supplement', 'continue', 'review')
      if (direct) actions.push('delegate')
      tool('cobot_task', guide, ['action'], {
        action: { type: 'string', enum: actions }, scope: { type: 'string', enum: scopes }, query: string,
        ...(direct && privateChat && { ref: string }),
        ...(direct && { ...requestFields, ...assignmentFields, ...executionFields, requireTests: flag,
          reply: { type: 'string', description: 'Short update in the owner’s language, sent on success.' } }),
        ...(direct && privateChat && { relatedWorkspaces: { type: 'array', items: string, maxItems: 12,
          description: 'Optional IDs for later steps, including conditional work. This starts nothing there. ' +
            'Omit to keep workspaces named by the owner. [] excludes them even after the condition is met.' } }),
      }, async args => {
        const offset = args.offset ?? 0
        check(typeof offset === 'number' && Number.isSafeInteger(offset) && offset >= 0, 'invalid_input')
        if (args.action === 'list') {
          const { scope } = args
          check(scope === undefined || typeof scope === 'string' && scopes.includes(scope), 'invalid_input')
          const query = args.query === undefined ? undefined : field(args.query, 160).toLowerCase()
          const match = (text: string) => !query || text.toLowerCase().includes(query)
          const start = offset * 24
          const end = start + 24
          if (scope === 'models') {
            const provider = policy ? undefined : bot.model?.provider
            const choices = await (catalog ??= listModels(memory.ctx, provider))
            const models = choices.filter(m => allowedModel(policy, m) && (match(m.provider) || match(m.model) || match(m.name ?? '')))
            return { ...await executionCapabilities(memory.ctx, signal, provider, models.slice(start, end)),
              worktreeAvailable: !!memory.ctx.get('worktrees')?.create, ...(models.length > end && { nextOffset: offset + 1 }) }
          }
          const visible = scope === 'tasks' ? undefined : workspaces().filter(w => match(w.title) || match(w.id))
          const list = visible?.slice(start, end).map(w => {
            const { id, title, path } = w
            seen.set(id, w)
            origins.add(path)
            return { id, title: bounded(title, 64), ...(projects.sourceBusy(path) && { sourceBusy: true }) }
          })
          const page = canListTasks && scope !== 'workspaces' ? projects.taskPage(store, bot, offset, query) : undefined
          const tasks = page?.tasks.flatMap(task => expose(task, query))
          const more = (visible?.length ?? 0) > end || page?.nextPage !== undefined
          return { ...(list && { workspaces: list }), ...(tasks && { tasks }), ...(more && { nextOffset: offset + 1 }) }
        }
        if (args.action === 'results' && direct && privateChat) {
          const id = args.ref === undefined && !selected ? undefined : assignment(args.ref).taskId
          return projects.latestResults(store, bot, path => origins.add(path), offer, id, offset, session)
        }
        if (args.action === 'read' && direct && privateChat) {
          const entry = receipts.get(field(args.ref))
          check(entry, 'task_unavailable')
          origins.add(entry.row.path)
          return projects.readResult(store, bot, entry.row, offset)
        }
        if (args.action === 'review' && direct && privateChat && request.id) {
          const entry = receipts.get(field(args.ref))
          check(entry && !taskId && !bound && (!selected || selected === entry.row.taskId), 'task_unavailable')
          const review = await projects.reviewProject(store, bot, entry.row, signal, validate)
          reviewed = entry.row
          return review
        }
        if (args.action === 'supplement' && direct && privateChat && request.id) {
          const target = assignment(args.ref)
          check(target.requestId && !taskId && !bound, 'task_unavailable')
          const reply = args.reply === undefined ? undefined : field(args.reply, 4000)
          projects.supplement(store, bot, target.taskId, target.requestId, request.id)
          bound = true
          turn.onMutation?.()
          turn.onSupplement?.(target.taskId)
          return { supplemented: true, ...(reply && { [chatReply]: reply }) }
        }
        if (args.action === 'continue' && direct && privateChat && request.id) {
          const entry = receipts.get(field(args.ref))
          check(entry?.canContinue && !taskId && !bound && (!selected || selected === entry.row.taskId), 'task_unavailable')
          const { row } = entry
          const reply = args.reply === undefined ? undefined : field(args.reply, 4000)
          const source = original(args, row.workspace)
          turn.onMutation?.()
          try {
            const result = await projects.continueDelivery(store, bot, request.id, row, args.brief,
              () => { validate(); return !signal.aborted }, args.requireTests, source)
            taskId = row.taskId
            bound = true
            return { dispatched: true, status: result.status, ...(reply && { [chatReply]: reply }) }
          } finally {
            await turn.report()
          }
        }
        check(direct && request.id && !bound && args.action === 'delegate', 'direct_request_required')
        check(args.botId === undefined, 'invalid_input')
        const workspace = target(args.workspace, sole)
        const reply = args.reply === undefined ? undefined : field(args.reply, 4000)
        const source = original(args, workspace.id)
        const selection = await executionOptions(memory, bot, args)
        validate()
        const related = args.relatedWorkspaces
        check(related === undefined || (privateChat && Array.isArray(related) && related.length <= 12), 'invalid_input')
        // A single assignment is idempotent by workspace, even with a scoped
        // brief or required tests. Separate parts can still choose distinct keys.
        const named = !related?.length && privateChat && !turn.forwarded && seen.size
          ? relatedTargets(request.text, workspaces(), seen, workspace.id) : undefined
        // An empty list also closes off later steps. Let the planner resolve a
        // conflict with named destinations before the first irreversible handoff.
        if (!taskId && named && related && scopeWarning !== workspace.id) {
          scopeWarning = workspace.id
          return { error: 'confirm_scope', named,
            hint: 'Nothing dispatched. Omit relatedWorkspaces to keep these IDs for later without starting them. Repeat [] only to exclude them from follow-up.' }
        }
        const relatedWorkspaces = related?.map(id => target(id).id) ?? named
        const part = { ...assignmentPart(args, workspace.id), relatedWorkspaces }
        const valid = () => { validate(); return true }
        try {
          turn.onMutation?.()
          const result = await projects.dispatch({ bot, room, workspaceId: workspace.id,
            text: request.text, original: source, part, ...selection, worktree: args.worktree === true,
            wholeRequest: !part.brief && source?.text === request.text && source?.images === request.images,
            requestId: 'message/' + request.id, messageId: request.id }, signal, valid, store)
          validate()
          taskId = result.taskId
          origins.add(workspace.path)
          return { dispatched: true, ...(args.key !== undefined && { key: part.key, status: result.status }),
            ...(reply && ['queued', 'running', 'complete'].includes(result.status) && { [chatReply]: reply }) }
        } finally {
          await turn.report()
        }
      })
      tools.cobot_task.page = true
    }
  }

  if (direct && privateChat) {
    // Only offer lookups when something was clipped. These are the same
    // authorized pages as the prompt, never a path into the owner's files.
    const pages = personal?.pages
    if (pages) {
      tool('memory_read', 'Read the full personal SUMMARY.md or a recent note by path. Continue with nextOffset.',
        ['path'], {}, ({ path, offset = 0 }) => {
          check(typeof offset === 'number' && Number.isSafeInteger(offset) && offset >= 0, 'invalid_input')
          const page = pages.find(p => p.path === path)
          return page ? { path, ...memoryPage(page.text, offset) } : { status: 'not_found' }
        })
      tools.memory_read.page = true
      tool('memory_search', 'Find a literal phrase in the personal summary and recent notes.', ['query'], {}, args => {
        const needle = field(args.query, 256).toLowerCase()
        return { records: pages.flatMap(({ path, text, time }) => {
          const lower = text.toLowerCase()
          const at = lower.indexOf(needle)
          return at < 0 ? [] : [{ path, time, excerpt: searchExcerpt(text, lower, at, needle.length) }]
        }) }
      })
    }
    let note = store.note(room)
    tool('memory_note', 'Save the owner’s exact words to this chat only on explicit request. For an explicit correction, ' +
      'quote the entire superseded note line in replace and the new owner wording in text. Leave temporary exceptions out.',
      ['text'], { replace: string }, args => {
        const text = field(args.text, 4000)
        check(request.text.includes(text), 'owner_quote_required')
        const lines = note.text ? note.text.split('\n') : []
        let index = lines.length
        if (args.replace !== undefined) {
          const previous = args.replace
          check(typeof previous === 'string' && previous.trim(), 'invalid_input')
          index = lines.indexOf(previous)
          check(index >= 0 && lines.lastIndexOf(previous) === index, 'conflict')
          lines.splice(index, 1)
        }
        // Compare whole lines, including both boundaries of a multi-line quote.
        if (!('\n' + lines.join('\n') + '\n').includes('\n' + text + '\n')) lines.splice(index, 0, text)
        const next = lines.join('\n')
        if (next !== note.text) {
          store.saveNote(room, next, note.version)
          turn.onMutation?.()
          note = store.note(room)
        } else check(store.note(room).version === note.version, 'conflict')
        return { saved: true }
      })
    const root = memory.state.get('cobotSession', '')
    const writable = () => !signal.aborted && !!root && root === memory.state.get('cobotSession', '') &&
      memory.permits(root) && memory.writable(memory.ctx.agents.get(root)?.session)
    if (memory.ctx.get('schedule') && writable()) {
      tool('cobot_schedule', 'Manage this chat’s DSH schedules on direct owner request. Use type briefing to read authorized apps and workspaces and report here. Briefings cannot dispatch project work. Use reminder for verbatim text. Create with title, text (self-contained instructions), type and timing. Ask for missing time. Examples {"kind":"after","after_seconds":600}, {"kind":"every","every_seconds":3600}, {"kind":"at","at":"ISO instant"}, {"kind":"daily","daily":{"time":"09:00:00","time_zone":"Asia/Shanghai"}}, weekly uses weekly with time, time_zone, weekdays (1=Mon). For other actions list first and use the returned id.',
        ['action'], { action: { type: 'string', enum: ['list', 'create', 'update', 'pause', 'resume', 'cancel'] },
          type: { type: 'string', enum: ['reminder', 'briefing'] }, title: string, text: string, timing: object, id: string },
        async args => {
          check(writable(), 'read_only')
          if (args.action === 'list') return { rows: await automations.list(room) }
          turn.onMutation?.()
          if (args.action === 'create') return automations.manage({ ...args, owner: room }, writable)
          const row = (await automations.list(room)).find(r => r.id === args.id)
          validate()
          check(row && ['update', 'pause', 'resume', 'cancel'].includes(field(args.action)), 'unavailable')
          const action = args.action === 'cancel' ? 'delete' : args.action
          await automations.manage({ title: row.title, text: row.text, ...args, action, owner: room,
            id: row.id, type: row.type, updatedAt: row.updatedAt }, writable)
          return { success: true }
        })
    }
  }
  return { tools, allowed, origins, personalMemory: personal?.input, skills, assigned, skillScopes, activeTasks, taskRefs, currentModel, continueRef, linkReply(id: number) {
    if (taskId) memory.state.set('cobotCrewReply:' + taskId, id)
    else if (reviewed && !bound) projects.linkReview(store, bot, reviewed, id)
  } }
}
