import { digest } from './domain.ts'
import type { HostEvent, Message, Session, SurfaceEdit } from './host.ts'
import { excerpt, tokens } from './material.ts'
import type { ProjectMemory } from './service.ts'
import type { StreamRequest } from './usage-metrics.ts'

// Only the model's view of older read results changes. Instructions, task
// state, notifications, model reasoning and all current work stay in order.
const threshold = 48_000
const recent = 12_000
const marker = '{"cobotFollowUpPreview":true,'
const reads = new Set(['cobot_workspace', 'cobot_connector', 'web_search', 'web_fetch'])

function body(event: HostEvent) {
  const message = event.data.message
  if (event.type !== 'tool/result' || event.data.error || message?.isError || !message?.toolCallId ||
    message.content?.length !== 1 || message.content[0].type !== 'text') return
  return message.content[0].text
}

function preview(text: string) {
  return JSON.stringify({
    cobotFollowUpPreview: true, version: digest(text),
    excerpt: excerpt(text, 240).text,
  })
}

// Follow only host-certified one-to-one rewrites of this same tool result.
// Never use a locator from model arguments or from the output of a tool.
function prior(session: Session, event: HostEvent) {
  const op = event.surfaceOp
  if (!op || op === 'append' || op.startSeq !== op.endSeq || op.startSeq >= event.seq ||
    event.sourceEventSeqs?.length !== 1 || event.sourceEventSeqs[0] !== op.startSeq) return
  const source = session.eventAt?.(op.startSeq)
  if (source?.type === 'tool/result' && source.data.message?.toolCallId === event.data.message?.toolCallId)
    return source
}

function eligible(session: Session, node: HostEvent, text: string) {
  // A previous follow-up can have restored this result. Follow the original
  // call, but never expand a host prune, an experiment or an edited result.
  let raw = node
  while (raw.surfaceOp !== 'append') {
    const parent = prior(session, raw)
    if (!parent) return false
    raw = parent
  }
  if (raw.seq < session.inheritedEventCount || raw.sourceEventSeqs?.length !== 1 || body(raw) !== text ||
    raw.data.message?.source?.callId !== raw.data.message?.toolCallId) return false
  const call = session.eventAt?.(raw.sourceEventSeqs[0])
  if (call?.type !== 'tool/call' || call.seq >= raw.seq || call.data.callId !== raw.data.message?.toolCallId ||
    !reads.has(call.data.name ?? '')) return false
  try {
    const args = JSON.parse(call.data.arguments ?? '')
    return args && typeof args === 'object' && !Array.isArray(args) && !args.full &&
      !(call.data.name === 'cobot_connector' && ['propose', 'list'].includes(args.operation))
  } catch { return false }
}

type Edit = { event: HostEvent; text: string }

// Use DSH's atomic batch and shadow-price protocol in both directions. A
// failure must leave the old tool messages and the meter in agreement.
function apply(memory: ProjectMemory, session: Session, edits: Edit[]) {
  if (!edits.length) return
  const meter = memory.ctx.get('tokenMeter')
  if (!session.append || !meter?.estimateMessage) throw Error('cobot_followup_context_unavailable')
  const inputs = edits.flatMap(({ event, text }): SurfaceEdit[] => {
    const { seq, data } = event
    const message = { ...data.message, content: [{ type: 'text', text }] }
    return [
      ['compaction/prune', { shadowedRange: { start: seq, end: seq }, shadowedSeqs: [seq],
        shadowedTokenCount: meter.estimateMessage(data.message) }],
      ['tool/result', { ...data, message }, {
        surfaceOp: { op: 'replace', startSeq: seq, endSeq: seq }, sourceEventSeqs: [seq],
      }],
    ]
  })
  session.append(inputs)
}

export function followUpContext(memory: ProjectMemory) {
  const active = new WeakMap<Session, number>()
  const expand = new WeakSet<Session>()
  const pressure = (session: Session) => memory.ctx.get('tokenMeter')?.measure?.(session)?.totalTokens

  function shorten(session: Session) {
    if (!session.surface || !session.eventAt || !session.append || !memory.ctx.get('tokenMeter')?.estimateMessage) return
    const turn = session.snapshotEvents().findLast(e => e.type === 'turn/start' || e.type === 'turn/end')
    if (turn?.type !== 'turn/start') return
    const protectedCalls = new Set<string>()
    const candidates: Edit[] = []
    let size = 0
    for (const seq of session.surface.nodes.toReversed()) {
      const event = session.eventAt(seq)
      if (!event) return
      const text = body(event)
      if (text?.includes('"sameAsCall"')) {
        try {
          const id = JSON.parse(text).sameAsCall
          if (typeof id === 'string') protectedCalls.add(id)
        } catch { /* Plain text. */ }
      }
      const length = text === undefined ? tokens(JSON.stringify((event.data.message ?? event.data).content ?? [])) : tokens(text)
      if (size >= recent && seq < turn.seq && text && length >= 1_024 && !text.startsWith(marker) &&
        !protectedCalls.has(event.data.message!.toolCallId!) && eligible(session, event, text))
        candidates.push({ event, text })
      size += length
    }
    if (size < threshold || !candidates.length) return
    const edits = candidates.map(({ event, text }) => ({ event, text: preview(text) }))
    if (candidates.reduce((sum, item, i) => sum + tokens(item.text) - tokens(edits[i].text), 0) < 8_192) return
    const initial = pressure(session)
    apply(memory, session, edits)
    active.set(session, initial ?? 0)
  }

  // Scan the current surface, including after an interrupted or cold turn.
  // A revoked/forgotten node or a node superseded by a checkpoint is gone.
  function restore(session: Session) {
    if (!session.surface || !session.eventAt) return
    const edits: Edit[] = []
    for (const seq of session.surface.nodes) {
      const event = session.eventAt(seq)
      if (!event || typeof event.surfaceOp !== 'object') continue
      const short = body(event)
      if (!short?.startsWith(marker)) continue
      const source = prior(session, event)
      const text = source && body(source)
      // Content and provenance must match even on cold replay. The hint or
      // excerpt format can change across upgrades without stranding a view.
      if (!text || JSON.parse(short).version !== digest(text) || !eligible(session, source, text))
        throw Error('cobot_followup_context_unavailable')
      edits.push({ event, text })
    }
    apply(memory, session, edits)
    active.delete(session)
    expand.delete(session)
  }

  return {
    shorten, restore,
    active: (session: Session) => active.has(session),
    requestFull(session: Session) {
      if (active.has(session)) expand.add(session)
    },
    before(session: Session, first: boolean, input: Message[], selection?: { provider: string; model: string }) {
      if (first) return restore(session)
      const initial = active.get(session)
      if (initial === undefined) return
      // The host already admitted the full history at this pressure. Restore
      // before its next compression check on a route change or a large tool
      // response. Ordinary continuations can keep the same cached prefix.
      const route = session.requestHeader?.()?.config
      if (expand.has(session) || input.length || !initial || (pressure(session) ?? Infinity) >= initial ||
        (selection && (selection.provider !== route?.provider || selection.model !== route?.model))) restore(session)
    },
    checkCompaction(session: Session, messages: StreamRequest['messages']) {
      // A manual compaction can skip pre-step. Never persist a checkpoint
      // based on a temporary view. Authenticate against live replaced nodes
      // so tool-supplied text alone cannot block a summary.
      for (const message of messages) {
        if (!message.toolCallId || !message.content[0]?.text?.startsWith(marker)) continue
        for (const seq of session.surface?.nodes ?? []) {
          const node = session.eventAt?.(seq)
          if (node?.data.message?.toolCallId === message.toolCallId && typeof node.surfaceOp === 'object' &&
            body(node) === message.content[0].text && prior(session, node)) {
            expand.add(session)
            throw Error('cobot_followup_context_changed')
          }
        }
      }
    },
    after(session: Session, input: Message[]) {
      if (active.has(session) && (expand.has(session) || input.some(m =>
        m.source?.kind === 'user' || m.source?.principal !== undefined))) restore(session)
    },
  }
}
