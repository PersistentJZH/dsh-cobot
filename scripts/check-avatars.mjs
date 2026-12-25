// Validate exactly the files that the runtime will load, including new PRs.
import { readdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { readAvatar } from '../skills/cobot-avatar-creator/scripts/pack.mjs'

const root = fileURLToPath(new URL('../avatars/', import.meta.url))
const count = art => Object.keys(art.states).length + Object.keys(art.actions).length
for (const id of readdirSync(root).sort()) {
  if (id.startsWith('.')) continue
  const pack = readAvatar(join(root, id))
  if (pack.id !== id) throw new Error('Avatar folder must match id: ' + id)
  console.log(`✓ ${id} (${pack.name.en}) · ${count(pack.portrait)} portrait bindings · ${count(pack.pet)} pet bindings`)
}
