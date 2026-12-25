import { searchTerms } from './cobot-cli.ts'
import { check } from './cobot-ledger.ts'
import { digest } from './domain.ts'
import { redactJson } from './redact.ts'

type Args = Record<string, unknown>
export type Cursor = { since: number; until?: number; seen?: string[]; seenUntil?: number }
type Window = { start: number; end: number; fetch?: number; pageToken?: string }
export const outputLimit = 24000

// Hash the effective search rather than persisting user queries or chat IDs.
// A smaller page is still a continuation of the same search.
export function searchScope(operation: string, params: Args) {
  const { limit = 30, ...filters } = params
  check(typeof limit === 'number' && Number.isInteger(limit) && limit >= 1 && limit <= 30, 'invalid_input')
  if (operation === 'messages') {
    delete filters.start
    delete filters.end
    if (filters.query === '') delete filters.query
    if (filters.mentions === false) delete filters.mentions
    if (filters.direct === false) delete filters.direct
  } else filters.query = searchTerms(filters.query, true)
  const scope = digest(JSON.stringify([operation, Object.keys(filters).sort().map(k => [k, filters[k]])]))
  return { limit, scope }
}

export function searchPage(raw: unknown) {
  const root = raw as Args
  const data = (root?.data ?? root) as Args
  const rows = Array.isArray(data) ? data : data?.items ?? data?.messages
  if (!Array.isArray(rows) || root?.ok === false || (root?.code !== undefined && root.code !== 0) ||
    rows.some(row => !row || typeof row !== 'object' || Array.isArray(row))) return
  const more = data.has_more ?? root.has_more
  if (more !== undefined && typeof more !== 'boolean') return
  const token = data.page_token ?? root.page_token
  return {
    rows,
    more: more ?? (token ? true : undefined),
    token: typeof token === 'string' && /^[\w+./=:-]{1,2048}$/.test(token) ? token : undefined,
    replace(items: unknown[]) {
      const body = Array.isArray(data) ? items : { ...data, [data.items ? 'items' : 'messages']: items }
      return root.data ? { ...root, data: body } : body
    },
  }
}

// Hold the upper bound fixed while draining a large batch. Only item digests
// are durable. A page token is a disposable hint for the next read, so a
// restart can replay the frozen interval and skip already delivered IDs.
export async function readBatch(cursor: Cursor, window: Window, github: boolean, limit: number,
  read: (range: Window) => Promise<unknown>) {
  const { start } = window
  let end = Math.min(cursor.until ?? window.end, window.end)
  const rows = new Map<string, Args>()
  const seen = new Set(cursor.seen)
  function checkpoint(pending: boolean): Cursor {
    // If a continuation stops working after we delivered some pages, keep
    // their IDs through both halves of the original interval.
    const until = cursor.seenUntil ?? cursor.until
    const retain = cursor.seen?.length && until && end < until
    if (pending) return { since: start, until: end, seen: [...seen], ...(retain && { seenUntil: until }) }
    return retain ? { since: end, until, seen: cursor.seen } : { since: end }
  }
  const tokens = new Set<string>()
  let firstToken = window.pageToken
  let pageToken = firstToken
  let unseen = 0
  for (let attempt = 0; attempt < 4; attempt++) {
    const fetch = github ? (end - start === 1000 ? 1000 : 100) : 30
    const raw = await read({ start, end, fetch, pageToken })
    const page = searchPage(raw)
    if (!page) {
      // Never acknowledge an unknown CLI response as an empty result.
      check(redactJson(raw).length > outputLimit, 'connector_read_failed')
      return { text: '[]', truncated: true, end }
    }
    for (const item of page.rows) {
      const id = (github ? item.url : item.message_id ?? item.messageId) ?? item
      const key = digest(JSON.stringify(id))
      if (!seen.has(key) && !rows.has(key)) unseen++
      rows.set(key, item)
    }
    const more = page.more ?? page.rows.length >= fetch
    if (pageToken) tokens.add(pageToken)
    const continuation = more && !github && page.token && !tokens.has(page.token) ? page.token : undefined
    if (continuation && unseen < limit && attempt < 3) {
      pageToken = continuation
      continue
    }
    // When there is no usable continuation, retry the oldest half, even
    // across ticks. Never treat a full list as covering the whole interval.
    if (more && !continuation && end - start > 1000) {
      end = start + Math.ceil((end - start) / 2000) * 1000
      pageToken = firstToken = undefined
      tokens.clear()
      rows.clear()
      unseen = 0
      continue
    }

    const items: unknown[] = []
    let size = redactJson(page.replace([])).length
    let clipped = false
    for (const [key, item] of rows) {
      if (seen.has(key)) continue
      const text = redactJson(item)
      if (items.length === limit || (items.length && size + text.length + 1 > outputLimit)) break
      size += text.length + 1
      // A single huge message must not indefinitely hide every later match.
      if (size > outputLimit) {
        const message = item.message_id ?? item.messageId
        const message_id = typeof message === 'string' && /^om_[\w-]{1,128}$/.test(message) ? message : undefined
        items.push({ message_id, number: item.number, truncated: true, preview: text.slice(0, 6000) })
        clipped = true
      } else items.push(item)
      seen.add(key)
    }
    const text = redactJson(page.replace(items))
    check(text.length <= outputLimit, 'connector_output_too_large')
    // Never silently move past an upstream hard cap, even when the
    // smallest representable window is still full.
    check(!more || items.length || continuation, 'connector_result_limit')
    const partial = items.length < unseen
    const pending = partial || more
    const resume = partial ? firstToken : continuation
    const next = checkpoint(pending)
    return { text, truncated: clipped || pending || end < window.end, end, next, resume,
      empty: !pending && !rows.size && end === window.end }
  }
  return { text: '[]', truncated: true, end, next: checkpoint(true) }
}
