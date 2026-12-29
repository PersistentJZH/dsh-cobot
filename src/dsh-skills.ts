import { realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { inside } from './domain.ts'
import type { Host } from './host.ts'
import { type LocalSkill, scanSkillFile } from './local-skills.ts'
import { redact } from './redact.ts'

type Summary = {
  name: string
  provider: string
  source: string
  path?: string
  resourceBase?: { kind: string; path?: string; host?: string }
  invocation?: { userInvocable: boolean; modelInvocable: boolean }
}

// Desktop mounts filesystem discovery in the default preset. Its presentation
// lease has no live session, so listing does not bind a project or count a use.
async function summaries(host: Host, cwd: string | undefined, signal: AbortSignal): Promise<Summary[] | null> {
  const registry = host.get('skills')
  if (!registry?.list) return []
  const aborted = new Promise<null>(done => signal.addEventListener('abort', () => done(null), { once: true }))
  async function list() {
    const lease = await host.get('agentPresets')?.acquireScope?.()
    try {
      signal.throwIfAborted()
      const options = { signal, ...(cwd && { cwd }), ...(lease && { scope: lease.key }) }
      return await Promise.race([registry.list(options), aborted])
    } finally {
      await lease?.[Symbol.asyncDispose]?.()
    }
  }
  // Older hosts do not accept a signal while acquiring the preset.
  return Promise.race([list(), aborted])
}

function userRoot() {
  const home = homedir()
  const configured = process.env.DSH_HOME
  const root = !configured?.trim() ? join(home, '.dsh') : configured === '~' ? home :
    /^~[\\/]/.test(configured) ? resolve(home, configured.slice(2)) : resolve(configured)
  const label = root === join(home, '.dsh') ? '~/.dsh' : '$DSH_HOME'
  return { root: join(root, 'skills'), label: label + '/skills' }
}

// The registry resolves get(name) against the latest winner, which could be
// a different provider. Read only registered files inside the exact local root.
export async function scanDshSkills(host: Host, project: string | undefined, signal: AbortSignal):
  Promise<{ items: LocalSkill[]; truncated: boolean }> {
  signal.throwIfAborted()
  const stop = AbortSignal.any([signal, AbortSignal.timeout(2500)])
  const cwd = project && isAbsolute(project) ? project : undefined
  const rows = await summaries(host, cwd, stop).catch(() => null)
  signal.throwIfAborted()
  if (!Array.isArray(rows)) return { items: [], truncated: true }
  const user = userRoot()
  const local = cwd ? { root: join(cwd, '.dsh', 'skills'), label: '.dsh/skills' } : undefined
  const items: LocalSkill[] = []
  const seen = new Set<string>()
  let truncated = rows.length > 1024
  for (const row of rows.slice(0, 1024)) {
    signal.throwIfAborted()
    if (items.length >= 200 || stop.aborted) { truncated = true; break }
    if (row?.provider !== 'filesystem' || row.resourceBase?.kind !== 'directory' ||
      row.resourceBase.host !== undefined || !row.invocation?.userInvocable || !row.invocation.modelInvocable) continue
    const base = row.source === 'user-dsh' ? user : row.source === 'project-dsh' ? local : undefined
    const file = row.path
    if (!base || typeof file !== 'string' || typeof row.name !== 'string' || !isAbsolute(file) || !inside(base.root, file) ||
      row.resourceBase.path !== dirname(file) || seen.has(file)) continue
    const parts = relative(base.root, file).split(sep)
    if (parts[0].startsWith('.') || /[\\\p{Cc}\p{Cf}]/u.test(parts[0]) ||
      !(parts.length === 1 && parts[0].endsWith('.md') || parts.length === 2 && parts[1] === 'SKILL.md')) continue
    seen.add(file)
    const path = redact([base.label, ...parts].join('/'))
    try {
      if (await realpath(file) !== file) continue
      const item = await scanSkillFile({ root: base.root, file, source: 'dsh', path, name: row.name }, stop)
      if (item) items.push(item)
    } catch {
      signal.throwIfAborted()
      if (stop.aborted) { truncated = true; break }
    }
  }
  return { items, truncated }
}
