import { createHash, randomUUID } from 'node:crypto'
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { MAX_ZIP, parseAvatar, readAvatarFiles, unzipAvatar, type Avatar } from '../skills/cobot-avatar-creator/scripts/pack.mjs'
import { check } from './cobot-ledger.ts'
import { directory, type State } from './state.ts'

type Item = Omit<Avatar, 'portrait' | 'pet'> & { local: boolean; reactive: boolean; revision: string; sha256?: string }
const defaultId = 'whale-girl'
const priority = (item: Item) => item.id === defaultId ? 0 : item.id === 'inkdot' ? 1 : 2
const maxLocal = 32
const stat = (path: string) => lstatSync(path, { throwIfNoEntry: false })

// Distinguish the installed content from its ZIP transport. A manual edit
// invalidates a cached portrait and also forgets the original download hash.
function revisionOf(files: Map<string, Buffer>) {
  const hash = createHash('sha256')
  for (const name of [...files.keys()].sort()) {
    const bytes = files.get(name)!
    hash.update(JSON.stringify([name, bytes.length])).update(bytes)
  }
  return hash.digest('hex').slice(0, 20)
}

function decode(data: unknown) {
  check(typeof data === 'string' && data.length <= 4 * Math.ceil(MAX_ZIP / 3), 'avatar_invalid')
  try {
    const zip = Buffer.from(data, 'base64')
    check(zip.toString('base64') === data)
    const files = unzipAvatar(zip)
    const { id } = parseAvatar(files)
    return { id, files, sha256: createHash('sha256').update(zip).digest('hex') }
  } catch {
    throw new Error('avatar_invalid')
  }
}

// Only unpack the validator's bounded, package-relative file map. Stage in
// the same directory so another device never sees a partial installation.
function install(root: string, id: string, files: Map<string, Buffer>, update: boolean) {
  const target = join(root, id)
  const backup = update && join(root, '.previous-' + id + '-' + randomUUID())
  const stage = mkdtempSync(join(root, '.import-'))
  try {
    for (const [name, bytes] of files) {
      const path = join(stage, name)
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
      writeFileSync(path, bytes, { flag: 'wx', mode: 0o600 })
    }
    if (backup) renameSync(target, backup)
    try {
      renameSync(stage, target)
    } catch (error) {
      if (backup && !stat(target)) renameSync(backup, target)
      throw error
    }
  } catch (error) {
    rmSync(stage, { recursive: true, force: true })
    throw error
  }
}

export function avatars(state: State, bundled = fileURLToPath(new URL('../avatars/', import.meta.url))) {
  const local = join(state.directory, 'avatars')
  const cache = new Map<string, { changes: Map<string, number>; item: Item }>()

  // Keep only the catalog thumbnail between requests. The stamp includes
  // nested folders and images so in-place edits invalidate manual installs.
  function preview(path: string, id: string, local: boolean) {
    const saved = cache.get(path)
    if (saved && [...saved.changes].every(([file, time]) => stat(file)?.ctimeMs === time)) return saved.item
    const files = readAvatarFiles(path, { bundled: !local })
    const { id: key, name, author, license, preview, animated, portrait, pet } = parseAvatar(files)
    check(key === id)
    const reactive = [portrait, pet].some(({ states, actions }) =>
      Object.keys(states).length + Object.keys(actions).length > 0)
    const revision = revisionOf(files)
    const archive = local ? state.get<{ revision: string; sha256: string } | undefined>('avatarArchive:' + id, undefined) : undefined
    const item = { id, name, author, license, preview, animated, reactive, local, revision,
      ...(archive?.revision === revision && { sha256: archive.sha256 }) }
    const changes = new Map<string, number>()
    for (const name of files.keys()) {
      const file = join(path, name)
      for (const p of [path, dirname(file), file]) if (!changes.has(p)) changes.set(p, lstatSync(p).ctimeMs)
    }
    cache.set(path, { changes, item })
    return item
  }

  function list() {
    const items: Item[] = []
    const seen = new Set<string>()
    for (const root of [bundled, local]) {
      if (root === local && !stat(state.directory)?.isDirectory()) continue
      if (!stat(root)?.isDirectory()) continue
      let count = 0
      for (const id of readdirSync(root).sort()) {
        if (root === local && count === maxLocal) break
        if (id.startsWith('.') || (root === local && stat(join(bundled, id)))) continue
        const path = join(root, id)
        try {
          if (!stat(path)?.isDirectory()) continue
          items.push(preview(path, id, root === local))
          seen.add(path)
          count++
        } catch {
          // A broken manually copied package must not hide the others.
        }
      }
    }
    for (const path of cache.keys()) if (!seen.has(path)) cache.delete(path)
    // Keep the preferred character first, even when it was imported locally.
    return items.sort((a, b) => priority(a) - priority(b))
  }

  return (input: Record<string, unknown>, readOnly: boolean) => {
    const { op, id, value, variant } = input
    if (op === 'list' || op === 'current') {
      const items = list()
      check(items.length, 'avatar_unavailable')
      const preference = state.get('avatarId', defaultId)
      const { id: selected, revision } = items.find(item => item.id === preference) ?? items[0]
      const motion = state.get('avatarMotion', true)
      return op === 'current' ? { selected, motion, revision } : { items, selected, motion, revision, readOnly }
    }
    if (op !== 'get') check(!readOnly, 'read_only')
    if (op === 'motion') {
      check(typeof value === 'boolean', 'invalid_input')
      state.set('avatarMotion', value)
      return {}
    }
    if (op === 'import') {
      const pack = decode(input.data)
      const update = input.update !== undefined
      check(input.expectedId === undefined || input.expectedId === pack.id, 'avatar_invalid')
      check(!update || input.update === pack.id, 'avatar_conflict')
      return state.write(() => {
        check(stat(state.directory)?.isDirectory(), 'avatar_unavailable')
        const info = stat(local)
        check(!info || info.isDirectory(), 'avatar_unavailable')
        const path = join(local, pack.id)
        check(!stat(join(bundled, pack.id)), 'avatar_conflict')
        const installed = list().filter(item => item.local)
        if (update) check(installed.some(item => item.id === pack.id), 'avatar_conflict')
        else {
          check(!stat(path), 'avatar_conflict')
          check(installed.length < maxLocal, 'avatar_invalid')
        }
        state.set('avatarArchive:' + pack.id, { revision: revisionOf(pack.files), sha256: pack.sha256 })
        install(directory(state.directory, 'avatars'), pack.id, pack.files, update)
        cache.delete(path)
        return { id: pack.id }
      })
    }
    check(op === 'get' || op === 'select' || op === 'remove', 'invalid_input')
    const item = list().find(item => item.id === id)
    check(item, 'avatar_unavailable')
    if (op === 'select') {
      state.set('avatarId', item.id)
      return {}
    }
    const path = join(item.local ? local : bundled, item.id)
    if (op === 'get' && variant !== 'portrait' && variant !== 'pet') throw new Error('invalid_input')
    try {
      if (op === 'remove') {
        check(item.local)
        return state.write(() => {
          // Manually installed folders may contain original artwork. Unlist
          // the package without recursively deleting the author's files.
          renameSync(path, join(local, '.removed-' + item.id + '-' + randomUUID()))
          cache.delete(path)
          state.set('avatarArchive:' + item.id, undefined)
          if (state.get('avatarId', defaultId) === item.id) state.set('avatarId', undefined)
          return {}
        })
      }
      // Chat and the native pet each receive only their own images.
      const pack = parseAvatar(readAvatarFiles(path, { bundled: !item.local }))
      return variant === 'portrait' ? pack.portrait : pack.pet
    } catch {
      throw new Error('avatar_unavailable')
    }
  }
}
