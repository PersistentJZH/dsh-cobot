import { sep } from 'node:path'
import { contextKind, human, ref, type Segment } from './conversation-search.ts'
import { overlaps, type Entry, type Range } from './files.ts'
import { workspaceRegistry, messageText, type Agent, type HostEvent, type Message, type Session } from './host.ts'
import { contextPrefix, contextSummary, unmarkedSummary } from './material.ts'
import { noteBody } from './memory-tools.ts'
import { redact } from './redact.ts'
import type { ProjectMemory } from './service.ts'
import type { SkillItem } from './skill-store.ts'
import { learnedSkillFrame } from './learned-skills.ts'

type Row = Record<string, unknown>
type Lookup = { name: string; args: Row; results: Row[]; write?: { from: number; until: number; body: string } }
type Workspace = { id: string; path: string; title: string }

const object = (value: unknown): value is Row => !!value && typeof value === 'object' && !Array.isArray(value)

function lookup(
  name: string | undefined,
  raw: unknown,
  message: Message | undefined,
  from: number,
  until: number
): Lookup | undefined {
  if (!name || !['memory_read', 'memory_search', 'conversation_search', 'memory_note', 'skill'].includes(name)) return
  try {
    const args = typeof raw === 'string' ? JSON.parse(raw) : raw
    if (name === 'skill') {
      const frame = learnedSkillFrame(messageText(message))
      if (frame && object(args) && args.name === frame.name) return { name, args: {}, results: [frame] }
      return
    }
    const out = JSON.parse(messageText(message))
    if (!object(args) || !object(out)) return
    if (name === 'memory_note') {
      if ((args.action === 'private' || args.action === 'forget') && object(out.coverage) &&
        (out.status === 'cleanup_pending' || out.status === (args.action === 'forget' ? 'forgotten' : 'private')) &&
        Array.isArray(out.coverage.scopes)) {
        // Discard the original arguments and all free text. Only the verified
        // per-scope status can appear on the receipt for a blocked turn.
        return { name: 'privacy', args: { action: args.action, workspace: args.workspace },
          results: out.coverage.scopes.filter(object) }
      }
      if (
        out.status !== 'saved' ||
        typeof args.text !== 'string' ||
        (args.action !== 'remember' && args.action !== 'correct')
      )
        return
      return { name, args, results: [out], write: { from, until, body: noteBody(args.action, args.text) } }
    }
    if (out.status !== undefined) return
    const results = name === 'memory_read' ? [out] : out.records
    if (Array.isArray(results) && results.length) return { name, args, results: results.filter(object) }
  } catch {
    // A truncated tool result is not evidence of a successful lookup.
  }
}

// Pair native calls within their turn. For PTC, the settled child event
// carries its own structured arguments and output. Never parse script text.
function lookups(events: HostEvent[]): Lookup[] {
  const calls = new Map<string, HostEvent>()
  const hits: Lookup[] = []
  for (const event of events) {
    const { type, data } = event
    if (type === 'tool/call' && data.callId) calls.set(data.callId, event)
    if (type === 'tool/ptc-dispatch' && 'parentCallId' in data && typeof data.parentCallId === 'string') {
      const parent = calls.get(data.parentCallId)
      if (
        parent?.data.name !== 'run_code' ||
        data.error ||
        !('isError' in data) ||
        data.isError !== false ||
        !('subCallId' in data) ||
        typeof data.subCallId !== 'string' ||
        !object(data.arguments)
      )
        continue
      const hit = lookup(data.name, data.arguments, data, parent.seq, event.seq)
      if (hit) hits.push(hit)
    }
    if (type !== 'tool/result') continue
    const { message } = data
    const id = message?.source?.callId ?? message?.toolCallId ?? data.callId
    if (!id) continue
    const call = calls.get(id)
    calls.delete(id)
    if (
      !call ||
      data.error ||
      message?.isError ||
      (message?.toolCallId && message.toolCallId !== id) ||
      call.data.step !== data.step ||
      call.data.turn !== data.turn ||
      (event.sourceEventSeqs && (event.sourceEventSeqs.length !== 1 || event.sourceEventSeqs[0] !== call.seq)) ||
      typeof event.surfaceOp === 'object'
    )
      continue
    const hit = lookup(call.data.name, call.data.arguments, message, call.seq, event.seq)
    if (hit) hits.push(hit)
  }
  return hits
}

// Only claim context that the host actually inserted or refreshed in this
// turn. A previous turn, a list of recent titles or a model quote is no proof.
function included(events: HostEvent[]): Lookup[] {
  const latest = events.find(e => e.type === 'user/message' &&
    [contextKind, 'cobot-withdrawn', 'cobot-revoked'].includes(e.data.source?.kind ?? ''))
  if (latest?.data.source?.kind !== contextKind) return []
  const text = messageText(latest.data)
  if (!text.startsWith(contextPrefix)) return []
  try {
    const sections = JSON.parse(text.slice(contextPrefix.length))
    if (!Array.isArray(sections)) return []
    return sections.filter(s => s?.scope === 'global' || s?.scope === 'project')
      .map(s => ({ name: contextKind, args: { scope: s.scope }, results: [s] }))
  } catch { return [] }
}

// Only the final reply of a completed human turn can have a receipt. Ignore
// inherited history, automatic work and calls made before a human intervened.
function turns(session: Session, requested: Set<number>) {
  const snapshot = session.eventAt ? undefined : session.snapshotEvents()
  const at = (seq: number) => (snapshot ? snapshot[seq] : session.eventAt!(seq))
  const turns = []
  next: for (const seq of requested) {
    if (seq < session.inheritedEventCount || seq >= (session.seq ?? snapshot?.length ?? Infinity)) continue
    const reply = at(seq)
    if (reply?.type !== 'assistant/message' || !messageText(reply.data.message).trim()) continue
    let end = seq + 1
    let close = at(end)
    // DSH can record filesystem changes and delivery metadata while closing
    // the turn. An intervening step or message would make this an interim reply.
    while (
      close &&
      (close.type === 'step/end' ||
        close.type === 'workspace/changes' ||
        close.type.startsWith('session-log-deepseek/') ||
        close.type.startsWith('plugin:timeline/'))
    )
      close = at(++end)
    if (close?.type !== 'turn/end' || close.data.reason?.kind !== 'completed') continue
    const events: HostEvent[] = []
    let start = seq
    while (--start >= session.inheritedEventCount) {
      const event = at(start)
      if (
        !event ||
        event.type === 'turn/end' ||
        event.type === 'workspace-root/change' ||
        (event.type === 'user/message' && event.data.source?.principal !== undefined)
      )
        continue next
      if (event.type === 'turn/start') {
        if (event.data.turn !== close.data.turn) continue next
        break
      }
      events.push(event)
    }
    if (start < session.inheritedEventCount) continue
    const owner = events.findLastIndex(human)
    if (owner < 0) continue
    const hits = lookups(events.slice(0, owner).reverse())
    hits.push(...included(events))
    if (hits.length) turns.push({ range: { sessionId: session.id, start, end }, seq, hits })
  }
  return turns
}

// Per batch only. A receipt must not register another CoBot origin or increment
// the file read counters. The existing turn index detects prior directories.
function destinations(memory: ProjectMemory, agent: Agent) {
  const { ctx, cobot } = memory
  const current = memory.scope(agent)
  if (!current) return
  const registry = workspaceRegistry(ctx)
  const settings = memory.settings()
  const isCoBot = !!cobot?.isCoBot(agent.id)
  const cwd = !isCoBot && ctx.workingDirectory.get(agent.session)
  const local = cwd ? (registry?.list()?.find((w: Workspace) => w.path === cwd) as Workspace | undefined) : undefined
  const projects = new Map<string, string | undefined>()
  const masks = new Map<string, { pending: boolean; ranges: Range[] }>()
  const mask = (id: string) => {
    if (!masks.has(id)) masks.set(id, { pending: memory.files.pending(id), ranges: memory.ranges(id) })
    return masks.get(id)!
  }
  const indexed = memory.state.db.prepare('SELECT scope FROM segments WHERE session=? AND first=?')
  return (range: Range) => {
    const roots = isCoBot ? cobot!.origins(agent.id, range.start, range.end) : []
    if (!roots.every((root) => cobot!.allowed(root))) return
    if (!isCoBot) {
      const old = indexed.get(agent.id, range.start)?.scope
      if (old ? old !== current : agent.session.header.cwd && agent.session.header.cwd !== cwd) return
    }
    return (args: Row) => {
      let workspace = local,
        project: string | undefined = current
      if (args.workspace !== undefined) {
        if (!isCoBot || typeof args.workspace !== 'string' || !settings.workspaces.includes(args.workspace)) return
        workspace = registry?.get(args.workspace)
        if (!workspace || !roots.includes(workspace.path)) return
        if (!projects.has(workspace.path)) projects.set(workspace.path, memory.projects.boundId(workspace.path))
        project = projects.get(workspace.path)
        if (!project || !memory.active(project)) return
      }
      if (workspace && ctx.get('remoteAccess')?.allows({ kind: 'workspace', id: workspace.id }) === false) return
      if (mask(project).ranges.some((r) => overlaps(r, range))) return
      const scopeId = args.scope === 'global' ? 'global' : project
      if (mask(scopeId).pending) return
      return scopeId === 'global'
        ? { scopeId, scope: 'global' }
        : {
            scopeId,
            scope: 'project',
            workspaceId: workspace?.id,
            workspacePath: workspace?.path,
            project: workspace?.title,
          }
    }
  }
}

// Resolve the opaque search hit against its original indexed turn. The
// client gets neither query terms nor a copy of the historical passages.
function original(memory: ProjectMemory, scope: string, record: Row) {
  if (typeof record.at !== 'number' || !Array.isArray(record.passages) || !record.passages.length) return
  const rows = memory.state.db.prepare('SELECT metadata FROM segments WHERE scope=? AND at=?').all(scope, record.at)
  for (const row of rows) {
    const segment: Segment = JSON.parse(String(row.metadata))
    const { source } = segment
    if (
      ref(scope, source.sessionId) === record.sessionRef &&
      record.origin === source.origin &&
      record.passages.every((p) => Number.isSafeInteger(p?.seq) && p.seq >= source.start && p.seq <= source.end) &&
      memory.history.authorized(segment)
    )
      return segment
  }
}

export async function receipts(memory: ProjectMemory, agent: Agent, sequences: number[], signal: AbortSignal) {
  const replies = turns(agent.session, new Set(sequences))
  if (!replies.length) return { receipts: {} }
  let targets = destinations(memory, agent)
  const originals = new Map<Row, Segment>()
  const logs = new Map<string, { session: Session; events: HostEvent[] } | undefined>()
  for (const turn of replies) {
    if (!turn.hits.some((hit) => hit.name === 'conversation_search')) continue
    const destination = targets?.(turn.range)
    for (const hit of turn.hits) {
      if (hit.name !== 'conversation_search') continue
      const target = destination?.(hit.args)
      if (!target) continue
      for (const record of hit.results) {
        const segment = original(memory, target.scopeId, record)
        if (!segment || (segment.source.cobot && segment.source.sessionId !== agent.id)) continue
        originals.set(record, segment)
        const id = segment.source.sessionId
        signal.throwIfAborted()
        if (!logs.has(id)) {
          const session = await memory.history.session(id).catch(() => undefined)
          logs.set(id, session && { session, events: session.snapshotEvents() })
        }
      }
    }
  }

  // Recheck permissions after cold history reads. All file data comes from
  // the current view, so deleted or changed snippets cannot resurface here.
  if (logs.size) targets = destinations(memory, agent)
  const views = new Map<string, { summary: string; entries: Map<string, Entry>; ranges: Range[] }>()
  const contexts = new Map<string, ReturnType<ProjectMemory['files']['context']>>()
  const skills = new Map<string, SkillItem[]>()
  const receipts: Record<string, object[]> = {}
  for (const turn of replies) {
    const destination = targets?.(turn.range)
    const items = new Map<string, Row>()
    for (const { name, args, results, write } of turn.hits) {
      if (name === 'skill') {
        // Match the currently authorised, approved body in project-first
        // order. Reading a receipt must never count as a skill invocation.
        for (const scope of ['project', 'global']) {
          const target = destination?.({ scope })
          if (!target) break
          const { scopeId } = target
          if (!skills.has(scopeId)) skills.set(scopeId, memory.skills.list(scopeId, true))
          const item = skills.get(scopeId)!.find(s => s.name === results[0].name)
          if (!item?.active) continue
          if (item.mode === 'off' || item.active.body !== results[0].body) break
          if (item.linked) {
            try {
              const base = memory.skills.resourceDirectory(scopeId, item.name, item.version)
              const path = base?.split(sep).join('/').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
              if (!path || results[0].resourcePath !== path) break
            } catch { break }
          } else if (results[0].resourcePath) break
          items.set('skill:' + item.name, { ...target, kind: 'skill', entry: item.name, read: true })
          break
        }
        continue
      }
      if (name === 'privacy') {
        const current = memory.scope(agent, typeof args.workspace === 'string' ? args.workspace : undefined)
        if (!current) continue
        for (const { scope, state } of results) {
          const id = scope === 'global' ? 'global' : scope === 'project' && current !== 'global' ? current : undefined
          if (!id || !['complete', 'rebuild_pending', 'blocked_pending'].includes(String(state))) continue
          if (!memory.files.ranges(id).some(r => overlaps(r, turn.range))) continue
          items.set('privacy:' + id, { kind: 'privacy', scopeId: id, action: args.action, state })
        }
        continue
      }
      const target = destination?.(args)
      if (!target) continue
      const { scopeId } = target
      if (name === contextKind) {
        // Explicit reads and saves take precedence. Never retain a copy of
        // the injected text or infer that a particular fact influenced the answer.
        if (!contexts.has(scopeId)) contexts.set(scopeId, memory.files.context(scopeId))
        const { summary, entries } = contexts.get(scopeId)!
        const key = scopeId + '/SUMMARY.md'
        const section = results[0]
        if (summary && section.summary && !items.has(key) && section.summary === contextSummary(summary))
          items.set(key, { ...target, kind: 'summary', entry: 'SUMMARY.md', automatic: true })
        if (!Array.isArray(section.pendingNotes)) continue
        for (const note of section.pendingNotes) {
          const matches = entries.filter(e => e.kind === 'note' && memory.sourceAllowed(e.source) && redact(e.body) === note)
          if (matches.length !== 1) continue
          const { path, source } = matches[0]
          const id = scopeId + '/' + path
          if (!items.has(id) && !memory.ranges(scopeId).some(r => overlaps(r, source)))
            items.set(id, { ...target, kind: 'note', entry: path, automatic: true, time: source.time })
        }
        continue
      }
      for (const record of results) {
        if (name === 'conversation_search') {
          const segment = originals.get(record)
          if (!segment || segment.scope !== scopeId) continue
          const { sessionId, time } = segment.source
          const log = logs.get(sessionId)
          if (log && memory.history.valid(log.session, segment, log.events)) {
            items.set(scopeId + ':' + sessionId, {
              ...target,
              kind: 'conversation',
              read: false,
              sessionId,
              time,
              isCoBot: !!memory.cobot?.isCoBot(sessionId),
            })
          }
          continue
        }
        let view = views.get(scopeId)
        if (!view) {
          const { summary, entries } = memory.files.view(scopeId)
          view = { summary, entries: new Map(entries.map((e) => [e.path, e])), ranges: memory.ranges(scopeId) }
          views.set(scopeId, view)
        }
        // The tool confirms a save without returning a private file path.
        // Match the note written during this call, never a later background
        // extraction or an inferred preference from the same conversation.
        if (write) {
          const note = [...view.entries.values()].find(
            ({ kind, source, body }) =>
              kind === 'note' &&
              source.sessionId === agent.id &&
              source.start === turn.range.start &&
              source.end >= write.from &&
              source.end < write.until &&
              body === write.body
          )
          if (!note || !memory.sourceAllowed(note.source) || view.ranges.some((r) => overlaps(r, note.source))) continue
          const title = note.body
          items.set(scopeId + '/' + note.path, {
            ...target,
            kind: 'note',
            action: args.action,
            entry: note.path,
            title: (args.action === 'correct' ? title.slice('Correction: '.length) : title)
              .split('\n')[0]
              .slice(0, 120),
            time: note.source.time,
          })
          continue
        }
        if (typeof record.path !== 'string') continue
        const path = record.path
        const read = name === 'memory_read'
        const entry = view.entries.get(path)
        const key = scopeId + '/' + path
        if (path !== 'SUMMARY.md' && (!entry || entry.kind === 'candidate' ||
          !memory.sourceAllowed(entry.source) || view.ranges.some(r => overlaps(r, entry.source)))) continue
        const text = redact(entry ? entry.body : unmarkedSummary(view.summary))
        const part = read ? record.content : record.excerpt
        if (typeof part !== 'string' || !part.trim() || !text.includes(part)) continue
        // A read can refine a search hit but never replace a confirmed save.
        if (items.get(key)?.action) continue
        if (read ? args.path !== path : items.has(key) ||
          record.time !== (entry?.source.time ?? memory.files.updatedAt(scopeId))) continue
        items.set(key, {
          ...target,
          read,
          entry: path,
          kind: entry?.kind ?? 'summary',
          ...(entry && {
            title: text
              .trimStart()
              .split('\n')[0]
              .replace(/^#{1,6}\s+/u, '')
              .slice(0, 120),
            time: entry.source.time,
          }),
          ...(entry?.kind === 'session' && {
            sessionId: entry.source.sessionId,
            isCoBot: !!memory.cobot?.isCoBot(entry.source.sessionId),
          }),
        })
      }
    }
    if (items.size) receipts[turn.seq] = [...items.values()]
  }
  return { receipts }
}
