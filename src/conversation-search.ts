import { connectorOrigin } from './cobot-ledger.ts'
import type { AssistantFrame } from './cobot-stream.ts'
import { digest, inside } from './domain.ts'
import { overlaps, type Range, type Source } from './files.ts'
import { messageText, type HostEvent, type Session } from './host.ts'
import type { ModelRoute } from './model.ts'
import { redact } from './redact.ts'
import type { ProjectMemory } from './service.ts'

export const contextKind = 'cobot-memory-context'
// readSession validates and copies the whole log before we can filter it.
// JSONL reports bytes, SQLite reports events. Bound both across a search page.
const coldSearchBytes = 128 * 1024 * 1024
const coldSearchEvents = 100_000

export type Segment = {
  scope: string
  source: Source
  createdAt: number
  workspace?: string
  route?: ModelRoute
}
export const ref = (scope: string, session: string) => digest(JSON.stringify([scope, session]))
// A stable locator, never a capability. The reader still has to pass the
// same per-segment checks as a normal conversation search.
export function sourceRef(scope: string, source: Range) {
  return [ref(scope, source.sessionId), source.start, source.end].join('.')
}

export function human(e: HostEvent) {
  return (
    e.type === 'user/message' &&
    e.data.source?.kind === 'user' &&
    e.data.source.principal === undefined &&
    !e.sourceEventSeqs?.length
  )
}

// DSH uses contiguous sequence numbers. A turn slice can start after zero.
function slice(events: HostEvent[], range: Pick<Range, 'start' | 'end'>) {
  const offset = events[0]?.seq ?? 0
  return events.slice(range.start - offset, range.end - offset + 1)
}

// A provider can fail before committing a reply. Count visible partial text
// as activity without replaying attempt frames as evidence or retaining them.
function hasOutcome({ type, data }: HostEvent) {
  if (type.startsWith('tool/') || type === 'plugin:cobot/notification') return true
  if (type !== 'assistant/message' && type !== 'assistant/attempt') return false
  if (messageText(data.message).trim() || data.message?.content?.some(b => b.type === 'tool-call')) return true
  return 'stream' in data && Array.isArray(data.stream) && data.stream.some((frame: AssistantFrame) => {
    if (frame?.type !== 'chunk') return false
    const { chunk } = frame
    const text = chunk?.type === 'text-delta' ? chunk.text
      : chunk?.type === 'block-end' && chunk.block?.type === 'text' ? chunk.block.text : undefined
    return typeof text === 'string' && text.trim().length > 0
  })
}

function derivedCall({ name, arguments: args }: HostEvent['data']) {
  if (name?.startsWith('memory_') || name === 'conversation_search') return true
  if (name === 'skill') {
    try {
      return String((typeof args === 'string' ? JSON.parse(args) : args)?.name).startsWith('cobot-learned-')
    } catch { return true }
  }
  if (name !== 'cobot_task' && name !== 'cobot_schedule') return false
  try {
    const { action } = typeof args === 'string' ? JSON.parse(args) : args
    return action === 'list' || (name === 'cobot_task' && (action === 'status' || action === 'resume'))
  } catch {
    return true // Do not replay a result whose scope is unknown.
  }
}

// A tool result can be a copy of another session or a since-forgotten file.
// Apply the same provenance check to history, extraction and live task status.
export function evidenceEvents(events: HostEvent[]) {
  const calls = new Map<string | undefined, HostEvent>()
  const derived = new Set<HostEvent>()
  for (const e of events) {
    const { type, data } = e
    if (type === 'turn/start') calls.clear()
    if (type === 'tool/call') {
      calls.set(data.callId, e)
      if (derivedCall(data)) derived.add(e)
    } else if (type === 'tool/ptc-dispatch-start' || type === 'tool/ptc-dispatch') {
      // One run_code result may combine several children. Its script may
      // also contain the lookup terms. Exclude both without parsing code.
      if (!derivedCall(data)) continue
      derived.add(e)
      const id = 'rootCallId' in data ? data.rootCallId : 'parentCallId' in data && data.parentCallId
      const parent = typeof id === 'string' && calls.get(id)
      if (parent) derived.add(parent)
    } else if (type === 'tool/result') {
      const { message } = data
      const id = message?.source?.callId ?? message?.toolCallId ?? data.callId
      const call = calls.get(id)
      calls.delete(id)
      if (
        !call ||
        derived.has(call) ||
        (message?.toolCallId && message.toolCallId !== id) ||
        (e.sourceEventSeqs && (e.sourceEventSeqs.length !== 1 || e.sourceEventSeqs[0] !== call.seq))
      )
        derived.add(e)
    }
  }
  // The file reference is useful evidence of a read. Never replay its result.
  return events.filter((e) => !derived.has(e) || (e.type === 'tool/call' && e.data.name === 'memory_read'))
}

// Unmasked passages never leave this module. A privacy search can match
// an omitted value locally, but only redacted context leaves the scan.
function evidence(events: HostEvent[], range: Range, inputsOnly = false) {
  return evidenceEvents(slice(events, range)).flatMap((e) => {
    if (inputsOnly && e.type !== 'user/message') return []
    let role: string, text: string
    if (e.type === 'user/message') {
      const kind = e.data.source?.kind
      if (human(e)) role = 'user'
      else if (kind === 'cobot' || kind === 'schedule' || kind === 'goal') role = kind
      else return [] // Never replay superseded memory context.
      text = messageText(e.data)
    } else if (e.type === 'assistant/message') {
      role = 'assistant'
      text = messageText(e.data.message)
    } else if (e.type === 'tool/call') {
      role = 'tool-call'
      let args = e.data.arguments ?? ''
      // A desktop preview is a display hint, not a second piece of evidence.
      if (e.data.name === 'cobot_notify') {
        try {
          const { preview, ...notice } = JSON.parse(args)
          if (preview !== undefined) args = JSON.stringify(notice)
        } catch { args = '' }
      }
      text = (e.data.name ?? '') + ' ' + args
    } else if (e.type === 'tool/result') {
      role = e.data.message?.isError || e.data.error ? 'tool-error' : 'tool-result'
      text = messageText(e.data.message)
    } else return []
    return text ? [{ seq: e.seq, role, text }] : []
  })
}

export function passages(events: HostEvent[], range: Range, inputsOnly = false) {
  return evidence(events, range, inputsOnly).map((part) => ({ ...part, text: redact(part.text) }))
}

// CoBot may repeat a workspace fact in a later turn without another tool call.
// Its earlier context remains relevant until the host retires that context.
export function exposed(memory: ProjectMemory, session: string, events: HostEvent[], target: string, end: number) {
  const { cobot } = memory
  if (!cobot) return true
  const reset = events.findLast(
    (e) => e.seq <= end && e.type === 'user/message' && e.data.source?.kind === 'cobot-revoked'
  )
  return cobot
    .origins(session, reset?.seq ?? 0, end)
    .some((root) => target === 'global' || connectorOrigin(root) || !cobot.allowed(root) || memory.projects.boundId(root) !== target)
}

type Passage = ReturnType<typeof passages>[number]

// Keep short turns intact. A literal query in a large log should land on
// the hit immediately. Its sessionRef remains available for full replay.
function* hits(parts: Passage[], needle: string) {
  if (!needle) return yield* parts
  if (parts.reduce((n, part) => n + part.text.length, 0) <= 4000) {
    if (parts.some((p) => p.text.toLowerCase().includes(needle))) yield* parts
    return
  }
  for (const part of parts) {
    const lower = part.text.toLowerCase()
    for (let at = lower.indexOf(needle); at !== -1; ) {
      let from = Math.max(0, at - 400),
        to = at + needle.length + 400
      if (/[\uDC00-\uDFFF]/u.test(part.text[from])) from--
      if (/[\uD800-\uDBFF]/u.test(part.text[to - 1])) to++
      yield { ...part, text: part.text.slice(from, to) }
      at = lower.indexOf(needle, to)
    }
  }
}

function* pages(parts: Iterable<Passage>) {
  let page: Passage[] = [],
    size = 0
  for (const part of parts) {
    for (let start = 0; start < part.text.length; ) {
      let end = Math.min(part.text.length, start + 10000)
      while (JSON.stringify(part.text.slice(start, end)).length > 11000) end = start + Math.floor((end - start) / 2)
      if (end < part.text.length && /[\uD800-\uDBFF]/u.test(part.text[end - 1])) end--
      const piece = { ...part, text: part.text.slice(start, end) }
      const length = JSON.stringify(piece).length + 1
      if (page.length && size + length > 11500) {
        yield page
        page = []
        size = 0
      }
      page.push(piece)
      size += length
      start = end
    }
  }
  if (page.length) yield page
}

// Only coordinates and provenance are queued. The host log remains the
// authority for the content of a conversation, including cold sessions.
export class History {
  private memory: ProjectMemory
  // DSH snapshots are immutable prefixes. Cache only the sparse directory
  // events for one snapshot, never a copy of the conversation text.
  private changes = new WeakMap<HostEvent[], HostEvent[]>()
  constructor(memory: ProjectMemory) {
    this.memory = memory
    memory.state.db.exec(`CREATE TABLE IF NOT EXISTS segments (
      session TEXT, first INTEGER, scope TEXT, at INTEGER, metadata TEXT NOT NULL, done INTEGER DEFAULT 0,
      PRIMARY KEY(session,first,scope)
    );
    CREATE INDEX IF NOT EXISTS recent ON segments(scope,at DESC);
    CREATE INDEX IF NOT EXISTS pending_turns ON segments(scope,at DESC,first DESC,session) WHERE done=0`)
  }

  async session(id: string): Promise<Session | undefined> {
    const { ctx } = this.memory
    if (!this.memory.permits(id)) return
    const live = ctx.agents.get(id)?.session
    if (live?.id === id) return live
    let result
    try {
      result = await ctx.get('sessionQuery')?.readSession?.(id)
    } catch (error) {
      // A deleted transcript has no more passages to process or search.
      // Propagate other read failures for retry instead of losing a turn.
      if ((error as NodeJS.ErrnoException)?.code === 'SESSION_QUERY_SESSION_NOT_FOUND') return
      throw error
    }
    if (!result?.session || result.session.id !== id || !this.memory.permits(id)) return
    // readSession returns the complete, validated log, including its inherited
    // prefix. DSH folds it once and uses seq/eventAt on later policy checks.
    const events: HostEvent[] = result.events
    return {
      id,
      header: result.session,
      inheritedEventCount: result.inheritedEventCount ?? 0,
      seq: events.length,
      eventAt: seq => events[seq],
      snapshotEvents: (from = 0, to = events.length) =>
        from === 0 && to === events.length ? events : events.slice(from, to),
    }
  }

  // Notes written mid-turn and summaries captured at turn/end must agree
  // about the speaker's session, delegation and actual model provider.
  provenance(sessionId: string, events: HostEvent[]) {
    const { ctx, cobot } = this.memory
    const model = events.findLast((e) => e.type === 'assistant/message')?.data.message?.source
    const route =
      model?.provider && model.model
        ? { provider: model.provider, model: model.model }
        : ctx.agents.get(sessionId)?.model?.current()
    const taskId = cobot?.taskId(sessionId)
    const source = {
      sessionId,
      start: events[0].seq,
      end: events.at(-1)!.seq,
      ...(taskId && { taskId }),
      ...(cobot?.isCoBot(sessionId) && { cobot: true as const }),
      ...(route && { provider: route.provider }),
    }
    return { source, route }
  }

  private segment(session: Session, events: HostEvent[], cwd?: string, historical = false): Segment | undefined {
    const m = this.memory,
      id = session.id,
      first = events[0],
      last = events.at(-1)
    if (
      first?.type !== 'turn/start' ||
      last?.type !== 'turn/end' ||
      first.data.turn !== last.data.turn ||
      session.header.origin === 'subagent' ||
      first.seq < session.inheritedEventCount ||
      events.some(
        (e) =>
          e.type === 'workspace-root/change' || (e.type === 'user/message' && e.data.source?.principal !== undefined)
      )
    )
      return
    const { source, route } = this.provenance(id, events)
    const { cobot } = source
    let workspace = m.cobot?.workspace(id)
    const inputs = events.filter((e) => e.type === 'user/message')
    if (cobot) {
      if (inputs.some((e) => e.data.source?.kind === 'schedule' && !m.cobot!.knownDelivery(e))) return
      const origins = m.cobot!.origins(id, first.seq, last.seq)
      if (origins.length > 1 || origins.some(connectorOrigin)) return // Mixed narratives stay out of personal history.
      workspace = origins[0]
    }
    // Only a delegated session inherits the assigning bot's grant. A workspace
    // origin in the main assistant's own transcript still uses its own grants.
    if (workspace && !m.cobot?.allowed(workspace, cobot ? undefined : id)) return
    const location =
      workspace ?? (cobot ? undefined : (cwd ?? session.header.cwd ?? m.ctx.workingDirectory.get(session)))
    if (location && inside(m.state.directory, location)) return
    const project = location && m.project(location)
    if (!project && (!cobot || workspace)) return
    if (workspace && !cobot && (!cwd || !(m.cobot?.location?.(id, workspace, cwd, historical) ?? cwd === workspace))) return
    const schedule = inputs.some((e) => e.data.source?.kind === 'schedule')
    const delegated = inputs.some((e) => ['cobot', 'goal'].includes(e.data.source?.kind ?? ''))
    const direct = inputs.some(human)
    if (!schedule && !delegated && !direct) return
    if (!workspace && inputs.some((e) => e.data.source?.kind === 'cobot')) return
    const scope = project ? project.id : 'global'
    return {
      scope,
      workspace,
      createdAt: session.header.createdAt,
      ...(route && { route: { provider: route.provider, model: route.model } }),
      source: {
        ...source,
        time: last.time ?? session.header.createdAt,
        origin: direct ? 'user' : schedule ? 'schedule' : 'cobot',
        ...(project && { project: project.id }),
      },
    }
  }

  authorized(segment: Segment, recording = false) {
    const { scope, source, workspace } = segment,
      m = this.memory
    if (!m.active(scope) || !m.sourceAllowed(source)) return false
    if (workspace && (!m.cobot?.allowed(workspace, source.cobot ? undefined : source.sessionId) ||
      m.project(workspace)?.id !== scope)) return false
    if (!recording && m.files.pending(scope)) return false
    return !m.ranges(scope).some((r) => overlaps(r, source))
  }

  private cwd(session: Session, events: HostEvent[], start: number) {
    let changes = this.changes.get(events)
    if (!changes) {
      changes = events.filter((e) => e.type === 'workspace-root/change')
      this.changes.set(events, changes)
    }
    return changes.findLast((e) => e.seq < start)?.data.cwd ?? session.header.cwd
  }

  valid(session: Session, segment: Segment, events = session.snapshotEvents(), duringCleanup = false): boolean {
    const { source, scope, createdAt } = segment
    const live = this.memory.ctx.agents.get(session.id)?.session
    if (live && live !== session) return false
    if (session.id !== source.sessionId || createdAt !== session.header.createdAt) return false
    if (!this.authorized(segment, duringCleanup)) return false
    const turn = slice(events, source)
    const current = this.segment(session, turn, this.cwd(session, events, source.start), true)
    if (
      !current ||
      current.scope !== scope ||
      current.source.cobot !== source.cobot ||
      current.workspace !== segment.workspace ||
      current.source.start !== source.start ||
      current.source.end !== source.end ||
      current.source.time !== source.time ||
      current.source.origin !== source.origin ||
      current.source.taskId !== source.taskId
    )
      return false
    return (
      this.memory.settings().allowCrossProvider ||
      !turn.some(
        (e) =>
          e.type === 'assistant/message' &&
          e.data.message?.source?.provider &&
          e.data.message.source.provider !== source.provider
      )
    )
  }

  // A directory may now contain a different repository while the old chat
  // is still open. Only an explicit host workspace switch changes its scope.
  belongs(session: Session, scope: string, through = Number.MAX_SAFE_INTEGER) {
    const prior = this.memory.state.db
      .prepare('SELECT first,scope FROM segments WHERE session=? AND first<=? ORDER BY first DESC LIMIT 1')
      .get(session.id, through)
    return (
      !prior ||
      prior.scope === scope ||
      session
        .snapshotEvents()
        .some((e) => e.seq > Number(prior.first) && e.seq < through && e.type === 'workspace-root/change')
    )
  }

  passages(events: HostEvent[], { scope, source }: Segment) {
    return passages(events, source, source.cobot && exposed(this.memory, source.sessionId, events, scope, source.end))
  }

  emptyFailure(events: HostEvent[], { source }: Segment) {
    const end = events[source.end - (events[0]?.seq ?? 0)]
    return end?.type === 'turn/end' && end.data.reason?.kind === 'error' && !slice(events, source).some(hasOutcome)
  }

  // Keep raw history intact for source checks and erasure. If the owner steers
  // a running heartbeat, start learning at the first non-heartbeat input.
  extractionPassages(events: HostEvent[], segment: Segment) {
    const { source } = segment
    const cobot = this.memory.cobot
    // Earlier versions indexed silent checks. Skip them on queue recovery
    // and ordinary searches while keeping direct source lookups available.
    if (source.cobot && source.origin === 'schedule' && cobot?.silentHeartbeat?.(slice(events, source))) return []
    const parts = this.passages(events, segment)
    if (!source.cobot || !cobot?.scheduleForMemory || !parts.some(part => part.role === 'schedule')) return parts
    const result: Passage[] = []
    for (const part of parts) {
      if (part.role === 'schedule') {
        const event = events[part.seq - events[0].seq]
        const text = cobot.scheduleForMemory(event)
        if (text !== '') result.push(text === undefined ? part : { ...part, text: redact(text) })
      } else if (source.origin !== 'user' || result.length || part.role === 'user') result.push(part)
    }
    return result
  }

  private record(segment: Segment, state: 'pending' | 'recovered' | 'skipped') {
    const m = this.memory
    // A pending cleanup suspends reads. Still queue coordinates of unrelated
    // turns so they can be summarized once that cleanup finishes.
    if (!this.authorized(segment, true)) return
    const { scope, source } = segment
    m.state.db
      .prepare('INSERT OR IGNORE INTO segments VALUES (?,?,?,?,?,?)')
      .run(source.sessionId, source.start, scope, source.time, JSON.stringify(segment), +(state !== 'pending'))
    if (state !== 'skipped' && segment.route) m.rememberRoute(scope, segment.route)
    if (state === 'pending') return segment
  }

  capture(session: Session, end: HostEvent, events = session.snapshotEvents()) {
    if (end.type !== 'turn/end' || !this.memory.writable(session)) return
    const first = events.findLast((e) => e.type === 'turn/start' && e.seq <= end.seq)
    if (!first) return
    const turn = slice(events, { start: first.seq, end: end.seq })
    const segment = this.segment(session, turn, this.cwd(session, events, first.seq))
    // Only genuine outcomes should compete with personal or project knowledge.
    if (segment?.source.cobot && segment.source.origin === 'schedule' && this.memory.cobot?.silentHeartbeat?.(turn)) return
    // Keep source coordinates for history and erasure, but don't schedule a
    // model call or let a failed, unanswered request replace the working route.
    if (!segment || (!segment.source.cobot && !this.belongs(session, segment.scope, segment.source.start))) return
    const pending = this.record(segment, this.emptyFailure(turn, segment) ? 'skipped' : 'pending')
    // Only a committed reply identifies a working model. The selected route
    // may be a fallback, and an attempt can still fail after emitting text.
    if (pending && end.data.reason?.kind === 'completed') {
      const reply = turn.findLast(e => e.type === 'assistant/message')?.data.message
      const { provider, model } = reply?.source ?? {}
      if (provider && model && !reply?.isError && messageText(reply).trim())
        this.memory.pipeline.jobs.modelSucceeded({ provider, model })
    }
    return pending
  }

  // The host balances interrupted cold sessions with synthetic turn/end
  // events. Close privacy ranges against the requesting turn, even when the
  // user asked to include earlier turns in that range.
  private async finishInterrupted() {
    const m = this.memory
    for (const scope of m.files.scopes()) {
      for (const range of m.files.ranges(scope)) {
        if (range.end !== Number.MAX_SAFE_INTEGER) continue
        const session = await this.session(range.sessionId).catch(() => undefined)
        if (!session || !m.writable(session)) continue
        const trigger = range.openAt ?? range.start
        const end = session.snapshotEvents().find((e) => e.type === 'turn/end' && e.seq >= trigger)
        if (end) m.files.finishTurn(scope, range.sessionId, end.seq)
      }
    }
  }

  async recover() {
    const m = this.memory
    await this.finishInterrupted()
    if (m.state.get('indexed', false)) return
    // After state loss we cannot infer when memory was disabled. Only a
    // surviving session summary proves the corresponding turns were admitted.
    const covered = new Map<string, Source[]>()
    for (const scope of m.files.scopes()) {
      for (const { kind, source } of m.files.view(scope, true).entries) {
        if (kind !== 'session' || (source.project ?? 'global') !== scope || !m.sourceAllowed(source)) continue
        if (!covered.has(source.sessionId)) covered.set(source.sessionId, [])
        covered.get(source.sessionId)!.push(source)
      }
    }
    let complete = true
    for (const [id, sources] of covered) {
      if (!m.active('global')) return
      const session = await this.session(id).catch(() => {
        complete = false
        return undefined
      })
      if (!session || !m.writable(session)) continue
      const events = session.snapshotEvents()
      let start = -1
      for (const event of events) {
        if (event.type === 'turn/start') start = event.seq
        if (event.type !== 'turn/end' || start < 0) continue
        const range = { start, end: event.seq }
        start = -1
        const known = sources.find((r) => r.start <= range.start && r.end >= range.end)
        if (!known) continue
        const segment = this.segment(session, slice(events, range), this.cwd(session, events, range.start), true)
        if (segment && segment.source.project === known.project && segment.source.taskId === known.taskId)
          this.record(segment, 'recovered')
      }
    }
    if (complete) m.state.set('indexed', true)
  }

  list(scope: string, pending = false, sessionId?: string, limit = -1, offset = 0): Segment[] {
    const rows = this.memory.state.db
      .prepare(
        `SELECT metadata FROM segments WHERE scope=? ${pending ? 'AND done=0' : ''}
         AND (? IS NULL OR session=?) ORDER BY at DESC, first DESC, session LIMIT ? OFFSET ?`
      )
      .all(scope, sessionId ?? null, sessionId ?? null, limit, offset)
    return rows.map((row) => JSON.parse(String(row.metadata)))
  }

  done(segments: Segment[], done = true) {
    const mark = this.memory.state.db.prepare('UPDATE segments SET done=? WHERE session=? AND first=? AND scope=?')
    for (const { source, scope } of segments) mark.run(+done, source.sessionId, source.start, scope)
  }

  // A blocked turn must leave the extraction queue even when it never
  // generated a summary. Personal ranges can also cover project turns.
  finishBlocked(scope: string, ranges: Range[]) {
    const finish = this.memory.state.db.prepare(
      `UPDATE segments SET done=1 WHERE done=0 AND session=? AND first<=?
       AND json_extract(metadata,'$.source.end')>=? AND (scope=? OR ?='global')`
    )
    for (const r of ranges) finish.run(r.sessionId, r.end, r.start, scope, scope)
  }

  async search(scope: string, query: string, sessionRef?: string, offset = 0, readerId?: string, userOnly = false,
    eventSeq?: number, eventVersion?: string) {
    const { records, partial, nextOffset } = await this.scan(scope, query, sessionRef, offset,
      { readerId, userOnly, eventSeq, eventVersion })
    return { records, partial, nextOffset }
  }

  async searchRanges(scope: string, query: string, provider: string, offset = 0) {
    if (!provider) throw Error('invalid_query')
    const { turns, partial, nextOffset } = await this.scan(scope, query, undefined, offset, { provider })
    return { records: turns, partial, nextOffset }
  }

  private async coldSearchSize(id: string) {
    const metadata = await this.memory.ctx.get('sessionPersistence')?.stat?.(id)
    // readSession loads the whole log, even across workspace changes. Use
    // its last indexed turn as a lower bound regardless of search scope or range.
    const last = metadata?.eventCount ?? this.memory.state.db.prepare(
      `SELECT json_extract(metadata, '$.source.end') + 1 AS count
       FROM segments WHERE session=? ORDER BY first DESC LIMIT 1`
    ).get(id)?.count
    return { bytes: Number(metadata?.sizeBytes ?? 0), events: Number(last ?? 0) }
  }

  private async scan(
    scope: string,
    query: string,
    sessionRef: string | undefined,
    offset: number,
    { provider, readerId, userOnly, eventSeq, eventVersion }: {
      provider?: string; readerId?: string; userOnly?: boolean; eventSeq?: number; eventVersion?: string
    }
  ) {
    if ((!query && !sessionRef) || query.length > 2048 || !Number.isSafeInteger(offset) || offset < 0)
      throw Error('invalid_query')
    // The opaque integer cursor identifies both the next segment to scan and
    // the page inside a long turn. Empty pages can still have a continuation.
    const stride = 1_000_000
    const first = Math.floor(offset / stride)
    const limit = 96
    const cleanup = provider !== undefined
    const db = this.memory.state.db
    let session: string | undefined
    let range: [number, number] | undefined
    if (eventSeq !== undefined && (!sessionRef || !Number.isSafeInteger(eventSeq) || eventSeq < 0))
      throw Error('invalid_query')
    if (eventVersion !== undefined && (eventSeq === undefined || !/^[a-f0-9]{64}$/.test(eventVersion)))
      throw Error('invalid_query')
    if (sessionRef) {
      const bounded = /^([a-f0-9]{64})\.(\d+)\.(\d+)$/.exec(sessionRef)
      if (bounded) {
        sessionRef = bounded[1]
        range = [Number(bounded[2]), Number(bounded[3])]
        if (!range.every(Number.isSafeInteger) || range[0] > range[1]) throw Error('invalid_query')
      }
      for (const row of db.prepare('SELECT DISTINCT session FROM segments WHERE scope=?').iterate(scope)) {
        if (ref(scope, String(row.session)) === sessionRef) {
          session = String(row.session)
          break
        }
      }
      if (!session) return { records: [], turns: [], partial: false, nextOffset: undefined }
    }
    const segments = range || eventSeq !== undefined
      ? db.prepare(`SELECT metadata FROM segments WHERE scope=? AND session=? AND first>=?
          AND json_extract(metadata,'$.source.end')<=? AND first<=? AND json_extract(metadata,'$.source.end')>=?
          ORDER BY first DESC LIMIT ? OFFSET ?`)
        .all(scope, session!, range?.[0] ?? 0, range?.[1] ?? Number.MAX_SAFE_INTEGER,
          eventSeq ?? Number.MAX_SAFE_INTEGER, eventSeq ?? 0, limit + 1, first)
        .map(row => JSON.parse(String(row.metadata)) as Segment)
      : this.list(scope, false, session, limit + 1, first)
    const records = [],
      turns: { segment: Segment; role: string; excerpt: string }[] = [],
      matched: Segment[] = []
    const needle = query.toLowerCase()
    const fallback = cleanup
      ? this.memory.route('memory', this.memory.state.get<ModelRoute | undefined>('route:' + scope, undefined))
          ?.provider
      : undefined
    let size = 0,
      partial = false,
      nextOffset: number | undefined
    const loaded = new Map<string, { session: Session; events: HostEvent[] } | undefined>()
    let coldBytes = 0, coldEvents = 0
    const permitted = (s: Segment) => {
      // A follow-up in CoBot can mention a different project even when no tool
      // was called. Only CoBot itself can replay its raw turns in chat.
      if (!cleanup && s.source.cobot && s.source.sessionId !== readerId) return false
      if (!cleanup || (s.source.provider ?? fallback) === provider) return true
      const settings = this.memory.settings()
      return settings.allowCrossProvider && settings.memory?.provider === provider
    }
    search: for (const [index, segment] of segments.entries()) {
      const cursor = (first + index) * stride
      const { source } = segment,
        id = source.sessionId
      if (index === limit || (!loaded.has(id) && loaded.size >= 8)) {
        nextOffset = cursor
        break
      }
      if (!permitted(segment)) continue
      if (!loaded.has(id)) {
        // Check access before opening a log. valid() checks each turn against
        // the loaded snapshot, including changes while awaiting cold storage.
        if (!this.authorized(segment, cleanup)) continue
        const live = () => this.memory.ctx.agents.get(id)?.session?.id === id
        const estimate = cleanup || live() ? undefined : await this.coldSearchSize(id).catch(() => undefined)
        if (!cleanup && !live()) {
          if (!this.authorized(segment)) continue
          if (!estimate) {
            partial = true
            loaded.set(id, undefined)
            continue
          }
          const { bytes, events } = estimate
          if (bytes > coldSearchBytes || events > coldSearchEvents) {
            if (sessionRef) throw Error('session_too_large')
            partial = true
            loaded.set(id, undefined)
            continue
          }
          if (coldBytes + bytes > coldSearchBytes || coldEvents + events > coldSearchEvents) {
            nextOffset = cursor
            break
          }
          coldBytes += bytes
          coldEvents += events
        }
        const session = await this.session(id).catch(() => {
          partial = true
        })
        if (!session && (!this.memory.ctx.get('sessionQuery')?.readSession || !this.memory.permits(id))) partial = true
        loaded.set(id, session ? { session, events: session.snapshotEvents() } : undefined)
      }
      const log = loaded.get(id)
      if (!log) continue
      if (!this.valid(log.session, segment, log.events, cleanup)) continue
      if (cleanup) {
        const inputsOnly = source.cobot && exposed(this.memory, id, log.events, scope, source.end)
        for (const { role, text } of evidence(log.events, source, inputsOnly)) {
          // Redact before slicing. A clipped assignment might otherwise lose
          // its credential label and expose the value in the excerpt.
          const safe = redact(text)
          let at = safe.toLowerCase().indexOf(needle)
          if (at < 0) {
            if (!text.toLowerCase().includes(needle)) continue
            at = Math.max(0, safe.indexOf('[REDACTED]'))
          }
          if (turns.length >= 12) {
            nextOffset = cursor
            break search
          }
          matched.push(segment)
          turns.push({ segment, role, excerpt: safe.slice(Math.max(0, at - 120), at + query.length + 160) })
          break
        }
        continue
      }
      // Filter before matching: a tool or assistant hit must not select an
      // unrelated human message from the same short turn.
      const parts = range || eventSeq !== undefined
        ? this.passages(log.events, segment) : this.extractionPassages(log.events, segment)
      const selected = parts.filter((p) => (!userOnly || p.role === 'user') && (eventSeq === undefined || p.seq === eventSeq))
      const version = eventSeq !== undefined && selected.length === 1 ? digest(selected[0].text) : undefined
      if (eventVersion && version !== eventVersion) continue
      let page = cursor
      for (const group of pages(hits(selected, needle))) {
        if (page++ < offset) continue
        const record = { sessionRef: ref(scope, id), sourceRef: sourceRef(scope, source),
          at: source.time, origin: source.origin, ...(version && { eventVersion: version }), passages: group }
        const length = JSON.stringify(record).length + 1
        if (records.length >= 6 || size + length > 23700) {
          nextOffset = page - 1
          break search
        }
        size += length
        matched.push(segment)
        records.push(record)
      }
    }
    if (!matched.every((s) => {
      const log = loaded.get(s.source.sessionId)
      return log && permitted(s) && this.valid(log.session, s, log.events, cleanup)
    })) throw Error('access_changed')
    if (!cleanup && readerId && matched.length)
      this.memory.trackSources?.(readerId, scope, matched.map(s => s.source))
    return { records, turns, partial, nextOffset }
  }
}
