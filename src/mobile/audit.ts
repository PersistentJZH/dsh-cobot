import { lstatSync } from 'node:fs'
import { join } from 'node:path'
import { readText, writeText } from '../state.ts'
import { routes, type Kind } from './contracts.ts'

export type Audit = {
  kind: Kind; action: string; at: number; code: string; allowed: boolean; id: string; ms: number
  device?: string
}

const actions = new Set<string>([...routes, 'start', 'stop', 'closed', 'ready', 'expired', 'pause', 'resume',
  'invite', 'approve', 'deny', 'revoke', 'revealCertificate', 'connected', 'remember', 'forget',
  'request', 'page', 'activity', 'disconnect', 'trusted', 'control', 'fullAccess'])
const uuid = /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/

// Persist only structured event metadata. Never copy an entire request, grant,
// identity, error message or URL into the history (including when reloading).
function event(row: Audit): Audit | undefined {
  if (!row || !['lan', 'tunnel', 'relay'].includes(row.kind) || !actions.has(row.action) ||
    typeof row.code !== 'string' || !/^[a-z][a-z_]{0,39}$/.test(row.code) ||
    typeof row.id !== 'string' || !uuid.test(row.id) || !Number.isFinite(row.at) || !Number.isFinite(row.ms)) return
  const { kind, action, at, code, id, ms, device } = row
  return { kind, action, at, code, id, ms, allowed: code === 'ok',
    ...(typeof device === 'string' && /^[a-f0-9]{8}$/.test(device) && { device }) }
}

export class MobileAudit {
  private readonly rows: Audit[] = []
  private readonly path?: string
  private flush?: NodeJS.Timeout
  private dirty = false
  failed = false

  constructor(base?: string) {
    if (!base) return
    try {
      const dir = lstatSync(base)
      if (!dir.isDirectory() || process.platform !== 'win32' && (dir.mode & 0o077 || dir.uid !== process.getuid?.()))
        throw Error()
      this.path = join(base, 'mobile-access-log.json')
      const file = lstatSync(this.path, { throwIfNoEntry: false })
      if (!file) return
      if (!file.isFile() || file.size > 128 * 1024 ||
        process.platform !== 'win32' && (file.mode & 0o077 || file.uid !== process.getuid?.())) throw Error()
      const saved = JSON.parse(readText(this.path) ?? '[]')
      if (!Array.isArray(saved)) throw Error()
      for (const item of saved.slice(-200)) {
        const safe = event(item)
        if (safe) this.rows.push(safe)
      }
    } catch {
      this.failed = true
    }
  }

  push(input: Audit) {
    const row = event(input)
    if (!row) return
    // Refreshes and successful background polls must not crowd out changes.
    if (row.allowed && ['activity', 'page', 'view', 'result'].includes(row.action)) return
    // Coalesce consecutive successful transcript refreshes on the same phone.
    const last = this.rows.at(-1)
    if (row.allowed && (row.action === 'session' || row.action === 'room') && last?.action === row.action && last.allowed &&
      last.device === row.device && last.kind === row.kind && row.at - last.at < 60_000) return
    this.rows.push(row)
    if (this.rows.length > 200) this.rows.shift()
    if (!this.path || this.failed) return
    this.dirty = true
    this.flush ??= setTimeout(() => this.save(), 500).unref()
  }

  list() { return this.rows.slice().reverse() }

  save() {
    clearTimeout(this.flush)
    this.flush = undefined
    if (!this.dirty || !this.path || this.failed) return
    try {
      writeText(this.path, JSON.stringify(this.rows))
      this.dirty = false
    } catch {
      this.failed = true
    }
  }
}
