import { connectorOrigin } from './cobot-ledger.ts'
import { contextKind } from './conversation-search.ts'
import { digest } from './domain.ts'
import { overlaps, type Source } from './files.ts'
import { messageText, retiredHeartbeat, type Agent, type Session } from './host.ts'
import { learnedSkillFrame } from './learned-skills.ts'
import type { Sdk } from './model.ts'
import type { ProjectMemory } from './service.ts'
import type { StreamRequest } from './usage-metrics.ts'

// Persist only permissions and coordinates. A model can repeat a fact anywhere
// after reading it, so a checkpoint inherits the union of these dependencies.
type Grant = { scope: string; taskOnly: boolean; skill?: boolean; version: string; sources: Source[]; publication?: string; personalThrough?: number }
type Proof = { createdAt: number; provider?: string; background?: boolean; grants: Grant[] }
const key = (reader: string) => 'contextProof:' + reader
const withdrawn = 'cobot-withdrawn'
const reads = new Set(['memory_read', 'memory_search', 'conversation_search', 'memory_skill'])

function unverified(memory: ProjectMemory, session: Session) {
  // Older sessions predate these proofs. Follow durable checkpoint citations
  // even after a restart. Stop at a previous withdrawal, never open raw logs
  // for sessions other than the current reader.
  const todo = [...(session.surface?.nodes ?? [])]
  const seen = new Set<number>()
  while (todo.length) {
    const seq = todo.pop()!
    if (seen.has(seq)) continue
    seen.add(seq)
    const event = session.eventAt?.(seq)
    if (!event) return true
    // The empty projection carries only audit references. No retired tool
    // text or memory is visible through it, even after a cold start.
    if (retiredHeartbeat(event)) continue
    if (event.type === 'user/message') {
      const kind = event.data.source?.kind
      if (kind === contextKind) return true
      if (kind === 'skill-invocation' && learnedSkillFrame(messageText(event.data))) return true
      if (kind === 'skill-catalog' && event.data.source?.entries?.some(e =>
        e.name.startsWith('cobot-learned-') && memory.skills.hasApproval(e.name))) return true
      if (kind === withdrawn || kind === 'cobot-revoked') continue
      if (kind === 'compact-checkpoint' && !event.sourceEventSeqs?.length) return true
    }
    if (event.type === 'tool/result' && learnedSkillFrame(messageText(event.data.message))) return true
    if (event.type === 'tool/call') {
      if (event.data.name === 'memory_skill') {
        try {
          if (['list', 'read'].includes(JSON.parse(event.data.arguments ?? '').action)) return true
        } catch { return true }
      } else if (reads.has(event.data.name ?? '')) return true
      if (event.data.name === 'cobot_task') {
        try {
          if (['status', 'resume'].includes(JSON.parse(event.data.arguments ?? '').action)) return true
        } catch { return true }
      }
      if (event.data.name === 'run_code') {
        for (let i = seq + 1; i < (session.seq ?? 0); i++) {
          const child = session.eventAt?.(i)
          if (!child || child.type === 'turn/end') break
          if (child.type.startsWith('tool/ptc-dispatch') && reads.has(child.data.name ?? '')) return true
        }
      }
    }
    if (event.sourceEventSeqs) for (const source of event.sourceEventSeqs) todo.push(source)
  }
  return false
}

// After a privacy tool call retain only its verified status for the next
// step. Neither the user's erasure wording nor the call arguments are safe.
function privacyReceipt(session: Session) {
  for (let i = (session.seq ?? 0) - 1; i >= 0; i--) {
    const e = session.eventAt?.(i)
    if (!e || e.type === 'turn/start' || e.type === 'turn/end') break
    if (e.type !== 'tool/result' || e.sourceEventSeqs?.length !== 1) continue
    const call = session.eventAt?.(e.sourceEventSeqs[0])
    if (call?.type !== 'tool/call' || call.data.name !== 'memory_note' ||
      !call.data.callId || e.data.message?.toolCallId !== call.data.callId) continue
    try {
      const { status, coverage } = JSON.parse(messageText(e.data.message))
      if (!['forgotten', 'private', 'cleanup_pending'].includes(status)) continue
      // Keep the response language without replaying the user's private text.
      let language = ''
      for (let seq = call.seq - 1; seq >= 0; seq--) {
        const event = session.eventAt?.(seq)
        if (!event || event.type === 'turn/start') break
        if (event.type !== 'user/message' || event.data.source?.kind !== 'user') continue
        const text = messageText(event.data)
        if (/\p{Script=Han}/u.test(text) && !/[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(text))
          language = ' in Chinese'
        break
      }
      const scopes = coverage?.scopes?.some((s: { scope: string }) => s.scope === 'project')
        ? 'personal and current project memory' : 'personal memory'
      const order = ' Reply briefly' + language + ' about ' + scopes + ' only. '
      if (status === 'cleanup_pending') return order + 'Report cleanup_pending. Check memory settings. Do not retry or query memory.'
      const rebuilding = coverage?.scopes?.some((s: { state: string }) => s.state === 'rebuild_pending')
      return order + 'Memory request completed (' + status + '). ' +
        (rebuilding ? 'Summary rebuild pending. ' : '') + 'Host history is unchanged. Stop.'
    } catch { /* Omit unverified results. */ }
  }
  return ''
}

function clear(session: Session, sdk: Sdk) {
  if (!session.surface || !session.eventAt || !session.append) throw Error('memory_context_unavailable')
  const nodes = session.surface.nodes
  const affected = nodes.slice(nodes.length && session.eventAt(nodes[0])?.type === 'system/message' ? 1 : 0)
  if (!affected.length) return
  // Claimed user input has not landed yet at pre-step. Do not alter the
  // transcript, archive, or inbox. Replace complete tool pairs together.
  session.append('user/message', sdk.createUserMessage({
    source: { kind: withdrawn },
    content: [{ type: 'text', text: 'Earlier context withdrawn. Use only currently authorized evidence.' + privacyReceipt(session) }],
  }), {
    surfaceOp: { op: 'replace', startSeq: affected[0], endSeq: affected.at(-1)! },
    sourceEventSeqs: [...affected],
  })
}

export function contextSafety(memory: ProjectMemory, sdk: Sdk) {
  const { state, ctx } = memory
  // Immutable source sets are shared by readers, but authorization is checked
  // afresh on every use. References and proof changes commit in one transaction.
  state.db.exec(`CREATE TABLE IF NOT EXISTS context_publications (
    hash TEXT PRIMARY KEY, sources TEXT NOT NULL, readers INTEGER NOT NULL CHECK(readers >= 0)
  )`)
  const load = state.db.prepare('SELECT sources FROM context_publications WHERE hash=?')
  function publication(hash: string): Source[] {
    const data = load.get(hash)?.sources
    if (typeof data !== 'string' || digest(data) !== hash) throw Error('memory_context_unverified')
    return JSON.parse(data)
  }
  function release(hash: string) {
    state.db.prepare('UPDATE context_publications SET readers=readers-1 WHERE hash=?').run(hash)
    state.db.prepare('DELETE FROM context_publications WHERE hash=? AND readers=0').run(hash)
  }
  const read = (id: string) => state.get<Proof | undefined>(key(id), undefined)
  const route = new WeakMap<Agent, string>()
  const checked = new WeakSet<Session>()
  // A fresh proof cannot bless earlier material. If the epoch changed while a
  // tool ran, retain the old proof until the surface has actually been retired.
  memory.trackSkills = (reader, scope, sources) => track(reader, scope, sources, false, false, undefined, true)
  memory.trackSources = track
  function track(reader: string, scope: string, sources: Source[], taskOnly = false, background = false,
    published?: Source[], skill = false) {
    const agent = ctx.agents.get(reader)
    if (!agent || !memory.permissions(agent)) throw Error('access_changed')
    const provider = route.get(agent) ?? agent.model?.current()?.provider
    state.write(() => {
      const old = read(reader)
      const proof: Proof = old ?? { createdAt: agent.session.header.createdAt, provider, grants: [] }
      const before = JSON.stringify(old)
      if (background) proof.background = true
      let grant = proof.grants.find(item => item.scope === scope && item.taskOnly === taskOnly && !!item.skill === skill)
      const version = memory.files.readerVersion(scope, grant?.version)
      if (!version || proof.createdAt !== agent.session.header.createdAt) throw Error('access_changed')
      if (!grant) proof.grants.push(grant = { scope, version, taskOnly, ...(skill && { skill }), sources: [],
        ...(scope === 'global' && { personalThrough: memory.files.ranges(scope).length }) })
      else grant.version = version
      const inherited = memory.files.inherited(scope)
      const blocked = (s: Source) => inherited.some(r => overlaps(r, s))
      if (inherited.length && (sources.some(blocked) || published?.some(blocked))) throw Error('access_changed')
      // Keep exact intervals. Coalescing disjoint turns could revoke unrelated
      // work when an intervening, never-read turn becomes private.
      const extra = new Map(grant.sources.map(s => [JSON.stringify(s), s]))
      for (const source of sources) extra.set(JSON.stringify(source), source)
      if (published?.length) {
        const data = JSON.stringify(published)
        const hash = digest(data)
        if (hash !== grant.publication) {
          if (grant.publication) {
            for (const source of publication(grant.publication)) extra.set(JSON.stringify(source), source)
            release(grant.publication)
          }
          for (const source of published) extra.delete(JSON.stringify(source))
          state.db.prepare(`INSERT INTO context_publications VALUES (?,?,1)
            ON CONFLICT(hash) DO UPDATE SET readers=readers+1`).run(hash, data)
          grant.publication = hash
        }
      }
      grant.sources = [...extra.values()]
      if (before !== JSON.stringify(proof)) state.set(key(reader), proof)
    })
  }

  function valid(agent: Agent, proof: Proof, provider?: string) {
    if (proof.createdAt !== agent.session.header.createdAt || !memory.permissions(agent)) return false
    if (provider && proof.provider && proof.provider !== provider && !memory.settings().allowCrossProvider) return false
    const current = memory.scope(agent)
    const cobot = memory.cobot?.isCoBot(agent.id)
    const access = memory.cobot?.contextAccess?.()
    return proof.grants.every(({ scope, version, taskOnly, skill, sources, publication: hash, personalThrough }) => {
      if (!version || !memory.files.readerVersion(scope, version)) return false
      const permitted = current ?? (skill ? memory.cobot?.crewSkillScope?.(agent) : undefined)
      if (taskOnly ? !cobot || !memory.settings().cobotEnabled : !permitted || !memory.active(scope)) return false
      if (scope !== 'global' && scope !== permitted &&
        !(cobot && memory.cobot!.roots().some(root => !connectorOrigin(root) && memory.projects.boundId(root) === scope))) return false
      // Already cleaned entries may legitimately cover an earlier mask.
      // Recheck only masks added since this reader's first authorized read.
      const inherited = scope === 'global' ? memory.files.ranges(scope).slice(personalThrough ?? 0) : memory.files.inherited(scope)
      if (scope === 'global' && inherited.some(r => r.sessionId === agent.id)) return false
      const allowed = (source: Source) => !inherited.some(r => overlaps(r, source)) &&
        (!skill || !source.project || scope === source.project ||
          (memory.active(source.project) && memory.files.observedRanges(source.project)?.every(r => !overlaps(r, source)))) &&
        memory.sourceAllowed(source, access) && (!taskOnly || memory.cobot?.evidenceAllowed(source.sessionId, scope))
      if (!sources.every(allowed)) return false
      if (!hash) return true
      try { return publication(hash).every(allowed) } catch { return false }
    })
  }

  function prepare(agent: Agent, admitted: boolean, provider = agent.model?.current()?.provider, foreign = false) {
    if (provider) route.set(agent, provider)
    const proof = read(agent.id)
    const invalid = proof ? !valid(agent, proof, provider) || foreign || (!admitted && proof.background)
      : !checked.has(agent.session) && unverified(memory, agent.session)
    if (invalid) {
      clear(agent.session, sdk)
      state.write(() => {
        for (const grant of read(agent.id)?.grants ?? []) if (grant.publication) release(grant.publication)
        state.set(key(agent.id), undefined)
        const revision = 'contextRetired:' + agent.id
        state.set(revision, state.get(revision, 0) + 1)
      })
    }
    // Empty/failed lookups have no source to register. Do not mistake a
    // fresh miss for an unverified read and erase the live tool continuation.
    checked.add(agent.session)
  }

  function cobotAccess(agent: Agent) {
    const roots = memory.cobot!.roots()
    return memory.permissions(agent) && memory.settings().cobotEnabled && !state.get('cobotRetire', false) &&
      state.get<string[]>('cobotGranted', []).every(root => roots.includes(root))
  }

  function check(request: StreamRequest) {
    const agent = request.sessionId && ctx.agents.get(request.sessionId)
    const proof = request.sessionId && read(request.sessionId)
    const background = request.messages.filter(m => m.source?.kind === contextKind)
    if (!agent) {
      if (proof || background.length) throw Error('memory_context_unavailable')
      return
    }
    const revision = 'contextRetired:' + agent.id
    const before = state.get(revision, 0)
    const confirm = () => {
      if (state.get(revision, 0) !== before || (proof && !valid(agent, proof, request.provider)))
        throw Error('memory_context_changed')
    }
    if (memory.cobot?.isCoBot(agent.id) && !cobotAccess(agent)) throw Error('workspace_access_changed')
    if (!proof) {
      if (background.length || (!checked.has(agent.session) && unverified(memory, agent.session)))
        throw Error('memory_context_unverified')
      return confirm
    }
    if (!valid(agent, proof, request.provider)) throw Error('memory_context_changed')
    // A previously assembled request may race a replacement or an erasure.
    // Never send a stale snapshot even if the new proof itself checks out.
    if (background.length) {
      const current = memory.context(agent)
      if (!current || background.some(m => messageText(m) !== current)) throw Error('memory_context_changed')
    }
    return confirm
  }
  return { prepare, check, cobotAccess }
}
