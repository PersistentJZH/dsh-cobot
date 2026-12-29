import { createRequire } from 'node:module'
import { registerBundledSkills } from './bundled-skills.ts'
import { registerCoBot } from './cobot.ts'
import { checkReferences, projectTools, pruneTools, shouldMoveContext, type Experiments } from './cobot-context.ts'
import { contextSafety } from './context-safety.ts'
import type { StreamRequest } from './usage-metrics.ts'
import { contextKind } from './conversation-search.ts'
import {
  afterStepStart, emptyProjection, messageText, movedContextKind, surfaceContext,
  type Agent, type Host, type HostEvent, type Message, type Session,
} from './host.ts'
import { registerMemoryTools } from './memory-tools.ts'
import { MobileAwake } from './mobile/access/awake.ts'
import { MobileRuntime } from './mobile/runtime.ts'
import { MobileService } from './mobile/service.ts'
import { registerLearnedSkills, trackSkillCatalog } from './learned-skills.ts'
import { hostModel, type Sdk } from './model.ts'
import { instructions } from './prompts.ts'
import { ProjectMemory } from './service.ts'
import { registerUI } from './ui.ts'
import { registerUsage } from './usage.ts'

export const name = 'dsh-cobot'
export const inject = ['agents', 'workingDirectory', 'tools', 'systemPrompt', 'llm']

export function registerContext(ctx: Host, memory: ProjectMemory, sdk: Sdk, experiments: Experiments = {}) {
  const safety = contextSafety(memory, sdk)
  const admission = new WeakSet<Agent>()
  const { foreignTurn } = memory
  ctx.systemPrompt.section({
    name: 'cobot-memory:instructions',
    order: 20,
    interpolate: false,
    text: ({ agent }: { agent?: Agent } = {}) => {
      try {
        return agent && memory.scope(agent) ? instructions : ''
      } catch {
        return ''
      }
    },
  })
  // A marker respects the host's runtime-context switch. No memory content
  // enters DSH's append-only runtime snapshots or system-prompt deltas.
  ctx.systemPrompt.context({ name: contextKind, order: 20, interpolate: false, text: () => 'CoBot' })
  ctx.on('system-prompt/assemble', async (_assembly, { agent }, next) => {
    const result = await next()
    if (agent && result.contexts.some((item: { name: string }) => item.name === contextKind)) admission.add(agent)
    else if (agent) admission.delete(agent)
    return result
  })
  const moves = new WeakMap<Session, number>()
  ctx.on('session/event', (session: Session, event: HostEvent) => {
    if (event.type !== 'step/start' || !moves.has(session)) return
    const seq = moves.get(session)
    moves.delete(session)
    afterStepStart(ctx, session, event, (turn, step) => {
      const prior = surfaceContext(session, contextKind)
      // Compaction, withdrawal or a newer edit may have replaced the node.
      if (!prior || prior.seq !== seq || memory.stop.signal.aborted) return
      const message = sdk.createUserMessage({ source: { kind: contextKind }, content: prior.data.content })
      session.append!([
        emptyProjection(sdk, movedContextKind, turn, step, [prior.seq]),
        ['user/message', message, { surfaceOp: 'append' }],
      ])
    })
  })
  function refresh(agent: Agent, allowed: boolean, inject: boolean) {
    const session = agent.session
    const prior = surfaceContext(session, contextKind)
    if (!inject && !prior) return
    let text = ''
    try {
      if (allowed) text = memory.context(agent, memory.trackSources)
    } catch (error) {
      memory.warn(error, 'global', 'context', agent.id)
    }
    if (!prior && !text) return
    if (prior && messageText(prior.data) === text) return
    const message = sdk.createUserMessage({
      source: { kind: text ? contextKind : 'cobot-withdrawn' },
      content: [{ type: 'text', text: text || 'Previous CoBot context withdrawn.' }],
    })
    if (!prior) return message
    // Refresh in place before compaction, even for a rejected or empty step.
    // Only the optional move to the end of the prefix needs an open step.
    const seq = session.seq
    session.append!('user/message', message, {
      surfaceOp: { op: 'replace', startSeq: prior.seq, endSeq: prior.seq },
      sourceEventSeqs: [prior.seq],
    })
    if (text && seq !== undefined && typeof sdk.createDeveloperMessage === 'function' && shouldMoveContext(session, seq))
      moves.set(session, seq)
  }

  // DSH may summarize inside next(), before committing the claimed input.
  // Inspect both sides, including request-error overflow recovery.
  ctx.on('agent/pre-step', async ({ agent, signal, step, messages, modelSelection }, next) => {
    if (!agent || signal?.aborted) return next()
    moves.delete(agent.session)
    const prepare = (input: Message[], first = false) => {
      const previous = foreignTurn.has(agent)
      if (first) foreignTurn.delete(agent)
      if (input.some(m => m.source?.principal !== undefined)) foreignTurn.add(agent)
      const foreign = foreignTurn.has(agent)
      if (previous !== foreign) memory.skills.changed?.()
      const allowed = admission.has(agent) && !foreign
      safety.prepare(agent, allowed, modelSelection?.provider, foreign)
      return allowed
    }
    const before = prepare(messages, step === 1)
    const history = memory.cobot?.isCoBot(agent.id) ? memory.cobot.followUpHistory : undefined
    history?.before(agent.session, step === 1, messages, modelSelection)
    refresh(agent, before, false)
    if (experiments.prune === true) pruneTools(memory, agent.session)
    const decision = await next()
    if (decision.kind !== 'enter' || signal?.aborted || (step === 1 && !decision.messages.length)) return decision
    const after = prepare(decision.messages)
    if (history?.active(agent.session) && safety.cobotAccess(agent)) history.after(agent.session, decision.messages)
    await trackSkillCatalog(memory, agent, decision.messages)
    projectTools(memory, agent.session, experiments)
    const message = refresh(agent, after, true)
    return message ? { ...decision, messages: [message, ...decision.messages] } : decision
  }, { prepend: true })

  // Put the authorized original back while a turn is still open. A failed
  // turn may skip turn-stopping, so the first pre-step also repairs its view.
  function restoreHistory(agent?: Agent) {
    if (!agent || !memory.cobot?.isCoBot(agent.id) || !memory.cobot.followUpHistory?.active(agent.session)) return
    safety.prepare(agent, admission.has(agent), agent.model?.current()?.provider, foreignTurn.has(agent))
    if (safety.cobotAccess(agent)) memory.cobot.followUpHistory.restore(agent.session)
  }
  ctx.on('agent/turn-stopping', ({ agent }) => restoreHistory(agent))
  ctx.on('agent/request-error', async ({ agent }, next) => {
    restoreHistory(agent)
    const decision = await next()
    if (agent && decision?.kind === 'retry') {
      safety.prepare(agent, admission.has(agent))
      projectTools(memory, agent.session, experiments)
    }
    return decision
  }, { prepend: true })

  ctx.on('llm/stream', (request: StreamRequest, next: () => AsyncIterable<unknown>) => {
    if (!request.sessionId && !request.messages.some(m => m.source?.kind === contextKind)) return next()
    return (async function* () {
      const confirm = safety.check(request)
      if (request.sessionId && memory.cobot?.isCoBot(request.sessionId)) {
        if (request.purpose === 'compaction') {
          const agent = ctx.agents.get(request.sessionId)
          if (agent) memory.cobot.followUpHistory?.checkCompaction(agent.session, request.messages)
        }
        checkReferences(request.messages)
      }
      yield* next()
      // Abort the summarizer before it can persist a stale checkpoint.
      if (request.purpose === 'compaction') {
        confirm?.()
        safety.check(request)
      }
    })()
  }, { prepend: true })
}

export function apply(ctx: Host, config: { experiments?: Experiments } = {}) {
  const profile = ctx.get('profileContext')
  const sdk = createRequire(profile.installAnchor)('@deepseek-ai/dsh-llm') as Sdk
  const memory = new ProjectMemory(ctx, profile.dir, hostModel(ctx, sdk))
  const experiments = config.experiments ?? {}
  registerContext(ctx, memory, sdk, experiments)
  memory.cobot = registerCoBot(ctx, memory, experiments)
  memory.mobile = new MobileRuntime(new MobileService(memory.cobot, memory), {
    directory: memory.state.directory, awake: new MobileAwake(memory.state.directory),
    // The desktop receiver is mounted after the plugin. A CLI session using
    // this same profile must never claim the desktop's saved relay slot.
    autoRestore: () => ctx.get('desktopFrameReceiver') != null && memory.permits(),
    warn: code => ctx.logger.warn('CoBot mobile: ' + code),
  })
  registerMemoryTools(memory)
  registerBundledSkills(ctx, memory)
  registerLearnedSkills(ctx, memory)
  registerUI(ctx, memory, memory.cobot, registerUsage(memory, experiments))
  memory.mcp.sync()
  ctx.on('session/event', (session, event) => memory.capture(session, event))
  ctx.effect(() => () => memory.close())
  memory.pipeline.start()
  ctx.provide('projectMemoryReady', true)
}
