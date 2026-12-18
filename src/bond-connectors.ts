import { randomUUID } from 'node:crypto'
import type { ActivityRead } from './activity.ts'
import { cliRead, cliStatus } from './bond-cli.ts'
import { check, field } from './bond-ledger.ts'
import type { Args } from './bond-schedule.ts'
import type { Host } from './host.ts'
import { redact } from './redact.ts'
import type { State } from './state.ts'

const apps = [
  { id: 'feishu', source: 'dsh' },
  { id: 'github', source: 'cli' },
] as const
type App = typeof apps[number]['id']
type Grant = { origin: string; identity: string; since?: number }
const key = 'bondConnectors'

// Give each grant a distinct origin so reconnecting cannot restore older
// notifications or a read that was cancelled while the CLI was running.
export function connectors(ctx: Host, state: State, open: () => boolean) {
  const grants = () => state.get<Partial<Record<App, Grant>>>(key, {})
  const origins = () => Object.values(grants()).map(g => g.origin)
  const enabled = () => Object.keys(grants())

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
        return { ...app, connected, enabled: !!grant, available, background: available && !!ctx.get('schedule') }
      }) }
    }
    const { id, value } = args
    check(args.action === 'set' && typeof value === 'boolean' && (id === 'feishu' || id === 'github'), 'invalid_input')
    // Revocation works offline. A grant allows reads on the shared heartbeat,
    // without adding a new DSH schedule or altering the user's custom checks.
    const account = value ? await cliStatus(ctx, id, signal) : undefined
    signal.throwIfAborted()
    check(open(), 'assistant_disabled')
    state.write(() => {
      const current = grants()
      if (value) {
        check(account?.connected && account.identity, 'connector_unavailable')
        check(!current[id], 'access_changed')
        current[id] = { origin: 'connector:' + randomUUID(), identity: account.identity }
      } else delete current[id]
      state.set(key, current)
    })
    changed()
    return {}
  }

  function followUp(time: number, seconds: number) {
    // Both CLIs accept whole seconds. Leave changes during this turn for the next one.
    const end = Math.floor(time / 1000) * 1000
    const checked = new Set<string>()
    const failed = new Set<string>()
    function window(id: App, grant: Grant) {
      // Keep the very first lower bound even if the CLI fails or DSH exits mid-turn.
      const start = grant.since ?? state.write(() => {
        const current = grants()
        const item = current[id]
        check(item?.origin === grant.origin, 'revoked')
        item.since ??= end - seconds * 1000
        state.set(key, current)
        return item.since
      })
      return { start, end }
    }
    function commit() {
      if (!checked.size || !open()) return
      state.write(() => {
        const current = grants()
        for (const grant of Object.values(current)) {
          if (checked.has(grant.origin) && !failed.has(grant.origin) && grant.since !== undefined && grant.since < end)
            grant.since = end
        }
        state.set(key, current)
      })
    }
    return { window, checked, failed, commit }
  }

  async function read(args: Args, signal: AbortSignal, track: (origin: string) => void,
    routine?: ReturnType<typeof followUp>, observe?: (origin: string, read: ActivityRead) => void) {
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
    const params = args.params ?? {}
    check(typeof params === 'object' && !Array.isArray(params), 'invalid_input')
    const operation = field(args.operation)
    const discovery = id === 'feishu' ? operation === 'messages' : operation === 'prs' || operation === 'issues'
    const scan = discovery && args.history !== true ? routine : undefined
    const window = scan?.window(id, grant)
    const at = Date.now()
    let status: ActivityRead['status'] | undefined
    try {
      await verify()
      track(grant.origin)
      if (window && window.start >= window.end) return { app: id, text: '[]', truncated: false, skipped: true }
      const data = await cliRead(ctx, id, operation, params as Args, signal, window)
      await verify()
      const text = redact(JSON.stringify(data))
      const truncated = text.length > 24000
      if (truncated) scan?.failed.add(grant.origin)
      else scan?.checked.add(grant.origin)
      const clippedLog = operation === 'logs' && data && typeof data === 'object' &&
        'truncated' in data && data.truncated === true
      status = truncated || clippedLog ? 'truncated' : 'ok'
      return { app: id, text: text.slice(0, 24000), truncated,
        ...(window && { window: { start: new Date(window.start).toISOString(), end: new Date(window.end).toISOString() } }) }
    } catch (error) {
      scan?.failed.add(grant.origin)
      if (!(error instanceof Error && error.message === 'invalid_operation')) status = 'failed'
      throw error
    } finally {
      // Include the attempted grant even if identity verification failed before
      // track(). An empty time window did not issue a query.
      if (observe && status) {
        try {
          observe(grant.origin, { app: id, operation, at, status,
            ...(window && { from: window.start, to: window.end }) })
        } catch {
          // Activity must never change a connector result or retry checkpoint.
        }
      }
    }
  }
  return { settings, read, origins, enabled, followUp }
}
