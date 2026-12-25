import { randomUUID } from 'node:crypto'
import { lstatSync, readdirSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { digest } from './domain.ts'
import { originalOffset, unmarkedSummary } from './material.ts'
import { bounded, redact } from './redact.ts'
import { directory, readText, writeText, type State } from './state.ts'

export type Range = { sessionId: string; start: number; end: number; openAt?: number }
export type Source = Range & {
  project?: string
  time: number
  origin: 'user' | 'cobot' | 'schedule'
  taskId?: string
  cobot?: true
  provider?: string
}
export type Decision = [path: string, statement: string | null]
export type Kind = 'session' | 'note' | 'candidate'
export type Archive = 'heartbeat' | 'history'
type Sources = Record<string, Source>
type SearchHit = { path: string; time: number; excerpt: string } & (
  | { kind: 'summary'; sources: Source[] }
  | { kind: Kind; source: Source }
)
export type Entry = {
  path: string
  kind: Kind
  archived?: Archive
  stated?: boolean
  evidence?: string
  source: Source
  body: string
  hash: string
  reads: number
  lastRead: number
}
export type View = {
  scope: string
  summary: string
  publishedProviders: string[]
  publishedSources?: Sources
  rebuild: boolean
  entries: Entry[]
  changed: string[]
  deleted: string[]
  skipped: string[]
  version: string
  baseVersion: string
  ledger?: Ledger
  inherited?: Range[]
}

const summaryFile = 'SUMMARY.md'
const baselineFile = '.baseline.json'
const journalFile = '.publication.json'
const forgottenFile = 'forgotten.jsonl'
const snapshotKey = '.snapshot-key'
const snapshotLimit = 5
const markdown = /^(sessions|notes)\/[^./\\:\0][^/\\:\0]*\.md$/u
const snapshotFile = /^\d+\.json$/
type Baseline = Record<string, string>
type Ledger = {
  ranges: Range[]
  generations?: Record<string, string>
  acknowledged?: string[]
  pending?: { blocked: Range[]; requests: Range[]; erase?: string[]; inherited?: true }
}
type Cached = NonNullable<ReturnType<typeof parse>> & { hash: string; signature: string; searchable?: string }
type ScopeCache = {
  files: Map<string, Cached>
  lookup?: [string, Cached][]
  scanned: number
  stamp: string
  pending: Entry[]
  sources?: Sources
  summaryHash?: string
}

function coordinates(range: Range): Range {
  const { sessionId, start, end, openAt } = range
  if (
    typeof sessionId !== 'string' ||
    !sessionId ||
    !Number.isSafeInteger(start) ||
    start < 0 ||
    !Number.isSafeInteger(end) ||
    end < start
  )
    throw new Error('invalid_source_range')
  // Explicit projection is important here. A Source can be passed structurally
  // but neither the source's metadata nor the request text belong in this log.
  if (openAt !== undefined && (!Number.isSafeInteger(openAt) || openAt < start || openAt > end))
    throw new Error('invalid_source_range')
  return { sessionId, start, end, ...(openAt !== undefined && end === Number.MAX_SAFE_INTEGER && { openAt }) }
}

function unique(ranges: Range[]) {
  const byRange = new Map<string, Range>()
  for (const range of ranges) {
    const ref = coordinates(range)
    byRange.set(JSON.stringify(ref), ref)
  }
  return [...byRange.values()]
}

export function overlaps(a: Range, b: Range) {
  return a.sessionId === b.sessionId && a.start <= b.end && b.start <= a.end
}

function sourceFields(source: Source): Source {
  const { project, time, origin, taskId, provider } = source
  if (
    !Number.isFinite(time) ||
    !['user', 'cobot', 'schedule'].includes(origin) ||
    (project !== undefined && typeof project !== 'string') ||
    (source.cobot !== undefined && source.cobot !== true) ||
    (taskId !== undefined && typeof taskId !== 'string') ||
    (provider !== undefined && typeof provider !== 'string')
  )
    throw new Error('invalid_source')
  return {
    ...coordinates(source),
    time,
    origin,
    ...(project && { project }),
    ...(taskId && { taskId }),
    ...(source.cobot && { cobot: true as const }),
    ...(provider && { provider }),
  }
}

// A JSON mapping is also valid YAML frontmatter. The body is always editable,
// with no escaping, transformations or identifier parsing required.
function encode(kind: Kind, source: Source, body: string,
  { stated, cleaned, evidence, archived }: Pick<Entry, 'stated' | 'evidence' | 'archived'> & { cleaned?: boolean } = {}) {
  const header = {
    kind,
    ...sourceFields(source),
    stated,
    ...(cleaned && { cleaned }),
    ...(archived && { archived }),
    ...(kind === 'note' && { evidence: evidence ?? null }),
  }
  return '---\n' + JSON.stringify(header) + '\n---\n' + body
}

function validEvidence(scope: string, kind: Kind, source: Source, stated: unknown) {
  if (kind !== 'candidate') return stated === undefined
  return scope === 'global' && source.origin === 'user' && !!source.project && typeof stated === 'boolean'
}

function parse(scope: string, path: string, text: string) {
  const parts = /^---\r?\n(.*?)\r?\n---(?:\r?\n|$)/s.exec(text)
  if (!parts) return
  // Unrecognized Markdown stays on disk, outside of the memory model. Never
  // invent a source for a file that cannot be checked against the privacy log.
  try {
    const metadata = JSON.parse(parts[1])
    const kind: Kind = metadata.kind
    if (path.startsWith('sessions/') ? kind !== 'session' : kind !== 'note' && kind !== 'candidate') return
    const source = sourceFields(metadata)
    if (scope !== 'global' && source.project && source.project !== scope) return
    const stated: boolean | undefined = metadata.stated
    if (!validEvidence(scope, kind, source, stated)) return
    const body = text.slice(parts[0].length)
    const { evidence } = metadata
    if (evidence != null && (kind !== 'note' || scope !== 'global' || typeof evidence !== 'string')) return
    // Never expose an ambiguous inline quotation from an unmarked personal file.
    if (scope === 'global' && kind === 'note' && source.project && evidence === undefined && /\r?\n\r?\n> /u.test(body))
      return
    return {
      kind,
      source,
      ...(kind === 'session' && (metadata.archived === 'history' ||
        (metadata.archived === 'heartbeat' && source.origin === 'schedule')) &&
        { archived: metadata.archived as Archive }),
      ...(kind === 'candidate' && { stated }),
      ...(evidence && { evidence: String(evidence) }),
      cleaned: metadata.cleaned === true,
      body,
    }
  } catch {
    return
  }
}

function signature(file: string, isDirectory = false) {
  const stat = lstatSync(file, { bigint: true, throwIfNoEntry: false })
  if (!stat) return ''
  if (isDirectory ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1n) throw new Error('unsafe_file')
  return [stat.dev, stat.ino, stat.size, stat.ctimeNs, stat.mtimeNs].join(':')
}

function publicationStamp(dir: string) {
  return signature(join(dir, baselineFile)) + '|' + signature(join(dir, summaryFile))
}

function stamp(dir: string, ledger: Ledger, inherited: Range[]) {
  return [
    signature(join(dir, 'sessions'), true),
    signature(join(dir, 'notes'), true),
    signature(join(dir, baselineFile)),
    digest(JSON.stringify([ledger, inherited])),
  ].join('|')
}

function ledgerAt(dir: string): Ledger {
  const log: Ledger = { ranges: [] }
  for (const line of (readText(join(dir, forgottenFile)) ?? '').split('\n')) {
    if (!line) continue
    const record = JSON.parse(line)
    if ('pending' in record) {
      if (log.pending) throw new Error('invalid_forget_log')
      const { requests, blocked, erase, inherited } = record.pending
      if (
        erase !== undefined &&
        (!Array.isArray(erase) || erase.some((hash) => typeof hash !== 'string' || !/^[0-9a-f]{64}$/.test(hash)))
      )
        throw new Error('invalid_forget_log')
      log.pending = { requests: unique(requests), blocked: unique(blocked), ...(erase && { erase }),
        ...(inherited === true && { inherited: true }) }
    } else if ('acknowledged' in record) {
      if (log.acknowledged || !Array.isArray(record.acknowledged) ||
          record.acknowledged.some((id: unknown) => typeof id !== 'string')) throw Error('invalid_forget_log')
      log.acknowledged = record.acknowledged
    } else {
      const range = coordinates(record)
      if (record.generation !== undefined) {
        if (typeof record.generation !== 'string' || !record.generation) throw Error('invalid_forget_log')
        ;(log.generations ??= {})[JSON.stringify(range)] = record.generation
      }
      log.ranges.push(range)
    }
  }
  return log
}

function saveLedger(dir: string, ledger: Ledger) {
  const lines = ledger.ranges.map(range => JSON.stringify({
    ...coordinates(range), generation: ledger.generations?.[JSON.stringify(range)],
  }))
  if (ledger.acknowledged?.length) lines.push(JSON.stringify({ acknowledged: ledger.acknowledged }))
  if (ledger.pending) lines.push(JSON.stringify({ pending: ledger.pending }))
  writeText(join(dir, forgottenFile), lines.join('\n') + '\n')
}

function finishLedger(log: Ledger, sessionId: string, end: number): Ledger {
  const finish = (ranges: Range[]) =>
    unique(
      ranges.map((r) =>
        r.sessionId === sessionId && r.end === Number.MAX_SAFE_INTEGER && (r.openAt ?? r.start) <= end
          ? { ...r, end }
          : r
      )
    )
  const p = log.pending
  const generations: Record<string, string> = {}
  for (const r of log.ranges) {
    const id = log.generations?.[JSON.stringify(r)]
    if (id) generations[JSON.stringify(finish([r])[0])] = id
  }
  return {
    ...log,
    ...(log.generations && { generations }),
    ranges: finish(log.ranges),
    pending: p && { ...p, blocked: finish(p.blocked), requests: finish(p.requests) },
  }
}

// A second deletion may target different words in a previously sanitized
// turn. A project must acknowledge that particular erasure, not just its span.
function renewMasks(log: Ledger, ranges: Range[]) {
  const ids = log.generations ??= {}
  for (const range of unique(ranges)) ids[JSON.stringify(range)] = randomUUID()
}

const covers = (local: Range, r: Range) =>
  local.sessionId === r.sessionId && local.start <= r.start && local.end >= r.end

function inheritedRanges(log: Ledger, global: Ledger) {
  const seen = new Set(log.acknowledged)
  return global.ranges.filter(r => {
    const id = global.generations?.[JSON.stringify(r)]
    return id ? !seen.has(id) : !log.ranges.some(l => covers(l, r))
  })
}

function providersOf(value: unknown): string[] {
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string' || !item))
    throw new Error('invalid_baseline')
  return [...new Set<string>(value)]
}

function sourcesOf(value: unknown): Sources | undefined {
  if (value === undefined) return
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid_baseline')
  const sources: Sources = {}
  for (const [path, source] of Object.entries(value)) {
    if (!markdown.test(path)) throw new Error('invalid_baseline')
    sources[path] = sourceFields(source)
  }
  return sources
}

function baselineAt(dir: string): { baseline: Baseline; publishedProviders?: string[]; publishedSources?: Sources } {
  const data = JSON.parse(readText(join(dir, baselineFile)) ?? '{}')
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('invalid_baseline')
  const { publishedProviders, publishedSources, ...baseline } = data
  if (
    Object.entries(baseline).some(
      ([path, hash]) =>
        (path !== summaryFile && !markdown.test(path)) || typeof hash !== 'string' || !/^[0-9a-f]{64}$/.test(hash)
    )
  )
    throw new Error('invalid_baseline')
  return {
    baseline,
    // An existing publication without provenance must be rebuilt before use.
    publishedSources: sourcesOf(publishedSources) ?? (baseline[summaryFile] ? undefined : {}),
    publishedProviders: publishedProviders === undefined ? undefined : providersOf(publishedProviders),
  }
}

function baselineText(files: Baseline, publishedProviders: string[], publishedSources?: Sources) {
  return JSON.stringify({ ...files, publishedProviders, publishedSources })
}

function hashes(entries: Entry[], summary?: string): Baseline {
  const result = Object.fromEntries(entries.map((entry) => [entry.path, entry.hash]))
  if (summary !== undefined) result[summaryFile] = digest(summary)
  return result
}

// The SQLite writer lock serializes processes, but cannot roll back a rename
// after process death. Keep an undo journal beside the Markdown until the
// last replacement succeeds. Recovery is idempotent, even if interrupted.
type Replacement = [path: string, text: string | undefined]
function replace(dir: string, [path, text]: Replacement) {
  const file = join(dir, path)
  if (text !== undefined) writeText(file, text)
  else if (signature(file)) unlinkSync(file)
}

function recoverPublication(dir: string) {
  const file = join(dir, journalFile)
  const data = readText(file)
  if (data === undefined) return
  const undo = JSON.parse(data)
  if (!Array.isArray(undo) || !undo.length) throw Error('invalid_publication')
  for (const [path, old, expected] of undo.reverse()) {
    if ((path !== summaryFile && path !== baselineFile && !markdown.test(path)) ||
      (old !== null && typeof old !== 'string')) throw Error('invalid_publication')
    const current = readText(join(dir, path))
    if (current === (old ?? undefined)) continue
    // Never overwrite an intervening manual edit with a backup.
    if ((current === undefined ? null : digest(current)) !== expected) throw Error('stale_publication')
    replace(dir, [path, old ?? undefined])
  }
  unlinkSync(file)
}

function publishFiles(dir: string, changes: Replacement[], check?: (path: string, old?: string) => void) {
  const file = join(dir, journalFile)
  const undo = changes.map(([path, text]) => {
    const old = readText(join(dir, path))
    check?.(path, old)
    return [path, old ?? null, text === undefined ? null : digest(text)]
  })
  writeText(file, JSON.stringify(undo))
  try {
    for (const change of changes) replace(dir, change)
    unlinkSync(file)
  } catch (error) {
    recoverPublication(dir)
    throw error
  }
}

export class Files {
  private state: State
  private allowed: (source: Source) => boolean
  private cache = new Map<string, ScopeCache>()
  private publications = new WeakMap<View, string>()

  constructor(state: State, allowed: (source: Source) => boolean = () => true) {
    this.state = state
    this.allowed = allowed
    state.db.exec(`
      CREATE TABLE IF NOT EXISTS file_reads (
        scope TEXT, path TEXT, reads INTEGER NOT NULL, last_read INTEGER NOT NULL,
        PRIMARY KEY (scope,path)
      )
    `)
    this.dir('global')
  }

  private dir(scope: string) {
    const root = this.state.directory
    const dir = scope === 'global' ? directory(root, scope) : directory(root, 'projects', scope)
    directory(dir, 'sessions')
    directory(dir, 'notes')
    if (signature(join(dir, journalFile))) {
      this.state.write(() => recoverPublication(dir))
      this.cache.delete(scope)
    }
    return dir
  }

  scopes() {
    const projects = readdirSync(directory(this.state.directory, 'projects'), { withFileTypes: true })
      .filter((item) => item.isDirectory() && /^[a-zA-Z0-9_-]+$/.test(item.name) && item.name !== 'global')
      .map((item) => item.name)
    return ['global', ...projects]
  }

  ranges(scope: string): Range[] {
    return ledgerAt(this.dir(scope)).ranges
  }

  private existingDir(scope: string) {
    if (!/^[a-zA-Z0-9_-]+$/.test(scope)) return
    let dir = this.state.directory
    if (!signature(dir, true)) return
    for (const part of scope === 'global' ? [scope] : ['projects', scope]) {
      dir = join(dir, part)
      if (!signature(dir, true)) return
    }
    return dir
  }

  // Read-only observers must not create directories or recover an interrupted
  // publication. If the existing ledger can't be verified, hide its records.
  private observedDir(scope: string) {
    const dir = this.existingDir(scope)
    if (dir && !signature(join(dir, journalFile))) return dir
  }

  // A project binding alone doesn't mean a library has been opened. For
  // existing data, keep normal publication recovery and visibility checks.
  searchView(scope: string) {
    return this.state.write(() => {
      const dir = this.existingDir(scope)
      if (!dir) return
      const records = signature(join(dir, 'sessions'), true) || signature(join(dir, 'notes'), true)
      if (records || signature(join(dir, summaryFile)) || signature(join(dir, journalFile))) return this.view(scope)
    })
  }

  observedRanges(scope: string): Range[] | null {
    try {
      const dir = this.observedDir(scope)
      if (!dir) return null
      const log = ledgerAt(dir)
      return log.pending ? null : log.ranges
    } catch {
      return null
    }
  }

  // Creating the first local binding for an authorized checkout does not
  // add any sources when its library still contains only project metadata.
  observedEmptyProject(scope: string) {
    const dir = this.observedDir(scope)
    return !!dir && readdirSync(dir).every(name => name === 'project.json' ||
      ((name === 'sessions' || name === 'notes') && signature(join(dir, name), true) &&
        !readdirSync(join(dir, name)).length))
  }

  // Unlike a normal view, this projection never creates a directory,
  // recovers a publication or advances read counts. Iterate under readMemory
  // so the source permissions and the two ledgers belong to one read.
  *observedDocuments(scope: string, allowed: (source: Source) => boolean, exact?: string) {
    const dir = this.observedDir(scope)
    const root = scope === 'global' ? dir : this.observedDir('global')
    if (!dir || !root) throw Error('unavailable')
    const ledger = ledgerAt(dir)
    const global = dir === root ? ledger : ledgerAt(root)
    if (ledger.pending || global.pending) throw Error('unavailable')
    const inherited = dir === root ? [] : inheritedRanges(ledger, global)
    if (!exact || exact === summaryFile) {
      const file = join(dir, summaryFile)
      if (this.visible(scope, baselineAt(dir).publishedSources, allowed, inherited)) {
        const body = readText(file)
        if (body !== undefined)
          yield { path: summaryFile, kind: 'summary' as const, time: lstatSync(file).mtimeMs, body }
      }
      if (exact) return
    }
    for (const folder of ['sessions', 'notes']) {
      if (exact && !exact.startsWith(folder + '/')) continue
      const base = join(dir, folder)
      if (!signature(base, true)) continue
      for (const name of readdirSync(base)) {
        const path = folder + '/' + name
        if ((exact && path !== exact) || !markdown.test(path) || redact(path) !== path) continue
        const file = join(base, name)
        const cached = this.cache.get(scope)?.files.get(path)
        const item = cached && cached.signature === signature(file) ? cached : parse(scope, path, readText(file) ?? '')
        if (!item || item.kind === 'candidate' || item.archived === 'heartbeat') continue
        const { kind, source, body, cleaned } = item
        if (!allowed(source) || inherited.some(r => overlaps(r, source)) ||
          (!cleaned && ledger.ranges.some(r => overlaps(r, source)))) continue
        yield { path, kind, time: source.time, body }
      }
    }
  }

  // Resolve the link only on click. A normal view would open a write
  // transaction and scan unrelated documents in the project.
  observedSession(scope: string, ref: Range & { time: number }) {
    const dir = this.observedDir(scope)
    if (!dir || !signature(join(dir, 'sessions'), true)) return
    for (const name of readdirSync(join(dir, 'sessions'))) {
      const path = 'sessions/' + name
      if (!name.startsWith(ref.time + '-') || !markdown.test(path)) continue
      const source = parse(scope, path, readText(join(dir, path)) ?? '')?.source
      if (source && source.sessionId === ref.sessionId && source.start === ref.start &&
        source.end === ref.end && source.time === ref.time && this.allowed(source)) return path
    }
  }

  requests(scope: string): Range[] {
    return ledgerAt(this.dir(scope)).pending?.requests ?? []
  }
  blocked(scope: string): Range[] {
    return ledgerAt(this.dir(scope)).pending?.blocked ?? []
  }
  pending(scope: string) {
    return !!ledgerAt(this.dir(scope)).pending
  }

  // Invalidate even an erase-by-path that finished between two steps and
  // left no additional denied range. Also notice portable ledger changes.
  privacyVersion(scope: string, previous?: string): string | undefined {
    const log = ledgerAt(this.dir(scope))
    if (log.pending) return
    const epoch = this.state.get('erasure:' + scope, 0)
    const version = digest(JSON.stringify(['', epoch, log.ranges]))
    if (previous === undefined || previous === version) return version
    // Upgrade a pre-existing reader only if both of its old privacy epochs
    // still match. Never withdraw live work solely due to the schema change.
    if (scope !== 'global') {
      const global = this.privacyVersion('global')
      if (global && previous === digest(JSON.stringify([global, epoch, log.ranges]))) return version
    }
  }

  // A private turn may add a global range without changing any personal
  // memory. Keep a stable version for readers only across those exact local
  // transitions. Jobs still compare the full ledger version. A portable edit,
  // pending cleanup or explicit erasure breaks the chain.
  readerVersion(scope: string, previous?: string) {
    if (scope !== 'global') return this.privacyVersion(scope, previous)
    const current = this.privacyVersion(scope)
    if (!current) return
    const mask = this.state.get<{ current: string; base: string } | undefined>('personalMask', undefined)
    const version = mask?.current === current ? mask.base : current
    if (previous === undefined || previous === version) return version
  }

  private preserveReaders(base?: string) {
    if (base) this.state.set('personalMask', { base, current: this.privacyVersion('global') })
  }

  // A project may have already cleaned a file and retained unrelated paragraphs.
  // Only a matching local erasure covers a personal mask. Do not grant an old
  // "cleaned" flag authority over a newly blocked interval.
  inherited(scope: string, local?: Ledger): Range[] {
    if (scope === 'global') return []
    return inheritedRanges(local ?? ledgerAt(this.dir(scope)), ledgerAt(this.dir('global')))
  }

  private acknowledge(log: Ledger, accepted: Range[]) {
    const global = ledgerAt(this.dir('global'))
    const seen = new Set(log.acknowledged)
    const ids = global.ranges.flatMap(r => {
      const id = global.generations?.[JSON.stringify(r)]
      return id && (seen.has(id) || accepted.some(l => covers(l, r))) ? [id] : []
    })
    if (ids.length) log.acknowledged = ids
    else delete log.acknowledged
  }

  private visible(scope: string, sources?: Sources, allowed = this.allowed, inherited = this.inherited(scope)) {
    return !!sources && Object.values(sources).every(source =>
      (scope === 'global' || !source.project || source.project === scope) &&
      !inherited.some(r => overlaps(r, source)) && allowed(source))
  }

  // A continuation must still refer to the exact summary and baseline it
  // started with. Avoid rescanning unrelated Markdown for every tool call.
  publicationCurrent(view: View) {
    return this.state.write(() =>
      this.publications.get(view) === publicationStamp(this.dir(view.scope)) &&
      this.visible(view.scope, view.publishedSources))
  }

  private scan(scope: string, cleanup: boolean, fresh = true, allowed = this.allowed): View {
    const dir = this.dir(scope)
    const ledger = ledgerAt(dir)
    const previous = fresh ? undefined : this.cache.get(scope)?.files
    this.cache.delete(scope)
    if (ledger.pending && !cleanup) throw new Error('cleanup_pending')
    const inherited = this.inherited(scope, ledger)
    const scopeStamp = cleanup ? '' : stamp(dir, ledger, inherited)
    const publication = publicationStamp(dir)
    const { baseline, publishedProviders: owners, publishedSources } = baselineAt(dir)
    const retire = new Set<Range>()
    const masked = (source: Source) => {
      const matches = inherited.filter(r => overlaps(r, source))
      if (matches.length && allowed(source)) for (const r of matches) retire.add(r)
      return !!matches.length
    }
    if (inherited.length) for (const source of Object.values(publishedSources ?? {})) masked(source)
    const summary = readText(join(dir, summaryFile))
    const entries: Entry[] = []
    const skipped: string[] = []
    const providers = new Set<string>()
    const next = new Map<string, Cached>()
    const reads = new Map(
      this.state.db
        .prepare('SELECT * FROM file_reads WHERE scope=?')
        .all(scope)
        .map((row) => [String(row.path), row])
    )
    for (const folder of ['sessions', 'notes']) {
      for (const name of readdirSync(join(dir, folder)).sort()) {
        const path = folder + '/' + name
        if (!markdown.test(path)) continue
        const file = join(dir, path)
        const revision = signature(file)
        let item = previous?.get(path)
        if (item?.signature !== revision) {
          const text = readText(file)
          if (text === undefined) throw new Error('stale_view')
          const parsed = parse(scope, path, text)
          if (!parsed) {
            skipped.push(path)
            continue
          }
          item = { ...parsed, hash: digest(text), signature: revision }
        }
        const { source, body, kind, stated, cleaned, hash, evidence } = item
        if (inherited.length && masked(source)) continue
        if (!cleanup && !cleaned && ledger.ranges.some((range) => overlaps(range, source))) continue
        if (!cleanup) next.set(path, item)
        if (kind !== 'candidate' && baseline[path] && source.provider) providers.add(source.provider)
        const usage = reads.get(path)
        entries.push({
          path,
          body,
          source: { ...source },
          kind,
          ...(item.archived && { archived: item.archived }),
          ...(kind === 'candidate' && { stated }),
          ...(evidence && { evidence }),
          hash,
          reads: Number(usage?.reads ?? 0),
          lastRead: Number(usage?.last_read ?? 0),
        })
      }
    }
    const current = hashes(entries, summary)
    // Once published, ownership must survive deletion or edits of the last
    // source file. Only unmarked summaries infer it from published files.
    const publishedProviders = owners ?? [...providers]
    // A summary is indivisible. If a source is revoked, withhold it immediately
    // and have the organizer start again with just the currently visible files.
    const rebuild = !this.visible(scope, publishedSources, allowed, inherited)
    const baseVersion = digest(
      JSON.stringify({
        scope,
        summary: current[summaryFile],
        // Cleanup compares the ledger separately so closing a live turn
        // doesn't invalidate work on an otherwise identical snapshot.
        ledger: cleanup ? undefined : ledger,
        baseline,
        publishedProviders,
        publishedSources,
        rebuild,
      })
    )
    const version = digest(JSON.stringify({ baseVersion, current }))
    const changed = Object.keys(current).filter(path => current[path] !== baseline[path] &&
      (cleanup || next.get(path)?.archived !== 'heartbeat'))
    const deleted = Object.keys(baseline).filter((path) => !(path in current))
    if (!cleanup) {
      const pending = entries.filter((e) => e.archived !== 'heartbeat' && e.kind !== 'candidate' && e.hash !== baseline[e.path])
      if (this.cache.size >= 8) this.cache.delete(this.cache.keys().next().value!)
      this.cache.set(scope, {
        files: next,
        scanned: performance.now(),
        stamp: scopeStamp,
        pending,
        sources: publishedSources,
        summaryHash: current[summaryFile],
      })
    }
    const view: View = {
      scope,
      version,
      baseVersion,
      ...(cleanup && { ledger }),
      ...(retire.size && { inherited: [...retire] }),
      entries,
      summary: rebuild ? '' : (summary ?? ''),
      publishedProviders,
      publishedSources,
      rebuild,
      changed,
      deleted,
      skipped,
    }
    this.publications.set(view, publication)
    return view
  }

  view(scope: string, cleanup = false): View {
    // Interactive reads reuse unchanged entries. Publication and cleanup pass
    // through scan's fresh path and rehash every input before committing.
    return this.state.write(() => this.scan(scope, cleanup, cleanup))
  }

  updatedAt(scope: string) {
    const dir = this.dir(scope)
    if (ledgerAt(dir).pending) return
    const stat = lstatSync(join(dir, summaryFile), { throwIfNoEntry: false })
    if (stat && (!stat.isFile() || stat.nlink !== 1)) throw new Error('unsafe_file')
    return stat?.mtimeMs
  }

  // Only private, machine-generated candidates use an inline quotation.
  // Ordinary notes are arbitrary Markdown, including blockquotes.
  noteParts(scope: string, entry: Pick<Entry, 'kind' | 'body' | 'evidence'>): { body: string; evidence?: string } {
    const { body, kind, evidence } = entry
    if (scope === 'global' && kind === 'candidate') {
      const separator = /\r?\n\r?\n> /u.exec(body)
      if (separator)
        return { body: body.slice(0, separator.index), evidence: body.slice(separator.index + separator[0].length) }
    }
    return { body, ...(evidence && { evidence }) }
  }

  private checkedView(scope: string, version: string) {
    const view = this.scan(scope, false)
    if (view.version !== version) throw new Error('stale_view')
    return view
  }

  edit(scope: string, version: string, path: string, body: string) {
    this.state.write(() => {
      const view = this.checkedView(scope, version)
      const dir = this.dir(scope)
      if (typeof body !== 'string') throw new Error('invalid_input')
      const text = redact(body)
      if (path === summaryFile) {
        if (text.includes('<!-- cobot-provider:') || view.summary.includes('<!-- cobot-provider:'))
          throw new Error('invalid_input')
        if (bounded(text, 2500) !== text) throw new Error('summary_too_long')
        if (text === view.summary) return
        if (view.rebuild) throw new Error('access_changed')
        this.snapshot(view)
        if ((readText(join(dir, path)) ?? '') !== view.summary) throw new Error('stale_view')
        writeText(join(dir, path), text)
      } else {
        const entry = view.entries.find((e) => e.path === path)
        if (entry?.kind !== 'note' || !text.trim() || text.length > 4000) throw new Error('invalid_input')
        if (entry.body === text) return
        const cleaned = this.cache.get(scope)!.files.get(path)!.cleaned
        writeText(join(dir, path), encode('note', entry.source, text, { cleaned, evidence: entry.evidence }))
      }
      // Leave the baseline untouched so the next organizer sees the edit.
      this.cache.delete(scope)
    })
  }

  discard(scope: string, version: string, path: string) {
    this.state.write(() => {
      const view = this.checkedView(scope, version)
      const entry = view.entries.find((e) => e.path === path)
      if (entry?.kind !== 'candidate') throw new Error('invalid_input')
      const dir = this.dir(scope)
      const { baseline } = baselineAt(dir)
      const old = baseline[path]
      const save = () =>
        writeText(join(dir, baselineFile), baselineText(baseline, view.publishedProviders, view.publishedSources))
      this.state.db.prepare('DELETE FROM file_reads WHERE scope=? AND path=?').run(scope, path)
      // Dropping unpublished evidence is not a deletion of published memory.
      if (old) {
        delete baseline[path]
        save()
      }
      try {
        unlinkSync(join(dir, path))
      } catch (error) {
        if (old) {
          baseline[path] = old
          save()
        }
        throw error
      }
      this.cache.delete(scope)
    })
  }

  // The foreground needs only the summary and unpublished progress. Read
  // the ledger and summary on every step, but stat only pending inputs when
  // directory membership and the baseline are unchanged. Background scans
  // still detect in-place edits of previously published files.
  context(scope: string, allowed = this.allowed, includeSources = false) {
    return this.state.write(() => {
      const dir = this.dir(scope)
      const ledger = ledgerAt(dir)
      if (ledger.pending) throw new Error('cleanup_pending')
      const inherited = this.inherited(scope, ledger)
      const cached = this.cache.get(scope)
      const result = (summary: string, index: ScopeCache) => ({
        summary, entries: index.pending,
        ...(includeSources && {
          sources: index.sources,
          // Tracking retains every dependency. Skip retired ticks only when
          // suggesting source references to the model.
          isHeartbeat: (path: string) => index.files.get(path)?.archived === 'heartbeat',
        }),
      })
      if (
        cached &&
        cached.stamp === stamp(dir, ledger, inherited) &&
        cached.pending.every(({ path }) => cached.files.get(path)?.signature === signature(join(dir, path)))
      ) {
        const summary = this.visible(scope, cached.sources, allowed, inherited) ? readText(join(dir, summaryFile)) : ''
        return result(summary ?? '', cached)
      }
      const { summary } = this.scan(scope, false, false, allowed)
      return result(summary, this.cache.get(scope)!)
    })
  }

  read(scope: string, path: string, publicOnly = false): Entry | undefined {
    if (!markdown.test(path)) return
    return this.state.write(() => {
      const dir = this.dir(scope)
      const log = ledgerAt(dir)
      if (log.pending) throw new Error('cleanup_pending')
      const text = readText(join(dir, path))
      if (text === undefined) return
      const parsed = parse(scope, path, text)
      if (!parsed || (publicOnly && (parsed.kind === 'candidate' || parsed.archived === 'heartbeat')) || !this.allowed(parsed.source)) return
      const { cleaned, ...entry } = parsed
      if (this.inherited(scope, log).some(r => overlaps(r, entry.source))) return
      if (!cleaned && log.ranges.some((range) => overlaps(range, entry.source))) return
      const lastRead = Date.now()
      const usage = this.state.db
        .prepare(
          `
        INSERT INTO file_reads VALUES (?,?,1,?)
        ON CONFLICT(scope,path) DO UPDATE SET reads=reads+1, last_read=excluded.last_read
        RETURNING reads
      `
        )
        .get(scope, path, lastRead)
      return { ...entry, hash: digest(text), path, reads: Number(usage!.reads), lastRead }
    })
  }

  // Reuse redacted text and ordering across nearby searches. Directory
  // replacements and erasures invalidate the index immediately. An external
  // in-place edit can add a match between scans, but never return an old hit.
  search(scope: string, query: string, offset: number, allowed = this.allowed) {
    return this.state.write(() => {
      const dir = this.dir(scope)
      const ledger = ledgerAt(dir)
      if (ledger.pending) throw Error('cleanup_pending')
      const needle = query.toLowerCase()
      const excerpt = (text: string, lower: string, index: number) => {
        index = originalOffset(text, lower, index)
        return text.slice(Math.max(0, index - 160), index + Math.max(400, needle.length))
      }
      const inherited = this.inherited(scope, ledger)
      let cached = this.cache.get(scope)
      if (cached && (performance.now() - cached.scanned > 1000 ||
          cached.stamp !== stamp(dir, ledger, inherited))) cached = undefined
      for (let attempt = 0; attempt < 2; attempt++) {
        if (!cached) {
          this.scan(scope, false, false, allowed)
          cached = this.cache.get(scope)!
        }
        cached.lookup ??= [...cached.files].filter(([, e]) => e.kind !== 'candidate' && e.archived !== 'heartbeat')
          .sort(([, a], [, b]) => b.source.time - a.source.time || b.source.start - a.source.start)
        const matches: SearchHit[] = []
        let skip = offset
        for (const [path, entry] of cached.lookup) {
          const lower = entry.searchable ??= redact(entry.body).toLowerCase()
          const index = lower.indexOf(needle)
          if (index < 0 || !allowed(entry.source)) continue
          if (entry.signature !== signature(join(dir, path))) {
            cached = undefined
            break
          }
          if (skip-- > 0) continue
          matches.push({ path, kind: entry.kind, source: entry.source, time: entry.source.time,
            excerpt: excerpt(redact(entry.body), lower, index) })
          if (matches.length > 12) break
        }
        if (!cached) continue
        // Prefer individual evidence with precise source references. A literal
        // search also covers independently edited text in the current summary.
        if (needle && skip <= 0 && matches.length <= 12 && cached.sources &&
          this.visible(scope, cached.sources, allowed, inherited)) {
          const file = join(dir, summaryFile)
          const text = redact(unmarkedSummary(readText(file) ?? ''))
          const lower = text.toLowerCase()
          const index = lower.indexOf(needle)
          if (index >= 0) matches.push({
            path: summaryFile, kind: 'summary', time: lstatSync(file).mtimeMs,
            excerpt: excerpt(text, lower, index), sources: Object.values(cached.sources),
          })
        }
        return matches
      }
      throw Error('stale_view')
    })
  }

  private writableDir(scope: string, source: Source) {
    const dir = this.dir(scope)
    const log = ledgerAt(dir)
    if (log.pending || [...log.ranges, ...this.inherited(scope, log)].some((range) => overlaps(range, source)))
      throw new Error('source_blocked')
    if (scope !== 'global' && source.project && source.project !== scope) throw Error('invalid_source')
    return dir
  }

  append(scope: string, kind: Kind, source: Source, body: string, stated?: boolean): Entry {
    return this.state.write(() => {
      const dir = this.writableDir(scope, source)
      if (!['session', 'note', 'candidate'].includes(kind) || !body.trim()) throw new Error('invalid_entry')
      if (!validEvidence(scope, kind, source, stated)) throw new Error('invalid_entry')
      const folder = kind === 'session' ? 'sessions' : 'notes'
      const path = folder + '/' + source.time + '-' + randomUUID() + '.md'
      const text = encode(kind, source, body, { stated })
      writeText(join(dir, path), text)
      return {
        path,
        kind,
        source,
        ...(kind === 'candidate' && { stated }),
        body,
        hash: digest(text),
        reads: 0,
        lastRead: 0,
      }
    })
  }

  // Write the session last, since its presence marks the whole group done
  // after a restart. A retry may find earlier candidates already adopted.
  appendExtraction(
    scope: string,
    source: Source,
    body: string,
    notes: { source: Source; body: string; stated: boolean }[]
  ) {
    return this.state.write(() => {
      if (notes.length) this.writableDir(scope, source)
      const existing = notes.length ? this.view('global').entries : []
      const created: Entry[] = []
      try {
        for (const note of notes) {
          const turn = note.source
          if (
            scope === 'global' ||
            source.origin !== 'user' ||
            turn.project !== scope ||
            turn.sessionId !== source.sessionId ||
            turn.start < source.start ||
            turn.end > source.end
          )
            throw new Error('invalid_entry')
          if (
            existing.some(
              (e) =>
                e.kind !== 'session' &&
                e.source.sessionId === turn.sessionId &&
                e.source.start === turn.start &&
                e.source.end === turn.end &&
                (e.body === note.body || (e.evidence && note.body.endsWith('\n\n> ' + e.evidence)))
            )
          )
            continue
          const entry = this.append('global', 'candidate', turn, note.body, note.stated)
          created.push(entry)
          existing.push(entry)
        }
        if (body) this.append(scope, 'session', source, body)
        return created.length
      } catch (error) {
        for (const entry of created) unlinkSync(join(this.dir('global'), entry.path))
        throw error
      }
    })
  }

  private snapshotDir(scope: string) {
    return directory(this.state.directory, 'snapshots', scope)
  }

  snapshots(scope: string): string[] {
    if (this.pending(scope)) return []
    return readdirSync(this.snapshotDir(scope))
      .filter((name) => snapshotFile.test(name))
      .map((name) => name.slice(0, -5))
      .sort((a, b) => Number(b) - Number(a))
  }

  // A rollback changes only SUMMARY.md. Already processed inputs stay
  // consumed, while later manual edits and unpublished files remain pending.
  private snapshot({ scope, publishedProviders, publishedSources }: View) {
    const dir = this.dir(scope)
    const ids = this.snapshots(scope)
    const id = Math.max(Date.now(), Number(ids[0] ?? 0) + 1)
    const saved = {
      summary: readText(join(dir, summaryFile)) ?? null,
      publishedProviders,
      publishedSources,
      key: readText(join(dir, snapshotKey)) ?? '',
    }
    const folder = this.snapshotDir(scope)
    writeText(join(folder, id + '.json'), JSON.stringify(saved))
    for (const old of ids.slice(snapshotLimit - 1)) unlinkSync(join(folder, old + '.json'))
  }

  private readSnapshot(scope: string, id: string) {
    if (!this.snapshots(scope).includes(id)) throw new Error('snapshot_unavailable')
    const data = readText(join(this.snapshotDir(scope), id + '.json'))
    if (!data) throw new Error('snapshot_unavailable')
    const saved = JSON.parse(data)
    if (saved.key !== (readText(join(this.dir(scope), snapshotKey)) ?? '')) throw new Error('snapshot_expired')
    if (saved.summary !== null && typeof saved.summary !== 'string') throw new Error('snapshot_unavailable')
    const publishedSources = sourcesOf(saved.publishedSources)
    if (!this.visible(scope, publishedSources)) throw new Error('snapshot_unavailable')
    return {
      summary: saved.summary as string | null,
      publishedProviders: providersOf(saved.publishedProviders),
      publishedSources,
    }
  }

  snapshotSummary(scope: string, id: string) {
    return this.state.write(() => this.readSnapshot(scope, id).summary ?? '')
  }

  // Only a snapshot of the exact last published version can identify the
  // user's changes to an otherwise regenerated summary.
  beforeEdit(view: View) {
    if (view.rebuild || view.publishedProviders.length > 1) return
    const { baseline } = baselineAt(this.dir(view.scope))
    for (const id of this.snapshots(view.scope)) {
      try {
        const prior = this.snapshotSummary(view.scope, id)
        if (digest(prior) === baseline[summaryFile]) return bounded(redact(prior), 2500)
      } catch {
        // An unavailable snapshot cannot supply comparison text.
      }
    }
  }

  restore(scope: string, id: string, version?: string) {
    this.state.write(() => {
      if (version !== undefined) this.checkedView(scope, version)
      const saved = this.readSnapshot(scope, id)
      const dir = this.dir(scope)
      const { baseline } = baselineAt(dir)
      if (saved.summary !== null) baseline[summaryFile] = digest(saved.summary)
      else delete baseline[summaryFile]
      publishFiles(dir, [
        [summaryFile, saved.summary ?? undefined],
        [baselineFile, baselineText(baseline, saved.publishedProviders, saved.publishedSources)],
      ])
    })
  }

  publish(
    view: View,
    summary: string,
    {
      deferred = new Set(),
      providers,
      decisions = [],
      archive = new Map(),
    }: {
      deferred?: Set<string>
      providers?: string[]
      decisions?: Decision[]
      archive?: Map<string, Archive>
    } = {}
  ) {
    return this.state.write(() => {
      const { scope } = view
      const dir = this.dir(scope)
      const current = this.scan(scope, false)
      // A concurrent append belongs to the next batch. Edits, removals,
      // restored deletions and changes to the privacy ledger still invalidate this draft.
      const { files, summaryHash } = this.cache.get(scope)!
      if (
        current.baseVersion !== view.baseVersion ||
        view.entries.some((e) => files.get(e.path)?.hash !== e.hash) ||
        view.deleted.some((path) => files.has(path))
      )
        throw new Error('stale_view')
      const next = hashes(view.entries, summary)
      if (deferred.size) {
        const { baseline: before } = baselineAt(dir)
        for (const path of deferred) {
          if (!markdown.test(path)) throw new Error('invalid_deferred_path')
          if (!current.rebuild && before[path]) next[path] = before[path]
          else delete next[path]
        }
      }
      // A restored summary can still refer to a file removed before rollback.
      // Keep its grant until an explicit deletion is processed or we rebuild.
      const sources: Sources = current.rebuild ? {} : { ...current.publishedSources }
      for (const path of current.deleted) delete sources[path]
      const changes = new Map<string, string | undefined>()
      for (const { path, source, kind, hash, body, archived } of view.entries) {
        if (kind === 'candidate') continue
        const reason = archive.get(path)
        if (reason && !archived) {
          if (kind !== 'session' || (reason === 'heartbeat' && source.origin !== 'schedule') ||
              deferred.has(path) || !this.allowed(source)) throw Error('access_changed')
          // Commit the marker, publication and source ownership together. A
          // failed reorganization must leave the original evidence untouched.
          const text = encode(kind, source, body, { cleaned: files.get(path)!.cleaned, archived: reason })
          changes.set(path, text)
          next[path] = digest(text)
          // Keep prior heartbeat dependencies until a full rebuild. Ordinary
          // history, including a new input, still contributes to the summary.
          if (reason === 'history') sources[path] = source
          continue
        }
        if (archived === 'heartbeat') continue
        // Rollback can leave a consumed file outside the restored summary.
        // A now-inaccessible file is not an input to the next publication.
        if (next[path] === hash && this.allowed(source)) sources[path] = source
      }
      // Only an adoption gives a candidate ownership of public memory.
      for (const [path, statement] of decisions) {
        const entry = files.get(path)
        if (entry?.kind !== 'candidate' || !next[path] || deferred.has(path) || changes.has(path))
          throw new Error('unknown_entry')
        if (statement === null) {
          changes.set(path, undefined)
          delete next[path]
          this.state.db.prepare('DELETE FROM file_reads WHERE scope=? AND path=?').run(scope, path)
        } else {
          const evidence = this.noteParts(scope, entry).evidence
          if (!statement.trim() || !evidence) throw new Error('invalid_adoption')
          const text = encode('note', entry.source, statement, { cleaned: entry.cleaned, evidence })
          changes.set(path, text)
          next[path] = digest(text)
          sources[path] = entry.source
        }
      }
      if (!this.visible(scope, sources)) throw new Error('access_changed')
      const published = providersOf(
        providers ?? [
          ...(current.rebuild ? [] : current.publishedProviders),
          ...Object.values(sources).flatMap((s) => (s.provider ? [s.provider] : [])),
        ]
      )
      const changed = next[summaryFile] !== summaryHash
      if (changed) this.snapshot(current)
      const writes: Replacement[] = []
      if (changed) writes.push([summaryFile, summary])
      writes.push([baselineFile, baselineText(next, published, sources)], ...changes)
      publishFiles(dir, writes, (path, old) => {
        if (path === summaryFile && (old === undefined ? undefined : digest(old)) !== summaryHash)
          throw new Error('stale_view')
        if (changes.has(path) && (old === undefined || digest(old) !== files.get(path)!.hash))
          throw new Error('stale_view')
      })
      // Creating a blank file to advance the baseline does not change what the user sees.
      return changed && (summaryHash !== undefined || !!summary)
    })
  }

  private purge(scope: string) {
    this.cache.delete(scope)
    const dir = this.dir(scope)
    const snapshots = this.snapshotDir(scope)
    // Rotate only when saved content can be affected. A new private turn
    // changes the ledger but cannot make an unrelated snapshot unsafe.
    writeText(join(dir, snapshotKey), randomUUID())
    // A process killed between write and rename may have left temporary copies.
    for (const folder of [snapshots, dir, join(dir, 'sessions'), join(dir, 'notes')]) {
      for (const file of readdirSync(folder)) {
        if ((folder === snapshots && snapshotFile.test(file)) || /^\.cobot-[0-9a-f-]{36}\.tmp$/.test(file))
          unlinkSync(join(folder, file))
      }
    }
  }

  forget(scope: string, ranges: Range[], request: Range | Range[] = [], erasePath?: string, inherited = false) {
    this.state.write(() => {
      const dir = this.dir(scope)
      const ledger = ledgerAt(dir)
      if (inherited && (ledger.pending || scope === 'global')) throw Error('stale_view')
      const added = Array.isArray(request) ? request : [request]
      if (scope === 'global') {
        const privateOnly = !added.length && !erasePath && !ledger.pending && ranges.length &&
          ranges.every(r => r.openAt !== undefined)
        this.state.set('personalMaskPending', privateOnly ? this.readerVersion(scope) : undefined)
      }
      const blocked = unique([...(ledger.pending?.blocked ?? []), ...ranges, ...added])
      this.state.set('erasure:' + scope, this.state.get('erasure:' + scope, 0) + 1)
      const requests = unique([...(ledger.pending?.requests ?? []), ...added])
      const erase = new Set(ledger.pending?.erase)
      if (erasePath !== undefined) {
        if (!markdown.test(erasePath)) throw new Error('invalid_input')
        erase.add(digest(erasePath))
      }
      // Freeze the accepted generations before any model call. While pending,
      // ordinary reads are blocked. A later erasure must still hide the files
      // from an older cleanup job, even at exactly the same coordinates.
      if (scope === 'global') renewMasks(ledger, [...ranges, ...added])
      else this.acknowledge(ledger, [...ranges, ...added])
      saveLedger(dir, {
        ...ledger,
        ranges: unique([...ledger.ranges, ...blocked]),
        pending: { blocked, requests, ...(erase.size && { erase: [...erase] }), ...(inherited && { inherited: true }) },
      })
      this.cache.delete(scope)
      // Explicit erasure can match text that now exists only in a snapshot.
      // For a private range, wait until cleanup identifies affected copies.
      if (added.length || erasePath) this.purge(scope)
    })
  }

  finishTurn(scope: string, sessionId: string, end: number) {
    this.state.write(() => {
      const dir = this.dir(scope)
      const log = ledgerAt(dir)
      if (!log.ranges.some((r) => r.sessionId === sessionId && r.end === Number.MAX_SAFE_INTEGER)) return
      const base = scope === 'global' && !log.pending ? this.readerVersion(scope) : undefined
      saveLedger(dir, finishLedger(log, sessionId, end))
      this.preserveReaders(base)
    })
  }

  clean(
    view: View,
    replacement: string | null,
    edits: Record<string, string>,
    unpublished: Range[] = [],
    options: { providers?: string[]; multipleTurns?: (source: Source) => boolean } = {}
  ) {
    return this.state.write(() => {
      const { scope } = view
      const dir = this.dir(scope)
      const current = this.scan(scope, true)
      const ledger = current.ledger
      let expected = view.ledger
      if (current.version !== view.version || !expected?.pending || !ledger?.pending) throw new Error('stale_view')
      // Replay only the normal end of a turn that was open when this job
      // started. New requests and every other ledger change still force a retry.
      for (const [i, range] of expected.pending.blocked.entries()) {
        const end = ledger.pending.blocked[i]?.end
        if (range.openAt !== undefined && end !== undefined && end < Number.MAX_SAFE_INTEGER)
          expected = finishLedger(expected, range.sessionId, end)
      }
      if (JSON.stringify(expected) !== JSON.stringify(ledger)) throw new Error('stale_view')
      const entries = new Map(current.entries.map((entry) => [entry.path, entry]))
      // A session summary may cover several turns. If the request or the
      // conversation search identified one, editing that summary must not
      // turn adjacent turns into erasure targets. When only a file was
      // identified, its full source is still the safest available range.
      const located = unique([...ledger.pending.blocked, ...unpublished])
      const batch = (entry: Entry) =>
        entry.kind === 'session' &&
        located.some((r) => overlaps(r, entry.source)) &&
        (scope !== 'global' || options.multipleTurns?.(entry.source))
      const touched = Object.keys(edits).flatMap((path) => {
        const entry = entries.get(path)
        if (!entry || typeof edits[path] !== 'string') throw new Error('invalid_cleanup_edit')
        return batch(entry) ? [] : [entry.source]
      })
      // Persist all newly located ranges before changing any file. Leave the
      // pending marker in place until every deletion and replacement succeeds.
      const blocked = [...located, ...touched]
      // A note can cover only part of the same interval as a session
      // summary. Include the complete source of every affected copy.
      const affected = new Map<string, Entry>()
      for (const range of blocked) {
        for (const entry of entries.values()) {
          const { path, source } = entry
          if (affected.has(path) || !overlaps(range, source)) continue
          affected.set(path, entry)
          if (!batch(entry)) blocked.push(coordinates(source))
        }
      }
      if (scope === 'global') {
        const previous = new Set(ledger.pending.blocked.map(r => JSON.stringify(r)))
        renewMasks(ledger, unique(blocked).filter(r => !previous.has(JSON.stringify(r))))
      }
      ledger.pending.blocked = unique(blocked)
      ledger.ranges = unique([...ledger.ranges, ...blocked])
      saveLedger(dir, ledger)
      // A generalized candidate can express the same fact in different words.
      // Once its project source is identified, block every personal copy too.
      if (scope !== 'global' && blocked.length && !ledger.pending.inherited) {
        const copies = this.view('global', true).entries.filter((e) => blocked.some((r) => overlaps(r, e.source)))
        if (copies.length) {
          const sources = copies.map(e => e.source)
          this.forget('global', sources)
          this.acknowledge(ledger, sources)
        }
      }
      // Do not republish a stale summary after its evidence was erased,
      // even if the model echoed it with complete=true. Reuse the ordinary
      // rebuild path, which can only see surviving sources.
      const { erase } = ledger.pending
      const erased = (path: string) => erase?.includes(digest(path))
      // A partial rewrite invalidates the old aggregate just as a deletion
      // does. This also covers missing source files after a snapshot restore.
      if (Object.values(current.publishedSources ?? {}).some(s => blocked.some(r => overlaps(r, s))))
        replacement = null
      const summary = replacement ?? ''
      if (affected.size || current.summary !== summary || ledger.pending.requests.length || ledger.pending.inherited)
        this.purge(scope)
      // Queue rebuild inputs before clearing the summary, then persist the
      // cleaned summary before unlinking evidence. Both steps survive a retry.
      if (replacement === null || current.summary !== summary || options.providers) {
        const published = providersOf(options.providers ?? current.publishedProviders)
        const { baseline } = baselineAt(dir)
        if (replacement === null) {
          for (const entry of entries.values())
            if (entry.kind !== 'candidate' && entry.archived !== 'heartbeat') delete baseline[entry.path]
          writeText(
            join(dir, baselineFile),
            baselineText(baseline, current.publishedProviders, current.publishedSources)
          )
        }
        if (current.rebuild || current.summary !== summary) {
          writeText(join(dir, summaryFile), summary)
          baseline[summaryFile] = digest(summary)
        }
        const sources = replacement === null ? {} : current.publishedSources
        writeText(join(dir, baselineFile), baselineText(baseline, published, sources))
      }
      const reextract: Source[] = []
      for (const entry of affected.values()) {
        const { kind, path, source, stated, body: original } = entry
        // A request from the memory page names a whole file. A model can
        // preserve unrelated text in other affected files, never this one.
        let body = erased(path) ? '' : (edits[path] ?? '')
        // Erasure may shorten a verified quotation, but a model rewrite
        // cannot supply new human evidence.
        if (kind === 'candidate' && body) {
          const quote = /^.+\r?\n\r?\n> ([^\r\n]+)$/u
          const before = quote.exec(original)?.[1]
          const after = quote.exec(body)?.[1]
          if (!after?.trim() || !before?.includes(after)) body = ''
        }
        // Cleaning an adopted note also removes its old private evidence.
        if (body.trim()) writeText(join(dir, path), encode(kind, source, body, { stated, cleaned: true, archived: entry.archived }))
        else {
          // Never reuse an unreviewed summary of several turns. Surviving
          // turns can be extracted again after the privacy ledger is final.
          if (!erased(path) && batch(entry)) reextract.push(source)
          unlinkSync(join(dir, path))
          this.state.db.prepare('DELETE FROM file_reads WHERE scope=? AND path=?').run(scope, path)
        }
      }
      saveLedger(dir, { ...ledger, pending: undefined })
      if (scope === 'global') {
        if (!affected.size && current.summary === replacement && !ledger.pending.requests.length && !unpublished.length)
          this.preserveReaders(this.state.get<string | undefined>('personalMaskPending', undefined))
        this.state.set('personalMaskPending', undefined)
      }
      return { reextract, blocked: ledger.pending.blocked, rebuild: replacement === null }
    })
  }
}
