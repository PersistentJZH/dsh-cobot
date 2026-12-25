import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import type { Agent, Host, HostEvent } from '../src/host.ts'
import { queryMemory } from '../src/mcp-query.ts'
import { invoke } from '../src/memory-tools.ts'
import { ProjectMemory } from '../src/service.ts'
import { uiDispatcher } from '../src/ui.ts'
import { tempDirectory } from './temp-directory.ts'

function fixture(t: TestContext) {
  const ws = { id: 'ws', title: 'Product', path: tempDirectory('workspace-') }
  const agents = new Map<string, Agent>()
  const denied = new Set<string>()
  const services: Record<string, unknown> = {
    workspaceRegistry: { get: (id: string) => (id === ws.id ? ws : undefined), list: () => [ws] },
    remoteAccess: { allows: ({ kind, id }: { kind: string; id?: string }) => !denied.has(id ?? kind) },
  }
  const host = {
    agents,
    workingDirectory: { get: (s: Agent['session']) => s.header.cwd },
    get: (key: string) => services[key],
    logger: { warn() {} },
  } as unknown as Host
  const memory = new ProjectMemory(host, tempDirectory('receipt-'), async () => assert.fail('no model calls'))
  t.after(() => memory.close())
  const scope = memory.project(ws.path)!.id
  const dispatch = uiDispatcher(host, memory, {} as never)
  const source = { sessionId: 'original', start: 0, end: 3, time: 120, origin: 'user' as const }
  function chat(id: string) {
    const events: HostEvent[] = []
    const agent: Agent = {
      id,
      session: {
        id,
        header: { cwd: ws.path, createdAt: 100 },
        inheritedEventCount: 0,
        snapshotEvents: () => events.slice(),
        eventAt: (seq) => events[seq],
      },
    }
    agents.set(id, agent)
    let turn = 0
    const emit = (type: string, data: HostEvent['data'] = {}) => {
      const event = { type, data, seq: events.length, time: 110 + events.length }
      events.push(event)
      return event
    }
    const begin = (kind = 'user', text = 'question') => {
      emit('turn/start', { turn: ++turn })
      emit('user/message', { source: { kind }, content: [{ type: 'text', text }] })
    }
    const answer = () =>
      emit('assistant/message', { turn, message: { content: [{ type: 'text', text: 'reply' }] } }).seq
    const end = (reason = 'completed') => {
      const seq = answer()
      emit('step/end', { turn })
      emit('turn/end', { turn, reason: { kind: reason } })
      return seq
    }
    const startCall = (name: string, args: object) =>
      emit('tool/call', { turn, step: 1, callId: String(events.length), name, arguments: JSON.stringify(args) })
    const finishCall = (event: HostEvent, output: unknown, isError = false) => {
      const callId = event.data.callId!
      const result: HostEvent = emit('tool/result', {
        turn,
        step: 1,
        message: {
          source: { callId },
          toolCallId: callId,
          isError,
          content: [{ type: 'text', text: event.data.name === 'skill' ? String(output) : JSON.stringify(output) }],
        },
      })
      result.surfaceOp = 'append'
      result.sourceEventSeqs = [event.seq]
      return result
    }
    const call = (name: string, args: object, output: unknown, isError = false) =>
      finishCall(startCall(name, args), output, isError)
    const tool = async (name: string, args: Record<string, unknown>): Promise<any> => {
      const event = startCall(name, args)
      const output = await invoke(memory, agent, name, args)
      finishCall(event, output)
      return output
    }
    const read = async (...sequences: number[]) => {
      const result = (await dispatch('receipts', { sessionId: id, sequences }, new AbortController().signal)) as {
        receipts: Record<string, any[]>
      }
      return result.receipts
    }
    return { agent, begin, end, call, tool, read, events, emit, answer }
  }
  return { memory, ws, scope, source, chat, denied, services, agents }
}

test('injected summaries get a distinct link only while still verifiable, with explicit read precedence', async t => {
  const { memory, scope, chat, denied } = fixture(t)
  const { agent, begin, emit, end, read, tool } = chat('reader')
  const summary = '报名名单导出要带活动日期'
  const path = 'SUMMARY.md'
  memory.files.edit(scope, memory.files.view(scope).version, path, summary)
  const inject = () => emit('user/message', { source: { kind: 'cobot-memory-context' },
    content: [{ type: 'text', text: memory.context(agent) }] })
  begin()
  inject()
  const seq = end()
  const receipt = (await read(seq))[seq]
  assert.equal(receipt.length, 1)
  assert.equal(receipt[0].entry, path)
  assert.equal(receipt[0].automatic, true)
  assert.ok(!JSON.stringify(receipt).includes(summary))
  begin()
  inject()
  await tool('memory_read', { path })
  const explicit = end()
  assert.deepEqual((await read(explicit))[explicit].map(e => [e.read, e.automatic]), [[true, undefined]])
  begin()
  inject()
  emit('user/message', { source: { kind: 'cobot-withdrawn' } })
  assert.deepEqual(await read(end()), {})
  denied.add('ws')
  assert.deepEqual(await read(seq), {})
  denied.delete('ws')
  memory.files.edit(scope, memory.files.view(scope).version, path, 'New summary')
  assert.deepEqual(await read(seq), {})
})

test('DSH and MCP find manual summary edits, and receipts recheck the visible publication', async t => {
  const { memory, scope, source, chat, denied } = fixture(t)
  const { begin, end, tool, read } = chat('reader')
  const { files } = memory
  const path = 'SUMMARY.md'
  const query = '报名名单'
  files.edit(scope, files.view(scope).version, path, '报名名单导出要带活动日期')
  const search = () => tool('memory_search', { query })
  begin()
  const [hit] = (await search()).records
  assert.deepEqual({ ...hit, kind: 'summary' }, (queryMemory(memory, scope, 'memory_search', { query }) as any).records[0])
  assert.equal(hit.excerpt, (await tool('memory_read', { path })).content)
  end()

  files.append(scope, 'session', source, 'Export settings')
  files.publish(files.view(scope), '<!-- cobot-provider:0123456789abcdef -->\n报名名单 password=private-value')
  const track = t.mock.fn()
  memory.trackSources = track
  begin()
  const [updated] = (await search()).records
  assert.equal(updated.excerpt.trim(), '报名名单 password=[REDACTED]')
  assert.equal(updated.sourceRef, undefined)
  assert.deepEqual(track.mock.calls[0].arguments[5], [source])
  for (const query of ['cobot-provider', 'private-value', '活动日期'])
    assert.deepEqual((await tool('memory_search', { query })).records, [])
  const reply = end()
  const [receipt] = (await read(reply))[reply]
  assert.equal(receipt.kind, 'summary')
  assert.equal(receipt.read, false)
  denied.add(source.sessionId)
  assert.deepEqual(await read(reply), {})
  begin()
  assert.deepEqual((await search()).records, [])
})

test('search excerpts keep the original match when lowercasing expands the prefix', async t => {
  const { memory, scope, source, chat } = fixture(t)
  const { begin, end, tool, read } = chat('reader')
  const text = 'İstanbul '.repeat(200) + 'release'
  const entry = memory.files.append(scope, 'session', source, text)
  memory.files.publish(memory.files.view(scope), text)
  begin()
  const { records } = await tool('memory_search', { query: 'release' })
  assert.deepEqual(records.map((hit: any) => hit.path), [entry.path, 'SUMMARY.md'])
  for (const hit of records) assert.equal(hit.excerpt, text.slice(text.indexOf('release') - 160))
  const mcp = queryMemory(memory, scope, 'memory_search', { query: 'release' }) as any
  assert.equal(mcp.records.length, 2)
  for (const hit of mcp.records) assert.equal(hit.excerpt, text.slice(text.indexOf('release') - 120))
  const reply = end()
  assert.deepEqual((await read(reply))[reply].map(item => item.entry), [entry.path, 'SUMMARY.md'])
})

test('summary matches paginate after precise session references without duplicates', async t => {
  const { memory, scope, source, chat } = fixture(t)
  const { files } = memory
  for (let i = 0; i < 12; i++)
    files.append(scope, 'session', { ...source, time: i, sessionId: 's' + i }, 'Release evidence')
  files.publish(files.view(scope), 'Release summary')
  const { tool } = chat('reader')
  const page = (offset = 0) => tool('memory_search', { query: 'release', offset })
  const first = await page()
  assert.equal(first.records.length, 12)
  assert.ok(first.records.every((hit: any) => hit.sourceRef))
  assert.equal(first.nextOffset, 12)
  const second = await page(first.nextOffset)
  assert.deepEqual(second.records.map((hit: any) => hit.path), ['SUMMARY.md'])
  assert.equal(second.nextOffset, undefined)
  assert.deepEqual((await page(13)).records, [])
})

test('native skill receipts recheck the approved body and origin without recording a second load', async (t) => {
  const { memory, scope, source, chat, denied, ws } = fixture(t)
  await memory.update({ skillsEnabled: true })
  const name = 'cobot-learned-release'
  const body = 'PRIVATE instructions'
  const rendered = ['<skill_content name="' + name + '">', '<skill_resources>',
    'Resources for this skill are managed by provider "dsh-cobot-learned".',
    'Load referenced resources only as needed.', '</skill_resources>', '',
    '<skill_instructions>', body, '</skill_instructions>', '</skill_content>'].join('\n')
  const { begin, end, read, call } = chat('owner')
  memory.skills.propose(scope, { name, description: 'PRIVATE description', body }, source, false)
  const load = (text = rendered, failed = false) => call('skill', { name }, text, failed)
  begin()
  load()
  load()
  const reply = end()
  assert.deepEqual(await read(reply), {})
  memory.skills.change(scope, { name, op: 'approve', version: memory.skills.list(scope)[0].version })
  begin()
  load(rendered, true)
  load(rendered.replace('dsh-cobot-learned', 'another-provider'))
  load(rendered.replace(body, 'stale body'))
  const invalid = end()
  const actual = await read(reply, invalid)
  assert.deepEqual(actual, { [reply]: [{
    scopeId: scope, scope: 'project', workspaceId: ws.id, workspacePath: ws.path, project: ws.title,
    kind: 'skill', entry: name, read: true,
  }] })
  assert.equal(memory.skills.list(scope)[0].uses, 0)
  denied.add(source.sessionId)
  assert.deepEqual(await read(reply), {})
  denied.clear()
  memory.files.forget(scope, [source])
  assert.deepEqual(await read(reply), {})
})

test('active lookups are scoped to the final reply, deduplicated and leave read counts unchanged', async (t) => {
  const { memory, scope, source, chat, ws } = fixture(t)
  const file = memory.files.append(scope, 'session', source, '# Product review\n\nDo not expose the body')
  const second = memory.files.append(scope, 'session', { ...source, time: 121 }, 'Next steps')
  memory.files.publish(memory.files.view('global'), 'Private summary text')
  const { begin, end, tool, read, answer, agent } = chat('owner')
  begin()
  const before = end()
  begin()
  await tool('memory_search', { scope: 'project' })
  const interim = answer()
  await tool('memory_read', { path: file.path })
  await tool('memory_search', {})
  await tool('memory_read', { path: 'SUMMARY.md', scope: 'global' })
  const final = end()
  begin()
  await tool('memory_note', { action: 'remember', text: 'not an active read' })
  const note = end()
  const items = await read(before, interim, final, note, final)
  assert.deepEqual(Object.keys(items), [String(final), String(note)])
  assert.equal(items[note][0].kind, 'note')
  assert.equal(items[note][0].action, 'remember')
  assert.equal(items[final].length, 3)
  assert.doesNotMatch(JSON.stringify(items), /Do not expose|Private summary text/)
  assert.deepEqual(
    items[final].find((item) => item.entry === file.path),
    {
      scope: 'project',
      scopeId: scope,
      workspaceId: ws.id,
      workspacePath: ws.path,
      project: ws.title,
      sessionId: 'original',
      isCoBot: false,
      kind: 'session',
      title: 'Product review',
      time: 120,
      entry: file.path,
      read: true,
    }
  )
  assert.equal(items[final].find((item) => item.entry === second.path).read, false)
  assert.equal(items[final].find((item) => item.kind === 'summary').scope, 'global')
  assert.equal(memory.files.view(scope).entries.find((e) => e.path === file.path)!.reads, 1)
  agent.session.inheritedEventCount = note
  assert.deepEqual(await read(final), {})
})

test('a direct self-report is available before publication, with a receipt only for the saving turn', async (t) => {
  const { memory, chat, scope } = fixture(t)
  const writer = chat('writer')
  writer.begin('user', '我叫林晴。')
  await writer.tool('memory_note', { action: 'remember', scope: 'global', text: '用户叫林晴。' })
  const first = writer.end()
  assert.equal((await writer.read(first))[first][0].action, 'remember')
  for (const id of ['global', scope]) memory.files.publish(memory.files.view(id), '用户叫林晴。')

  writer.begin('user', '我叫林岚。')
  await writer.tool('memory_note', { action: 'correct', scope: 'global', text: '用户叫林岚。' })
  const corrected = writer.end()
  const [receipt] = (await writer.read(corrected))[corrected]
  assert.equal(receipt.action, 'correct')
  assert.equal(receipt.title, '用户叫林岚。')
  const reader = chat('reader')
  reader.begin('user', '我叫什么名字？')
  const [personal, project] = memory.contextSections(reader.agent)
  assert.equal(personal.summary, '用户叫林晴。')
  assert.equal(project.summary, '用户叫林晴。')
  assert.deepEqual(personal.pendingNotes, ['Correction: 用户叫林岚。'])
  assert.deepEqual(await reader.read(reader.end()), {})
})

test('long and older personal notes remain searchable across projects, without candidate evidence', async (t) => {
  const { memory, chat, source, denied } = fixture(t)
  const project = memory.project(tempDirectory('other-workspace-'))!.id
  const origin = { ...source, project }
  const body = '甲'.repeat(530) + '例外为周末'
  const note = memory.files.append('global', 'candidate', origin, body + '\n\n> 私有引文', true)
  const { begin, end, tool, read } = chat('reader')
  const get = () => tool('memory_read', { path: note.path, scope: 'global' })
  const search = (query: string) => tool('memory_search', { scope: 'global', query })
  begin()
  assert.deepEqual(await get(), { status: 'not_found' })
  assert.deepEqual((await search('例外')).records, [])
  assert.equal(memory.files.view('global').entries[0].reads, 0)
  const pending = end()

  memory.files.publish(memory.files.view('global'), '', { decisions: [[note.path, body]] })
  for (let i = 1; i <= 11; i++)
    memory.files.append('global', 'note', { ...origin, time: origin.time + i }, '另一条便签')
  const latest = memory.files.append('global', 'session', { ...source, time: 150 }, 'Newer session')
  begin()
  assert.deepEqual((await search('私有引文')).records, [])
  const [hit] = (await search('例外')).records
  assert.equal(hit.path, note.path)
  assert.match(hit.excerpt, /例外为周末/)
  assert.doesNotMatch(JSON.stringify(hit), /私有引文|original/)
  assert.equal((await get()).content, body)
  const found = end()
  const receipts = await read(pending, found)
  assert.equal(receipts[pending], undefined)
  assert.equal(receipts[found].length, 1)
  const [item] = receipts[found]
  assert.equal(item.kind, 'note')
  assert.equal(item.read, true)
  assert.equal(item.action, undefined)
  assert.doesNotMatch(JSON.stringify(item), /私有引文|original/)
  begin()
  const recent = await tool('memory_search', { scope: 'global' })
  assert.equal(recent.records[0].path, latest.path)
  assert.equal(recent.nextOffset, 12)
  const more = await tool('memory_search', { scope: 'global', offset: recent.nextOffset })
  assert.deepEqual(
    more.records.map((entry: { path: string }) => entry.path),
    [note.path]
  )
  end()

  denied.add(origin.sessionId)
  begin()
  assert.deepEqual(await get(), { status: 'not_found' })
  assert.deepEqual((await search('例外')).records, [])
  end()
  assert.deepEqual(await read(found), {})
  assert.equal(memory.files.view('global').entries.find((e) => e.path === note.path)!.reads, 1)
})

test('project note reads keep the same-turn write receipt and cannot cross project boundaries', async (t) => {
  const { memory, scope, chat } = fixture(t)
  const writer = chat('writer')
  writer.begin()
  await writer.tool('memory_note', { action: 'remember', text: 'project marker' })
  const [note] = memory.files.view(scope).entries
  await writer.tool('memory_read', { path: note.path })
  const seq = writer.end()
  const items = (await writer.read(seq))[seq]
  assert.equal(items.length, 1)
  assert.equal(items[0].action, 'remember')
  const reader = chat('reader')
  reader.agent.session.header.cwd = tempDirectory('another-project-')
  reader.begin()
  assert.deepEqual(await reader.tool('memory_read', { path: note.path }), { status: 'not_found' })
  assert.deepEqual((await reader.tool('memory_search', { query: 'marker' })).records, [])
})

test('a confirmed correction links the exact personal note, independent of automatic context and subsequent turns', async (t) => {
  const { memory, chat, denied } = fixture(t)
  const { begin, emit, tool, answer, end, read, agent } = chat('ordinary')
  begin()
  const args = { action: 'correct', scope: 'global', text: 'Use a table. token=redactme' }
  await tool('memory_note', args)
  emit('user/message', { source: { kind: 'cobot-memory-context' }, content: [{ type: 'text', text: 'pending notes' }] })
  const seq = answer()
  emit('step/end', { turn: 1 })
  emit('workspace/changes', { turn: 1 })
  emit('turn/end', { turn: 1, reason: { kind: 'completed' } })
  begin()
  const noLookup = end()
  const saved = memory.files.view('global').entries[0]
  const receipts = await read(seq, noLookup)
  assert.deepEqual(Object.keys(receipts), [String(seq)])
  assert.equal(receipts[seq].length, 1)
  assert.equal(receipts[seq][0].entry, saved.path)
  assert.equal(receipts[seq][0].scope, 'global')
  assert.equal(receipts[seq][0].action, 'correct')
  assert.equal(receipts[seq][0].title, 'Use a table. token=[REDACTED]')
  assert.doesNotMatch(JSON.stringify(receipts), /redactme|pending notes/)
  memory.files.publish(memory.files.view('global'), 'Organized')
  assert.equal((await read(seq))[seq][0].entry, saved.path)
  denied.add(agent.id)
  await assert.rejects(read(seq), /unavailable/)
  denied.clear()
  memory.files.forget('global', [saved.source])
  assert.deepEqual(await read(seq), {})
})

test('writes require a matching current note and successful tool result, including when combined with reads', async (t) => {
  const { memory, chat, scope } = fixture(t)
  const { begin, call, tool, read, end, emit } = chat('owner')
  const args = { action: 'remember', text: 'Use a separate preview domain' }
  memory.files.publish(memory.files.view(scope), 'Initial')
  begin()
  call('memory_note', args, { status: 'saved' })
  call('memory_note', args, { status: 'read_only' })
  call('memory_note', { action: 'private' }, { status: 'private' })
  const rejected = end()
  begin()
  await tool('memory_read', { path: 'SUMMARY.md' })
  await tool('memory_note', args)
  const combined = end()
  const result = await read(rejected, combined)
  assert.equal(result[rejected], undefined)
  assert.deepEqual(
    result[combined].map((item) => item.kind),
    ['summary', 'note']
  )
  const view = memory.files.view(scope)
  memory.files.edit(scope, view.version, view.entries[0].path, 'New note body')
  assert.deepEqual(
    (await read(combined))[combined].map((item) => item.kind),
    ['summary']
  )
  begin()
  await tool('memory_note', args)
  emit('workspace-root/change', { cwd: 'elsewhere' })
  assert.deepEqual(await read(end()), {})
})

test('invalid tool results, unpaired calls, incomplete turns and automatic turns produce no receipt', async (t) => {
  const { chat, scope, memory } = fixture(t)
  memory.files.publish(memory.files.view(scope), 'Hello')
  const { begin, end, answer, call, emit, read } = chat('owner')
  const args = { path: 'SUMMARY.md' },
    result = { ...args, content: 'Hello' }
  begin()
  call('memory_read', args, result, true)
  call('memory_read', args, result).sourceEventSeqs = [0]
  call('memory_read', args, result).surfaceOp = { op: 'replace', startSeq: 1, endSeq: 1 }
  call('memory_read', args, result).data.message!.toolCallId = 'wrong'
  call('memory_read', args, { status: 'not_found' })
  call('memory_read', args, { ...args, content: '' })
  call('memory_search', {}, { records: [] })
  call('other', args, result)
  emit('tool/call', { name: 'memory_read', callId: 'truncated', arguments: JSON.stringify(args) })
  emit('tool/result', { message: { toolCallId: 'truncated', content: [{ type: 'text', text: '{' }] } })
  emit('tool/call', { name: 'memory_read', callId: 'unpaired', arguments: JSON.stringify(args) })
  const failed = end()
  begin()
  emit('tool/result', {
    message: { toolCallId: 'unpaired', content: [{ type: 'text', text: JSON.stringify(result) }] },
  })
  const orphan = end()
  begin('schedule')
  call('memory_read', args, result)
  const silent = end()
  begin()
  call('memory_read', args, result)
  const cancelled = end('cancelled')
  begin()
  call('memory_read', args, result)
  const running = answer()
  assert.deepEqual(await read(failed, orphan, silent, cancelled, running), {})
  await assert.rejects(read(-1), /invalid_input/)
  await assert.rejects(read(...Array(129).fill(3)), /invalid_input/)
})

test('a settled PTC child must match its active run_code parent and carry a complete result', async (t) => {
  const { chat, scope, memory } = fixture(t)
  memory.files.publish(memory.files.view(scope), 'Summary')
  const { begin, end, emit, read } = chat('owner')
  const data = {
    name: 'memory_read',
    parentCallId: 'parent',
    subCallId: 'child',
    isError: false,
    arguments: { path: 'SUMMARY.md' },
    content: [{ type: 'text', text: JSON.stringify({ path: 'SUMMARY.md', content: 'Summary' }) }],
  }
  begin()
  emit('tool/ptc-dispatch', data as never)
  emit('tool/call', { name: 'run_code', callId: 'parent', arguments: '{}' })
  emit('tool/ptc-dispatch', { ...data, isError: true } as never)
  emit('tool/ptc-dispatch', { ...data, parentCallId: 'other' } as never)
  const invalid = end()
  begin()
  emit('tool/call', { name: 'run_code', callId: 'parent', arguments: '{}' })
  emit('tool/ptc-dispatch', data as never)
  const valid = end()
  assert.deepEqual(Object.keys(await read(invalid, valid)), [String(valid)])
})

test('source deletion, access changes and erasure withdraw historical receipts', async (t) => {
  const { memory, scope, ws, source, chat, denied } = fixture(t)
  memory.files.append(scope, 'session', source, 'Topic')
  memory.files.publish(memory.files.view(scope), 'Summary')
  const { begin, end, tool, read, agent } = chat('owner')
  begin()
  await tool('memory_search', {})
  await tool('memory_read', { path: 'SUMMARY.md' })
  const seq = end()
  assert.equal((await read(seq))[seq].length, 2)
  memory.files.edit(scope, memory.files.view(scope).version, 'SUMMARY.md', 'An update')
  assert.equal((await read(seq))[seq].length, 1)
  for (const id of [ws.id, source.sessionId]) {
    denied.add(id)
    assert.deepEqual(await read(seq), {})
    denied.clear()
  }
  memory.enable(scope, false)
  assert.deepEqual(await read(seq), {})
  memory.enable(scope, true)
  const cwd = agent.session.header.cwd
  agent.session.header.cwd = tempDirectory('other-')
  assert.deepEqual(await read(seq), {})
  agent.session.header.cwd = cwd
  memory.files.forget(scope, [source])
  assert.deepEqual(await read(seq), {})
  memory.files.clean(memory.files.view(scope, true), '', {})
  assert.deepEqual(await read(seq), {})
  denied.add(agent.id)
  await assert.rejects(read(seq), /unavailable/)
})

test('original conversation hits are reduced to one verified link per session, including cold sessions', async (t) => {
  const { memory, chat, agents, services, scope, denied } = fixture(t)
  const origin = chat('earlier')
  for (let i = 0; i < 2; i++) {
    origin.begin('user', 'Secret passage ' + i)
    origin.end()
    memory.history.capture(origin.agent.session, origin.events.at(-1)!)
  }
  const { begin, end, read, tool } = chat('owner')
  begin()
  await tool('conversation_search', { query: 'Secret' })
  const seq = end()
  agents.delete('earlier')
  let revoke = false
  services.sessionQuery = {
    readSession: async () => {
      if (revoke) denied.add('earlier')
      return { session: { ...origin.agent.session.header, id: 'earlier' }, events: origin.events }
    },
  }
  const out = await read(seq)
  assert.equal(out[seq].length, 1)
  assert.equal(out[seq][0].sessionId, 'earlier')
  assert.equal(out[seq][0].kind, 'conversation')
  assert.doesNotMatch(JSON.stringify(out), /Secret|passage|query/)
  revoke = true
  assert.deepEqual(await read(seq), {})
  denied.clear()
  revoke = false
  memory.files.forget(
    'global',
    memory.history.list(scope).map((s) => s.source)
  )
  assert.deepEqual(await read(seq), {})
})

test('CoBot project lookups respect current grants without claiming a new origin', async (t) => {
  const { memory, scope, ws, chat } = fixture(t)
  memory.files.publish(memory.files.view(scope), 'Original')
  await memory.update({ cobotEnabled: true, workspaces: [ws.id] })
  const { begin, end, call, read } = chat('cobot')
  let granted = true
  memory.cobot = {
    isCoBot: (id: string) => id === 'cobot',
    origins: () => [ws.path],
    allowed: () => granted,
    track: () => assert.fail('no origin changes'),
    close: async () => {},
  } as never
  begin()
  call('memory_read', { workspace: ws.id, path: 'SUMMARY.md' }, { path: 'SUMMARY.md', content: 'Original' })
  const seq = end()
  assert.equal((await read(seq))[seq][0].workspaceId, ws.id)
  granted = false
  assert.deepEqual(await read(seq), {})
})

test('a single receipt uses the event window and does not need a full session snapshot', async (t) => {
  const { memory, scope, chat } = fixture(t)
  memory.files.publish(memory.files.view(scope), 'Now')
  const { begin, end, tool, read, agent, events } = chat('owner')
  for (let i = 0; i < 1000; i++) {
    begin()
    end()
  }
  const boundary = events.length
  begin()
  for (let i = 0; i < 4; i++) await tool('memory_read', { path: 'SUMMARY.md' })
  const seq = end()
  agent.session.snapshotEvents = () => assert.fail('full read')
  agent.session.eventAt = (id) => {
    assert.ok(id >= boundary)
    return events[id]
  }
  let scans = 0
  const view = memory.files.view.bind(memory.files)
  memory.files.view = (...args) => {
    scans++
    return view(...args)
  }
  assert.equal((await read(seq))[seq].length, 1)
  assert.equal(scans, 1)
})

test('a privacy receipt exposes scope status without repeating private arguments or memory', async t => {
  const { scope, chat } = fixture(t)
  const { begin, tool, end, read } = chat('owner')
  begin('user', 'Forget the cobalt alias')
  const result = await tool('memory_note', { action: 'forget', description: 'cobalt' })
  assert.equal(result.status, 'forgotten')
  assert.equal(result.coverage.hostHistory, 'unchanged')
  const seq = end()
  const items = (await read(seq))[seq]
  assert.deepEqual(items, ['global', scope].map(scopeId =>
    ({ kind: 'privacy', action: 'forget', state: 'complete', scopeId })))
})
