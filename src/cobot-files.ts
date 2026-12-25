import { accessSync, constants, lstatSync } from 'node:fs'
import { basename, isAbsolute, join, resolve } from 'node:path'
import { check } from './cobot-ledger.ts'
import { hasFileMention } from './cobot-mentions.ts'
import { cleanRelative, digest, inside, projectPath, projectRelative } from './domain.ts'
import type { Host } from './host.ts'
import { redact } from './redact.ts'

type Workspace = { id: string; title: string; path: string }
type Workspaces = () => Workspace[]
type Match = { type: string; path: string }
type File = { workspace: string; title: string; path: string; token: string }

const limit = 20
const excluded = ['node_modules', 'dist', 'build', 'coverage', 'target']
const hidden = /(?:^|\/)(?:\.|(?:id_rsa|id_ed25519|credentials\.json)$)|\.(?:key|pem|p12|pfx)$/iu
const binary = /\.(?:png|jpe?g|gif|webp|ico|pdf|woff2?|ttf|mp[34]|wav|mov|zip|gz|tar|exe|dylib|dll|sqlite|wasm)$/iu

// CoBot's own working directory is private. A relative path has to identify
// its workspace as well, including when several checkouts share a title.
function grants(workspaces: Workspaces, stateDir: string) {
  const rows = workspaces().filter(w => !inside(stateDir, w.path))
  const titles = rows.map(w => redact((w.title?.trim() || basename(w.path)).replace(/["/\\\x00-\x1f\x7f]/gu, '_')))
  const keys = titles.map(title => title.toLowerCase())
  return rows.map(({ id, path }, i) => {
    const name = titles[i]
    const title = keys.indexOf(keys[i]) === keys.lastIndexOf(keys[i]) ? name : name + '#' + digest(id).slice(0, 8)
    return { id, path, title }
  })
}

// Inspect metadata only. Contents go through cobot_workspace and its normal
// authorization, text checks, redaction and provenance tracking on demand.
function candidate(w: Workspace, stateDir: string, path: unknown): File | undefined {
  if (typeof path !== 'string' || !path || path.length > 1500 || path.includes('"') ||
    hidden.test(path) || binary.test(path) || path.split('/').some(p => excluded.includes(p)) || redact(path) !== path)
    return
  try {
    if (cleanRelative(path) !== path) return
    const full = projectPath({ root: w.path }, path)
    if (full !== join(w.path, path) || inside(stateDir, full)) return
    const info = lstatSync(full)
    if (!info.isFile() || info.nlink !== 1 || info.size > 2_000_000) return
    accessSync(full, constants.R_OK)
    const name = w.title + '/' + path
    return { workspace: w.id, title: w.title, path, token: '@' + (/\s/u.test(name) ? '"' + name + '"' : name) }
  } catch {
    // A path can disappear or be replaced between discovery and selection.
    return
  }
}

// Only called for an explicit drop in the local pet. Never open a dropped
// file or pass an absolute path to the model. The ordinary send path checks
// the binding again in case a file or workspace changed while composing.
export function droppedFiles(workspaces: Workspaces, stateDir: string, paths: unknown) {
  check(Array.isArray(paths) && paths.length > 0 && paths.length <= limit, 'file_unavailable')
  const roots = grants(workspaces, stateDir).sort((a, b) => b.path.length - a.path.length)
  return [...new Set(paths)].map(full => {
    check(typeof full === 'string' && full.length <= 4096 && isAbsolute(full) && resolve(full) === full,
      'file_unavailable')
    const root = roots.find(row => inside(row.path, full))
    const file = root && candidate(root, stateDir, projectRelative(root.path, full))
    check(file, 'file_unavailable')
    return { token: file.token, workspace: file.workspace, path: file.path }
  })
}

export async function searchFiles(ctx: Host, workspaces: Workspaces, stateDir: string, query: unknown, signal: AbortSignal) {
  signal.throwIfAborted()
  check(typeof query === 'string' && query.length <= 256 && !/[\x00-\x1f\x7f]/u.test(query), 'invalid_input')
  const roots = grants(workspaces, stateDir)
  if (!roots.length) return { files: [], hasWorkspaces: false }
  const service = ctx.get('workspaceFiles')
  check(service?.search, 'file_unavailable')
  const key = query.trim().toLowerCase()
  const scoped = roots.find(w => key.startsWith(w.title.toLowerCase() + '/'))
  const needle = scoped ? key.slice(scoped.title.length + 1) : key
  const targets = scoped ? [scoped] : roots
  const matches: { w: Workspace; path: string; rank: number; depth: number }[] = []
  let succeeded = false
  // Each search runs DSH's packaged ripgrep. Bound simultaneous processes
  // even if the user has granted access to many repositories.
  for (let i = 0; i < targets.length; i += 4) {
    const current = i ? workspaces() : roots
    await Promise.all(targets.slice(i, i + 4).map(async w => {
      if (!current.some(row => row.id === w.id && row.path === w.path)) return
      const excludedPaths = [...excluded]
      if (inside(w.path, stateDir)) excludedPaths.push(projectRelative(w.path, stateDir))
      // DSH requires a nonempty substring. A dot suggests files with
      // extensions on bare @ without bypassing ignore rules via readdir.
      try {
        const result: { matches: Match[] } = await service.search({ workspaceRoot: w.path },
          { query: needle || '.', includeHidden: false, respectGitignore: true, excludedPaths }, signal)
        for (const { type, path } of result.matches) {
          if (type !== 'file') continue
          const name = basename(path).toLowerCase()
          const rank = name === needle ? 0 : name.startsWith(needle) ? 1 : 2
          matches.push({ w, path, rank, depth: path.split('/').length })
        }
        succeeded = true
      } catch {
        // One unavailable repository should not hide the others.
        signal.throwIfAborted()
      }
    }))
    signal.throwIfAborted()
  }
  const current = grants(workspaces, stateDir)
  check(succeeded || !current.length, 'file_unavailable')
  matches.sort((a, b) => a.rank - b.rank || a.depth - b.depth ||
    a.path.localeCompare(b.path) || a.w.title.localeCompare(b.w.title))
  const files: File[] = []
  for (const { w, path } of matches) {
    const granted = current.find(row => row.id === w.id && row.path === w.path)
    if (!granted) continue
    const file = candidate(granted, stateDir, path)
    if (file) files.push(file)
    if (files.length === limit) break
  }
  return { files, hasWorkspaces: !!current.length }
}

export function validateFiles(workspaces: Workspaces, stateDir: string, text: string, files: unknown): File[] {
  if (files === undefined) return []
  check(Array.isArray(files) && files.length <= limit, 'file_unavailable')
  if (!files.length) return []
  const roots = grants(workspaces, stateDir)
  return files.map(item => {
    const w = roots.find(row => row.id === item?.workspace)
    const file = w && candidate(w, stateDir, item.path)
    check(file && file.token === item.token && hasFileMention(text, file.token), 'file_unavailable')
    return file
  })
}
