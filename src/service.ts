import type { CoBot } from './cobot.ts'
import type { MobileRuntime } from './mobile/runtime.ts'
import { ActivityLog } from './activity.ts'
import { History, ref } from './conversation-search.ts'
import { digest, Projects } from './domain.ts'
import { Files, overlaps, type Entry, type Range, type Source } from './files.ts'
import type { Agent, Host, HostEvent, Session } from './host.ts'
import { workspaceRegistry } from './host.ts'
import { errorCode } from './jobs.ts'
import { byTime, contextPrefix, contextSummary, excerpt, tokens, unmarkedSummary } from './material.ts'
import { MemoryMcp } from './mcp-server.ts'
import type { Model, ModelRoute } from './model.ts'
import { Pipeline } from './pipeline.ts'
import { redact } from './redact.ts'
import { State } from './state.ts'
import { SkillStore } from './skill-store.ts'

export type Settings = {
  enabled: boolean
  cobotEnabled: boolean
  skillsEnabled: boolean
  mcpEnabled: boolean
  workspaces: string[]
  dailyBudget: number
  taskBudget: number
  cobot?: ModelRoute
  memory?: ModelRoute
  allowCrossProvider: boolean
}
type Preferences = Partial<Settings> & { excludedWorkspaces?: string[]; skillSuggestions?: boolean }
export type SettingsUpdate = Partial<Settings> & { workspace?: { id: string; granted: boolean } }
export type PersonalContext = NonNullable<ReturnType<ProjectMemory['personalContext']>>

const defaults: Omit<Settings, 'workspaces'> = {
  enabled: true,
  cobotEnabled: true,
  skillsEnabled: false,
  mcpEnabled: false,
  dailyBudget: 24,
  taskBudget: 12,
  allowCrossProvider: false,
}
const preferenceKeys = new Set([...Object.keys(defaults), 'cobot', 'memory', 'workspaces', 'excludedWorkspaces', 'skillSuggestions'])

function noteExcerpts(notes: Entry[], budget = 2000) {
  const items = notes.slice(-10).map(({ body, path }) => {
    const text = redact(body)
    return { text, path, size: Math.min(budget / 4, tokens(text)) }
  })
  // Protect the latest update and correction. Let short notes return unused
  // space to longer ones without changing the order seen by the model.
  const latest = items.at(-1)
  const correction = items.findLast((item) => item.text.startsWith('Correction: '))
  let remaining = budget - (latest?.size ?? 0)
  if (correction && correction !== latest) remaining -= correction.size
  const shared = items.filter((item) => item !== latest && item !== correction).sort((a, b) => a.size - b.size)
  for (const [i, item] of shared.entries()) {
    const share = Math.floor(remaining / (shared.length - i))
    item.size = Math.min(item.size, share)
    remaining -= item.size
  }
  return items.map(({ text, size, path }) => excerpt(text, size, '\n[… truncated, memory_read ' + path + ']\n').text)
}

export class ProjectMemory {
  readonly ctx: Host
  readonly model: Model
  readonly state: State
  readonly files: Files
  readonly projects: Projects
  readonly history: History
  readonly activity: ActivityLog
  readonly pipeline: Pipeline
  readonly skills: SkillStore
  readonly mcp = new MemoryMcp(this)
  readonly foreignTurn = new WeakSet<Agent>()
  readonly stop = new AbortController()
  cobot?: CoBot
  mobile?: MobileRuntime
  // Only the model-facing path records provenance. Library previews are read-only.
  trackSources?: (reader: string, scope: string, sources: Source[], taskOnly?: boolean, background?: boolean,
    publication?: Source[]) => void
  trackSkills?: (reader: string, scope: string, sources: Source[]) => void

  constructor(ctx: Host, profile: string, model: Model) {
    this.ctx = ctx
    this.model = model
    this.state = new State(profile)
    this.files = new Files(this.state, (source) => this.sourceAllowed(source))
    this.projects = new Projects(this.state)
    this.history = new History(this)
    this.activity = new ActivityLog(this)
    this.skills = new SkillStore(this)
    this.pipeline = new Pipeline(this, model)
  }

  warn(error?: unknown, scope = 'global', task = 'context', session = '') {
    if (!this.stop.signal.aborted)
      this.ctx.logger.warn('CoBot ' + JSON.stringify({ task, scope, session, code: errorCode(error) }))
  }

  rememberRoute(scope: string, route: ModelRoute) {
    const { provider, model, reasoningEffort } = route
    const selected = { provider, model, reasoningEffort }
    this.state.set('route:' + scope, selected)
    this.state.set('provider:' + provider, selected)
  }

  // Keep retired settings out of the UI and drop them on the next save.
  private preferences(): Preferences {
    const saved = this.state.get<Preferences>('preferences', {})
    for (const key of Object.keys(saved)) if (!preferenceKeys.has(key)) delete saved[key as keyof Preferences]
    return saved
  }

  settings(): Settings {
    const { workspaces, excludedWorkspaces = [], skillSuggestions, ...values } = this.preferences()
    const { ctx } = this
    return {
      ...defaults, ...values,
      // Keep legacy opt-outs until the owner explicitly enables the combined feature.
      ...(skillSuggestions === false && { skillsEnabled: false }),
      // Existing profiles can have an explicit list, including an empty one.
      // Resolve new profiles lazily so unrelated settings never enumerate workspaces.
      get workspaces() {
        if (workspaces !== undefined) return workspaces
        const rows: { id: string }[] = workspaceRegistry(ctx)?.list() ?? []
        return rows.map(row => row.id).filter(id => !excludedWorkspaces.includes(id))
      },
    }
  }
  async update({ workspace, ...changes }: SettingsUpdate) {
    // Persist only overrides. Saving a snapshot of the registry would exclude future workspaces.
    this.state.write(() => {
      const saved = this.preferences()
      if ('skillsEnabled' in changes) delete saved.skillSuggestions
      if (workspace) {
        const explicit = saved.workspaces !== undefined
        const key = explicit ? 'workspaces' : 'excludedWorkspaces'
        const ids = new Set(saved[key])
        if (workspace.granted === explicit) ids.add(workspace.id)
        else ids.delete(workspace.id)
        saved[key] = [...ids]
      }
      this.state.set('preferences', { ...saved, ...changes })
    })
    this.mobile?.reconcile()
    if ('enabled' in changes || 'mcpEnabled' in changes) this.mcp.sync()
    this.skills.changed?.()
    if ('memory' in changes || 'allowCrossProvider' in changes || changes.enabled) this.pipeline.retry()
    await this.cobot?.changed()
  }

  route(target: 'cobot' | 'memory' | 'default', source?: ModelRoute): ModelRoute | undefined {
    const settings = target === 'default' ? undefined : this.settings()
    const override = target === 'default' ? undefined : settings?.[target]
    let selected = override ?? source ?? this.ctx.get('agentDefaultModel')?.currentSelection?.()
    if (target === 'memory' && source && !settings?.allowCrossProvider && selected?.provider !== source.provider)
      selected = source
    if (!selected?.provider || !selected?.model) return
    const { provider, model, reasoningEffort } = selected
    return { provider, model, ...(reasoningEffort && { reasoningEffort }) }
  }

  project(cwd: string) {
    return this.projects.resolve(cwd)
  }
  enabled(scope: string) {
    return scope === 'global' ? this.settings().enabled : this.state.get<boolean>('enabled:' + scope, true)
  }
  enable(scope: string, enabled: boolean) {
    if (scope === 'global') throw Error('use_profile_setting')
    this.state.set('enabled:' + scope, enabled)
    this.mobile?.reconcile()
    this.skills.changed?.()
    if (enabled) this.pipeline.retry(scope)
  }

  autoOrganize() {
    const { jobs } = this.pipeline
    return { paused: jobs.autoOrganizePaused, running: jobs.working().some(kind => kind !== 'clean') }
  }
  setAutoOrganize(enabled: boolean) {
    this.pipeline.setAutoOrganize(enabled)
  }

  permits(sessionId?: string) {
    if (this.stop.signal.aborted) return false
    const remote = this.ctx.get('remoteAccess')
    return (
      remote?.allows({ kind: 'global' }) !== false &&
      (!sessionId || remote?.allows({ kind: 'session', id: sessionId }) !== false)
    )
  }

  permissions(agent: Agent) {
    return (
      agent.session.header.origin !== 'subagent' && this.ctx.agents.get(agent.id) === agent && this.permits(agent.id)
    )
  }

  writable(session?: Session) {
    const policy = this.ctx.get('sandboxPolicy')
    return (
      this.permits(session?.id) &&
      policy?.resolve({}).mode !== 'read-only' &&
      (!session || policy?.resolve({ session }).mode !== 'read-only')
    )
  }

  active(scope: string) {
    return this.permits() && this.settings().enabled && (scope === 'global' || this.enabled(scope))
  }

  sourceAllowed({ sessionId, taskId, cobot, start, end }: Pick<Source, 'sessionId' | 'taskId' | 'cobot' | 'start' | 'end'>,
    step?: ReturnType<CoBot['contextAccess']>) {
    if (!this.permits(sessionId)) return false
    // A missing local CoBot ledger cannot prove access to a portable file.
    const access = step ?? this.cobot
    if (!access) return !taskId && !cobot
    if (taskId && access.taskId(sessionId) !== taskId) return false
    const workspace = access.workspace(sessionId)
    if (workspace && !access.allowed(workspace, sessionId)) return false
    if (!access.isCoBot(sessionId)) return !cobot
    return 'allowsRange' in access
      ? access.allowsRange(start, end)
      : this.settings().cobotEnabled && access.origins(sessionId, start, end).every((root) => access.allowed(root))
  }

  // CoBot access follows the DSH workspace ID, independent of the portable project ID.
  scope(agent: Agent, workspaceId?: string) {
    if (!this.permissions(agent) || this.cobot?.crewUsage?.(agent.id)) return
    const settings = this.settings()
    if (!settings.enabled) return
    if (this.cobot?.isCoBot(agent.id)) {
      if (!settings.cobotEnabled) return
      if (!workspaceId) return 'global'
      if (!settings.workspaces.includes(workspaceId)) return
      const root = workspaceRegistry(this.ctx)?.get(workspaceId)?.path
      if (!root || !this.cobot.allowed(root)) return
      const project = this.project(root)
      return project && this.enabled(project.id) ? project.id : undefined
    }
    if (workspaceId) return
    const cwd = this.ctx.workingDirectory.get(agent.session)
    const grant = this.cobot?.workspace(agent.id)
    if (grant && (!this.cobot!.allowed(grant, agent.id) || !(this.cobot!.location?.(agent.id, grant, cwd) ?? grant === cwd))) return
    const project = this.project(cwd)
    return project && this.enabled(project.id) && this.history.belongs(agent.session, project.id)
      ? project.id
      : undefined
  }

  ranges(scope: string) {
    const global = this.files.ranges('global')
    return scope === 'global' ? global : global.concat(this.files.ranges(scope))
  }

  hidden(sessionId: string, seq: number, workspace: string, batch?: Map<string, Range[] | null>) {
    if (!this.permits(sessionId)) return true
    // A chat refresh can cover many reports in the same workspace. Reuse
    // its erasure ledger for that synchronous permission check only.
    let ranges = batch?.get(workspace)
    if (ranges === undefined) {
      const scope = this.project(workspace)?.id
      ranges = scope && !this.files.pending(scope) ? this.ranges(scope) : null
      batch?.set(workspace, ranges)
    }
    return !ranges || ranges.some((r) => overlaps(r, { sessionId, start: seq, end: seq }))
  }

  capture(session: Session, event: HostEvent) {
    if (event.type !== 'turn/end' || session.header.origin === 'subagent' || this.cobot?.crewUsage?.(session.id)) return
    try {
      const key = 'privacy:' + session.id
      const open = this.state.get<string[]>(key, [])
      for (const scope of open) this.files.finishTurn(scope, session.id, event.seq)
      if (open.length) this.state.set(key, undefined)
      if (!this.active('global')) return
      const segment = this.history.capture(session, event)
      if (segment) this.pipeline.schedule(segment.scope, session.id)
    } catch (error) {
      this.warn(error, 'global', 'capture', session.id)
    }
  }

  // Keep each synchronous read and its source proof on the same side of
  // any erasure. Share CoBot ownership lookups only for this transaction.
  readMemory<T>(read: (allowed: (source: Source) => boolean) => T): T {
    return this.state.write(() => {
      const step = this.cobot?.contextAccess?.()
      return read(source => this.sourceAllowed(source, step))
    })
  }

  // Every foreground reader uses the same published summary, pending notes
  // and source checks. Only native sessions get links to earlier sessions.
  private contextView(scope: string, allowed: (source: Source) => boolean, track: boolean) {
    try {
      const view = this.files.context(scope, allowed, track)
      const pending = view.entries.filter(e => allowed(e.source))
      const notes = pending.filter(e => e.kind === 'note').sort(byTime)
      return { summary: view.summary, sources: view.sources, pending, notes }
    } catch (error) {
      if (!(error instanceof Error && error.message === 'cleanup_pending')) this.warn(error, scope)
    }
  }

  personalContext() {
    if (!this.active('global')) return
    return this.readMemory(allowed => {
      const view = this.contextView('global', allowed, true)
      if (!view || (!view.summary && !view.notes.length)) return
      const version = this.files.readerVersion('global')
      if (!version) return
      const notes = view.notes.slice(-10)
      const fullSummary = redact(unmarkedSummary(view.summary))
      const summary = excerpt(fullSummary, 800)
      const excerpts = noteExcerpts(notes, 1000)
      const published = view.summary ? Object.values(view.sources ?? {}) : []
      const latestSummarySourceTime = published.reduce((t, s) => Math.max(t, s.time), 0)
      const input = {
        summary: summary.text,
        ...(latestSummarySourceTime && { latestSummarySourceTime }),
        pendingNotes: notes.map((n, i) => ({ time: n.source.time, text: excerpts[i] })),
      }
      const recent = notes.map(n => ({ path: n.path, text: redact(n.body), time: n.source.time }))
      const truncated = summary.nextOffset !== undefined || recent.some((n, i) => excerpts[i] !== n.text)
      const pages = [{ path: 'SUMMARY.md', text: fullSummary, time: undefined }, ...recent]
      // Track all visible sources, even when older notes leave the prompt.
      // Appending or publishing keeps prior replies usable. Revoking a source
      // breaks the prefix and erasure invalidates the entire chain.
      const sources = [...published, ...view.notes.map(n => n.source)]
      let origin = 'personal:' + version
      const coveredOrigins = new Set([origin])
      for (const source of sources.sort((a, b) => a.time - b.time)) {
        origin = 'personal:' + digest(JSON.stringify([origin, source]))
        coveredOrigins.add(origin)
      }
      return {
        input, pages: truncated ? pages : undefined, origin, coveredOrigins,
        valid: () => this.active('global') && !!this.files.readerVersion('global', version) &&
          this.readMemory(check => sources.every(check)),
      }
    })
  }

  contextSections(agent: Agent, track?: ProjectMemory['trackSources']) {
    const current = this.scope(agent)
    if (!current) return []
    return this.readMemory(allowed => {
      const sections = []
      for (const scope of new Set(['global', current])) {
        const view = this.contextView(scope, allowed, !!track)
        if (!view) continue
        const { pending, notes } = view
        const pendingNotes = noteExcerpts(notes)
        const sources = track ? notes.slice(-10).map(e => e.source) : []
        const recent: { source: Source; time: number; path?: string; title?: string; sessionRef?: string }[] = []
        if (scope === current) {
          for (const entry of pending) {
            if (entry.kind !== 'session' || entry.source.sessionId === agent.id) continue
            recent.push({
              source: entry.source,
              time: entry.source.time,
              path: entry.path,
              title: redact(entry.body).split('\n')[0].slice(0, 100),
            })
          }
          const listed = new Set<string>()
          for (const segment of this.history.list(scope, true)) {
            const id = segment.source.sessionId
            if (segment.source.cobot || listed.has(id) || id === agent.id || !this.history.authorized(segment)) continue
            recent.push({ source: segment.source, time: segment.source.time, sessionRef: ref(scope, id) })
            listed.add(id)
            if (listed.size >= 8) break
          }
        }
        if (view.summary || recent.length || notes.length) {
          const displayed = recent.sort((a, b) => b.time - a.time).slice(0, 8)
          track?.(agent.id, scope, sources.concat(displayed.map(item => item.source)), false, true,
            view.summary ? Object.values(view.sources ?? {}) : undefined)
          sections.push({
            scope: scope === 'global' ? 'global' : 'project',
            summary: contextSummary(view.summary),
            pendingNotes,
            ...(notes.length > pendingNotes.length && { moreNotes: true }),
            recent: displayed.map(({ source, ...item }) => item),
          })
        }
      }
      return sections
    })
  }

  context(agent: Agent, track?: ProjectMemory['trackSources']) {
    const sections = this.contextSections(agent, track)
    return sections.length
      ? contextPrefix + JSON.stringify(sections)
      : ''
  }

  snapshots(scope: string) {
    return this.files.snapshots(scope)
  }
  restore(scope: string, id: string, version?: string) {
    this.files.restore(scope, id, version)
    this.pipeline.retry(scope)
  }
  organize(scope: string) {
    return this.pipeline.organize(scope)
  }

  async close() {
    this.stop.abort()
    await this.mobile?.close()
    this.mcp.close()
    await Promise.all([this.pipeline.close(), this.cobot?.close()])
    this.state.close()
  }
}
