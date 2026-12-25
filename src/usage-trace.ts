import { randomUUID } from 'node:crypto'
import { digest } from './domain.ts'
import type { UsageOrigin } from './model.ts'
import { workspaceRegistry } from './host.ts'
import { redact } from './redact.ts'
import type { ProjectMemory } from './service.ts'

type Trace = {
  id: string; bot: string; room: string; run: string; task?: string
  round?: string; at: number; journal: boolean; cancelled: boolean
}
type Room = { id: string; type: 'direct' | 'group' | 'project' | 'background' | 'legacy'; name?: string }
type Row = {
  kind: string; session: string; workspace: string; date: string; at: number; turn: string; trace: string
  calls: number; reports: number; cacheReports: number; input: number; output: number; hit: number; miss: number
  durationMs: number; failed: number
}
const identity = (id: string) => id === 'system' || id === 'cobot' ? id : digest(id)
const upkeep = (kind: string) => ['extract', 'organize', 'clean'].includes(kind)

// This metadata stays in the local ledger. In particular it contains no
// provider payload, user text, workspace paths, bot names or room titles.
export function newTrace(memory: ProjectMemory, kind: string, at: number, origin?: UsageOrigin, round?: string): Trace | undefined {
  if (kind === 'project' || kind === 'unknown') return
  const id = randomUUID()
  return {
    id, at, round, cancelled: false, journal: memory.state.get('activityEnabled', true),
    bot: origin ? identity(origin.bot) : upkeep(kind) ? 'system' : 'unassigned',
    room: origin ? identity(origin.room) : upkeep(kind) ? 'system' : 'unassigned',
    run: origin?.run ? digest(origin.run) : id, task: origin?.task ? digest(origin.task) : undefined,
  }
}

// Resolve names and jump targets on each authorized read. Deleted or
// inaccessible conversations cannot be reconstructed from historical IDs.
export function traceView(memory: ProjectMemory) {
  const catalog = memory.cobot?.usageCatalog?.()
  const bots = (catalog?.bots ?? []).map(b => ({ id: identity(b.id), name: redact(b.name).slice(0, 120), avatar: b.avatar }))
  const rooms = new Map<string, Room>()
  const targets = new Map<string, string>()
  rooms.set('cobot', { id: 'cobot', type: 'direct' })
  rooms.set('system', { id: 'system', type: 'background' })
  rooms.set('unassigned', { id: 'unassigned', type: 'legacy' })
  const main = memory.state.get('cobotSession', '')
  if (main && memory.permits(main) && memory.cobot?.isCoBot(main) &&
    !workspaceRegistry(memory.ctx)?.archivedSessionIds?.includes(main)) targets.set('cobot', 'cobot')
  for (const item of catalog?.rooms ?? []) {
    const id = identity(item.id)
    rooms.set(id, { id, type: item.type, name: redact(item.name).slice(0, 120) })
    targets.set(id, item.id)
  }
  const entries: ReturnType<typeof entry>[] = []
  function decode(row: Row) {
    if (!row.trace) return
    let trace: Trace
    try { trace = JSON.parse(row.trace) } catch { return }
    if (!trace || !trace.id || !trace.run) return
    if (!rooms.has(trace.room) || (trace.bot !== 'system' && trace.bot !== 'cobot' &&
      trace.bot !== 'unassigned' && !bots.some(b => b.id === trace.bot))) return
    return trace
  }
  function entry(row: Row, title: string, trace?: Trace) {
    const { date, kind, calls, reports, input, output, hit, miss, cacheReports, durationMs, failed } = row
    // Old crew requests and maintenance shared daily buckets. Never invent
    // an assistant, room or timeline step from an aggregate.
    const bot = trace?.bot ?? (upkeep(kind) ? 'system' :
      row.session && ['chat', 'followup', 'compaction'].includes(kind) ? 'cobot' : 'unassigned')
    const origin = trace?.room ?? bot
    let room = origin
    if (kind === 'delegated') {
      room = 'project-' + row.workspace
      rooms.set(room, { id: room, name: title, type: 'project' })
    }
    return {
      id: trace?.id ?? digest(JSON.stringify(row)), date, kind, bot, room, roomType: rooms.get(room)!.type,
      legacy: !trace, journal: !!trace?.journal, run: trace?.run ?? '', task: trace?.task,
      at: trace?.at ?? row.at, calls, reports, input, output, hit, miss, cacheReports, durationMs, failed,
      cancelled: Number(!!trace?.cancelled), chatTarget: trace && targets.has(origin) ? origin : undefined,
    }
  }
  return {
    decode,
    target: (key: string) => targets.get(key),
    add(row: Row, title: string, trace?: Trace) {
      if (row.calls && row.kind !== 'project' && row.kind !== 'unknown') entries.push(entry(row, title, trace))
    },
    data: () => ({ bots, rooms: [...rooms.values()], entries, activityEnabled: memory.state.get('activityEnabled', true) }),
  }
}
