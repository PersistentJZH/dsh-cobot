import { constants } from 'node:fs'
import { lstat, open, opendir, realpath } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { digest, inside } from './domain.ts'
import { redact } from './redact.ts'
import type { SkillLink } from './skill-links.ts'
import type { SkillText } from './skill-store.ts'

export type LocalSkill = {
  id: string
  name: string
  description: string
  body: string
  source: 'agents' | 'claude' | 'codex' | 'project' | 'dsh'
  path: string
  aliases?: { source: LocalSkill['source']; path: string }[]
  resources: boolean
  link?: SkillLink
  issue?: 'format' | 'tooLong' | 'name'
}

export const importLimits = { bytes: 65536, description: 1024, body: 32000 } as const
const prefix = 'cobot-learned-'

// The installed copy has a namespaced name and a quoted description. Check
// its encoded size as well as that of the original file during discovery.
export function skillMarkdown(input: SkillText) {
  return '---\nname: ' + input.name + '\ndescription: ' + JSON.stringify(input.description) + '\n---\n\n' + input.body + '\n'
}

// Read only these top-level text fields. Do not interpret tags, includes,
// package metadata or tools declared by the source skill.
export function parseLocalSkill(raw: string) {
  if (typeof raw !== 'string' || /[\0\p{Cs}]/u.test(raw)) throw Error('format')
  if (Buffer.byteLength(raw) > importLimits.bytes) throw Error('tooLong')
  const text = raw.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n')
  const header = /^---[ \t]*\n([\s\S]*?)\n---[ \t]*\n/.exec(text)
  if (!header) throw Error('format')
  const lines = header[1].split('\n')
  function field(key: string) {
    const indices = lines.flatMap((line, i) => line.startsWith(key + ':') ? [i] : [])
    if (indices.length !== 1) throw Error('format')
    const i = indices[0]
    let value = lines[i].slice(key.length + 1).trim()
    const block = /^[>|][+-]?(?:[ \t]+#.*)?$/.test(value)
    if (block) value = ''
    for (let j = i + 1; j < lines.length && !/^\S/.test(lines[j]); j++) {
      const next = lines[j].trim()
      if (next && (block || !next.startsWith('#'))) value += ' ' + next
    }
    value = value.trim()
    if (!block) {
      if (value.startsWith('"')) {
        try { value = JSON.parse(value.replace(/"\s+#.*$/, '"')) }
        catch { throw Error('format') }
      } else if (value.startsWith("'")) {
        value = value.replace(/'\s+#.*$/, "'")
        if (!/^'(?:[^']|'')*'$/.test(value)) throw Error('format')
        value = value.slice(1, -1).replaceAll("''", "'")
      } else {
        if (/^[#!&*[{]/.test(value)) throw Error('format')
        value = value.split(/[ \t]#/, 1)[0]
      }
    }
    if (!value.trim() || /[\0-\x1f\x7f\p{Cs}]/u.test(value)) throw Error('format')
    return value.trim()
  }
  const name = field('name').replace(/^cobot-learned-/, '')
  const summary = field('description')
  const content = text.slice(header[0].length).trim()
  if (!content) throw Error('format')
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name) || redact(prefix + name) !== prefix + name) throw Error('name')
  if (prefix.length + name.length > 64 || summary.length > importLimits.description ||
    content.length > importLimits.body) throw Error('tooLong')
  const description = redact(summary)
  const body = redact(content)
  if (description.length > importLimits.description || body.length > importLimits.body ||
    Buffer.byteLength(skillMarkdown({ name: prefix + name, description, body })) > importLimits.bytes) throw Error('tooLong')
  return { name, description, body }
}

// Resource requests always use portable slash-separated paths, even on
// Windows. Omit local credentials, caches and hidden configuration.
export function resourcePath(path: string) {
  if (typeof path !== 'string' || !path || Buffer.byteLength(path) > 1024 || redact(path) !== path) return false
  const parts = path.split('/')
  return parts.length <= 32 && parts.every((part, i) => {
    const key = part.normalize('NFKC').toLowerCase()
    return !!key && Buffer.byteLength(part) <= 255 && !/^[. ]|[. ]$|[\\/<>:"|?*\p{Cc}\p{Cf}\p{Cs}]/u.test(key) &&
      !/^(?:con|aux|nul|prn|conin\$|conout\$|clock\$|com\d|lpt\d) *(?:\.|$)/.test(key) &&
      !/^(?:node_modules|__pycache__)$|\.pyc$/.test(key) && (i > 0 || key !== 'skill.md') &&
      !/^(?:id_rsa|id_dsa|id_ecdsa|id_ed25519|credentials?|secrets?|tokens?|passwords?|env)(?:[._-]|$)|\.(?:key|pem|p12|pfx)$/.test(key)
  })
}

async function hasResources(folder: string, signal?: AbortSignal) {
  // Nothing beside the Markdown file is opened or copied.
  let remaining = 512
  for await (const entry of await opendir(folder)) {
    signal?.throwIfAborted()
    if (--remaining < 0) break
    if ((entry.isDirectory() || entry.isFile()) && resourcePath(entry.name)) return true
  }
  return false
}

// DSH also has single Markdown files immediately inside its own skills root.
// An in-root alias is fine, but never open a file through a redirected root.
export async function readLocalSkillFile(root: string, file: string, signal?: AbortSignal, picked = false) {
  signal?.throwIfAborted()
  try {
    if (!isAbsolute(root) || !isAbsolute(file) || !inside(root, file) ||
      await realpath(root) !== resolve(root)) throw Error('unavailable')
    const path = await realpath(file)
    const single = !picked && dirname(file) === root && file.endsWith('.md')
    const folder = dirname(path)
    if (!inside(root, path)) throw Error('unavailable')
    if (single) {
      if (path !== file) throw Error('unavailable')
    } else {
      if (basename(file) !== 'SKILL.md' || basename(path) !== 'SKILL.md' ||
        await realpath(dirname(file)) !== folder) throw Error('unavailable')
      if (picked ? folder !== root : dirname(folder) !== dirname(dirname(file)) || basename(folder).startsWith('.'))
        throw Error('unavailable')
    }
    const before = await lstat(path)
    if (!before.isFile() || before.nlink !== 1) throw Error('unavailable')
    signal?.throwIfAborted()
    const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
    try {
      const stat = await handle.stat()
      if (!stat.isFile() || stat.nlink !== 1 || stat.ino !== before.ino || stat.dev !== before.dev ||
        await realpath(file) !== path) throw Error('unavailable')
      if (stat.size > importLimits.bytes) throw Error('tooLong')
      const resources = !single && await hasResources(folder, signal)
      // A bounded descriptor read also covers a file growing after stat().
      const buffer = Buffer.alloc(stat.size + 1)
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0)
      const after = await handle.stat()
      signal?.throwIfAborted()
      if (bytesRead !== stat.size || after.nlink !== 1 || after.ctimeMs !== stat.ctimeMs ||
        await realpath(file) !== path) throw Error('unavailable')
      try {
        const raw = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(buffer.subarray(0, bytesRead))
        return { raw, resources, ...(!single && { link: { root, file: path } }) }
      } catch { throw Error('format') }
    } finally { await handle.close() }
  } catch (error) {
    signal?.throwIfAborted()
    if (error instanceof Error && ['format', 'tooLong'].includes(error.message)) throw error
    throw Error('unavailable')
  }
}

type Location = { root: string; file: string; source: LocalSkill['source']; path: string; name: string }

export async function scanSkillFile({ root, file, source, path, name }: Location, signal?: AbortSignal, picked = false) {
  let link: SkillLink | undefined
  let raw = '', resources = false
  let fields = { name: redact(name), description: '', body: '' }
  let issue: LocalSkill['issue']
  try {
    const read = await readLocalSkillFile(root, file, signal, picked)
    raw = read.raw
    resources = read.resources
    fields = parseLocalSkill(raw)
    if (source === 'dsh' && fields.name !== name.replace(/^cobot-learned-/, '')) return
    link = read.link
  } catch (error) {
    signal?.throwIfAborted()
    if (!(error instanceof Error) || !['format', 'name', 'tooLong'].includes(error.message)) return
    issue = error.message as LocalSkill['issue']
  }
  const id = digest(JSON.stringify([source, path, link?.file ?? file, raw, resources, issue]))
  const item: LocalSkill = { id, ...fields, source, path, resources, ...(issue && { issue }) }
  // Filesystem authority stays on the host even if a summary is serialized.
  if (link) Object.defineProperty(item, 'link', { value: link })
  return item
}

export async function pickSkillDirectory(folder: string): Promise<LocalSkill> {
  if (typeof folder !== 'string' || !isAbsolute(folder) || /[\p{Cc}\p{Cf}]/u.test(folder)) throw Error('unavailable')
  // The native chooser can return an alias of a parent directory. The
  // selected folder itself and its SKILL.md must still be real entries.
  const name = basename(resolve(folder))
  if (!name) throw Error('unavailable')
  const root = join(await realpath(dirname(resolve(folder))).catch(() => { throw Error('unavailable') }), name)
  const item = await scanSkillFile({ root, file: join(root, 'SKILL.md'), source: 'project', name,
    path: redact(name + '/SKILL.md') }, undefined, true)
  if (!item) throw Error('unavailable')
  return item
}

type ScanOptions = { home: string; project?: string; signal?: AbortSignal }

export async function scanLocalSkills({ home, project, signal }: ScanOptions) {
  const items: LocalSkill[] = []
  const seen = new Map<string, { item: LocalSkill; root: string }>()
  let remaining = 1024
  let truncated = false
  signal?.throwIfAborted()

  async function scan(root: string, label: string, source: LocalSkill['source'], group = '') {
    const folder = join(root, group)
    if (await realpath(folder) !== folder) return
    const entries = []
    for await (const entry of await opendir(folder)) {
      signal?.throwIfAborted()
      if (--remaining < 0) { truncated = true; break }
      if ((entry.isDirectory() || entry.isSymbolicLink()) && !/[\\\p{Cc}\p{Cf}]/u.test(entry.name)) entries.push(entry)
    }
    // Prefer the original directory over aliases and keep the picker stable.
    entries.sort((a, b) => Number(a.isSymbolicLink()) - Number(b.isSymbolicLink()) || a.name.localeCompare(b.name))
    for (const entry of entries) {
      signal?.throwIfAborted()
      if (items.length >= 200) { truncated = true; return }
      const name = entry.name
      if (name.startsWith('.')) {
        if (!group && source === 'codex' && name === '.system' && entry.isDirectory()) {
          try { await scan(root, label + '/.system', source, name) }
          catch { signal?.throwIfAborted() }
        }
        continue
      }
      const file = join(folder, name, 'SKILL.md')
      const path = redact(label + '/' + name + '/SKILL.md')
      const item = await scanSkillFile({ root, file, source, path, name }, signal)
      if (!item) continue
      const key = item.link?.file ?? item.id
      const previous = seen.get(key)
      if (previous) {
        if (previous.root !== root) (previous.item.aliases ??= []).push({ source, path })
        continue
      }
      seen.set(key, { item, root })
      items.push(item)
    }
  }

  for (const base of [home, project]) {
    if (!base || !isAbsolute(base) || truncated) continue
    const user = base === home
    const root = await realpath(base).catch(() => undefined)
    if (!root) continue
    for (const name of ['agents', 'claude', 'codex', 'codex-cli'] as const) {
      if (truncated || (!user && name === 'codex-cli')) break
      const dir = '.' + name + '/skills'
      try {
        await scan(join(root, dir), (user ? '~/' : '') + dir, user ? name === 'codex-cli' ? 'codex' : name : 'project')
      } catch { signal?.throwIfAborted() } // Missing or inaccessible roots are normal.
    }
  }
  signal?.throwIfAborted()
  return { items, truncated }
}
