import { workspaceRegistry } from './host.ts'
import { readFileSync } from 'node:fs'
import type { Report } from './cobot-reports.ts'
import { digest } from './domain.ts'
import { overlaps, type Range, type Source } from './files.ts'
import { failureInfo, type FailureInfo } from './jobs.ts'
import { redact } from './redact.ts'
import type { ProjectMemory } from './service.ts'

type Outcome = 'complete' | 'partial' | 'failed'
type Evidence = Pick<Source, 'sessionId' | 'start' | 'end' | 'taskId' | 'cobot' | 'project' | 'time'>
type Maintenance = FailureInfo & {
  kind: 'extract' | 'organize' | 'clean'
  scope: string
  issues?: FailureInfo[]
  sources?: Evidence[]
  turns?: number
  summaries?: number
  notes?: number
  candidates?: number
  adopted?: number
  changed?: boolean
}
export type ActivityRead = {
  app: 'feishu' | 'github'
  operation: string
  at: number
  status: 'ok' | 'failed' | 'truncated'
  empty?: boolean
  from?: number
  to?: number
}
type Assistant = {
  kind: 'followup' | 'briefing' | 'reminder' | 'task'
  session: string
  start: number
  end: number
  origins?: string[]
  reads?: ActivityRead[]
  notice?: number
  task?: string
  report?: Report['kind']
}
type Activity = (Maintenance | Assistant) & { started: number; status?: Outcome }
type Workspace = { id: string; path: string; title: string; sessionIds?: string[] }
type RecordRow = { id: number; started: number; ended: number; data: string }
type Filter = {
  days?: number
  source?: 'all' | 'memory' | 'cobot'
  offset?: number
  status?: 'all' | 'attention' | Outcome
  id?: number
  query?: string
}
// Use the same operation and category names as the activity panel, including
// grouped searches such as "Check GitHub pull requests and reviews".
const subjects: Record<string, string> = {
  message: 'messages', thread: 'messages', pr: 'prs', issue: 'issues',
  runs: 'ci', run: 'ci', logs: 'ci', release: 'releases',
}
let labels: { ui: Record<string, string>; list: Intl.ListFormat }[] | undefined
function searchLabels() {
  return labels ??= ['zh', 'en'].flatMap(lang => {
    try {
      const { ui } = JSON.parse(readFileSync(new URL('../locale/' + lang + '.json', import.meta.url), 'utf8'))
      return [{ ui, list: new Intl.ListFormat(lang) }]
    } catch {
      // A missing translation must not hide matches on workspace or app names.
      return []
    }
  })
}

// Search only the fields the owner can already see, never serialized event
// metadata (including session IDs and the identifiers of revoked origins).
function matches(item: NonNullable<ReturnType<ReturnType<typeof visibility>>>['item'], needle: string) {
  const parts: (string | undefined)[] = [item.kind, item.project, item.source, item.status]
  if (item.source === 'cobot') {
    parts.push(item.report)
    for (const r of item.reads ?? []) parts.push(r.app, r.operation)
  }
  for (const { ui, list } of searchLabels()) {
    const name = (key: string) => ui['journal.' + key]
    parts.push(name('kind.' + item.kind), name(String(item.status)))
    if (item.source === 'memory') {
      const scope = ui[item.crew ? 'lib.crew' : item.personal ? 'personalMemory' : 'projectMemory']
      for (const issue of item.issues ?? [item]) {
        if (issue.code) parts.push(issue.code, ui['memoryFailure.' + issue.code])
        parts.push(issue.route?.provider, issue.route?.model)
      }
      parts.push(name('memory'), scope, item.crew, name('action.' + item.kind)?.replace('{scope}', () => item.crew || item.project || scope))
      if (item.kind === 'extract') parts.push('会话摘要', 'Chat summaries')
      if (item.kind === 'organize' && !item.crew) parts.push('总摘要', 'Summary')
      continue
    }
    parts.push(ui.cobotTitle)
    if (item.kind === 'task') parts.push(name(item.report === 'delegated' ? 'delegate' : 'taskUpdate'))
    if (item.report) parts.push(name('report.' + item.report))
    const apps = new Set<string>(), categories = new Set<string>()
    for (const r of item.reads ?? []) {
      const app = ui['connectors.' + r.app]
      const subject = name('subject.' + (subjects[r.operation] ?? r.operation))
      apps.add(app)
      categories.add(subject)
      parts.push(app + ' · ' + name('op.' + r.operation), subject, name('read.' + (r.empty && r.status === 'ok' ? 'empty' : r.status)))
    }
    if (item.kind === 'followup' && apps.size) {
      const app = list.format(apps)
      parts.push(apps.size === 1
        ? name('query').replace('{app}', app).replace('{subject}', list.format([...categories].slice(0, 2)))
        : name('check').replace('{apps}', app))
    }
  }
  return parts.join(' ').toLowerCase().includes(needle)
}
const limit = 20
const operations = {
  feishu: ['chats', 'messages', 'message', 'thread', 'doc', 'wiki'],
  github: ['repos', 'prs', 'issues', 'pr', 'issue', 'diff', 'reviews', 'file', 'runs', 'run', 'logs', 'releases', 'release'],
}

// A tool can fail before validating its operation. Never persist arbitrary
// model arguments, search text, output, notification bodies or errors.
function readsOf(reads?: ActivityRead[]) {
  return reads?.filter(r => operations[r.app]?.includes(r.operation))
    .map(({ app, operation, at, status, from, to, empty }) =>
      ({ app, operation, at, status, from, to, ...(empty === true && { empty }) }))
}

function diagnostics(event: Maintenance) {
  const issues = event.kind === 'organize' && Array.isArray(event.issues) && event.issues.length > 1
    ? event.issues.map(failureInfo) : undefined
  return { ...failureInfo(event), ...(issues && { issues }) }
}

function metadata(event: Activity) {
  const { kind, status = 'complete' } = event
  if ('scope' in event) {
    const { scope, turns, summaries, notes, candidates, adopted, changed } = event
    const failure = status === 'complete' ? {} : diagnostics(event)
    if (kind === 'clean') return { kind, scope, status, ...failure }
    const sources = event.sources?.map(({ sessionId, start, end, project, taskId, cobot, time }) =>
      ({ sessionId, start, end, project, taskId, cobot, time: kind === 'extract' ? time : undefined }))
    return { kind, scope, status, sources, turns, summaries, notes, candidates, adopted, changed, ...failure }
  }
  const { session, start, end, task, notice, report } = event
  return { kind, status, session, start, end, task, notice, report,
    origins: [...new Set(event.origins?.map(digest))], reads: readsOf(event.reads) }
}

// Use calendar arithmetic, including across daylight saving and year boundaries.
function midnight(now: Date, days: number) {
  return new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1 - days).getTime()
}

// Build a fresh, private authorization snapshot for each list or jump. Never
// bind new projects, start an assistant session, or contact a connector here.
function visibility(memory: ProjectMemory) {
  const { ctx, cobot, files } = memory
  const registry = workspaceRegistry(ctx)
  const context = cobot?.contextAccess?.()
  const cobotEnabled = memory.settings().cobotEnabled
  const workspaces = new Map<string, Workspace>()
  const denied = new Set<string>(registry?.archivedSessionIds)
  for (const w of (registry?.list() ?? []) as Workspace[]) {
    if (ctx.get('remoteAccess')?.allows({ kind: 'workspace', id: w.id }) === false) {
      for (const id of w.sessionIds ?? []) denied.add(id)
      continue
    }
    workspaces.set(w.path, w)
  }
  // Resolve only as many existing bindings as the requested scopes require.
  const unchecked = workspaces.values()
  const projects = new Map<string, Workspace>()
  function workspaceFor(scope: string) {
    if (scope === 'global') return
    if (!projects.has(scope)) {
      for (const w of unchecked) {
        const id = memory.projects.boundId(w.path)
        if (id && !projects.has(id)) projects.set(id, w)
        if (id === scope) break
      }
    }
    return projects.get(scope)
  }
  const masks = new Map<string, Range[] | null>()
  function visibleRange(scope: string, range: Range) {
    if (scope !== 'global' && !workspaceFor(scope)) return false
    if (!masks.has(scope)) masks.set(scope, files.observedRanges(scope))
    const blocked = masks.get(scope)
    return blocked && !blocked.some(r => overlaps(r, range))
  }
  let access: ReturnType<NonNullable<typeof cobot>['activityAccess']> | undefined
  let origins: Set<string> | undefined
  return (row: RecordRow) => {
    const event: Activity = JSON.parse(row.data)
    const base = { id: row.id, started: row.started, ended: row.ended, kind: event.kind, status: event.status }
    if ('scope' in event) {
      const { scope, turns, summaries, notes, candidates, adopted, changed } = event
      const personal = scope === 'global'
      const room = scope.startsWith('crew:') ? scope.slice(5) : undefined
      const crew = room && cobotEnabled && event.kind === 'organize' && cobot?.crewName?.(room)
      const workspace = room ? undefined : workspaceFor(scope)
      if (!personal && !workspace && !crew) return
      for (const ref of event.sources ?? []) {
        if (denied.has(ref.sessionId) || !memory.sourceAllowed(ref, context) || !visibleRange('global', ref) ||
          (!personal && !visibleRange(scope, ref)) || (personal && ref.project && !visibleRange(ref.project, ref))) return
      }
      const library = event.kind === 'organize' || (event.kind === 'extract' && !!summaries)
      const item = { ...base, source: 'memory' as const, crew: crew ? redact(crew) : undefined,
        personal: room ? undefined : personal, project: room ? undefined : redact(workspace?.title ?? '').slice(0, 120),
        turns, summaries, notes, candidates, adopted, changed, ...diagnostics(event), library: library && event.status !== 'failed' }
      return { item, workspace, event }
    }
    const { session, start, end, notice, report, task } = event
    if (!cobotEnabled || !cobot?.isCoBot(session) || denied.has(session) || !memory.permits(session) ||
      !visibleRange('global', { sessionId: session, start, end }) ||
      (task && (denied.has(task) || !memory.permits(task)))) return
    access ??= cobot.activityAccess()
    origins ??= new Set(access.origins.map(digest))
    if (!event.origins?.every(id => origins!.has(id)) || (notice !== undefined && !access.notice(notice))) return
    const path = task && context?.workspace(task)
    const project = path ? redact(workspaces.get(path)?.title ?? '').slice(0, 120) : undefined
    const item = { ...base, source: 'cobot' as const, project, reads: readsOf(event.reads), report, notified: notice !== undefined }
    return { item }
  }
}

export class ActivityLog {
  private memory: ProjectMemory
  private cutoff?: number

  constructor(memory: ProjectMemory) {
    this.memory = memory
    this.maintain()
  }

  setEnabled(enabled: boolean) {
    const { state } = this.memory
    state.write(() => {
      if (state.get('activityEnabled', true) === enabled) return
      if (enabled) state.set('activitySince', Date.now())
      state.set('activityEnabled', enabled)
    })
  }

  // Other DSH processes may be publishing to the same profile. Never wait
  // for their write lock. Only the synchronous journal statements run here.
  private writeNow(write: () => void) {
    const { db } = this.memory.state
    const timeout = Number(db.prepare('PRAGMA busy_timeout').get()?.timeout)
    if (!Number.isSafeInteger(timeout)) return
    db.exec('PRAGMA busy_timeout=0')
    try {
      write()
    } finally {
      db.exec('PRAGMA busy_timeout=' + timeout)
    }
  }

  // Piggyback on the existing maintenance sweep. Expire records even when
  // recording is paused or there hasn't been a new event since midnight.
  maintain() {
    try {
      const cutoff = midnight(new Date(), 30)
      const { db } = this.memory.state
      if (cutoff === this.cutoff || db.isTransaction || !this.memory.writable()) return
      this.writeNow(() => {
        db.exec(`CREATE TABLE IF NOT EXISTS activity_log (
          id INTEGER PRIMARY KEY AUTOINCREMENT, started INTEGER NOT NULL, ended INTEGER NOT NULL,
          receipt TEXT UNIQUE, data TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS activity_started ON activity_log(started, id)`)
        db.prepare('DELETE FROM activity_log WHERE started < ?').run(cutoff)
        this.cutoff = cutoff
      })
    } catch {
      // A missing or unwritable journal must never prevent startup or recovery.
    }
  }

  record(observe: () => Activity | undefined) {
    try {
      const { state } = this.memory
      // Never join the transaction whose outcome is being observed.
      if (state.db.isTransaction || !this.memory.writable() || !state.get('activityEnabled', true)) return
      this.maintain()
      const event = observe()
      const now = Date.now()
      if (!event || !Number.isSafeInteger(event.started) || event.started < midnight(new Date(now), 30) ||
        event.started < state.get('activitySince', 0)) return
      if ('session' in event && event.reads?.length && !event.origins?.length) return
      const receipt = 'session' in event
        ? digest(JSON.stringify([event.session, event.kind, event.start, event.end])) : null
      const data = JSON.stringify(metadata(event))
      this.writeNow(() => {
        state.db.prepare(`INSERT INTO activity_log(started,ended,receipt,data) VALUES(?,?,?,?)
          ON CONFLICT(receipt) DO NOTHING`).run(event.started, Math.max(event.started, now), receipt, data)
      })
    } catch {
      // Observation is best effort. Never fail, retry or re-run the original work.
    }
  }

  view({ days = 7, source = 'all', offset = 0, status = 'all', query: text = '', id }: Filter = {}) {
    if (![1, 7, 30].includes(days) || !['all', 'memory', 'cobot'].includes(source) ||
      !['all', 'attention', 'complete', 'partial', 'failed'].includes(status) ||
      typeof text !== 'string' || text.length > 256 ||
      (id !== undefined && (!Number.isSafeInteger(id) || id < 1)) ||
      !Number.isSafeInteger(offset) || offset < 0) throw Error('invalid_input')
    const needle = text.trim().toLowerCase()
    if (!this.memory.permits()) throw Error('unavailable')
    this.maintain()
    const { state } = this.memory
    const now = new Date()
    const today = [now.getFullYear(), now.getMonth() + 1, now.getDate()].map(n => String(n).padStart(2, '0')).join('-')
    const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone
    const counts = { all: 0, memory: 0, cobot: 0 }
    let attention = 0
    const rows = []
    const readOnly = !this.memory.writable()
    const enabled = state.get('activityEnabled', true)
    // A read-only profile may never have initialized a journal.
    if (readOnly && !state.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='activity_log'").get())
      return { enabled, readOnly, today, timeZone, counts, attention, rows: [], total: 0, limit, offset }
    let visible: ReturnType<typeof visibility> | undefined
    const query = state.db.prepare('SELECT id,started,ended,data FROM activity_log WHERE started>=?' +
      (id === undefined ? ' ORDER BY started DESC,id DESC' : ' AND id=?'))
    for (const row of query.iterate(midnight(now, days), ...(id === undefined ? [] : [id]))) {
      visible ??= visibility(this.memory)
      let entry
      try {
        entry = visible(row as RecordRow)
        if (!entry || (needle && !matches(entry.item, needle))) continue
      } catch {
        // A damaged record or an unverifiable source should only hide that activity.
        continue
      }
      if (entry.item.status !== 'complete') attention++
      if (status === 'attention' ? entry.item.status === 'complete' : status !== 'all' && status !== entry.item.status) continue
      counts.all++
      counts[entry.item.source]++
      if ((source === 'all' || entry.item.source === source) && counts[source] > offset && rows.length < limit)
        rows.push(entry.item)
    }
    return { enabled, readOnly, today, timeZone, counts, attention, rows, total: counts[source], limit, offset }
  }

  target(id: number) {
    const { state, files } = this.memory
    if (!this.memory.permits()) return
    const row = state.db.prepare('SELECT id,started,ended,data FROM activity_log WHERE id=? AND started>=?')
      .get(id, midnight(new Date(), 30))
    const entry = row && visibility(this.memory)(row as RecordRow)
    if (!entry?.event || !entry.item.library) return
    const { event, workspace } = entry
    if (entry.item.crew) return { room: event.scope.slice(5) }
    const target = { scopeId: event.scope, workspaceId: workspace?.id, workspacePath: workspace?.path }
    if (event.kind === 'organize') return { ...target, entry: 'SUMMARY.md', kind: 'summary' }
    const source = event.sources?.[0]
    const entryPath = source && files.observedSession(event.scope, source)
    if (entryPath) return { ...target, entry: entryPath, kind: 'session' }
  }
}
