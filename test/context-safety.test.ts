import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { checkReferences, projectTools } from '../src/cobot-context.ts'
import { contextSafety } from '../src/context-safety.ts'
import { contextKind } from '../src/conversation-search.ts'
import { digest } from '../src/domain.ts'
import { registerContext } from '../src/index.ts'
import { trackSkillCatalog } from '../src/learned-skills.ts'
import { invoke } from '../src/memory-tools.ts'
import { afterStepStart, messageText, movedContextKind, retiredHeartbeatKind, type Agent, type Host, type HostEvent,
  type Message, type SurfaceEdit } from '../src/host.ts'
import type { Sdk } from '../src/model.ts'
import { ProjectMemory } from '../src/service.ts'
import { measure } from '../src/usage-metrics.ts'
import { tempDirectory } from './temp-directory.ts'

const route = { provider: 'mock', model: 'local' }
const content = (text: string) => [{ type: 'text', text }]
const sdk = {
  createUserMessage: (m: Message) => m,
  createDeveloperMessage: (m: Message) => ({ ...m, role: 'developer' }),
} as unknown as Sdk
function fixture(t: TestContext) {
  const profile = tempDirectory('privacy-'), root = tempDirectory('repo-')
  const events: HostEvent[] = []
  const nodes: number[] = []
  const denied = new Set<string>()
  const add = (type: string, data: HostEvent['data'], sources?: number[], active = true) => {
    const seq = events.length
    events.push({ seq, type, data, sourceEventSeqs: sources })
    if (active) nodes.push(seq)
    return seq
  }
  const agent: Agent = {
    id: 'reader', model: { current: () => route },
    session: {
      id: 'reader', inheritedEventCount: 0, header: { createdAt: 5, cwd: root },
      get seq() { return events.length },
      eventAt: seq => events[seq], snapshotEvents: () => events.slice(), surface: { nodes },
      append(input: string | SurfaceEdit[], payload?: HostEvent['data'], intent?: SurfaceEdit[2]) {
        const batch = Array.isArray(input) ? input : [[input, payload!, intent!] as const]
        for (const [type, data, op] of batch) {
          if (op?.surfaceOp === 'append') {
            add(type, data)
            continue
          }
          const seq = add(type, data, op?.sourceEventSeqs, false)
          if (!op) continue
          const a = nodes.indexOf(op.surfaceOp.startSeq), b = nodes.indexOf(op.surfaceOp.endSeq)
          assert.ok(a >= 0 && b >= a)
          nodes.splice(a, b - a + 1, seq)
        }
      },
    },
  }
  const services = {
    remoteAccess: { allows: ({ id }: { id?: string }) => !id || !denied.has(id) },
    tokenMeter: { estimateMessage: () => 100 },
  }
  const ctx = {
    get: (key: keyof typeof services) => services[key],
    agents: new Map([[agent.id, agent]]), workingDirectory: { get: () => root },
    logger: { warn() {} },
  } as unknown as Host
  function open() {
    const memory = new ProjectMemory(ctx, profile, async () => { throw Error('Unexpected model request') })
    const safety = contextSafety(memory, sdk)
    t.after(async () => { if (memory.state.db.isOpen) await memory.close() })
    return { memory, safety }
  }
  const { memory, safety } = open()
  const source = { sessionId: 'source', origin: 'user' as const, start: 1, end: 5, time: 3 }
  const scope = memory.project(root)!.id
  const request = { ...route, sessionId: agent.id, messages: [], purpose: 'compaction' }
  const visible = () => nodes.map(seq => events[seq].data)
  add('system/message', { message: { content: content('system') } })
  return { add, denied, agent, memory, safety, request, scope, source, nodes, visible, open }
}

test('deferred context edits skip steps that close before the observer can append', async t => {
  const { memory, agent, add } = fixture(t)
  const { session } = agent
  const open = (step: number) => {
    const seq = add('step/start', { turn: 1, step }, undefined, false)
    afterStepStart(memory.ctx, session, session.eventAt!(seq), (turn, step) => edits.push([turn, step]))
  }
  const edits: number[][] = []
  open(1)
  add('step/end', { turn: 1, step: 1 }, undefined, false)
  open(2)
  assert.deepEqual(edits, [])
  await Promise.resolve()
  assert.deepEqual(edits, [[1, 2]])
})

async function contextSteps(t: TestContext) {
  const f = fixture(t)
  const { memory, agent, add, scope, source, visible } = f
  const hooks = new Map<string, (...args: any[]) => any>()
  memory.ctx.on = (name, listener) => { hooks.set(name, listener) }
  memory.ctx.systemPrompt = { section() {}, context() {} }
  registerContext(memory.ctx, memory, sdk)
  await hooks.get('system-prompt/assemble')!({}, { agent }, () => ({ contexts: [{ name: contextKind }] }))
  const step = async (index: number, messages: Message[], during = () => ({ kind: 'enter', messages })) => {
    const result = await hooks.get('agent/pre-step')!({ agent, turn: 1, step: index, messages, modelSelection: route }, during)
    if (result.kind === 'enter' && (index > 1 || result.messages.length)) {
      const start = add('step/start', { turn: 1, step: index }, undefined, false)
      hooks.get('session/event')!(agent.session, agent.session.eventAt!(start))
      await Promise.resolve()
      for (const message of result.messages) add('user/message', message)
    }
    return result
  }
  const retry = (compact: () => void) => hooks.get('agent/request-error')!({ agent }, () => {
    compact()
    return { kind: 'retry' }
  })
  const current = () => visible().flatMap(data => {
    const message = data.message ?? data
    if (message.role === 'developer' && !message.content?.length) return []
    return [{ ...message, content: message.content ?? [] }]
  })
  const backgrounds = () => current().filter(m => m.source?.kind === contextKind).map(messageText)
  const publish = (text: string) => memory.files.publish(memory.files.view(scope), text)
  memory.files.append(scope, 'session', source, 'source')
  publish('FIRST-VERSION')
  await step(1, [{ source: { kind: 'cobot' }, content: content('Keep working') }])
  add('assistant/message', { message: { role: 'assistant', content: [{ type: 'tool-call' }] } })
  add('tool/result', { message: { role: 'tool', toolCallId: 'read', content: content('文'.repeat(9000)) } })
  return { ...f, step, retry, current, backgrounds, publish }
}

test('a long tool continuation keeps its prefix on subsequent memory edits and only one current background', async t => {
  const { memory, agent, scope, source, step, current, backgrounds, nodes, publish, request, safety, visible } = await contextSteps(t)
  const original = nodes.slice()
  const before = current()
  await step(2, [])
  assert.deepEqual(nodes, original)
  publish('SECOND-VERSION')
  await step(3, [], () => {
    assert.ok(!agent.session.snapshotEvents().some(event => event.type === 'developer/message'))
    assert.deepEqual(backgrounds(), [memory.context(agent)])
    assert.doesNotMatch(JSON.stringify(current()), /FIRST-VERSION/)
    return { kind: 'enter', messages: [] }
  })
  assert.deepEqual(nodes.slice(2, -1), original.slice(2))
  assert.equal(visible()[1].message?.source?.kind, movedContextKind)
  assert.equal(current().length, before.length)
  assert.equal(current()[1].source?.kind, 'cobot')
  assert.equal(current().at(-1)?.source?.kind, contextKind)
  const moved = current()
  memory.files.append(scope, 'note', source, 'Correction: updated during tool use')
  await step(4, [])
  assert.deepEqual(current().slice(0, -1), moved.slice(0, -1))
  assert.deepEqual(backgrounds(), [memory.context(agent)])
  assert.match(backgrounds()[0], /Correction: updated/)
  const estimates = (messages: ReturnType<typeof current>, previous?: ReturnType<typeof measure>['current']) =>
    measure({ ...request, messages }, previous, 1)
  assert.ok(estimates(moved, estimates(before).current).prefixTokens < 9000)
  assert.ok(estimates(current(), estimates(moved).current).prefixTokens >= 9000)
  assert.throws(() => safety.check({ ...request, messages: moved }), /memory_context_changed/)
})

test('overflow retry keeps the host-selected tail without a second injection and the next step restores the latest version', async t => {
  const { nodes, current, step, retry, backgrounds, publish, add } = await contextSteps(t)
  publish('SECOND-VERSION')
  const owner = { source: { kind: 'user' }, content: content('My follow-up') }
  await step(1, [owner])
  await retry(() => {
    const retained = nodes.pop()!
    const previous = nodes.splice(1)
    add('user/message', { source: { kind: 'compact-checkpoint' }, content: content('checkpoint') }, previous)
    nodes.push(retained)
  })
  assert.deepEqual(current().map(messageText), ['system', 'checkpoint', 'My follow-up'])
  publish('NEWEST')
  await step(2, [])
  assert.equal(backgrounds().length, 1)
  assert.match(backgrounds()[0], /NEWEST/)
})

test('relocation survives rejected or empty steps, host compaction and a later source revocation', async t => {
  const { memory, agent, add, current, nodes, backgrounds, step, publish, source, denied } = await contextSteps(t)
  publish('SECOND-VERSION')
  assert.equal((await step(1, [], () => ({ kind: 'reject', messages: [] }))).kind, 'reject')
  assert.deepEqual(backgrounds(), [memory.context(agent)])
  assert.deepEqual((await step(1, [])).messages, [])
  assert.ok(!agent.session.snapshotEvents().some(event => event.type === 'developer/message'))
  assert.deepEqual(backgrounds(), [memory.context(agent)])
  const input = [{ source: { kind: 'user' }, content: content('Continue') }]
  await step(1, input, () => {
    const previous = nodes.splice(1)
    add('user/message', { source: { kind: 'compact-checkpoint' }, content: content('old checkpoint') }, previous)
    publish('AFTER-COMPACTION')
    return { kind: 'enter', messages: input }
  })
  assert.deepEqual(backgrounds(), [memory.context(agent)])
  assert.match(backgrounds()[0], /AFTER-COMPACTION/)
  assert.deepEqual(current().at(-1), input[0])
  denied.add(source.sessionId)
  await step(2, [])
  assert.deepEqual(backgrounds(), [])
  assert.doesNotMatch(JSON.stringify(current()), /old checkpoint|AFTER-COMPACTION/)
})

test('a global erasure invalidates a project-only checkpoint after restart and during summarization', async t => {
  const { memory, add, safety, scope, source, visible, open, agent, request } = fixture(t)
  safety.prepare(agent, true)
  memory.trackSources!(agent.id, scope, [source])
  add('user/message', { source: { kind: 'compact-checkpoint' }, content: content('stale') })
  await memory.close()
  const cold = open()
  cold.safety.prepare(agent, true)
  assert.match(JSON.stringify(visible()), /stale/)
  const confirm = cold.safety.check(request)
  cold.memory.files.forget('global', [source])
  assert.throws(() => cold.safety.check(request), /memory_context_changed/)
  cold.safety.prepare(agent, true)
  assert.throws(() => confirm!(), /memory_context_changed/)
  assert.doesNotMatch(JSON.stringify(visible()), /stale/)
  assert.match(JSON.stringify(visible()), /system/)
})

test('a different provider, denied source session or disabled background retires derived material', t => {
  const { memory, add, safety, denied, scope, source, visible, agent, request } = fixture(t)
  for (const change of ['provider', 'denied', 'disabled']) {
    denied.clear()
    safety.prepare(agent, true)
    memory.trackSources!(agent.id, scope, [source], false, true)
    add('user/message', { source: { kind: 'compact-checkpoint' }, content: content('stale') })
    if (change === 'denied') denied.add(source.sessionId)
    const provider = change === 'provider' ? 'another' : route.provider
    if (change !== 'disabled') assert.throws(() => safety.check({ ...request, provider }), /changed/)
    safety.prepare(agent, change !== 'disabled', provider)
    assert.doesNotMatch(JSON.stringify(visible()), /stale/)
  }
})

test('a cold reader skips only empty heartbeat projections and still follows other checkpoint sources', t => {
  for (const variant of ['empty', 'nonempty', 'wrong-kind', 'other-source']) {
    const { add, safety, agent, visible, request } = fixture(t)
    const call = add('tool/call', { name: 'memory_read' }, undefined, false)
    const result = add('tool/result', { message: { content: content('previous read') } }, [call], false)
    const kind = variant === 'wrong-kind' ? 'other' : retiredHeartbeatKind
    const marker = add('developer/message', { message: {
      source: { kind }, content: variant === 'nonempty' ? content('copied evidence') : [],
    } }, [result], false)
    add('user/message', { source: { kind: 'compact-checkpoint' }, content: content('unrelated history') },
      variant === 'other-source' ? [marker, result] : [marker])
    if (variant === 'empty') assert.doesNotThrow(() => safety.check(request))
    else assert.throws(() => safety.check(request), /memory_context_unverified/)
    safety.prepare(agent, true)
    assert.equal(JSON.stringify(visible()).includes('unrelated history'), variant === 'empty')
  }
})

test('legacy checkpoint provenance and in-turn privacy receipt survive without replaying the old content', t => {
  const { memory, add, safety, scope, source, visible, agent, nodes } = fixture(t)
  const prior = add('user/message', { source: { kind: contextKind }, content: content('private-note') }, undefined, false)
  add('user/message', { source: { kind: 'compact-checkpoint' }, content: content('private-note') }, [prior])
  safety.prepare(agent, true)
  assert.doesNotMatch(JSON.stringify(visible()), /private-note/)
  memory.trackSources!(agent.id, scope, [source])
  add('turn/start', { turn: 2 }, undefined, false)
  const call = add('tool/call', { name: 'memory_note', callId: 'erase', arguments: '{"description":"private-note"}' }, undefined, false)
  add('tool/result', { message: { toolCallId: 'erase', content: content('{"status":"cleanup_pending"}') } }, [call])
  memory.files.forget(scope, [source])
  safety.prepare(agent, true)
  assert.equal(nodes.length, 2)
  assert.match(JSON.stringify(visible()), /cleanup_pending/)
  assert.doesNotMatch(JSON.stringify(visible()), /private-note/)
})

test('tool projections respect new input, versions, full reads, and final request ordering', t => {
  const { memory, add, agent, visible } = fixture(t)
  memory.cobot = { isCoBot: () => true, close: async () => {} } as unknown as ProjectMemory['cobot']
  const file = 'a'.repeat(1024)
  const read = (callId: string, text: string, full = false) => {
    const seq = add('tool/call', { name: 'cobot_workspace', callId,
      arguments: JSON.stringify({ workspace: 'w', path: 'file', full }) }, undefined, false)
    add('tool/result', { message: { toolCallId: callId, content: content(JSON.stringify({ text })) } }, [seq])
  }
  add('turn/start', { turn: 1 }, undefined, false)
  read('first', file)
  // Moving the background between two reads is not a new user request.
  add('developer/message', { message: { role: 'developer', source: { kind: movedContextKind }, content: [] } })
  add('user/message', { source: { kind: contextKind }, content: content('new background') })
  read('again', file)
  read('third', file)
  read('explicit', file, true)
  read('changed', 'b')
  read('returned', file)
  const results = () => visible().flatMap(item => item.message?.toolCallId ? [item.message] : [])
  projectTools(memory, agent.session, {})
  assert.ok(results().every(m => !messageText(m).includes('sameAsCall')))
  projectTools(memory, agent.session, { references: true })
  const projected = results()
  assert.deepEqual(projected.map(m => JSON.parse(messageText(m)).sameAsCall),
    [undefined, 'first', 'first', undefined, undefined, undefined])
  checkReferences(projected)
  assert.throws(() => checkReferences(projected.slice(1)), /reference_unavailable/)
  assert.throws(() => checkReferences([projected[1], projected[0]]), /reference_unavailable/)
  assert.throws(() => checkReferences([{ ...projected[0], content: content('other') }, projected[1]]), /reference_unavailable/)
  assert.equal(JSON.parse(messageText(projected[1])).version, digest(messageText(projected[0])))
  add('user/message', { source: { kind: 'user' }, content: content('another question') })
  read('next', file)
  projectTools(memory, agent.session, { references: true })
  assert.equal(JSON.parse(messageText(results().at(-1))).text, file)
  projectTools(memory, agent.session, {})
  assert.ok(results().every(m => !messageText(m).includes('sameAsCall')))
})

test('a pending or completed unrelated personal erasure preserves tracked project memory and conversation', async t => {
  const { memory, scope, safety, agent, source, add, visible, request } = fixture(t)
  memory.files.append(scope, 'note', { ...source, project: scope }, 'project facts')
  safety.prepare(agent, true)
  const before = memory.context(agent, memory.trackSources)
  add('user/message', { source: { kind: 'user' }, content: content('direct task') })
  memory.files.forget('global', [{ sessionId: 'unrelated', start: 7, end: 9 }])
  for (const pending of [true, false]) {
    if (!pending) memory.files.clean(memory.files.view('global', true), '', {})
    safety.prepare(agent, true)
    assert.equal(memory.context(agent, memory.trackSources), before)
    assert.equal(memory.context(agent), before)
    assert.match(before, /project facts/)
    assert.match(JSON.stringify(visible()), /direct task/)
    const hit = await invoke(memory, agent, 'memory_search', { query: 'facts' }) as any
    assert.equal(hit.records.length, 1)
    safety.check({ ...request, messages: [{ source: { kind: contextKind }, content: content(before) }] })
  }
})

test('shared publication proofs retain old dependencies across restart until the last reader retires', async t => {
  const { memory, scope, agent, source, open, denied, request } = fixture(t)
  const agents = memory.ctx.agents as Map<string, Agent>
  for (let i = 0; i < 100; i++)
    memory.files.append(scope, 'session', { ...source, sessionId: 'author-' + i }, 'fact')
  memory.files.publish(memory.files.view(scope), 'facts')
  const reader = { ...agent, id: 'second', session: { ...agent.session, id: 'second', surface: { nodes: [] } } }
  agents.set(reader.id, reader)
  for (const a of [agent, reader]) {
    memory.context(a, memory.trackSources)
    memory.context(a, memory.trackSources)
    assert.ok(JSON.stringify(memory.state.get('contextProof:' + a.id, {})).length < 500)
  }
  assert.equal(memory.state.db.prepare('SELECT readers FROM context_publications').get()!.readers, 2)
  memory.trackSources!(agent.id, scope, [{ ...source, sessionId: 'lookup' }])
  await memory.close()
  const cold = open()
  denied.add('lookup')
  assert.throws(() => cold.safety.check(request), /memory_context_changed/)
  cold.safety.prepare(agent, true)
  assert.equal(cold.memory.state.db.prepare('SELECT readers FROM context_publications').get()!.readers, 1)
  cold.safety.check({ ...request, sessionId: reader.id })
  denied.add('author-42')
  assert.throws(() => cold.safety.check({ ...request, sessionId: reader.id }), /memory_context_changed/)
  cold.safety.prepare(reader, true)
  assert.equal(cold.memory.state.db.prepare('SELECT * FROM context_publications').get(), undefined)
})

test('summary reads reuse the foreground index, preserve full pages and recheck every source', async t => {
  const { memory, scope, agent, source, denied, request, safety } = fixture(t)
  const path = 'SUMMARY.md'
  const markdown = '# Report\n' + 'A'.repeat(24000) + '\nLast paragraph'
  memory.files.append(scope, 'session', source, 'facts')
  memory.files.publish(memory.files.view(scope), markdown)
  assert.notEqual(memory.contextSections(agent)[0].summary, markdown)
  const fullScan = t.mock.method(memory.files, 'view')
  const first = await invoke(memory, agent, 'memory_read', { path }) as any
  assert.equal(first.nextOffset, 24000)
  assert.equal(first.sources.length, 1)
  const last = await invoke(memory, agent, 'memory_read', { path, offset: first.nextOffset }) as any
  assert.equal(first.content + last.content, markdown)
  assert.equal(last.sources, undefined)
  assert.equal(last.nextOffset, undefined)
  denied.add(source.sessionId)
  assert.throws(() => safety.check(request), /memory_context_changed/)
  const hidden = await invoke(memory, agent, 'memory_read', { path }) as any
  assert.equal(hidden.content, '')
  assert.equal(hidden.sources, undefined)
  assert.equal(fullScan.mock.callCount(), 0)
})

test('injection, reads and search record provenance inside the lookup transaction', async t => {
  const { memory, scope, agent, source } = fixture(t)
  const { path } = memory.files.append(scope, 'note', source, 'facts')
  const register = memory.trackSources!
  const transactions: boolean[] = []
  memory.trackSources = (...args) => {
    transactions.push(memory.state.db.isTransaction)
    register(...args)
  }
  memory.context(agent, memory.trackSources)
  await invoke(memory, agent, 'memory_read', { path })
  await invoke(memory, agent, 'memory_search', { query: 'facts' })
  assert.deepEqual(transactions, [true, true, true])
  memory.trackSources = () => { throw Error('access_changed') }
  await assert.rejects(invoke(memory, agent, 'memory_read', { path }), /access_changed/)
  assert.equal(memory.files.view(scope).entries[0].reads, 1)
})

test('a valid old project proof migrates without withdrawing the active task', t => {
  const { agent, memory, scope, safety, source, add, visible } = fixture(t)
  const version = digest(JSON.stringify([memory.files.privacyVersion('global'), 0, []]))
  memory.state.set('contextProof:' + agent.id, {
    createdAt: agent.session.header.createdAt, provider: route.provider,
    grants: [{ scope, taskOnly: false, version, sources: [source] }],
  })
  add('user/message', { source: { kind: 'user' }, content: content('current task') })
  safety.prepare(agent, true)
  memory.trackSources!(agent.id, scope, [source])
  assert.match(JSON.stringify(visible()), /current task/)
  const proof = memory.state.get('contextProof:' + agent.id, null) as any
  assert.equal(proof.grants[0].version, memory.files.privacyVersion(scope))
  memory.files.forget('global', [source])
  safety.prepare(agent, true)
  assert.doesNotMatch(JSON.stringify(visible()), /current task/)
})

test('a standalone export outside CoBot does not withdraw a chat after restart', t => {
  const { safety, agent, add, visible } = fixture(t)
  const name = 'cobot-learned-exported'
  add('user/message', { source: { kind: 'skill-catalog', entries: [{ name, description: 'Release' }] } })
  add('tool/call', { name: 'skill', arguments: JSON.stringify({ name }) })
  add('tool/result', { message: { content: content('Instructions from a workspace file.') } })
  safety.prepare(agent, true)
  assert.match(JSON.stringify(visible()), /Instructions from a workspace file/)
})

test('a skill catalog survives a learning pause and is withdrawn on source revocation or memory disable', async t => {
  for (const revoke of [true, false]) {
    const { memory, add, agent, visible, denied, source, safety, request, scope } = fixture(t)
    const name = 'cobot-learned-release'
    const description = 'Check release'
    await memory.update({ skillsEnabled: true })
    memory.skills.propose(scope, { name, description, body: 'Check the package.' }, source, false)
    memory.skills.change(scope, { op: 'approve', name, version: memory.skills.list(scope)[0].version })
    safety.prepare(agent, true)
    const entry = { source: { kind: 'skill-catalog', entries: [{ name, description }] }, content: content(description) }
    await trackSkillCatalog(memory, agent, [entry])
    add('user/message', entry)
    await memory.update({ skillsEnabled: false })
    safety.check(request)
    safety.prepare(agent, true)
    assert.match(JSON.stringify(visible()), /Check release/)
    if (revoke) denied.add(source.sessionId)
    else await memory.update({ enabled: false })
    assert.throws(() => safety.check(request), /memory_context_changed/)
    safety.prepare(agent, true)
    assert.doesNotMatch(JSON.stringify(visible()), /Check release/)
  }
})

test('private turns elsewhere keep unrelated personal grants, but a matching range or explicit erasure retires them', async t => {
  for (const matching of [false, true]) {
    const { memory, scope, source, agent, safety, request, visible, add } = fixture(t)
    safety.prepare(agent, true)
    memory.trackSources!(agent.id, 'global', [source])
    memory.trackSources!(agent.id, scope, [{ ...source, sessionId: 'project' }])
    add('user/message', { source: { kind: 'user' }, content: content('keep my records') })
    add('tool/result', { message: { content: content('export result') } })
    const other = matching ? source.sessionId : 'other'
    const mask = { start: 1, openAt: 1, end: Number.MAX_SAFE_INTEGER, sessionId: other }
    memory.files.forget('global', [mask])
    memory.files.clean(memory.files.view('global', true), '', {})
    memory.files.finishTurn('global', other, 8)
    safety.prepare(agent, true)
    assert.equal(JSON.stringify(visible()).includes('keep my records'), !matching)
    assert.equal(JSON.stringify(visible()).includes('export result'), !matching)
    if (!matching) {
      safety.check(request)
      memory.files.forget('global', [mask], [mask])
      memory.files.clean(memory.files.view('global', true), '', {})
      assert.throws(() => safety.check(request), /memory_context_changed/)
    }
  }
})
