import { randomUUID } from 'node:crypto'
import type { Deployment } from './cobot-followup.ts'
import type { ActivityRead } from './activity.ts'
import { changeFor, replyPreview, type Change } from './cobot-writes.ts'
import { cliRead, cliStatus, cliWrite } from './cobot-cli.ts'
import { outputLimit, readBatch, searchPage, searchScope, type Cursor } from './cobot-discovery.ts'
import { documentNode } from './cobot-feishu.ts'
import { check, field } from './cobot-ledger.ts'
import type { Args } from './cobot-schedule.ts'
import { digest } from './domain.ts'
import type { Host } from './host.ts'
import { redactJson } from './redact.ts'
import type { State } from './state.ts'

const apps = [
  { id: 'feishu', source: 'dsh' },
  { id: 'github', source: 'cli' },
] as const
type App = typeof apps[number]['id']
type Watch = Deployment & { scope: string; dispatchedAt?: number; expires: number }
const watchDuration = 7 * 86400000
type Grant = {
  rooms?: Record<string, string | null>
  routinePaused?: true
  deployments?: Watch[]
  grantedAt?: number
  origin: string
  identity: string
  since?: number
  scans?: Record<string, Cursor>
  write?: string
}
type Result = {
  app: App
  text: string
  truncated: boolean
  window?: { start: string; end: string }
  nextOffset?: number
  nextCursor?: string
  skipped?: boolean
  cached?: boolean
}
type Proposal = {
  change: Change
  expires: number
  scope: string
  grant: string
  owner: number
  preview?: string
  runId?: number
  status: 'pending' | 'running' | 'done' | 'uncertain'
}
type Receipt = Pick<Proposal, 'scope' | 'grant' | 'owner'> & {
  key: string
  fact: Omit<Change, 'text'> & { status: 'done' | 'uncertain'; runId?: number }
}
const key = 'cobotConnectors'
const lifetime = 10 * 60_000

const readFields: Record<string, Record<string, string>> = {
  github: {
    repos: 'query, limit?',
    prs: 'query, limit?', issues: 'query, limit?', pr: 'repo, number, offset?', issue: 'repo, number, offset?',
    reviews: 'repo, number, page?, limit?', diff: 'repo, number, page?, limit?', file: 'repo, path, ref?, offset?',
    runs: 'repo, sha?, limit?', run: 'repo, runId, summary?', logs: 'repo, runId OR jobId',
    releases: 'repo, limit?', release: 'repo, tag?',
  },
  feishu: {
    message: 'messageId', thread: 'threadId, limit?, cursor?, offset?', chats: 'query?, limit?',
    messages: 'query?, chatId?, start?, end?, mentions?, direct?, limit?', doc: 'token, keyword?', wiki: 'token',
  },
}
export const connectorOperations = ['list', 'propose', ...Object.values(readFields).flatMap(fields => Object.keys(fields))]

function readApp(op: string) {
  const matches = Object.keys(readFields).filter(id => Object.hasOwn(readFields[id], op))
  if (matches.length === 1) return matches[0]
}
function missingFields(fields: string, params: unknown) {
  const input = params && typeof params === 'object' ? params : {}
  return fields.split(', ').filter(key => !key.includes('?') &&
    key.split(' OR ').every(k => !Object.hasOwn(input, k)))
}

// Use only known field names in feedback. Never echo a malformed payload.
export function connectorHint(args: Args) {
  const op = typeof args.operation === 'string' ? args.operation : ''
  const app = readApp(op)
  if (app) {
    const search = op === 'prs' || op === 'issues' ? ' Put repo:owner/name and state filters inside query.' : ''
    const fields = readFields[app][op]
    const missing = missingFields(fields, args.params)
    return 'Use top-level app="' + app + '", operation="' + op + '". ' +
      (missing.length ? 'Missing params: ' + missing.join(', ') + '. ' : '') +
      'Allowed params: ' + fields + '. ? = optional.' +
      (app === 'github' ? ' Use numeric issue, PR and run IDs.' : '') + search
  }
  if (op === 'propose' || ['reply', 'close', 'deploy'].includes(op))
    return 'Use operation="propose". Top-level app="github" with params {action:"close",repo,number}, ' +
      '{action:"release",repo,tag,text} or {action:"deploy",repo,workflow,ref}. ' +
      'For app="feishu" use params {action:"reply",messageId,text}.'
  return 'Choose a listed operation. Specify the app at the top level. Put arguments in params.'
}

// Give each grant a distinct origin so reconnecting cannot restore older
// notifications or a read that was cancelled while the CLI was running.
export function connectors(ctx: Host, state: State, open: () => boolean) {
  const grants = () => state.get<Partial<Record<App, Grant>>>(key, {})
  // Room grants live and expire with their account. Only the original CoBot
  // conversation inherits an existing grant. A fresh token invalidates reads
  // still in flight even if the owner immediately re-enables access.
  function permission(grant: Grant, room: string) {
    if (grant.rooms && Object.hasOwn(grant.rooms, room)) return grant.rooms[room]
    return room === 'cobot' ? grant.origin : undefined
  }
  function access(grant: Grant | undefined, bot = 'cobot', room = bot) {
    if (!grant) return
    const speaker = permission(grant, bot)
    const target = permission(grant, room)
    if (speaker && target) return JSON.stringify([grant.origin, grant.identity, bot, speaker, room, target])
  }
  const authorized = (bot = 'cobot', room = bot) => Object.entries(grants()).filter(([, g]) => access(g, bot, room))
  const origins = () => authorized().map(([, g]) => g.origin)
  const enabled = (routine = false) => authorized().filter(([, g]) => !routine || !g.routinePaused).map(([id]) => id)
  function permissions(room: string) {
    const current = grants()
    return { items: apps.map(({ id }) => {
      const grant = current[id]
      return { id, name: id === 'github' ? 'GitHub' : 'Feishu', enabled: !!grant, allowed: !!grant && !!permission(grant, room) }
    }) }
  }
  function setPermission(room: string, id: unknown, value: unknown) {
    check(open() && room && (id === 'github' || id === 'feishu') && typeof value === 'boolean', 'invalid_input')
    return state.write(() => {
      const current = grants()
      const grant = current[id]
      check(grant, 'connector_disabled')
      if (!!permission(grant, room) !== value) {
        const rooms = grant.rooms ??= {}
        if (value) rooms[room] = randomUUID()
        else if (room === 'cobot') {
          rooms.cobot = null
          // A later re-enable must never revive an earlier confirmation.
          if (grant.write) grant.write = randomUUID()
          delete grant.deployments
          if (id === 'feishu') continuations.clear()
        } else delete rooms[room]
        state.set(key, current)
      }
      return permissions(room)
    })
  }
  function clearPermissions(room: string) {
    check(room && room !== 'cobot', 'invalid_input')
    state.write(() => {
      const current = grants()
      for (const grant of Object.values(current)) delete grant.rooms?.[room]
      state.set(key, current)
    })
  }
  function setRoutine(id: unknown, active: unknown) {
    check(open() && (id === 'github' || id === 'feishu') && typeof active === 'boolean', 'invalid_input')
    state.write(() => {
      const current = grants()
      const grant = current[id]
      check(grant && permission(grant, 'cobot'), 'connector_disabled')
      grant.routinePaused = active ? undefined : true
      state.set(key, current)
    })
  }
  // Reads and writes have independent grant lifetimes. Exclude changing
  // scan cursors and deployment receipts from the authorization version.
  const accessVersion = () => digest(JSON.stringify(authorized().map(
    ([id, grant]) => [id, grant.origin, grant.identity, grant.write, ...(grant.rooms?.cobot ? [grant.rooms.cobot] : [])])))

  // Proposals are local to this host, session and grants. A model may request
  // a preview but cannot supply a confirmation or mutate the reviewed payload.
  const proposals = new Map<string, Proposal>()
  // Keep only the target and outcome until delivered. Hiding a card or
  // expiring an approval must not erase the results of an earlier write.
  const receipts = new Map<string, Receipt>()
  function pendingResults(scope: string) {
    const current = grants()
    for (const [id, receipt] of receipts)
      if (scope !== receipt.scope || current[receipt.fact.app]?.write !== receipt.grant) receipts.delete(id)
    return [...receipts]
  }
  const continuations = new Map<string, { cursor: Cursor; token: string }>()
  const threads = new Map<string, { access: string; thread: string; token: string }>()
  const writable = () => authorized().filter(([, grant]) => grant.write).map(([id]) => id)
  function* active(scope: string) {
    const current = grants()
    for (const [id, item] of proposals) {
      const grant = current[item.change.app]
      if (item.scope !== scope || grant?.write !== item.grant || !permission(grant, 'cobot') ||
        (item.status !== 'running' && item.expires <= Date.now())) {
        proposals.delete(id)
        continue
      }
      yield { id, item, origin: grant.origin }
    }
  }
  function changes(scope: string, track?: (origin: string) => void) {
    return [...active(scope)].map(({ id, item, origin }) => {
      track?.(origin)
      return { id, ...item.change, status: item.status, ...(item.runId && { runId: item.runId }), ...(!track && item.preview && { preview: item.preview }) }
    })
  }

  function results(scope: () => string, automatic: boolean) {
    if (!receipts.size || !open()) return
    const session = scope()
    const cards = [...active(session)]
    // A single request can produce several cards. Let the owner review them
    // at their own pace. A direct question always gets the partial results.
    const waiting = new Set(cards.filter(({ item }) => item.status === 'pending' || item.status === 'running')
      .map(({ item }) => item.owner))
    const batch = pendingResults(session).filter(([, receipt]) => !automatic || !waiting.has(receipt.owner))
    if (!batch.length || (automatic && !batch.some(([, receipt]) => receipt.fact.status === 'done'))) return
    const current = grants()
    return {
      origins: new Set(batch.map(([, receipt]) => current[receipt.fact.app]!.origin)),
      facts: batch.map(([, receipt]) => receipt.fact),
      consume() {
        for (const [id] of batch) receipts.delete(id)
      },
    }
  }

  async function propose(args: Args, scope: string, track: (origin: string) => void, signal: AbortSignal, owner = 0) {
    const change = changeFor(args.app, args.params)
    const grant = grants()[change.app]
    check(open() && grant?.write && permission(grant, 'cobot'), 'connector_write_disabled')
    let preview: string | undefined
    if (change.app === 'feishu') {
      // Only show context fetched by the connector for this exact ID. Never
      // display a model-supplied name or quote as the destination.
      const message = await read({ app: 'feishu', operation: 'message', params: { messageId: change.messageId } },
        signal, track)
      check(!message.truncated && grant.write === grants().feishu?.write, 'access_changed')
      preview = replyPreview(JSON.parse(message.text), change.messageId)
      check(preview, 'reply_target_unverified')
    }
    signal.throwIfAborted()
    track(grant.origin)
    check(open() && grant.write === grants()[change.app]?.write, 'access_changed')
    const items = changes(scope)
    const prior = items.find(({ id }) => JSON.stringify(proposals.get(id)?.change) === JSON.stringify(change))
    if (prior) return { id: prior.id, status: prior.status }
    const fingerprint = digest(JSON.stringify(change))
    const delivered = pendingResults(scope).find(([, receipt]) => receipt.key === fingerprint)
    if (delivered) return { id: delivered[0], status: delivered[1].fact.status }
    check(items.length < 12, 'too_many_proposals')
    const id = randomUUID()
    proposals.set(id, { scope, grant: grant.write, change, preview, owner, expires: Date.now() + lifetime, status: 'pending' })
    return { id, status: 'pending' }
  }

  async function decide(args: Args, scope: () => string, signal: AbortSignal, changed: () => void) {
    const id = field(args.id)
    const item = proposals.get(id)
    const valid = () => {
      const grant = item && grants()[item.change.app]
      return open() && item && scope() === item.scope && item.expires > Date.now() &&
        grant?.write === item.grant && permission(grant, 'cobot') && proposals.get(id) === item
    }
    check(item && valid(), 'access_changed')
    if (args.action === 'dismiss') {
      check(item.status !== 'running', 'conflict')
      proposals.delete(id)
      if (item.status === 'uncertain') receipts.delete(id)
      changed()
      return {}
    }
    check(args.action === 'approve' && item.status === 'pending', 'conflict')
    // Reserve before awaiting anything. If delivery is ambiguous never retry.
    let submitted = false
    item.status = 'running'
    changed()
    try {
      const app = item.change.app
      const account = await cliStatus(ctx, app, signal)
      signal.throwIfAborted()
      check(valid(), 'revoked')
      check(account.connected && account.identity === grants()[app]?.identity, 'connector_unavailable')
      const watch = item.change.action === 'deploy' ? deploymentAccess() : undefined
      const dispatchedAt = Math.floor(Date.now() / 1000) * 1000
      submitted = true
      const runId = await cliWrite(ctx, item.change, id, signal)
      item.status = 'done'
      if (runId && watch && item.change.action === 'deploy') {
        const repo = item.change.repo
        try {
          if (scope()) state.write(() => {
            const current = grants()
            const grant = current.github
            if (!grant || deploymentAccess(grant)?.scope !== watch.scope) return
            grant.deployments = [...deployments(watch.scope), {
              repo, runId, scope: watch.scope, dispatchedAt, expires: dispatchedAt + watchDuration,
            }].slice(-12)
            state.set(key, current)
            item.runId = runId
          })
        } catch {
          // The POST succeeded. A local tracking failure must never invite a retry.
          ctx.logger.warn('CoBot could not schedule the workflow result check.')
        }
      }
      return { status: item.status }
    } catch (error) {
      item.status = submitted ? 'uncertain' : 'pending'
      if (submitted) throw Error('connector_write_failed')
      throw error
    } finally {
      if (submitted && grants()[item.change.app]?.write === item.grant) {
        const { text, ...target } = item.change as Change & { text?: string }
        receipts.set(id, { scope: item.scope, grant: item.grant, owner: item.owner,
          key: digest(JSON.stringify(item.change)), fact: { ...target, status: item.status === 'done' ? 'done' : 'uncertain',
            ...(item.runId && { runId: item.runId }) } })
        item.expires = Date.now() + lifetime
      }
      changed()
    }
  }

  async function settings(args: Args, signal: AbortSignal, changed: () => void) {
    if (args.action === 'list') {
      const results = await Promise.all(apps.map(app => cliStatus(ctx, app.id, signal)))
      signal.throwIfAborted()
      check(open(), 'assistant_disabled')
      const current = grants()
      return { items: apps.map((app, index) => {
        const grant = current[app.id]
        const { connected, identity } = results[index]
        const available = connected && !!identity && (!grant || grant.identity === identity)
        return { ...app, connected, enabled: !!grant, write: !!grant?.write, available,
          background: available && (!grant || !!permission(grant, 'cobot')) && !grant?.routinePaused && !!ctx.get('schedule') }
      }) }
    }
    const { id, value } = args
    check((args.action === 'set' || args.action === 'write') && typeof value === 'boolean' && (id === 'feishu' || id === 'github'), 'invalid_input')
    // Revocation works offline. A grant allows reads on the shared heartbeat,
    // without adding a new DSH schedule or altering the user's custom checks.
    const account = value ? await cliStatus(ctx, id, signal) : undefined
    signal.throwIfAborted()
    check(open(), 'assistant_disabled')
    state.write(() => {
      const current = grants()
      if (args.action === 'write') {
        const grant = current[id]
        check(grant, 'connector_disabled')
        if (value) {
          check(account?.connected && account.identity === grant.identity, 'connector_unavailable')
          check(!grant.write, 'access_changed')
          grant.write = randomUUID()
        } else {
          delete grant.write
          delete grant.deployments
        }
      } else if (value) {
        check(account?.connected && account.identity, 'connector_unavailable')
        check(!current[id], 'access_changed')
        current[id] = { origin: 'connector:' + randomUUID(), identity: account.identity,
          grantedAt: Math.floor(Date.now() / 1000) * 1000 }
      } else {
        if (id === 'feishu') {
          continuations.clear()
          threads.clear()
        }
        delete current[id]
      }
      state.set(key, current)
    })
    if (!value) for (const [receiptId, receipt] of receipts) if (receipt.fact.app === id) receipts.delete(receiptId)
    changed()
    return {}
  }

  // The approval card can contain mixed-source context. After dispatch, the
  // run ID and its status belong only to this session and GitHub grant.
  function deploymentAccess(grant = grants().github) {
    const id = state.get('cobotSession', '')
    if (!open() || !id || !grant?.write || !permission(grant, 'cobot')) return
    const session = ctx.agents.get(id)?.session
    if (session?.id !== id) return
    const scope = digest(JSON.stringify([id, session.header.createdAt, grant.origin, grant.identity, grant.write]))
    return { origin: grant.origin, scope }
  }

  function deployments(scope: string) {
    const grant = grants().github
    if (deploymentAccess(grant)?.scope !== scope) return []
    return grant?.deployments?.filter(job => job.scope === scope && job.expires > Date.now()) ?? []
  }

  // Rotate bounded checks even when a run is still queued or unavailable.
  // Retire a terminal result only after its host receipt has been flushed.
  function recordChecks(scope: string, checks: { runs: Set<number>; repos: Set<string> }, delivered: Set<number>) {
    if (!grants().github?.deployments?.length || !open()) return
    state.write(() => {
      const current = grants()
      const grant = current.github
      if (!grant || deploymentAccess(grant)?.scope !== scope) return
      const now = Date.now()
      grant.deployments = deployments(scope)
      for (const job of grant.deployments) {
        if (checks.runs.has(job.runId)) job.checkedRun = now
        if (checks.repos.has(job.repo)) job.checkedIssues = now
        if (delivered.has(job.runId)) job.completed = true
      }
      state.set(key, current)
    })
  }

  function followUp(time: number, seconds: number) {
    // Both CLIs accept whole seconds. Leave changes during this turn for the next one.
    const end = Math.floor(time / 1000) * 1000
    const pending = new Map<string, {
      id: App; version: string; scope: string; before?: Cursor; next?: Cursor; result: Result; resume?: string
    }>()
    function window(id: App, grant: Grant, operation: string, params: Args) {
      const search = searchScope(operation, params)
      // Repository watches start at dispatch, independently of account-wide
      // search history. Overlapping releases share the oldest active watch.
      const deployment = id === 'github' && operation === 'issues' && deploymentAccess(grant)
      const watch = deployment && deployments(deployment.scope).find(job => params.query === 'repo:' + job.repo)
      const scope = watch ? 'watch:' + search.scope : search.scope
      const limit = search.limit
      const version = access(grant)
      check(version && !grant.routinePaused, 'revoked')
      const cacheKey = version + scope
      const before = grant.scans?.[scope]
      // Keep the very first lower bound even if the CLI fails or DSH exits mid-turn.
      const start = grant.since ?? state.write(() => {
        const current = grants()
        const item = current[id]
        check(item && access(item) === version && !item.routinePaused, 'revoked')
        item.since ??= Math.min(item.grantedAt ?? end, end - seconds * 1000)
        state.set(key, current)
        return item.since
      })
      // Legacy grants have only since. Keep it as the initial lower bound
      // for every unseen search, including categories skipped in prior turns.
      const lower = watch ? watch.dispatchedAt ?? Math.floor((watch.expires - watchDuration) / 1000) * 1000 : start
      const cursor = before && (!watch || before.since >= lower) ? before : { since: lower }
      return {
        cursor, limit, start: cursor.since, end,
        cached: () => pending.get(cacheKey)?.result,
        // A stale or expired token is discarded on failure. The next
        // attempt will replay the same interval from its first page.
        takeToken() {
          const hint = continuations.get(cacheKey)
          continuations.delete(cacheKey)
          if (hint && JSON.stringify(hint.cursor) === JSON.stringify(cursor)) return hint.token
        },
        save(result: Result, next?: Cursor, resume?: string) {
          pending.set(cacheKey, { id, version, scope, before, next, result, resume })
        },
      }
    }
    function commit() {
      if (!pending.size || !open()) return
      state.write(() => {
        const current = grants()
        for (const [cacheKey, { id, version, scope, before, next, resume }] of pending) {
          const grant = current[id]
          if (!next || !grant || access(grant) !== version || grant.routinePaused ||
            JSON.stringify(grant.scans?.[scope]) !== JSON.stringify(before)) continue
          const scans = grant.scans ??= {}
          delete scans[scope]
          scans[scope] = next
          if (resume) continuations.set(cacheKey, { cursor: next, token: resume })
          // Bound ad-hoc search state. Eviction replays from the grant's
          // original lower bound and cannot skip an unread interval.
          const keys = Object.keys(scans)
          if (keys.length > 64) {
            delete scans[keys[0]]
            continuations.delete(version + keys[0])
          }
        }
        state.set(key, current)
      })
      pending.clear()
    }
    return { window, commit }
  }

  async function readAs(bot: string, room: string, args: Args, signal: AbortSignal, track: (origin: string) => void,
    routine?: ReturnType<typeof followUp>, observe?: (origin: string, read: ActivityRead) => void): Promise<Result> {
    // Only infer a missing app for a read which belongs to one app. Explicit
    // mismatches and writes must never be silently redirected.
    const operation = field(args.operation)
    const id = args.app === undefined ? readApp(operation) : args.app
    check(id === 'github' || id === 'feishu', 'invalid_input')
    check(Object.hasOwn(readFields[id], operation), 'invalid_operation')
    check(!missingFields(readFields[id][operation], args.params).length, 'invalid_input')
    const grant = grants()[id]
    const version = access(grant, bot, room)
    check(grant && version && open() && !(routine && grant.routinePaused), 'connector_disabled')
    const validate = () => {
      signal.throwIfAborted()
      const current = grants()[id]
      check(open() && access(current, bot, room) === version && !(routine && current?.routinePaused), 'revoked')
    }
    const verify = async () => {
      const account = await cliStatus(ctx, id, signal)
      validate()
      check(account.connected && account.identity === grant.identity, 'connector_unavailable')
    }
    let params = (args.params ?? {}) as Args
    check(typeof params === 'object' && !Array.isArray(params), 'invalid_input')
    // A redundant repo is harmless only if the query already requests that
    // exact scope. Never broaden a query by discarding a different filter.
    if ((operation === 'prs' || operation === 'issues') && typeof params.repo === 'string' &&
      typeof params.query === 'string' && params.query.split(/\s+/).includes('repo:' + params.repo)) {
      const { repo, ...rest } = params
      params = rest
    }
    const discovery = id === 'feishu' ? operation === 'messages' : operation === 'prs' || operation === 'issues'
    const scan = discovery && args.history !== true ? routine : undefined
    const window = scan?.window(id, grant, operation, params)
    let empty = false
    const at = Date.now()
    let status: ActivityRead['status'] | undefined
    try {
      await verify()
      track(grant.origin)
      validate()
      if (window) {
        if (window.start >= window.end) return { app: id, text: '[]', truncated: false, skipped: true }
        const cached = window.cached()
        if (cached) return { ...cached, cached: true }
        const range = { start: window.start, end: window.end, pageToken: window.takeToken() }
        const batch = await readBatch(window.cursor, range, id === 'github', window.limit, async slice => {
          validate()
          const data = await cliRead(ctx, id, operation, { ...params, limit: 30 }, signal, slice)
          await verify()
          return data
        })
        validate()
        window.end = batch.end
        status = batch.truncated ? 'truncated' : 'ok'
        empty = !!batch.empty
        const result: Result = { app: id, text: batch.text, truncated: batch.truncated,
          window: { start: new Date(window.start).toISOString(), end: new Date(window.end).toISOString() } }
        window.save(result, batch.next, batch.resume)
        return result
      }
      const thread = id === 'feishu' && operation === 'thread'
      const detail = thread || (id === 'github' && (operation === 'issue' || operation === 'pr'))
      const filters = { ...params }
      const offset = detail ? filters.offset ?? 0 : 0
      check(typeof offset === 'number' && Number.isSafeInteger(offset) && offset >= 0, 'invalid_input')
      if (detail) delete filters.offset
      // Feed only the CLI's own opaque continuation back to that thread.
      // The model never receives raw page tokens or controls CLI flags.
      let token
      if (thread && filters.cursor !== undefined) {
        const hint = threads.get(field(filters.cursor))
        check(hint && hint.access === version && hint.thread === filters.threadId, 'invalid_cursor')
        token = hint.token
      }
      if (thread) delete filters.cursor
      const data = await cliRead(ctx, id, operation, filters, signal, token ? { pageToken: token } : undefined)
      await verify()
      const text = redactJson(data, id === 'feishu' && operation === 'wiki' ? documentNode(data) : undefined)
      const page = (discovery || thread || operation === 'repos') && searchPage(data)
      const clipped = text.length - offset > outputLimit
      let nextOffset: number | undefined
      let nextCursor: string | undefined
      if (detail && clipped) {
        nextOffset = offset + 11000
        if (/[\uD800-\uDBFF]/.test(text[nextOffset - 1])) nextOffset--
      } else if (thread && page && page.more && page.token && page.token !== token) {
        nextCursor = digest(JSON.stringify([version, filters.threadId, page.token]))
        threads.set(nextCursor, { access: version, thread: field(filters.threadId), token: page.token })
        if (threads.size > 64) threads.delete(threads.keys().next().value!)
      }
      const truncated = clipped || !!(page && page.more)
      empty = !!(page && !page.rows.length && !truncated)
      const clippedLog = operation === 'logs' && data && typeof data === 'object' &&
        'truncated' in data && data.truncated === true
      status = truncated || clippedLog ? 'truncated' : 'ok'
      const preview = text.slice(offset, nextOffset ?? (clipped ? offset + 11000 : undefined))
      return { app: id, text: clipped || offset ? JSON.stringify({ truncated, preview, nextOffset }) : text, truncated,
        ...(nextOffset && { nextOffset }), ...(nextCursor && { nextCursor }) }
    } catch (error) {
      if (!(error instanceof Error && error.message === 'invalid_operation')) status = 'failed'
      throw error
    } finally {
      // Include the attempted grant even if identity verification failed before
      // track(). An empty time window did not issue a query.
      if (observe && status) {
        try {
          observe(grant.origin, { app: id, operation, at, status, ...(empty && { empty }),
            ...(window && { from: window.start, to: window.end }) })
        } catch {
          // Activity must never change a connector result or retry checkpoint.
        }
      }
    }
  }
  const read = readAs.bind(undefined, 'cobot', 'cobot')
  function scoped(bot: string, room: string) {
    check(bot && room, 'invalid_input')
    const entries = () => authorized(bot, room)
    return {
      enabled: () => entries().map(([id]) => id),
      origins: () => entries().map(([, grant]) => grant.origin),
      accessVersion: () => digest(JSON.stringify(entries().map(([id, grant]) => [id, access(grant, bot, room)]))),
      // A room can never advance the main assistant's discovery checkpoints.
      read: (args: Args, signal: AbortSignal, track: (origin: string) => void, _routine?: undefined,
        observe?: (origin: string, read: ActivityRead) => void) => readAs(bot, room, args, signal, track, undefined, observe),
    }
  }
  return { settings, read, origins, enabled, setRoutine, accessVersion, followUp, writable, changes, results, propose, decide,
    deploymentAccess, deployments, recordChecks, permissions, setPermission, clearPermissions, scoped }
}
