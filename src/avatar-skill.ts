import { readFile } from 'node:fs/promises'
import { sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Host } from './host.ts'

const name = 'bond-avatar-creator'
const provider = 'dsh-memory-bond'
const root = new URL('../skills/' + name + '/', import.meta.url)

// Only the plugin's bundled instructions are discoverable. Avatar packages
// imported by users are data and never contribute tools or skill providers.
export function registerAvatarSkill(ctx: Pick<Host, 'inject'>) {
  ctx.inject(['skills'], ({ skills }) => {
    skills.registerProvider?.(() => ({
      name: provider,
      async list() {
        const raw = await readFile(new URL('SKILL.md', root), 'utf8')
        // The packaged skill uses two fixed, single-line frontmatter fields.
        const header = /^---\r?\nname: (.+)\r?\ndescription: (.+)\r?\n---\r?\n/u.exec(raw)
        if (!header || header[1] !== name) return []
        const skill = {
          name, provider, source: 'bundled', description: header[2],
          invocation: { modelInvocable: true, userInvocable: true },
          resourceBase: { kind: 'directory', path: fileURLToPath(root).split(sep).join('/') },
        }
        // DSH's bundled skill rank lets project and user definitions win.
        return [{ ...skill, rank: 600, locator: { ...skill, content: raw.slice(header[0].length).trim() } }]
      },
      async get(candidate: { locator: unknown }) {
        return candidate.locator
      },
    }))
  })
}
