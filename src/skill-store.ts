import { randomUUID } from 'node:crypto'
import { lstatSync, rmdirSync, unlinkSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { revokeCrewSkill } from './cobot-crew-store.ts'
import { digest } from './domain.ts'
import { overlaps, type Source } from './files.ts'
import { skillText } from './learned-skills.ts'
import { importLimits, skillMarkdown as markdown } from './local-skills.ts'
import { redact } from './redact.ts'
import type { ProjectMemory } from './service.ts'
import { linkedSkillLabel, listLinkedResources, readLinkedResource, readLinkedSkill, type SkillLink } from './skill-links.ts'
import { checkFile, directory, readText, writeText } from './state.ts'

export type SkillText = { name: string; description: string; body: string }
export type SkillRevision = SkillText & { time: number; sources: Source[]; automatic?: boolean; external?: true }
type Mode = 'auto' | 'manual' | 'off'
type Origin = 'installed' | 'created' | 'learned'
export type SkillItem = {
  id: string
  name: string
  origin: Origin
  version: string
  mode: Mode
  active?: SkillRevision
  draft?: SkillRevision
  linked?: true
  sourcePath?: string
  unavailable?: true
  canPromote?: boolean
  history: SkillRevision[]
  uses: number
  lastUsed?: number
}

type Revision = { id: string; hash: string; time: number; sources: Source[]; automatic?: boolean }
type Seed = Source & { steps?: string; purpose?: string }
type RecordData = {
  id?: string
  origin?: Origin
  link?: SkillLink
  version: string
  mode: Mode
  seeds?: Seed[]
  active?: Revision
  draft?: Revision
  history: Revision[]
  uses: number
  lastUsed?: number
}
type Row = { scope: string; name: string; data: string }
const initial = (origin: Origin = 'learned'): RecordData => ({ version: '', origin, mode: 'auto', history: [], uses: 0 })
// Older profiles predate installation. Owner-created revisions have no chat sources.
const originOf = (row: RecordData): Origin => row.origin ??
  ((row.history.at(-1) ?? row.active ?? row.draft)?.sources?.length === 0 ? 'created' : 'learned')
const validName = (name: unknown): name is string => typeof name === 'string' && name.length <= 64 &&
  /^cobot-learned-[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name) && redact(name) === name
const validMode = (mode: unknown): mode is Mode => mode === 'auto' || mode === 'manual' || mode === 'off'
const task = (s: Source) => s.taskId ? 'task:' + s.taskId : 'session:' + s.sessionId

// Keep the order, command arguments and checks. List formatting and line
// wrapping can vary between extractions. Never store the prose in SQLite.
function fingerprint(value: SkillText) {
  const normalized = (s: string) => s.normalize('NFKC').trim().replace(/\s+/gu, ' ')
  return {
    steps: digest(normalized(value.body.replace(/^[ \t]*(?:[-*+] |\d+[.)] )/gm, ''))),
    purpose: digest(normalized(value.description)),
  }
}

function text(name: string, description: unknown, body: unknown, origin: Origin = 'learned'): SkillText {
  const limits = origin === 'installed' ? importLimits : { description: 512, body: 8000 }
  if (!validName(name) || typeof description !== 'string' || typeof body !== 'string' ||
    description.length > limits.description || body.length > limits.body) throw Error('invalid_input')
  const summary = redact(description.trim())
  const content = redact(body.trim().replace(/\r\n?/g, '\n'))
  if (!summary || summary.length > limits.description || /[\0-\x1f\x7f]/.test(summary) || !content ||
    content.length > limits.body || content.includes('\0')) throw Error('invalid_input')
  const value = { name, description: summary, body: content }
  if (origin === 'installed' && Buffer.byteLength(markdown(value)) > importLimits.bytes) throw Error('invalid_input')
  return value
}

function parse(name: string, raw: string, revision: Revision, origin: Origin): SkillRevision {
  if (origin === 'installed' && Buffer.byteLength(raw) > importLimits.bytes) throw Error('invalid_skill')
  const match = /^---\r?\nname: (.+)\r?\ndescription: (.+)\r?\n---\r?\n/.exec(raw)
  if (!match || match[1] !== name) throw Error('invalid_skill')
  const description = match[2].startsWith('"') ? JSON.parse(match[2]) : match[2]
  return { ...text(name, description, raw.slice(match[0].length).trim(), origin),
    sources: revision.sources, time: revision.time, automatic: revision.automatic }
}

// Only the user's original SKILL.md or a managed Markdown file holds the
// instructions. The profile ledger holds provenance and local references.
export class SkillStore {
  private memory: ProjectMemory
  changed?: () => void

  constructor(memory: ProjectMemory) {
    this.memory = memory
    memory.state.db.exec(`CREATE TABLE IF NOT EXISTS learned_skills (
      scope TEXT, name TEXT, data TEXT NOT NULL, PRIMARY KEY(scope, name))`)
  }

  private rows(scope?: string) {
    const db = this.memory.state.db
    return (scope === undefined ? db.prepare('SELECT * FROM learned_skills').all()
      : db.prepare('SELECT * FROM learned_skills WHERE scope=? ORDER BY name').all(scope)) as Row[]
  }

  private load(scope: string, name: string): RecordData | undefined {
    const row = this.memory.state.db.prepare('SELECT data FROM learned_skills WHERE scope=? AND name=?').get(scope, name)
    if (row) return JSON.parse(String(row.data))
  }

  hasApproval(name: string) {
    return !!this.memory.state.db.prepare(
      "SELECT 1 FROM learned_skills WHERE name=? AND json_extract(data, '$.active') IS NOT NULL LIMIT 1"
    ).get(name)
  }

  private save(scope: string, name: string, data: RecordData) {
    const db = this.memory.state.db
    // Removal, dismissal of an external edit and source erasure can all
    // retire an approval. A pending replacement may still occupy this name.
    if (!data.active) {
      const previous = this.load(scope, name)
      if (previous?.active) revokeCrewSkill(this.memory.state, previous.id ?? previous.active.id)
    }
    if (!data.active && !data.draft) {
      // History is only reachable through a current item. Don't leave
      // orphaned copies after a dismissal or erasure.
      for (const r of data.history) this.remove(scope, name, r.id)
      if (!data.seeds?.length) {
        db.prepare('DELETE FROM learned_skills WHERE scope=? AND name=?').run(scope, name)
        return
      }
      data = { ...initial(), seeds: data.seeds }
    }
    data.version = randomUUID()
    db.prepare('INSERT OR REPLACE INTO learned_skills VALUES (?,?,?)').run(scope, name, JSON.stringify(data))
  }

  private path(scope: string, name: string, slot: string, create = false) {
    if (!validName(name) || !/^[a-zA-Z0-9_-]+$/.test(scope)) throw Error('invalid_input')
    const parts = scope === 'global' ? [scope] : ['projects', scope]
    if (slot !== 'active' && slot !== 'draft' && !/^[a-f0-9-]{36}$/.test(slot)) throw Error('invalid_input')
    parts.push(slot === 'active' ? 'skills' : slot === 'draft' ? 'skill-drafts' : 'skill-history', name)
    let dir = this.memory.state.directory
    if (create) dir = directory(dir, ...parts)
    else for (const part of parts) {
      dir = join(dir, part)
      const stat = lstatSync(dir, { throwIfNoEntry: false })
      if (stat && !stat.isDirectory()) throw Error('unsafe_directory')
    }
    return join(dir, slot === 'active' || slot === 'draft' ? 'SKILL.md' : slot + '.md')
  }

  private remove(scope: string, name: string, slot: string) {
    const file = this.path(scope, name, slot)
    if (readText(file) === undefined) return
    unlinkSync(file)
    try { rmdirSync(dirname(file)) } catch { /* Keep unrelated files and other history revisions. */ }
  }

  private write(scope: string, value: SkillText, slot: 'active' | 'draft', sources: Source[], automatic = false) {
    const raw = markdown(value)
    writeText(this.path(scope, value.name, slot, true), raw)
    return { id: randomUUID(), time: Date.now(), sources, hash: digest(raw), ...(automatic && { automatic }) }
  }

  // Cache ledgers only inside the synchronous read transaction. A personal
  // skill promoted from a project still depends on that project's permissions.
  private access(scope: string, allowed: (s: Source) => boolean) {
    const m = this.memory
    const ranges = new Map<string, ReturnType<typeof m.files.observedRanges>>()
    return (s: Source) => {
      if (scope !== 'global' && s.project !== scope || !allowed(s)) return false
      for (const id of new Set(['global', s.project ?? scope])) {
        if (!ranges.has(id)) ranges.set(id, m.active(id) ? m.files.observedRanges(id) : null)
        const mask = ranges.get(id)
        if (!mask || mask.some(r => overlaps(r, s))) return false
      }
      return true
    }
  }

  private writable(sources: Source[]) {
    const m = this.memory
    return m.writable() && sources.every(s => m.writable(m.ctx.agents.get(s.sessionId)?.session))
  }

  private linked(name: string, link: SkillLink, revision: string) {
    const source = readLinkedSkill(link)
    const value = skillText(source)
    if (value.name !== name) throw Error('unavailable')
    return { directory: source.directory, value, version: digest(JSON.stringify([revision, value])) }
  }

  private item(name: string, scope: string, data: RecordData, allowed: (s: Source) => boolean, activeOnly = false):
    SkillItem | undefined {
    const { mode, uses, lastUsed } = data
    const origin = originOf(data)
    if (data.link) {
      if (!data.active || !data.active.sources.every(allowed)) return
      const base = { id: data.active.id, name, origin, mode, uses, lastUsed, linked: true as const, history: [] }
      try {
        const { value, version } = this.linked(name, data.link, data.version)
        return { ...base, version, active: { ...value, time: data.active.time, sources: [] } }
      } catch {
        // A missing or renamed source can still be unlinked by its owner.
        if (activeOnly) return
        return { ...base, version: digest(data.version + ':unavailable'), unavailable: true }
      }
    }
    const read = (slot: string, r: Revision) => {
      if (!r.sources.every(allowed)) throw Error('access_changed')
      const raw = readText(this.path(scope, name, slot))
      if (!raw) throw Error('unavailable')
      // Model proposals retain the normal limits even for an installed skill.
      return { hash: digest(raw), value: parse(name, raw, r, slot === 'draft' ? 'learned' : origin) }
    }
    const current = data.active && read('active', data.active)
    // External edits never inherit the old approval. An edited file may be
    // reviewed again but is not discoverable as an active skill.
    const active = current && current.hash === data.active?.hash ? current.value : undefined
    if (activeOnly && !active) return
    let pending
    if (!activeOnly && data.draft) {
      // Unavailable proposal sources must not prevent disabling the approved version.
      try { pending = read('draft', data.draft) } catch { if (!active) return }
    }
    const draft = pending?.value ?? (!active && current ? { ...current.value, external: true as const } : undefined)
    if (!active && !draft) return
    const history: SkillRevision[] = []
    const versions: string[] = []
    if (!activeOnly) for (const r of data.history) {
      // A damaged or inaccessible old version must not hide the current
      // approval. Include the visible ordering in the owner's review token.
      try {
        const saved = read(r.id, r)
        if (saved.hash !== r.hash) continue
        history.push(saved.value)
        versions.push(r.id)
      } catch { continue }
    }
    const version = digest(JSON.stringify([data.version, current?.hash, pending?.hash, versions]))
    const canPromote = !!pending && !data.active && scope !== 'global'
    const id = data.id ?? data.active?.id ?? data.draft!.id
    return { id, name, origin, version, mode, active, draft, canPromote, history, uses, lastUsed }
  }

  list(scope: string, activeOnly = false, detail?: { name: string; cwd?: string }): SkillItem[] {
    const m = this.memory
    return m.readMemory(check => {
      if (!m.active(scope)) return []
      const allowed = this.access(scope, check)
      return this.rows(scope).flatMap(row => {
        try {
          const data: RecordData = JSON.parse(row.data)
          const item = this.item(row.name, scope, data, allowed, activeOnly)
          // Only the private desktop detail view needs a display location.
          // Keep it useful even if the original file has gone missing.
          if (item && data.link && !activeOnly && detail?.name === row.name)
            item.sourcePath = linkedSkillLabel(data.link, detail.cwd)
          return item ? [item] : []
        } catch { return [] } // A missing, modified or unavailable record cannot grant access.
      })
    })
  }

  // Only the host's fresh discovery results can supply a source descriptor.
  // Never accept a source path through the ordinary editor or import RPC.
  link(scope: string, link: SkillLink, expected: SkillText) {
    const m = this.memory
    const { name } = skillText(expected)
    if (!validName(name)) throw Error('invalid_input')
    m.readMemory(() => {
      if (!m.active(scope)) throw Error('unavailable')
      if (!m.writable()) throw Error('read_only')
      const row = this.load(scope, name)
      if (row?.active || row?.draft || lstatSync(this.path(scope, name, 'active'), { throwIfNoEntry: false }))
        throw Error('conflict')
      const descriptor = { root: link.root, file: link.file }
      const source = readLinkedSkill(descriptor)
      if (source.name !== expected.name || source.description !== expected.description || source.body !== expected.body)
        throw Error('conflict')
      const active = { id: randomUUID(), time: Date.now(), sources: [], hash: digest(markdown(skillText(source))) }
      this.save(scope, name, { ...initial('installed'), active, link: descriptor })
    })
    this.changed?.()
  }

  private resource<T>(scope: string, name: string, version: string, read: (link: SkillLink, directory: string) => T) {
    const m = this.memory
    return m.readMemory(check => {
      if (!m.active(scope)) throw Error('unavailable')
      const row = this.load(scope, name)
      if (!row?.active || row.mode === 'off' || !row.active.sources.every(this.access(scope, check))) throw Error('unavailable')
      if (!row.link) return
      const current = this.linked(name, row.link, row.version)
      if (current.version !== version) throw Error('unavailable')
      return read(row.link, current.directory)
    })
  }

  resourceDirectory(scope: string, name: string, version: string) {
    return this.resource(scope, name, version, (_, directory) => directory)
  }

  // Catalog lookups never enumerate a linked skill's resource tree.
  resources(scope: string, name: string, version: string) {
    return this.resource(scope, name, version, listLinkedResources) ?? []
  }

  readResource(scope: string, name: string, version: string, path: string, offset?: number) {
    const result = this.resource(scope, name, version, link => readLinkedResource(link, path, offset))
    if (!result) throw Error('unavailable')
    return result
  }

  // Only pending automatic revisions can generate a CoBot notification. Its
  // identity survives mode changes and retries, unlike an owner's edit token.
  suggestions() {
    const m = this.memory
    return m.readMemory(check => {
      if (!m.settings().skillsEnabled) return []
      const rows = m.state.db.prepare(`SELECT * FROM learned_skills
        WHERE json_valid(data) AND json_extract(data, '$.draft.automatic') = 1 ORDER BY scope, name`).all() as Row[]
      const access = new Map<string, (s: Source) => boolean>()
      return rows.flatMap(({ scope, name, data }) => {
        try {
          const row: RecordData = JSON.parse(data)
          if (!row.draft || scope === 'global' || row.mode === 'off' || !m.active(scope)) return []
          if (!access.has(scope)) access.set(scope, this.access(scope, check))
          const item = this.item(name, scope, row, access.get(scope)!)
          if (!item?.draft?.automatic || item.draft.external || digest(markdown(item.draft)) !== row.draft.hash) return []
          return [{ id: row.draft.id, scope, name, version: item.version, update: !!item.active,
            description: item.draft.description }]
        } catch { return [] }
      })
    })
  }

  names(scope: string, provider?: string): string[] {
    const m = this.memory
    return m.readMemory(check => {
      if (!m.settings().skillsEnabled || !m.active(scope)) return []
      const allowed = this.access(scope, check)
      const candidates = []
      for (const { name, data } of this.rows(scope)) {
        let row: RecordData
        try { row = JSON.parse(data) } catch { continue }
        if (row.mode === 'off') continue
        const visible = (s: Source) => (!provider || s.provider === provider) && allowed(s)
        const times = (row.seeds ?? []).filter(visible).map(s => s.time)
        for (const rev of [row.draft, row.active])
          if (rev?.sources.length && rev.sources.every(visible)) times.push(rev.time)
        if (times.length) candidates.push({ name, time: Math.max(...times) })
      }
      let budget = 640
      const names = []
      for (const { name } of candidates.sort((a, b) => b.time - a.time)) {
        budget -= name.length + 3
        if (budget < 0) break
        names.push(name)
      }
      return names
    })
  }

  propose(scope: string, input: SkillText, source: Source, automatic: boolean) {
    const m = this.memory
    const value = text(input.name, input.description, input.body)
    let { name } = value
    const saved = m.readMemory(check => {
      if (!m.settings().skillsEnabled || !m.active(scope)) return false
      if (scope !== 'global' && source.project && source.project !== scope) throw Error('access_changed')
      if (!source.project && scope !== 'global') source = { ...source, project: scope }
      if (!this.writable([source])) throw Error('read_only')
      // Creating a draft may be the first write in a newly bound project.
      if (source.project) m.files.ranges(source.project)
      const allowed = this.access(scope, check)
      if (!allowed(source)) throw Error('access_changed')
      let row = this.load(scope, name) ?? initial()
      if (row.link) {
        if (automatic) return false
        throw Error('conflict')
      }
      if (automatic && (row.draft || row.mode === 'off')) return false
      if (row.draft) throw Error('conflict')
      if (row.active) {
        const current = this.item(name, scope, row, allowed)
        if (!current?.active) throw Error('conflict')
        if (automatic && row.active.hash === digest(markdown(value))) return false
      }
      const sources = [source]
      if (automatic) {
        if ([row.active, ...row.history].some(r => r?.sources.some(s => task(s) === task(source)))) return false
        const signature = fingerprint(value)
        const visible = (s: Seed) => s.provider === source.provider && allowed(s)
        // Exact steps can match across slugs. Only accept reworded steps
        // under the same name when the stated purpose also agrees.
        let seed = row.seeds?.find(s => s.steps === signature.steps && visible(s))
        if (!seed && !row.active) {
          for (const other of this.rows(scope)) {
            if (other.name === name) continue
            let candidate: RecordData
            try { candidate = JSON.parse(other.data) } catch { continue }
            if (candidate.draft || candidate.active || candidate.mode === 'off') continue
            seed = candidate.seeds?.find(s => s.steps === signature.steps && visible(s))
            if (!seed) continue
            name = other.name
            value.name = name
            row = candidate
            break
          }
        }
        seed ??= row.seeds?.find(s => s.purpose === signature.purpose && visible(s))
        if (!seed) {
          // Legacy or inaccessible observations cannot corroborate a new one.
          // Retries of one task replace its observation, never count twice.
          row.seeds = (row.seeds ?? []).filter(s => s.provider !== source.provider ||
            (s.steps && task(s) !== task(source) && allowed(s)))
          row.seeds.push({ ...source, ...signature })
          this.save(scope, name, row)
          return false
        }
        if (task(seed) === task(source)) return false
        const { steps, purpose, ...first } = seed
        sources.unshift(first)
      }
      delete row.seeds
      row.draft = this.write(scope, value, 'draft', sources, automatic)
      this.save(scope, name, row)
      return true
    })
    if (saved) this.changed?.()
  }

  // A malformed import must fail before the first save creates project metadata.
  validate(input: Record<string, unknown>) {
    const { op, mode, personal } = input
    if (op === 'link' || input.link !== undefined || input.root !== undefined || input.file !== undefined)
      throw Error('invalid_input')
    const create = op === 'create' || op === 'install'
    const name = create ? skillText(input).name : input.name
    if (!validName(name) || (mode !== undefined && !validMode(mode)) ||
      (personal !== undefined && typeof personal !== 'boolean')) throw Error('invalid_input')
    return { op, name, mode, personal,
      create: create ? text(name, input.description, input.body, op === 'install' ? 'installed' : 'created') : undefined }
  }

  change(scope: string, input: Record<string, unknown>) {
    const m = this.memory
    const { op, name, mode, personal, create } = this.validate(input)
    m.readMemory(check => {
      if (!m.active(scope)) throw Error('unavailable')
      const row = this.load(scope, name)
      if (create) {
        if (!m.writable()) throw Error('read_only')
        if (row?.active || row?.draft || lstatSync(this.path(scope, name, 'active'), { throwIfNoEntry: false }))
          throw Error('conflict')
        // Saving from the owner editor is explicit approval, with no originating chat.
        const active = this.write(scope, create, 'active', [])
        this.save(scope, name, { ...initial(op === 'install' ? 'installed' : 'created'), mode: mode ?? 'auto', active })
        return
      }
      if (!row) throw Error('unavailable')
      const allowed = this.access(scope, check)
      const item = this.item(name, scope, row, allowed)
      if (!item || item.version !== input.version) throw Error('conflict')
      row.origin = item.origin
      // Ignoring an update leaves the current approval and its history untouched.
      const affected = op === 'mode' ? [row.active] :
        op === 'dismiss' && row.active && item.draft && !item.draft.external ? [row.draft] :
        [row.active, row.draft, ...row.history]
      const sources = affected.flatMap(r => r?.sources ?? [])
      if (!sources.every(allowed)) throw Error('access_changed')
      if (!this.writable(sources)) throw Error('read_only')
      if (row.link) {
        // Never edit, archive or unlink anything in the source directory.
        if (op === 'remove') this.save(scope, name, initial())
        else if (op === 'mode' && validMode(mode)) this.save(scope, name, { ...row, mode })
        else throw Error('invalid_input')
        return
      }
      if (op === 'remove') {
        // Review can omit damaged history. Check every path before deleting
        // anything, then recheck each file on removal, active copy last.
        const slots = row.history.map(r => r.id)
        if (row.draft) slots.push('draft')
        if (row.active) slots.push('active')
        for (const slot of slots) checkFile(this.path(scope, name, slot))
        this.save(scope, name, initial())
        for (const slot of slots) this.remove(scope, name, slot)
        return
      }
      if (op === 'dismiss' && item.draft) {
        if (row.draft && !item.draft.external) {
          this.remove(scope, name, 'draft')
          delete row.draft
        } else {
          this.remove(scope, name, 'active')
          delete row.active
        }
      } else if (op === 'mode' && validMode(mode) && item.active) {
        row.mode = mode
      } else if (op === 'approve' || op === 'restore') {
        const restore = op === 'restore'
        const value = restore ? typeof input.index === 'number' && item.history[input.index] : item.draft ?? item.active
        if (!value) throw Error('invalid_input')
        const next = restore ? value : text(name, input.description ?? value.description, input.body ?? value.body, item.origin)
        if (personal) {
          if (restore || !item.canPromote) throw Error('invalid_input')
          if (this.load('global', name)) throw Error('conflict')
          const promoted = initial()
          promoted.mode = mode ?? row.mode
          promoted.active = this.write('global', next, 'active', value.sources)
          this.save('global', name, promoted)
        } else {
          // Bot selections follow edits but never a new skill reusing a deleted name.
          if (row.active) row.id ??= row.active.id
          if (item.active && row.active) {
            const raw = readText(this.path(scope, name, 'active'))
            if (!raw || digest(raw) !== row.active.hash) throw Error('conflict')
            writeText(this.path(scope, name, row.active.id, true), raw)
            row.history.unshift(row.active)
          }
          row.active = this.write(scope, next, 'active', value.sources)
          row.mode = mode ?? row.mode
          while (row.history.length > 5) this.remove(scope, name, row.history.pop()!.id)
        }
        if (!restore && item.draft && !item.draft.external && row.draft) {
          this.remove(scope, name, 'draft')
          delete row.draft
        }
      } else throw Error('invalid_input')
      this.save(scope, name, row)
    })
    this.changed?.()
  }

  used(scope: string, name: string) {
    const m = this.memory
    m.readMemory(check => {
      if (!m.writable() || !m.active(scope)) return
      const row = this.load(scope, name)
      if (!row?.active || row.mode === 'off' || !this.writable(row.active.sources)) return
      if (!this.item(name, scope, row, this.access(scope, check), true)?.active) return
      row.uses++
      row.lastUsed = Date.now()
      // Invocations don't invalidate an owner's in-progress review.
      m.state.db.prepare('UPDATE learned_skills SET data=? WHERE scope=? AND name=?').run(JSON.stringify(row), scope, name)
    })
  }

  private purgeRow({ scope, name, data }: Row, forgotten: (s: Source) => boolean) {
    const row: RecordData = JSON.parse(data)
    let dirty = false
    if (row.seeds) {
      const remaining = row.seeds.filter(s => !forgotten(s))
      dirty = remaining.length !== row.seeds.length
      row.seeds = remaining
    }
    const retire = (r: Revision, slot: string) => {
      if (!r.sources.some(forgotten) || !this.writable(r.sources) ||
        !r.sources.every(s => this.memory.sourceAllowed(s))) return false
      this.remove(scope, name, slot)
      dirty = true
      return true
    }
    if (row.active && retire(row.active, 'active')) {
      delete row.active
      delete row.id
    }
    if (row.draft && retire(row.draft, 'draft')) delete row.draft
    row.history = row.history.filter(r => !retire(r, r.id))
    if (dirty) this.save(scope, name, row)
    return dirty
  }

  // Read paths apply the masks immediately. A locked file or invalid path
  // should delay only its own cleanup, never the main erasure queue.
  purge() {
    const m = this.memory
    try {
      if (!m.writable()) return
      const changed = m.state.write(() => {
        let any = false
        const ranges = new Map<string, ReturnType<ProjectMemory['ranges']>>()
        const forgotten = (s: Source) => {
          const id = s.project ?? 'global'
          if (!ranges.has(id)) ranges.set(id, m.ranges(id))
          return ranges.get(id)!.some(r => overlaps(r, s))
        }
        for (const row of this.rows()) {
          try {
            if (this.purgeRow(row, forgotten)) any = true
          } catch (error) {
            m.warn(error, row.scope, 'skill_cleanup')
          }
        }
        return any
      })
      if (changed) this.changed?.()
    } catch (error) {
      m.warn(error, 'global', 'skill_cleanup')
    }
  }
}
