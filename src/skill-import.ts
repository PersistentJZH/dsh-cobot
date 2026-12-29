import { homedir } from 'node:os'
import { scanDshSkills } from './dsh-skills.ts'
import type { Host } from './host.ts'
import { type LocalSkill, scanLocalSkills } from './local-skills.ts'

// Merge aliases of the same physical file only. Two identical descriptions
// may refer to different scripts and will evolve independently.
export async function discoverSkills(host: Host, project: string | undefined, signal: AbortSignal) {
  const [local, dsh] = await Promise.all([
    scanLocalSkills({ home: homedir(), project, signal }),
    scanDshSkills(host, project, signal),
  ])
  const unique = new Map<string, LocalSkill>()
  for (const item of [...local.items, ...dsh.items]) {
    const key = item.link?.file ?? item.id
    const existing = unique.get(key)
    if (existing) {
      (existing.aliases ??= []).push({ source: item.source, path: item.path }, ...item.aliases ?? [])
    } else unique.set(key, item)
  }
  const items = Array.from(unique.values()).sort((a, b) =>
    Number(!!a.issue) - Number(!!b.issue) || a.name.localeCompare(b.name))
  return { items, truncated: local.truncated || dsh.truncated }
}
