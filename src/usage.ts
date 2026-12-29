import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import type { Experiments } from './cobot-context.ts'
import { currentTurn } from './cobot-projects.ts'
import { digest } from './domain.ts'
import type { Agent, Message, Session } from './host.ts'
import { workspaceRegistry } from './host.ts'
import { cobotUsageRun, memoryJobs, type UsageOrigin } from './model.ts'
import { newTrace, traceView } from './usage-trace.ts'
import { redact } from './redact.ts'
import type { ProjectMemory } from './service.ts'
import { measure, policyOf, report, type StreamRequest } from './usage-metrics.ts'

type Kind = 'project' | 'delegated' | 'coord' | 'chat' | 'followup' | 'compaction' | 'extract' | 'organize' | 'clean' | 'unknown'
type Source = { kind: Kind; scope: string; workspace: string; session: string }
type Workspace = { id: string; title?: string; path: string; sessionIds?: string[] }
type Chunk = {
  type: string
  text?: string
  block?: { type: string; text?: string }
  usage?: Record<string, unknown>
  reason?: { kind: string }
}
const shared = { scope: 'global', workspace: '', session: '' }
const empty = {
  calls: 0, reports: 0, cacheReports: 0, input: 0, output: 0, hit: 0, miss: 0,
  context: 0, retrieval: 0, prompt: 0, estimateReported: 0,
  skillCatalog: 0, skillBody: 0, skillTools: 0,
  firstSamples: 0, firstMs: 0, durationMs: 0, prefixTokens: 0, intervalMs: 0,
  replySamples: 0, replyMs: 0,
  failed: 0, skipped: 0, compressions: 0,
}
type Counts = typeof empty
type DayUsage = { date: string; input: number; output: number; reports: number }
const keys = Object.keys(empty) as (keyof Counts)[]
type Group = Source & { date: string; route: string; change: string; gap: string } & ReturnType<typeof policyOf>
const originalDimensions = ['date', 'kind', 'scope', 'workspace', 'session', 'route', 'change', 'gap'] as const
const dimensions = [...originalDimensions, 'requested', 'compression', 'references', 'prune'] as const
const columns = dimensions.map(key => '"' + key + '"')
const noPolicy = { requested: '', compression: '', references: '', prune: '' }
type Turn = { turn: string; at: number }
type RequestGroup = Group & { trace?: ReturnType<typeof newTrace> }
const roundKeys = ['calls', 'reports', 'cacheReports', 'input', 'output', 'hit', 'miss', 'failed'] as const
type Round = Pick<Counts, typeof roundKeys[number]> & {
  date: string; at: number; kind: 'chat' | 'followup' | 'compaction'; connectorCalls: number | null
}

// Calendar dates match CoBot's local daily budget. Calendar arithmetic handles
// months, year boundaries and 23/25-hour days.
function date(offset = 0) {
  const day = new Date()
  day.setDate(day.getDate() + offset)
  return [day.getFullYear(), day.getMonth() + 1, day.getDate()].map(n => String(n).padStart(2, '0')).join('-')
}

function owner(messages: readonly Message[]) {
  const sources = messages.map(m => m.source?.kind)
  if (sources.includes('user')) return 'user'
  if (sources.some(k => k === 'cobot' || k === 'goal')) return 'delegated'
  if (sources.includes('schedule') || sources.includes('cobot-result')) return 'schedule'
}

// Pending input can precede the host's user/message event. Once present,
// the live turn survives compaction and is more reliable than prompt history.
function projectInput(pending: readonly Message[] | undefined, agent: Agent, messages: readonly Message[]) {
  const input = (message: Message) => !!owner([message])
  return pending?.findLast(input) ??
    currentTurn(agent).findLast(e => e.type === 'user/message' && input(e.data))?.data ??
    messages.findLast(m => m.role === 'user' && input(m))
}

function sourceOf(memory: ProjectMemory, req: StreamRequest, agent: Agent | undefined,
  pending: readonly Message[] | undefined, isLoop: boolean): (Source & { round?: Turn; attribution?: UsageOrigin }) | undefined {
  const job = req.signal && memoryJobs.get(req.signal)
  if (job && !isLoop && !req.sessionId && req.messages[0]?.source?.kind === 'cobot-' + job.kind)
    return { ...shared, scope: job.scope ?? 'global', kind: job.usageOrigin?.purpose ?? job.kind, attribution: job.usageOrigin }
  if (!req.sessionId) return { ...shared, kind: 'unknown' }
  if (!agent || !memory.permissions(agent)) return
  const session = digest(agent.id)
  const compact = req.purpose === 'compaction'
  const purpose = isLoop || compact
  const crew = memory.cobot?.crewUsage?.(agent.id)
  if (crew && purpose) return { ...shared, session, kind: compact ? 'compaction' : 'chat', attribution: crew }
  if (memory.cobot?.isCoBot(agent.id)) {
    const events = currentTurn(agent)
    const start = events[0]
    const attribution = { bot: 'cobot', room: 'cobot', run: start ? cobotUsageRun(agent.id, start.seq) : randomUUID() }
    // Compaction has its own model usage, even inside a running turn.
    if (compact) return { ...shared, session, kind: 'compaction', attribution, round: { turn: randomUUID(), at: Date.now() } }
    if (!isLoop) return { ...shared, session, kind: 'unknown' }
    // Preserve the original owner across tool continuations, steers and
    // context resets. Without a host turn we can only identify the call.
    const first = events.findIndex(e => e.type === 'assistant/message')
    const inputs = (first < 0 ? events : events.slice(0, first)).filter(e => e.type === 'user/message')
    const origin = owner(inputs.map(e => e.data)) ?? (pending && owner(pending)) ?? ownerFromHistory(req.messages)
    const kind = origin === 'schedule' ? 'followup' : origin === 'user' ? 'chat' : 'unknown'
    const round = start?.time && kind !== 'unknown' ? { turn: String(start.seq), at: start.time } : undefined
    return { ...shared, session, kind, round, attribution }
  }
  const cwd = memory.ctx.workingDirectory.get(agent.session)
  let root = cwd
  let kind: Kind = purpose ? 'project' : 'unknown'
  let attribution: UsageOrigin | undefined
  if (purpose && memory.cobot?.taskId(agent.id)) {
    const grant = memory.cobot.workspace(agent.id)
    const linked = grant && (memory.cobot.location?.(agent.id, grant, cwd) ?? cwd === grant)
    // A draft accepted through DSH's composer starts as a user message.
    // Later goals and human follow-ups in the same session are independent.
    const input = projectInput(pending, agent, req.messages)
    if (input && (memory.cobot.usageActor?.(agent.id, input) ?? owner([input]) === 'delegated')) {
      if (!linked || !memory.cobot.allowed(grant, agent.id)) return
      kind = 'delegated'
      attribution = memory.cobot.usageAssignment?.(agent.id)
    }
    if (linked) root = grant
  }
  const workspace = digest(root)
  // Reading an estimate must never create a project binding or memory files.
  const scope = memory.projects.boundId(root) ?? 'workspace-' + workspace
  return { kind, scope, workspace, session, attribution }
}

function ownerFromHistory(messages: readonly Message[]) {
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]
    if (message.role !== 'user') continue
    const actor = owner([message])
    if (actor) return actor
  }
}

// Authorize the identities again at display time. No paths, titles or raw
// conversation identifiers are stored in the accounting table. A second
// checkout sharing the same project must not reveal a revoked checkout.
function access(memory: ProjectMemory) {
  const { ctx, cobot } = memory
  const registry = workspaceRegistry(ctx)
  const workspaces = new Map<string, { scope: string; path: string; title: string }>()
  const names = new Map<string, string>([['global', '']])
  // Resolve digests only against the host's current visible sessions. The
  // accounting database never needs a raw session ID or an owner mapping.
  const sessions = new Map<string, string>()
  const archived = new Set(registry?.archivedSessionIds ?? [])
  const addSession = (id: string) => {
    if (id && !archived.has(id) && memory.permits(id)) sessions.set(digest(id), id)
  }
  addSession(memory.state.get('cobotSession', ''))
  for (const agent of ctx.agents.list?.() ?? []) addSession(agent.id)
  for (const w of (registry?.list() ?? []) as Workspace[]) {
    if (ctx.get('remoteAccess')?.allows({ kind: 'workspace', id: w.id }) === false) continue
    const key = digest(w.path)
    const scope = memory.projects.boundId(w.path) ?? 'workspace-' + key
    const title = redact(w.title ?? '').slice(0, 120)
    workspaces.set(key, { scope, path: w.path, title })
    if (!names.has(scope)) names.set(scope, title)
    for (const id of w.sessionIds ?? []) addSession(id)
  }
  return (row: Source) => {
    const sessionId = sessions.get(row.session)
    if (row.session && !sessionId) return
    if (row.kind === 'delegated' && (!sessionId || !row.workspace)) return
    if (!row.workspace) return names.get(row.scope)
    const w = workspaces.get(row.workspace)
    if (!w || (w.scope !== row.scope && row.scope !== 'workspace-' + row.workspace)) return
    if (row.kind === 'delegated' && !cobot?.allowed(w.path, sessionId)) return
    return w.title
  }
}

function ledger(memory: ProjectMemory) {
  const { state } = memory
  const { db } = state
  // Include policy in the primary key so a live session and a restored one
  // using different presets can never be averaged together. Preserve all
  // earlier counters, which predate policy observations, in one transaction.
  state.write(() => {
    const metadata = db.prepare('PRAGMA table_info(cobot_usage)').all()
    for (const key of ['replySamples', 'replyMs', 'skillCatalog', 'skillBody', 'skillTools']) {
      if (metadata.length && !metadata.some(c => c.name === key))
        db.exec('ALTER TABLE cobot_usage ADD COLUMN ' + key + ' INTEGER NOT NULL DEFAULT 0')
    }
    const legacy = metadata.length && ['requested', 'turn'].some(key => !metadata.some(c => c.name === key))
    if (metadata.length && !legacy && !metadata.some(c => c.name === 'trace'))
      db.exec("ALTER TABLE cobot_usage ADD COLUMN trace TEXT NOT NULL DEFAULT ''")
    if (legacy) db.exec('ALTER TABLE cobot_usage RENAME TO cobot_usage_legacy')
    db.exec(`CREATE TABLE IF NOT EXISTS cobot_usage (
      ${columns.map(key => key + ' TEXT NOT NULL').join(',')},
      ${keys.map(key => key + ' INTEGER NOT NULL').join(',')},
      turn TEXT NOT NULL DEFAULT '', at INTEGER NOT NULL DEFAULT 0,
      connectorCalls INTEGER NOT NULL DEFAULT 0, trace TEXT NOT NULL DEFAULT '',
      PRIMARY KEY (${columns.join(',')},turn)
    ) WITHOUT ROWID`)
    // Old daily counters remain totals only. No synthetic turns or connector
    // use can be inferred from their route or cache-prefix dimensions.
    if (legacy) db.exec(`
      INSERT INTO cobot_usage (${[...columns, ...keys].join(',')})
      SELECT ${originalDimensions.join(',')},
        ${metadata.some(c => c.name === 'requested') ? 'requested,compression,"references",prune'
          : "'unknown','unconfirmed','unknown','unknown'"},${keys.join(',')} FROM cobot_usage_legacy;
      DROP TABLE cobot_usage_legacy;
    `)
  })
  const upsert = db.prepare(`INSERT INTO cobot_usage (${[...columns, ...keys].join(',')},turn,at,connectorCalls,trace)
    VALUES (${[...dimensions, ...keys].map(() => '?').join(',')},?,?,?,?)
    ON CONFLICT DO UPDATE SET connectorCalls=connectorCalls+excluded.connectorCalls,trace=excluded.trace,
      ${keys.map(key => key + '=' + key + '+excluded.' + key).join(',')}`)
  let lastDate = ''
  function maintain() {
    const today = date()
    if (today === lastDate) return
    if (!memory.writable()) return
    state.write(() => {
      if (!state.get('usageSince', '')) state.set('usageSince', today)
      db.prepare('DELETE FROM cobot_usage WHERE date < ?').run(date(-29))
    })
    lastDate = today
  }
  maintain()
  let recent: { session: string; today: string; at: number; days: DayUsage[] } | undefined
  function save(group: RequestGroup, counts: Partial<Counts>, turn?: Turn, connectorCalls = 0) {
    if (!memory.writable()) return
    maintain()
    // One physical row per measured stream. A connector can finish before
    // the stream and must upsert the same row, never another model call.
    const trace = group.trace
    upsert.run(...dimensions.map(key => group[key]), ...keys.map(key => counts[key] ?? 0),
      trace ? 'call:' + trace.id : turn?.turn ?? '', turn?.at ?? 0, connectorCalls, trace ? JSON.stringify(trace) : '')
    if (counts.reports && group.session === recent?.session) recent = undefined
  }
  // This read never runs maintenance or materializes the owner's diagnostic
  // view. A single seven-day summary suffices across repeated full snapshots.
  function daily(session: string) {
    const today = date(), at = performance.now()
    if (recent?.session === session && recent.today === today && at - recent.at < 10_000) return recent.days
    const days = Array.from({ length: 7 }, (_, i) => ({ date: date(i - 6), input: 0, output: 0, reports: 0 }))
    const totals = db.prepare(`SELECT date, SUM(input) AS input, SUM(output) AS output, SUM(reports) AS reports
      FROM cobot_usage WHERE date BETWEEN ? AND ? AND session = ? AND scope = 'global' AND workspace = ''
      AND kind IN ('chat', 'followup', 'compaction') AND reports > 0 GROUP BY date`)
    for (const row of totals.iterate(days[0].date, today, session)) {
      const { date, input, output, reports } = row as DayUsage
      const day = days.find(d => d.date === date)
      if (!day || ![input, output, reports].every(n => Number.isSafeInteger(n) && n >= 0)) return
      Object.assign(day, { input, output, reports })
    }
    recent = { session, today, at, days }
    return days
  }
  function view(args: Record<string, unknown> = {}) {
    const days = args.days === undefined ? 7 : args.days
    if (days !== 1 && days !== 7 && days !== 30) throw Error('invalid_input')
    if (!memory.permits()) throw Error('unavailable')
    maintain()
    const today = date()
    const since = state.get('usageSince', today)
    const dates = Array.from({ length: days }, (_, i) => date(i + 1 - days)).filter(day => day >= since)
    const allowed = access(memory)
    const traces = traceView(memory)
    const scopes = new Map<string, string>()
    type Bucket = Pick<Group, 'date' | 'kind' | 'scope'>
    const rows = new Map<string, Bucket & Counts>()
    const rounds = new Map<string, Round>()
    const diagnostics = new Map<string, Omit<Group, 'session' | 'workspace' | 'scope' | 'date'> & Counts>()
    const merge = <T extends object>(map: Map<string, T & Counts>, group: T, record: Counts) => {
      const key = JSON.stringify(group)
      const summary = map.get(key) ?? { ...group, ...empty }
      for (const field of keys) (summary as Counts)[field] += record[field]
      map.set(key, summary)
    }
    for (const data of db.prepare('SELECT * FROM cobot_usage WHERE date BETWEEN ? AND ?').iterate(dates[0] ?? today, today)) {
      const record = data as Group & Counts & Turn & { connectorCalls: number; trace: string }
      const label = allowed(record)
      if (label === undefined) continue
      const { date, scope, kind, route, change, gap, requested, compression, references, prune } = record
      const trace = traces.decode(record)
      if (record.trace && !trace) continue
      scopes.set(scope, label)
      merge(rows, { date, scope, kind }, record)
      if (args.compact) continue
      traces.add(record, label, trace)
      merge(diagnostics, { kind, route, change, gap, requested, compression, references, prune }, record)
      const turn = trace ? trace.round : record.turn
      if (turn && (kind === 'chat' || kind === 'followup' || kind === 'compaction')) {
        const key = [date, record.session, turn, kind].join('/')
        const round = rounds.get(key) ?? {
          kind, date, at: record.at, calls: 0, reports: 0, cacheReports: 0, input: 0,
          output: 0, hit: 0, miss: 0, failed: 0, connectorCalls: kind === 'compaction' ? null : 0,
        }
        for (const field of roundKeys) round[field] += record[field]
        if (round.connectorCalls !== null) round.connectorCalls += record.connectorCalls
        rounds.set(key, round)
      }
    }
    return {
      today, since, days, dates, method: 'characters', measured: true,
      ...(!args.compact && { ...traces.data(), timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone }),
      scopes: [...scopes].map(([id, title]) => ({ id, title })),
      rows: [...rows.values()], diagnostics: [...diagnostics.values()],
      rounds: [...rounds.values()].filter(r => r.calls).sort((a, b) => b.at - a.at),
    }
  }
  return { save, view, daily }
}

const installed = new WeakMap<ProjectMemory, ReturnType<typeof ledger>>()
const submitted = new WeakMap<Session, number>()
const lastRequest = new WeakMap<Session, { group: RequestGroup; turn: Turn }>()

export function mobileUsage(memory: ProjectMemory, sessionId: string) {
  try {
    if (!memory.cobot?.isCoBot(sessionId) || !memory.permits(sessionId) ||
      workspaceRegistry(memory.ctx)?.archivedSessionIds?.includes(sessionId)) return
    return installed.get(memory)?.daily(digest(sessionId))
  } catch {
    // A missing or unreadable ledger is not a report of zero tokens.
  }
}

// The connector may finish before the stream observer's finally block. Credit
// the most recent request in the same host turn without adding another call.
export function recordConnector(memory: ProjectMemory, agent: Agent, turnSeq: number, count = 1) {
  try {
    const last = lastRequest.get(agent.session)
    if (!last || last.turn.turn !== String(turnSeq) || !memory.writable(agent.session)) return
    installed.get(memory)?.save(last.group, {}, last.turn, count)
  } catch {
    // Usage metadata must never affect the outcome of a read.
  }
}

// Measure unambiguous foreground submissions only. A steer can join an
// already streaming response, and must never be timed against that response.
export function startReply(session: Session) {
  submitted.set(session, performance.now())
}
export function endReply(session: Session) {
  submitted.delete(session)
}

export function recordIdle(memory: ProjectMemory) {
  try {
    installed.get(memory)?.save({
      ...shared, ...noPolicy, date: date(), kind: 'followup', route: '', change: '', gap: '',
      session: digest(memory.state.get('cobotSession', '')),
    }, { skipped: 1 })
  } catch {
    // Accounting failure cannot interfere with an idle no-op.
  }
}

export function registerUsage(memory: ProjectMemory, settings: Experiments = {}) {
  const prior = installed.get(memory)
  if (prior) return { view: prior.view }
  const { ctx } = memory
  const table = ledger(memory)
  installed.set(memory, table)
  const anchor = ctx.get('profileContext')?.installAnchor
  const sdk = anchor && createRequire(anchor)('@deepseek-ai/dsh-llm')
  const prefixes = new WeakMap<Session, ReturnType<typeof measure>['current']>()
  const pending = new WeakMap<Agent, Message[]>()
  ctx.on('agent/pre-step', async ({ agent, messages }, next) => {
    pending.set(agent, messages)
    try {
      return await next()
    } finally {
      pending.delete(agent)
    }
  }, { prepend: true })
  function begin(request: StreamRequest) {
    const agent = request.sessionId ? ctx.agents.get(request.sessionId) : undefined
    if (!memory.writable(agent?.session)) return
    const isLoop = sdk?.isAgentLoopRequest?.(request) ?? (!!request.sessionId && !request.purpose)
    const origin = sourceOf(memory, request, agent, agent && pending.get(agent), isLoop)
    if (!origin) return
    const { round: turn, attribution, ...source } = origin
    const previous = agent && isLoop ? prefixes.get(agent.session) : undefined
    const now = Date.now()
    const metrics = measure(request, previous, now)
    const trace = newTrace(memory, source.kind, now, attribution, turn?.turn)
    if (agent && isLoop) prefixes.set(agent.session, metrics.current)
    const group = {
      ...source, trace, date: date(), route: metrics.current.route, change: metrics.change,
      ...(agent && memory.cobot?.isCoBot(agent.id) && (isLoop || request.purpose === 'compaction')
        ? policyOf(ctx, agent, request, settings) : noPolicy),
      gap: !previous ? 'first' : metrics.intervalMs < 60000 ? 'minute' : metrics.intervalMs < 3600000 ? 'hour' : 'long',
    }
    const estimates = source.kind === 'project' ? metrics.estimates : { context: 0, prompt: 0, retrieval: 0 }
    // Visible skill fragments are a separate projection of existing inputs.
    // They must never contribute a second time to reported assistant usage.
    const skills = source.kind === 'unknown' ? undefined : metrics.skills
    const start = performance.now()
    if (agent && turn && source.kind !== 'compaction') lastRequest.set(agent.session, { group, turn })
    let first: number | undefined
    const submission = agent && source.kind === 'chat' ? submitted.get(agent.session) : undefined
    let reply: number | undefined
    let usage: ReturnType<typeof report>
    let failed = true
    return {
      observe(chunk: Chunk) {
        if (chunk.type === 'usage') usage = report(chunk.usage) ?? usage
        if (chunk.type === 'finish') {
          const reason = chunk.reason?.kind ?? 'error'
          failed = ['aborted', 'error', 'failure', 'cancelled'].includes(reason)
          if (trace) trace.cancelled = reason === 'aborted' || reason === 'cancelled'
        }
        if (first === undefined && ((chunk.type === 'text-delta' && chunk.text) ||
          (chunk.type === 'block-end' && chunk.block?.type === 'text' && chunk.block.text))) {
          first = Math.round(performance.now() - start)
          if (agent && submission !== undefined && submitted.get(agent.session) === submission) {
            reply = Math.round(performance.now() - submission)
            endReply(agent.session)
          }
        }
      },
      finish() {
        if (agent && !memory.permits(agent.id)) return
        if (trace) {
          trace.journal &&= memory.state.get('activityEnabled', true) && now >= memory.state.get('activitySince', 0)
          if (failed && request.signal?.aborted) trace.cancelled = true
        }
        table.save(group, {
          calls: 1, failed: Number(failed), ...usage, ...estimates, ...skills,
          estimateReported: usage ? estimates.context + estimates.retrieval + estimates.prompt : 0,
          compressions: Number(request.purpose === 'compaction'),
          prefixTokens: metrics.prefixTokens, intervalMs: metrics.intervalMs,
          firstMs: first ?? 0, firstSamples: Number(first !== undefined),
          replyMs: reply ?? 0, replySamples: Number(reply !== undefined),
          durationMs: Math.round(performance.now() - start),
        }, turn)
      },
    }
  }
  // Observe the actual stream attempt exactly once, including retries and
  // errors with provider usage. Never add assistant/message usage a second time.
  ctx.on('llm/stream', (request: StreamRequest, next: () => AsyncIterable<Chunk>) => {
    let record: ReturnType<typeof begin>
    try {
      record = begin(request)
    } catch {
      return next()
    }
    if (!record) return next()
    return (async function* () {
      try {
        for await (const chunk of next()) {
          record.observe(chunk)
          yield chunk
        }
      } finally {
        try {
          record.finish()
        } catch {
          // A closed or unavailable database must not fail a model call.
        }
      }
    })()
  })
  return { view: table.view }
}
