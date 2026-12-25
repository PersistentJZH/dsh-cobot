import { contextKind, sourceRef } from './conversation-search.ts'
import { digest } from './domain.ts'
import { workspaceRegistry, messageText, type HostEvent, type Message, type Session } from './host.ts'
import { tokens } from './material.ts'
import type { ProjectMemory } from './service.ts'

export type Experiments = { compression?: unknown; references?: boolean; prune?: boolean; followUpContext?: boolean }

// A changed message already breaks the old prefix. Move it past a substantial
// suffix once so later edits can reuse that history. Count visible text only,
// in surface order (replacement sequence numbers are not chronological).
export function shouldMoveContext(session: Session, prior: number) {
  const nodes = session.surface?.nodes
  if (!nodes || !session.eventAt) return false
  let size = 0
  for (let i = nodes.length - 1; i >= 0 && nodes[i] !== prior; i--) {
    const event = session.eventAt(nodes[i])
    if (!event) return false
    size += tokens(messageText(event.data.message ?? event.data))
    if (size >= 8192) return true
  }
  return false
}

type Result = Message & { toolCallId?: string; isError?: boolean }
type Args = Record<string, unknown>
function object(text?: string): Args | undefined {
  if (!text || text[0] !== '{') return
  try {
    const value = JSON.parse(text)
    if (value && typeof value === 'object' && !Array.isArray(value)) return value
  } catch { /* Ordinary non-JSON tool output. */ }
}

function reference(message: Result) {
  if (!message.toolCallId) return
  const text = messageText(message)
  if (!text.includes('"sameAsCall"')) return
  const value = object(text)
  if (typeof value?.sameAsCall === 'string') return { id: value.sameAsCall, hash: value.version }
}

// The final DSH request is frozen. Check the actual ordered messages again,
// including manual compaction slices, retries and overflow recovery.
export function checkReferences(messages: Result[]) {
  const full = new Map<string, Result>()
  for (const message of messages) {
    if (!message.toolCallId) continue
    const target = reference(message)
    if (target) {
      const original = full.get(target.id)
      if (!original || digest(messageText(original)) !== target.hash) throw Error('cobot_reference_unavailable')
    } else if (!message.isError) full.set(message.toolCallId, message)
  }
}

function original(session: Session, event: HostEvent) {
  let raw = event
  while (raw.type === 'tool/result' && raw.sourceEventSeqs?.length === 1) {
    const call = session.eventAt?.(raw.sourceEventSeqs[0])
    if (!call || call.seq >= raw.seq) return
    const message = raw.data.message
    if (!message?.toolCallId || message.isError || raw.data.error || message.toolCallId !== event.data.message?.toolCallId) return
    if (call.type === 'tool/call' && call.data.callId === message.toolCallId) {
      const args = object(call.data.arguments)
      if (!args) return
      const workspace = call.data.name === 'cobot_workspace'
      if (!workspace && !(call.data.name === 'cobot_task' && args.action === 'status' &&
        args.beforeSeq === undefined && args.evidenceSeq === undefined && args.offset === undefined)) return
      const key = JSON.stringify(workspace ? ['file', args.workspace, args.path, args.offset ?? 0] :
        ['status', args.taskId, args.sessionId])
      return { args, key, workspace, seq: raw.seq, text: messageText(message), id: message.toolCallId }
    }
    raw = call
  }
}

function replace(memory: ProjectMemory, session: Session, event: HostEvent, text: string) {
  const meter = memory.ctx.get('tokenMeter')
  if (!session.append || !meter?.estimateMessage) return false
  const seq = event.seq, previous = event.data.message!
  const content = Object.freeze([Object.freeze({ type: 'text', text })])
  const message = Object.freeze({ ...previous, content })
  // Match DSH's shadow-price protocol. Never modify the raw result and never
  // copy it into a new human turn or the memory extraction queue.
  const append = session.append as (type: string, data: object, intent?: object) => unknown
  append.call(session, 'compaction/prune', {
    shadowedRange: { start: seq, end: seq }, shadowedSeqs: [seq],
    shadowedTokenCount: meter.estimateMessage(previous),
  })
  append.call(session, 'tool/result', { ...event.data, message }, {
    surfaceOp: { op: 'replace', startSeq: seq, endSeq: seq }, sourceEventSeqs: [seq],
  })
  return true
}

function recent(session: Session, turns: number) {
  const current = turns === 1
  for (let seq = (session.seq ?? 0) - 1; seq >= 0; seq--) {
    const event = session.eventAt?.(seq)
    if (!event) break
    if (current && event.type === 'user/message' && event.data.source?.kind === contextKind) continue
    if (current && (event.type === 'user/message' || event.type === 'turn/end')) return seq + 1
    if (event.type === 'turn/start' && --turns === 0) return seq
  }
  return 0
}

// Every execution returns the full, freshly authorized result. Only the model
// projection may be shortened. A reference is always one hop to a full result.
export function projectTools(memory: ProjectMemory, session: Session, options: Experiments) {
  if (!session.surface || !session.eventAt || !memory.cobot?.isCoBot(session.id)) return
  const enabled = options.references === true
  const first = enabled ? recent(session, 1) : Infinity
  const reads = new Map<string, { text: string; id: string }>()
  const visible = new Map<string, Result>()
  for (const seq of [...session.surface.nodes]) {
    const event = session.eventAt(seq)
    const message = event?.data.message
    if (event?.type !== 'tool/result' || !message?.toolCallId || message.isError) continue
    const ref = reference(message)
    if (ref) {
      const target = visible.get(ref.id)
      if (enabled && target && ref.hash === digest(messageText(target))) continue
      const raw = original(session, event)
      const text = raw && digest(raw.text) === ref.hash ? raw.text : '{"error":"historical_result_unavailable"}'
      if (!replace(memory, session, event, text)) throw Error('cobot_reference_unavailable')
      continue
    }
    const read = seq >= first && original(session, event)
    if (read && read.seq === seq) {
      const prior = reads.get(read.key)
      if (prior?.text === read.text && !read.args.full && read.text.length >= 512) {
        const { status, sessionId, nextOffset, nextBeforeSeq } = object(read.text) ?? {}
        const text = JSON.stringify({ sameAsCall: prior.id, version: digest(read.text), status, sessionId, nextOffset, nextBeforeSeq })
        if (replace(memory, session, event, text)) continue
      } else if (prior?.text !== read.text) reads.set(read.key, read)
    }
    visible.set(message.toolCallId, message)
  }
}

export function pruneTools(memory: ProjectMemory, session: Session) {
  if (!session.surface || !session.eventAt || !memory.cobot?.isCoBot(session.id)) return
  const nodes = session.surface.nodes.map(seq => session.eventAt!(seq)).filter((e): e is HostEvent => !!e)
  const protectedIds = new Set<string>()
  let size = 0
  for (const node of nodes) {
    const message = node.data.message ?? node.data
    size += tokens(messageText(message))
    const ref = reference(message)
    if (ref) protectedIds.add(ref.id)
  }
  if (size < 80_000) return
  const floor = recent(session, 4)
  if (!floor) return
  const events = session.snapshotEvents()
  // Restrict the experiment to plain file reads in old, completed and
  // searchable single-project turns. Never shorten commands or task evidence.
  for (const node of nodes) {
    if (node.type !== 'tool/result' || node.seq >= floor) continue
    const file = original(session, node)
    if (!file?.workspace || file.seq !== node.seq || file.text.length < 8192 ||
      file.args.full || protectedIds.has(file.id)) continue
    const body = object(file.text)?.text
    if (typeof body !== 'string' || body.length < 8000) continue
    const root = workspaceRegistry(memory.ctx)?.get(file.args.workspace)?.path
    const scope = root && memory.projects.boundId(root)
    if (!scope || !memory.cobot.allowed(root)) continue
    const segment = memory.history.list(scope, false, session.id).find(s =>
      s.source.start <= file.seq && s.source.end >= file.seq && s.workspace === root)
    if (!segment || !memory.history.valid(session, segment, events)) continue
    const passage = memory.history.passages(events, segment).find(p => p.seq === file.seq)
    if (passage?.role !== 'tool-result' || passage.text !== file.text) continue
    memory.trackSources?.(session.id, scope, [segment.source])
    replace(memory, session, node, JSON.stringify({
      omitted: true, excerpt: body.slice(0, 600) + '\n[…]\n' + body.slice(-600),
      conversation_search: { workspace: file.args.workspace, sessionRef: sourceRef(scope, segment.source),
        eventSeq: file.seq, eventVersion: digest(file.text) },
      version: digest(file.text),
    }))
  }
}
