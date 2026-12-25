import { quietCheck } from './cobot-schedule.ts'
import { human, type Segment } from './conversation-search.ts'
import { digest } from './domain.ts'
import { erasureInput } from './erasure-input.ts'
import { workspaceRegistry, messageText, type HostEvent } from './host.ts'
import { overlaps, type Archive, type Decision, type Entry, type Range, type Source, type View } from './files.ts'
import { markdown, type Model, type ModelRoute } from './model.ts'
import {
  batches,
  byTime,
  candidatePool,
  catalog,
  changePages,
  combine,
  entryData,
  extractionInput,
  extractionMessages,
  fileTools,
  initialSummary,
  modelSource,
  personalNotes,
  providerKey,
  summaryOf,
  summaryParts,
  tokens,
} from './material.ts'
import { delays, errorCode, Jobs, type FailureInfo, type Job } from './jobs.ts'
import { skillText } from './learned-skills.ts'
import * as prompts from './prompts.ts'
import { bounded, redact } from './redact.ts'
import type { ProjectMemory } from './service.ts'

const requestKey = (scope: string, r: Range) => JSON.stringify(['forget', scope, r.sessionId, r.start])
const betweenTurns = new Set(['agent/inbox/spliced', 'plugin:timeline/report', 'session-log-deepseek/delivery-accepted'])

// Listing approved skills is read-only. Explicit proposals and ambiguous
// calls must not produce a second, automatic draft from the same evidence.
function blocksSkillHint({ type, data }: HostEvent) {
  if (data.name !== 'memory_skill') return false
  if (!['tool/call', 'tool/ptc-dispatch-start', 'tool/ptc-dispatch'].includes(type)) return true
  try {
    const args = typeof data.arguments === 'string' ? JSON.parse(data.arguments) : data.arguments
    return args?.action !== 'list'
  } catch {
    return true
  }
}

type RequestSource = { scope: string; provider?: string; restateMissing?: boolean }
type Attempt = { started: number; sources?: () => Source[]; route?: ModelRoute }
type Hint = { range: Range; description?: string }
type ForgetOptions = {
  description?: string
  restateMissing?: boolean
  route?: ModelRoute
  selected?: { scope: string; path: string }
}

export class Pipeline {
  private m: ProjectMemory
  private model: Model
  readonly jobs: Jobs
  private runs = new Map<string, Promise<void>>()
  private timers = new Map<string, NodeJS.Timeout>()
  private checkedSchedules = new Set<string>()
  private sweep?: NodeJS.Timeout
  constructor(memory: ProjectMemory, model: Model) {
    this.m = memory
    this.jobs = new Jobs(memory.state)
    this.model = async request => {
      const result = await model(request)
      // A dedicated memory model may never appear in a normal conversation.
      // A successful call for another job also confirms that it works again.
      if (!request.signal.aborted && this.m.writable()) {
        try {
          this.jobs.modelSucceeded(request.route)
        } catch (error) {
          this.m.warn(error, request.scope, 'recover')
        }
      }
      return result
    }
  }

  private run(key: string, work: () => Promise<void>) {
    const current = this.runs.get(key)
    if (current) return current
    const next = Promise.resolve()
      .then(work)
      .finally(() => this.runs.delete(key))
    this.runs.set(key, next)
    return next
  }

  private execute(job: Job, automatic: boolean, work: (attempt: Attempt) => Promise<void>) {
    return this.run(JSON.stringify(job), () => {
      const attempt: Attempt = { started: Date.now() }
      return this.jobs.run(job, automatic, () => work(attempt), attempt).catch((error) => {
        this.m.warn(error, job.scope, job.kind, job.session)
        // Jobs has settled the retry by now. A stale draft retried inside writeScope
        // is still a single attempt, and a shutdown cancellation is not a failure.
        this.m.activity.record(() => {
          if (this.m.stop.signal.aborted || errorCode(error) === 'model_cancelled') return
          if (!attempt.sources && job.kind !== 'clean') return
          return {
            kind: job.kind, scope: job.scope, started: attempt.started, status: 'failed',
            sources: attempt.sources?.(), ...this.jobs.failure(job),
          }
        })
        throw error
      })
    })
  }

  schedule(scope: string, session = '', delay = session ? delays.idle : delays.batch, recover = false) {
    if (this.m.stop.signal.aborted || this.jobs.autoOrganizePaused) return
    const job: Job = { scope, kind: session ? 'extract' : 'organize', session }
    const key = JSON.stringify(job)
    // Sessions wait for quiet. A scope batches from its first write so a
    // busy stream of independent sessions cannot postpone publication.
    if ((!session || recover) && this.timers.has(key)) return
    if (recover && !this.jobs.ready(job)) return
    clearTimeout(this.timers.get(key))
    const timer = setTimeout(() => {
      this.timers.delete(key)
      if (session) {
        try {
          const latest = this.m.history.list(scope, true, session, 1)[0]
          if (!latest) return
          // Another DSH process can have captured a newer turn.
          const wait = Math.min(delays.idle, delays.idle - (Date.now() - latest.source.time))
          if (this.m.ctx.agents.get(session)?.status === 'running') return this.schedule(scope, session)
          if (wait > 0) return this.schedule(scope, session, wait)
        } catch (error) {
          this.m.warn(error, scope, 'schedule', session)
          return
        }
      }
      const task = session ? this.extract(scope, session, true) : this.organize(scope, true)
      void task.catch(() => {}) // execute records the error and the next attempt
    }, delay)
    this.timers.set(key, timer.unref())
  }

  private clearTimers() {
    for (const timer of this.timers.values()) clearTimeout(timer)
    this.timers.clear()
  }

  setAutoOrganize(enabled: boolean) {
    this.jobs.autoOrganizePaused = !enabled
    // Pending segments and unpublished changes are durable. Resume via the
    // normal scan, without resetting failures or the last activity time.
    if (enabled) void this.check()
    else this.clearTimers()
  }

  retry(scope?: string) {
    this.jobs.reset(scope)
    if (this.sweep) void this.check()
  }

  private async retireEmptyExtractions() {
    const { history, state, ctx } = this.m
    for (const job of this.jobs.legacyExtractions()) {
      const { scope, session: id } = job
      if (this.m.stop.signal.aborted) return
      try {
        const pending = history.list(scope, true, id)
        if (!pending.length || !pending.every(s => history.authorized(s)) || ctx.agents.get(id)?.status === 'running') continue
        const session = await history.session(id)
        if (!session || this.m.stop.signal.aborted || !this.m.writable(session)) continue
        const events = session.snapshotEvents()
        // Recheck the entire queue after cold log I/O. A new turn, permission
        // change or another process claiming this job must prevent retirement.
        state.write(() => {
          const latest = history.list(scope, true, id)
          if (latest.length && latest.every(s => history.valid(session, s, events) && history.emptyFailure(events, s))
              && this.jobs.retireExtraction(job)) history.done(latest)
        })
      } catch (error) {
        this.m.warn(error, scope, 'history', id)
      }
    }
  }

  private check(startup = false) {
    return this.run('recover', async () => {
      this.m.activity.maintain()
      if (!this.m.active('global') || !this.m.writable()) return
      if (!this.jobs.autoOrganizePaused && this.m.cobot?.organizeRooms)
        void this.run('crew', this.m.cobot.organizeRooms).catch(error => this.m.warn(error, 'crew', 'organize'))
      this.m.skills.purge()
      await this.m.history.recover().catch((error) => this.m.warn(error, 'global', 'history'))
      if (startup) await this.retireEmptyExtractions()
      for (const scope of this.m.files.scopes().reverse()) {
        if (!this.m.active(scope)) continue
        try {
          if (this.m.files.pending(scope)) {
            await this.cleanup(scope, true).catch(() => {})
            continue
          }
          if (this.jobs.autoOrganizePaused) {
            // Preserve inherited erasures even while publication is paused.
            if (this.m.files.inherited(scope).length) await this.organize(scope, true)
            continue
          }
          const queued = new Map<string, number>()
          for (const segment of this.m.history.list(scope, true)) {
            const { sessionId, time } = segment.source
            if (!queued.has(sessionId) && this.m.history.authorized(segment)) queued.set(sessionId, time)
          }
          for (const [id, last] of queued)
            this.schedule(scope, id, Math.max(0, delays.idle - (Date.now() - last)), true)
          const view = this.m.files.view(scope)
          if (view.inherited || view.rebuild || view.changed.length || view.deleted.length || this.oldChecks(view).length)
            this.schedule(scope, '', delays.batch, true)
        } catch (error) {
          this.m.warn(error, scope, 'scan')
        }
      }
    }).catch((error) => this.m.warn(error, 'global', 'recover'))
  }

  start() {
    const initial = this.check(true)
    this.sweep = setInterval(() => void this.check(), 60_000).unref()
    return initial
  }

  async close() {
    clearInterval(this.sweep)
    this.clearTimers()
    await Promise.allSettled(this.runs.values())
  }

  private get cross() {
    const { memory, allowCrossProvider } = this.m.settings()
    return !!memory && allowCrossProvider
  }

  private route(scope: string, provider?: string) {
    const { state } = this.m
    const latest = state.get<ModelRoute | undefined>('route:' + scope, undefined)
    const source =
      provider && latest?.provider !== provider
        ? state.get<ModelRoute | undefined>('provider:' + provider, undefined)
        : latest
    const route = this.m.route('memory', source)
    if (!route || (provider && !this.cross && provider !== route.provider)) return
    return route
  }

  private request(scope: string, source?: ModelRoute, allowed = () => true) {
    const m = this.m
    const route = m.route('memory', source)
    const crossProvider = m.settings().allowCrossProvider
    if (!route) throw Error('model_unavailable')
    const check = () => {
      m.stop.signal.throwIfAborted()
      if (
        !m.active(scope) ||
        !m.writable() ||
        !allowed() ||
        m.settings().allowCrossProvider !== crossProvider ||
        JSON.stringify(m.route('memory', source)) !== JSON.stringify(route)
      )
        throw Error('access_changed')
    }
    check()
    return { scope, route, signal: m.stop.signal, check }
  }

  extract(scope: string, id: string, automatic = false) {
    return this.execute({ scope, kind: 'extract', session: id }, automatic, async (attempt) => {
      const { history, files } = this.m
      // Briefly defer while personal cleanup is running. A failed cleanup
      // must not freeze unrelated project work indefinitely.
      const localOnly = files.pending('global')
      if (localOnly && (scope === 'global' || !this.jobs.status('global').some((j) => j.kind === 'clean'))) return
      const pending = history
        .list(scope, true, id)
        .reverse()
        .filter((s) => history.authorized(s))
      if (!pending.length) return
      attempt.sources = () => pending.map(s => s.source)
      const session = await history.session(id)
      if (!session) {
        if (this.m.permits(id) && this.m.ctx.get('sessionQuery')?.readSession) history.done(pending)
        return
      }
      if (!this.m.writable(session)) return
      const events = session.snapshotEvents()
      const view = files.view(scope)
      const remaining = pending.filter((segment) => {
        if (!history.valid(session, segment, events)) return false
        if (history.emptyFailure(events, segment)) {
          history.done([segment])
          return false
        }
        const existing = view.entries.find(
          (e) =>
            e.kind === 'session' &&
            e.source.sessionId === id &&
            e.source.start <= segment.source.start &&
            e.source.end >= segment.source.end
        )
        if (existing) history.done([segment])
        return !existing
      })
      // Prepare each turn once. Keep only the current batch and one lookahead.
      const prepare = (segment: Segment) => {
        const messages = history.extractionPassages(events, segment)
        return { segment, messages, preview: extractionMessages(messages) }
      }
      const ranges = this.m.ranges(scope)
      const exclusions = JSON.stringify(ranges)
      const sameWorkspace = (segment: Segment, start: number, end: number) =>
        !segment.source.cobot || !!this.m.cobot?.origins(id, start, end).every((root) => root === segment.workspace)
      const canJoin = (prior: Segment, next: Segment) => {
        const a = prior.source,
          b = next.source
        if (
          a.end >= b.start ||
          a.origin !== b.origin ||
          a.project !== b.project ||
          a.taskId !== b.taskId ||
          a.cobot !== b.cobot ||
          a.provider !== b.provider ||
          prior.workspace !== next.workspace ||
          JSON.stringify(prior.route) !== JSON.stringify(next.route)
        )
          return false
        // DSH can record delivery metadata between turns. Check every sequence
        // number, but only send passages from the individually authorized turns.
        const start = a.end + 1,
          end = b.start - 1
        if (start > end) return true
        for (let seq = start; seq <= end; seq++) {
          const event = events[seq - events[0].seq]
          if (event?.seq !== seq || !betweenTurns.has(event.type)) return false
        }
        return !ranges.some((r) => overlaps(r, { sessionId: id, start, end })) && sameWorkspace(prior, start, end)
      }
      function* groups() {
        let batch: ReturnType<typeof prepare>[] = []
        let size = 0
        for (const segment of remaining) {
          const turn = prepare(segment)
          if (!turn.messages.length && segment.source.cobot && segment.source.origin === 'schedule') {
            history.done([segment])
            continue
          }
          const prior = batch.at(-1)?.segment
          const length = tokens(JSON.stringify(turn.preview))
          if (prior && (size + length > 12_000 || !canJoin(prior, segment))) {
            yield batch
            batch = []
            size = 0
          }
          batch.push(turn)
          size += length
        }
        if (batch.length) yield batch
      }
      const noteCalls = events.filter((e) => e.data.name === 'memory_note')
      for (const batch of groups()) {
        if (automatic && this.jobs.autoOrganizePaused) return
        if (!localOnly && files.pending('global')) return
        const group = batch.map((turn) => turn.segment)
        const source = { ...group[0].source, end: group.at(-1)!.source.end, time: group.at(-1)!.source.time }
        attempt.started = Date.now()
        attempt.sources = () => [source]
        const allowed = () =>
          this.m.writable(session) &&
          group.every((s) => history.valid(session, s, events)) &&
          (group.length === 1 || sameWorkspace(group[0], source.start, source.end)) &&
          exclusions === JSON.stringify(this.m.ranges(scope))
        attempt.route = undefined
        const base = this.request(scope, group[0].route, allowed)
        attempt.route = base.route
        // An immediate note and an unrelated new habit can share a turn.
        // Let extraction see what was actually saved, without replaying tool results.
        const personal = !localOnly && scope !== 'global' && source.origin === 'user'
        let saved: Entry[] = []
        if (personal && noteCalls.some((e) => e.seq >= source.start && e.seq <= source.end)) {
          saved = files
            .view('global')
            .entries.filter(
              (e) =>
                e.kind === 'note' &&
                overlaps(e.source, source) &&
                e.source.project === scope &&
                e.source.provider === source.provider &&
                this.m.sourceAllowed(e.source)
            )
            .slice(-10)
        }
        const input = batch.map(({ segment, messages, preview }) => {
          const alreadySaved = saved
            .filter((e) => overlaps(e.source, segment.source))
            .map((e) => bounded(redact(e.body), 500))
          return { start: segment.source.start, messages, preview, ...(alreadySaved.length && { alreadySaved }) }
        })
        // Extraction only sees this batch. Reconciling prior knowledge is
        // the organizer's job, so unrelated publications cannot restart it.
        const check = () => {
          base.check()
          if (!saved.length) return
          const notes = files.view('global').entries
          if (saved.some(e => !this.m.sourceAllowed(e.source) ||
            !notes.some(n => n.path === e.path && n.hash === e.hash))) throw Error('access_changed')
        }
        const { previews, turns, tools } = extractionInput(input, check)
        const learn = !localOnly && scope !== 'global' && !source.cobot && source.origin !== 'schedule' &&
          this.m.settings().skillsEnabled && group.every(s => events[s.source.end - events[0].seq]?.data.reason?.kind === 'completed') &&
          !events.some(e => e.seq >= source.start && e.seq <= source.end && blocksSkillHint(e))
        const skillNames = learn ? this.m.skills.names(scope, source.provider ?? base.route.provider) : []
        check()
        const answer = await this.model({
          ...base, check,
          kind: 'extract',
          system: prompts.extract(personal, learn),
          tools,
          input: { scope: scope === 'global' ? 'personal' : 'project', source: modelSource(source), turns: previews,
            ...(skillNames.length && { skillNames }) },
        })
        check()
        const affected = (key: string) => {
          const starts = answer[key] ?? []
          const includes = (s: Segment, n: unknown) =>
            typeof n === 'number' && Number.isSafeInteger(n) && n >= s.source.start && n <= s.source.end
          if (!Array.isArray(starts) || !starts.every((n) => group.some((s) => includes(s, n))))
            throw Error('invalid_private_range')
          return group.filter((s) => starts.some((n) => includes(s, n))).map((s) => s.source)
        }
        const forget = affected('forget'),
          hidden = affected('private')
        if (hidden.length || forget.length) {
          // Discard the whole response. Retry only independent unblocked turns.
          attempt.sources = undefined
          await this.forget(scope, [...hidden, ...forget], forget, { route: group[0].route })
          this.schedule(scope, id, 100)
          return
        }
        const body = markdown(answer.summary)
        const route = group[0].route ?? base.route
        const provider = source.provider ?? route.provider
        const publishedSource = { ...source, provider }
        const notes = personal
          ? personalNotes(
              answer.personal,
              turns,
              group.map((s) => ({ ...s.source, provider: s.source.provider ?? provider }))
            )
          : []
        const added = this.m.state.write(() => {
          if (!localOnly && files.pending('global')) return
          check()
          if (!history.list(scope, true, id).some((s) => s.source.start === source.start)) return
          const count = files.appendExtraction(scope, publishedSource, body, notes)
          history.done(group)
          this.m.rememberRoute(scope, route)
          if (count) this.m.rememberRoute('global', route)
          return count
        })
        if (added === undefined) return
        // A malformed optional suggestion must never retry a successful extraction.
        if (learn && answer.skillHint && typeof answer.skillHint === 'object') {
          try {
            this.m.skills.propose(scope, skillText(answer.skillHint as Record<string, unknown>), publishedSource, true)
          } catch (error) {
            this.m.warn(error, scope, 'skill', id)
          }
        }
        attempt.sources = undefined
        this.m.activity.record(() => ({
          kind: 'extract', scope, started: attempt.started, sources: [publishedSource],
          turns: group.length, summaries: body ? 1 : 0, candidates: added,
        }))
        if (added) this.schedule('global')
      }
      this.schedule(scope)
    })
  }

  private writeScope(
    scope: string,
    kind: 'organize' | 'clean',
    automatic: boolean,
    work: (view: View, attempt: Attempt) => Promise<void>
  ) {
    return this.execute({ scope, kind, session: '' }, automatic, async (attempt) => {
      for (let pass = 1; kind === 'organize' || this.m.files.pending(scope); pass++) {
        try {
          await work(this.m.files.view(scope, kind === 'clean'), attempt)
          if (kind === 'organize') return
        } catch (error) {
          if (!(error instanceof Error) || error.message !== 'stale_view' || pass >= 3) throw error
        }
      }
    })
  }

  private canRetire(scope: string) {
    if (!this.m.active(scope) || !this.m.writable()) return false
    const remote = this.m.ctx.get('remoteAccess')
    const registry = workspaceRegistry(this.m.ctx)
    if (!remote || !registry?.list) return true
    // A remote match alone cannot grant access to a disconnected project.
    return registry.list().some((w: { id: string; path: string }) =>
      remote.allows({ kind: 'workspace', id: w.id }) !== false && this.m.projects.boundId(w.path) === scope)
  }

  // Only migrate previously published, unmodified summaries. A title or
  // matching phrase is never enough to classify a user's conversation.
  private oldChecks(view: View) {
    const cobot = this.m.cobot
    if (!cobot?.heartbeatOnly || !this.m.settings().cobotEnabled) return []
    const changed = new Set(view.changed)
    return view.entries.filter(({ kind, source, path, hash, archived }) =>
      kind === 'session' && source.origin === 'schedule' && !archived &&
      !this.checkedSchedules.has(hash) && !changed.has(path) && view.publishedSources?.[path] &&
      cobot.isCoBot(source.sessionId) && this.m.sourceAllowed(source))
  }

  private async quietChecks(view: View) {
    const archive = new Set<string>()
    const candidates = this.oldChecks(view)
    if (!candidates.length) return archive
    const session = await this.m.history.session(candidates[0].source.sessionId).catch(error => {
      // An unavailable historical log must not block today's changes.
      this.m.warn(error, view.scope, 'history')
    })
    if (!session || !this.m.writable(session)) return archive
    const events = session.snapshotEvents()
    const offset = events[0]?.seq ?? 0
    for (const { source, hash, path } of candidates) {
      if (source.sessionId !== session.id || !this.m.sourceAllowed(source)) continue
      const turn = events.slice(source.start - offset, source.end - offset + 1)
      if (turn[0]?.seq === source.start && turn.at(-1)?.seq === source.end &&
        turn.at(-1)?.time === source.time && this.m.cobot?.heartbeatOnly(turn, true) && quietCheck(turn)) archive.add(path)
      else this.checkedSchedules.add(hash)
    }
    return archive
  }

  async organize(scope: string, automatic = false) {
    // A personal erasure never sends another project's text to the requester.
    // Its coordinates already mask reads. Retire local copies once authorized.
    if (scope !== 'global') {
      const { files, state } = this.m
      const deferred = state.write(() => {
        if (files.pending(scope) || !files.inherited(scope).length) return
        const { inherited } = files.view(scope)
        if (!inherited) return
        if (!this.canRetire(scope)) return true
        files.forget(scope, inherited, [], undefined, true)
      })
      if (deferred) return
    }
    if (this.m.files.pending(scope)) return this.cleanup(scope, automatic)
    let providerError: unknown
    await this.writeScope(scope, 'organize', automatic, async (view, attempt) => {
      const ticks = await this.quietChecks(view)
      if (view.rebuild || view.changed.length || view.deleted.length || ticks.size)
        providerError = await this.publish(view, automatic, attempt, ticks)
    })
    if (providerError) throw providerError
  }

  private partition(view: View, primary: string, extra: string[] = []) {
    const parts = summaryParts(view, primary, this.cross)
    const groups = new Map<string, Entry[]>()
    const provider = (entry: Entry) => (this.cross ? primary : (entry.source.provider ?? primary))
    for (const entry of view.entries) {
      const name = provider(entry)
      if (!groups.has(name)) groups.set(name, [])
      groups.get(name)!.push(entry)
    }
    for (const p of [...view.publishedProviders, ...extra]) if (!this.cross && !groups.has(p)) groups.set(p, [])
    if (!groups.size) groups.set(primary, [])
    const keys = new Set([...parts.keys(), ...[...groups.keys()].map(providerKey)])
    // Target a fair share on the next edit to each section. Existing
    // sections retain their original contents while their provider is idle.
    const budget = Math.max(1, Math.floor(2500 / keys.size))
    return { parts, groups, budget, rebuild: view.rebuild || (!!view.summary && !parts.size) }
  }

  private async publish(view: View, automatic: boolean, attempt: Attempt, ticks: Set<string>) {
    const { scope } = view,
      { files, state } = this.m
    const allowed = (e: Entry) => this.m.sourceAllowed(e.source)
    const changedPaths = new Set(view.changed)
    const visible = view.entries.filter(e => e.archived !== 'heartbeat' && allowed(e))
    const edited = changedPaths.has('SUMMARY.md')
    if (!ticks.size && !view.rebuild && !edited && !view.deleted.length && !visible.some((e) => changedPaths.has(e.path))) return
    const removed = [...view.deleted, ...ticks].flatMap(path => view.publishedSources?.[path] ?? [])
    attempt.sources = () => [
      ...visible.filter(e => view.rebuild || changedPaths.has(e.path)).map(e => e.source), ...removed,
    ]
    const primary = this.route(scope)
    if (!primary) throw Error('model_unavailable')
    const { parts, groups, budget, rebuild } = this.partition({ ...view, entries: visible }, primary.provider)
    const privacy = files.privacyVersion(scope)
    // Only advance hashes for inputs a successful call actually received.
    const deferred = new Set(view.entries.filter((e) => e.archived !== 'heartbeat' && !ticks.has(e.path) &&
      (rebuild || changedPaths.has(e.path))).map((e) => e.path))
    const archive = new Map<string, Archive>()
    const decisions: Decision[] = []
    let rewritten = rebuild
    let failure: unknown
    const issues: FailureInfo[] = []
    const completed: (() => Entry[])[] = []
    const failed: Entry[][] = []
    const checks: (() => void)[] = []
    const independent = !rebuild && !edited && !view.deleted.length
    for (const [provider, groupEntries] of groups) {
      const entries = groupEntries.filter(e => !ticks.has(e.path))
      const retiring = groupEntries.filter(e => ticks.has(e.path))
      const key = providerKey(provider)
      const deleted = view.deleted.filter(
        (path) => groups.size === 1 || view.publishedSources?.[path]?.provider === provider
      )
      // Notes are deliberately absent from the public memory map. A filename
      // alone cannot tell the model which claim to remove.
      const reset = rebuild || deleted.some((path) => path.startsWith('notes/') && view.publishedSources?.[path])
      // A note deletion normally rebuilds from scratch. Keep simultaneous
      // owner edits visible only within their authorized provider section.
      const manual = reset && edited && !rebuild
      let summary = reset && !manual ? '' : redact(parts.get(key) ?? '')
      // The old summary may be the only copy of a manual edit. Clean it
      // incrementally, without replaying every session or all archived text.
      for (const { path } of retiring) if (summary.includes(path)) deleted.push(path)
      const changed = entries.filter((e) => reset || changedPaths.has(e.path))
      if (!changed.length && !deleted.length && !edited && !retiring.length) continue
      const job: Job = { scope, kind: 'organize', session: independent ? provider : '' }
      if (independent && automatic && !this.jobs.ready(job)) continue
      attempt.route = undefined
      try {
        const route = this.route(scope, provider)
        if (!route) throw Error('provider_unavailable')
        const index = reset ? [] : catalog(entries.filter((e) => !changedPaths.has(e.path)))
        const regular = entries.filter((e) => e.kind !== 'candidate')
        const updates = changed.filter((e) => e.kind !== 'candidate')
        const seen = new Set(index.map((e) => e.path))
        const call = this.request(scope, route, () => {
          if (!privacy || files.privacyVersion(scope) !== privacy) return false
          // The summary can depend on older sources outside the catalog.
          if (view.summary && !files.publicationCurrent(view)) return false
          const inherited = files.inherited(scope)
          return entries.every((e) =>
            !seen.has(e.path) || (allowed(e) && !inherited.some((range) => overlaps(range, e.source))))
        })
        attempt.route = call.route
        const today = new Date().toISOString().slice(0, 10)
        // Only approved statements cross from private review to public
        // organization. Build the ordered publication batches exactly once.
        const pool = changed.some(e => e.kind === 'candidate') && candidatePool(entries, seen, changedPaths)
        let approved: Entry[] = []
        let resolved: Decision[] = []
        if (pool) {
          const recent = updates.toSorted(byTime).slice(-8).map(e => entryData(e, 0, 500))
          for (const item of recent) seen.add(item.path)
          call.check()
          const review = await this.model({
            ...call,
            kind: 'organize',
            tools: pool.moreCandidates || regular.length ? fileTools(entries, allowed, seen, { ids: pool.ids }) : undefined,
            system: prompts.review,
            input: {
              scope: 'personal', summary: bounded(summary, 5000), changed: recent, today, catalog: index,
              candidates: pool.candidates, moreCandidates: pool.moreCandidates,
            },
          })
          call.check()
          const result = pool.decisions(review)
          approved = result.approved
          resolved = result.decisions
        }

        const project = automatic && scope !== 'global' && entries.length === 1 ? updates[0] : undefined
        const first = !edited && !summary && !deleted.length && !reset && initialSummary(updates, approved, project)
        const direct = first && tokens(first) <= budget
        if (direct) {
          summary = first
          if (project) seen.add(project.path)
        }
        const publicChanges = direct ? [] : [...updates, ...approved].sort(byTime).flatMap(changePages)
        const work = publicChanges.length || deleted.length || edited || (retiring.length && summary)
          ? batches([...publicChanges, ...deleted], item => tokens(JSON.stringify(item))) : []
        // On the next attempt only, split each original batch at most once.
        // Keep single records intact and never retry a failed call in place.
        const last = this.jobs.failure(job)
        const limited = last?.code === 'model_output_limit' && (!last.route ||
          (last.route.provider === route.provider && last.route.model === route.model))
        const groupsToMerge = limited ? work.flatMap(group => {
          if (group.length < 2) return [group]
          const middle = Math.ceil(group.length / 2)
          return [group.slice(0, middle), group.slice(middle)]
        }) : work
        regular.push(...approved)
        const history = new Set<string>()
        for (const group of groupsToMerge) {
          // Only a full session shown to this call can be archived. Catalog
          // entries, search excerpts, notes and other providers stay untouched.
          const reviewed = new Set<string>()
          for (const item of group) {
            if (typeof item === 'string') continue
            seen.add(item.path)
            if (item.kind === 'session' && !item.offset && !item.nextOffset) reviewed.add(item.path)
          }
          call.check()
          const request = {
            ...call,
            kind: 'organize' as const,
            tools: fileTools(regular, allowed, seen, { reviewed }),
            system: (scope === 'global' ? prompts.personal : prompts.organize) +
              (limited ? '\nThe previous output hit its limit. Merge related facts into a concise complete summary. Avoid listing each change.' : '') +
              (retiring.length ? '\nRemove old automatic heartbeat instructions and no-change entries. Preserve manual facts, corrections and user-defined reminders.' : ''),
            input: {
              scope: scope === 'global' ? 'personal' : 'project',
              summary: bounded(summary, 5000),
              summaryBudget: budget,
              summaryEdited: edited,
              ...(manual &&
                groups.size === 1 &&
                !this.cross && {
                  beforeEdit: files.beforeEdit(view),
                }),
              deleted: group.filter((e) => typeof e === 'string'),
              changed: group.filter((e) => typeof e !== 'string'),
              today,
              catalog: index,
            },
          }
          const result = await this.model(request)
          call.check()
          summary = await summaryOf(this.model, request, result.summary, budget, seen)
          if (Array.isArray(result.archive))
            for (const path of result.archive) if (reviewed.has(path)) history.add(path)
        }
        if (approved.length && !summary) throw Error('invalid_adoption')
        if (reset || direct || work.length) {
          parts.set(key, summary)
          rewritten = true
        }
        for (const path of seen) deferred.delete(path)
        for (const { path } of retiring) archive.set(path, 'heartbeat')
        for (const path of history) archive.set(path, 'history')
        decisions.push(...resolved)
        checks.push(call.check)
        this.jobs.providerResult(scope, provider)
        // Count each processed file once across all pages. A review can also
        // revisit candidates that were set aside during an earlier publication.
        completed.push(() => entries.filter(e =>
          seen.has(e.path) && (reset || changedPaths.has(e.path) || e.kind === 'candidate')))
      } catch (error) {
        // Changes to the whole summary must commit together.
        if (!independent || (!changed.length && !retiring.length) || files.pending(scope) || this.m.stop.signal.aborted ||
          errorCode(error) === 'model_cancelled') throw error
        const issue = this.jobs.providerResult(scope, provider, error, attempt.route)
        if (issue) issues.push(issue)
        failed.push(changed)
        this.m.warn(error, scope, 'organize')
        failure = error
      }
    }
    attempt.route = undefined
    // Deleting an unpublished candidate has no owning summary to rewrite.
    const canPublish = checks.length > 0 || view.rebuild || view.deleted.length > 0
    if (!canPublish && !failure) return
    const changed = canPublish ? state.write(() => {
      for (const check of checks) check()
      if (archive.size) for (const { path, source } of view.entries) {
        if (archive.has(path) && !this.m.writable(this.m.ctx.agents.get(source.sessionId)?.session))
          archive.delete(path)
      }
      return files.publish(view, rewritten ? combine(parts) : view.summary, { deferred, decisions, archive })
    }) : undefined
    attempt.sources = undefined
    this.m.activity.record(() => {
      const updates = completed.flatMap(group => group())
      // Retain individual causes alongside the earliest retry for the batch.
      const retry = issues.flatMap(issue => issue.retry ? [issue.retry] : [])
      const issue = issues.length === 1 ? issues[0] : retry.length ? { retry: Math.min(...retry) } :
        issues.length && issues.every(i => i.paused) ? { paused: true as const } : {}
      return {
        kind: 'organize', scope, started: attempt.started, ...issue, ...(issues.length > 1 && { issues }), changed,
        status: failure ? (canPublish ? 'partial' : 'failed') : 'complete',
        sources: [...updates.concat(failed.flat()).map(e => e.source), ...removed],
        summaries: updates.filter(e => e.kind === 'session').length,
        notes: updates.filter(e => e.kind === 'note').length,
        candidates: updates.filter(e => e.kind === 'candidate').length,
        adopted: decisions.filter(([, statement]) => statement !== null).length,
      }
    })
    return failure
  }

  forget(
    scope: string,
    blocked: Range[],
    requests: Range[],
    { route, description, restateMissing, selected }: ForgetOptions = {}
  ) {
    const { files, state } = this.m
    const scopes = [...new Set([scope, 'global'])]
    state.write(() => {
      for (const r of blocked)
        if (r.end === Number.MAX_SAFE_INTEGER) {
          const key = 'privacy:' + r.sessionId
          state.set(key, [...new Set([...state.get<string[]>(key, []), ...scopes])])
        }
      // Issue the personal mask first so this project can bind its pending
      // cleanup to that generation under the same writer lock.
      for (const target of scopes.toReversed()) {
        for (const request of requests)
          state.set(requestKey(target, request), { scope, provider: route?.provider, restateMissing })
        files.forget(target, blocked, requests, selected?.scope === target ? selected.path : undefined)
        if (route) this.m.rememberRoute(target, route)
      }
    })
    this.m.mobile?.reconcile()
    this.m.skills.purge()
    if (requests.length || selected || blocked.some((r) => this.m.cobot?.isCoBot(r.sessionId))) this.m.cobot?.clearPlan()
    return this.cleanTargets(scopes, requests[0] && { range: requests[0], description })
  }

  private async cleanTargets(scopes: string[], hint?: Hint) {
    // Run both scopes even if one provider is unavailable. Project cleanup
    // goes first so that personal copies inherit newly identified ranges.
    for (const target of scopes) await this.cleanup(target, false, hint).catch(() => {})
    if (scopes.some((target) => this.m.files.pending(target))) throw Error('cleanup_pending')
  }

  async cleanup(scope: string, automatic = false, hint?: Hint) {
    let rebuild = false
    await this.writeScope(scope, 'clean', automatic, async (view, attempt) => {
      if (await this.cleanScope(view, attempt, hint)) rebuild = true
      if (view.ledger?.pending) this.m.activity.record(() => ({ kind: 'clean', scope, started: attempt.started }))
    })
    if (rebuild && !this.m.stop.signal.aborted) await this.organize(scope, automatic)
  }

  // Descriptions are recoverable from the host tool call. The privacy
  // ledger stores coordinates only, including after an interrupted request.
  private async instruction(scope: string, range: Range, hint?: Hint) {
    const key = requestKey(scope, range)
    let description = hint && requestKey(scope, hint.range) === key ? hint.description : undefined
    const source = this.m.state.get<RequestSource | undefined>(key, undefined)
    const log = await this.m.history.session(range.sessionId)
    const events = log?.snapshotEvents().filter((e) => e.seq >= range.start && e.seq <= range.end) ?? []
    const messages = events.filter(human).map(e => ({ seq: e.seq, text: redact(messageText(e.data)) }))
    if (!messages.length) {
      if (!log && source?.scope && this.m.permits(range.sessionId) && this.m.ctx.get('sessionQuery')?.readSession)
        return { missing: source.scope }
      throw Error('request_unavailable')
    }
    for (const e of events) {
      if (e.type === 'tool/call' && e.data.name === 'memory_note' && e.data.arguments) {
        try {
          const args = JSON.parse(e.data.arguments)
          if (args.action === 'forget' && typeof args.description === 'string')
            description = args.description.slice(0, 512)
        } catch {
          /* an invalid call cannot supply a hint */
        }
      }
    }
    const provider =
      events.findLast((e) => e.type === 'assistant/message')?.data.message?.source?.provider ?? source?.provider
    if (!messages.some(m => m.text.trim())) throw Error('request_unavailable')
    return { provider, replaces: source?.restateMissing ? source.scope : undefined,
      messages, hint: description && redact(description) }
  }

  private async cleanScope(view: View, attempt: Attempt, hint?: Hint) {
    const { files, history } = this.m
    const { scope } = view
    if (!view.ledger?.pending) return false
    const { blocked, requests, erase } = view.ledger.pending
    const commit = (summary: string | null, edits: Record<string, string>, found: Range[] = []) =>
      this.m.state.write(() => {
        const turns = (source: Range) =>
          history.list(scope, false, source.sessionId).filter((s) => overlaps(s.source, source))
        const { reextract, blocked, rebuild } = files.clean(view, summary, edits, found, {
          multipleTurns: (s) => turns(s).length > 1,
        })
        history.finishBlocked(scope, blocked)
        this.m.skills.purge()
        for (const source of reextract) {
          const surviving = turns(source).filter((s) => history.authorized(s))
          if (surviving.length) {
            history.done(surviving, false)
            this.schedule(scope, source.sessionId, 0)
          }
        }
        for (const r of requests) this.m.state.set(requestKey(scope, r), undefined)
        return rebuild
      })
    const affected = (e: Entry) => blocked.some((r) => overlaps(e.source, r))
    if (view.ledger.pending.inherited) {
      if (!this.canRetire(scope) || view.entries.some(e => affected(e) && !this.m.sourceAllowed(e.source)))
        throw Error('access_changed')
      return commit(null, {})
    }
    const historyRows = requests.length ? history.list(scope).filter((s) => history.authorized(s, true)) : []
    if (
      (!requests.length && !view.entries.some(affected)) ||
      (!view.summary && !view.entries.length && !historyRows.length)
    ) {
      return commit(view.rebuild ? null : view.summary, {})
    }
    const primary = this.route(scope)
    if (!primary) throw Error('model_unavailable')
    const pending = await Promise.all(requests.map((r) => this.instruction(scope, r, hint)))
    // Global cleanup can contain requests from several projects. Only an
    // explicit, later restatement in the original scope can replace a lost log.
    const missing = new Set<string>()
    const instructions = pending.flatMap((item) => {
      if (item.replaces) missing.delete(item.replaces)
      if (item.missing === undefined) return [item]
      missing.add(item.missing)
      return []
    })
    if (missing.size) throw Error('request_unavailable')
    const providers = new Set(
      [...instructions, ...historyRows.map((s) => s.source)].map((s) => s.provider ?? primary.provider)
    )
    const { parts, groups, budget, rebuild } = this.partition(view, primary.provider, [...providers])
    const edits: Record<string, string> = {}
    const found: Range[] = []
    const terms = new Set<string>()
    const checks: (() => void)[] = []
    const ownsRequest = (p: string) =>
      instructions.filter((item) => this.cross || (item.provider ?? primary.provider) === p)
    // Never forward a user's erasure message to another provider. Search the
    // other provider's own data locally using terms chosen by the first model.
    const ordered = [...groups].sort(([a], [b]) => ownsRequest(b).length - ownsRequest(a).length)
    for (const [provider, entries] of ordered) {
      const key = providerKey(provider)
      let summary = parts.get(key) ?? ''
      const ownRequests = ownsRequest(provider)
      const raw = historyRows.filter((s) => this.cross || (s.source.provider ?? primary.provider) === provider)
      const inspect = async (query: string, offset = 0) => {
        if (!query.trim() || query.length > 512) throw Error('invalid_query')
        // Skip empty scan pages locally. A long history of unrelated sessions
        // should not consume the model's tool budget.
        for (;;) {
          this.m.stop.signal.throwIfAborted()
          const page = await history.searchRanges(scope, query, provider, offset)
          if (page.partial) throw Error('history_unavailable')
          if (page.records.length || page.nextOffset === undefined) return page
          offset = page.nextOffset
        }
      }
      const allowed = (e: Entry) => this.m.sourceAllowed(e.source)
      const ownTerms = new Set<string>()
      for (const query of terms) {
        const needle = query.toLowerCase()
        const match = (body: string) => {
          const at = body.toLowerCase().indexOf(needle)
          if (at < 0) return false
          ownTerms.add(body.slice(at, at + query.length))
          return true
        }
        const matchesFile = (e: Entry) => allowed(e) && (match(redact(e.body)) || match(redact(e.evidence ?? '')))
        if (match(redact(summary)) || entries.some(matchesFile)) continue
        if (raw.length) (await inspect(query)).records.some(({ excerpt }) => match(excerpt))
      }
      const touched = entries.filter(affected)
      if (!ownRequests.length && !ownTerms.size && !touched.length) continue
      attempt.route = undefined
      const route = this.route(scope, provider)
      if (!route) throw Error('provider_unavailable')
      const targets = entries.filter((e) => erase?.includes(digest(e.path)))
      const selected = [...new Set([...targets, ...touched, ...entries.toReversed()])].filter(allowed).slice(0, 8)
      const seen = new Set([...targets, ...selected].map((e) => e.path))
      const shown: Segment[] = []
      const call = this.request(scope, route, () => {
        const inherited = files.inherited(scope)
        return files.pending(scope) &&
          (!view.summary || files.publicationCurrent(view)) &&
          requests.every((r) => this.m.permits(r.sessionId)) &&
          shown.every((s) => history.authorized(s, true)) &&
          entries.every(e => !seen.has(e.path) || (allowed(e) && !inherited.some(r => overlaps(r, e.source))))
      })
      attempt.route = call.route
      checks.push(call.check)
      const tools = fileTools(entries, allowed, seen, { cleanup: true })
      const queries = new Set<string>()
      if (ownRequests.length || (ownTerms.size && raw.length))
        tools.search_turns = {
          description:
            'Read matching original turns, including unpublished work. Literal query, page with nextOffset. Search never erases anything. Select relevant ids in eraseTurns.',
          fields: ['query'],
          page: true,
          run: async ({ query, offset }) => {
            call.check()
            if (!queries.has(query) && queries.size >= 12) throw Error('invalid_query')
            queries.add(query)
            if (ownRequests.length) terms.add(query)
            const page = await inspect(query, Number(offset ?? 0))
            const records = page.records.map(({ segment, role, excerpt }) => ({
              id: shown.push(segment),
              role,
              excerpt,
            }))
            call.check()
            return { records, nextOffset: page.nextOffset }
          },
        }
      const order = erasureInput(ownRequests, tools, call.check)
      const request = {
        ...call,
        kind: 'clean' as const,
        tools,
        system: prompts.clean,
        input: {
          scope: scope === 'global' ? 'personal' : 'project',
          ...order.input,
          relatedTerms: [...ownTerms],
          ...(targets.length && { eraseFiles: targets.map((e) => e.path) }),
          summary: bounded(redact(summary), 5000),
          summaryBudget: budget,
          files: selected.map((e) => entryData(e, 0, 1100, true)),
          blocked: touched
            .filter(allowed)
            .slice(0, 32)
            .map((e) => e.source),
          historyAvailable: !!raw.length,
          catalog: catalog(entries.filter(allowed)),
        },
      }
      const answer = await this.model(request)
      call.check()
      if (
        answer.complete !== true ||
        !answer.edits ||
        typeof answer.edits !== 'object' ||
        Array.isArray(answer.edits)
      )
        throw Error('cleanup_pending')
      order.verify(answer)
      const ids = answer.eraseTurns ?? (!shown.length ? [] : undefined)
      if (!Array.isArray(ids)) throw Error('invalid_erasure')
      for (const id of ids) {
        if (!Number.isSafeInteger(id) || id < 1 || id > shown.length) throw Error('invalid_erasure')
        found.push(shown[id - 1].source)
      }
      for (const [path, value] of Object.entries(answer.edits)) {
        if (!seen.has(path)) throw Error('unknown_entry')
        const entry = entries.find((e) => e.path === path)!
        const body = markdown(value)
        // Repeating an unchanged file is not an edit. Treating it as
        // one would block its source. A note can still need its quote removed.
        if (entry.evidence || body !== entry.body.trim()) entry.body = edits[path] = body
      }
      if (
        (ownRequests.length || ownTerms.size) &&
        !queries.size &&
        ((ownRequests.length && groups.size > 1) ||
          raw.some((s) => !entries.some((e) => Object.hasOwn(edits, e.path) && overlaps(e.source, s.source))))
      )
        throw Error('history_search_required')
      // Cleanup can redact an existing summary, never create a new
      // one from the request, private evidence or search results.
      if (summary) summary = await summaryOf(this.model, request, answer.summary, budget, seen)
      parts.set(key, summary)
    }
    for (const check of checks) check()
    return commit(rebuild ? null : combine(parts), edits, found)
  }
}
