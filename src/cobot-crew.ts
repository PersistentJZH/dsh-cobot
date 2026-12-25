import { connectors } from './cobot-connectors.ts'
import { crewSkills, crewTools } from './cobot-crew-tools.ts'
import { crewReply, crewTargets } from './cobot-crew-chat.ts'
import { searchFiles, validateFiles } from './cobot-files.ts'
import { admitImages, readImages, type ImageBlock } from './cobot-images.ts'
import type { crewProjects } from './cobot-crew-projects.ts'
import { botAllows, changeGrants, content, crewModel, CrewStore, crewTag, type CrewBot, type CrewMessage } from './cobot-crew-store.ts'
import { digest } from './domain.ts'
import { resolveExecution } from './cobot-execution.ts'
import { crewAutomations } from './crew-automations.ts'
import { crewMemory } from './crew-memory.ts'
import { check, connectorOrigin, field } from './cobot-ledger.ts'
import { progressTool } from './cobot-progress.ts'
import { CoBotUpdates } from './cobot-stream.ts'
import type { Args } from './cobot-schedule.ts'
import type { ModelProgress } from './model.ts'
import { modelErrorCodes } from './model-errors.ts'
import { bounded, redact } from './redact.ts'
import type { ProjectMemory } from './service.ts'

type ToolStep = ReturnType<typeof progressTool> & { state: 'running' | NonNullable<ModelProgress['result']> }
type Trace = { requestId: number; steps: ToolStep[] }
const stepLimit = 30

type Run = {
  key: number
  updates: CoBotUpdates
  valid: () => boolean
  controller: AbortController
  members: string[]
  remember: boolean
  done?: Promise<void>
  draft?: { sender: string; text: string }
  progress?: ModelProgress & { sender: string; requestId?: number }
  trace?: Trace
  reportingTaskId?: string
}
type Files = ReturnType<typeof validateFiles>
type ReplyOptions = {
  id?: number
  queued?: number
  taskId?: string
  retryTargets?: string[]
  files?: Files
  images?: ImageBlock[]
  parent?: AbortSignal
  scheduledAt?: string
  coordinator?: (origin: string) => void
}

export function cobotCrew(memory: ProjectMemory, projects: ReturnType<typeof crewProjects>,
  open: () => boolean, report: () => Promise<void>,
  apps = connectors(memory.ctx, memory.state, open), spendWakeup = () => false) {
  const store = new CrewStore(memory.state)
  const { db } = memory.state
  // Bind the trace to the owner message's lifetime, including room deletion.
  db.exec(`CREATE TABLE IF NOT EXISTS cobot_crew_steps (
    message INTEGER PRIMARY KEY REFERENCES cobot_crew_messages(id) ON DELETE CASCADE, steps TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS cobot_crew_outbox (
    id INTEGER PRIMARY KEY AUTOINCREMENT, room TEXT NOT NULL REFERENCES cobot_crew_rooms(id) ON DELETE CASCADE,
    text TEXT NOT NULL, payload TEXT NOT NULL, failed INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX IF NOT EXISTS cobot_crew_outbox_room ON cobot_crew_outbox(room, id)`)
  const pending = db.prepare('SELECT id FROM cobot_crew_outbox WHERE room=? AND failed=0 ORDER BY id LIMIT 1')
  const dequeue = db.prepare('DELETE FROM cobot_crew_outbox WHERE room=? AND id=?')
  const waiting = db.prepare(`SELECT id,text,failed,json_array_length(payload,'$.images') AS imageCount,
    json_extract(payload,'$.taskId') AS taskId
    FROM cobot_crew_outbox WHERE room=? ORDER BY id`)
  let stopping = 0
  const byMessage = db.prepare('SELECT message, steps FROM cobot_crew_steps WHERE message IN (SELECT value FROM json_each(?))')
  const saveSteps = db.prepare(`INSERT OR REPLACE INTO cobot_crew_steps(message,steps)
    SELECT id,? FROM cobot_crew_messages WHERE id=? AND room=? AND sender='user'`)
  const replyTasks = db.prepare(`SELECT id,taskId FROM cobot_crew_messages
    WHERE id IN (SELECT value FROM json_each(?)) AND room=? AND sender='user' AND taskId IS NOT NULL`)
  const workspaceIds = () => projects.workspaces().map(w => w.id)
  // Older versions had one broad switch. Freeze its current scope once the
  // host registry is ready, so future workspaces never join it automatically.
  if (store.bots().some(b => b.id !== 'cobot' && b.access === 'work' && b.workspaceIds === undefined)) {
    const migrate = () => store.migrateWorkspaces(open() ? workspaceIds() : memory.settings().workspaces)
    if (memory.ctx.get('workspaceRegistry')) migrate()
    else memory.ctx.inject(['workspaceRegistry'], migrate)
  }
  const owners = () => [...store.bots().map(({ id, name }) => ({ id, name })),
    ...store.groups().map(({ id, name }) => ({ id, name, group: true }))]
  const running = new Map<string, Run>()
  const started = new CoBotUpdates()
  let nextKey = 0
  const errors = new Map<string, { code: string; retryId?: number; files?: Files; taskId?: string; retryTargets?: string[] }>()
  const notes = crewMemory(memory, store, open, room => running.has(room))

  const automations = crewAutomations(memory, store, open, {
    busy: room => running.has(room) || !!pending.get(room),
    spendWakeup,
    run: (input, signal) => respond(input.owner, input.text, { parent: signal, scheduledAt: input.scheduledAt }),
  })

  function participants(room: string) {
    const group = store.groups().find(g => g.id === room)
    const ids = group?.members ?? [room]
    const members = store.bots().filter(b => ids.includes(b.id))
    check(room !== 'cobot' && members.length === ids.length, 'invalid_input')
    return { group, members }
  }

  // A group message can be read by every member. Recheck membership and
  // grants at lookup and submission, including while a picker is open.
  function sharedWorkspaces(room: string) {
    const { members } = participants(room)
    return projects.workspaces().filter(w => members.every(bot => botAllows(bot, w.id)))
  }

  function idle(id: unknown) {
    for (const [room, run] of running)
      check(room !== id && !run.members.some(member => member === id), 'conflict')
  }

  function begin(room: string, members: string[], valid: () => boolean, remember = false) {
    const run: Run = { key: ++nextKey, updates: new CoBotUpdates(), controller: new AbortController(), members, valid, remember }
    running.set(room, run)
    started.notify()
    return run
  }

  function savedSteps(ids: number[]) {
    const result = new Map<number, ToolStep[]>()
    if (ids.length) for (const row of byMessage.all(JSON.stringify(ids))) {
      const items: ToolStep[] = JSON.parse(String(row.steps))
      result.set(Number(row.message), items.slice(-stepLimit).map(({ name, action, state }) => ({
        ...progressTool(name, action), state: state === 'done' || state === 'failed' ? state : 'ended',
      })))
    }
    return result
  }

  // One indexed read per visible page. Keep this projection out of memory,
  // search, sidebar previews and the conversation passed to the next model.
  function attachSteps(messages: CrewMessage[], tasks: { requestId?: number }[], trace?: Trace) {
    const targets = new Map<number, object>()
    for (const message of messages) if (message.sender === 'user') targets.set(message.id, message)
    // A recent reply or a live task may be the only part of this turn on
    // the page. Only return the trace alongside an authorized task.
    for (const task of tasks) {
      if (task.requestId && !targets.has(task.requestId)) targets.set(task.requestId, task)
    }
    const saved = savedSteps([...targets.keys()])
    for (const [id, target] of targets) {
      const live = trace?.requestId === id ? trace.steps.map(step => ({ ...step })) : []
      const steps = [...(saved.get(id) ?? []), ...live].slice(-stepLimit)
      if (steps.length) Object.assign(target, { steps })
    }
  }

  function finish(room: string, run: Run) {
    running.delete(room)
    const trace = run.trace
    if (trace?.steps.length && memory.writable()) {
      const { requestId, steps } = trace
      const last = steps.at(-1)
      if (last?.state === 'running') last.state = 'ended'
      // A retry or follow-up extends the original trace. Never persist a
      // running marker or write to disk on individual progress events.
      try {
        memory.state.write(() => {
          const prior = savedSteps([requestId]).get(requestId) ?? []
          saveSteps.run(JSON.stringify([...prior, ...steps].slice(-stepLimit)), requestId, room)
        })
      } catch (error) { memory.warn(error, 'crew:' + room, 'chat') }
    }
    run.updates.notify()
    drain(room)
  }

  // Only text can bypass a room refresh. A new task link or tool status
  // needs a full page even when the speaker's draft hasn't changed.
  function refresh(run: Run) {
    run.key = ++nextKey
    run.updates.notify()
  }

  function progress(run: Run, sender: string, step: ModelProgress, requestId?: number) {
    if (run.controller.signal.aborted) return
    if (run.draft?.sender !== sender) run.draft = undefined
    const tool = step.name && progressTool(step.name, step.action)
    if (run.trace) {
      const { steps } = run.trace
      const last = steps.at(-1)
      if (last?.state === 'running')
        last.state = step.result === 'done' || step.result === 'failed' ? step.result : 'ended'
      if (tool) {
        steps.push({ ...tool, state: 'running' })
        if (steps.length > stepLimit) steps.shift()
      }
    }
    run.progress = { sender, requestId, ...(step.preparing && { preparing: true }),
      ...tool }
    refresh(run)
  }

  function draft(run: Run, sender: string, text: string) {
    if (run.controller.signal.aborted) return
    if (!text) {
      run.progress = undefined
      run.draft = undefined
      return refresh(run)
    }
    if (run.draft && run.draft.sender !== sender) run.key = ++nextKey
    run.draft = { sender, text }
    run.updates.notify()
  }

  function preview(run?: Run) {
    if (!run || run.controller.signal.aborted || !open() || !run.valid()) return
    return { progress: run.progress, draft: run.draft && { sender: run.draft.sender, text: redact(run.draft.text) },
      ...(run.reportingTaskId && { reportingTaskId: run.reportingTaskId }) }
  }

  const cursor = (run?: Run) => ({ key: run?.key ?? 0, revision: run?.updates.revision ?? 0 })

  // Use the same room lock and cancellation as an interactive reply. The
  // receipt poll stays free to process other rooms while the model is busy.
  function followUp(room: string, taskId: string, reportOnly = false) {
    if (running.has(room) || pending.get(room)) return
    const next = projects.followUp(store, room, taskId, reportOnly, () => !!pending.get(room))
    if (!next) return
    const run = begin(room, [next.botId], next.valid)
    run.reportingTaskId = taskId
    if (next.botId === room) {
      run.trace = { requestId: next.requestId, steps: [] }
    }
    const update = (step: ModelProgress) => progress(run, next.botId, step, run.trace?.requestId)
    update({})
    run.done = next.run(run.controller.signal, spendWakeup, text => draft(run, next.botId, text), update).finally(() => {
      finish(room, run)
      if (open()) return report()
    }).catch(error => memory.warn(error, 'crew:' + room, 'chat'))
    return true
  }

  // A turn keeps its initial grants. Additions apply to the next turn.
  // Check revocations separately, including changes made in another window.
  const identityOf = (team: ReturnType<typeof participants>) =>
    JSON.stringify(team, (key, value) => ['tags', 'pinned', 'workspaceIds', 'access'].includes(key) ? undefined : value)

  // Snapshot each speaker's own selection. Only the main assistant uses the
  // CoBot preference, including when it participates in a group.
  function speakers(room: string, text: string, files: Files) {
    const team = participants(room)
    const { group } = team
    const members = team.members.map(bot => ({
      ...bot, model: bot.model ?? memory.route(bot.id === 'cobot' ? 'cobot' : 'default'),
    }))
    const targets = group ? crewTargets(text, group, members, files) : [room]
    check(targets.length, 'invalid_input')
    const routes = targets.map(id => {
      const model = members.find(bot => bot.id === id)?.model
      check(model, 'model_unavailable')
      return model
    })
    return { group, members, targets, routes, identity: identityOf(team) }
  }

  // Keep future turns out of the running model's history. Only move a message
  // into the transcript once it owns the room and its references still resolve.
  function recipient(room: string, text: string, files: Files) {
    const { identity, routes } = speakers(room, text, files)
    return digest(JSON.stringify([identity, routes]))
  }

  function drain(room: string) {
    if (stopping || running.has(room) || !open() || !memory.writable()) return
    for (;;) {
      const row = db.prepare('SELECT * FROM cobot_crew_outbox WHERE room=? AND failed=0 ORDER BY id LIMIT 1').get(room)
      if (!row) return
      try {
        const text = String(row.text)
        const payload = JSON.parse(String(row.payload))
        const files = validateFiles(() => sharedWorkspaces(room), memory.state.directory, text, payload.files)
        check(payload.recipient === recipient(room, text, files), 'conflict')
        void respond(room, text, { queued: Number(row.id), files, images: payload.images, taskId: payload.taskId })
        return
      } catch {
        // Leave invalidated messages visible for withdrawal without blocking later turns.
        db.prepare('UPDATE cobot_crew_outbox SET failed=1 WHERE id=?').run(row.id)
        started.notify()
      }
    }
  }

  function resumeQueued() {
    for (const row of db.prepare('SELECT DISTINCT room FROM cobot_crew_outbox WHERE failed=0').all())
      drain(String(row.room))
  }

  // A submitted message outlives its HTTP request and its mounted panel. One
  // run owns a room until it settles. Other rooms can reply independently.
  function respond(room: string, text: string, options: ReplyOptions = {}) {
    const { parent, scheduledAt, coordinator, id, files = [], images, taskId, retryTargets } = options
    check(open() && !running.has(room), 'conflict')
    parent?.throwIfAborted()
    const { group, members, targets, routes, identity } = speakers(room, text, files)
    check(!group || !parent, 'invalid_input')
    const paths = files.length ? projects.workspaces().filter(w => files.some(f => f.workspace === w.id)).map(w => w.path) : []
    const selected = taskId && !group && !parent ? projects.reference(store, members[0], taskId) : undefined
    check(!taskId || selected, 'task_unavailable')
    if (retryTargets) check(group && targets.length > 1 && retryTargets.every(id => targets.includes(id)), 'conflict')
    const request = parent ? { text, scheduledAt } : id ? { id, text, taskId }
      : memory.state.write(() => {
        if (options.queued) check(dequeue.run(room, options.queued).changes, 'conflict')
        return { ...store.append(room, 'user', text, undefined, paths, images, selected?.requestId), taskId }
      })
    let changed = false
    const checks: (() => boolean)[] = []
    const run = begin(room, members.map(b => b.id), () => checks.every(test => test()),
      !parent && !images?.length && !files.length && notes.accepts(room))
    if (!group && !parent && request.id) run.trace = { requestId: request.id, steps: [] }
    const signal = parent ? AbortSignal.any([parent, run.controller.signal]) : run.controller.signal
    if (scheduledAt) {
      const root = memory.state.get('cobotSession', '')
      checks.push(() => root === memory.state.get('cobotSession', '') && memory.permits(root) &&
        memory.writable(memory.ctx.agents.get(root)?.session))
    }
    const validate = () => {
      signal.throwIfAborted()
      const current = participants(room)
      check(open() && identity === identityOf(current), 'conflict')
      check(members.every((bot, i) => !bot.workspaceIds?.some(id => !botAllows(current.members[i], id))), 'revoked')
      check(run.valid(), 'revoked')
    }
    // The coordinator may ask a specialist a question. Only shared sources
    // can be used in its answer and no private messages are copied either way.
    const destination = coordinator ? 'cobot' : room
    function capabilities(bot: CrewBot, direct: boolean) {
      const access = apps.scoped(bot.id, destination)
      const version = access.accessVersion()
      const available = crewTools(memory, store, { room: destination, bot, request, direct, access,
        groupDelegate: !!group && targets.length === 1 && direct,
        files, onMutation: () => { changed = true },
        projects, signal, report: () => { refresh(run); return report() }, validate, automations })
      for (const path of paths) available.origins.add(path)
      checks.push(() => {
        if (version !== access.accessVersion()) return false
        if (available.skills.length && !(memory.settings().skillsEnabled && memory.active('global'))) return false
        const paths = [...available.origins].filter(path => !connectorOrigin(path))
        if (!paths.length) return true
        const allowed = new Set(projects.workspaces(bot).map(w => w.path))
        return paths.every(path => allowed.has(path))
      })
      return available
    }
    if (!coordinator) errors.delete(room)
    let missing: string[] | undefined
    const result = crewReply(store, {
      retryTargets, failedMembers: ids => { missing = ids },
      room: destination, members, group, targets, model: memory.model, signal, check: validate, capabilities,
      taskStatus: (id, bot) => projects.tasks(room, [id], bot)[0]?.projects.map(p => p.status).join(', '),
      draft: (sender, text) => { if (!parent) draft(run, sender, text) },
      progress: (sender, step) => { if (!parent) progress(run, sender, step, request.id) },
    }, { ...request, files, images }).then(reply => {
      validate()
      if (coordinator) reply.origins.forEach(coordinator)
      // One owner message is one input, even when several members answered.
      if (run.remember && !changed && 'id' in request && request.id) {
        try { notes.enqueue(room, request.id, routes[0]) }
        catch (error) { memory.warn(error, 'crew:' + room, 'organize') }
      }
      return { ...reply, validate }
    })
    run.done = result.then(() => {}, error => {
      if (coordinator || signal.aborted) return
      const code = modelErrorCodes.has(error?.message) ? error.message : 'model_error'
      const retry = !changed && request.id && (missing?.length || store.messages(room, 1)[0]?.id === request.id)
      errors.set(room, { code, ...(retry && { retryId: request.id, files, taskId, retryTargets: missing }) })
    }).finally(() => finish(room, run))
    return result
  }

  async function ask(args: Args, signal: AbortSignal, track: (origin: string) => void) {
    const bot = store.bots().find(b => b.name === args.name && b.id !== 'cobot')
    check(bot, 'member_unavailable')
    const reply = await respond(bot.id, redact(field(args.question, 4000)), { parent: signal, coordinator: track })
    return { name: bot.name, text: bounded(reply.text, 3000) }
  }

  function recentRooms() {
    const attention = projects.attentionCounts(store)
    return store.recent().map(({ room, text, sender, at, imageCount }) => ({
      room, at, text, sender, ...(imageCount && { imageCount }), ...(attention.get(room) && { attentionCount: attention.get(room) }),
    }))
  }

  function sidebar() {
    const bots = new Map(store.bots().map(bot => [bot.id, bot]))
    const groups = new Map(store.groups().map(group => [group.id, group]))
    const recent = recentRooms().map(({ sender, ...item }) => {
      const { room } = item
      const group = groups.get(room)
      const { tags = [], pinned = false } = group ?? bots.get(room) ?? {}
      const faces = (group?.members ?? [room]).map(id => bots.get(id)).filter(bot => bot !== undefined)
        .map(({ id, name, avatar }) => ({ id, name, avatar }))
      const author = group && faces.find(b => b.id === sender)?.name
      return { ...item, tags, pinned, group: group && { name: group.name, members: group.members },
        bots: faces, author, running: running.has(room) }
    }).filter(entry => entry.bots.length)
    return { count: bots.size + groups.size, recent }
  }

  // A single model call can name existing members, create missing roles and
  // form the group atomically. Only the owner's UI can grant workspace access.
  function setup(args: Args) {
    check(open())
    if (args.action === 'list') {
      const tag = args.tag === undefined ? undefined : crewTag(args.tag).toLowerCase()
      const matches = ({ tags }: { tags?: string[] }) => !tag || tags?.some(item => item.toLowerCase() === tag)
      const groups = store.groups().filter(matches)
      const tagged = groups.filter(group => group.tags?.length)
      return {
        bots: store.bots().filter(matches).map(({ name, role, tags }) => ({ name, role, ...(tags?.length && { tags }) })),
        groups: groups.map(group => group.name),
        ...(tagged.length && { groupTags: Object.fromEntries(tagged.map(group => [group.name, group.tags])) }),
      }
    }
    const { bots = [], members = [] } = args
    check(args.action === 'create' && Array.isArray(bots) && Array.isArray(members) &&
      bots.length <= 6 && (bots.length || members.length), 'invalid_input')
    return memory.state.write(() => {
      const created = bots.map((bot, index) => {
        check(bot && typeof bot === 'object', 'invalid_input')
        const { name, role, instructions } = bot
        return store.saveBot({ name, role, instructions, avatar: 1 + index % 5 }).name
      })
      if (!members.length) return { created }
      const known = new Map(store.bots().map(b => [b.name, b.id]))
      known.set('CoBot', 'cobot')
      const group = store.saveGroup({ name: args.group, goal: args.goal,
        members: members.map(name => known.get(name)) })
      return { created, group: group.name }
    })
  }

  async function call(args: Args, signal: AbortSignal): Promise<Record<string, unknown>> {
    const { action } = args
    if (action === 'skills' || action === 'setSkills') {
      const room = field(args.room)
      return memory.state.write(() => {
        const bot = store.bots().find(b => b.id === room && b.id !== 'cobot')
        check(bot, 'invalid_input')
        const skillsEnabled = memory.settings().skillsEnabled && memory.active('global')
        const rows = skillsEnabled ? crewSkills(memory, projects.workspaces(bot)) : []
        if (action === 'skills') {
          const selected = new Set(store.skillIds(room))
          return { skillsEnabled, items: rows.map(({ id, name, description, workspace }) =>
            ({ id, name, description, workspaceTitle: workspace?.title, selected: selected.has(id) })) }
        }
        check(open() && memory.writable(), 'read_only')
        check(skillsEnabled)
        idle(room)
        const available = new Set(rows.map(row => row.id))
        if (args.changes !== undefined) {
          check(args.skillIds === undefined, 'invalid_input')
          store.setSkills(room, changeGrants(store.skillIds(room), args.changes, available))
        } else {
          const ids = args.skillIds
          check(Array.isArray(ids) && ids.every(id => available.has(id)), 'invalid_input')
          store.setSkills(room, [...new Set(ids)])
        }
        return {}
      })
    }
    if (action === 'connectors' || action === 'setConnector') {
      const room = field(args.room)
      if (room !== 'cobot') participants(room)
      if (action === 'connectors') return apps.permissions(room)
      check(open() && memory.writable(), 'read_only')
      const result = apps.setPermission(room, args.app, args.enabled)
      if (args.enabled === false) {
        for (const [id, run] of running) if (room === id || run.members.includes(room)) run.controller.abort()
      }
      return result
    }
    if (action === 'memories') return { rows: store.memories(args.query) }
    if (action === 'memory') {
      const room = field(args.room)
      return { ...store.memory(room), running: running.has(room) }
    }
    if (action === 'chat' && args.watch === true && args.before === undefined && args.cursor) {
      const room = field(args.room)
      const previous = args.cursor as ReturnType<typeof cursor>
      const run = running.get(room)
      const now = cursor(run)
      if (previous.key === now.key && previous.revision === now.revision)
        await (run?.updates ?? started).wait(signal)
      signal.throwIfAborted()
      check(memory.settings().cobotEnabled && memory.permits(), 'revoked')
      if (run && running.get(room) === run && previous.key === run.key && previous.revision !== run.updates.revision) {
        const patch = preview(run)?.draft
        if (patch) return { cursor: cursor(run), patch }
      }
    }
    if (action === 'list' || action === 'chat') {
      const workspaces = projects.workspaces()
      const allowed = new Set(workspaces.map(w => w.id))
      const bots = store.bots().map(bot => {
        if (bot.id !== 'cobot') {
          bot.workspaceIds = (bot.workspaceIds ?? []).filter(id => allowed.has(id))
          bot.access = bot.workspaceIds.length ? 'work' : 'chat'
        }
        return bot
      })
      const directory = { bots, groups: store.groups(), workspaces }
      if (action === 'list') return { ...directory, recent: recentRooms().map(({ sender, ...item }) => item) }
      const room = field(args.room)
      const limit = args.limit ?? 30
      check(typeof limit === 'number' && Number.isInteger(limit) && limit > 0 && limit <= 200, 'invalid_input')
      const messages = store.messages(room, limit, args.before as number | undefined)
      const more = messages.length === limit && !!store.messages(room, 1, messages[0].id).length
      const run = running.get(room)
      const live = preview(run)
      const bot = bots.find(b => b.id === room)
      const ids = new Set(messages.flatMap(m => m.taskId ? [m.taskId] : []))
      // Check each quoted task once per page, including queued messages.
      // Revoking access must also hide the reference in an existing message.
      const references = new Map<string, number | undefined>()
      function requestOf(id: string) {
        if (bot && !references.has(id)) references.set(id, projects.reference(store, bot, id)?.requestId)
        return references.get(id)
      }
      if (bot) {
        // A report or a reference can outlive the page containing its request.
        const targets = messages.filter(m => m.replyTo && (m.sender === 'user' || m.replyTo < messages[0].id))
        if (targets.length) {
          const requests = replyTasks.all(JSON.stringify(targets.map(m => m.replyTo)), room)
          const links = new Map(requests.map(row => [Number(row.id), String(row.taskId)]))
          for (const message of targets) {
            const id = links.get(message.replyTo!)
            if (!id) continue
            if (message.sender === 'user') {
              if (requestOf(id) !== message.replyTo) continue
              message.referenceTaskId = id
            }
            ids.add(id)
          }
        }
      }
      const latest = !!bot && args.before === undefined
      const queued = latest ? waiting.all(room).map(({ taskId, ...item }) => {
        if (typeof taskId !== 'string' || !requestOf(taskId)) return item
        ids.add(taskId)
        return { ...item, referenceTaskId: taskId }
      }) : []
      if (latest && live?.reportingTaskId) ids.add(live.reportingTaskId)
      const tasks = projects.tasks(room, [...ids], bot, latest)
      if (bot) attachSteps(messages, tasks, live && run?.trace)
      const host = memory.route('default')
      return { ...directory, messages, more, tasks, note: store.note(room), autoMemory: notes.status(room), running: !!run,
        ...(queued.length && { queued }),
        ...(host && { defaultModel: host }),
        ...(args.before === undefined && { cursor: cursor(run) }),
        ...live,
        error: errors.get(room)?.code, retryId: errors.get(room)?.retryId }
    }
    if (action === 'images')
      return { images: await readImages(memory.ctx, store.images(field(args.room), args.id as number), signal) }
    check(open(), 'read_only')
    if (action === 'saveBot' || action === 'saveGroup') {
      const data = (action === 'saveBot' ? args.bot : args.group) as Args
      const model = action === 'saveBot' && crewModel(data?.model)
      if (model) {
        await resolveExecution(memory.ctx, model, signal)
        signal.throwIfAborted()
        check(open() && memory.writable(), 'read_only')
      }
      idle(data?.id)
      const saved = action === 'saveBot' ? store.saveBot(data, workspaceIds()) : store.saveGroup(data)
      return { id: saved.id }
    }
    const room = field(args.room)
    if (action === 'autoMemory') {
      participants(room)
      notes.toggle(room, args.enabled)
      const run = running.get(room)
      if (run && !args.enabled) run.remember = false
      return {}
    }
    if (action === 'files') return searchFiles(memory.ctx, () => sharedWorkspaces(room), memory.state.directory, args.query, signal)
    if (action === 'workspaces') {
      const revoked = memory.state.write(() => store.setWorkspaces(room, args.workspaceIds, workspaceIds(), args.changes))
      if (revoked) for (const run of running.values()) if (run.members.includes(room)) run.controller.abort()
      return {}
    }
    if (action === 'pin' || action === 'tags') {
      store.organize(room, action, action === 'pin' ? args.pinned : args.tags)
      return {}
    }
    if (action === 'cancel') {
      const run = running.get(room)
      run?.controller.abort()
      await Promise.all([run?.done, automations.stop(room)])
      return {}
    }
    if (action === 'withdraw') {
      check(memory.writable(), 'read_only')
      check(typeof args.id === 'number' && Number.isSafeInteger(args.id), 'invalid_input')
      check(dequeue.run(room, args.id).changes, 'conflict')
      const run = running.get(room)
      if (run) refresh(run)
      else started.notify()
      return {}
    }
    check(!running.has(room) || action === 'send' && !participants(room).group, 'conflict')
    switch (action) {
      case 'retryReport': {
        check(followUp(room, field(args.taskId), true), 'task_unavailable')
        return { accepted: true }
      }
      case 'send':
      case 'retry': {
        const failed = action === 'retry' && errors.get(room)
        const previous = failed && failed.retryTargets && failed.retryId ? store.messages(room, 1, failed.retryId + 1)[0]
          : action === 'retry' ? store.messages(room, 1)[0] : undefined
        if (action === 'retry') check(failed && failed.retryId === args.id && previous?.id === args.id &&
          previous?.sender === 'user' && !previous.taskId, 'conflict')
        const raw = previous ? previous.text : args.text ?? ''
        const text = typeof raw === 'string' && !raw.trim() ? '' : field(raw, 24000)
        const taskId = failed ? failed.taskId : args.taskId === undefined ? undefined : field(args.taskId)
        if (taskId) {
          const team = participants(room)
          check(!team.group && projects.reference(store, team.members[0], taskId), 'task_unavailable')
        }
        const refs = failed ? failed.files : args.files
        const files = validateFiles(() => sharedWorkspaces(room), memory.state.directory, text, refs)
        let images: ImageBlock[] = []
        if (previous?.imageCount) images = store.images(room, previous.id)
        if (!previous && args.images !== undefined) {
          const { routes, identity } = speakers(room, text, files)
          images = await admitImages(memory.ctx, args.images, signal, routes)
          signal.throwIfAborted()
          check(open() && memory.writable(), 'read_only')
          check(identity === identityOf(participants(room)), 'conflict')
          if (files.length) validateFiles(() => sharedWorkspaces(room), memory.state.directory, text, files)
        }
        check(text || images.length, 'invalid_input')
        const run = running.get(room)
        if (run || pending.get(room)) {
          check(!previous && !participants(room).group, 'conflict')
          check(open() && memory.writable(), 'read_only')
          const payload = JSON.stringify({ files, images, taskId, recipient: recipient(room, text, files) })
          const result = db.prepare('INSERT INTO cobot_crew_outbox(room,text,payload) VALUES (?,?,?)')
            .run(room, content(text, 24000), payload)
          if (run) refresh(run)
          else drain(room)
          return { accepted: true, queued: true, id: Number(result.lastInsertRowid) }
        }
        void respond(room, text, { id: previous?.id, files, images, taskId, retryTargets: failed ? failed.retryTargets : undefined })
        return { accepted: true }
      }
      case 'saveNote': {
        const { text, message } = args
        check(typeof text === 'string', 'invalid_input')
        check(message === undefined || (typeof message === 'number' && Number.isSafeInteger(message)), 'invalid_input')
        memory.state.write(() => {
          store.saveNote(room, text, field(args.version))
          notes.clear(room, message)
        })
        break
      }
      case 'removeMessage':
        memory.state.write(() => {
          const task = db.prepare('SELECT taskId FROM cobot_crew_messages WHERE room=? AND id=?').get(room,
            typeof args.id === 'number' ? args.id : null)?.taskId
          if (typeof task === 'string') projects.checkRemoval(room, task)
          notes.clear(room, args.id as number)
          store.removeMessage(room, args.id as number)
        })
        if (args.id === errors.get(room)?.retryId) errors.delete(room)
        break
      case 'remove':
        idle(room)
        check(!store.groups().some(group => group.members.includes(room)), 'conflict')
        projects.checkRemoval(room)
        await automations.clear(room)
        check(open(), 'read_only')
        idle(room)
        memory.state.write(() => {
          projects.checkRemoval(room)
          store.remove(room)
          notes.clear(room)
        })
        apps.clearPermissions(room)
        errors.delete(room)
        break
      case 'dispatch': {
        const bot = participants(room).members.find(b => b.id === args.botId)
        check(bot?.access === 'work', 'task_unavailable')
        const workspaceId = field(args.workspaceId)
        check(botAllows(bot, workspaceId), 'workspace_unavailable')
        const text = redact(field(args.text, 16000))
        check(typeof args.team === 'boolean' && typeof args.worktree === 'boolean', 'invalid_input')
        const valid = () => open() && participants(room).members.some(b => b.id === bot.id &&
          botAllows(b, workspaceId) && b.name === bot.name && b.role === bot.role)
        try {
          const result = await projects.dispatch({ bot, room, text, workspaceId,
            team: args.team, worktree: args.worktree, requestId: field(args.requestId, 128) }, signal, valid, store)
          check(valid(), 'task_unavailable')
          return { taskId: result.taskId }
        } finally {
          await report()
        }
      }
      default: throw Error('invalid_input')
    }
    return {}
  }

  function stop() {
    stopping++
    for (const run of running.values()) run.controller.abort()
    return Promise.allSettled([automations.stop(), ...[...running.values()].map(run => run.done)])
      .finally(() => { stopping-- })
  }

  return { call, sidebar, stop, setup, ask, automations, owners, participants, resumeQueued, organizeRooms: notes.sweep,
    canArchiveSessions: (room: string, id: string) => projects.canArchiveSessions(store, room, id),
    taskLinks(room: string, ids: string[]) {
      const { group, members } = participants(room)
      return projects.tasks(room, ids, group ? undefined : members[0])
    },
    followUp,
    name: (room: string) => store.name(room) }
}
