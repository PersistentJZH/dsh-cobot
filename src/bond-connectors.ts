import { randomUUID } from 'node:crypto'
import type { Deployment } from './bond-followup.ts'
import type { ActivityRead } from './activity.ts'
import { changeFor, replyPreview, type Change } from './bond-writes.ts'
import { cliRead, cliStatus, cliWrite } from './bond-cli.ts'
import { outputLimit, readBatch, searchPage, searchScope, type Cursor } from './bond-discovery.ts'
import { documentNode } from './bond-feishu.ts'
import { check, field } from './bond-ledger.ts'
import type { Args } from './bond-schedule.ts'
import { digest } from './domain.ts'
import type { Host } from './host.ts'
import { redactJson } from './redact.ts'
import type { State } from './state.ts'

const apps = [
  { id: 'feishu', source: 'dsh' },
  { id: 'github', source: 'cli' },
] as const
type App = typeof apps[number]['id']
type Watch = Deployment & { scope: string; expires: number }
type Grant = {
  deployments?: Watch[]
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
  skipped?: boolean
  cached?: boolean
}
type Proposal = {
  change: Change
  expires: number
  scope: string
  grant: string
  owner: number
  unread?: boolean
  preview?: string
  runId?: number
  status: 'pending' | 'running' | 'done' | 'uncertain'
}
const key = 'bondConnectors'
const lifetime = 10 * 60_000

// Give each grant a distinct origin so reconnecting cannot restore older
// notifications or a read that was cancelled while the CLI was running.
export function connectors(ctx: Host, state: State, open: () => boolean) {
  const grants = () => state.get<Partial<Record<App, Grant>>>(key, {})
  const origins = () => Object.values(grants()).map(g => g.origin)
  const enabled = () => Object.keys(grants())

  // Proposals are local to this host, session and grants. A model may request
  // a preview but cannot supply a confirmation or mutate the reviewed payload.
  const proposals = new Map<string, Proposal>()
  const continuations = new Map<string, { cursor: Cursor; token: string }>()
  const writable = () => Object.entries(grants()).filter(([, grant]) => grant.write).map(([id]) => id)
  function* active(scope: string) {
    const current = grants()
    for (const [id, item] of proposals) {
      const grant = current[item.change.app]
      if (item.scope !== scope || grant?.write !== item.grant ||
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

  // Share the cards' lifetime and revocation checks. Only the first turn
  // that actually receives a result consumes it. Never replay draft bodies.
  function results(scope: () => string, automatic: boolean) {
    if (![...proposals.values()].some(item => item.unread)) return
    const cards = [...active(scope())]
    // A single request can produce several cards. Let the owner review them
    // at their own pace. A direct question always gets the partial results.
    const waiting = new Set(cards.filter(({ item }) => item.status === 'pending' || item.status === 'running')
      .map(({ item }) => item.owner))
    const batch = cards.filter(({ item }) => item.unread && (!automatic || !waiting.has(item.owner)))
    if (!batch.length || (automatic && !batch.some(({ item }) => item.status === 'done'))) return
    return {
      origins: new Set(batch.map(row => row.origin)),
      facts: batch.map(({ item: { change, status, runId } }) => {
        const { text, ...target } = change as Change & { text?: string }
        return { ...target, status, ...(runId && { runId }) }
      }),
      consume() {
        for (const { item } of batch) delete item.unread
      },
    }
  }

  async function propose(args: Args, scope: string, track: (origin: string) => void, signal: AbortSignal, owner = 0) {
    const change = changeFor(args.app, args.params)
    const grant = grants()[change.app]
    check(open() && grant?.write, 'connector_write_disabled')
    let preview: string | undefined
    if (change.app === 'feishu') {
      // Only show context fetched by the connector for this exact ID. Never
      // display a model-supplied name or quote as the destination.
      const message = await read({ app: 'feishu', operation: 'message', params: { messageId: change.messageId } },
        signal, track)
      check(!message.truncated && grant.write === grants().feishu?.write, 'access_changed')
      preview = replyPreview(JSON.parse(message.text), change.messageId)
    }
    signal.throwIfAborted()
    track(grant.origin)
    const items = changes(scope)
    const prior = items.find(({ id }) => JSON.stringify(proposals.get(id)?.change) === JSON.stringify(change))
    if (prior) return { id: prior.id, status: prior.status }
    check(items.length < 12, 'too_many_proposals')
    const id = randomUUID()
    proposals.set(id, { scope, grant: grant.write, change, preview, owner, expires: Date.now() + lifetime, status: 'pending' })
    return { id, status: 'pending' }
  }

  async function decide(args: Args, scope: () => string, signal: AbortSignal, changed: () => void) {
    const id = field(args.id)
    const item = proposals.get(id)
    const valid = () => open() && item && scope() === item.scope && item.expires > Date.now() &&
      grants()[item.change.app]?.write === item.grant && proposals.get(id) === item
    check(item && valid(), 'access_changed')
    if (args.action === 'dismiss') {
      check(item.status !== 'running', 'conflict')
      proposals.delete(id)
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
              repo, runId, scope: watch.scope, expires: Date.now() + 7 * 86400000,
            }].slice(-12)
            state.set(key, current)
            item.runId = runId
          })
        } catch {
          // The POST succeeded. A local tracking failure must never invite a retry.
          ctx.logger.warn('Bond could not schedule the workflow result check.')
        }
      }
      return { status: item.status }
    } catch (error) {
      item.status = submitted ? 'uncertain' : 'pending'
      if (submitted) throw Error('connector_write_failed')
      throw error
    } finally {
      if (submitted) {
        item.unread = true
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
        return { ...app, connected, enabled: !!grant, write: !!grant?.write, available, background: available && !!ctx.get('schedule') }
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
        current[id] = { origin: 'connector:' + randomUUID(), identity: account.identity }
      } else {
        if (id === 'feishu') continuations.clear()
        delete current[id]
      }
      state.set(key, current)
    })
    changed()
    return {}
  }

  // The approval card can contain mixed-source context. After dispatch, the
  // run ID and its status belong only to this session and GitHub grant.
  function deploymentAccess(grant = grants().github) {
    const id = state.get('bondSession', '')
    if (!open() || !id || !grant?.write) return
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
      id: App; origin: string; scope: string; before?: Cursor; next?: Cursor; result: Result; resume?: string
    }>()
    function window(id: App, grant: Grant, operation: string, params: Args) {
      const { scope, limit } = searchScope(operation, params)
      const cacheKey = grant.origin + scope
      const before = grant.scans?.[scope]
      // Keep the very first lower bound even if the CLI fails or DSH exits mid-turn.
      const start = grant.since ?? state.write(() => {
        const current = grants()
        const item = current[id]
        check(item?.origin === grant.origin, 'revoked')
        item.since ??= end - seconds * 1000
        state.set(key, current)
        return item.since
      })
      // Legacy grants have only since. Keep it as the initial lower bound
      // for every unseen search, including categories skipped in prior turns.
      const cursor = before ?? { since: start }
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
          pending.set(cacheKey, { id, origin: grant.origin, scope, before, next, result, resume })
        },
      }
    }
    function commit() {
      if (!pending.size || !open()) return
      state.write(() => {
        const current = grants()
        for (const [cacheKey, { id, origin, scope, before, next, resume }] of pending) {
          const grant = current[id]
          if (!next || grant?.origin !== origin || JSON.stringify(grant.scans?.[scope]) !== JSON.stringify(before)) continue
          const scans = grant.scans ??= {}
          delete scans[scope]
          scans[scope] = next
          if (resume) continuations.set(cacheKey, { cursor: next, token: resume })
          // Bound ad-hoc search state. Eviction replays from the grant's
          // original lower bound and cannot skip an unread interval.
          const keys = Object.keys(scans)
          if (keys.length > 64) {
            delete scans[keys[0]]
            continuations.delete(origin + keys[0])
          }
        }
        state.set(key, current)
      })
      pending.clear()
    }
    return { window, commit }
  }

  async function read(args: Args, signal: AbortSignal, track: (origin: string) => void,
    routine?: ReturnType<typeof followUp>, observe?: (origin: string, read: ActivityRead) => void): Promise<Result> {
    const id = args.app
    check(id === 'github' || id === 'feishu', 'invalid_input')
    const grant = grants()[id]
    check(grant && open(), 'connector_disabled')
    const verify = async () => {
      const account = await cliStatus(ctx, id, signal)
      signal.throwIfAborted()
      check(open() && grant.origin === grants()[id]?.origin, 'revoked')
      check(account.connected && account.identity === grant.identity, 'connector_unavailable')
    }
    const params = (args.params ?? {}) as Args
    check(typeof params === 'object' && !Array.isArray(params), 'invalid_input')
    const operation = field(args.operation)
    const discovery = id === 'feishu' ? operation === 'messages' : operation === 'prs' || operation === 'issues'
    const scan = discovery && args.history !== true ? routine : undefined
    const window = scan?.window(id, grant, operation, params)
    let empty = false
    const at = Date.now()
    let status: ActivityRead['status'] | undefined
    try {
      await verify()
      track(grant.origin)
      check(open() && grant.origin === grants()[id]?.origin, 'revoked')
      if (window) {
        if (window.start >= window.end) return { app: id, text: '[]', truncated: false, skipped: true }
        const cached = window.cached()
        if (cached) return { ...cached, cached: true }
        const range = { start: window.start, end: window.end, pageToken: window.takeToken() }
        const batch = await readBatch(window.cursor, range, id === 'github', window.limit, async slice => {
          const data = await cliRead(ctx, id, operation, { ...params, limit: 30 }, signal, slice)
          await verify()
          return data
        })
        window.end = batch.end
        status = batch.truncated ? 'truncated' : 'ok'
        empty = !!batch.empty
        const result: Result = { app: id, text: batch.text, truncated: batch.truncated,
          window: { start: new Date(window.start).toISOString(), end: new Date(window.end).toISOString() } }
        window.save(result, batch.next, batch.resume)
        return result
      }
      const data = await cliRead(ctx, id, operation, params, signal)
      await verify()
      const text = redactJson(data, id === 'feishu' && operation === 'wiki' ? documentNode(data) : undefined)
      const page = discovery && searchPage(data)
      const clipped = text.length > outputLimit
      const truncated = clipped || !!(page && page.more)
      empty = !!(page && !page.rows.length && !truncated)
      const clippedLog = operation === 'logs' && data && typeof data === 'object' &&
        'truncated' in data && data.truncated === true
      status = truncated || clippedLog ? 'truncated' : 'ok'
      return { app: id, text: clipped ? JSON.stringify({ truncated, preview: text.slice(0, 11000) }) : text, truncated }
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
  return { settings, read, origins, enabled, followUp, writable, changes, results, propose, decide, deploymentAccess, deployments, recordChecks }
}
