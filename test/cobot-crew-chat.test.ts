import { strict as assert } from 'node:assert'
import { test, type TestContext } from 'node:test'
import { crewReply, crewTargets } from '../src/cobot-crew-chat.ts'
import { CrewStore } from '../src/cobot-crew-store.ts'
import { Ledger } from '../src/cobot-ledger.ts'
import type { Model } from '../src/model.ts'
import { State } from '../src/state.ts'
import { tempDirectory } from './temp-directory.ts'

type Input = {
  self: { name: string; role?: string; instructions?: string }
  group?: { name: string; goal: string; members: string[][] }
  owner: string
  note?: string
  history?: [string, string][]
  question?: { from: string; text: string }
}

function fixture(t: TestContext) {
  const state = new State(tempDirectory('crew-chat-'))
  t.after(() => state.close())
  const store = new CrewStore(state)
  const editor = store.saveBot({ name: 'Lin', role: 'Editor', instructions: 'editor-only', workspaceIds: ['docs'] }, ['docs'])
  const peer = store.saveBot({ name: 'Lin Chen', role: 'Author', instructions: 'writer-only' })
  const reviewer = store.saveBot({ name: '小禾', role: 'Fact check', instructions: 'review-only' })
  const outsider = store.saveBot({ name: 'Outside' })
  const group = store.saveGroup({ name: 'Launch', goal: 'Draft a release note', members: [editor.id, peer.id, reviewer.id] })
  const route = { provider: 'fake', model: 'test' }
  const controller = new AbortController()
  const drafts: [string, string][] = []
  const note = (room: string, text: string) => store.saveNote(room, text, store.note(room).version)
  const targets = (text: string) => crewTargets(text, group, store.bots())

  function send(room: string, text: string, model: Model, taskStatus: (id: string) => string | undefined = () => undefined) {
    const current = store.groups().find(item => item.id === room)
    const members = store.bots().filter(bot => (current?.members ?? [room]).includes(bot.id))
    const request = store.append(room, 'user', text)
    return crewReply(store, {
      room, group: current, members: members.map(b => ({ ...b, model: b.model ?? route })),
      targets: current ? crewTargets(text, current, members) : [room],
      model, taskStatus, signal: controller.signal, check: () => controller.signal.throwIfAborted(),
      draft: (sender, chunk) => drafts.push([sender, chunk]),
    }, request)
  }

  return { state, store, editor, peer, reviewer, outsider, group, route, controller, drafts, note, targets, send }
}

test('a prior dispatch shares only its authorized status and never a task identifier', async t => {
  const { state, store, editor, send } = fixture(t)
  const session = { id: 'main', header: { createdAt: 1 }, inheritedEventCount: 0, snapshotEvents: () => [] }
  const task = new Ledger(state).start('user', 1, 'crew/check', 1, { session, room: editor.id })
  store.append(editor.id, 'user', 'Check release notes', task.id)
  for (const status of ['running', undefined]) {
    await send(editor.id, 'Any progress?', async req => {
      const data = req.input as Input
      assert.deepEqual(data.history?.[0], ['owner', 'Check release notes', 'DSH task: ' + (status ?? 'status unavailable')])
      assert.ok(!JSON.stringify(data).includes(task.id))
      return { text: 'See the task card.' }
    }, id => id === task.id ? status : undefined)
  }
})

test('mentions match the longest member name, normalize case and width, and preserve first mention order', t => {
  const { editor, peer, reviewer, group, targets } = fixture(t)
  assert.deepEqual(targets('请＠ＬＩＮ Ｃｈｅｎ，@小禾核对。@lin chen, @Lin'), [peer.id, reviewer.id, editor.id])
  assert.deepEqual(targets('@lin chen: please check @LIN'), [peer.id, editor.id])
  assert.deepEqual(targets('Ask @Lin Chen. Ignore @Lin.com'), [peer.id])
  assert.deepEqual(targets('x@Lin.com, abc+foo@Lin, @Lin-test, @line, @@Lin, @Outside, @CoBot'), [])
  for (const alias of ['all', 'EVERYONE', '全员', '所有人']) {
    assert.deepEqual(targets('@小禾 @' + alias + ' 请看一下'), group.members)
  }
})

test('one or more mentions bypass speaker selection and never invite other members', async t => {
  const { group, editor, peer, send, targets } = fixture(t)
  assert.deepEqual(targets('Any ideas?'), [])
  assert.deepEqual(targets('What do you think, @Lin Chen?'), [peer.id])
  const calls: string[] = []
  for (const message of ['@Lin 你怎么看？', '@Lin Chen @Lin 各自怎么看？']) {
    await send(group.id, message, async req => {
      assert.equal(req.tools?.ask_member, undefined)
      calls.push((req.input as Input).self.name)
      return { text: '仅供参考。' }
    })
  }
  assert.deepEqual(calls, [editor.name, peer.name, editor.name])
})

test('an open post can stay quiet and later speakers see it along with public replies', async t => {
  const { store, group, editor, peer, reviewer, outsider, drafts, note, send } = fixture(t)
  note(group.id, 'Group decisions')
  note(editor.id, 'Private notes')
  store.append(peer.id, 'user', 'Private messages')
  store.append(group.id, editor.id, 'Restricted source', undefined, ['connector:private'])
  const announcement = 'Monday is confirmed. No reply needed.'
  const question = 'How should we announce that?'
  const calls: string[] = []
  const model: Model = async req => {
    const input = req.input as Input
    assert.equal(input.note, 'Group decisions')
    assert.doesNotMatch(JSON.stringify(input), /Private|Restricted|Outside/)
    if (!input.self) {
      assert.equal(req.tools, undefined)
      assert.equal(req.draft, undefined)
      assert.doesNotMatch(JSON.stringify(input), /-only|lead"/)
      assert.deepEqual(input.group?.members, [editor, peer, reviewer].map(b => [b.name, b.role]))
      if (input.owner === announcement) return { text: '{"speakers":[]}' }
      assert.deepEqual(input.history, [['owner', announcement]])
      return { text: JSON.stringify({ speakers: [peer.name, reviewer.name, peer.name] }) }
    }
    calls.push(input.self.name)
    assert.equal(req.tools?.ask_member, undefined)
    return { text: 'Answer from ' + input.self.name }
  }
  await send(group.id, announcement, model)
  assert.deepEqual(calls, [])
  assert.equal(store.messages(group.id, 1)[0].text, announcement)
  await send(group.id, question, model)
  assert.deepEqual(calls, [peer.name, reviewer.name])
  assert.deepEqual(drafts, [])
  await send(group.id, '@Lin 请汇总', async req => {
    const input = req.input as Input
    assert.equal(input.self.name, editor.name)
    assert.deepEqual(input.history, [['owner', announcement], ['owner', question],
      [peer.name, 'Answer from ' + peer.name], [reviewer.name, 'Answer from ' + reviewer.name]])
    return { text: 'Done' }
  })
  await assert.rejects(send(group.id, 'Anyone?', async () =>
    ({ text: JSON.stringify({ speakers: [peer.name, outsider.name] }) })), /incomplete_response/)
  assert.equal(store.messages(group.id, 1)[0].sender, 'user')
})

test('a speaker chosen for this turn can consult a peer in public and then finish the turn', async t => {
  const { store, editor, peer, group, outsider, drafts, route, controller, send } = fixture(t)
  const writer = { provider: 'local', model: 'writer' }
  store.saveBot({ id: peer.id, model: writer })
  const owner = '准备一份发布说明'
  const calls: string[] = []
  const origins: unknown[] = []
  await send(group.id, owner, async req => {
    origins.push(req.usageOrigin)
    const input = req.input as Input
    assert.equal(req.kind, 'chat')
    assert.equal(req.signal, controller.signal)
    if (!input.self) return { text: JSON.stringify({ speakers: [editor.name] }) }
    assert.deepEqual(req.route, input.self.name === peer.name ? writer : route)
    assert.equal(input.owner, owner)
    assert.ok(input.group && !('lead' in input.group))
    assert.equal(input.group?.goal, group.goal)
    assert.equal(input.history, undefined)
    calls.push(input.self.name)
    if (input.self.name === peer.name) {
      assert.equal(input.self.instructions, peer.instructions)
      assert.doesNotMatch(JSON.stringify(input), /editor-only|review-only|Outside/)
      assert.deepEqual(input.question, { from: editor.name, text: '如何开篇？' })
      assert.deepEqual(Object.keys(req.tools ?? {}), [])
      assert.deepEqual(store.messages(group.id, 2).map(m => m.text), [owner, '@Lin Chen 如何开篇？'])
      req.draft?.('writing')
      return { text: '先说上线时间。' }
    }
    assert.equal(input.self.name, editor.name)
    assert.deepEqual(Object.keys(req.tools ?? {}), ['ask_member'])
    const ask = (name: string) => req.tools!.ask_member.run({ name, question: '如何开篇？' })
    for (const name of [outsider.name, editor.name, 'unknown', 'everyone'])
      assert.deepEqual(await ask(name), { error: 'member_unavailable' })
    assert.equal(await ask(peer.name), '先说上线时间。')
    assert.deepEqual(await ask(peer.name), { error: 'member_unavailable' })
    req.draft?.('editing')
    return { text: '周一上线。' }
  })
  assert.deepEqual(calls, [editor.name, peer.name])
  const room = group.id
  const run = 'crew:' + room + ':' + store.messages(room, 10)[0].id
  assert.deepEqual(origins, [{ room, run, bot: 'system', purpose: 'coord' },
    { room, run, bot: editor.id }, { room, run, bot: peer.id }])
  assert.deepEqual(drafts, [[peer.id, 'writing'], [peer.id, ''], [editor.id, 'editing'], [editor.id, '']])
  assert.deepEqual(store.messages(group.id, 10).map(m => [m.sender, m.text]), [
    ['user', owner], [editor.id, '@Lin Chen 如何开篇？'], [peer.id, '先说上线时间。'], [editor.id, '周一上线。'],
  ])
  for (const id of [...group.members, outsider.id]) assert.deepEqual(store.messages(id, 10), [])
})

test('a public question cannot pass restricted context to an unapproved peer', async t => {
  const { store, editor, peer, reviewer, group, controller, route } = fixture(t)
  const source = 'connector:private'
  store.append(group.id, editor.id, 'Restricted evidence', undefined, [source])
  const request = store.append(group.id, 'user', 'Who can verify this?')
  await crewReply(store, {
    room: group.id, group, members: [editor, peer, reviewer].map(b => ({ ...b, model: route })), targets: [],
    signal: controller.signal, check() {}, draft() {}, taskStatus: () => undefined,
    capabilities: bot => ({ tools: {}, allowed: bot.id === reviewer.id ? [] : [source], origins: new Set() }),
    model: async req => {
      const input = req.input as Input
      if (!input.self) return { text: '{"speakers":["Lin Chen"]}' }
      if (input.self.name === editor.name) return { text: 'I can.' }
      assert.equal(input.self.name, peer.name)
      const ask = (name: string) => req.tools!.ask_member.run({ name, question: 'Can you verify?' })
      assert.deepEqual(await ask(reviewer.name), { error: 'member_unavailable' })
      assert.equal(await ask(editor.name), 'I can.')
      return { text: 'Lin can verify.' }
    },
  }, request)
  const replies = store.messages(group.id, 10).filter(m => m.id > request.id)
  assert.deepEqual(replies.map(m => m.sender), [peer.id, editor.id, peer.id])
  for (const m of replies) assert.deepEqual(store.origins(m.id), [source])
})

test('an automated briefing uses its bot’s own model without a default route', async t => {
  const { store, editor, controller } = fixture(t)
  const model = { provider: 'local', model: 'daily', reasoningEffort: 'medium' }
  const bot = store.saveBot({ id: editor.id, model })
  const reply = await crewReply(store, {
    room: bot.id, members: [bot], targets: [bot.id], signal: controller.signal,
    check() {}, draft() {}, taskStatus: () => undefined,
    model: async request => {
      assert.deepEqual(request.route, model)
      return { text: 'Daily update' }
    },
  }, { text: 'Daily briefing', scheduledAt: '2026-12-24T01:00:00Z' })
  assert.equal(reply.text, 'Daily update')
})

test('independent replies get the same prior group history and only their own instructions', async t => {
  const { store, group, editor, peer, outsider, note, send } = fixture(t)
  note(editor.id, 'private DM instructions')
  note(group.id, 'public context')
  store.append(editor.id, 'user', 'private DM history')
  store.append(outsider.id, 'user', 'elsewhere')
  store.append(group.id, peer.id, 'group draft')
  const calls: string[] = []
  await send(group.id, '@all 请分别给出建议', async req => {
    const data = req.input as Input
    const self = store.bots().find(bot => bot.name === data.self.name)!
    calls.push(self.id)
    assert.equal(data.self.instructions, self.instructions)
    assert.equal(data.note, 'public context')
    assert.deepEqual(data.history, [[peer.name, 'group draft']])
    assert.doesNotMatch(JSON.stringify(req.input), /private DM|elsewhere|Outside/)
    assert.deepEqual(Object.keys(req.tools ?? {}), [])
    return { text: self.name + ' independent answer' }
  })
  assert.deepEqual(calls, group.members)
  assert.equal(store.messages(group.id, 10).length, 5)
  await send(editor.id, 'private follow-up', async req => {
    const data = req.input as Input
    assert.equal(data.group, undefined)
    assert.equal(data.note, 'private DM instructions')
    assert.deepEqual(data.history, [['owner', 'private DM history']])
    assert.deepEqual(Object.keys(req.tools ?? {}), [])
    assert.doesNotMatch(JSON.stringify(req.input), /group draft|independent answer|writer-only|review-only/)
    return { text: 'private answer' }
  })
  assert.equal(store.messages(group.id, 1)[0].text.includes('private'), false)
})

test('a long note is available on demand, old messages share a budget and the owner request stays intact', async t => {
  const { store, group, peer, note, send } = fixture(t)
  const long = '甲'.repeat(899) + '🌿' + '乙'.repeat(2000) + 'note end'
  note(group.id, long)
  note(peer.id, 'unrelated private note')
  store.append(group.id, 'user', 'outside the history budget')
  for (const symbol of ['一', '二', '三', '四']) store.append(group.id, peer.id, symbol.repeat(1500))
  const owner = '@Lin Chen ' + '重要'.repeat(1500) + ' final requirement'
  let calls = 0
  await send(group.id, owner, async req => {
    calls++
    const input = req.input as Input
    assert.equal(input.owner, owner)
    assert.equal(input.note, '甲'.repeat(899))
    assert.deepEqual(Object.keys(req.tools ?? {}), ['read_note'])
    assert.equal(await req.tools!.read_note.run({}), long)
    assert.deepEqual(input.history?.map(([name, text]) => [name, text[0], text.endsWith('…')]),
      ['二', '三', '四'].map(symbol => [peer.name, symbol, true]))
    assert.ok(input.history!.reduce((n, [, text]) => n + text.length, 0) <= 2400)
    assert.doesNotMatch(JSON.stringify(input), /outside the history budget|unrelated private note|note end/)
    return { text: '已核对。' }
  })
  assert.equal(calls, 1)
})

test('only the last 24 prior messages are sent and a removed participant is not attributed to a new member', async t => {
  const { store, group, editor, peer, reviewer, send } = fixture(t)
  for (let i = 0; i < 30; i++) store.append(group.id, peer.id, 'turn ' + i)
  store.saveGroup({ id: group.id, members: [editor.id, reviewer.id] })
  store.remove(peer.id)
  await send(group.id, '@小禾 请检查', async req => {
    const { history } = req.input as Input
    assert.equal(history?.length, 24)
    assert.deepEqual(history?.[0], ['former member', 'turn 6'])
    assert.deepEqual(history?.at(-1), ['former member', 'turn 29'])
    assert.doesNotMatch(JSON.stringify(req.input), /Lin Chen|writer-only/)
    return { text: 'OK' }
  })
})

test('cancelling an open turn prevents late drafts, new questions, and the final reply', async t => {
  const { store, group, peer, controller, drafts, send } = fixture(t)
  await assert.rejects(send(group.id, 'check', async req => {
    if (!(req.input as Input).self) return { text: '{"speakers":["Lin"]}' }
    controller.abort(new Error('cancelled'))
    req.draft?.('stale draft')
    await assert.rejects(async () => req.tools!.ask_member.run({ name: peer.name, question: 'late' }), /cancelled/)
    return { text: 'late reply' }
  }), /cancelled/)
  assert.deepEqual(drafts, [])
  assert.deepEqual(store.messages(group.id, 10).map(m => m.text), ['check'])
})
