import { lstatSync } from 'node:fs'
import { join } from 'node:path'
import { readText, writeText } from '../../state.ts'
import { holdAwake, readPower, type Power } from './awake-system.ts'

type Mode = 'off' | 'running' | 'always'
type State = 'off' | 'waiting' | 'battery' | 'unknown' | 'starting' | 'active' | 'unavailable'
type Options = {
  now?: () => number
  power?: (signal: AbortSignal) => Promise<Power>
  hold?: (signal: AbortSignal, ready: () => void, failed: () => void) => void
}

function profile(base?: string) {
  if (!base) throw Error('unavailable')
  const dir = lstatSync(base)
  if (!dir.isDirectory()) throw Error('unsafe_profile')
  const path = join(base, 'mobile-awake.json')
  const file = lstatSync(path, { throwIfNoEntry: false })
  for (const item of [dir, file]) {
    if (item && process.platform !== 'win32' && (item.uid !== process.getuid?.() || item.mode & 0o077))
      throw Error('unsafe_permissions')
  }
  if (file && (!file.isFile() || file.nlink !== 1 || file.size > 1024)) throw Error('unsafe_profile')
  return path
}

function settings(mode: unknown, acOnly: unknown) {
  if ((mode !== 'always' && mode !== 'running' && mode !== 'off') || typeof acOnly !== 'boolean')
    throw Error('invalid_input')
  return { mode, acOnly }
}

// Shared by all mobile endpoints. The runtime supplies the clock ticks while
// open. Closing the last endpoint must also cancel pending power checks.
export class MobileAwake {
  private readonly base?: string
  private readonly now: () => number
  private readonly probe: NonNullable<Options['power']>
  private readonly hold: NonNullable<Options['hold']>
  private mode: Mode = 'always'
  private acOnly = true
  private state: State = 'waiting'
  private power: Power = 'unknown'
  private saved = true
  private open = false
  private running = false
  private closed = false
  private checking?: AbortController
  private checkedAt?: number
  private lock?: AbortController
  private failedAt?: number

  constructor(directory?: string, options: Options = {}) {
    this.base = directory
    this.now = options.now ?? Date.now
    this.probe = options.power ?? readPower
    this.hold = options.hold ?? holdAwake
    try {
      const json = readText(profile(directory))
      if (json === undefined) return
      const { mode, acOnly } = JSON.parse(json)
      Object.assign(this, settings(mode, acOnly))
    } catch { this.saved = false }
    if (this.mode === 'off') this.state = 'off'
  }

  status() {
    const { mode, acOnly, power, state, saved } = this
    return { mode, acOnly, power, state, saved }
  }

  configure(mode: Mode, acOnly: boolean) {
    if (this.closed) return
    const value = settings(mode, acOnly)
    Object.assign(this, value)
    try {
      writeText(profile(this.base), JSON.stringify(value))
      this.saved = true
    } catch { this.saved = false }
    this.update(this.open, this.running)
  }

  update(open: boolean, running: boolean) {
    if (this.closed) return
    this.open = open
    this.running = running
    if (!open) {
      this.checking?.abort()
      this.checking = undefined
      this.checkedAt = this.failedAt = undefined
      this.power = 'unknown'
    } else {
      // While power is informational only, sample less frequently. Do not
      // start on a stale AC reading after a long pause or a clock change.
      const age = this.checkedAt === undefined ? Infinity : Math.abs(this.now() - this.checkedAt)
      const required = this.acOnly && this.wanted()
      if (!this.checking && age >= (required ? 30_000 : 120_000)) {
        if (age > 35_000 || !this.lock) this.checkedAt = undefined
        if (this.checkedAt === undefined) this.power = 'unknown'
        this.checking = new AbortController()
        void this.refresh(this.checking)
      }
    }
    this.apply()
  }

  private async refresh(check: AbortController) {
    // A stalled driver must not leave an old AC reading in force. Ignore
    // late replies even if an OS call cannot be interrupted immediately.
    const expired = new Promise<Power>(resolve => {
      check.signal.addEventListener('abort', () => resolve('unknown'), { once: true })
    })
    const timeout = setTimeout(() => check.abort(), 5000).unref()
    let power: Power = 'unknown'
    try { power = await Promise.race([this.probe(check.signal), expired]) } catch { /* Keep unknown. */ }
    clearTimeout(timeout)
    if (this.checking !== check) return
    this.checking = undefined
    this.checkedAt = this.now()
    this.power = power
    this.apply()
  }

  private wanted() {
    return this.open && (this.mode === 'always' || this.mode === 'running' && this.running)
  }

  private release() {
    const lock = this.lock
    this.lock = undefined
    lock?.abort()
  }

  private apply() {
    if (!this.wanted() || this.acOnly && this.power !== 'ac') {
      this.release()
      if (this.mode === 'off') this.state = 'off'
      else if (!this.wanted()) this.state = 'waiting'
      else if (this.checkedAt === undefined) this.state = 'starting'
      else this.state = this.power === 'battery' ? 'battery' : 'unknown'
      return
    }
    if (this.lock) return
    if (this.failedAt !== undefined && Math.abs(this.now() - this.failedAt) < 60_000) {
      this.state = 'unavailable'
      return
    }
    this.state = 'starting'
    const lock = this.lock = new AbortController()
    const failed = () => {
      if (this.lock !== lock) return
      this.failedAt = this.now()
      this.state = 'unavailable'
      this.release()
    }
    const timer = setTimeout(failed, 10_000).unref()
    lock.signal.addEventListener('abort', () => clearTimeout(timer), { once: true })
    const ready = () => {
      if (this.lock !== lock) return
      clearTimeout(timer)
      this.state = 'active'
      this.failedAt = undefined
    }
    try { this.hold(lock.signal, ready, failed) } catch { failed() }
  }

  close() {
    this.update(false, false)
    this.closed = true
  }
}
