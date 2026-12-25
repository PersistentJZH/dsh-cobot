import type { State } from './state.ts'
import type { ModelRoute } from './model.ts'
import { modelErrorCodes } from './model-errors.ts'
import { redact } from './redact.ts'

type Kind = 'extract' | 'organize' | 'clean'
export type Job = { scope: string; kind: Kind; session: string }
type Record = Job & { failures: number; retry: number | null; code: string; busy: number; route: string | null }
export type FailureInfo = { code?: string; route?: ModelRoute; paused?: true; retry?: number }
const configuration = new Set(['model_not_configured', 'model_auth', 'model_forbidden', 'model_unavailable', 'provider_unavailable'])
const diagnostics = new Set([
  ...modelErrorCodes, 'offline', 'provider_unavailable', 'access_changed', 'invalid_json', 'invalid_response',
  'request_unavailable', 'request_incomplete', 'request_unverified', 'invalid_erasure', 'invalid_summary',
  'summary_too_long', 'organizer_budget', 'history_unavailable', 'invalid_adoption', 'tool_input_limit',
])

// NULL means wait for a configuration change, a successful use of this
// model, or an explicit retry. It must not compare as an expired timestamp.
function nextRetry(code: string, failures: number) {
  if (configuration.has(code)) return null
  const slow = failures >= 4 || ['model_quota', 'model_input_limit', 'model_output_limit'].includes(code)
  return Date.now() + (slow ? 6 * 60 * 60_000 : 60_000 * 2 ** (failures - 1))
}

// A host model object can also contain credentials, headers and endpoints.
// Keep only short catalog identifiers that pass redaction, never adapter options.
function publicRoute(route?: ModelRoute) {
  const valid = (id: string) => typeof id === 'string' && /^[\p{L}\p{N}][\p{L}\p{N}._:/@+-]{0,127}$/u.test(id) &&
    !id.includes('://') && !(id.includes(':') && id.includes('@')) && redact(id) === id
  if (route && valid(route.provider) && valid(route.model)) return { provider: route.provider, model: route.model }
}

export function failureInfo({ code, route, paused, retry }: FailureInfo): FailureInfo {
  const selected = publicRoute(route)
  return {
    ...(code && { code: diagnostics.has(code) ? code : 'operation_failed' }),
    ...(selected && { route: selected }),
    ...(paused === true ? { paused: true } : retry && { retry }),
  }
}

function jobCode(error: unknown) {
  const code = errorCode(error)
  return diagnostics.has(code) ? code : 'operation_failed'
}

function info(row: Record) {
  const route = row.route ? JSON.parse(row.route) : undefined
  return failureInfo({ code: row.code, route, ...(row.retry === null ? { paused: true } : { retry: row.retry }) })
}
export const delays = { idle: 120_000, batch: 30_000 }

export function errorCode(error: unknown) {
  if (error instanceof SyntaxError) return 'invalid_json'
  if (
    error instanceof Error &&
    /^(?:offline|(?:invalid|model|unknown|unsafe|access|cleanup|history|provider|request|stale|summary|source|organizer|tool|incomplete)_[a-z_]{1,36})$/.test(
      error.message
    )
  )
    return error.message
  const code = (error as { code?: unknown })?.code
  return typeof code === 'string' && /^[a-zA-Z_]{2,48}$/.test(code) ? code : 'operation_failed'
}

// Progress remains in the segment queue and file baseline. Only attempts and
// a short, expiring claim are shared between processes using the same profile.
export class Jobs {
  private state: State
  constructor(state: State) {
    this.state = state
    state.write(() => {
      state.db.exec(`CREATE TABLE IF NOT EXISTS memory_jobs (
        scope TEXT, kind TEXT, session TEXT, failures INTEGER DEFAULT 0, retry INTEGER DEFAULT 0,
        code TEXT DEFAULT '', busy INTEGER DEFAULT 0, route TEXT, PRIMARY KEY(scope,kind,session))`)
      if (!state.db.prepare('PRAGMA table_info(memory_jobs)').all().some(column => column.name === 'route'))
        state.db.exec('ALTER TABLE memory_jobs ADD COLUMN route TEXT')
    })
  }

  private row({ scope, kind, session }: Job) {
    return this.state.db
      .prepare('SELECT * FROM memory_jobs WHERE scope=? AND kind=? AND session=?')
      .get(scope, kind, session) as Record | undefined
  }

  ready(job: Job) {
    const row = this.row(job)
    return !row || (row.busy <= Date.now() && row.retry !== null && row.retry <= Date.now())
  }

  get autoOrganizePaused() {
    return this.state.get<boolean>('autoOrganizePaused', false)
  }

  set autoOrganizePaused(paused: boolean) {
    this.state.set('autoOrganizePaused', paused)
  }

  failure(job: Job) {
    const row = this.row(job)
    return row?.code ? info(row) : undefined
  }

  forget({ scope, kind, session }: Job) {
    this.state.db.prepare('DELETE FROM memory_jobs WHERE scope=? AND kind=? AND session=?').run(scope, kind, session)
  }

  // Before per-attempt routes were recorded, even unanswered turns could
  // enter a long cooldown. Do not reset the backoff of other work on upgrade.
  legacyExtractions() {
    return this.state.db.prepare(`SELECT scope,session,retry FROM memory_jobs
      WHERE kind='extract' AND failures>0 AND route IS NULL AND busy=0 AND retry>?`)
      .all(Date.now()) as Pick<Record, 'scope' | 'session' | 'retry'>[]
  }

  retireExtraction({ scope, session, retry }: Pick<Record, 'scope' | 'session' | 'retry'>) {
    return this.state.db.prepare(`DELETE FROM memory_jobs WHERE scope=? AND kind='extract' AND session=?
      AND failures>0 AND route IS NULL AND busy=0 AND retry=?`).run(scope, session, retry).changes
  }

  modelSucceeded(route: ModelRoute) {
    const selected = publicRoute(route)
    if (!selected) return
    // An organizer partition can be missing the provider's route entirely.
    // Only that case may be released on a provider match alone.
    this.state.db.prepare(`DELETE FROM memory_jobs WHERE retry IS NULL AND busy<=? AND
      (route=? OR (kind='organize' AND code='provider_unavailable' AND route IS NULL AND session=?))`)
      .run(Date.now(), JSON.stringify(selected), selected.provider)
  }

  working(scope?: string) {
    const rows = this.state.db
      .prepare('SELECT DISTINCT kind FROM memory_jobs WHERE (? IS NULL OR scope=?) AND busy>?')
      .all(scope ?? null, scope ?? null, Date.now())
    return rows.map((row) => String(row.kind))
  }

  status(scope: string) {
    const rows = this.state.db
      .prepare('SELECT * FROM memory_jobs WHERE scope=? AND failures>0 ORDER BY failures DESC')
      .all(scope) as Record[]
    return rows.map(row => ({ kind: row.kind, failures: row.failures, ...info(row) }))
  }

  reset(scope?: string) {
    // A manual retry clears the delay and visible error count. Retain the
    // output-limit hint so the organizer can shrink the next batch.
    this.state.write(() => {
      const ready = 'busy<=? AND (? IS NULL OR scope=?)'
      const args = [Date.now(), scope ?? null, scope ?? null]
      this.state.db.prepare(`DELETE FROM memory_jobs WHERE ${ready} AND NOT (kind='organize' AND code='model_output_limit')`).run(...args)
      this.state.db.prepare(`UPDATE memory_jobs SET failures=0,retry=0 WHERE ${ready}`).run(...args)
    })
  }

  // One writer still owns the whole scope. A failed provider only delays its
  // own partition, so new work for other providers can be published normally.
  providerResult(scope: string, provider: string, error?: unknown, route?: ModelRoute) {
    const job: Job = { scope, kind: 'organize', session: provider }
    const previous = this.row(job)
    if (!error) {
      if (previous) this.forget(job)
      return
    }
    const failures = (previous?.failures ?? 0) + 1
    const code = jobCode(error)
    const retry = nextRetry(code, failures)
    this.state.db
      .prepare(
        "INSERT OR REPLACE INTO memory_jobs(scope,kind,session,failures,retry,code,route) VALUES(?,'organize',?,?,?,?,?)"
      )
      .run(scope, provider, failures, retry, code, JSON.stringify(publicRoute(route)) ?? null)
    return this.failure(job)
  }

  async run(job: Job, automatic: boolean, work: () => Promise<void>, attempt: { route?: ModelRoute } = {}) {
    const { scope, kind, session } = job
    const keys = [scope, kind, session]
    let claim = this.state.write(() => {
      // A timer in another DSH process may predate the profile-wide pause.
      if (automatic && kind !== 'clean' && this.autoOrganizePaused) return
      const row = this.row(job)
      if (row && (row.busy > Date.now() || (automatic && !this.ready(job)))) return
      const until = Date.now() + 300_000
      this.state.db
        .prepare(
          `INSERT INTO memory_jobs(scope,kind,session,busy) VALUES(?,?,?,?)
        ON CONFLICT DO UPDATE SET busy=excluded.busy`
        )
        .run(...keys, until)
      return until
    })
    if (!claim) return
    // Large publications may span multiple calls. Renew only our own claim.
    const renew = setInterval(() => {
      const next = Date.now() + 300_000
      try {
        if (
          this.state.db
            .prepare('UPDATE memory_jobs SET busy=? WHERE scope=? AND kind=? AND session=? AND busy=?')
            .run(next, ...keys, claim!).changes
        )
          claim = next
      } catch {
        /* Keep the previous expiry if the profile is momentarily busy. */
      }
    }, 60_000).unref()
    try {
      await work()
      this.state.db
        .prepare('DELETE FROM memory_jobs WHERE scope=? AND kind=? AND session=? AND busy=?')
        .run(...keys, claim)
    } catch (e) {
      const code = jobCode(e)
      if (code === 'model_cancelled') {
        this.state.db
          .prepare('UPDATE memory_jobs SET busy=0 WHERE scope=? AND kind=? AND session=? AND busy=?')
          .run(...keys, claim)
        throw e
      }
      const failures = (this.row(job)?.failures ?? 0) + 1
      this.state.db
        .prepare(
          `UPDATE memory_jobs SET busy=0,failures=?,retry=?,code=?,route=?
        WHERE scope=? AND kind=? AND session=? AND busy=?`
        )
        .run(failures, nextRetry(code, failures), code, JSON.stringify(publicRoute(attempt.route)) ?? null, ...keys, claim)
      throw e
    } finally {
      clearInterval(renew)
    }
  }
}
