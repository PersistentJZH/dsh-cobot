import { randomUUID } from 'node:crypto'
import {
  chmodSync,
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { dirname, isAbsolute, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

// All memory paths consist of a canonical profile root and validated, single
// path components. Reject links at every directory, including memory-bond.
export function directory(root: string, ...parts: string[]) {
  if (!lstatSync(root).isDirectory()) throw new Error('unsafe_directory')
  for (const part of parts) {
    if (!/^[a-zA-Z0-9_-]+$/.test(part)) throw new Error('invalid_directory')
    root = join(root, part)
    if (!lstatSync(root, { throwIfNoEntry: false })) {
      try {
        mkdirSync(root, { mode: 0o700 })
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      }
    }
    if (!lstatSync(root).isDirectory()) throw new Error('unsafe_directory')
  }
  return root
}

function checkFile(path: string) {
  const stat = lstatSync(path, { throwIfNoEntry: false })
  if (stat && (!stat.isFile() || stat.nlink !== 1)) throw new Error('unsafe_file')
  return stat
}

export function readText(path: string): string | undefined {
  if (!checkFile(path)) return
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile() || stat.nlink !== 1) throw new Error('unsafe_file')
    return readFileSync(fd, 'utf8')
  } finally {
    closeSync(fd)
  }
}

export function writeText(path: string, text: string) {
  checkFile(path)
  const tmp = join(dirname(path), '.bond-' + randomUUID() + '.tmp')
  try {
    writeFileSync(tmp, text, { flag: 'wx', mode: 0o600, flush: true })
    renameSync(tmp, path)
  } finally {
    rmSync(tmp, { force: true })
  }
}

/** Local settings and execution bookkeeping. Memory text lives only in Markdown. */
export class State {
  readonly directory: string
  readonly db: DatabaseSync

  constructor(profile: string) {
    if (!isAbsolute(profile)) throw new Error('profile_required')
    this.directory = directory(realpathSync(profile), 'memory-bond')
    chmodSync(this.directory, 0o700)
    const file = join(this.directory, 'state.sqlite')
    for (const suffix of ['', '-journal', '-shm', '-wal']) checkFile(file + suffix)
    this.db = new DatabaseSync(file)
    try {
      chmodSync(file, 0o600)
      this.db.exec(`
        PRAGMA busy_timeout=3000;
        PRAGMA foreign_keys=ON;
        PRAGMA secure_delete=ON;
        PRAGMA journal_mode=WAL;
        PRAGMA synchronous=FULL;
        CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      `)
    } catch (error) {
      this.db.close()
      throw error
    }
  }

  get<T>(key: string, fallback: T): T {
    const row = this.db.prepare('SELECT value FROM settings WHERE key=?').get(key)
    return row ? JSON.parse(String(row.value)) : fallback
  }

  set(key: string, value: unknown) {
    if (value === undefined) this.db.prepare('DELETE FROM settings WHERE key=?').run(key)
    else this.db.prepare('INSERT OR REPLACE INTO settings VALUES (?,?)').run(key, JSON.stringify(value))
  }

  // Keep independent DSH processes from racing between validation and a write.
  // No transaction ever spans a model request.
  write<T>(work: () => T): T {
    if (this.db.isTransaction) return work()
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const result = work()
      this.db.exec('COMMIT')
      return result
    } catch (error) {
      if (this.db.isTransaction) this.db.exec('ROLLBACK')
      throw error
    }
  }

  close() {
    this.db.close()
  }
}
