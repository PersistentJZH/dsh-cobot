import type { State } from './state.ts'

type Kind = 'extract' | 'organize' | 'clean'
export type Job = { scope: string; kind: Kind; session: string }
type Record = Job & { failures: number; retry: number; code: string; busy: number }
const retryDelay = (failures: number) => (failures < 4 ? 60_000 * 2 ** (failures - 1) : 6 * 60 * 60_000)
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
    state.db.exec(`CREATE TABLE IF NOT EXISTS memory_jobs (
      scope TEXT, kind TEXT, session TEXT, failures INTEGER DEFAULT 0, retry INTEGER DEFAULT 0,
      code TEXT DEFAULT '', busy INTEGER DEFAULT 0, PRIMARY KEY(scope,kind,session))`)
  }

  private row({ scope, kind, session }: Job) {
    return this.state.db
      .prepare('SELECT * FROM memory_jobs WHERE scope=? AND kind=? AND session=?')
      .get(scope, kind, session) as Record | undefined
  }

  ready(job: Job) {
    const row = this.row(job)
    return !row || (row.busy <= Date.now() && row.retry <= Date.now())
  }

  retryAt(job: Job) {
    return this.row(job)?.retry || undefined
  }

  working(scope: string) {
    const rows = this.state.db
      .prepare('SELECT DISTINCT kind FROM memory_jobs WHERE scope=? AND busy>?')
      .all(scope, Date.now())
    return rows.map((row) => String(row.kind))
  }

  status(scope: string) {
    const rows = this.state.db
      .prepare('SELECT * FROM memory_jobs WHERE scope=? AND failures>0 ORDER BY failures DESC')
      .all(scope) as Record[]
    return rows.map(({ kind, code, failures, retry }) => ({
      kind,
      code,
      failures,
      retry,
    }))
  }

  reset(scope?: string) {
    this.state.db
      .prepare('DELETE FROM memory_jobs WHERE busy<=? AND (? IS NULL OR scope=?)')
      .run(Date.now(), scope ?? null, scope ?? null)
  }

  // One writer still owns the whole scope. A failed provider only delays its
  // own partition, so new work for other providers can be published normally.
  providerResult(scope: string, provider: string, error?: unknown) {
    const job: Job = { scope, kind: 'organize', session: provider }
    const previous = this.row(job)
    if (!error) {
      if (previous)
        this.state.db
          .prepare("DELETE FROM memory_jobs WHERE scope=? AND kind='organize' AND session=?")
          .run(scope, provider)
      return
    }
    const failures = (previous?.failures ?? 0) + 1
    const retry = Date.now() + retryDelay(failures)
    this.state.db
      .prepare(
        "INSERT OR REPLACE INTO memory_jobs(scope,kind,session,failures,retry,code) VALUES(?,'organize',?,?,?,?)"
      )
      .run(scope, provider, failures, retry, errorCode(error))
    return retry
  }

  async run(job: Job, automatic: boolean, work: () => Promise<void>) {
    const { scope, kind, session } = job
    const keys = [scope, kind, session]
    let claim = this.state.write(() => {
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
      if (errorCode(e) === 'model_cancelled') {
        this.state.db
          .prepare('UPDATE memory_jobs SET busy=0 WHERE scope=? AND kind=? AND session=? AND busy=?')
          .run(...keys, claim)
        throw e
      }
      const failures = (this.row(job)?.failures ?? 0) + 1
      this.state.db
        .prepare(
          `UPDATE memory_jobs SET busy=0,failures=?,retry=?,code=?
        WHERE scope=? AND kind=? AND session=? AND busy=?`
        )
        .run(failures, Date.now() + retryDelay(failures), errorCode(e), ...keys, claim)
      throw e
    } finally {
      clearInterval(renew)
    }
  }
}
