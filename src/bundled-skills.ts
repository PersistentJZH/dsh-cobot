import { readFile } from 'node:fs/promises'
import { sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Agent, Host } from './host.ts'
import type { ProjectMemory } from './service.ts'

const provider = 'dsh-cobot'
export const bundledSkillNames = ['cobot-avatar-creator', 'cobot-relay-deploy'] as const
export const bundledSkillId = (name: string) => 'bundled:' + name
export const bundledSkillDescriptions = {
  'cobot-avatar-creator': 'Create or check a CoBot avatar and desktop pet. 制作或检查头像和桌宠。',
  'cobot-relay-deploy': 'Deploy or verify a self-hosted CoBot mobile relay. 部署或验证手机访问中继。',
}

// Only advertise known plugin resources. Imported avatar packs are data.
export function registerBundledSkills(ctx: Pick<Host, 'inject'>, memory?: ProjectMemory) {
  // A normal DSH workspace keeps both built-ins. During a Bot turn, even a
  // cached candidate must still be assigned to the current speaker.
  function allowed(name: string, scope?: Agent) {
    const cobot = memory?.cobot
    if (!cobot || !scope?.session) return true
    if (cobot.isCoBot(scope.id)) return false
    return cobot.delegatedSkillIds?.(scope)?.includes(bundledSkillId(name)) ?? true
  }
  ctx.inject(['skills'], ({ skills }) => {
    skills.registerProvider?.(() => ({
      name: provider,
      async list({ scope }: { scope?: Agent } = {}) {
        const candidates = []
        for (const name of bundledSkillNames) {
          if (!allowed(name, scope)) continue
          const root = new URL('../skills/' + name + '/', import.meta.url)
          const raw = await readFile(new URL('SKILL.md', root), 'utf8')
          // Both packaged skills use two fixed, single-line frontmatter fields.
          const header = /^---\r?\nname: (.+)\r?\ndescription: (.+)\r?\n---\r?\n/u.exec(raw)
          if (!header || header[1] !== name) continue
          const skill = {
            name, provider, source: 'bundled', description: header[2],
            invocation: { modelInvocable: true, userInvocable: true },
            resourceBase: { kind: 'directory', path: fileURLToPath(root).split(sep).join('/') },
          }
          // DSH's bundled skill rank lets project and user definitions win.
          candidates.push({ ...skill, rank: 600, locator: { ...skill, content: raw.slice(header[0].length).trim() } })
        }
        return candidates
      },
      async get(candidate: { name: string; locator: unknown }, { scope }: { scope?: Agent } = {}) {
        if (allowed(candidate.name, scope)) return candidate.locator
      },
    }))
  })
}
