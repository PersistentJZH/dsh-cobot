import { writeFileSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { actions, parseAvatar, readAvatarFiles, states } from './pack.mjs'

try {
  const [dir, zh, en, author, license] = process.argv.slice(2)
  if (process.argv.length !== 7)
    throw new Error('Usage: node create.mjs <folder> <Chinese name> <English name> <author> <license>')
  const files = readAvatarFiles(dir)
  if (files.has('avatar.json')) throw new Error('Edit the existing avatar.json or choose a new directory')
  const spec = { schemaVersion: 1, id: basename(resolve(dir)), name: { zh, en }, author, license,
    portrait: {}, pet: {} }
  for (const path of [...files.keys()].sort()) {
    if (path === 'LICENSE') continue
    const match = /^(?:(portrait|pet)\/([a-z]+)|preview)\.(?:png|webp)$/u.exec(path)
    if (!match) throw new Error('Unexpected artwork name ' + path)
    const [, view, stem] = match
    let section = view ? spec[view] : spec
    const slot = stem === 'rest' ? 'idle' : stem ?? 'preview'
    if (view && stem !== 'idle') {
      if (states.includes(slot)) section = section.states ??= {}
      else if (actions.includes(slot)) section = section.actions ??= {}
      else throw new Error('Unknown expression ' + path)
    }
    if (Object.hasOwn(section, slot)) throw new Error('Duplicate artwork for ' + path)
    section[slot] = path
  }
  for (const view of ['portrait', 'pet']) {
    if (!spec[view].idle) throw new Error('Add a transparent idle.png or idle.webp in ' + view + '/')
  }
  const data = Buffer.from(JSON.stringify(spec, null, 2) + '\n')
  parseAvatar(files.set('avatar.json', data))
  const path = join(dir, 'avatar.json')
  writeFileSync(path, data, { flag: 'wx' })
  console.log('Created ' + path)
} catch (error) {
  console.error(error.message)
  process.exitCode = 1
}
