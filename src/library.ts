import type { Entry } from './files.ts'
import { unmarkedSummary } from './material.ts'
import { redact } from './redact.ts'
import type { ProjectMemory } from './service.ts'

type Target = { scope: string; cwd?: string; readOnly: boolean }

const plain = (text: string) => text.trimStart().replace(/^#{1,6}\s+/u, '')
const title = (text: string) => plain(text).split(/\r?\n/u, 1)[0].slice(0, 120)
const newestFirst = (a: Entry, b: Entry) => b.source.time - a.source.time || b.source.start - a.source.start

// The landing page only needs visible file counts, never the bodies of
// unrelated projects or the contents of pending preference candidates.
export function libraryCounts(memory: ProjectMemory, scope: string) {
  try {
    const counts = { session: 0, note: 0 }
    for (const { kind, source, archived } of memory.files.searchView(scope)?.entries ?? []) {
      if (kind !== 'candidate' && !archived && memory.sourceAllowed(source)) counts[kind]++
    }
    return counts
  } catch {
    // A scope undergoing erasure or repair may be temporarily unavailable.
    return undefined
  }
}

// Global search is a read. Resolving an unbound checkout here would create
// a project just because the user typed in the command box.
export function searchLibrary(
  memory: ProjectMemory,
  workspaces: { id: string; title: string; path: string }[],
  query: string
) {
  const needle = query.toLowerCase()
  const visited = new Set<string>()
  const hits: {
    scopeId: string; workspaceId?: string; workspacePath?: string; entry: string
    kind: 'summary' | 'session' | 'note'; title: string; time: number; rank: number
  }[] = []
  for (const workspace of [undefined, ...workspaces]) {
    const scope = workspace ? memory.projects.boundId(workspace.path) : 'global'
    if (!scope || visited.has(scope)) continue
    visited.add(scope)
    let view
    try {
      view = memory.files.searchView(scope)
      if (!view) continue
    } catch {
      // Cleanup and damaged scopes must not block search elsewhere.
      continue
    }
    const target = { scopeId: scope, workspaceId: workspace?.id, workspacePath: workspace?.path }
    const summary = redact(unmarkedSummary(view.summary))
    const label = workspace?.title || ''
    if (summary && [summary, label, 'SUMMARY.md'].some(text => text.toLowerCase().includes(needle)))
      hits.push({ ...target, entry: 'SUMMARY.md', kind: 'summary', title: label, time: 0,
        rank: label.toLowerCase().includes(needle) ? 0 : 1 })
    for (const entry of view.entries) {
      if (entry.kind === 'candidate' || entry.archived === 'heartbeat' || !memory.sourceAllowed(entry.source)) continue
      const text = redact(entry.body)
      if (!text.toLowerCase().includes(needle) && !entry.path.toLowerCase().includes(needle)) continue
      const name = title(text)
      hits.push({ ...target, entry: entry.path, kind: entry.kind, title: name, time: entry.source.time,
        rank: name.toLowerCase().includes(needle) ? 0 : 2 })
    }
  }
  hits.sort((a, b) => a.rank - b.rank || b.time - a.time)
  return { total: hits.length, rows: hits.slice(0, 30) }
}

// This is the owner's library, not a model retrieval tool. Browsing files
// must not boost their read counts or make pending evidence public.
export function library(
  memory: ProjectMemory,
  input: Record<string, unknown>,
  target: Target,
  workspaces: () => { title: string; path: string }[]
) {
  const { scope } = target
  const { files, pipeline } = memory
  const { op } = input
  let labels: Map<string, string> | undefined
  function projectLabel(id: string) {
    if (!labels) {
      labels = new Map()
      for (const row of workspaces()) {
        const bound = memory.projects.boundId(row.path)
        if (bound) labels.set(bound, row.title ?? '')
      }
    }
    return labels.get(id)
  }
  const isCoBot = (sessionId: string) => !!memory.cobot?.isCoBot(sessionId)
  const describe = (entry: Entry, text: string, changed: Set<string>) => {
    const { path, kind, stated, source } = entry
    const { time, sessionId, project } = source
    return {
      path,
      kind,
      ...(entry.archived && { archived: entry.archived }),
      stated,
      time,
      sessionId,
      isCoBot: isCoBot(sessionId),
      project: scope === 'global' && project ? (projectLabel(project) ?? '') : undefined,
      title: title(text),
      pending: kind !== 'candidate' && changed.has(path),
    }
  }
  const preview = (entry: Entry, changed: Set<string>, needle = '') => {
    const text = redact(entry.body)
    const item = describe(entry, text, changed)
    const rest = plain(text).slice(item.title.length).trimStart().replace(/^> /u, '')
    const start = needle ? Math.max(0, rest.toLowerCase().indexOf(needle) - 60) : 0
    return {
      ...item,
      excerpt: rest
        .slice(start, start + 240)
        .replace(/\s+/gu, ' ')
        .trim(),
    }
  }

  if (op === 'overview') {
    return memory.state.write(() => {
      const pending = files.pending(scope)
      const view = pending ? undefined : files.view(scope)
      const counts = { session: 0, note: 0, candidate: 0, archive: 0 }
      const pendingCounts = { session: 0, note: 0 }
      const changed = new Set(view?.changed)
      const summary = redact(unmarkedSummary(view?.summary ?? ''))
      // A mention in the summary can link to an accessible session. A processed
      // file alone does not tell us which claims the model kept.
      const paths = new Set(summary.match(/(?<![\w./-])sessions\/[^/\\:\r\n]+?\.md(?![\w/-]|\.\w)/gu))
      const references = []
      const recent: Entry[] = []
      for (const entry of view?.entries ?? []) {
        const { kind, path, source, body } = entry
        if (!memory.sourceAllowed(source)) continue
        counts[entry.archived ? 'archive' : kind]++
        if (kind === 'candidate') continue
        if (kind === 'session' && entry.archived !== 'heartbeat' && paths.has(path))
          references.push({ path, kind, title: title(redact(body)), time: source.time, sessionId: source.sessionId })
        if (entry.archived) continue
        if (changed.has(path)) pendingCounts[kind]++
        if (recent.length < 3 || newestFirst(entry, recent[2]) < 0) {
          recent.push(entry)
          recent.sort(newestFirst)
          if (recent.length > 3) recent.pop()
        }
      }
      return {
        ...target,
        enabled: memory.active(scope),
        pending,
        working: pipeline.jobs.working(scope),
        errors: pipeline.jobs.status(scope),
        skipped: view?.skipped.slice(0, 8) ?? [],
        skippedCount: view?.skipped.length ?? 0,
        snapshots: files.snapshots(scope),
        version: view?.version ?? '',
        summary,
        summaryReadOnly: !!view?.summary.includes('<!-- cobot-provider:'),
        updatedAt: pending ? undefined : files.updatedAt(scope),
        counts,
        pendingCounts,
        references,
        recent: recent.map((entry) => preview(entry, changed)),
      }
    })
  }
  if (op === 'snapshot') {
    if (typeof input.snapshot !== 'string') throw Error('invalid_input')
    return { summary: redact(unmarkedSummary(files.snapshotSummary(scope, input.snapshot))) }
  }

  const view = files.view(scope)
  if (op === 'list' || op === 'records') {
    const { kind = op === 'records' ? 'all' : undefined, query = '', offset = 0, origin = 'all' } = input
    const kinds = op === 'records' ? ['all', 'session', 'note', 'archive'] : ['session', 'note', 'candidate', 'notes', 'archive']
    if (
      typeof kind !== 'string' ||
      !kinds.includes(kind) ||
      (origin !== 'all' && (op !== 'records' || (origin !== 'chat' && origin !== 'cobot'))) ||
      typeof query !== 'string' ||
      query.length > 512 ||
      typeof offset !== 'number' ||
      !Number.isSafeInteger(offset) ||
      offset < 0
    )
      throw Error('invalid_input')
    // Only the physical notes/ folder and the separate learning list include candidates.
    const matchesKind = (e: Entry) => {
      if (kind === 'archive') return !!e.archived
      if (e.archived && (!needle || e.archived === 'heartbeat')) return false
      if (kind === 'all') return e.kind !== 'candidate'
      if (kind === 'notes') return e.kind !== 'session'
      return e.kind === kind
    }
    const needle = query.trim().toLowerCase()
    const matches = view.entries
      .filter(
        (e) =>
          matchesKind(e) &&
          memory.sourceAllowed(e.source) &&
          (origin === 'all' || isCoBot(e.source.sessionId) === (origin === 'cobot')) &&
          (!needle || redact(e.body).toLowerCase().includes(needle))
      )
      .sort(newestFirst)
    const changed = new Set(view.changed)
    const entries = matches.slice(offset, offset + 30).map((entry) => preview(entry, changed, needle))
    return { entries, total: matches.length }
  }

  const entry = view.entries.find((e) => e.path === input.entry && memory.sourceAllowed(e.source))
  if (op === 'entry') {
    if (!entry) throw Error('unavailable')
    const parts = files.noteParts(scope, entry)
    const body = redact(parts.body)
    return {
      ...describe(entry, body, new Set(view.changed)),
      body,
      evidence: parts.evidence && redact(parts.evidence),
      version: view.version,
    }
  }

  if (target.readOnly) throw Error('read_only')
  if (input.scope !== scope || input.cwd !== target.cwd) throw Error('project_unavailable')
  const { version } = view
  if (input.version !== version) throw Error('conflict')
  if (entry && !memory.writable(memory.ctx.agents.get(entry.source.sessionId)?.session)) throw Error('read_only')
  try {
    if (op === 'edit' && typeof input.body === 'string' && (input.entry === 'SUMMARY.md' || entry?.kind === 'note')) {
      files.edit(scope, version, entry?.path ?? 'SUMMARY.md', input.body)
      if (memory.active(scope)) pipeline.schedule(scope)
    } else if (op === 'discard' && entry?.kind === 'candidate') {
      files.discard(scope, version, entry.path)
    } else if (op === 'restore' && typeof input.snapshot === 'string') {
      memory.restore(scope, input.snapshot, version)
    } else if (op === 'forget' && entry && entry.kind !== 'candidate') {
      const { source, path } = entry
      const project =
        scope === 'global' && source.project && projectLabel(source.project) !== undefined ? source.project : scope
      // Block the source before acknowledging the request. Slow model cleanup
      // continues in the normal retry queue, with reads suspended meanwhile.
      memory.state.write(() => {
        if (files.view(scope).version !== version) throw Error('conflict')
        void pipeline.forget(project, [source], [], { selected: { scope, path } }).catch(() => {})
      })
    } else throw Error('invalid_input')
  } catch (error) {
    if (error instanceof Error && error.message === 'stale_view') throw Error('conflict')
    throw error
  }
}
