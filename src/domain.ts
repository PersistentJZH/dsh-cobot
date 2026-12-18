import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, lstatSync, readdirSync, realpathSync, statSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { directory, readText, writeText, type State } from './state.ts'

export type Project = { id: string; root: string; cwd: string; git: boolean }

export const digest = (value: string): string => createHash('sha256').update(value).digest('hex')

export function inside(root: string, child: string): boolean {
  const rel = relative(root, child)
  return rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel)
}

function gitValue(cwd: string, ...args: string[]): string | undefined {
  // Ignore process-level repository overrides inherited from a parent Git command.
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')))
  try {
    return execFileSync('git', ['-C', cwd, ...args], {
      env,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 1500,
    }).replace(/\r?\n$/, '')
  } catch {
    return undefined
  }
}

// This value is only a candidate hint. No repository URL or embedded credentials are persisted.
export function gitRemoteKey(raw: string): string | undefined {
  const input = raw.trim()
  if (!input || input.length > 4096 || /[\s\\\u0000-\u001f]/u.test(input) || /^[a-z]:/iu.test(input)) return
  let remote: URL
  try {
    if (input.includes('://')) remote = new URL(input)
    else {
      const scp = /^(?:[^@/:]+@)?([a-z\d.-]+):([^:][^?#]*)$/iu.exec(input)
      if (!scp) return
      remote = new URL('ssh://' + scp[1] + '/' + scp[2].replace(/^\/+/u, ''))
    }
  } catch {
    return
  }
  if (!['http:', 'https:', 'ssh:', 'git:'].includes(remote.protocol) || !remote.hostname) return
  let path = remote.pathname.replace(/^\/+|\/+$/gu, '').replace(/\.git$/iu, '')
  if (!path) return
  const host = remote.hostname.toLowerCase()
  if (host === 'github.com') path = path.toLowerCase()
  const defaultPort =
    (remote.protocol === 'ssh:' && remote.port === '22') || (remote.protocol === 'git:' && remote.port === '9418')
  const port = remote.port && !defaultPort ? ':' + remote.port : ''
  return createHash('sha256')
    .update(host + port + '/' + path)
    .digest('hex')
}

export function repoRemoteKey(root: string): string | undefined {
  return gitRemoteKey(gitValue(root, 'config', '--local', '--get', 'remote.origin.url') ?? '')
}

type Location = Omit<Project, 'id'> & { key: string; commonDir?: string; remote?: string }
const projectId = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/
const remoteHash = /^[a-f0-9]{64}$/

// These values only identify a local checkout, never its portable project ID.
function signature(paths: string[]) {
  return paths
    .map((path) => {
      const stat = lstatSync(path, { throwIfNoEntry: false })
      return stat ? [stat.dev, stat.ino, stat.birthtimeMs, stat.mtimeMs, stat.size].join(':') : '-'
    })
    .join('|')
}

export class Projects {
  private state: State
  private cache = new Map<string, { location: Location; watch: string[]; signature: string }>()

  constructor(state: State) {
    this.state = state
    state.db.exec('CREATE TABLE IF NOT EXISTS project_bindings (location TEXT PRIMARY KEY, project TEXT NOT NULL)')
  }

  checkoutBase(path: string) {
    if (this.locate(path)?.root !== path) return
    const baseCommit = gitValue(path, 'rev-parse', '--verify', 'HEAD^{commit}')
    if (baseCommit) return { baseCommit, baseBranch: gitValue(path, 'branch', '--show-current') || undefined }
  }

  // A shared remote or portable memory ID is insufficient for a checkout grant.
  linkedCheckout(source: string, path: string) {
    try {
      const original = this.locate(source)
      const tree = this.locate(path)
      return path !== source && !!original?.git && original.root === source && tree?.root === path &&
        original.key === tree.key
    } catch {
      return false
    }
  }

  private locate(path: string): Location | undefined {
    if (!isAbsolute(path)) return
    const cwd = realpathSync.native(path)
    if (!statSync(cwd).isDirectory()) return
    const cached = this.cache.get(cwd)
    if (cached && signature(cached.watch) === cached.signature) return cached.location

    const watch: string[] = []
    for (let dir = cwd; ; dir = dirname(dir)) {
      watch.push(join(dir, '.git'))
      if (dir === dirname(dir)) break
    }
    const top = gitValue(cwd, 'rev-parse', '--show-toplevel')
    let location: Location
    if (top) {
      const root = realpathSync.native(top)
      const common = gitValue(cwd, 'rev-parse', '--git-common-dir')
      if (!common || !inside(root, cwd)) return
      const identity = realpathSync.native(resolve(cwd, common))
      // Replacing a repository at the same path invalidates the local binding.
      // A remote rename or a second worktree keeps the same common directory.
      const { dev, ino, birthtimeNs } = statSync(identity, { bigint: true })
      const key = `git:${digest(identity)}:${dev}:${ino}:${birthtimeNs}`
      watch.push(identity, join(identity, 'config'))
      location = { root, cwd, key, commonDir: identity, git: true, remote: repoRemoteKey(root) }
    } else {
      // A broken checkout must never fall through into an unrelated path binding.
      if (watch.some((marker) => lstatSync(marker, { throwIfNoEntry: false }))) return
      location = { root: cwd, cwd, key: 'path:' + cwd, git: false }
    }
    this.cache.set(cwd, { location, watch, signature: signature(watch) })
    return location
  }

  private remotes(id: string): string[] {
    if (!projectId.test(id)) throw new Error('invalid_project')
    const file = join(directory(this.state.directory, 'projects', id), 'project.json')
    const data = readText(file)
    if (!data) return []
    const meta = JSON.parse(data)
    if (
      meta.id !== id ||
      !Array.isArray(meta.remotes) ||
      !meta.remotes.every((key: unknown) => typeof key === 'string' && remoteHash.test(key))
    )
      throw new Error('invalid_project_metadata')
    return meta.remotes
  }

  private matches(remote?: string) {
    if (!remote) return []
    return readdirSync(directory(this.state.directory, 'projects'), { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && projectId.test(entry.name) && this.remotes(entry.name).includes(remote))
      .map((entry) => entry.name)
      .sort()
  }

  private bound(key: string) {
    const row = this.state.db.prepare('SELECT project FROM project_bindings WHERE location=?').get(key)
    return row ? String(row.project) : undefined
  }

  // Labelling an existing source must not bind a new workspace or project.
  boundId(cwd: string) {
    try {
      const location = this.locate(cwd)
      if (location) return this.bound(location.key)
    } catch {
      return
    }
  }

  // Listing project switches must not create folders or bind new checkouts.
  // A unique remote match inherits its existing preference. A fresh project
  // has no id until a write or the first actual use of its memory.
  inspect(cwd: string): { id: string } | { id: null; remote: boolean } | { ambiguous: true } | undefined {
    try {
      const location = this.locate(cwd)
      if (!location) return
      const bound = this.bound(location.key)
      if (bound) return { id: bound }
      const matches = this.matches(location.remote)
      if (matches.length > 1) return { ambiguous: true }
      return matches.length ? { id: matches[0] } : { id: null, remote: !!location.remote }
    } catch {
      return
    }
  }

  private project(location: Location, choice?: string): Project | undefined {
    const { cwd, root, key, remote, git } = location
    const bound = this.bound(key)
    const candidates = bound ? [] : this.matches(remote)
    if (choice && (bound || !candidates.includes(choice))) throw new Error('invalid_project_choice')
    if (!choice && candidates.length > 1) return
    const id = bound ?? choice ?? candidates[0] ?? randomUUID()
    const remotes = this.remotes(id)
    const file = join(this.state.directory, 'projects', id, 'project.json')
    if (!existsSync(file) || (remote && !remotes.includes(remote))) {
      if (remote) remotes.push(remote)
      writeText(file, JSON.stringify({ id, remotes }, null, 2) + '\n')
    }
    if (!bound) {
      // A displaced local checkout no longer owns the directory. Its files
      // remain available for explicit reconnection if there is no remote.
      if (location.commonDir) {
        const path = 'git:' + location.commonDir
        this.state.db
          .prepare('DELETE FROM project_bindings WHERE location=? OR instr(location, ?)=1')
          .run(path, 'git:' + digest(location.commonDir) + ':')
      }
      this.state.db.prepare('INSERT INTO project_bindings VALUES (?,?)').run(key, id)
    }
    return { id, root, cwd, git }
  }

  resolve(cwd: string): Project | undefined {
    try {
      const location = this.locate(cwd)
      if (location) return this.state.write(() => this.project(location))
    } catch {
      return
    }
  }

  choices(cwd: string): string[] {
    const location = this.locate(cwd)
    return location && !this.bound(location.key) ? this.matches(location.remote) : []
  }

  bind(cwd: string, id: string): Project {
    const location = this.locate(cwd)
    if (!location || !projectId.test(id)) throw new Error('invalid_project_choice')
    return this.state.write(() => this.project(location, id)!)
  }

  private empty(id: string) {
    if (!projectId.test(id)) return false
    const root = directory(this.state.directory, 'projects', id)
    return (
      readdirSync(root).every(
        (name) =>
          name === 'project.json' ||
          (['sessions', 'notes'].includes(name) && !readdirSync(directory(root, name)).length)
      ) && !readdirSync(directory(this.state.directory, 'snapshots', id)).length
    )
  }

  // Without a remote hint, a directory copied to a new profile has no
  // automatic identity. Offer explicit recovery before any new work is saved.
  unbound(cwd?: string): string[] {
    if (cwd !== undefined) {
      const location = this.locate(cwd)
      if (!location || location.remote || !this.empty(this.bound(location.key) ?? '')) return []
    }
    const bound = new Set(
      this.state.db
        .prepare('SELECT project FROM project_bindings')
        .all()
        .map((row) => row.project)
    )
    return readdirSync(directory(this.state.directory, 'projects'), { withFileTypes: true })
      .filter(
        (item) => item.isDirectory() && projectId.test(item.name) && !bound.has(item.name) && !this.empty(item.name)
      )
      .map((item) => item.name)
      .sort()
  }

  reconnect(cwd: string, id: string): Project {
    return this.state.write(() => {
      if (!this.unbound(cwd).includes(id)) throw new Error('invalid_project_choice')
      const location = this.locate(cwd)!
      this.remotes(id)
      this.state.db.prepare('UPDATE project_bindings SET project=? WHERE location=?').run(id, location.key)
      return this.project(location)!
    })
  }
}

// Stored project paths and tool schemas use slash-separated paths on every platform.
export function projectRelative(root: string, path: string): string {
  return relative(root, path).split(sep).join('/')
}

export function cleanRelative(value: string): string {
  const p = value.trim()
  if (
    !p ||
    isAbsolute(p) ||
    p.includes('\\') ||
    /[\x00-\x1f\x7f]/u.test(p) ||
    /^[A-Za-z]:/.test(p) ||
    p.split('/').some((part) => part === '..' || part.toLowerCase() === '.git')
  )
    throw new Error('invalid_path')
  return (
    p
      .split('/')
      .filter((part) => part && part !== '.')
      .join('/') || '.'
  )
}

/** Resolve inside the active checkout. A same-tree symlink is allowed, a foreign checkout is not. */
export function projectPath(domain: Pick<Project, 'root'>, rel: string): string {
  const clean = cleanRelative(rel)
  let path = domain.root
  for (const part of clean === '.' ? [] : clean.split('/')) {
    path = join(path, part)
    // Checking every existing ancestor also catches dangling symlinks on optional paths.
    let symbolic = false
    try {
      symbolic = lstatSync(path).isSymbolicLink()
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    if (symbolic) {
      try {
        path = realpathSync(path)
      } catch {
        throw new Error('invalid_path')
      }
      if (!inside(domain.root, path)) throw new Error('invalid_path')
      const target = cleanRelative(projectRelative(domain.root, path) || '.')
      // A link directly to a file in a nested checkout skips that checkout's root lexically.
      for (let dir = resolve(domain.root, target); dir !== domain.root; dir = dirname(dir)) {
        if (existsSync(join(dir, '.git'))) throw new Error('invalid_path')
      }
    }
    if (path !== domain.root && existsSync(join(path, '.git'))) throw new Error('invalid_path')
  }
  return path
}
