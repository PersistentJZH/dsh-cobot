import {
  closeSync, constants, fstatSync, lstatSync, openSync, opendirSync, readSync, realpathSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { inside } from './domain.ts'
import { importLimits, parseLocalSkill, resourcePath } from './local-skills.ts'
import { redact } from './redact.ts'

export type SkillLink = { root: string; file: string }
const maxBytes = 1024 * 1024

function unavailable(): never { throw Error('unavailable') }

// Discovery resolves aliases such as macOS /var -> /private/var. Resolve
// the display roots too, without requiring the linked file to still exist.
export function linkedSkillLabel({ file }: SkillLink, cwd?: string) {
  for (const [base, prefix] of [[cwd, ''], [homedir(), '~/']] as const) {
    if (!base) continue
    try {
      const root = realpathSync.native(base)
      if (inside(root, file)) return redact(prefix + relative(root, file).split(sep).join('/'))
    } catch { /* The workspace may have moved. */ }
  }
  return redact('…/' + basename(dirname(file)) + '/SKILL.md')
}

// Persist canonical paths only. Recheck the complete path and the opened
// descriptor on every use, including after an editor replaces the file.
function canonical(path: string) {
  return isAbsolute(path) && resolve(path) === path && realpathSync.native(path) === path
}

function read(path: string, limit: number) {
  if (!canonical(path)) unavailable()
  const before = lstatSync(path)
  if (!before.isFile() || before.nlink !== 1 || before.size > limit) unavailable()
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile() || stat.nlink !== 1 || stat.dev !== before.dev || stat.ino !== before.ino ||
      stat.size !== before.size || !canonical(path)) unavailable()
    const bytes = Buffer.alloc(stat.size + 1)
    let size = 0
    while (size < bytes.length) {
      const count = readSync(fd, bytes, size, bytes.length - size, size)
      if (!count) break
      size += count
    }
    const after = fstatSync(fd)
    if (size !== stat.size || after.ctimeMs !== stat.ctimeMs || after.nlink !== 1 || !canonical(path)) unavailable()
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, size))
  } finally { closeSync(fd) }
}

export function readLinkedSkill(link: SkillLink) {
  try {
    const { root, file } = link
    const directory = dirname(file)
    if (!canonical(root) || !inside(root, directory) || basename(file) !== 'SKILL.md') unavailable()
    return { ...parseLocalSkill(read(file, importLimits.bytes)), directory }
  } catch { return unavailable() }
}

// This is a bounded index of names only. Large bundles remain usable via
// explicit references in their instructions. Never run or preload resources.
export function listLinkedResources(link: SkillLink) {
  const { directory } = readLinkedSkill(link)
  const resources: string[] = []
  let remaining = 512
  function visit(prefix: string) {
    const folder = resolve(directory, prefix)
    if (!canonical(folder)) return
    const dir = opendirSync(folder)
    try {
      while (remaining > 0 && resources.length < 128) {
        const entry = dir.readSync()
        if (!entry) break
        remaining--
        const path = prefix + entry.name
        if (!resourcePath(path) || entry.isSymbolicLink()) continue
        try {
          if (entry.isDirectory()) visit(path + '/')
          else if (entry.isFile()) {
            const file = join(directory, path)
            const stat = lstatSync(file)
            if (stat.isFile() && stat.nlink === 1 && stat.size <= maxBytes && canonical(file)) resources.push(path)
          }
        } catch { /* A missing or inaccessible entry does not hide the instructions. */ }
      }
    } finally { dir.closeSync() }
  }
  try { visit('') } catch { return unavailable() }
  return resources.sort()
}

export function readLinkedResource(link: SkillLink, path: string, offset = 0) {
  if (!resourcePath(path)) unavailable()
  let text: string
  try {
    const { directory } = readLinkedSkill(link)
    const file = join(directory, path)
    if (!inside(directory, file)) unavailable()
    const raw = read(file, maxBytes)
    if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/u.test(raw)) unavailable()
    // Mask across page boundaries before applying the requested offset.
    text = redact(raw)
  } catch { return unavailable() }
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > text.length ||
    /[\uDC00-\uDFFF]/.test(text.charAt(offset))) throw Error('invalid_input')
  let end = Math.min(offset + 8000, text.length)
  if (/[\uD800-\uDBFF]/.test(text.charAt(end - 1))) end--
  return { path, content: text.slice(offset, end), ...(end < text.length && { nextOffset: end }) }
}
