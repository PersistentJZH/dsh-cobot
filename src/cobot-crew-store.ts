import { randomUUID } from 'node:crypto'
import { lstatSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { setDispatchPolicy } from './cobot-dispatch-policy.ts'
import { check, field } from './cobot-ledger.ts'
import type { ImageBlock } from './cobot-images.ts'
import type { ModelRoute } from './model.ts'
import { digest } from './domain.ts'
import { petOptions } from './pet-options.ts'
import { redact } from './redact.ts'
import { directory, readText, type State, writeText } from './state.ts'

type CrewMetadata = { tags?: string[]; pinned?: boolean }
export type CrewBot = CrewMetadata & {
  id: string
  name: string
  role: string
  instructions: string
  avatar: number
  petMuted?: true
  model?: ModelRoute
  access: 'chat' | 'work'
  workspaceIds?: string[]
}
export type CrewGroup = CrewMetadata & {
  id: string
  name: string
  goal: string
  members: string[]
}
export type CrewMessage = {
  id: number
  room: string
  sender: string
  text: string
  at: number
  taskId?: string
  referenceTaskId?: string
  referenceSessionId?: string
  replyTo?: number
  imageCount?: number
}

const reserved = ['all', 'everyone', '全员', '所有人', 'cobot', 'user', 'owner', 'former member']
const key = (name: string) => name.normalize('NFKC').toLowerCase().trim().replace(/\s+/gu, ' ')
const badName = /[@＠\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u
export const roomId = /^[a-f0-9-]{36}$/
export const noteLimit = 8000

// The same owner message may drive several speakers, retries and a later receipt.
export const crewUsageRun = (room: string, message: number | string) => 'crew:' + room + ':' + message

// The main assistant's grants live in preferences. Sub-bots own their grants.
// Callers still check host availability and access for every workspace.
export function botAllows(bot: CrewBot, workspaceId: string): boolean {
  return bot.access === 'work' && Array.isArray(bot.workspaceIds) && bot.workspaceIds.includes(workspaceId)
}

// A delegated task can outlive the chat that issued it. Re-read the current
// grant rather than trusting a cached speaker, the task room or a client ID.
export function botWorkspaces(state: State, botId: string): string[] {
  const row = state.db.prepare("SELECT data FROM cobot_crew_rooms WHERE kind='bot' AND id=?").get(botId)
  if (!row) return []
  const bot: CrewBot = JSON.parse(String(row.data))
  return bot.access === 'work' && Array.isArray(bot.workspaceIds) ? bot.workspaceIds : []
}

function saveSkillIds(state: State, key: string, ids: string[]) {
  state.set(key, ids.length || key === 'crewSkills:cobot' ? ids : undefined)
}

// The skill ledger calls this inside its write transaction. Read saved grants
// directly so a temporarily unavailable workspace cannot hide a Bot's choice.
export function revokeCrewSkill(state: State, id: string) {
  const rows = state.db.prepare("SELECT key, value FROM settings WHERE key GLOB 'crewSkills:*' AND json_valid(value)").all()
  for (const row of rows) {
    const ids = JSON.parse(String(row.value))
    if (Array.isArray(ids) && ids.includes(id)) saveSkillIds(state, String(row.key), ids.filter(value => value !== id))
  }
}

export function crewModel(value: unknown) {
  if (value == null) return
  const { provider, model, reasoningEffort } = value as Record<string, unknown>
  return { provider: field(provider, 512), model: field(model, 512),
    ...(reasoningEffort !== undefined && { reasoningEffort: field(reasoningEffort) }) }
}

function selectedWorkspaces(value: unknown, availableIds: string[]): string[] {
  check(Array.isArray(value), 'invalid_input')
  const available = new Set(availableIds)
  const ids = [...new Set(value)]
  for (const id of ids) {
    check(field(id) === id, 'invalid_input')
    check(available.has(id), 'workspace_unavailable')
  }
  return ids
}

// Apply only the choices edited in this window. Other grants may have
// changed independently or belong to temporarily unavailable workspaces.
export function changeGrants(current: string[], changes: unknown, available: Set<string>, error = 'invalid_input') {
  check(changes && typeof changes === 'object' && !Array.isArray(changes), 'invalid_input')
  const { add, remove } = changes as Record<string, unknown>
  check(Array.isArray(add) && Array.isArray(remove), 'invalid_input')
  const removed = new Set(remove)
  check(add.every(id => !removed.has(id)), 'invalid_input')
  check([...add, ...remove].every(id => available.has(id)), error)
  return [...new Set([...current.filter(id => !removed.has(id)), ...add])]
}

export function crewTag(value: unknown) {
  check(typeof value === 'string' && !/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(value), 'invalid_input')
  const tag = field(value).normalize('NFKC').trim().replace(/^[#\s]+/u, '').replace(/\s+/gu, ' ')
  check(tag && [...tag].length <= 32 && redact(tag) === tag, 'invalid_input')
  return tag
}

function tags(value: unknown, group: boolean, previous?: string[]) {
  check(Array.isArray(value) && value.length <= 24, 'invalid_input')
  const unique = new Map<string, string>()
  for (const item of value) {
    const tag = crewTag(item)
    if (!unique.has(tag.toLowerCase())) unique.set(tag.toLowerCase(), tag)
  }
  const result = [...unique.values()]
  // Profile edits may carry an unchanged list from before the three-tag limit.
  if (!group && result.length > 3)
    check(previous?.length === result.length && result.every((tag, i) => tag === previous[i]), 'invalid_input')
  return result
}

export function content(value: unknown, max: number) {
  check(typeof value === 'string' && value.length <= max && !/[\0\p{Cs}]/u.test(value), 'invalid_input')
  const clean = redact(value.replace(/\r\n?/g, '\n'))
  check(clean.length <= max, 'invalid_input')
  return clean
}

function positive(n: number, max = Number.MAX_SAFE_INTEGER) {
  check(Number.isSafeInteger(n) && n > 0 && n <= max, 'invalid_input')
  return n
}

function message(row: Record<string, unknown>): CrewMessage {
  return {
    id: Number(row.id), room: String(row.room), sender: String(row.sender), text: String(row.text), at: Number(row.at),
    ...(row.taskId ? { taskId: String(row.taskId) } : {}),
    ...(row.replyTo ? { replyTo: Number(row.replyTo) } : {}),
    ...(row.referenceSessionId ? { referenceSessionId: String(row.referenceSessionId) } : {}),
    ...(row.imageCount ? { imageCount: Number(row.imageCount) } : {}),
  }
}

function fileOperation<T>(work: () => T): T {
  try { return work() } catch { throw Error('unavailable') }
}

// The original CoBot thread stays in DSH. Only separately created DMs and
// groups have a room here. Each room owns one independent Markdown note.
export class CrewStore {
  private readonly state: State
  private get db() { return this.state.db }

  constructor(state: State) {
    this.state = state
    state.db.exec(`
      CREATE TABLE IF NOT EXISTS cobot_crew_rooms (
        id TEXT PRIMARY KEY, kind TEXT NOT NULL, nameKey TEXT UNIQUE NOT NULL, created INTEGER NOT NULL, data TEXT NOT NULL
      );
      UPDATE cobot_crew_rooms SET data=json_remove(data, '$.lead', '$.mode')
        WHERE kind='group' AND (json_type(data, '$.lead') IS NOT NULL OR json_type(data, '$.mode') IS NOT NULL);
      CREATE TABLE IF NOT EXISTS cobot_crew_messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT, room TEXT NOT NULL REFERENCES cobot_crew_rooms(id) ON DELETE CASCADE,
        sender TEXT NOT NULL, text TEXT NOT NULL, at INTEGER NOT NULL, taskId TEXT UNIQUE
      );
      CREATE INDEX IF NOT EXISTS cobot_crew_history ON cobot_crew_messages(room, id);
      CREATE TABLE IF NOT EXISTS cobot_crew_sources (
        message INTEGER PRIMARY KEY REFERENCES cobot_crew_messages(id) ON DELETE CASCADE, origins TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS cobot_crew_images (
        message INTEGER PRIMARY KEY REFERENCES cobot_crew_messages(id) ON DELETE CASCADE, blocks TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS cobot_crew_replies (
        message INTEGER PRIMARY KEY REFERENCES cobot_crew_messages(id) ON DELETE CASCADE,
        request INTEGER NOT NULL REFERENCES cobot_crew_messages(id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS cobot_crew_by_request ON cobot_crew_replies(request, message);
      CREATE TABLE IF NOT EXISTS cobot_crew_references (
        message INTEGER PRIMARY KEY REFERENCES cobot_crew_messages(id) ON DELETE CASCADE,
        request INTEGER NOT NULL REFERENCES cobot_crew_messages(id) ON DELETE CASCADE, sessionId TEXT
      );
    `)
    if (!state.db.prepare("SELECT 1 FROM pragma_table_info('cobot_crew_references') WHERE name='sessionId'").get())
      state.db.exec('ALTER TABLE cobot_crew_references ADD COLUMN sessionId TEXT')
  }

  private list(kind: 'bot' | 'group') {
    return this.db.prepare('SELECT data FROM cobot_crew_rooms WHERE kind=? ORDER BY rowid').all(kind)
      .map(row => {
        const data = JSON.parse(String(row.data))
        delete data.personalMemory // Obsolete per-bot setting from preview builds.
        return data
      })
  }

  private mainName() {
    const { nickname } = petOptions(this.state)
    const nick = typeof nickname === 'string' ? nickname.trim().replace(/ +/g, ' ') : ''
    const nameKey = key(nick)
    // Changing the pet's name later must not make an existing @mention ambiguous.
    return nick && !badName.test(nick) && !nameKey.includes('@') && !reserved.includes(nameKey) &&
      redact(nick) === nick && !this.db.prepare('SELECT 1 FROM cobot_crew_rooms WHERE nameKey=?').get(nameKey)
      ? nick : 'CoBot'
  }

  name(room: string) {
    const row = this.db.prepare("SELECT json_extract(data,'$.name') AS name FROM cobot_crew_rooms WHERE id=?").get(room)
    return row && String(row.name)
  }

  bots(mainWorkspaces?: string[]): CrewBot[] {
    return [{ id: 'cobot', name: this.mainName(), role: '', instructions: '', avatar: 0, access: 'work',
      ...(mainWorkspaces && { workspaceIds: mainWorkspaces }) }, ...this.list('bot')]
  }

  groups(): CrewGroup[] {
    return this.list('group')
  }

  private room(id: unknown): CrewBot | CrewGroup {
    check(typeof id === 'string' && roomId.test(id), 'invalid_input')
    const row = this.db.prepare('SELECT data FROM cobot_crew_rooms WHERE id=?').get(id)
    check(row)
    return JSON.parse(String(row.data))
  }

  private save<T extends CrewBot | CrewGroup>(input: unknown, kind: 'bot' | 'group',
    build: (data: Record<string, unknown>, id: string, name: string) => T): T {
    check(input && typeof input === 'object' && !Array.isArray(input), 'invalid_input')
    const data = input as Record<string, unknown>
    return this.state.write(() => {
      const old = data.id === undefined ? undefined : this.room(data.id)
      check(!old || ('members' in old) === (kind === 'group'), 'invalid_input')
      const id = old?.id ?? randomUUID()
      const values: Record<string, unknown> = { ...old, ...data }
      const name = field(values.name, 32).replace(/ +/g, ' ')
      const nameKey = key(name)
      check(!badName.test(name) && !nameKey.includes('@') && redact(name) === name, 'invalid_input')
      check(!reserved.includes(nameKey) && nameKey !== key(this.mainName()) &&
        !this.db.prepare('SELECT 1 FROM cobot_crew_rooms WHERE nameKey=? AND id<>?').get(nameKey, id), 'conflict')
      const room = build(values, id, name)
      if (values.tags !== undefined) room.tags = tags(values.tags, kind === 'group', old?.tags)
      if (old?.pinned !== undefined) room.pinned = old.pinned
      this.db.prepare('INSERT INTO cobot_crew_rooms VALUES (?,?,?,?,?) ' +
        'ON CONFLICT(id) DO UPDATE SET nameKey=excluded.nameKey, data=excluded.data')
        .run(id, kind, nameKey, Date.now(), JSON.stringify(room))
      return room
    })
  }

  // Read the latest room in the transaction. A sidebar edit must never
  // overwrite settings, membership, or permissions from another window.
  organize(id: string, action: 'tags' | 'pin', value: unknown) {
    this.state.write(() => {
      const room = this.room(id)
      if (action === 'tags') room.tags = tags(value, 'members' in room, room.tags)
      else {
        check(typeof value === 'boolean', 'invalid_input')
        room.pinned = value
      }
      this.db.prepare('UPDATE cobot_crew_rooms SET data=? WHERE id=?').run(JSON.stringify(room), id)
    })
  }

  migrateWorkspaces(ids?: string[]) {
    this.state.write(() => {
      // A saved bot grant used to be capped by the owner's workspace policy.
      // Apply that policy once, even before the registry is ready. A temporarily
      // missing workspace must not cause a saved grant to be discarded.
      if (!this.state.get('crewIndependentWorkspaces', false)) {
        const { workspaces, excludedWorkspaces } = this.state.get<{
          workspaces?: string[]; excludedWorkspaces?: string[]
        }>('preferences', {})
        const allowed = workspaces && new Set(workspaces)
        const excluded = new Set(excludedWorkspaces)
        const update = this.db.prepare(`UPDATE cobot_crew_rooms
          SET data=json_set(data, '$.workspaceIds', json(?), '$.access', ?) WHERE id=?`)
        const bots: CrewBot[] = this.list('bot')
        for (const bot of bots) {
          if (!Array.isArray(bot.workspaceIds)) continue
          const grants = bot.workspaceIds.filter(id =>
            bot.access === 'work' && (allowed ? allowed.has(id) : !excluded.has(id)))
          if (grants.length !== bot.workspaceIds.length)
            update.run(JSON.stringify(grants), grants.length ? 'work' : 'chat', bot.id)
        }
        this.state.set('crewIndependentWorkspaces', true)
      }

      // Older broad grants need the registry snapshot. Only a missing ID list
      // is pending migration, so a later call can never expand an empty grant.
      if (ids === undefined) return
      const selected = selectedWorkspaces(ids, ids)
      this.db.prepare(`UPDATE cobot_crew_rooms SET data=json_set(data, '$.workspaceIds', json(?), '$.access', ?)
        WHERE kind='bot' AND json_extract(data, '$.access')='work' AND json_type(data, '$.workspaceIds') IS NULL`)
        .run(JSON.stringify(selected), selected.length ? 'work' : 'chat')
    })
  }

  setWorkspaces(id: string, workspaceIds: unknown, availableIds: string[], changes?: unknown) {
    return this.state.write(() => {
      const bot = this.room(id)
      check(!('members' in bot), 'invalid_input')
      const previous = bot.workspaceIds ?? []
      check(changes === undefined || workspaceIds === undefined, 'invalid_input')
      bot.workspaceIds = changes === undefined ? selectedWorkspaces(workspaceIds, availableIds)
        : changeGrants(previous, changes, new Set(availableIds), 'workspace_unavailable')
      bot.access = bot.workspaceIds.length ? 'work' : 'chat'
      this.db.prepare('UPDATE cobot_crew_rooms SET data=? WHERE id=?').run(JSON.stringify(bot), id)
      return previous.some(workspace => !botAllows(bot, workspace))
    })
  }

  // Keep skill choices out of the shared bot directory and profile updates.
  migrateMainSkills(legacy: () => string[]) {
    this.state.write(() => {
      // Snapshot the previous implicit grant exactly once. An empty selection
      // is explicit too, including on profiles created after this migration.
      if (this.state.get('crewSkills:cobot', null) === null) this.setSkills('cobot', legacy())
    })
  }

  skillIds(id: string) {
    return this.state.get<string[]>('crewSkills:' + id, [])
  }

  setSkills(id: string, ids: string[]) {
    saveSkillIds(this.state, 'crewSkills:' + id, ids)
  }

  saveBot(input: unknown, availableIds: string[] = []): CrewBot {
    return this.save(input, 'bot', ({ avatar = 1, workspaceIds = [], role = '', instructions = '', model, petMuted = false }, id, name) => {
      // A profile-only edit keeps the grants most recently saved by any window.
      const changes = input as Record<string, unknown>
      if (changes.workspaceIds !== undefined) workspaceIds = selectedWorkspaces(changes.workspaceIds, availableIds)
      else if (changes.access === 'chat') workspaceIds = []
      check(typeof avatar === 'number' && typeof petMuted === 'boolean' && Array.isArray(workspaceIds), 'invalid_input')
      const access = workspaceIds.length ? 'work' : 'chat'
      check(changes.access === undefined || changes.access === access, 'invalid_input')
      return { id, name, avatar: positive(avatar, 15), access, workspaceIds, role: content(role, 120).trim(),
        instructions: content(instructions, 2400).trim(), ...(model != null && { model: crewModel(model) }),
        ...(petMuted && { petMuted }) }
    })
  }

  saveGroup(input: unknown): CrewGroup {
    return this.save(input, 'group', ({ members, goal = '' }, id, name) => {
      check(Array.isArray(members) && members.length >= 2 && members.length <= 6 &&
        new Set(members).size === members.length, 'invalid_input')
      const known = new Set(this.bots().map(bot => bot.id))
      check([...members].every(member => known.has(member)), 'invalid_input')
      return { id, name, members: [...members], goal: content(goal, 1200).trim() }
    })
  }

  // Capture the file identity before committing a deletion. A retry after a
  // crash must never unlink a replacement supplied by the owner.
  noteIdentity(id: string) {
    check(roomId.test(id), 'invalid_input')
    return fileOperation(() => {
      const folder = join(directory(this.state.directory), 'crew')
      const parent = lstatSync(folder, { throwIfNoEntry: false })
      if (!parent) return
      check(parent.isDirectory())
      const stat = lstatSync(join(folder, id + '.md'), { bigint: true, throwIfNoEntry: false })
      if (!stat) return
      check(stat.isFile() && stat.nlink === 1n)
      return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join('/')
    })
  }

  removeNote(id: string, identity: string) {
    const current = this.noteIdentity(id)
    if (!current) return true
    if (current !== identity) return false
    fileOperation(() => unlinkSync(this.notePath(id)))
    return true
  }

  remove(id: string, deferNote = false) {
    this.state.write(() => {
      this.room(id)
      check(!this.groups().some(group => group.members.includes(id)), 'conflict')
      const note = deferNote ? undefined : this.noteIdentity(id)
      this.db.prepare('DELETE FROM cobot_crew_rooms WHERE id=?').run(id)
      this.clearSettings(id)
      if (note) check(this.removeNote(id, note))
    })
  }

  clearSettings(id: string) {
    check(roomId.test(id), 'invalid_input')
    this.state.set('crewManaged:' + id, undefined)
    this.state.set('crewPaused:' + id, undefined)
    this.state.set('crewSkills:' + id, undefined)
    setDispatchPolicy(this.state, id, null)
  }

  private taskRoom(task: string) {
    if (this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='cobot_task_rooms'").get())
      return this.db.prepare('SELECT room FROM cobot_task_rooms WHERE taskId=?').get(task)?.room
  }

  private checkTask(room: string, task: string) {
    const owner = this.taskRoom(task)
    check(owner)
    check(owner === room, 'conflict')
  }

  taskRequest(room: string, taskId: string) {
    const row = this.db.prepare("SELECT * FROM cobot_crew_messages WHERE room=? AND taskId=? AND sender='user'")
      .get(room, taskId)
    return row && message(row)
  }

  // A historical message can outlive the referenced task or its mapping.
  private visibleMessage = (row: Record<string, unknown>) => {
    const item = message(row)
    if (item.taskId && this.taskRoom(item.taskId) !== item.room) delete item.taskId
    return item
  }

  append(room: string, sender: string, text: string, taskId?: string, origins?: string[], images?: ImageBlock[],
    replyTo?: number, referenceSessionId?: string): CrewMessage {
    const clean = content(text, 24000).trim()
    check(images?.length ? sender === 'user' && !taskId : clean, 'invalid_input')
    return this.state.write(() => {
      const target = this.room(room)
      check(sender === 'user' || sender === 'reminder' ||
        ('members' in target ? target.members.includes(sender) : sender === room), 'invalid_input')
      if (replyTo !== undefined) {
        check(!taskId && (sender === room || sender === 'user') && this.db.prepare(
          "SELECT 1 FROM cobot_crew_messages WHERE id=? AND room=? AND sender='user'"
        ).get(positive(replyTo), room), 'conflict')
      }
      if (taskId !== undefined) {
        check(sender === 'user' && field(taskId) === taskId, 'invalid_input')
        this.checkTask(room, taskId)
        const prior = this.db.prepare('SELECT * FROM cobot_crew_messages WHERE taskId=?').get(taskId)
        if (prior) {
          check(prior.room === room, 'conflict')
          return message(prior)
        }
      }
      const result = this.db.prepare('INSERT INTO cobot_crew_messages(room,sender,text,at,taskId) VALUES (?,?,?,?,?) RETURNING *')
        .get(room, sender, clean, Date.now(), taskId ?? null)
      check(result)
      if (origins?.length) this.db.prepare('INSERT INTO cobot_crew_sources VALUES (?,?)')
        .run(result.id, JSON.stringify(origins))
      if (images?.length) this.db.prepare('INSERT INTO cobot_crew_images VALUES (?,?)')
        .run(result.id, JSON.stringify(images))
      // A user can quote a task just to ask about it. Only bindFollowUp
      // promotes that message to instructions for the project.
      if (replyTo !== undefined) {
        if (sender === 'user') this.db.prepare('INSERT INTO cobot_crew_references(message,request,sessionId) VALUES (?,?,?)')
          .run(result.id, replyTo, referenceSessionId ?? null)
        else this.db.prepare('INSERT INTO cobot_crew_replies VALUES (?,?)').run(result.id, replyTo)
      }
      return message({ ...result, imageCount: images?.length, replyTo, referenceSessionId })
    })
  }

  images(room: string, id: number): ImageBlock[] {
    const row = this.db.prepare(`SELECT i.blocks FROM cobot_crew_images i JOIN cobot_crew_messages m
      ON m.id=i.message WHERE m.room=? AND m.id=?`).get(room, positive(id))
    check(row, 'image_unavailable')
    return JSON.parse(String(row.blocks))
  }

  // Keep delivered messages visible to the owner, but only reuse external
  // evidence in a model request while the speaker still has its grants.
  origins(id: number): string[] {
    const row = this.db.prepare('SELECT origins FROM cobot_crew_sources WHERE message=?').get(id)
    return row ? JSON.parse(String(row.origins)) : []
  }

  attachTask(room: string, id: number, task: string) {
    this.state.write(() => {
      this.checkTask(room, task)
      check(this.db.prepare(`UPDATE cobot_crew_messages SET taskId=? WHERE room=? AND id=? AND sender='user'
        AND (taskId IS NULL OR taskId=?)`).run(task, room, id, task).changes, 'conflict')
    })
  }

  detachTask(room: string, task: string, messageId?: number) {
    if (messageId) this.db.prepare('UPDATE cobot_crew_messages SET taskId=NULL WHERE room=? AND id=? AND taskId=?')
      .run(room, messageId, task)
    else this.db.prepare('DELETE FROM cobot_crew_messages WHERE room=? AND taskId=?').run(room, task)
  }

  messages(room: string, limit: number, before?: number): CrewMessage[] {
    this.room(room)
    return this.db.prepare(`SELECT m.*, json_array_length(i.blocks) AS imageCount, u.id AS replyTo, q.sessionId AS referenceSessionId
      FROM cobot_crew_messages m
      LEFT JOIN cobot_crew_replies r ON r.message=m.id
      LEFT JOIN cobot_crew_references q ON q.message=m.id
      LEFT JOIN cobot_crew_messages u ON u.id=coalesce(r.request,q.request) AND u.room=m.room AND u.sender='user'
      LEFT JOIN cobot_crew_images i ON i.message=m.id WHERE m.room=? AND m.id<? ORDER BY m.id DESC LIMIT ?`)
      .all(room, before === undefined ? Number.MAX_SAFE_INTEGER : positive(before), positive(limit, 200))
      .reverse().map(this.visibleMessage)
  }

  // Only explicit owner additions to this assignment are follow-up instructions.
  bindFollowUp(room: string, request: number, addition: number) {
    check(this.db.prepare(`INSERT INTO cobot_crew_replies(message,request)
      SELECT m.id,u.id FROM cobot_crew_messages m JOIN cobot_crew_messages u ON m.room=u.room
      WHERE m.room=? AND m.id=? AND u.id=? AND m.id>u.id AND m.sender='user' AND u.sender='user'
        AND u.taskId IS NOT NULL AND m.taskId IS NULL
        AND NOT EXISTS (SELECT 1 FROM cobot_crew_references WHERE message=m.id AND request<>u.id)
        AND NOT EXISTS
          (SELECT 1 FROM cobot_crew_replies WHERE message=m.id)`).run(room, addition, request).changes, 'conflict')
  }

  taskOrigins(room: string, request: number) {
    const rows = this.db.prepare(`SELECT s.origins FROM cobot_crew_sources s JOIN cobot_crew_messages m ON m.id=s.message
      WHERE m.room=? AND m.sender='user' AND (m.id=? OR m.id IN
        (SELECT message FROM cobot_crew_replies WHERE request=?))`).all(room, request, request)
    return [...new Set(rows.flatMap(row => JSON.parse(String(row.origins)) as string[]))]
  }

  supplements(room: string, request: number, refs?: Map<string, string>) {
    return this.db.prepare(`SELECT m.text,q.sessionId FROM cobot_crew_replies r JOIN cobot_crew_messages m ON m.id=r.message
      LEFT JOIN cobot_crew_references q ON q.message=m.id
      JOIN cobot_crew_messages u ON u.id=r.request AND u.room=m.room AND u.sender='user'
      WHERE r.request=? AND m.room=? AND m.sender='user' ORDER BY m.id`)
      .all(request, room).map(row => {
        const ref = row.sessionId && refs?.get(String(row.sessionId))
        return ref ? '[' + ref + '] ' + row.text : String(row.text)
      })
  }

  search(room: string, query: string, before?: number): CrewMessage[] {
    this.room(room)
    return this.db.prepare(`SELECT * FROM cobot_crew_messages WHERE room=? AND id<?
      AND instr(lower(text), lower(?)) > 0 ORDER BY id DESC LIMIT 24`)
      .all(room, before ?? Number.MAX_SAFE_INTEGER, query).reverse().map(this.visibleMessage)
  }

  recent(limit?: number): CrewMessage[] {
    // Fetch just a preview per room, including new rooms without messages.
    // SQLite counts code points so the preview never splits a surrogate pair.
    return this.db.prepare(`
      SELECT coalesce(m.id,0) AS id, r.id AS room, coalesce(m.sender,'') AS sender,
        coalesce(substr(m.text,1,120),'') AS text, coalesce(m.at,r.created) AS at, m.taskId, json_array_length(i.blocks) AS imageCount
      FROM cobot_crew_rooms r
      LEFT JOIN cobot_crew_messages m ON m.id=(SELECT max(id) FROM cobot_crew_messages WHERE room=r.id)
      LEFT JOIN cobot_crew_images i ON i.message=m.id
      ORDER BY coalesce(json_extract(r.data, '$.pinned'),0) DESC, at DESC, id DESC, r.rowid DESC
      LIMIT ?`).all(limit === undefined ? -1 : positive(limit)).map(this.visibleMessage)
  }

  removeMessage(room: string, id: number) {
    this.state.write(() => {
      this.room(room)
      check(this.db.prepare('DELETE FROM cobot_crew_messages WHERE room=? AND id=?').run(room, positive(id)).changes)
    })
  }

  private notePath(room: string) {
    return fileOperation(() => join(directory(this.state.directory, 'crew'), room + '.md'))
  }

  // Browsing an empty room must not create its note or the crew directory.
  private savedNote(room: string) {
    check(roomId.test(room))
    const folder = join(directory(this.state.directory), 'crew')
    const parent = lstatSync(folder, { throwIfNoEntry: false })
    if (!parent) return
    check(parent.isDirectory())
    const path = join(folder, room + '.md')
    const stat = lstatSync(path, { throwIfNoEntry: false })
    if (!stat) return
    check(stat.isFile() && stat.nlink === 1 && stat.size <= noteLimit * 4)
    return stat.size ? path : undefined
  }

  memories(query: unknown = '') {
    check(typeof query === 'string' && query.length <= 512, 'invalid_input')
    const needle = query.trim().toLowerCase()
    const rooms = this.db.prepare(`
      SELECT id, kind, json_extract(data, '$.name') AS name
      FROM cobot_crew_rooms WHERE json_valid(data) ORDER BY kind, rowid`).all()
    return rooms.flatMap(room => {
      const id = String(room.id), name = String(room.name)
      const row = { id, name, group: room.kind === 'group' }
      const byName = !needle || name.toLowerCase().includes(needle)
      try {
        const path = this.savedNote(id)
        if (!byName && (!path || !content(readText(path) ?? '', noteLimit).toLowerCase().includes(needle))) return []
        return [{ ...row, saved: !!path }]
      } catch {
        return byName ? [{ ...row, saved: false, unavailable: true }] : []
      }
    })
  }

  memory(room: string) {
    const target = this.room(room)
    const note = fileOperation(() => {
      const path = this.savedNote(room)
      const raw = path ? readText(path) ?? '' : ''
      return { text: content(raw, noteLimit), version: digest(room + '\n' + raw) }
    })
    return { name: target.name, group: 'members' in target, note }
  }

  note(room: string) {
    return this.memory(room).note
  }

  saveNote(room: string, text: string, version: string) {
    const clean = content(text, noteLimit)
    this.state.write(() => {
      check(this.note(room).version === version, 'conflict')
      const path = this.notePath(room)
      fileOperation(() => writeText(path, clean))
      this.state.set('crewManaged:' + room, undefined)
    })
  }
}
