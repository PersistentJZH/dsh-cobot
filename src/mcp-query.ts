import { originalOffset, unmarkedSummary } from './material.ts'
import { redact } from './redact.ts'
import type { ProjectMemory } from './service.ts'

const pageSize = 12
const contentLimit = 8000
const boundary = (text: string, i: number) =>
  i > 0 && i < text.length && text.codePointAt(i - 1)! > 0xffff ? i - 1 : i

// The caller supplies a single authorized scope. No tool accepts a scope,
// session reference or filesystem root from the MCP client.
export function queryMemory(memory: ProjectMemory, scope: string, tool: string, args: Record<string, unknown>): object {
  const search = tool === 'memory_search'
  const summary = tool === 'memory_summary'
  const field = search ? 'query' : summary ? undefined : 'path'
  if ((!search && !summary && tool !== 'memory_read') || !args || typeof args !== 'object' || Array.isArray(args) ||
    (field && !Object.hasOwn(args, field)) || Object.keys(args).some(key => key !== 'offset' && key !== field))
    throw Error('invalid_input')
  const offset = Object.hasOwn(args, 'offset') ? args.offset : 0
  if (typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0) throw Error('invalid_input')
  const value = field ? args[field] : 'SUMMARY.md'
  if (typeof value !== 'string' || !value.trim() || value.length > (search ? 256 : 512)) throw Error('invalid_input')

  try {
    return memory.readMemory(allowed => {
      if (!memory.active(scope)) throw Error('unavailable')
      const needle = search ? value.trim().toLowerCase() : ''
      const hits = []
      for (const { path, kind, time, body } of memory.files.observedDocuments(scope, allowed, search ? undefined : value)) {
        // Redact before matching or slicing. A query or page boundary must
        // not reveal part of a credential or whether a private quote matched.
        const text = redact(kind === 'summary' ? unmarkedSummary(body) : body)
        if (!search) {
          const start = boundary(text, offset)
          const end = boundary(text, start + contentLimit)
          return { path, kind, time, content: text.slice(start, end), ...(end < text.length && { nextOffset: end }) }
        }
        const lower = text.toLowerCase()
        const hit = lower.indexOf(needle)
        if (hit < 0) continue
        const index = originalOffset(text, lower, hit)
        const excerpt = text.slice(boundary(text, Math.max(0, index - 120)), boundary(text, index + 380))
        hits.push({ path, kind, time, excerpt })
      }
      if (summary) return { path: 'SUMMARY.md', kind: 'summary', content: '' }
      if (!search) throw Error('not_found')
      hits.sort((a, b) => b.time - a.time || a.path.localeCompare(b.path))
      const end = offset + pageSize
      return { records: hits.slice(offset, end), ...(end < hits.length && { nextOffset: end }) }
    })
  } catch (error) {
    // Do not send local paths, raw OS errors or ledger details to clients.
    if (error instanceof Error && error.message === 'not_found') throw error
    throw Error('unavailable')
  }
}
