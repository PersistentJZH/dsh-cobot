import { readFile } from 'node:fs/promises'
import { sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Host } from './host.ts'

const provider = 'dsh-cobot'

// Only advertise known plugin resources. Imported avatar packs are data.
export function registerBundledSkills(ctx: Pick<Host, 'inject'>) {
  ctx.inject(['skills'], ({ skills }) => {
    skills.registerProvider?.(() => ({
      name: provider,
      async list() {
        const candidates = []
        for (const name of ['cobot-avatar-creator', 'cobot-relay-deploy']) {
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
      async get(candidate: { locator: unknown }) {
        return candidate.locator
      },
    }))
  })
}
