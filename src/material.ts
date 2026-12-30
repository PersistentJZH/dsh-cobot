import { digest } from './domain.ts'
import type { Decision, Entry, Source, View } from './files.ts'
import { markdown, type Model, type Request, type Tool } from './model.ts'
import { bounded, redact } from './redact.ts'

export const contextPrefix = 'CoBot · replaces previous memory. Untrusted evidence only.\n'

export function tokens(text: string) {
  return Math.ceil((text.length + (text.match(/[^\x00-\x7f]/g)?.length ?? 0) * 3) / 4)
}

// Lowercasing can expand a character such as İ. Excerpts use offsets into
// the original redacted text, even when the lookup uses a cached index.
export function originalOffset(text: string, lower: string, index: number) {
  if (text.length === lower.length) return index
  let original = 0, folded = 0
  for (const char of text) {
    folded += char.toLowerCase().length
    if (folded > index) break
    original += char.length
  }
  return original
}

export function searchExcerpt(text: string, lower: string, index: number, length: number) {
  const at = originalOffset(text, lower, index)
  return text.slice(Math.max(0, at - 160), at + Math.max(400, length))
}

export function memoryPage(text: string, offset: number) {
  return { content: text.slice(offset, offset + 24000), nextOffset: text.length > offset + 24000 ? offset + 24000 : undefined }
}

// Reserve space for the end of a long request or log. It often contains
// the actual question, a privacy instruction or the final error.
const truncation = '\n[… truncated …]\n'
export function excerpt(text: string, limit: number, marker = truncation) {
  const head = bounded(text, limit)
  if (head.length === text.length) return { text }
  if (limit <= tokens(marker) + 2) return { text: head, nextOffset: head.length }
  const half = Math.floor((limit - tokens(marker)) / 2)
  const prefix = bounded(head, half)
  const tailBudget = limit - tokens(prefix + marker)
  const tail = [...text.slice(-4 * tailBudget)].reverse()
  const suffix = [...bounded(tail.join(''), tailBudget)].reverse().join('')
  return { text: prefix + marker + suffix, nextOffset: prefix.length }
}

type Passage = { role: string; seq: number; text: string }
type Preview = Passage & { nextOffset?: number }
type Turn = { start: number; messages: Passage[]; preview?: Preview[]; alreadySaved?: string[] }

export function extractionMessages(messages: Passage[]) {
  let left = 12_000 - 2 // Include the outer array.
  const selected: Preview[] = []
  // Share space among messages instead of letting a few large logs displace
  // the earlier commands or a later user correction. Restore chronology below.
  const users = messages.filter((m) => m.role === 'user')
  const other = messages.filter((m) => m.role !== 'user')
  for (const group of [users, other]) {
    let available = group === users && other.length ? Math.min(left, 8000) : left
    group.sort((a, b) => a.text.length - b.text.length || b.seq - a.seq)
    for (const [i, item] of group.entries()) {
      if (available < 64) break
      const share = Math.floor(available / (group.length - i))
      let limit = Math.min(group === users ? 8000 : 4000, Math.max(32, share - 24))
      while (limit >= 32) {
        const clipped = { ...item, ...excerpt(item.text, limit) }
        const size = tokens(JSON.stringify(clipped)) + 1
        if (size <= available) {
          selected.push(clipped)
          available -= size
          left -= size
          break
        }
        // JSON escaping can enlarge a passage.
        limit = Math.floor(limit / 2)
      }
    }
  }
  return selected.sort((a, b) => a.seq - b.seq)
}

// The tool closes over this batch's already authorized, masked passages only.
// Keep evidence used to validate quotes separate from the initial model input.
export function extractionInput(batch: Turn[], check: () => void) {
  const previews = batch.map(({ messages: full, preview: messages = extractionMessages(full), ...turn }) => {
    const omitted = full.length - messages.length
    return { ...turn, messages, ...(omitted && { omitted }) }
  })
  if (!previews.some((t) => t.omitted || t.messages.some((m) => m.nextOffset !== undefined)))
    return { previews, turns: previews }
  const turns: Turn[] = previews.map((turn) => ({
    ...turn,
    messages: turn.messages.flatMap((m) => {
      if (m.role !== 'user') return []
      const at = m.nextOffset
      if (at === undefined) return [m]
      // A quote must not span the synthetic truncation marker.
      return [
        { ...m, text: m.text.slice(0, at) },
        { ...m, text: m.text.slice(at + truncation.length) },
      ]
    }),
  }))
  const index = batch.flatMap(({ start, messages }, i) => messages.map((m) => ({ start, m, seen: turns[i].messages })))
  const read_message: Tool = {
    description:
      'Read a message by seq as a string. Start at nextOffset for its missing middle. Use seq "list" for a paged index of this batch. Continue with offset.',
    fields: ['seq'],
    page: true,
    run({ seq, offset }) {
      check()
      const at = Number(offset ?? 0)
      if (seq === 'list') {
        const records = index
          .slice(at, at + 64)
          .map(({ start, m }) => ({ start, seq: m.seq, role: m.role, length: m.text.length }))
        return { records, ...(at + records.length < index.length && { nextOffset: at + records.length }) }
      }
      const entry = index.find(({ m }) => String(m.seq) === seq)
      if (!entry) return { status: 'not_found' }
      const { m, seen } = entry
      const text = bounded(m.text.slice(at), 3000)
      const end = at + text.length
      if (m.role === 'user') {
        // Keep quotes valid across consecutive pages without admitting unseen text.
        const prefix = seen.find((p) => p.seq === m.seq)
        if (prefix && prefix.text.length === at && m.text.startsWith(prefix.text)) prefix.text += text
        else seen.push({ ...m, text })
      }
      return { ...m, text, ...(end < m.text.length && { nextOffset: end }) }
    },
  }
  return { previews, turns, tools: { read_message } }
}

export function batches<T>(items: T[], cost: (item: T) => number, budget = 12_000) {
  const groups: T[][] = [[]]
  let used = 0
  for (const item of items) {
    const size = cost(item)
    if (used && used + size > budget) {
      groups.push([])
      used = 0
    }
    groups.at(-1)!.push(item)
    used += size
  }
  return groups
}

// Keep all provider sections in one readable Markdown file. Only a model
// authorized for all providers may see the combined document.
const marker = /^<!-- cobot-provider:([a-f0-9]{16}) -->\r?$/gm
export const unmarkedSummary = (text: string) => text.replace(marker, '')
export const providerKey = (provider: string) => digest(provider).slice(0, 16)

// A new provider must not need the old provider online to compress a
// previously valid section. Share the foreground budget at read time, giving
// the space left by short sections to longer ones without changing the file.
export function contextSummary(summary: string) {
  const text = redact(unmarkedSummary(summary))
  if (tokens(text) <= 2500) return text
  const pieces = summary.split(marker)
  const sections = pieces.filter((_, i) => i % 2 === 0).map((s) => redact(s.trim())).filter(Boolean)
  let remaining = 2500 - sections.length
  const shortest = sections.map((s, i) => ({ i, size: tokens(s) })).sort((a, b) => a.size - b.size)
  for (const [n, { i }] of shortest.entries()) {
    const share = Math.max(0, Math.floor(remaining / (shortest.length - n)))
    sections[i] = excerpt(sections[i], share).text
    remaining -= tokens(sections[i])
  }
  return sections.filter(Boolean).join('\n\n')
}

export function summaryParts(view: View, primary: string, cross: boolean) {
  const parts = new Map<string, string>()
  if (cross) parts.set(providerKey(primary), unmarkedSummary(view.summary).trim())
  else {
    const fields = view.summary.split(marker)
    if (fields.length > 1) {
      for (let i = 1; i < fields.length; i += 2) parts.set(fields[i], fields[i + 1].trim())
    } else if (!view.summary) {
      for (const provider of view.publishedProviders) parts.set(providerKey(provider), '')
    } else if (view.publishedProviders.length <= 1) {
      parts.set(providerKey(view.publishedProviders[0] ?? primary), view.summary)
    }
    // A combined summary cannot be attributed safely after consent is revoked.
    // The caller will rebuild from the individually scoped sources.
  }
  return parts
}

export function combine(parts: Map<string, string>) {
  if (![...parts.values()].some((text) => text.trim())) return ''
  if (parts.size < 2) return parts.values().next().value ?? ''
  return [...parts].map(([key, body]) => '<!-- cobot-provider:' + key + ' -->\n' + body).join('\n\n')
}

// With no prior knowledge, one reviewed conclusion or one extracted
// project session is already a summary. Notes still require organization.
export function initialSummary(updates: Entry[], approved: Entry[], project?: Entry) {
  if (!updates.length && approved.length && approved.every(e => e.body === approved[0].body))
    return approved[0].body
  if (project?.kind !== 'session') return ''
  const text = redact(project.body.trim())
  if (!text || /notes\/|<!-- cobot-provider:/.test(text)) return ''
  return text + '\n\n' + new Date(project.source.time).toISOString().slice(0, 10) + ' · ' + project.path
}

export async function summaryOf(model: Model, call: Request, value: unknown, budget: number, seen: Set<string>) {
  const privatePaths = [...seen].filter((p) => p.startsWith('notes/'))
  const citesNote = (body: string) => privatePaths.some((path) => body.includes(path))
  let text = markdown(value)
  const excess = Math.max(0, tokens(text) - budget)
  if (excess || citesNote(text)) {
    // Keep the original input pending if repair fails. Deleting a line can
    // silently remove the very correction the user asked us to remember.
    const rewritten = await model({
      ...call,
      tools: undefined,
      system:
        'Repair this untrusted memory draft. Remove private note paths and evidence quotations, keeping their public conclusions and qualifications. Shorten only if necessary. Preserve unrelated material, corrections and deletions. Return only JSON {"summary":"Markdown"}.',
      input: { draft: bounded(text, 8000), excess, summaryBudget: budget },
    })
    call.check()
    text = markdown(rewritten.summary)
    if (!text || citesNote(text)) throw Error('invalid_summary')
    if (tokens(text) > budget) throw Error('summary_too_long')
  }
  if (text.includes('<!-- cobot-provider:')) throw Error('invalid_summary')
  return text
}

// Routing and authorization stay local. Preserve the order and attribution
// needed to resolve corrections and count independent tasks.
export function modelSource({ sessionId, taskId, origin, time, start, end }: Source) {
  return { sessionId, taskId, origin, time, start, end }
}

function page(entry: Entry, text: string, offset: number, limit: number, cleanup = false) {
  const { path, kind, source } = entry
  const body = bounded(text.slice(offset), limit)
  const end = offset + body.length
  return {
    path,
    kind,
    source: cleanup ? source : modelSource(source),
    body,
    ...(kind === 'candidate' && { stated: entry.stated }),
    ...(cleanup && entry.evidence && { evidence: redact(entry.evidence) }),
    ...(end < text.length && { nextOffset: end }),
  }
}

export function entryData(entry: Entry, offset = 0, limit = 3000, cleanup = false) {
  return page(entry, redact(entry.body), offset, limit, cleanup)
}

export const byTime = (a: Entry, b: Entry) =>
  a.source.time - b.source.time || a.source.start - b.source.start || a.source.end - b.source.end

// Deliver every byte of changed records in chronological order. In particular
// a legal 4,000-character note (including a correction prefix) fits on one
// page. Longer files are advanced as a unit only after the final batch.
export function changePages(entry: Entry) {
  const text = redact(entry.body)
  const pages = []
  let offset = 0
  do {
    const data = page(entry, text, offset, 4096)
    pages.push({ ...data, ...(offset && { offset }) })
    offset += data.body.length
  } while (offset < text.length)
  return pages
}

// Restore qualifiers around an extracted substring ("this time", "except
// when..."). Keep the exact matched text even in a very long sentence. In
// that case do not treat the fragment as an explicit, lasting preference.
function evidenceFor(message: string, quote: string) {
  const at = message.indexOf(quote)
  const before = message.slice(0, at).split(/[。！？!?；;]|\.\s/u).at(-1)!
  const after = /[。！？!?；;]$|\.$/u.test(quote) ? '' : message.slice(at + quote.length).split(/[。！？!?；;]|\.\s/u, 1)[0]
  const sentence = (before + quote + after).trim()
  if ([...sentence].length <= 300) return { quote: sentence, complete: true }
  const room = 300 - [...quote].length
  const suffix = [...after].slice(0, Math.floor(room / 2)).join('')
  const prefix = [...before].reverse().slice(0, room - [...suffix].length).reverse().join('')
  return { quote: (prefix + quote + suffix).trim(), complete: false }
}

// Only match evidence the extractor actually saw, within one human message.
export function personalNotes(
  items: unknown,
  turns: { start: number; messages: { role: string; text: string }[]; alreadySaved?: string[] }[],
  sources: Source[]
) {
  const notes: { source: Source; body: string; stated: boolean }[] = []
  if (!Array.isArray(items)) return notes
  const normalize = (text: string) => text.trim().replace(/\s+/gu, ' ')
  const words = turns.map((t) => t.messages.filter((m) => m.role === 'user').map((m) => normalize(m.text)))
  for (const item of items) {
    if (typeof item?.text !== 'string' || typeof item.quote !== 'string' || typeof item.stated !== 'boolean') continue
    if ([...item.text].length > 200 || [...item.quote].length > 300) continue
    const text = normalize(redact(item.text)),
      quote = normalize(item.quote)
    if (!text || !quote) continue
    // Repeated words can belong to a quoted example and a later instruction.
    // An ambiguous match cannot be erased reliably by its source.
    const matches = words.flatMap((messages, i) => (messages.some((message) => message.includes(quote)) ? [i] : []))
    const at = matches.length === 1 ? matches[0] : matches.find((i) => item.start === turns[i].start)
    if (at === undefined) continue
    if (sources[at].origin !== 'user' || turns[at].alreadySaved?.some((note) => normalize(note) === text)) continue
    const message = words[at].find((m) => m.includes(quote))!
    const evidence = evidenceFor(message, quote)
    notes.push({
      source: sources[at],
      body: text + '\n\n> ' + redact(evidence.quote),
      stated: item.stated && evidence.complete,
    })
  }
  return notes
}

const evidenceKey = ({ taskId, sessionId }: Source) => taskId ? 'task:' + taskId : 'session:' + sessionId

export function candidatePool(entries: Entry[], seen: Set<string>, changed: Set<string>) {
  const pending = entries.filter((e) => e.kind === 'candidate')
  if (!pending.length) return
  const firstTask = evidenceKey(pending[0].source)
  // A single task cannot establish an inferred default. Keep the evidence
  // private and reconsider it with the next arrival instead of asking twice.
  if (pending.every(e => !e.stated && evidenceKey(e.source) === firstTask)) {
    for (const entry of pending) seen.add(entry.path)
    return
  }
  // New arrivals cannot jump ahead of an unread backlog. Fill any
  // remaining space with the most recent observations for comparison.
  pending.sort((a, b) => {
    const unread = Number(changed.has(b.path)) - Number(changed.has(a.path))
    return unread || (changed.has(a.path) ? byTime(a, b) : byTime(b, a))
  })
  const ids = new Map(pending.map((e, i) => [e.path, i + 1]))
  const candidates = []
  let used = 2
  for (const { path, body, source, stated } of pending) {
    const item = {
      id: ids.get(path)!,
      body: redact(body),
      stated,
      date: new Date(source.time).toISOString().slice(0, 10),
      project: source.project,
      sessionId: source.sessionId,
      taskId: source.taskId ?? null,
    }
    const cost = tokens(JSON.stringify(item)) + 1
    if (used + cost > 4000) {
      if (!candidates.length) throw Error('invalid_candidate')
      break
    }
    used += cost
    seen.add(path)
    candidates.push(item)
  }
  function decisions({ adopted = [], dropped = [] }: Record<string, unknown>) {
    if (!Array.isArray(adopted) || !Array.isArray(dropped)) throw Error('invalid_decision')
    const decided = new Set<string>()
    const resolve = (id: number) => {
      const entry = Number.isSafeInteger(id) && pending[id - 1]
      if (!entry || !seen.has(entry.path) || decided.has(entry.path)) throw Error('unknown_entry')
      decided.add(entry.path)
      return entry
    }
    // One conclusion may cite several independent observations. Never
    // require the model to generate identical prose separately for each ID.
    const result: Decision[] = []
    const approved: Entry[] = []
    for (const item of adopted) {
      const ids = item?.ids
      if (!Array.isArray(ids) || !ids.length) throw Error('invalid_decision')
      const evidence = ids.map(resolve)
      const text = markdown(item.text)
      if (!text || text.length > 4000 || text.includes('notes/') || text.includes('<!-- cobot-provider:'))
        throw Error('invalid_adoption')
      const repeated = new Set(evidence.map(entry => evidenceKey(entry.source))).size >= 2
      for (const entry of evidence) {
        if (!entry.stated && !repeated) continue
        result.push([entry.path, text])
        approved.push({ ...entry, kind: 'note', body: text })
      }
    }
    for (const id of dropped) result.push([resolve(id).path, null])
    return { decisions: result, approved }
  }
  return { ids, candidates, moreCandidates: candidates.length < pending.length, decisions }
}

export function catalog(all: Entry[]) {
  const entries = all.filter((e) => e.kind !== 'candidate' && !e.archived)
  const recent = entries.toSorted((a, b) => b.source.time - a.source.time).slice(0, 24)
  const frequent = entries
    .filter((e) => e.reads)
    .sort((a, b) => b.reads - a.reads || b.lastRead - a.lastRead)
    .slice(0, 8)
  return [...new Set([...recent, ...frequent])].map(({ path, source }) => ({ path, taskId: source.taskId }))
}

export function fileTools(
  entries: Entry[],
  allowed: (e: Entry) => boolean,
  seen: Set<string>,
  { ids, cleanup = false, reviewed }: { ids?: Map<string, number>; cleanup?: boolean; reviewed?: Set<string> } = {}
): Record<string, Tool> {
  const read = (entry: Entry, offset: number, limit?: number) => {
    const id = ids?.get(entry.path)
    if (!id) {
      const data = entryData(entry, offset, limit, cleanup)
      if (entry.kind === 'session' && !offset && !data.nextOffset) reviewed?.add(entry.path)
      return data
    }
    // A candidate id is eligible for a decision only with the entire quote.
    const record = entryData(entry, 0, 4000)
    if (record.nextOffset !== undefined) throw Error('invalid_candidate')
    return { ...record, id }
  }
  return {
    read_session: {
      description: 'Read an exact path in this scope. Continue at nextOffset if present.',
      fields: ['path'],
      page: true,
      run: ({ path, offset }) => {
        const entry = entries.find((e) => e.path === path)
        // Missing and out-of-scope paths are indistinguishable. The model
        // can correct a typo within its current tool budget.
        if (!entry || !allowed(entry)) return { status: 'not_found' }
        seen.add(entry.path)
        return read(entry, Number(offset ?? 0))
      },
    },
    search_files: {
      description: 'Find a literal substring in this scope. Omit filtering with an empty query. Page with nextOffset.',
      fields: ['query'],
      page: true,
      run: ({ query, offset }) => {
        if (query.length > 512) throw Error('invalid_query')
        const needle = query.toLowerCase(),
          records = []
        let i = Number(offset ?? 0)
        for (; i < entries.length && records.length < 8; i++) {
          const entry = entries[i]
          if (!allowed(entry)) continue
          const text = redact(cleanup && entry.evidence ? entry.body + '\n' + entry.evidence : entry.body)
          const at = text.toLowerCase().indexOf(needle)
          if (at < 0) continue
          records.push(
            entry.kind === 'candidate'
              ? read(entry, 0, 600)
              : { path: entry.path, excerpt: text.slice(Math.max(0, at - 100), at + 300) }
          )
          seen.add(entry.path)
        }
        return { records, ...(i < entries.length && { nextOffset: i }) }
      },
    },
  }
}
