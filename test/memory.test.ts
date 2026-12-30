import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { join } from 'node:path'
import { readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import type { Agent, Host, HostEvent } from '../src/host.ts'
import { type Model, type Request } from '../src/model.ts'
import { ProjectMemory } from '../src/service.ts'
import { ref } from '../src/conversation-search.ts'
import { contextSafety } from '../src/context-safety.ts'
import { registerLearnedSkills } from '../src/learned-skills.ts'
import { invoke, registerMemoryTools } from '../src/memory-tools.ts'
import { tokens } from '../src/material.ts'
import { bounded, redact } from '../src/redact.ts'
import { tempDirectory } from './temp-directory.ts'

const route = { provider: 'local', model: 'fixture' }
function setup(t: TestContext) {
  const profile = tempDirectory('memory-'),
    root = tempDirectory('project-')
  const agents = new Map<string, Agent>()
  const calls: Request[] = []
  const services: Record<string, unknown> = { agentDefaultModel: { currentSelection: () => route } }
  const ctx = {
    agents,
    workingDirectory: { get: (session: Agent['session']) => session.header.cwd },
    get: (name: string) => services[name],
    logger: { warn() {} },
  } as unknown as Host
  const fixture = {
    model: (async ({ kind }) =>
      kind === 'extract'
        ? { summary: '# Session' }
        : kind === 'clean'
          ? { complete: true, summary: '', edits: {} }
          : { summary: '# Published' }) as Model,
  }
  function open() {
    const m = new ProjectMemory(ctx, profile, (r) => {
      calls.push(r)
      return fixture.model(r)
    })
    t.after(async () => {
      if (m.state.db.isOpen) await m.close()
    })
    return m
  }
  const m = open(),
    scope = m.project(root)!.id
  function chat(id: string, cwd = root) {
    const events: HostEvent[] = []
    const agent: Agent = {
      id,
      session: {
        id,
        header: { cwd, createdAt: Date.now() },
        inheritedEventCount: 0,
        snapshotEvents: () => events.slice(),
      },
      model: { current: () => route },
    }
    agents.set(id, agent)
    const emit = (type: string, data: HostEvent['data']) => {
      const event = { type, data, seq: events.length, time: Date.now() }
      events.push(event)
      m.capture(agent.session, event)
    }
    let turn = 0
    function begin(text: string) {
      emit('turn/start', { turn: ++turn })
      emit('user/message', { source: { kind: 'user' }, content: [{ type: 'text', text }] })
    }
    function finish(text = 'done') {
      emit('assistant/message', {
        turn,
        message: { source: { ...route, kind: 'model' }, content: [{ type: 'text', text }] },
      })
      emit('turn/end', { turn, reason: { kind: 'completed' } })
    }
    const tool = (name: string, args: object) => invoke(m, agent, name, { ...args }) as Promise<any>
    return { agent, emit, begin, finish, tool, extract: () => m.pipeline.extract(m.project(cwd)!.id, id) }
  }
  return { fixture, m, open, scope, chat, calls, services }
}

test('conversation search checks cold log metadata before replay and keeps other matches', async t => {
  const { m, chat, scope, services } = setup(t)
  const large = chat('large'), reader = chat('reader')
  large.begin('needle in a cold session')
  large.finish()
  reader.begin('needle in a live session')
  reader.finish()
  const { session } = large.agent
  ;(m.ctx.agents as Map<string, Agent>).delete(session.id)
  const reads: string[] = []
  services.sessionQuery = {
    readSession: async (id: string) => {
      reads.push(id)
      return { session: { ...session.header, id }, events: session.snapshotEvents() }
    },
  }
  const args = { scope: 'project', sessionRef: ref(scope, session.id), query: 'needle', offset: 0 }
  for (const metadata of [{ sizeBytes: 1_640_000_000 }, { eventCount: 153_650 }]) {
    services.sessionPersistence = { stat: async () => metadata }
    await assert.rejects(reader.tool('conversation_search', args), /session_too_large/)
    const page = await reader.tool('conversation_search', { query: 'needle' })
    assert.equal(page.partial, true)
    assert.equal(page.records.length, 1)
    assert.match(JSON.stringify(page.records), /live session/)
    assert.deepEqual(reads, [])
  }
  services.sessionPersistence = { stat: async () => { throw Error('storage unavailable') } }
  assert.equal((await reader.tool('conversation_search', args)).partial, true)
  assert.deepEqual(reads, [])
  delete services.sessionPersistence
  assert.equal((await reader.tool('conversation_search', args)).records.length, 1)
  assert.deepEqual(reads, ['large'])

  services.sessionPersistence = { stat: async () => {
    ;(m.ctx.agents as Map<string, Agent>).set(session.id, large.agent)
    return { eventCount: 153_650 }
  } }
  assert.equal((await reader.tool('conversation_search', args)).records.length, 1)
  assert.deepEqual(reads, ['large'])
})

test('conversation search checks the last indexed event even when reading an early range of a compressed log', async t => {
  const { m, chat, scope, services } = setup(t)
  const large = chat('compressed'), reader = chat('reader')
  large.begin('needle')
  large.finish()
  const first = m.history.list(scope)[0]
  const source = { ...first.source, start: 153_646, end: 153_649 }
  m.state.db.prepare('INSERT INTO segments(session, first, scope, at, metadata) VALUES (?,?,?,?,?)')
    .run(source.sessionId, source.start, scope, source.time, JSON.stringify({ ...first, source }))
  ;(m.ctx.agents as Map<string, Agent>).delete(source.sessionId)
  services.sessionPersistence = { stat: async () => ({ sizeBytes: 1024 }) }
  const sessionRef = [ref(scope, source.sessionId), first.source.start, first.source.end].join('.')
  await assert.rejects(reader.tool('conversation_search', { sessionRef }), /session_too_large/)
})

test('conversation search counts the whole cold log across workspace changes', async t => {
  const { m, chat, scope, services } = setup(t)
  const other = tempDirectory('other-project-')
  const large = chat('large'), reader = chat('reader'), otherReader = chat('other-reader', other)
  large.begin('needle in the original project')
  large.finish()
  large.emit('workspace-root/change', { cwd: other })
  for (let i = 0; i < 100_000; i++) large.emit('plugin:timeline/report', {})
  large.begin('needle in the new project')
  large.finish()

  const { session } = large.agent
  ;(m.ctx.agents as Map<string, Agent>).delete(session.id)
  const readSession = t.mock.fn()
  services.sessionPersistence = { stat: async () => ({ sizeBytes: 32 * 1024 * 1024 }) }
  services.sessionQuery = { readSession }
  const args = { scope: 'project', sessionRef: ref(scope, session.id), query: 'needle', offset: 0 }
  const otherRef = ref(m.project(other)!.id, session.id)
  assert.deepEqual((await reader.tool('conversation_search', { ...args, sessionRef: otherRef })).records, [])
  await assert.rejects(otherReader.tool('conversation_search', { ...args, sessionRef: otherRef }), /session_too_large/)
  await assert.rejects(reader.tool('conversation_search', args), /session_too_large/)
  assert.equal(readSession.mock.callCount(), 0)
})

test('conversation search continues at the first cold session that did not fit the page', async t => {
  const { m, chat, services } = setup(t)
  const reader = chat('reader')
  const logs = new Map<string, Agent['session']>()
  for (const id of ['first', 'second']) {
    const c = chat(id)
    c.begin('needle ' + id)
    c.finish()
    logs.set(id, c.agent.session)
    ;(m.ctx.agents as Map<string, Agent>).delete(id)
  }
  const reads: string[] = []
  services.sessionPersistence = { stat: async () => ({ sizeBytes: 80 * 1024 * 1024 }) }
  services.sessionQuery = {
    readSession: async (id: string) => {
      reads.push(id)
      const session = logs.get(id)!
      return { session: { ...session.header, id }, events: session.snapshotEvents() }
    },
  }
  const page = await reader.tool('conversation_search', { query: 'needle' })
  assert.equal(page.records.length, 1)
  assert.equal(page.partial, false)
  assert.ok(page.nextOffset > 0)
  assert.equal(reads.length, 1)
  const rest = await reader.tool('conversation_search', { query: 'needle', offset: page.nextOffset })
  assert.equal(rest.records.length, 1)
  assert.equal(rest.nextOffset, undefined)
  assert.deepEqual(reads.sort(), ['first', 'second'])
})

test('a restarted extractor replays policy over the full cold log and learns only post-fork turns', async t => {
  const { m, open, chat, scope, services, calls } = setup(t)
  const c = chat('fork')
  const { session } = c.agent
  session.inheritedEventCount = 4
  c.begin('inherited fact')
  c.finish()
  c.emit('session/end-seed', {})
  c.begin('local fact')
  c.finish()
  c.emit('sandbox/mode', { mode: 'read-only' })
  ;(m.ctx.agents as Map<string, Agent>).delete(session.id)
  await m.close()
  services.sessionQuery = { readSession: async (id: string) => ({
    session: { ...session.header, id }, inheritedEventCount: 4, events: session.snapshotEvents(),
  }) }
  let checks = 0
  services.sandboxPolicy = {
    resolve({ session: log }: { session?: Agent['session'] }) {
      if (!log) return { mode: 'workspace-write' }
      checks++
      assert.equal(log.inheritedEventCount, 4)
      assert.equal(log.seq, session.snapshotEvents().length)
      assert.deepEqual(log.snapshotEvents(4, 5), [log.eventAt!(4)])
      return { mode: log.eventAt!(log.seq! - 1)!.data.mode }
    },
  }
  const cold = open()
  await cold.pipeline.extract(scope, session.id)
  assert.equal(calls.length, 0)
  assert.equal(cold.history.list(scope, true).length, 1)
  checks = 0
  c.emit('sandbox/mode', { mode: 'workspace-write' })
  await cold.pipeline.extract(scope, session.id)
  assert.ok(checks > 1)
  assert.equal(cold.history.list(scope, true).length, 0)
  assert.equal(calls.length, 1)
  assert.match(JSON.stringify(calls[0].input), /local fact/)
  assert.doesNotMatch(JSON.stringify(calls[0].input), /inherited fact/)
})

test('unpublished progress switches from log reference to session path and survives failed publication', async (t) => {
  const { fixture, m, scope, chat, calls } = setup(t)
  const first = chat('s'),
    next = chat('t')
  first.begin('删除用户记录表里的冗余字段')
  first.emit('tool/call', { name: 'bash', arguments: '{"command":"npm test"}' })
  first.emit('tool/result', { message: { content: [{ type: 'text', text: '1734312345678 tests passed' }] } })
  first.finish('CI verified')
  const before = m.context(next.agent)
  assert.match(before, /sessionRef/)
  assert.equal(calls.length, 0)
  const sessionRef = JSON.parse(before.split('\n')[1])[0].recent[0].sessionRef
  const log = await next.tool('conversation_search', { sessionRef })
  assert.deepEqual(
    log.records[0].passages.map((e: any) => e.role),
    ['user', 'tool-call', 'tool-result', 'assistant']
  )
  assert.deepEqual((await chat('b', tempDirectory('b-')).tool('conversation_search', { sessionRef })).records, [])
  await first.extract()
  assert.match(JSON.stringify(calls[0].input), /npm test.*1734312345678.*CI verified/)
  assert.doesNotMatch(m.context(next.agent), /sessionRef/)
  const path = m.files.view(scope).entries[0].path
  assert.ok(m.context(next.agent).includes(path))
  assert.equal((await next.tool('memory_read', { path })).content, '# Session')
  assert.equal((await next.tool('memory_search', { query: 'sess' })).records.length, 1)
  fixture.model = async () => ({ summary: '字'.repeat(2501) })
  await assert.rejects(m.organize(scope), /summary_too_long/)
  assert.ok(m.context(next.agent).includes(path))
  fixture.model = async () => ({ summary: 'Run npm test to verify the project' })
  await m.organize(scope)
  assert.match(m.context(next.agent), /Run npm test/)
  assert.ok(!m.context(next.agent).includes(path))
  first.begin('本次改为 pnpm test')
  first.finish()
  await first.extract()
  const last = JSON.stringify((calls.at(-1)!.input as any).turns)
  assert.match(last, /pnpm test/)
  assert.doesNotMatch(last, /删除用户记录表|1734312345678/)
  assert.equal(m.files.view(scope).entries.length, 2)
  await first.extract()
  assert.equal(m.files.view(scope).entries.length, 2)
})

test('a recent self-report is verifiable before extraction even when both summaries agree on an older name', async (t) => {
  const { m, scope, chat, calls } = setup(t)
  for (const id of ['global', scope]) m.files.publish(m.files.view(id), '用户叫林晴。')
  const first = chat('earlier')
  first.begin('我叫林岚。')
  first.finish('好的。')
  const next = chat('followup')
  next.begin('我叫什么名字？')
  const [personal, project] = m.contextSections(next.agent)
  assert.equal(personal.summary, project.summary)
  assert.deepEqual(personal.pendingNotes, [])
  assert.doesNotMatch(m.context(next.agent), /林岚/)
  const { sessionRef } = project.recent[0]
  const hit = await next.tool('conversation_search', { scope: project.scope, sessionRef })
  assert.equal(hit.records[0].passages.find((p: any) => p.role === 'user').text, '我叫林岚。')
  assert.deepEqual((await next.tool('conversation_search', { scope: 'global', sessionRef })).records, [])
  assert.equal(calls.length, 0)
})

test('temporary aliases, project roles and quoted examples stay out of personal memory when the model declines them', async (t) => {
  const { m, chat, fixture } = setup(t)
  const local = chat('local')
  const other = chat('elsewhere', tempDirectory('other-project-'))
  const inputs = ['这场演练临时叫我青鸟。', '我在这个项目里担任蓝队队长。', '把“我叫林岚”翻译成英语。']
  for (const text of inputs) {
    local.begin(text)
    local.finish()
  }
  assert.deepEqual(m.files.view('global').entries, [])
  fixture.model = async ({ input }) => {
    const turns = (input as any).turns
    assert.deepEqual(
      turns.map((turn: any) => turn.messages[0].text),
      inputs
    )
    return { summary: '本次演练使用临时代号青鸟。', personal: [] }
  }
  await local.extract()
  assert.deepEqual(m.files.view('global').entries, [])
  assert.equal(m.context(other.agent), '')
})

test('standing corrections reach fresh sessions before publication in just their requested scopes', async t => {
  const { m, chat, calls } = setup(t)
  m.files.publish(m.files.view('global'), '所有项目提交说明以【松塔】开头。')
  const writer = chat('writer')
  const global = '从今天起所有项目提交说明以【轻舟】开头。'
  const local = '本仓库回归命令改为 pnpm verify。'
  writer.begin(global + local + '这一次临时跳过测试。')
  await writer.tool('memory_note', { action: 'correct', scope: 'global', text: global })
  await writer.tool('memory_note', { action: 'correct', scope: 'project', text: local })
  writer.finish()
  const other = m.contextSections(chat('elsewhere', tempDirectory('other-project-')).agent)
  assert.deepEqual(other.map(s => s.pendingNotes), [['Correction: ' + global]])
  assert.deepEqual(m.personalContext()?.input.pendingNotes.map(note => note.text), ['Correction: ' + global])
  assert.match(other[0].summary, /松塔/)
  const same = m.contextSections(chat('reader').agent)
  assert.deepEqual(same.map(s => s.pendingNotes), [['Correction: ' + global], ['Correction: ' + local]])
  assert.equal(calls.length, 0)
})

test('explicit notes are immediate and project organizers can only inspect project files', async (t) => {
  const { fixture, m, scope, chat } = setup(t)
  const writer = chat('a'),
    reader = chat('z')
  writer.begin('请记住，本项目提交前运行 pnpm test')
  await writer.tool('memory_note', { action: 'remember', text: '提交前运行 pnpm test' })
  assert.match(m.context(reader.agent), /pnpm test/)
  const source = { sessionId: 'xyz', start: 0, end: 4, origin: 'user' as const, time: Date.now() }
  const entry = m.files.append(scope, 'session', source, '用户这次要求先看方案')
  fixture.model = async ({ tools }) => {
    assert.deepEqual(tools!.read_session.run({ path: '../../other' }), { status: 'not_found' })
    assert.ok(JSON.stringify(tools!.read_session.run({ path: entry.path })).includes('先看方案'))
    assert.deepEqual(Object.keys(tools!).sort(), ['read_session', 'search_files'])
    return { summary: '本项目提交前运行 pnpm test' }
  }
  await m.organize(scope)
  assert.deepEqual(m.files.view('global').entries, [])
})

test('an organizer can omit content but cannot erase its sources or block the conversation', async (t) => {
  const { fixture, m, scope } = setup(t)
  const entry = m.files.append(
    scope,
    'session',
    { sessionId: 'project-log', start: 0, end: 4, origin: 'user', time: 1 },
    '仓库约定'
  )
  fixture.model = async () => ({ summary: '', exclude: [entry.path] })
  await m.organize(scope)
  assert.equal(m.files.read(scope, entry.path)?.body, '仓库约定')
  assert.deepEqual(m.files.ranges(scope), [])
  assert.equal(m.files.pending(scope), false)
})

test('erasing an identified project source blocks personal copies even with different wording', async (t) => {
  const { fixture, m, scope, chat } = setup(t)
  const source = { sessionId: 'a', start: 0, end: 4, origin: 'user' as const, time: Date.now(), project: scope }
  const entry = m.files.append(scope, 'session', source, 'bluebird')
  const copy = m.files.append('global', 'candidate', source, 'avian preference', false)
  m.files.append('global', 'candidate', { ...source, sessionId: 'b' }, 'another task', false)
  const b = chat('forgetful')
  b.begin('forget bluebird')
  fixture.model = async ({ input }) => {
    const { files, blocked } = input as any
    if (files.some((e: any) => e.path === entry.path))
      return { summary: '', edits: { [entry.path]: '' }, complete: true }
    assert.ok(blocked.some((r: any) => r.sessionId === source.sessionId))
    return { summary: '', edits: {}, complete: true }
  }
  assert.equal((await b.tool('memory_note', { action: 'forget' })).status, 'forgotten')
  assert.equal(m.files.read('global', copy.path), undefined)
  assert.deepEqual(
    m.files.view('global').entries.map((e) => e.body),
    ['another task']
  )
})

test('one organizer per scope re-reads manual edits before publishing', async (t) => {
  const { fixture, m, scope, chat, calls } = setup(t)
  const writer = chat('a')
  writer.begin('first')
  writer.finish()
  await writer.extract()
  const path = join(m.state.directory, 'projects', scope, 'SUMMARY.md')
  const started = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>()
  fixture.model = async ({ input }) => {
    if (!(input as any).summary) {
      started.resolve()
      await release.promise
      return { summary: 'out of date' }
    }
    return { summary: (input as any).summary + ' kept' }
  }
  const first = m.organize(scope)
  await started.promise
  const other = m.organize(scope)
  writeFileSync(path, 'manual edit')
  release.resolve()
  await Promise.all([first, other])
  assert.equal(m.files.view(scope).summary, 'manual edit kept')
  assert.equal(calls.filter((r) => r.kind === 'organize').length, 2)
})

test('private covers later assistant and tool results but ends before the next turn', async (t) => {
  const { m, scope, chat } = setup(t)
  const a = chat('a'),
    b = chat('b')
  a.begin('Only in this chat: green badge')
  assert.equal((await a.tool('memory_note', { action: 'private' })).status, 'private')
  a.emit('tool/result', { message: { content: [{ type: 'text', text: 'green badge' }] } })
  a.finish('green badge')
  assert.equal(m.context(b.agent), '')
  assert.equal(m.files.ranges(scope)[0].end, 4)
  a.begin('Open the report')
  a.finish('Opened')
  assert.equal((await b.tool('conversation_search', { query: 'badge' })).records.length, 0)
  assert.equal((await b.tool('conversation_search', { query: 'Opened' })).records.length, 1)
  assert.equal(m.history.list(scope, true).length, 1)
})

test('model-identified privacy discards the draft and retries only unaffected turns', async (t) => {
  const { fixture, m, scope, chat } = setup(t)
  const s = chat('s')
  s.begin('这段只在本次对话使用，不要写入长期记忆。')
  s.finish('Private response')
  s.begin('删除用户记录表里的冗余字段')
  s.finish('Field removed')
  fixture.model = async () => ({
    summary: 'unsafe draft',
    private: [0],
    personal: [{ text: 'unsafe preference', quote: '删除用户记录表', stated: true }],
  })
  await s.extract()
  assert.equal(m.files.view(scope).entries.length, 0)
  assert.deepEqual(m.files.view('global').entries, [])
  fixture.model = async ({ input }) => {
    assert.doesNotMatch(JSON.stringify(input), /Private response/)
    assert.match(JSON.stringify(input), /Field removed/)
    return { summary: 'Field removed' }
  }
  await s.extract()
  assert.equal(m.files.view(scope).entries[0].body, 'Field removed')
})

test('forgetting blocks access before cleanup, survives interruption and preserves unrelated paragraphs', async (t) => {
  const { m, scope, open, fixture, chat } = setup(t)
  const a = chat('a'),
    b = chat('b')
  a.begin('bluebird')
  a.finish('remembered')
  fixture.model = async () => ({ summary: 'bluebird and other facts' })
  await a.extract()
  await m.organize(scope)
  const path = m.files.view(scope).entries[0].path
  b.begin('forget bluebird')
  fixture.model = async () => {
    throw Error('offline')
  }
  const result = await b.tool('memory_note', { action: 'forget' })
  assert.equal(result.status, 'cleanup_pending')
  assert.equal(m.files.pending(scope), true)
  assert.equal(m.context(a.agent), '')
  assert.deepEqual(m.snapshots(scope), [])
  await assert.rejects(b.tool('memory_read', { path }), /cleanup_pending/)
  await assert.rejects(b.tool('conversation_search', { query: 'bluebird' }), /cleanup_pending/)
  b.finish()
  await m.close()
  const recovered = open()
  fixture.model = async ({ kind, input }) => {
    if (kind === 'organize') {
      assert.doesNotMatch(JSON.stringify(input), /bluebird/)
      assert.match(JSON.stringify(input), /other facts/)
      return { summary: 'other facts' }
    }
    assert.match(JSON.stringify(input), /forget bluebird/)
    return { summary: 'bluebird and other facts', edits: { [path]: 'other facts' }, complete: true }
  }
  await recovered.pipeline.cleanup(scope)
  assert.equal(recovered.files.read(scope, path)?.body, 'other facts')
  assert.equal(recovered.files.view(scope).summary, 'other facts')
  assert.deepEqual((await recovered.history.search(scope, 'bluebird')).records, [])
  await recovered.pipeline.extract(scope, 'a')
  assert.equal(recovered.files.view(scope).entries.length, 1)
})

test('late extraction is discarded when access is revoked or sources are forgotten', async (t) => {
  const { fixture, m, scope, chat } = setup(t)
  const a = chat('a')
  a.begin('private')
  a.finish()
  const started = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>()
  fixture.model = async () => {
    started.resolve()
    await release.promise
    return { summary: 'late' }
  }
  const pending = a.extract()
  await started.promise
  await m.pipeline.forget(scope, [{ sessionId: 'a', start: 0, end: 2 }], [])
  release.resolve()
  await assert.rejects(pending, /access_changed/)
  assert.deepEqual(m.files.view(scope).entries, [])
  m.enable(scope, false)
  assert.equal(m.context(a.agent), '')
  await assert.rejects(a.tool('memory_search', {}), /unavailable/)
})

test('memory requests stay with the conversation provider until explicitly allowed', async (t) => {
  const { m, calls, chat } = setup(t)
  const a = chat('a'),
    other = { provider: 'remote', model: 'strong' }
  await m.update({ memory: other })
  a.begin('test')
  a.finish()
  await a.extract()
  assert.deepEqual(calls[0].route, route)
  await m.update({ allowCrossProvider: true })
  assert.deepEqual(m.route('memory', route), other)
  a.begin('test2')
  a.finish()
  await a.extract()
  assert.deepEqual(calls.at(-1)!.route, other)
})

test('redact only credential values, never classify coding requests or timestamps by keyword', () => {
  for (const text of [
    'remove this function and inline it',
    'delete that file, we do not need it anymore',
    'forget this approach, use the other one',
    '删除用户记录表里的冗余字段',
    '以后提交前不要把调试日志保存到仓库',
    '生产环境不要把请求体保存到日志，所有服务都按这个规范。',
    '登录表单要校验 password 长度，至少 8 位',
    'the api key should be read from the environment, never hardcode it',
    '我们的信用卡支付流程要先走风控',
    'Basic types and Basic auth',
    'timestamp 1734312345678 is when the job failed',
    '我的周报先写结论，再列进度',
    'I prefer pnpm over npm in this repo',
  ])
    assert.equal(redact(text), text)
  for (const value of [
    'Authorization: Bearer abcDEF.secret.123',
    'Authorization: Basic abcDEF',
    'eyJab.eyJcd.signature',
    'https://user:pass@example.org/path',
    '-----BEGIN PRIVATE KEY-----\nsecret\n-----END PRIVATE KEY-----',
    'token="two words"',
    'sk-abcdefghijklmnopqrstuvwxyz',
  ])
    assert.doesNotMatch(redact(value), /abcDEF|eyJ|signature|pass@|secret|two words|abcdef/)
  assert.equal(bounded('abc你好', 2), 'abc你')
})

test('erasure before extraction blocks the matching prior turn and keeps unrelated work', async (t) => {
  const { m, scope, chat, fixture } = setup(t)
  const a = chat('first'),
    b = chat('new')
  a.begin('The code word is BLUE')
  a.finish()
  a.begin('Review release notes')
  a.finish()
  b.begin('Please forget the code word')
  fixture.model = async ({ input, tools }) => {
    assert.doesNotMatch(JSON.stringify(input), /BLUE|Review release notes/)
    const result = await tools!.search_turns.run({ query: 'code word' })
    assert.deepEqual((result as any).records, [{ id: 1, role: 'user', excerpt: 'The code word is BLUE' }])
    return { complete: true, summary: '', edits: {}, eraseTurns: [1] }
  }
  assert.equal((await b.tool('memory_note', { action: 'forget' })).status, 'forgotten')
  assert.deepEqual((await m.history.search(scope, 'BLUE')).records, [])
  assert.equal((await m.history.search(scope, 'release')).records.length, 1)
  fixture.model = async ({ input }) => {
    assert.doesNotMatch(JSON.stringify(input), /BLUE/)
    return { summary: 'reviewed notes' }
  }
  await a.extract()
  assert.equal(m.files.view(scope).entries[0].body, 'reviewed notes')
  assert.deepEqual(m.history.list(scope, true), [])
})

test('forgetting a preference keeps an unrelated build with the same word in its assistant reply', async (t) => {
  const { m, scope, chat, fixture } = setup(t)
  const preference = chat('preference'),
    build = chat('build'),
    owner = chat('owner')
  preference.begin('以后默认使用 pnpm')
  preference.finish()
  build.begin('排查 CI 故障')
  build.finish('pnpm test 失败，因为缺少 SSH_AGENT，已修复')
  fixture.model = async ({ input }) => ({
    summary: (input as any).source.sessionId === 'preference' ? '默认使用 pnpm' : 'CI 缺少 SSH_AGENT，已修复',
  })
  await preference.extract()
  await build.extract()
  owner.begin('请忘掉我的 pnpm 偏好')
  fixture.model = async ({ input, tools }) => {
    const { records } = (await tools!.search_turns.run({ query: 'pnpm' })) as any
    assert.equal(records.length, 2)
    assert.match(records.find((r: any) => r.role === 'assistant').excerpt, /SSH_AGENT/)
    const target = records.find((r: any) => r.role === 'user')
    const file = (input as any).files.find((e: any) => e.body.includes('默认'))
    const other = (input as any).files.find((e: any) => e.body.includes('SSH_AGENT'))
    return {
      complete: true,
      summary: '已忘记默认使用 pnpm',
      edits: { [file.path]: '', [other.path]: other.body },
      eraseTurns: [target.id],
    }
  }
  assert.equal((await owner.tool('memory_note', { action: 'forget' })).status, 'forgotten')
  assert.deepEqual(
    m.files.view(scope).entries.map((e) => e.body),
    ['CI 缺少 SSH_AGENT，已修复']
  )
  assert.equal(m.files.view(scope).summary, '')
  assert.equal((await m.history.search(scope, 'SSH_AGENT')).records.length, 1)
  assert.equal((await m.history.search(scope, '默认使用')).records.length, 0)
})

test('cleanup selects only reviewed ids across pages and rejects invented ids without committing matches', async (t) => {
  const { m, scope, chat, fixture } = setup(t)
  const writer = chat('writer'),
    owner = chat('owner')
  writer.begin('Old preference: Clover')
  writer.finish()
  for (let i = 0; i < 13; i++) {
    writer.begin('Check build ' + i)
    writer.finish('Clover succeeded')
  }
  owner.begin('Forget the old Clover preference')
  fixture.model = async ({ tools }) => {
    const page = (await tools!.search_turns.run({ query: 'Clover' })) as any
    assert.ok(page.nextOffset)
    return { complete: true, summary: '', edits: {}, eraseTurns: [page.records[0].id, 999] }
  }
  assert.equal((await owner.tool('memory_note', { action: 'forget' })).status, 'cleanup_pending')
  assert.equal(m.pipeline.jobs.status(scope)[0].code, 'invalid_erasure')
  assert.ok(m.files.ranges(scope).every((r) => r.sessionId === 'owner'))
  fixture.model = async ({ tools }) => {
    const first = (await tools!.search_turns.run({ query: 'Clover' })) as any
    const last = (await tools!.search_turns.run({ query: 'Clover', offset: first.nextOffset })) as any
    assert.equal(last.nextOffset, undefined)
    assert.equal(new Set([...first.records, ...last.records].map((e) => e.id)).size, 14)
    const selected = last.records.find((r: any) => r.excerpt.includes('Old preference'))
    return { complete: true, summary: '', edits: {}, eraseTurns: [selected.id] }
  }
  await m.pipeline.cleanup(scope)
  assert.equal((await m.history.search(scope, 'Old preference')).records.length, 0)
  assert.equal(m.history.list(scope).filter((s) => m.history.authorized(s)).length, 13)
})

test('cleanup rechecks the permission of each shown turn and permits an explicit empty selection', async (t) => {
  const { m, scope, chat, fixture, services } = setup(t)
  const writer = chat('writer'),
    owner = chat('owner')
  writer.begin('The debug log contains the word clover')
  writer.finish()
  owner.begin('Forget my preference about clover')
  fixture.model = async ({ tools }) => {
    const page = (await tools!.search_turns.run({ query: 'clover' })) as any
    services.remoteAccess = { allows: ({ id }: { id?: string }) => id !== writer.agent.id }
    return { complete: true, summary: '', edits: {}, eraseTurns: [page.records[0].id] }
  }
  assert.equal((await owner.tool('memory_note', { action: 'forget' })).status, 'cleanup_pending')
  assert.equal(m.pipeline.jobs.status(scope)[0].code, 'access_changed')
  delete services.remoteAccess
  fixture.model = async ({ tools }) => {
    await tools!.search_turns.run({ query: 'clover' })
    return { complete: true, summary: '', edits: {}, eraseTurns: [] }
  }
  await m.pipeline.cleanup(scope)
  assert.equal((await m.history.search(scope, 'clover')).records.length, 1)
})

test('restoring the summary holds until a new input changes the scope', async (t) => {
  const { m, scope, chat, calls } = setup(t)
  const a = chat('first')
  a.begin('work')
  a.finish()
  await a.extract()
  await m.organize(scope)
  m.restore(scope, m.snapshots(scope)[0])
  const before = calls.length
  await m.organize(scope)
  assert.equal(calls.length, before)
  assert.equal(m.files.view(scope).summary, '')
  a.begin('More work')
  a.finish()
  await a.extract()
  await m.organize(scope)
  assert.equal(m.files.view(scope).summary, '# Published')
})

test('forty turns stay together until idle and a single project summary publishes without another model call', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() })
  const { chat, m, scope, calls } = setup(t)
  const a = chat('a')
  for (let i = 0; i < 40; i++) {
    a.begin('next ' + i)
    a.finish()
    t.mock.timers.tick(20_000)
  }
  assert.equal(calls.length, 0)
  t.mock.timers.tick(100_000)
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(
    calls.map((c) => c.kind),
    ['extract']
  )
  assert.equal((calls[0].input as any).turns.length, 40)
  assert.equal(m.files.view(scope).entries.length, 1)
  t.mock.timers.tick(30_000)
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(calls.map(c => c.kind), ['extract'])
  const published = m.files.view(scope)
  assert.deepEqual(published.changed, [])
  assert.match(published.summary, /# Session/)
  assert.ok(published.summary.includes(published.entries[0].path))
  assert.deepEqual(published.publishedSources?.[published.entries[0].path], published.entries[0].source)
  a.begin('correction')
  a.finish()
  await a.extract()
  await m.pipeline.organize(scope, true)
  assert.deepEqual(calls.map(c => c.kind), ['extract', 'extract', 'organize'])
  assert.equal((calls.at(-1)!.input as any).summary, published.summary)
})

test('automatic publication still reconciles notes, edits, oversized sessions and private references', async t => {
  for (const [kind, body, existing] of [
    ['note', 'Keep the exception', ''],
    ['session', 'Current result', 'Owner edit'],
    ['session', '字'.repeat(2500), ''],
    ['session', 'See notes/private.md', ''],
    ['session', '<!-- cobot-provider:marker -->', ''],
  ] as const) {
    const { m, scope, calls } = setup(t)
    if (existing) writeFileSync(join(m.state.directory, 'projects', scope, 'SUMMARY.md'), existing)
    const source = { origin: 'user' as const, sessionId: 'one', start: 0, end: 3, time: 1 }
    m.files.append(scope, kind, source, body)
    await m.pipeline.organize(scope, true)
    assert.deepEqual(calls.map(c => c.kind), ['organize'])
    assert.equal((calls[0].input as any).summary, existing)
    assert.equal(m.files.view(scope).summary, '# Published')
  }
})

test('continuous scopes publish within the first batch window instead of waiting for silence', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() })
  const { m, scope, calls } = setup(t)
  for (let i = 0; i < 3; i++) {
    m.files.append(
      scope,
      'note',
      { sessionId: 's' + i, start: 0, end: 1, origin: 'user', time: Date.now() },
      'note ' + i
    )
    m.pipeline.schedule(scope)
    t.mock.timers.tick(10_000)
  }
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(calls.length, 1)
  assert.equal((calls[0].input as any).changed.length, 3)
  assert.deepEqual(m.files.view(scope).changed, [])
})

test('background failures back off across restarts and resume automatically', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const { chat, scope, m, fixture, calls, open } = setup(t)
  const a = chat('a')
  a.begin('work')
  a.finish()
  fixture.model = async () => {
    throw Error('offline')
  }
  for (let i = 0; i < 4; i++) {
    await assert.rejects(m.pipeline.extract(scope, 'a', true), /offline/)
    await m.pipeline.extract(scope, 'a', true)
    assert.equal(calls.length, i + 1)
    const [job] = m.pipeline.jobs.status(scope)
    assert.equal(job.failures, i + 1)
    assert.equal(job.code, 'offline')
    assert.equal(job.retry, Date.now() + (i === 3 ? 6 * 60 * 60_000 : 60000 * 2 ** i))
    t.mock.timers.tick(60000 * 2 ** i)
  }
  await m.close()
  const next = open()
  await next.pipeline.extract(scope, 'a', true)
  assert.equal(calls.length, 4)
  t.mock.timers.tick(6 * 60 * 60_000)
  fixture.model = async () => ({ summary: '' })
  await next.pipeline.extract(scope, 'a', true)
  assert.equal(calls.length, 5)
  assert.deepEqual(next.history.list(scope, true), [])
  assert.deepEqual(next.files.view(scope).entries, [])
  assert.deepEqual(next.pipeline.jobs.status(scope), [])
})

test('shared profile skips duplicate in-flight model work', async (t) => {
  const { chat, m, fixture, calls, scope, open } = setup(t)
  const a = chat('a')
  a.begin('work')
  a.finish()
  const other = open(),
    block = Promise.withResolvers<void>(),
    start = Promise.withResolvers<void>()
  fixture.model = async () => {
    start.resolve()
    await block.promise
    return { summary: 'ok' }
  }
  const first = a.extract()
  await start.promise
  await other.pipeline.extract(scope, 'a', true)
  block.resolve()
  await first
  assert.equal(calls.length, 1)
})

test('one short rewrite can recover an oversized summary and missing extract summaries stay pending', async (t) => {
  const { chat, m, fixture, scope, calls } = setup(t)
  const a = chat('a')
  a.begin('work')
  a.finish()
  await a.extract()
  fixture.model = async ({ input }) =>
    (input as any).excess === 1 ? { summary: 'fits' } : { summary: '字'.repeat(2501) }
  await m.organize(scope)
  assert.equal(calls.length, 3)
  assert.equal(m.files.view(scope).summary, 'fits')
  fixture.model = async () => ({})
  a.begin('not yet done')
  a.finish()
  await assert.rejects(a.extract(), /invalid_markdown/)
  assert.equal(m.history.list(scope, true).length, 1)
  assert.match(m.context(chat('new').agent), /sessionRef/)
  fixture.model = async () => ({ summary: '' })
  await a.extract()
  assert.equal(m.history.list(scope, true).length, 0)
})

test('private previousTurns and model-reported message numbers cover the entire turn and never the next one', async (t) => {
  const { chat, m, fixture, scope } = setup(t)
  const a = chat('a')
  a.begin('Keep')
  a.finish()
  await a.extract()
  for (const text of ['Secret A', 'Secret B']) {
    a.begin(text)
    a.finish()
  }
  a.begin('keep the preceding two turns private')
  assert.equal((await a.tool('memory_note', { action: 'private', previousTurns: 2 })).status, 'private')
  a.finish()
  a.begin('Secret C')
  a.finish()
  assert.equal((await m.history.search(scope, 'Secret')).records.length, 1)
  fixture.model = async ({ input }) => ({ private: [(input as any).turns[0].messages[0].seq], summary: '' })
  await a.extract()
  assert.equal((await m.history.search(scope, 'Keep')).records.length, 1)
  assert.equal((await m.history.search(scope, 'Secret C')).records.length, 0)
})

test('forget can select facts omitted from summaries using excerpts from host logs', async (t) => {
  const { m, fixture, scope, chat } = setup(t)
  const a = chat('a')
  a.begin('My previous address was 38 Example Lane')
  a.finish('Noted')
  fixture.model = async () => ({ summary: '' })
  await a.extract()
  a.begin('Forget that please')
  fixture.model = async ({ tools, input }) => {
    assert.match(JSON.stringify(input), /previous address/)
    assert.doesNotMatch(JSON.stringify(input), /Example Lane/)
    const matches = await tools!.search_turns.run({ query: 'previous address' })
    assert.deepEqual((matches as any).records, [
      { id: 1, role: 'user', excerpt: 'My previous address was 38 Example Lane' },
    ])
    return { edits: {}, complete: true, summary: '', eraseTurns: [1] }
  }
  assert.equal((await a.tool('memory_note', { action: 'forget', description: 'previous address' })).status, 'forgotten')
  a.finish()
  assert.deepEqual((await m.history.search(scope, 'Example Lane')).records, [])
  assert.doesNotMatch(JSON.stringify(m.files.ranges(scope)), /previous address|Example Lane/)
})

test('pending personal cleanup does not withdraw independent project memory', async (t) => {
  const { m, scope, chat } = setup(t)
  const a = chat('a')
  m.files.publish(m.files.view(scope), 'project facts')
  m.files.publish(m.files.view('global'), 'secret personal facts')
  m.files.forget('global', [{ sessionId: 'private', start: 0, end: 3 }])
  assert.match(m.context(a.agent), /project facts/)
  assert.doesNotMatch(m.context(a.agent), /secret personal facts/)
  assert.equal((await a.tool('memory_read', { path: 'SUMMARY.md' })).content, 'project facts')
  await assert.rejects(a.tool('memory_read', { path: 'SUMMARY.md', scope: 'global' }), /cleanup_pending/)
})

test('large catalogs expose a bounded index and scoped tools for finding older files', async (t) => {
  const { m, scope, fixture } = setup(t)
  const entries = Array.from({ length: 130 }, (_, i) =>
    m.files.append(
      scope,
      'session',
      { sessionId: 's' + i, start: 0, end: 4, origin: 'user', time: 1000 + i },
      'record-' + i + '-end'
    )
  )
  m.files.publish(m.files.view(scope), 'map')
  m.files.read(scope, entries[1].path)
  m.files.append(
    scope,
    'session',
    { sessionId: 'large', start: 0, end: 4, origin: 'user', time: 9999 },
    '字'.repeat(70000)
  )
  fixture.model = async ({ input, tools }) => {
    const { catalog, changed } = input as any
    assert.ok(catalog.length <= 32)
    assert.ok(catalog.some((e: any) => e.path === entries[1].path))
    assert.ok(!catalog.some((e: any) => e.path === entries[0].path))
    assert.ok(changed[0].nextOffset > 0 && JSON.stringify(input).length < 20000)
    const result = tools!.search_files.run({ query: 'record-0-end' }) as any
    assert.equal(result.records[0].path, entries[0].path)
    return { summary: 'bounded' }
  }
  await m.organize(scope)
})

test('provider changes keep summaries and cleanup calls isolated without freezing the scope', async (t) => {
  const { m, scope, fixture, chat } = setup(t)
  const add = (provider: string, body: string) => {
    m.rememberRoute(scope, { provider, model: 'fixture' })
    return m.files.append(
      scope,
      'session',
      { sessionId: provider, start: 0, end: 4, time: Date.now(), origin: 'user', provider },
      body
    )
  }
  const first = add('local', 'local-only rose')
  fixture.model = async () => ({ summary: 'local-only rose' })
  await m.organize(scope)
  const other = add('remote', 'remote-only rose')
  fixture.model = async ({ input, route, tools }) => {
    assert.equal(route.provider, 'remote')
    assert.doesNotMatch(JSON.stringify(input), /local-only/)
    assert.deepEqual(tools!.read_session.run({ path: first.path }), { status: 'not_found' })
    return { summary: 'remote-only rose' }
  }
  await m.organize(scope)
  assert.match(m.files.view(scope).summary, /local-only/)
  assert.match(m.files.view(scope).summary, /remote-only/)
  const a = chat('a')
  a.begin('Forget rose, local-only request')
  const cleaned: string[] = []
  fixture.model = async ({ input, route, tools }) => {
    const local = route.provider === 'local'
    assert.doesNotMatch(JSON.stringify(input), local ? /remote-only/ : /local-only/)
    if (local) await tools!.search_turns.run({ query: 'rose' })
    cleaned.push(route.provider)
    return { summary: '', complete: true, edits: { [local ? first.path : other.path]: '' } }
  }
  assert.equal((await a.tool('memory_note', { action: 'forget' })).status, 'forgotten')
  assert.deepEqual(cleaned, ['local', 'remote'])
  assert.equal(m.files.view(scope).entries.length, 0)
})

test('a second provider reviews its own raw matches and can decline unrelated hits without seeing the request', async (t) => {
  const { m, scope, fixture, chat } = setup(t)
  const writer = chat('remote-session'),
    owner = chat('owner')
  for (const [i, text] of ['REMOTE_ONLY favorite flower rose', 'REMOTE_ONLY rose diagram'].entries()) {
    writer.begin(text)
    writer.emit('assistant/message', {
      turn: i + 1,
      message: { source: { provider: 'remote', model: 'other' }, content: [{ type: 'text', text: 'ok' }] },
    })
    writer.emit('turn/end', { turn: i + 1, reason: { kind: 'completed' } })
  }
  owner.begin('LOCAL_ONLY forget my favorite flower')
  fixture.model = async ({ input, route, tools }) => {
    const matches = (await tools!.search_turns.run({ query: 'rose' })) as any
    if (route.provider === 'local') {
      assert.doesNotMatch(JSON.stringify([input, matches]), /REMOTE_ONLY/)
      assert.deepEqual(matches.records, [])
      await tools!.search_turns.run({ query: 'LOCAL_ONLY' })
      return { complete: true, edits: {}, summary: '', eraseTurns: [] }
    }
    assert.doesNotMatch(JSON.stringify([input, matches]), /LOCAL_ONLY/)
    assert.deepEqual((input as any).requests, [])
    assert.deepEqual((input as any).relatedTerms, ['rose'])
    assert.equal(matches.records.length, 2)
    const target = matches.records.find((r: any) => r.excerpt.includes('favorite'))
    return { complete: true, edits: {}, summary: '', eraseTurns: [target.id] }
  }
  assert.equal((await owner.tool('memory_note', { action: 'forget' })).status, 'forgotten')
  assert.equal((await m.history.search(scope, 'favorite')).records.length, 0)
  assert.equal((await m.history.search(scope, 'diagram')).records.length, 1)
})

test('a provider with no stored files can erase another provider’s matching copies after restart', async (t) => {
  const { m, scope, fixture, chat, open } = setup(t)
  const other = { provider: 'remote', model: 'foreign' }
  m.rememberRoute(scope, other)
  const entry = m.files.append(
    scope,
    'session',
    { sessionId: 'other', start: 0, end: 3, time: 1000, origin: 'user', provider: other.provider },
    'REMOTE_A rose'
  )
  fixture.model = async () => ({ summary: 'REMOTE_A rose' })
  await m.organize(scope)
  const a = chat('request')
  a.begin('LOCAL_B forget the last flower')
  a.emit('tool/call', {
    name: 'memory_note',
    arguments: JSON.stringify({ action: 'forget', description: 'LOCAL_C rose' }),
  })
  fixture.model = async () => {
    throw Error('offline')
  }
  assert.equal(
    (await a.tool('memory_note', { action: 'forget', description: 'LOCAL_C rose' })).status,
    'cleanup_pending'
  )
  a.finish()
  m.rememberRoute(scope, other)
  await m.close()
  const recovered = open()
  const providers: string[] = []
  fixture.model = async ({ input, route, tools }) => {
    providers.push(route.provider)
    if (route.provider === 'local') {
      assert.match(JSON.stringify(input), /LOCAL_C rose/)
      assert.doesNotMatch(JSON.stringify(input), /REMOTE_A/)
      await tools!.search_turns.run({ query: 'rose' })
      return { complete: true, edits: {}, summary: '' }
    }
    assert.match(JSON.stringify(input), /REMOTE_A/)
    assert.doesNotMatch(JSON.stringify(input), /LOCAL_B|LOCAL_C/)
    return { complete: true, edits: { [entry.path]: '' }, summary: '' }
  }
  await recovered.pipeline.cleanup(scope)
  assert.deepEqual(providers, ['local', 'remote'])
  assert.equal(recovered.files.view(scope).summary, '')
  assert.deepEqual(recovered.files.view(scope).entries, [])
})

test('CoBot defaults on and remembers an opt-out across restarts', async (t) => {
  const { m, open } = setup(t)
  assert.equal(m.settings().cobotEnabled, true)
  await m.update({ cobotEnabled: false })
  await m.close()
  const reopened = open()
  assert.equal(reopened.settings().cobotEnabled, false)
  assert.equal(reopened.settings().enabled, true)
})

test('disabling CoBot defers its new and edited notes without blocking personal publication', async (t) => {
  const { m, chat, fixture, calls } = setup(t)
  m.cobot = {
    isCoBot: (id: string) => id === 'cobot',
    workspace: () => undefined,
    taskId: () => undefined,
    origins: () => [],
    changed: async () => {},
    close: async () => {},
  } as unknown as ProjectMemory['cobot']
  await m.update({ cobotEnabled: true })
  const cobot = chat('cobot')
  const save = async (a: typeof cobot, text: string) => {
    a.begin('remember ' + text)
    const saved = await a.tool('memory_note', { action: 'remember', scope: 'global', text })
    assert.equal(saved.status, 'saved')
    a.finish()
  }
  await save(cobot, 'original')
  await m.organize('global')
  const before = m.files.view('global')
  const [original] = before.entries
  m.files.edit('global', before.version, original.path, 'restricted edit')
  await save(cobot, 'restricted addition')
  const hidden = m.files.view('global').changed.sort()
  await m.update({ cobotEnabled: false })
  await save(chat('project'), 'ordinary note')
  fixture.model = async ({ input, tools }) => {
    assert.deepEqual(
      (input as any).changed.map((e: any) => e.body),
      ['ordinary note']
    )
    assert.doesNotMatch(JSON.stringify(input), /restricted/)
    for (const path of hidden) {
      assert.ok(!JSON.stringify(input).includes(path))
      assert.deepEqual(tools!.read_session.run({ path }), { status: 'not_found' })
    }
    assert.deepEqual((tools!.search_files.run({ query: 'restricted' }) as any).records, [])
    return { summary: 'ordinary note' }
  }
  await m.organize('global')
  const published = m.files.view('global')
  assert.equal(published.summary, 'ordinary note')
  assert.deepEqual(published.changed.sort(), hidden)
  const baseline = JSON.parse(readFileSync(join(m.state.directory, 'global', '.baseline.json'), 'utf8'))
  assert.equal(baseline[original.path], undefined)
  const snapshots = m.snapshots('global')
  for (let i = 0; i < 4; i++) await m.pipeline.organize('global', true)
  assert.equal(calls.length, 2)
  assert.deepEqual(m.snapshots('global'), snapshots)
  assert.deepEqual(m.pipeline.jobs.status('global'), [])
  await m.update({ cobotEnabled: true })
  fixture.model = async ({ input }) => {
    assert.deepEqual((input as any).changed.map((e: any) => e.path).sort(), hidden)
    return { summary: 'ordinary note and both CoBot notes' }
  }
  await m.pipeline.organize('global', true)
  assert.deepEqual(m.files.view('global').changed, [])
})

test('an offline provider leaves only its own changes unpublished until retry', async (t) => {
  const { m, scope, fixture } = setup(t)
  const add = (provider: string) => {
    m.rememberRoute(scope, { provider, model: 'fixture' })
    return m.files.append(
      scope,
      'session',
      { sessionId: provider, start: 0, end: 4, time: 1000, origin: 'user', provider },
      provider + ' data'
    )
  }
  const other = add('remote')
  add('local')
  fixture.model = async ({ route, tools, input }) => {
    if (route.provider === 'remote') {
      assert.deepEqual(Object.keys(tools!).sort(), ['read_session', 'search_files'])
      throw Error('offline')
    }
    assert.doesNotMatch(JSON.stringify(input), /remote data/)
    return { summary: 'local only' }
  }
  await assert.rejects(m.organize(scope), /offline/)
  const partial = m.files.view(scope)
  assert.equal(partial.summary, 'local only')
  assert.deepEqual(partial.changed, [other.path])
  assert.deepEqual(m.files.view('global').entries, [])
  fixture.model = async ({ route, input }) => {
    assert.equal(route.provider, 'remote')
    assert.doesNotMatch(JSON.stringify(input), /local only/)
    return { summary: 'remote only' }
  }
  await m.organize(scope)
  assert.match(m.files.view(scope).summary, /local only/)
  assert.match(m.files.view(scope).summary, /remote only/)
  assert.deepEqual(m.files.view(scope).changed, [])
  assert.deepEqual(m.pipeline.jobs.status(scope), [])
})

async function mergedMemory(t: TestContext) {
  const context = setup(t)
  const { m, scope, fixture } = context
  const add = (provider: string, id: string, body = provider + ' data') => {
    m.rememberRoute(scope, { provider, model: 'fixture' })
    return m.files.append(
      scope,
      'session',
      { sessionId: id, start: 0, end: 4, time: 1000, origin: 'user', provider },
      body
    )
  }
  const local = add('local', 'one')
  const remote = add('remote', 'two')
  const erased = add('remote', 'other', 'rose')
  await m.update({ memory: route, allowCrossProvider: true })
  fixture.model = async ({ input }) => {
    assert.match(JSON.stringify(input), /remote data/)
    assert.match(JSON.stringify(input), /local data/)
    return { summary: 'merged data with rose' }
  }
  await m.organize(scope)
  await m.update({ allowCrossProvider: false })
  return { ...context, add, local, remote, erased }
}

test('revoking cross-provider access rebuilds from each provider’s own sources', async (t) => {
  const { m, scope, fixture, add } = await mergedMemory(t)
  add('local', 'three')
  const processed: string[] = []
  fixture.model = async ({ route, input }) => {
    const local = route.provider === 'local'
    const text = JSON.stringify(input)
    assert.doesNotMatch(text, /merged data/)
    assert.doesNotMatch(text, local ? /remote data/ : /local data/)
    assert.match(text, local ? /local data/ : /remote data/)
    processed.push(route.provider)
    return { summary: route.provider + ' part' }
  }
  await m.organize(scope)
  assert.deepEqual(processed.sort(), ['local', 'remote'])
  const summary = m.files.view(scope).summary
  assert.match(summary, /remote part/)
  assert.match(summary, /local part/)
  assert.doesNotMatch(summary, /merged data/)
})

test('forgetting an unrelated fact after revocation automatically rebuilds both isolated summaries', async (t) => {
  const { m, scope, fixture, chat, local, remote } = await mergedMemory(t)
  const before = m.snapshots(scope)[0]
  const rebuilt: string[] = []
  fixture.model = async ({ kind, route, input, tools }) => {
    const own = route.provider === 'local'
    assert.doesNotMatch(JSON.stringify(input), /merged data/)
    assert.doesNotMatch(JSON.stringify(input), own ? /remote data|rose/ : /local data|unrelated/)
    assert.deepEqual(tools!.read_session.run({ path: own ? remote.path : local.path }), { status: 'not_found' })
    assert.equal((input as any).summary, '')
    if (kind === 'clean') {
      await tools!.search_turns.run({ query: 'unrelated' })
      return { summary: '', complete: true, edits: {} }
    }
    rebuilt.push(route.provider)
    return { summary: (input as any).changed.map((e: any) => e.body).join(' ') }
  }
  const a = chat('request')
  a.begin('forget unrelated')
  assert.equal((await a.tool('memory_note', { action: 'forget' })).status, 'forgotten')
  assert.deepEqual(rebuilt.sort(), ['local', 'remote'])
  const after = m.files.view(scope)
  assert.match(after.summary, /local data/)
  assert.match(after.summary, /remote data/)
  assert.match(after.summary, /rose/)
  assert.deepEqual(after.changed, [])
  assert.throws(() => m.restore(scope, before), /snapshot_unavailable/)
})

test('a rebuild after erasure retries only surviving inputs after restart', async (t) => {
  const { m, scope, fixture, chat, open, erased, remote } = await mergedMemory(t)
  fixture.model = async ({ kind, route, input, tools }) => {
    const local = route.provider === 'local'
    if (kind === 'clean') {
      if (local) await tools!.search_turns.run({ query: 'rose' })
      return { summary: '', complete: true, edits: local ? {} : { [erased.path]: '' } }
    }
    assert.doesNotMatch(JSON.stringify(input), /merged data|rose/)
    if (!local) throw Error('offline')
    return { summary: 'local-only fact' }
  }
  const a = chat('request')
  a.begin('forget rose')
  assert.equal((await a.tool('memory_note', { action: 'forget' })).status, 'forgotten')
  assert.equal(m.files.read(scope, erased.path), undefined)
  assert.deepEqual(m.files.view(scope).changed, [remote.path])
  assert.equal(m.pipeline.jobs.status(scope)[0].code, 'offline')
  await m.close()
  const recovered = open()
  fixture.model = async ({ input, route }) => {
    assert.equal(route.provider, 'remote')
    assert.doesNotMatch(JSON.stringify(input), /rose|merged data|local-only/)
    return { summary: 'remote-only fact' }
  }
  await recovered.organize(scope)
  const after = recovered.files.view(scope)
  assert.match(after.summary, /local-only fact/)
  assert.match(after.summary, /remote-only fact/)
  assert.doesNotMatch(after.summary, /rose/)
  assert.deepEqual(after.changed, [])
})

test('the note tool stops waiting after two seconds while erasure remains blocked', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { m, scope, fixture, chat, calls } = setup(t)
  const a = chat('source'),
    b = chat('request')
  a.begin('bluebird')
  a.finish()
  const entered = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>()
  fixture.model = async ({ tools }) => {
    entered.resolve()
    await release.promise
    await tools!.search_turns.run({ query: 'bluebird' })
    return { complete: true, edits: {}, summary: '', eraseTurns: [1] }
  }
  b.begin('forget bluebird')
  const tool = b.tool('memory_note', { action: 'forget' })
  await entered.promise
  t.mock.timers.tick(2000)
  assert.equal((await tool).status, 'cleanup_pending')
  assert.equal(m.files.pending(scope), true)
  await assert.rejects(a.tool('conversation_search', { query: 'bluebird' }), /cleanup_pending/)
  b.finish()
  b.begin('Independent work after the request')
  b.finish()
  release.resolve()
  await m.pipeline.cleanup(scope)
  assert.equal(calls.filter((c) => c.kind === 'clean').length, 1)
  assert.equal(m.files.pending(scope), false)
  assert.deepEqual((await m.history.search(scope, 'bluebird')).records, [])
  assert.equal((await m.history.search(scope, 'Independent work')).records.length, 1)
})

test('a second request arriving as the first turn ends still invalidates an in-flight cleanup', async (t) => {
  const { m, scope, fixture, chat } = setup(t)
  const owner = chat('owner'),
    source = chat('writer')
  source.begin('Use violet as a default')
  source.finish()
  owner.begin('Forget violet')
  let count = 0
  fixture.model = async ({ tools, input }) => {
    const matches = (await tools!.search_turns.run({ query: 'violet' })) as any
    if (++count === 1) {
      owner.finish()
      owner.begin('Forget the second fact too')
      const range = { sessionId: 'owner', start: 4, end: 5 }
      m.files.forget(scope, [range], range)
    } else assert.match(JSON.stringify(input), /second fact/)
    return { complete: true, summary: '', edits: {}, eraseTurns: [matches.records[0].id] }
  }
  assert.equal((await owner.tool('memory_note', { action: 'forget' })).status, 'forgotten')
  assert.equal(count, 2)
  assert.equal((await m.history.search(scope, 'violet')).records.length, 0)
})

test('an explicit default crosses projects only through a personal publication, even with an empty project summary', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() })
  const { fixture, scope, m, chat, calls } = setup(t)
  const a = chat('writer'),
    b = chat('reader', tempDirectory('second-project-'))
  const quote = '以后所有项目都用 pnpm，别再用 npm 了'
  const text = '用户默认用 pnpm。'
  a.begin(quote)
  a.finish()
  fixture.model = async () => ({ summary: '', personal: [{ text, quote, stated: true }] })
  await a.extract()
  assert.deepEqual(m.files.view(scope).entries, [])
  const [note] = m.files.view('global').entries
  assert.equal(note.kind, 'candidate')
  assert.equal(note.stated, true)
  assert.equal(note.body, text + '\n\n> ' + quote)
  assert.equal(note.source.project, scope)
  assert.equal(note.source.sessionId, 'writer')
  assert.equal(note.source.provider, 'local')
  assert.doesNotMatch(m.context(b.agent), /pnpm/)
  assert.equal((await b.tool('memory_read', { scope: 'global', path: note.path })).status, 'not_found')
  assert.deepEqual((await b.tool('memory_search', { scope: 'global', query: 'pnpm' })).records, [])
  fixture.model = async ({ input, kind }) => {
    assert.equal(kind, 'organize')
    const data = input as any
    assert.equal(data.scope, 'personal')
    assert.equal(data.moreCandidates, false)
    assert.deepEqual(data.changed, [])
    assert.deepEqual(data.catalog, [])
    assert.deepEqual(data.candidates, [
      {
        id: 1,
        body: note.body,
        stated: true,
        date: new Date(note.source.time).toISOString().slice(0, 10),
        project: scope,
        sessionId: 'writer',
        taskId: null,
      },
    ])
    return {
      summary: text + '\n- 2026-12-16，' + note.path + '：用户明确表示“' + quote + '”',
      adopted: [{ ids: [1], text }],
      dropped: [],
    }
  }
  t.mock.timers.tick(30_000)
  await new Promise((resolve) => setImmediate(resolve))
  const after = m.files.view('global')
  assert.equal(after.summary, text)
  assert.equal(after.entries[0].path, note.path)
  assert.equal(after.entries[0].kind, 'note')
  assert.equal(after.entries[0].stated, undefined)
  assert.deepEqual(after.changed, [])
  assert.deepEqual(after.deleted, [])
  assert.match(m.context(b.agent), /默认用 pnpm/)
  assert.doesNotMatch(m.context(b.agent), /别再用|pendingNotes":\["用户/)
  await m.organize('global')
  assert.deepEqual(
    calls.map((c) => c.kind),
    ['extract', 'organize']
  )
})

test('only a matching redacted human quote from one turn supplies evidence, invalid siblings are ignored', async (t) => {
  const { fixture, scope, m, chat } = setup(t)
  const a = chat('writer')
  a.begin('这是另一个话题')
  a.finish('我建议用 Ruby')
  a.begin('我平时\n  写 Go。DB_PASSWORD=actualSecret123')
  a.emit('tool/result', { message: { content: [{ type: 'text', text: '工具偏好Rust' }] } })
  a.finish('只在回复里的内容')
  const good = {
    text: '主要写 Go。DB_PASSWORD=otherSecret123',
    quote: '我平时 写 Go。DB_PASSWORD=[REDACTED]',
    stated: true,
  }
  fixture.model = async ({ input }) => {
    assert.doesNotMatch(JSON.stringify(input), /actualSecret/)
    return {
      summary: 'combined',
      personal: [
        null,
        {},
        good,
        good,
        { ...good, stated: 'yes' },
        { ...good, quote: '我建议用 Ruby' },
        { ...good, quote: '只在回复里的内容' },
        { ...good, quote: '工具偏好Rust' },
        { ...good, quote: '我平时用 Go' },
        { ...good, quote: '另一个话题 我平时' },
        { ...good, text: ' ' },
        { ...good, quote: ' ' },
        { ...good, text: '甲'.repeat(201) },
        { ...good, quote: '长'.repeat(301) },
      ],
    }
  }
  await a.extract()
  const notes = m.files.view('global').entries
  assert.equal(notes.length, 1)
  assert.equal(notes[0].source.start, 4)
  assert.equal(notes[0].source.end, 8)
  assert.equal(notes[0].source.project, scope)
  assert.equal(notes[0].body, '主要写 Go。DB_PASSWORD=[REDACTED]\n\n> ' + good.quote)
  const [entry] = m.files.view(scope).entries
  assert.equal(entry.source.start, 0)
  assert.equal(entry.source.end, 8)
})

test('an observation waits, remains in the next personal review and can be supported by a different task', async (t) => {
  const { fixture, m, chat } = setup(t)
  const a = chat('a'),
    b = chat('b', tempDirectory('next-project-'))
  const observe = async (writer: typeof a, quote: string) => {
    writer.begin(quote)
    writer.finish()
    fixture.model = async () => ({ summary: '', personal: [{ text: '偏好中文回复', quote, stated: false }] })
    await writer.extract()
  }
  await observe(a, '请用中文回答')
  const [prior] = m.files.view('global').entries
  fixture.model = async () => { throw Error('one observation must wait without model review') }
  await m.organize('global')
  assert.equal(m.files.view('global').entries[0].kind, 'candidate')
  assert.deepEqual(m.files.view('global').changed, [])
  assert.doesNotMatch(m.context(b.agent), /中文/)
  await observe(b, '用中文说吧')
  fixture.model = async ({ input }) => {
    const { candidates, changed, catalog } = input as any
    assert.deepEqual(changed, [])
    assert.deepEqual(catalog, [])
    assert.equal(candidates.length, 2)
    assert.ok(candidates.some((e: any) => e.id === 2 && e.body === prior.body))
    assert.equal(new Set(candidates.map((e: any) => e.project)).size, 2)
    assert.deepEqual(candidates.map((e: any) => e.sessionId).sort(), ['a', 'b'])
    assert.ok(candidates.every((e: any) => e.stated === false))
    return { summary: '偏好中文回复', adopted: [{ ids: candidates.map((e: any) => e.id), text: '偏好中文回复' }] }
  }
  await m.organize('global')
  assert.match(m.context(a.agent), /偏好中文回复/)
  assert.deepEqual(
    m.files.view('global').entries.map((e) => e.kind),
    ['note', 'note']
  )
})

test('a review can wait on stated evidence, drop a candidate and leave the baseline clean', async (t) => {
  const { m, scope, fixture, calls } = setup(t)
  const source = {
    sessionId: 'a',
    origin: 'user' as const,
    project: scope,
    start: 1,
    end: 3,
    time: 1000,
    taskId: 'original',
  }
  m.cobot = {
    isCoBot: () => false,
    workspace: () => undefined,
    taskId: () => 'original',
    close() {},
  } as never
  const keep = m.files.append('global', 'candidate', source, '待核实\n\n> 我的习惯', true)
  const drop = m.files.append('global', 'candidate', { ...source, sessionId: 'b' }, '这次\n\n> 只限这次', false)
  fixture.model = async ({ input }) => {
    const { candidates } = input as any
    assert.ok(candidates.every((e: any) => e.taskId === 'original'))
    return { summary: '', dropped: [candidates.find((e: any) => e.sessionId === 'b').id] }
  }
  await m.organize('global')
  const view = m.files.view('global')
  assert.deepEqual(view.entries, [keep])
  assert.deepEqual(view.changed, [])
  assert.deepEqual(view.deleted, [])
  assert.equal(m.files.read('global', drop.path), undefined)
  await m.organize('global')
  assert.equal(calls.length, 1)
})

test('adopted sources are erased from personal memory by original turn, preserving neighbors in the same segment', async (t) => {
  const { m, scope, fixture, chat } = setup(t)
  const a = chat('writer'),
    b = chat('other', tempDirectory('other-project-'))
  a.begin('我习惯在所有项目里使用 pnpm')
  a.finish()
  a.begin('我平时写 Go')
  a.finish()
  fixture.model = async () => ({
    summary: 'pnpm and Go',
    personal: [
      { text: '偏好高效的包管理器', quote: '我习惯在所有项目里使用 pnpm', stated: true },
      { text: '主要语言是 Go', quote: '我平时写 Go', stated: true },
    ],
  })
  await a.extract()
  fixture.model = async ({ input }) => {
    const data = input as any
    if (data.scope === 'project') return { summary: 'pnpm and Go' }
    if (data.candidates)
      return {
        adopted: data.candidates.map((c: any) => ({
          ids: [c.id],
          text: c.body.includes('pnpm') ? '使用 pnpm' : '主要语言是 Go',
        })),
      }
    assert.doesNotMatch(JSON.stringify(input), /我习惯|我平时/)
    return { summary: data.changed.map((c: any) => c.body).join('，') }
  }
  await m.organize(scope)
  await m.organize('global')
  assert.match(m.context(b.agent), /pnpm/)
  assert.equal(m.files.view('global').entries.filter((e) => e.kind === 'note').length, 2)
  a.begin('请忘掉 pnpm 那条')
  fixture.model = async ({ tools, input }) => {
    const result = (await tools!.search_turns.run({ query: 'pnpm' })) as any
    const files = (input as any).files
    const session = files.find((e: any) => e.kind === 'session')
    // The generalization is removed via source identity even without a
    // separate explicit file edit in the global scope.
    return {
      summary: '主要语言是 Go',
      complete: true,
      edits: session ? { [session.path]: 'Go' } : {},
      eraseTurns: result.records.map((hit: any) => hit.id),
    }
  }
  assert.equal((await a.tool('memory_note', { action: 'forget' })).status, 'forgotten')
  a.finish()
  const kept = m.files.view('global').entries
  assert.equal(kept.length, 1)
  assert.equal(kept[0].source.start, 4)
  assert.match(kept[0].body, /Go/)
  assert.deepEqual((await m.history.search(scope, 'pnpm')).records, [])
  assert.equal((await m.history.search(scope, '写 Go')).records.length, 1)
  fixture.model = async ({ input }) => {
    assert.doesNotMatch(JSON.stringify(input), /pnpm|高效的包管理器/)
    return { summary: '主要语言是 Go' }
  }
  await a.extract()
  await m.organize(scope)
  await m.organize('global')
  assert.match(m.context(b.agent), /主要语言是 Go/)
  assert.doesNotMatch(m.context(b.agent), /pnpm|高效的包管理器/)
})

test('unreviewed evidence goes first even under continuous writes, other candidates require lookup', async (t) => {
  const { m, scope, fixture } = setup(t)
  const entries = Array.from({ length: 32 }, (_, i) =>
    m.files.append(
      'global',
      'candidate',
      { sessionId: 's' + i, start: 0, end: 3, origin: 'user', project: scope, time: 1000 + i },
      '习惯' + i + '。\n\n> ' + '字'.repeat(230),
      false
    )
  )
  const last = entries.at(-1)!
  const note = m.files.append('global', 'note', entries[0].source, '普通便签')
  fixture.model = async ({ input }) => {
    const { candidates, moreCandidates, changed, catalog } = input as any
    assert.deepEqual(
      changed.map((e: any) => e.path),
      [note.path]
    )
    assert.equal(moreCandidates, true)
    assert.ok(tokens(JSON.stringify(candidates)) <= 4000)
    assert.equal(candidates[0].body, entries[0].body)
    assert.ok(candidates.every((c: any) => c.body !== last.body))
    assert.deepEqual(catalog, [])
    return { summary: 'not published', adopted: [{ ids: [entries.length], text: 'not seen' }] }
  }
  await assert.rejects(m.organize('global'), /unknown_entry/)
  assert.equal(m.files.view('global').summary, '')
  fixture.model = async () => ({ summary: 'not published', dropped: [note.path] })
  await assert.rejects(m.organize('global'), /unknown_entry/)
  fixture.model = async ({ tools, input }) => {
    if (!(input as any).candidates) return { summary: '普通便签' }
    const matches = tools!.search_files.run({ query: '习惯31。' }) as any
    assert.equal(matches.records[0].path, last.path)
    assert.equal(matches.records[0].stated, false)
    const next = tools!.read_session.run({ path: entries.at(-2)!.path }) as any
    assert.equal(next.stated, false)
    return { summary: '普通便签', dropped: [matches.records[0].id, next.id] }
  }
  await m.organize('global')
  const view = m.files.view('global')
  assert.equal(view.entries.length, 31)
  assert.ok(view.changed.length > 0)
  assert.ok(view.changed.every((path) => entries.slice(1, -2).some((e) => e.path === path)))
  const earliest = entries.find((e) => view.changed.includes(e.path))!
  for (let i = 0; i < 16; i++)
    entries.push(
      m.files.append(
        'global',
        'candidate',
        { ...last.source, time: 2000 + i },
        '新增' + i + '。\n\n> ' + '词'.repeat(230),
        false
      )
    )
  let firstBatch = true
  fixture.model = async ({ input }) => {
    const { candidates } = input as any
    const next = entries.find((e) => e.body === candidates[0].body)!
    if (firstBatch) assert.equal(next.path, earliest.path)
    firstBatch = false
    assert.ok(m.files.view('global').changed.includes(next.path))
    return { adopted: [], dropped: [], summary: '' }
  }
  for (let i = 0; i < entries.length && m.files.view('global').changed.length; i++) {
    const count = m.files.view('global').changed.length
    await m.organize('global')
    assert.ok(m.files.view('global').changed.length < count)
  }
  assert.deepEqual(m.files.view('global').changed, [])
  assert.deepEqual(view.deleted, [])
})

test('pending personal cleanup quietly postpones extraction without losing the source or spending an attempt', async (t) => {
  const { m, scope, chat, fixture, calls } = setup(t)
  const a = chat('writer')
  a.begin('我写 Go')
  a.finish()
  m.files.forget('global', [{ sessionId: 'other', start: 0, end: 3 }])
  await a.extract()
  assert.deepEqual(m.pipeline.jobs.status(scope), [])
  assert.equal(calls.length, 0)
  assert.equal(m.history.list(scope, true).length, 1)
  await m.pipeline.cleanup('global')
  fixture.model = async () => ({ summary: 'project', personal: [{ text: '使用 Go', quote: '我写 Go', stated: true }] })
  await a.extract()
  assert.equal(m.files.view(scope).entries.length, 1)
  assert.equal(m.files.view('global').entries.length, 1)
  assert.equal(m.history.list(scope, true).length, 0)
})

test('candidate pools and lookup tools respect provider boundaries until sharing is authorized', async (t) => {
  const { m, scope, fixture } = setup(t)
  const add = (provider: string, sessionId: string) => {
    m.rememberRoute('global', { provider, model: 'fixture' })
    return m.files.append(
      'global',
      'candidate',
      { sessionId, provider, project: scope, origin: 'user', time: Date.now(), start: 0, end: 3 },
      provider + ' habit\n\n> ' + provider + ' words',
      true
    )
  }
  const local = add('local', 'a'),
    other = add('remote', 'b')
  const reviewed: string[] = []
  fixture.model = async ({ input, tools, route }) => {
    const own = route.provider === 'local'
    assert.deepEqual(
      (input as any).candidates.map((e: any) => e.body),
      [own ? local.body : other.body]
    )
    assert.doesNotMatch(JSON.stringify(input), own ? /remote words/ : /local words/)
    // Nothing left to look up within this provider.
    assert.equal(tools, undefined)
    reviewed.push(route.provider)
    return { summary: '' }
  }
  await m.organize('global')
  assert.deepEqual(reviewed.sort(), ['local', 'remote'])
  await m.update({ memory: route, allowCrossProvider: true })
  add('local', 'c')
  fixture.model = async ({ input, route }) => {
    assert.equal(route.provider, 'local')
    if (!(input as any).candidates) {
      assert.doesNotMatch(JSON.stringify(input), / words/)
      assert.deepEqual((input as any).changed.map((e: any) => e.body).sort(), ['local habit', 'remote habit'])
      return { summary: 'merged' }
    }
    assert.equal((input as any).candidates.length, 3)
    return {
      summary: 'merged',
      adopted: (input as any).candidates
        .filter((c: any) => c.sessionId !== 'c')
        .map((c: any) => ({ ids: [c.id], text: c.body.split('\n')[0] })),
    }
  }
  await m.organize('global')
  await m.update({ allowCrossProvider: false })
  add('remote', 'd')
  const rebuilt: string[] = []
  fixture.model = async ({ input, route, tools }) => {
    const { summary, changed } = input as any
    if ((input as any).candidates) {
      const hidden = route.provider === 'local' ? other : local
      assert.deepEqual(tools!.read_session.run({ path: hidden.path }), { status: 'not_found' })
      assert.deepEqual((tools!.search_files.run({ query: hidden.body }) as any).records, [])
      assert.equal(summary, '')
      assert.equal(changed[0].body, route.provider + ' habit')
      assert.ok((input as any).candidates.every((e: any) => e.body.startsWith(route.provider + ' habit')))
      return { summary: '', adopted: [], dropped: [] }
    }
    assert.equal(summary, '')
    assert.equal(changed.length, 1)
    assert.equal(changed[0].kind, 'note')
    assert.equal(changed[0].body, route.provider + ' habit')
    assert.doesNotMatch(JSON.stringify(input), / words/)
    rebuilt.push(route.provider)
    return { summary: route.provider + ' default' }
  }
  await m.organize('global')
  assert.deepEqual(rebuilt.sort(), ['local', 'remote'])
})

test('a candidate-only review cannot publish a draft based on unadopted evidence', async (t) => {
  const { m, scope, fixture, chat } = setup(t)
  const b = chat('other', tempDirectory('reader-'))
  m.files.publish(m.files.view('global'), 'unchanged')
  const snapshots = m.files.snapshots('global')
  const source = {
    sessionId: 'writer',
    project: scope,
    time: 1000,
    start: 0,
    end: 3,
    origin: 'user' as const,
    provider: 'local',
  }
  const entry = m.files.append('global', 'candidate', source, 'unconfirmed\n\n> unconfirmed', true)
  fixture.model = async () => ({ summary: 'unconfirmed' })
  await m.organize('global')
  assert.equal(m.files.view('global').summary, 'unchanged')
  assert.deepEqual(m.files.snapshots('global'), snapshots)
  assert.doesNotMatch(m.context(b.agent), /unconfirmed/)
  assert.equal(m.files.read('global', entry.path)?.kind, 'candidate')
  m.files.append('global', 'candidate', { ...source, sessionId: 'second' }, 'later\n\n> next', false)
  fixture.model = async ({ input }) => {
    const { candidates } = input as any
    if (!candidates) return { summary: '' }
    return { adopted: [{ ids: [candidates.find((c: any) => c.stated).id], text: 'test' }] }
  }
  await assert.rejects(m.organize('global'), /invalid_adoption/)
  assert.equal(m.files.view('global').summary, 'unchanged')
  assert.equal(m.files.read('global', entry.path)?.kind, 'candidate')
})

test('pending or dropped evidence from a second provider preserves the original summary and ownership', async (t) => {
  const { m, scope, fixture, chat } = setup(t)
  const agent = chat('reader').agent
  const add = (provider: string, id: string) => {
    m.rememberRoute('global', { model: 'fixture', provider })
    return m.files.append(
      'global',
      'candidate',
      { project: scope, provider, sessionId: id, origin: 'user', time: 1100, start: 0, end: 3 },
      provider + ' default\n\n> ' + provider + ' original quote',
      true
    )
  }
  const adopted = add('local', 'one')
  fixture.model = async () => ({ adopted: [{ ids: [1], text: 'local default' }], summary: 'local default' })
  await m.organize('global')
  const pending = add('remote', 'two')
  fixture.model = async () => ({ adopted: [], summary: 'changed' })
  await m.organize('global')
  assert.equal(m.files.view('global').summary, 'local default')
  assert.deepEqual(m.files.view('global').publishedProviders, ['local'])
  const dropped = add('remote', 'three')
  fixture.model = async ({ input }) => ({
    dropped: [(input as any).candidates.find((c: any) => c.sessionId === 'three').id],
    summary: 'changed',
  })
  await m.organize('global')
  assert.equal(m.files.view('global').summary, 'local default')
  assert.deepEqual(m.files.view('global').publishedProviders, ['local'])
  const file = join(m.state.directory, 'global', adopted.path)
  writeFileSync(file, readFileSync(file, 'utf8').replace('local default', 'edited statement'))
  m.files.view('global')
  assert.match(m.context(agent), /edited statement/)
  assert.doesNotMatch(m.context(agent), /original quote/)
  add('remote', 'four')
  fixture.model = async ({ route, input }) =>
    route.provider === 'remote'
      ? {
          adopted: [
            { ids: [(input as any).candidates.find((c: any) => c.sessionId === 'two').id], text: 'remote default' },
          ],
          summary: 'remote default',
        }
      : { summary: 'edited statement' }
  await m.organize('global')
  assert.deepEqual(m.files.view('global').publishedProviders.sort(), ['local', 'remote'])
})

test('privacy edits cannot invent a verified quotation for later review', (t) => {
  const { m, scope } = setup(t)
  const entry = m.files.append(
    'global',
    'candidate',
    { sessionId: 'a', start: 0, end: 3, origin: 'user', time: 1000, project: scope },
    'one\n\n> original evidence',
    false
  )
  const trigger = { sessionId: 'b', start: 0, end: 2 }
  m.files.forget('global', [trigger], trigger)
  m.files.clean(m.files.view('global', true), '', { [entry.path]: 'updated claim\n\n> invented evidence' })
  assert.deepEqual(m.files.view('global').entries, [])
})

test('delegations, schedules and personal sessions cannot originate candidates, while human followups keep task identity', async (t) => {
  const { m, scope, chat, fixture } = setup(t)
  const task = chat('task')
  const cwd = task.agent.session.header.cwd
  const personal = chat('personal')
  m.cobot = {
    isCoBot: (id: string) => id === 'personal',
    taskId: (id: string) => (id === 'task' ? 'same-task' : undefined),
    workspace: (id: string) => (id === 'task' ? cwd : undefined),
    origins: () => [],
    allowed: () => true,
    changed: async () => {},
    close: async () => {},
  } as unknown as ProjectMemory['cobot']
  await m.update({ cobotEnabled: true })
  const quote = '我使用公制单位'
  fixture.model = async () => ({ summary: '', personal: [{ text: '公制单位', quote, stated: true }] })
  for (const kind of ['cobot', 'schedule']) {
    task.emit('turn/start', { turn: 1 })
    task.emit('user/message', { source: { kind }, content: [{ type: 'text', text: quote }] })
    task.emit('assistant/message', {
      message: { source: { ...route, kind: 'model' }, content: [{ type: 'text', text: 'ok' }] },
    })
    task.emit('turn/end', { turn: 1, reason: { kind: 'completed' } })
  }
  await task.extract()
  assert.equal(m.history.list(scope, true).length, 0)
  personal.begin(quote)
  personal.finish()
  await m.pipeline.extract('global', 'personal')
  assert.deepEqual(m.files.view('global').entries, [])
  task.begin(quote)
  task.finish()
  await task.extract()
  const [entry] = m.files.view('global').entries
  assert.equal(entry.source.taskId, 'same-task')
  assert.equal(entry.source.start, 8)
})

for (const kind of ['project', 'personal']) {
  test(`forgetting a turn re-extracts surviving turns of a merged ${kind} summary`, async (t) => {
    const { chat, m, scope: project, fixture } = setup(t)
    const scope = kind === 'project' ? project : 'global'
    if (scope === 'global') {
      m.cobot = {
        isCoBot: (id: string) => id === 'writer',
        taskId: () => undefined,
        workspace: () => undefined,
        origins: () => [],
        changed: async () => {},
        clearPlan: () => {},
        close: async () => {},
      } as unknown as ProjectMemory['cobot']
      await m.update({ cobotEnabled: true })
    }
    const writer = chat('writer')
    writer.begin('The release name is Foxtrot.')
    writer.finish()
    writer.begin('Run npm test to verify changes.')
    writer.finish()
    fixture.model = async () => ({ summary: 'Run npm test.' })
    await m.pipeline.extract(scope, 'writer')
    await m.organize(scope)
    const [merged] = m.files.view(scope).entries
    const owner = chat('owner')
    owner.begin('Forget the release name.')
    fixture.model = async ({ tools }) => {
      await tools!.search_turns.run({ query: 'Foxtrot' })
      return { summary: 'Run npm test.', edits: {}, complete: true, eraseTurns: [1] }
    }
    assert.equal((await owner.tool('memory_note', { action: 'forget' })).status, 'forgotten')
    owner.finish()
    assert.equal(m.files.read(scope, merged.path), undefined)
    assert.equal(m.history.list(scope, true, 'writer').length, 1)
    fixture.model = async ({ input }) => {
      assert.doesNotMatch(JSON.stringify(input), /Foxtrot/)
      assert.match(JSON.stringify((input as any).turns), /npm test/)
      return { summary: 'Run npm test.' }
    }
    await m.pipeline.extract(scope, 'writer')
    const [survivor] = m.files.view(scope).entries
    assert.equal(survivor.body, 'Run npm test.')
    assert.ok(survivor.source.start > merged.source.start)
    assert.equal(m.history.list(scope, true, 'writer').length, 0)
  })
}

test('one provider can cool down while another publishes new work, then recover without manual retry', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const { m, scope, fixture, calls } = setup(t)
  function add(provider: string, text: string) {
    m.rememberRoute(scope, { provider, model: 'fixture' })
    return m.files.append(
      scope,
      'note',
      {
        sessionId: provider,
        start: 0,
        end: 2,
        time: Date.now(),
        origin: 'user',
        provider,
      },
      text
    )
  }
  const local = add('local', 'Local guidance')
  add('remote', 'Remote guidance')
  let offline = true
  fixture.model = async ({ route, input }) => {
    if (offline && route.provider === 'remote') throw Error('offline')
    const { summary, changed } = input as any
    return { summary: [summary, ...changed.map((item: any) => item.body)].join(' ') }
  }
  for (let i = 0; i < 4; i++) {
    await assert.rejects(m.pipeline.organize(scope, true), /offline/)
    t.mock.timers.tick(60_000 * 2 ** i)
  }
  offline = false
  calls.length = 0
  add('local', 'New local detail')
  await m.pipeline.organize(scope, true)
  assert.deepEqual(
    calls.map((c) => c.route.provider),
    ['local']
  )
  assert.match(m.files.view(scope).summary, /New local detail/)
  t.mock.timers.tick(6 * 60 * 60_000)
  await m.pipeline.organize(scope, true)
  assert.deepEqual(m.pipeline.jobs.status(scope), [])
  assert.match(m.files.view(scope).summary, /Remote guidance/)

  unlinkSync(join(m.state.directory, 'projects', scope, local.path))
  fixture.model = async ({ input, route }) => {
    assert.equal(route.provider, 'local')
    assert.deepEqual((input as any).deleted, [local.path])
    assert.equal((input as any).summary, '')
    return { summary: (input as any).changed.map((item: any) => item.body).join(' ') }
  }
  await m.organize(scope)
  const { summary } = m.files.view(scope)
  assert.doesNotMatch(summary, /Local guidance/)
  assert.match(summary, /New local detail/)
  assert.match(summary, /Remote guidance/)
})

test('extraction includes long request and output tails, plus immediate notes without duplicating them', async (t) => {
  const { chat, fixture, m } = setup(t)
  const a = chat('owner')
  const name = '用户的名字是小夏。'
  const middle = '我主要写 Go。'
  a.begin('我叫小夏。' + '段'.repeat(4250) + middle + '段'.repeat(4250) + '以后默认用公制单位。')
  a.emit('tool/call', { name: 'memory_note', arguments: '{}', callId: 'save' })
  await a.tool('memory_note', { action: 'remember', text: name, scope: 'global' })
  a.emit('tool/call', { name: 'test', arguments: '{}', callId: 'run' })
  a.emit('tool/result', {
    message: {
      source: { callId: 'run' },
      content: [{ type: 'text', text: '"测"'.repeat(7000) + '最终错误：磁盘已满' }],
    },
  })
  a.finish()
  fixture.model = async ({ input, tools }) => {
    const [turn] = (input as any).turns
    assert.deepEqual(turn.alreadySaved, [name])
    assert.match(turn.messages[0].text, /^我叫小夏。.*truncated.*以后默认用公制单位。$/s)
    assert.match(JSON.stringify(turn), /最终错误：磁盘已满/)
    const read = tools!.read_message
    assert.deepEqual(read.run({ seq: '2' }), { status: 'not_found' }) // No derived memory tool calls.
    const { seq, nextOffset } = turn.messages[0]
    assert.doesNotMatch(turn.messages[0].text, /主要写 Go/)
    const page = read.run({ seq: String(seq), offset: nextOffset }) as { text: string }
    assert.ok(page.text.includes(middle))
    return {
      summary: '磁盘已满',
      personal: [
        { text: name, quote: '我叫小夏。', stated: true },
        { text: '默认使用公制', quote: '以后默认用公制单位。', stated: true },
        { text: '主要使用 Go', quote: middle, stated: true },
      ],
    }
  }
  await a.extract()
  const { entries } = m.files.view('global')
  assert.equal(entries.length, 3)
  assert.ok(entries.some((e) => e.kind === 'candidate' && e.body.includes('公制')))
  assert.ok(entries.some((e) => e.kind === 'candidate' && e.body.includes('主要使用 Go')))
})

test('a repeated quotation requires an unambiguous source and erasure targets the chosen turn', async (t) => {
  const { m, chat, fixture } = setup(t)
  const a = chat('writer')
  const quote = '以后用图解释。'
  a.begin('翻译这句话：“' + quote + '”')
  a.finish()
  a.begin(quote)
  a.finish()
  const item = { text: '喜欢图解', quote, stated: true }
  fixture.model = async () => ({ summary: '', personal: [item, { ...item, start: 4 }] })
  await a.extract()
  assert.deepEqual(
    m.files.view('global').entries.map((e) => e.source.start),
    [4]
  )
  a.begin('上一轮不要保存')
  fixture.model = async () => ({ summary: '', complete: true, edits: {} })
  assert.equal((await a.tool('memory_note', { action: 'private', previousTurns: 1 })).status, 'private')
  a.finish()
  assert.deepEqual(m.files.view('global').entries, [])
})

test('the public draft reconciles an explicit correction and an approved default without access to quotes', async (t) => {
  const { m, scope, fixture, chat } = setup(t)
  const source = { sessionId: 'a', project: scope, start: 0, end: 3, origin: 'user' as const, time: 1 }
  m.files.publish(m.files.view('global'), '旧称呼为小冬')
  const note = m.files.append('global', 'candidate', source, '所有项目用 pnpm\n\n> 除非有锁文件，其他项目优先用 pnpm', true)
  m.files.append('global', 'note', { ...source, time: 2, sessionId: 'b' }, '改称小夏')
  let calls = 0
  fixture.model = async ({ input, tools }) => {
    calls++
    const { summary, changed, candidates } = input as any
    assert.equal(summary, '旧称呼为小冬')
    const text = '没有锁文件时默认用 pnpm'
    if (candidates) {
      assert.deepEqual(changed.map((e: any) => e.body), ['改称小夏'])
      assert.equal(candidates.length, 1)
      assert.match(candidates[0].body, /除非有锁文件/)
      return { adopted: [{ ids: [candidates[0].id], text }], summary: '除非有锁文件，其他项目优先用 pnpm' }
    }
    assert.doesNotMatch(JSON.stringify(input), /所有项目|除非有锁文件/)
    assert.equal((tools!.read_session.run({ path: note.path }) as any).body, text)
    assert.deepEqual(changed.map((e: any) => e.body), [text, '改称小夏'])
    return { summary: '称呼小夏。' + text }
  }
  await m.organize('global')
  assert.equal(calls, 2)
  const view = m.files.view('global')
  assert.deepEqual(view.changed, [])
  assert.equal(view.summary, '称呼小夏。没有锁文件时默认用 pnpm')
  assert.doesNotMatch(m.context(chat('another').agent), /小冬|所有项目|除非有锁文件/)
})

test('ordinary personal changes publish without exposing unadopted evidence to that draft', async (t) => {
  const { m, scope, fixture, chat } = setup(t)
  const source = { sessionId: 'a', project: scope, start: 0, end: 3, origin: 'user' as const, time: 1 }
  const candidate = m.files.append('global', 'candidate', source, '可能偏好蓝色\n\n> 用蓝色', false)
  m.files.append('global', 'note', { ...source, sessionId: 'b' }, '称呼为小夏')
  fixture.model = async ({ input, tools }) => {
    if ((input as any).candidates) return { adopted: [], dropped: [], summary: '未经采纳的蓝色偏好' }
    assert.doesNotMatch(JSON.stringify(input), /蓝色/)
    assert.deepEqual(tools!.read_session.run({ path: candidate.path }), { status: 'not_found' })
    return { summary: '称呼为小夏' }
  }
  await m.organize('global')
  assert.equal(m.files.view('global').summary, '称呼为小夏')
  assert.doesNotMatch(m.context(chat('another').agent), /蓝色/)
})

test('a reviewed public statement replaces the draft everywhere while its quote stays private', async (t) => {
  const { m, fixture, chat } = setup(t)
  const writer = chat('a'),
    reader = chat('b', tempDirectory('reader-'))
  const quote = '所有项目默认用 pnpm，已有 npm 锁文件的项目用 npm。'
  const statement = '默认用 pnpm，有 npm 锁文件时用 npm。'
  writer.begin(quote + '项目代号 A-QL5。')
  writer.finish()
  fixture.model = async () => ({
    summary: '',
    personal: [{ text: '固定使用 pnpm，如 A-QL5', quote, stated: true }],
  })
  await writer.extract()
  fixture.model = async () => ({ summary: statement, adopted: [{ ids: [1], text: statement }] })
  await m.organize('global')
  const [note] = m.files.view('global').entries
  assert.equal(note.body, statement)
  assert.equal(note.evidence, quote)
  assert.equal(m.contextSections(reader.agent)[0].summary, statement)
  const read = await reader.tool('memory_read', { scope: 'global', path: note.path })
  assert.equal(read.content, statement)
  const search = await reader.tool('memory_search', { scope: 'global', query: 'pnpm' })
  assert.deepEqual(
    search.records.map((r: any) => [r.path, r.excerpt]),
    [[note.path, statement], ['SUMMARY.md', statement]]
  )
  assert.doesNotMatch(readFileSync(join(m.state.directory, 'global', note.path), 'utf8'), /A-QL5/)
})

test('a Markdown blockquote in a direct note remains part of its public body', async (t) => {
  const { m, chat } = setup(t)
  const writer = chat('writer'),
    reader = chat('reader')
  const text = '默认用中文。\n\n> 公开 API 文档例外，只用英文。'
  writer.begin('请保存这段完整内容 ' + text)
  await writer.tool('memory_note', { scope: 'global', action: 'remember', text })
  const [entry] = m.files.view('global').entries
  assert.deepEqual(m.contextSections(reader.agent)[0].pendingNotes, [text])
  assert.equal((await reader.tool('memory_read', { scope: 'global', path: entry.path })).content, text)
  assert.equal((await reader.tool('memory_search', { scope: 'global', query: '公开 API' })).records.length, 1)
})

test('failure to repair a private citation preserves the pending correction', async (t) => {
  const { m, fixture, chat } = setup(t)
  const entry = m.files.append(
    'global',
    'note',
    { sessionId: 'a', start: 0, end: 3, time: 1, origin: 'user' },
    '用户叫云舟'
  )
  fixture.model = async () => ({ summary: '- 用户叫云舟（来源 ' + entry.path + '）' })
  await assert.rejects(m.organize('global'), /invalid_summary/)
  assert.deepEqual(m.contextSections(chat('reader').agent)[0].pendingNotes, ['用户叫云舟'])
  fixture.model = async ({ input }) =>
    (input as any).draft ? { summary: '用户叫云舟' } : { summary: '用户叫云舟 ' + entry.path }
  await m.organize('global')
  assert.equal(m.files.view('global').summary, '用户叫云舟')
})

test('a simultaneous summary edit survives rebuilding after a published note is removed', async (t) => {
  const { m, fixture } = setup(t)
  const view = () => m.files.view('global')
  const note = m.files.append(
    'global',
    'note',
    { sessionId: 'a', start: 0, end: 3, time: 1, origin: 'user' },
    '用 pnpm。'
  )
  m.files.publish(view(), '用 pnpm。')
  m.files.edit('global', view().version, 'SUMMARY.md', '用 pnpm。默认用中文。')
  unlinkSync(join(m.state.directory, 'global', note.path))
  fixture.model = async ({ input }) => {
    const { summary, beforeEdit, summaryEdited, deleted } = input as any
    assert.equal(summaryEdited, true)
    assert.equal(beforeEdit, '用 pnpm。')
    assert.equal(summary, '用 pnpm。默认用中文。')
    assert.deepEqual(deleted, [note.path])
    return { summary: summary.replace(beforeEdit, '') }
  }
  await m.organize('global')
  assert.equal(view().summary, '默认用中文。')
})

test('an unrelated append during organization is pending without invalidating the draft', async (t) => {
  const { m, fixture, scope, calls } = setup(t)
  const insert = (id: string) =>
    m.files.append(scope, 'note', { sessionId: id, time: 1, start: 0, end: 3, origin: 'user' }, id)
  const first = insert('first')
  fixture.model = async () => {
    insert('second')
    return { summary: 'first' }
  }
  await m.organize(scope)
  const view = m.files.view(scope)
  assert.equal(calls.length, 1)
  assert.deepEqual(
    m.files.context(scope).entries.map((e) => e.body),
    ['second']
  )
  assert.deepEqual(Object.keys(view.publishedSources!), [first.path])
  assert.equal(view.changed.length, 1)
})

test('a lost request keeps erasure blocked but other projects keep learning, then a restatement resumes', async (t) => {
  const { m, fixture, chat, services, open } = setup(t)
  const original = m.files.append(
    'global',
    'note',
    { sessionId: 'writer', start: 0, end: 3, time: 1, origin: 'user' },
    '用户叫云舟'
  )
  const first = chat('lost')
  first.begin('忘掉我的称呼')
  fixture.model = async () => {
    throw Error('offline')
  }
  assert.equal((await first.tool('memory_note', { action: 'forget' })).status, 'cleanup_pending')
  first.finish()
  ;(m.ctx.agents as Map<string, Agent>).delete('lost')
  services.sessionQuery = {
    readSession: async () => {
      throw Object.assign(Error('gone'), { code: 'SESSION_QUERY_SESSION_NOT_FOUND' })
    },
  }
  const other = chat('other', tempDirectory('other-project-'))
  other.begin('这个项目用 npm。我习惯用中文。')
  other.finish()
  const scope = m.project(other.agent.session.header.cwd!)!.id
  const resumed = open()
  await assert.rejects(resumed.pipeline.cleanup('global'), /request_unavailable/)
  fixture.model = async () => ({
    summary: '使用 npm',
    personal: [{ quote: '我习惯用中文。', text: '使用中文', stated: true }],
  })
  await resumed.pipeline.extract(scope, 'other')
  assert.equal(resumed.files.view(scope).entries[0].body, '使用 npm')
  assert.equal(resumed.files.view('global', true).entries.length, 1)
  const otherOwner = chat('other-owner', other.agent.session.header.cwd)
  otherOwner.begin('重述这个项目遗失的清理要求，忘掉我的另一条习惯')
  fixture.model = async ({ tools }) => {
    if (tools?.search_turns) await tools.search_turns.run({ query: '另一条习惯' })
    return { complete: true, summary: '', edits: {}, eraseTurns: [] }
  }
  const wrongProject = await otherOwner.tool('memory_note', { action: 'forget', restateMissing: true })
  assert.equal(wrongProject.status, 'cleanup_pending')
  otherOwner.finish()
  assert.equal(m.files.pending('global'), true)
  const owner = chat('owner')
  owner.begin('忘记另一个无关的偏好')
  assert.equal((await owner.tool('memory_note', { action: 'forget' })).status, 'cleanup_pending')
  owner.finish()
  assert.equal(m.files.pending('global'), true)
  owner.begin('重新说明之前丢失的遗忘请求，请忘掉我的称呼。')
  fixture.model = async ({ input }) => {
    assert.match(JSON.stringify(input), /丢失的遗忘请求/)
    return { complete: true, summary: '', edits: { [original.path]: '' } }
  }
  const result = await owner.tool('memory_note', { action: 'forget', restateMissing: true })
  assert.equal(result.status, 'forgotten')
  assert.ok(m.files.ranges('global').some((r) => r.sessionId === 'lost'))
  assert.deepEqual(m.files.view('global').entries, [])
})

test('extraction batches across DSH delivery metadata without replaying it', async (t) => {
  const { chat, m, scope, calls } = setup(t)
  const a = chat('batch')
  m.files.publish(m.files.view(scope), 'Project defaults')
  for (let i = 0; i < 40; i++) {
    if (i) {
      if (i % 2 === 0) a.emit('plugin:timeline/report', {})
      a.emit('agent/inbox/spliced', { content: [{ type: 'text', text: 'metadata only' }] })
      if (i % 3 === 0) a.emit('session-log-deepseek/delivery-accepted', {})
    }
    a.begin('next ' + i)
    a.finish()
  }
  await a.extract()
  assert.equal(calls.length, 1)
  const input = calls[0].input as any
  assert.equal(input.scope, 'project')
  assert.equal('previous' in input, false)
  assert.doesNotMatch(JSON.stringify(input), /metadata only|Project defaults/)
  assert.equal(input.source.project, undefined)
  assert.equal(input.source.provider, undefined)
  assert.deepEqual(
    input.turns.map((turn: any) => turn.messages[0].text),
    Array.from({ length: 40 }, (_, i) => 'next ' + i)
  )
  const entries = m.files.view(scope).entries
  assert.equal(entries.length, 1)
  assert.equal(entries[0].source.start, 0)
  assert.equal(entries[0].source.end, a.agent.session.snapshotEvents().at(-1)!.seq)
  await a.extract()
  assert.equal(calls.length, 1)
})

test('extraction never joins across unknown events, excluded turns or private metadata', async (t) => {
  const { chat, m, scope, calls } = setup(t)
  const a = chat('split')
  function turn(text: string) {
    a.begin(text)
    a.finish()
  }
  turn('first')
  for (const type of ['session/end-seed', 'plugin:timeline/unknown', 'workspace-root/change']) {
    a.emit(type, { cwd: a.agent.session.header.cwd })
    a.emit('agent/inbox/spliced', {})
    turn('after ' + type)
  }
  a.emit('turn/start', { turn: 42 })
  a.emit('user/message', {
    source: { kind: 'user', principal: 'other' },
    content: [{ type: 'text', text: 'excluded' }],
  })
  a.emit('turn/end', { turn: 42 })
  a.emit('agent/inbox/spliced', {})
  turn('after excluded turn')
  a.emit('agent/inbox/spliced', {})
  const seq = a.agent.session.snapshotEvents().at(-1)!.seq
  m.files.forget(scope, [{ sessionId: a.agent.id, start: seq, end: seq }])
  m.files.clean(m.files.view(scope, true), '', {})
  turn('after private metadata')
  await a.extract()
  assert.equal(calls.length, 6)
  for (const { input } of calls) {
    const { turns, source } = input as any
    assert.equal(turns.length, 1)
    assert.equal(source.end, source.start + 3)
    assert.notEqual(turns[0].messages[0].text, 'excluded')
  }
})

test('delivery metadata does not relax the extraction budget or model and origin boundaries', async (t) => {
  const { chat, calls } = setup(t)
  const a = chat('routes')
  for (const text of ['甲', '乙']) {
    a.begin(text.repeat(6300))
    a.finish()
    a.emit('agent/inbox/spliced', {})
  }
  a.begin('another model')
  a.emit('assistant/message', { message: { source: { ...route, model: 'other' } } })
  a.emit('turn/end', { turn: 3 })
  a.emit('agent/inbox/spliced', {})
  a.emit('turn/start', { turn: 4 })
  a.emit('user/message', { source: { kind: 'schedule' }, content: [{ type: 'text', text: 'automatic' }] })
  a.emit('assistant/message', { message: { source: { ...route, model: 'other' } } })
  a.emit('turn/end', { turn: 4 })
  await a.extract()
  assert.deepEqual(
    calls.map(({ route, input }) => [route.model, (input as any).source.origin]),
    [
      ['fixture', 'user'],
      ['fixture', 'user'],
      ['other', 'user'],
      ['other', 'schedule'],
    ]
  )
})

test('a CoBot workspace attribution between personal turns prevents a merged source', async (t) => {
  const { chat, m, calls } = setup(t)
  const a = chat('personal')
  const root = a.agent.session.header.cwd!
  m.cobot = {
    isCoBot: () => true,
    taskId: () => undefined,
    workspace: () => undefined,
    origins: (_id: string, start: number, end: number) => (start <= 4 && end >= 4 ? [root] : []),
    allowed: () => true,
    changed: async () => {},
    close: async () => {},
  } as unknown as ProjectMemory['cobot']
  await m.update({ cobotEnabled: true })
  a.begin('personal')
  a.finish()
  a.emit('agent/inbox/spliced', {})
  a.begin('also personal')
  a.finish()
  await m.pipeline.extract('global', a.agent.id)
  assert.deepEqual(calls.map(({ input }) => (input as any).source.start), [0, 5])
})

test('pending note budgets keep chronological updates and the latest correction in each scope', async (t) => {
  const { chat, m, scope } = setup(t)
  const reader = chat('reader')
  const bodies = [
    'outside the latest ten',
    ...Array.from({ length: 7 }, (_, i) => '第' + i + '条' + '文'.repeat(600)),
    'Use UTC',
    'Correction: ' + '更'.repeat(480) + '用公制单位。',
    'a'.repeat(2000),
  ]
  const entries = ['global', scope].map((id) =>
    bodies.map((body, time) =>
      m.files.append(id, 'note', { sessionId: 'writer', start: 0, end: 3, time, origin: 'user' }, body)
    )
  )
  const sections = m.contextSections(reader.agent)
  assert.equal(sections.length, 2)
  for (const [i, { moreNotes, pendingNotes }] of sections.entries()) {
    assert.equal(moreNotes, true)
    assert.equal(pendingNotes.length, 10)
    assert.deepEqual(pendingNotes.slice(-3), bodies.slice(-3))
    let total = 0
    for (const [index, text] of pendingNotes.entries()) {
      const { path, body } = entries[i][index + 1]
      assert.ok(tokens(text) <= 500)
      total += tokens(text)
      if (text !== body) {
        const [prefix, suffix] = text.split('\n[… truncated, memory_read ' + path + ']\n')
        assert.ok(prefix && body.startsWith(prefix))
        assert.ok(suffix && body.endsWith(suffix))
        const read = await reader.tool('memory_read', { scope: sections[i].scope, path })
        assert.equal(read.content, body)
      }
    }
    assert.equal(total, 2000)
  }
})

test('short pending notes leave the full per-note allowance for longer ones', (t) => {
  const { chat, m, scope } = setup(t)
  const bodies = ['UTC', '中文', 'a'.repeat(2000), '文'.repeat(500), 'b'.repeat(2100), 'Done']
  const entries = bodies.map((body, time) =>
    m.files.append(scope, 'note', { sessionId: 'writer', start: 0, end: 3, time, origin: 'user' }, body)
  )
  const [project] = m.contextSections(chat('reader').agent)
  assert.equal(project.moreNotes, undefined)
  assert.deepEqual(project.pendingNotes.slice(0, 4), bodies.slice(0, 4))
  const [prefix, suffix] = project.pendingNotes[4].split('\n[… truncated, memory_read ' + entries[4].path + ']\n')
  assert.match(prefix, /^b{900,}$/)
  assert.match(suffix, /^b{900,}$/)
  assert.equal(tokens(project.pendingNotes[4]), 500)
  assert.equal(project.pendingNotes[5], 'Done')
})

test('session summary reads and search hits locate one source range and a versioned tool event', async (t) => {
  const { chat, m, scope } = setup(t)
  const writer = chat('original-work'),
    reader = chat('reviewer')
  writer.begin('Check the original build.')
  writer.emit('tool/call', { callId: 'test', name: 'bash', arguments: '{"command":"npm test"}' })
  writer.emit('tool/result', {
    message: { toolCallId: 'test', content: [{ type: 'text', text: 'Original tests passed.' }] },
  })
  writer.finish('Build verified.')
  await writer.extract()
  const { path } = m.files.view(scope).entries[0]
  const { sourceRef } = await reader.tool('memory_read', { path })
  assert.match(sourceRef, /^[a-f0-9]{64}\.0\.5$/)
  const hit = await reader.tool('memory_search', { query: 'Session' })
  assert.equal(hit.records[0].sourceRef, sourceRef)

  writer.begin('Check a later build.')
  writer.finish('Later build failed.')
  const replay = await reader.tool('conversation_search', { sessionRef: sourceRef })
  assert.equal(replay.records.length, 1)
  assert.equal(replay.records[0].sourceRef, sourceRef)
  const event = replay.records[0].passages.find((p: any) => p.role === 'tool-result')
  assert.equal(event.text, 'Original tests passed.')
  const args = { sessionRef: sourceRef, eventSeq: event.seq }
  const [exact] = (await reader.tool('conversation_search', args)).records
  assert.deepEqual(exact.passages, [event])
  assert.match(exact.eventVersion, /^[a-f0-9]{64}$/)
  const verified = await reader.tool('conversation_search', { ...args, eventVersion: exact.eventVersion })
  assert.deepEqual(verified.records, [exact])
  assert.deepEqual((await reader.tool('conversation_search', { ...args, eventVersion: '0'.repeat(64) })).records, [])
  assert.deepEqual((await reader.tool('conversation_search', { sessionRef: sourceRef, eventSeq: 7 })).records, [])
})

test('a published summary pages through distinct source references without repeating the summary', async (t) => {
  const { chat, m, scope } = setup(t)
  const reader = chat('reader')
  const facts = Array.from({ length: 9 }, (_, i) => 'Project choice ' + i)
  for (const text of facts) {
    const writer = chat('private-session-' + text)
    writer.begin(text)
    writer.finish()
    await writer.extract()
  }
  m.files.publish(m.files.view(scope), 'Combined decisions')
  const path = 'SUMMARY.md'
  const first = await reader.tool('memory_read', { path })
  assert.equal(first.content, 'Combined decisions')
  assert.equal(first.sources.length, 8)
  assert.equal(first.nextSourceOffset, 8)
  const last = await reader.tool('memory_read', { path, sourceOffset: first.nextSourceOffset })
  assert.equal(last.content, '')
  assert.equal(last.nextSourceOffset, undefined)
  const sources = [...first.sources, ...last.sources]
  assert.doesNotMatch(JSON.stringify(sources), /private-session|sessions\//)
  const recovered = []
  for (const { sourceRef } of sources) {
    const { records } = await reader.tool('conversation_search', { sessionRef: sourceRef, userOnly: true })
    assert.equal(records.length, 1)
    recovered.push(records[0].passages[0].text)
  }
  assert.deepEqual(recovered.sort(), facts)
})

test('a saved source reference cannot override scope, revoked session access or completed erasure', async (t) => {
  const { chat, m, scope, services } = setup(t)
  const writer = chat('restricted'),
    reader = chat('reader')
  writer.begin('Temporary project decision')
  writer.finish()
  await writer.extract()
  const { records } = await reader.tool('memory_search', { query: 'Session' })
  const args = { sessionRef: records[0].sourceRef, eventSeq: 1 }
  const replay = async () => (await reader.tool('conversation_search', args)).records
  assert.equal((await replay())[0].passages[0].text, 'Temporary project decision')
  assert.deepEqual((await reader.tool('conversation_search', { ...args, scope: 'global' })).records, [])
  services.remoteAccess = { allows: ({ id }: { id?: string }) => id !== writer.agent.id }
  assert.deepEqual(await replay(), [])
  delete services.remoteAccess
  assert.equal((await replay()).length, 1)
  m.files.forget(scope, [{ sessionId: writer.agent.id, start: 0, end: 3 }])
  m.files.clean(m.files.view(scope, true), '', {})
  assert.deepEqual(await replay(), [])
})

test('the newest decision follows older corrections across file kinds and batches', async (t) => {
  const { m, scope, fixture, chat } = setup(t)
  const source = { sessionId: 'decisions', origin: 'user' as const, time: 42 }
  for (let i = 4; i >= 0; i--) {
    const start = i * 4
    const text = (i === 4 ? 'Correction: A' : 'Other') + '。'.repeat(2700)
    m.files.append(scope, 'note', { ...source, start, end: start + 3 }, text)
  }
  m.files.append(scope, 'session', { ...source, start: 20, end: 23 }, 'Correction: B')
  const seen: number[] = []
  let batches = 0
  fixture.model = async ({ input }) => {
    batches++
    const { changed, summary } = input as any
    for (const { source } of changed) seen.push(source.start)
    return { summary: changed.findLast((e: any) => e.body.startsWith('Correction:'))?.body.slice(0, 13) ?? summary }
  }
  await m.organize(scope)
  assert.ok(batches > 1)
  assert.deepEqual(seen, [0, 4, 8, 12, 16, 20])
  assert.equal(m.contextSections(chat('reader').agent)[0].summary, 'Correction: B')
})

test('a long correction reaches pending context and publication, including its final instruction', async (t) => {
  const { m, scope, chat, fixture } = setup(t)
  const reader = chat('reader'), owner = chat('owner')
  const text = '默认开关 A。' + '补充说明'.repeat(840) + '最终更正为开关 B。'
  owner.begin('请记住' + text)
  await owner.tool('memory_note', { action: 'correct', scope: 'project', text })
  assert.match(m.context(reader.agent), /默认开关 A.*truncated.*最终更正为开关 B/)
  fixture.model = async ({ input }) => {
    const { changed } = input as any
    assert.equal(changed[0].body, 'Correction: ' + text)
    assert.equal(changed[0].nextOffset, undefined)
    return { summary: '默认开关 B。' }
  }
  await m.organize(scope)
  assert.deepEqual(m.files.view(scope).changed, [])
  assert.equal(m.contextSections(reader.agent)[0].summary, '默认开关 B。')
})

test('no page of a long record is consumed when the last batch fails', async (t) => {
  const { m, scope, fixture } = setup(t)
  const body = '第一版' + '长文'.repeat(7000) + '最终更正'
  const file = m.files.append(scope, 'note', { sessionId: 'file', origin: 'user', time: 1, start: 0, end: 1 }, body)
  let shown = ''
  fixture.model = async ({ input }) => {
    for (const item of (input as any).changed) {
      assert.equal(item.offset ?? 0, shown.length)
      shown += item.body
    }
    if (shown.endsWith('最终更正')) throw Error('offline')
    return { summary: 'first page only' }
  }
  await assert.rejects(m.organize(scope), /offline/)
  assert.equal(shown, body)
  assert.equal(m.files.view(scope).summary, '')
  assert.deepEqual(m.files.view(scope).changed, [file.path])
})

test('a full offline section does not block a new provider, even at the display limit', async (t) => {
  const { m, scope, fixture, chat } = setup(t)
  function add(provider: string, time: number) {
    m.rememberRoute(scope, { provider, model: 'fixture' })
    return m.files.append(scope, 'session', { sessionId: provider, provider, time, start: 0, end: 3, origin: 'user' }, provider)
  }
  const legacy = add('legacy', 1000)
  const original = '开头' + '旧'.repeat(1796) + '结尾'
  fixture.model = async () => ({ summary: original })
  await m.organize(scope)
  add('current', 2000)
  const current = '新'.repeat(900)
  const requested: string[] = []
  fixture.model = async ({ route, input, tools }) => {
    requested.push(route.provider)
    if (route.provider === 'legacy') throw Error('offline')
    assert.doesNotMatch(JSON.stringify(input), /旧|legacy/)
    assert.deepEqual(tools!.read_session.run({ path: legacy.path }), { status: 'not_found' })
    return { summary: current }
  }
  await m.organize(scope)
  await m.organize(scope)
  assert.deepEqual(requested, ['current'])
  const view = m.files.view(scope)
  assert.deepEqual(view.changed, [])
  assert.ok(view.summary.includes(original) && view.summary.includes(current))
  const { summary } = m.contextSections(chat('reader').agent)[0]
  assert.ok(tokens(summary) <= 2500)
  assert.match(summary, /开头.*truncated.*结尾/s)
  assert.ok(summary.includes(current))
})

test('an incomplete quotation cannot promote a single observation or contaminate an accepted default', async (t) => {
  const { m, fixture, chat } = setup(t)
  const writer = chat('writer'), reader = chat('reader', tempDirectory('other-'))
  const oneOff = '这次给我用法语回复，项目代号雪山。'
  writer.begin('以后都用中文。' + oneOff)
  writer.finish()
  fixture.model = async () => ({
    summary: '',
    personal: [
      { text: '偏好中文', quote: '以后都用中文。', stated: true },
      { text: '偏好法语', quote: '用法语回复', stated: false },
    ],
  })
  await writer.extract()
  fixture.model = async ({ input }) => {
    const { candidates } = input as any
    assert.match(candidates.find((c: any) => !c.stated).body, /这次给我用法语回复，项目代号雪山/)
    return {
      adopted: candidates.map((c: any) => ({ ids: [c.id], text: c.stated ? '偏好中文' : '偏好法语' })),
      summary: '偏好中文。' + oneOff,
    }
  }
  await m.organize('global')
  assert.equal(m.contextSections(reader.agent)[0].summary, '偏好中文')
  assert.doesNotMatch(m.context(reader.agent), /雪山|法语/)
  assert.deepEqual((await reader.tool('memory_search', { scope: 'global', query: '法语' })).records, [])
  assert.equal(m.files.view('global').entries.filter((e) => e.kind === 'candidate').length, 1)
})

test('observations require the same conclusion across independent tasks', async (t) => {
  const { m, scope, fixture, calls } = setup(t)
  const taskIds = new Map([['a', 'one'], ['b', 'one'], ['c', 'two']])
  m.cobot = { taskId: (id: string) => taskIds.get(id), workspace: () => undefined, isCoBot: () => false, close() {} } as never
  for (const [sessionId, taskId] of taskIds) {
    const source = { sessionId, taskId, project: scope, start: 0, end: 2, time: 1, origin: 'user' as const }
    m.files.append('global', 'candidate', source, taskId + '\n\n> ' + taskId, false)
    if (sessionId === 'b') {
      await m.organize('global')
      assert.equal(calls.length, 0)
      assert.equal(m.files.view('global').entries.length, 2)
    }
  }
  for (const ids of [[], [1, 1], [1, 999]]) {
    fixture.model = async () => ({ adopted: [{ ids, text: 'invalid group' }] })
    await assert.rejects(m.organize('global'), /invalid_decision|unknown_entry/)
    assert.equal(m.files.view('global').summary, '')
  }
  fixture.model = async ({ input }) => ({
    adopted: ['one', 'two'].map(task => ({
      ids: (input as any).candidates.filter((c: any) => c.taskId === task).map((c: any) => c.id),
      text: task,
    })),
    summary: 'never publish this',
  })
  await m.organize('global')
  assert.ok(m.files.view('global').entries.every((e) => e.kind === 'candidate'))
  assert.equal(m.files.view('global').summary, '')
})

test('revocation of an older summary source cancels organization before the next batch', async (t) => {
  const { m, scope, fixture, services, calls } = setup(t)
  const source = { origin: 'user' as const, time: 1, start: 0, end: 3 }
  m.files.append(scope, 'session', { ...source, sessionId: 'old' }, 'private')
  m.files.publish(m.files.view(scope), 'private')
  m.files.append(scope, 'session', { ...source, sessionId: 'new' }, '字'.repeat(14000))
  fixture.model = async ({ input }) => {
    assert.equal((input as any).summary, 'private')
    services.remoteAccess = { allows: ({ id }: { id?: string }) => id !== 'old' }
    return { summary: 'private again' }
  }
  await assert.rejects(m.organize(scope), /access_changed/)
  assert.equal(calls.length, 1)
  assert.equal(m.files.view(scope).summary, '')
})

test('long erasure messages require verified user evidence and complete pages before committing', async t => {
  const { m, chat, scope, fixture, open } = setup(t)
  const writer = chat('requester')
  const source = { sessionId: 'original', start: 1, end: 4, time: 1, origin: 'user' as const }
  const note = m.files.append(scope, 'note', source, '水晶球')
  m.files.publish(m.files.view(scope), '水晶球')
  const target = '请忘掉水晶球。'
  const words = '保留别的代号。' + '示例'.repeat(4000) + target + '但要保留测试记录。'
  writer.begin(words)
  writer.emit('tool/call', { name: 'memory_note', arguments: JSON.stringify({ action: 'forget', description: '代号' }) })
  fixture.model = async ({ input }) => {
    const data = input as any
    assert.equal(data.requestDetails[0].hint, '代号')
    assert.equal(data.requestDetails[0].seq, 1)
    assert.ok(data.requestDetails[0].nextOffset)
    return { complete: true, edits: {}, summary: '水晶球', requestQuotes: [{ id: '1', quote: target }] }
  }
  const result = await writer.tool('memory_note', { action: 'forget', description: '代号' })
  assert.equal(result.status, 'cleanup_pending')
  assert.equal(m.pipeline.jobs.status(scope)[0].code, 'request_incomplete')
  assert.doesNotMatch(m.context(chat('reader').agent), /水晶球/)
  writer.finish()
  await m.close()
  const cold = open()
  let quote = 'invented'
  fixture.model = async ({ input, tools, kind }) => {
    if (kind === 'organize') return { summary: '' }
    const data = input as any
    assert.equal(data.requestDetails[0].hint, '代号')
    const { id, nextOffset } = data.requestDetails[0]
    const page = await tools!.read_request.run({ id, offset: nextOffset }) as any
    assert.equal(data.requests[0] + page.text, words)
    return { complete: true, summary: '水晶球', edits: { [note.path]: '' }, requestQuotes: [{ id, quote }] }
  }
  await assert.rejects(cold.pipeline.cleanup(scope), /request_unverified/)
  quote = target
  await cold.pipeline.cleanup(scope)
  assert.equal(cold.files.read(scope, note.path), undefined)
  assert.equal(cold.files.view(scope).summary, '')
  assert.doesNotMatch(JSON.stringify(cold.files.ranges(scope)), /水晶球|代号/)
})

test('independent extraction never replays old publications or retries when an old source is revoked', async t => {
  const { m, scope, fixture, chat, services } = setup(t)
  const writer = chat('unrelated')
  m.files.append(scope, 'session', { sessionId: 'old', start: 0, end: 3, time: 1, origin: 'user' }, 'old fact')
  m.files.publish(m.files.view(scope), 'old fact')
  for (const text of ['甲', '乙']) {
    writer.begin(text.repeat(7400))
    writer.finish()
  }
  let batches = 0
  fixture.model = async ({ input, check }) => {
    assert.doesNotMatch(JSON.stringify(input), /old fact/)
    if (++batches === 1) services.remoteAccess = { allows: ({ id }: { id: string }) => id !== 'old' }
    check()
    return { summary: 'new batch' }
  }
  await writer.extract()
  assert.equal(batches, 2)
  assert.equal(m.files.view(scope).summary, '')
  const written = m.files.view(scope).entries.filter(e => e.source.sessionId === 'unrelated')
  assert.deepEqual(written.map(e => e.body), ['new batch', 'new batch'])
  fixture.model = async ({ input }) => {
    assert.doesNotMatch(JSON.stringify(input), /old fact/)
    return { summary: 'rebuilt' }
  }
  await m.organize(scope)
  assert.equal(m.files.view(scope).summary, 'rebuilt')
})

test('personal erasure in B masks same-source files, snapshots and summaries in A, preserving independent CI', async t => {
  const { m, scope, fixture, chat, open } = setup(t)
  const a = chat('A'), b = chat('B', tempDirectory('other-')), reader = chat('A-fresh')
  a.begin('请记住个人称呼和署名为缤纷大象')
  await a.tool('memory_note', { action: 'remember', scope: 'global', text: '称呼缤纷大象' })
  await a.tool('memory_note', { action: 'remember', scope: 'project', text: '署名缤纷大象' })
  a.finish()
  fixture.model = async () => ({ summary: '称呼缤纷大象' })
  await a.extract()
  await m.organize(scope)
  await m.organize('global')
  const old = m.files.view(scope).entries
  m.files.publish(m.files.view(scope), '署名缤纷大象')
  const snap = m.snapshots(scope)[0]
  const other = m.files.append(scope, 'note', { ...old[0].source, sessionId: 'CI' }, '缤纷大象 CI')
  b.begin('忘掉我的个人称呼和署名缤纷大象')
  fixture.model = async ({ input, kind }) => {
    if (kind === 'organize') return { summary: '' }
    return { complete: true, summary: '', edits: Object.fromEntries((input as any).files.map((e: any) => [e.path, ''])) }
  }
  assert.equal((await b.tool('memory_note', { action: 'forget' })).status, 'forgotten')
  b.finish()
  await m.close()
  const cold = open()
  const safety = contextSafety(cold, {} as never)
  safety.prepare(reader.agent, true)
  const text = cold.context(reader.agent, cold.trackSources)
  assert.doesNotMatch(text, /称呼|署名/)
  assert.match(text, /缤纷大象 CI/)
  assert.throws(() => cold.restore(scope, snap), /snapshot_unavailable/)
  for (const entry of old) assert.equal(cold.files.read(scope, entry.path), undefined)
  assert.equal((await cold.history.search(scope, '缤纷大象')).records.length, 0)
  const result = await invoke(cold, reader.agent, 'memory_search', { query: '缤纷大象' }) as any
  assert.deepEqual(result.records.map((r: any) => r.path), [other.path])
  assert.equal((await invoke(cold, reader.agent, 'memory_read', { path: 'SUMMARY.md' }) as any).content, '')
  fixture.model = async ({ input, kind }) => {
    assert.equal(kind, 'organize')
    assert.doesNotMatch(JSON.stringify(input), /称呼|署名/)
    return { summary: '缤纷大象 CI' }
  }
  await cold.organize(scope)
  assert.deepEqual(cold.files.view(scope).entries.map(e => e.path), [other.path])
  for (const entry of old)
    assert.throws(() => readFileSync(join(cold.state.directory, 'projects', scope, entry.path)), /ENOENT/)
  assert.equal(cold.files.view(scope).summary, '缤纷大象 CI')
})

test('long erasure instructions at the beginning, middle and end retain user wording, event IDs and exceptions', async t => {
  const { m, scope, chat, fixture } = setup(t)
  const owner = chat('owner')
  const remove = '忘掉代号海棠。', keep = '但保留同名的构建任务。'
  for (const [i, at] of [0, 850, 1700].entries()) {
    const original = { sessionId: 'original-' + i, time: i, origin: 'user' as const, start: 0, end: 2 }
    const note = m.files.append(scope, 'note', original, '代号海棠')
    const words = '甲'.repeat(at) + remove + '乙'.repeat(1700 - at)
    owner.begin(words)
    owner.emit('user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: keep }] })
    fixture.model = async ({ input }) => {
      const { requests, requestDetails, requireQuotes } = input as any
      assert.deepEqual(requests, [words, keep])
      assert.deepEqual(requestDetails.map((d: any) => d.seq), [i * 5 + 1, i * 5 + 2])
      assert.deepEqual(requireQuotes, ['1'])
      return { complete: true, edits: { [note.path]: '' }, summary: '', requestQuotes: [{ id: '1', quote: remove }] }
    }
    assert.equal((await owner.tool('memory_note', { action: 'forget' })).status, 'forgotten')
    owner.finish()
    assert.equal(m.files.read(scope, note.path), undefined)
  }
})

const procedure = {
  name: 'release-check',
  description: 'Check release readiness',
  body: '1. Run npm test.\n2. Inspect the package.',
}

test('automatic skills piggyback on extraction and never enter the summary or a new session before approval', async t => {
  const { fixture, m, scope, chat, calls } = setup(t)
  fixture.model = async () => ({ summary: '# Verified', skillHint: procedure })
  async function complete(id: string) {
    const c = chat(id)
    c.begin('Check this release.')
    if (id === 'second') {
      c.emit('tool/call', { name: 'memory_skill', callId: 'lookup', arguments: '{"action":"list"}' })
      c.emit('tool/result', { message: { toolCallId: 'lookup', content: [{ type: 'text', text: 'private catalog' }] } })
    }
    if (id === 'third') {
      c.emit('tool/call', { name: 'run_code', callId: 'parent', arguments: 'private catalog' })
      for (const type of ['tool/ptc-dispatch-start', 'tool/ptc-dispatch'])
        c.emit(type, { name: 'memory_skill', parentCallId: 'parent', arguments: { action: 'list' } } as never)
      c.emit('tool/result', { message: { toolCallId: 'parent', content: [{ type: 'text', text: 'private catalog' }] } })
    }
    c.finish('Tests and package checks passed.')
    await c.extract()
  }
  await complete('off')
  assert.doesNotMatch(calls[0].system, /skillHint/)
  await m.update({ skillsEnabled: true })
  await complete('first')
  assert.equal(m.skills.list(scope).length, 0)
  await complete('second')
  assert.equal(calls.length, 3)
  assert.match(calls[1].system, /skillHint/)
  assert.match(calls[2].system, /skillHint/)
  assert.doesNotMatch(JSON.stringify(calls[2].input), /memory_skill|private catalog/)
  assert.deepEqual((calls[2].input as any).skillNames, ['cobot-learned-release-check'])
  const [item] = m.skills.list(scope)
  assert.equal(item.draft?.body, procedure.body)
  assert.deepEqual(item.draft?.sources.map(s => s.sessionId), ['first', 'second'])
  assert.equal(item.active, undefined)
  assert.doesNotMatch(m.context(chat('new').agent), /Inspect the package|release-check/)
  m.skills.change(scope, { op: 'approve', name: item.name, version: item.version })
  fixture.model = async () => ({ summary: '# Updated', skillHint: { ...procedure, body: 'Use the new validation script.' } })
  await complete('third')
  assert.match(calls.at(-1)!.system, /skillHint/)
  assert.doesNotMatch(JSON.stringify(calls.at(-1)!.input), /private catalog/)
  await complete('fourth')
  assert.equal(m.skills.list(scope)[0].active?.body, procedure.body)
  assert.match(m.skills.list(scope)[0].draft!.body, /new validation/)
  await m.update({ skillsEnabled: false })
  await complete('opt-out')
  assert.doesNotMatch(calls.at(-1)!.system, /skillHint/)
  assert.deepEqual(m.skills.suggestions(), [])
  assert.match(m.skills.list(scope)[0].draft!.body, /new validation/)
  assert.equal(m.skills.list(scope)[0].active?.body, procedure.body)
})

test('an explicit skill proposal or malformed call still suppresses automatic drafting', async t => {
  const { fixture, m, scope, chat, calls } = setup(t)
  await m.update({ skillsEnabled: true })
  fixture.model = async () => ({ summary: 'Done', skillHint: procedure })
  for (const args of ['{"action":"propose"}', '{"action":', '{}']) {
    const c = chat('s' + calls.length)
    c.begin('Learn this procedure.')
    c.emit('tool/call', { name: 'memory_skill', arguments: '{"action":"list"}' })
    c.emit('tool/call', { name: 'memory_skill', arguments: args })
    c.finish()
    await c.extract()
    assert.doesNotMatch(calls.at(-1)!.system, /skillHint/)
  }
  assert.deepEqual(m.skills.names(scope), [])
})

test('an optional suggestion cannot bypass privacy or fail normal extraction', async t => {
  const { fixture, m, scope, chat, calls } = setup(t)
  await m.update({ skillsEnabled: true })
  const c = chat('s')
  c.begin('Learn this procedure')
  c.finish()
  fixture.model = async () => ({ summary: '# OK', skillHint: { ...procedure, name: '../invalid' } })
  await c.extract()
  assert.equal(m.files.view(scope).entries[0].body, '# OK')
  c.begin('Private session')
  c.finish()
  fixture.model = async req => {
    if (req.kind !== 'extract') return { complete: true, summary: '', edits: {} }
    return { summary: 'Hidden', private: [(req.input as any).turns[0].start], skillHint: procedure }
  }
  await c.extract()
  assert.deepEqual(m.skills.names(scope), [])
  assert.equal(calls.filter(c => c.kind === 'extract').length, 2)
  const interrupted = chat('aborted')
  interrupted.begin('Incomplete process')
  interrupted.emit('turn/end', { turn: 1, reason: { kind: 'interrupted' } })
  fixture.model = async () => ({ summary: '# Incomplete', skillHint: procedure })
  await interrupted.extract()
  assert.doesNotMatch(calls.at(-1)!.system, /skillHint/)
  assert.deepEqual(m.skills.names(scope), [])
})

test('the native skill catalog prefers this project, bounds automatic entries and rechecks cached lookups', async t => {
  const { m, scope, chat } = setup(t)
  let provider: any
  registerLearnedSkills({
    inject(_, mount) {
      mount({ skills: { registerProvider(create: Function) { provider = create({ invalidate() {} }) } } })
    },
  } as Host, m)
  await m.update({ skillsEnabled: true })
  function approve(target: string, name: string, body: string) {
    m.skills.propose(target, { name, body, description: '发布步骤'.repeat(18) },
      { sessionId: 'author', origin: 'user', start: 1, end: 3, time: 100 }, false)
    const item = m.skills.list(target).find(s => s.name === name)!
    m.skills.change(target, { name, op: 'approve', version: item.version })
  }
  const lookup = (agent: Agent) => ({ cwd: agent.session.header.cwd, scope: agent })
  const here = lookup(chat('reader').agent)
  const elsewhere = lookup(chat('another', tempDirectory('other-')).agent)
  const name = 'cobot-learned-release'
  approve('global', name, 'portable')
  approve(scope, name, 'project')
  await m.update({ skillsEnabled: false })
  const [candidate] = await provider.list(here)
  assert.equal(candidate.content, undefined)
  assert.equal((await provider.get(candidate, here)).content, 'project')
  assert.equal(await provider.get(candidate, elsewhere), undefined)
  m.foreignTurn.add(here.scope)
  assert.deepEqual(await provider.list(here), [])
  assert.equal(await provider.get(candidate, here), undefined)
  m.foreignTurn.delete(here.scope)
  const [personal] = await provider.list(elsewhere)
  assert.equal((await provider.get(personal, elsewhere)).content, 'portable')
  assert.deepEqual(await provider.list({ ...here, host: 'remote' }), [])
  m.skills.change(scope, { name, op: 'mode', mode: 'off', version: m.skills.list(scope)[0].version })
  assert.deepEqual(await provider.list(here), [])
  assert.equal(await provider.get(candidate, here), undefined)
  await m.update({ skillsEnabled: true })
  for (let i = 0; i < 12; i++) approve(scope, name + '-' + i, 'steps')
  const entries = await provider.list(here)
  const automatic = entries.filter((s: any) => s.invocation.modelInvocable)
  assert.equal(entries.length, 12)
  assert.ok(automatic.length && automatic.length < entries.length)
  assert.ok(entries.every((s: any) => s.invocation.userInvocable))
  assert.ok(automatic.reduce((sum: number, s: any) => sum + tokens(s.name + s.description) + 3, 0) <= 500)
})

test('cached native skill lookups follow the original folder and stop on unlink or replacement', async t => {
  const { m, scope, chat } = setup(t)
  let provider: any
  registerLearnedSkills({
    inject(_, mount) {
      mount({ skills: { registerProvider(create: Function) { provider = create({ invalidate() {} }) } } })
    },
  } as Host, m)
  const root = tempDirectory('skills-')
  const file = join(root, 'SKILL.md')
  const save = (body: string) => writeFileSync(file, '---\nname: shipping\ndescription: Deploy\n---\n' + body)
  const link = () => m.skills.link(scope, { root, file }, { name: 'shipping', description: 'Deploy', body: 'First' })
  save('First')
  link()
  const { agent } = chat('linked-reader')
  const options = { cwd: agent.session.header.cwd, scope: agent }
  const [candidate] = await provider.list(options)
  assert.ok(!JSON.stringify(candidate).includes(root) && !candidate.resourceBase)
  const get = () => provider.get(candidate, options)
  assert.deepEqual((await get()).resourceBase, { kind: 'directory', path: root.replaceAll('\\', '/') })
  save('Latest')
  assert.equal((await get()).content, 'Latest')
  unlinkSync(file)
  assert.equal(await get(), undefined)
  save('First')
  assert.equal((await get()).content, 'First')
  m.skills.change(scope, { op: 'remove', name: candidate.name, version: m.skills.list(scope)[0].version })
  link()
  assert.equal(await get(), undefined)
})

test('only an explicit human turn may draft a skill, and forgetting the earlier procedure removes it', async t => {
  const { m, scope, chat, calls } = setup(t)
  const c = chat('s')
  const save = () => c.tool('memory_skill', { action: 'propose', ...procedure })
  await assert.rejects(save(), /unavailable/)
  await m.update({ skillsEnabled: true })
  await assert.rejects(save(), /direct_user_required/)
  c.begin('Do the release checks.')
  c.finish('Done.')
  c.begin('Learn that process.')
  assert.equal((await save()).status, 'draft')
  assert.equal(calls.length, 0)
  const [item] = m.skills.list(scope)
  assert.equal(item.draft?.sources[0].start, 0)
  assert.deepEqual((await c.tool('memory_skill', { action: 'list' })).records, [])
  m.skills.change(scope, { op: 'approve', name: item.name, version: item.version })
  await m.update({ skillsEnabled: false })
  await assert.rejects(save(), /unavailable/)
  const list = (await c.tool('memory_skill', { action: 'list' })).records
  assert.equal(list[0].name, item.name)
  assert.equal(list[0].body, undefined)
  await assert.rejects(c.tool('memory_skill', { action: 'read', id: item.id }), /invalid_action/)
  c.finish()
  await m.pipeline.forget(scope, [{ sessionId: 's', start: 0, end: 3 }], [])
  assert.deepEqual(m.skills.list(scope), [])
  assert.equal(m.state.db.prepare('SELECT count(*) AS n FROM learned_skills').get()!.n, 0)
})

test('direct CoBot lists and reads only assigned skills, with packaged skills available without memory', async t => {
  const { m, chat, services } = setup(t)
  const owner = chat('cobot')
  const other = chat('ordinary')
  const picked = { id: 'bundled:cobot-avatar-creator', name: 'cobot-avatar-creator' }
  const registries: Parameters<Host['tools']['include']>[0][] = []
  m.ctx.tools = { include: registry => registries.push(registry), guard() {} }
  registerMemoryTools(m)
  const tools = (agent: Agent) => registries.flatMap(r => r.getAll(agent)).map(tool => (tool as { name: string }).name)
  m.skills.change('global', { op: 'create', ...procedure })
  m.cobot = {
    isCoBot: (id: string) => id === owner.agent.id,
    changed() {}, close() {},
    mainSkill(agent: Agent, args: Record<string, unknown>) {
      assert.equal(agent, owner.agent)
      if (args.action === 'list') return { records: [picked] }
      assert.equal(args.action, 'read')
      assert.equal(args.id, picked.id)
      return { ...picked, body: 'Selected instructions' }
    },
  } as unknown as ProjectMemory['cobot']
  const list = () => owner.tool('memory_skill', { action: 'list' })
  await assert.rejects(list(), /direct_user_required/)
  owner.begin('What can you do?')
  assert.deepEqual((await list()).records, [picked])
  await m.update({ enabled: false })
  assert.deepEqual(tools(owner.agent), ['memory_skill'])
  assert.deepEqual(tools(other.agent), [])
  assert.deepEqual((await list()).records, [picked])
  assert.equal((await owner.tool('memory_skill', { action: 'read', id: picked.id })).body, 'Selected instructions')
  await assert.rejects(owner.tool('memory_skill', { action: 'list', workspace: 'unavailable' }), /unavailable/)
  await assert.rejects(owner.tool('memory_skill', { action: 'propose', ...procedure }), /unavailable/)
  await assert.rejects(other.tool('memory_skill', { action: 'list' }), /unavailable/)
  m.foreignTurn.add(owner.agent)
  await assert.rejects(list(), /unavailable/)
  m.foreignTurn.delete(owner.agent)
  services.remoteAccess = { allows: ({ kind }: { kind: string }) => kind !== 'session' }
  assert.deepEqual(tools(owner.agent), [])
  await assert.rejects(list(), /unavailable/)
})

test('skill instructions do not become fresh evidence but execution outcomes do', async t => {
  const { m, chat, calls } = setup(t)
  const c = chat('s')
  c.begin('Run the release checks.')
  c.emit('tool/call', { name: 'skill', callId: '1', arguments: '{"name":"cobot-learned-release-check"}' })
  c.emit('tool/result', { message: { toolCallId: '1', content: [{ type: 'text', text: 'private procedure' }] } })
  c.emit('tool/call', { name: 'shell', callId: '2', arguments: '{"command":"npm test"}' })
  c.emit('tool/result', { message: { toolCallId: '2', content: [{ type: 'text', text: '47 tests passed' }] } })
  c.finish()
  await c.extract()
  const input = JSON.stringify(calls[0].input)
  assert.doesNotMatch(input, /private procedure|cobot-learned/)
  assert.match(input, /47 tests passed/)
})
