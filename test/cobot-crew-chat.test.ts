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

test('mentions request a reply from each addressee and only a sole addressee can ask peers', async t => {
  const { group, editor, peer, send, targets } = fixture(t)
  assert.deepEqual(targets('Any ideas?'), [])
  assert.deepEqual(targets('What do you think, @Lin Chen?'), [peer.id])
  const calls: string[] = []
  for (const message of ['@Lin 你怎么看？', '@Lin Chen @Lin 各自怎么看？']) {
    await send(group.id, message, async req => {
      assert.doesNotMatch(req.system, /\[\[SILENT\]\]/)
      assert.equal(!!req.tools?.ask_member, targets(message).length === 1)
      calls.push((req.input as Input).self.name)
      return { text: '仅供参考。' }
    })
  }
  assert.deepEqual(calls, [editor.name, peer.name, editor.name])
})

test('each member independently answers or stays silent and later speakers see only public replies', async t => {
  const { store, group, editor, peer, reviewer, route, drafts, note, send } = fixture(t)
  const writer = { provider: 'local', model: 'writer' }
  store.saveBot({ id: peer.id, model: writer })
  note(group.id, 'Group decisions')
  note(editor.id, 'Private notes')
  store.append(peer.id, 'user', 'Private messages')
  store.append(group.id, editor.id, 'Restricted source', undefined, ['connector:private'])
  const announcement = 'Monday is confirmed. No reply needed.'
  const question = 'Please give independent views on how to announce that.'
  const calls: string[] = []
  const members = [editor, peer, reviewer]
  const model: Model = async req => {
    const input = req.input as Input
    assert.ok(input.self)
    const self = members.find(b => b.name === input.self.name)!
    calls.push(self.id)
    assert.deepEqual(input.self, { name: self.name, role: self.role, instructions: self.instructions })
    assert.deepEqual(req.route, self.id === peer.id ? writer : route)
    assert.equal(req.usageOrigin?.bot, self.id)
    assert.match(req.system, /\[\[SILENT\]\]/)
    assert.equal(req.tools?.ask_member, undefined)
    assert.deepEqual(input.group?.members, members.map(b => [b.name, b.role]))
    assert.equal(input.note, 'Group decisions')
    const serialized = JSON.stringify(input)
    assert.doesNotMatch(serialized, /Private|Restricted|Outside/)
    for (const other of members) if (other !== self) assert.ok(!serialized.includes(other.instructions))
    assert.deepEqual(input.history, input.owner === announcement ? undefined : [['owner', announcement]])
    req.draft?.('[[SIL')
    if (input.owner === announcement || self.id === reviewer.id) return { text: ' [[SILENT]]\n' }
    return { text: 'Answer from ' + self.name }
  }
  assert.equal((await send(group.id, announcement, model)).text, '')
  assert.deepEqual(calls, group.members)
  assert.equal(store.messages(group.id, 1)[0].text, announcement)
  calls.length = 0
  const reply = await send(group.id, question, model)
  assert.match(reply.text, /^Answer from /)
  assert.deepEqual(calls, group.members)
  assert.deepEqual(drafts, [])
  await send(group.id, '@小禾 请汇总', async req => {
    const input = req.input as Input
    assert.equal(input.self.name, reviewer.name)
    assert.deepEqual(input.history, [['owner', announcement], ['owner', question],
      [editor.name, 'Answer from ' + editor.name], [peer.name, 'Answer from ' + peer.name]])
    return { text: 'Done' }
  })
})

test('everyone with a model can greet the owner from the same snapshot, even after the first replies', async t => {
  const { store, group, editor, peer, reviewer, route, controller } = fixture(t)
  const active = [editor, peer, reviewer, store.saveBot({ name: 'Support' })]
  const unavailable = store.saveBot({ name: 'Offline' })
  const members = [...active.map(bot => ({ ...bot, model: route })), unavailable]
  const room = store.saveGroup({ id: group.id, members: members.map(bot => bot.id) })
  const request = store.append(room.id, 'user', '你们好')
  await crewReply(store, {
    room: room.id, group: room, members, targets: [],
    signal: controller.signal, check() {}, draft() {}, taskStatus: () => undefined,
    model: async req => {
      const { self, owner, history } = req.input as Input
      assert.equal(owner, '你们好')
      assert.equal(history, undefined)
      return { text: '你好，我是' + self.name }
    },
  }, request)
  const replies = store.messages(room.id, 10).slice(1)
  assert.deepEqual(replies.map(m => m.sender), active.map(bot => bot.id))
})

test('an open turn filters history per member and a failed member may stay silent on retry', async t => {
  const { store, group, editor, peer, reviewer, route, controller } = fixture(t)
  const source = 'connector:private'
  store.append(group.id, editor.id, 'Restricted evidence', undefined, [source])
  const request = store.append(group.id, 'user', '你们好')
  const calls: string[] = []
  let failed: string[] | undefined
  const run = (retryTargets?: string[]) => crewReply(store, {
    room: group.id, group, members: [editor, peer, reviewer].map(b => ({ ...b, model: route })),
    targets: [], retryTargets, failedMembers: ids => { failed = ids },
    signal: controller.signal, check() {}, draft() {}, taskStatus: () => undefined,
    capabilities(bot, direct) {
      assert.equal(direct, false)
      return { tools: {}, allowed: bot.id === editor.id ? [source] : [], origins: new Set() }
    },
    model: async req => {
      const { self, history } = req.input as Input
      calls.push(self.name)
      assert.match(req.system, /\[\[SILENT\]\]/)
      assert.equal(req.tools?.ask_member, undefined)
      if (self.name === editor.name) {
        assert.deepEqual(history, [[editor.name, 'Restricted evidence']])
        return { text: '你好！' }
      }
      assert.equal(history, undefined)
      if (self.name === reviewer.name && !retryTargets) throw Error('model_network')
      return { text: '[[SILENT]]' }
    },
  }, request)
  await assert.rejects(run(), /model_network/)
  assert.deepEqual(failed, [reviewer.id])
  assert.equal((await run(failed)).text, '')
  assert.deepEqual(calls, [editor.name, peer.name, reviewer.name, reviewer.name])
  const replies = store.messages(group.id, 10).filter(m => m.id > request.id)
  assert.deepEqual(replies.map(m => [m.sender, m.text]), [[editor.id, '你好！']])
  assert.deepEqual(store.origins(replies[0].id), [source])
})

test('a directly mentioned speaker can consult a peer in public and then finish the turn', async t => {
  const { store, editor, peer, group, outsider, drafts, route, controller, send } = fixture(t)
  const writer = { provider: 'local', model: 'writer' }
  store.saveBot({ id: peer.id, model: writer })
  const owner = '@Lin 请编辑牵头，和作者商量后汇总一份发布说明'
  const calls: string[] = []
  const origins: unknown[] = []
  await send(group.id, owner, async req => {
    origins.push(req.usageOrigin)
    const input = req.input as Input
    assert.equal(req.kind, 'chat')
    assert.equal(req.signal, controller.signal)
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
    req.update?.('我先问一下作者。')
    assert.equal(await ask(peer.name), '先说上线时间。')
    assert.deepEqual(await ask(peer.name), { error: 'member_unavailable' })
    req.draft?.('editing')
    return { text: '周一上线。' }
  })
  assert.deepEqual(calls, [editor.name, peer.name])
  const room = group.id
  const run = 'crew:' + room + ':' + store.messages(room, 10)[0].id
  assert.deepEqual(origins, [{ room, run, bot: editor.id }, { room, run, bot: peer.id }])
  assert.deepEqual(drafts, [[editor.id, ''], [peer.id, 'writing'], [peer.id, ''], [editor.id, 'editing'], [editor.id, '']])
  assert.deepEqual(store.messages(group.id, 10).map(m => [m.sender, m.text]), [
    ['user', owner], [editor.id, '@Lin Chen 如何开篇？'], [peer.id, '先说上线时间。'], [editor.id, '周一上线。'],
  ])
  for (const id of [...group.members, outsider.id]) assert.deepEqual(store.messages(id, 10), [])
})

test('a directly addressed lead can consult peers without sharing private context or delegation rights', async t => {
  const { store, editor, peer, reviewer, group, controller, route, targets } = fixture(t)
  const source = 'connector:private'
  store.append(group.id, editor.id, 'Restricted evidence', undefined, [source])
  const request = store.append(group.id, 'user', '@Lin Chen 请找同事核实后汇总。')
  await crewReply(store, {
    room: group.id, group, members: [editor, peer, reviewer].map(b => ({ ...b, model: route })), targets: targets(request.text),
    signal: controller.signal, check() {}, draft() {}, taskStatus: () => undefined,
    capabilities(bot, direct) {
      assert.equal(direct, bot.id === peer.id)
      return { tools: {}, allowed: bot.id === reviewer.id ? [] : [source], origins: new Set() }
    },
    model: async req => {
      const input = req.input as Input
      if (input.self.name === editor.name) {
        assert.equal(req.tools?.ask_member, undefined)
        assert.deepEqual(input.question, { from: peer.name, text: 'Can you verify?' })
        return { text: 'I can.' }
      }
      assert.equal(input.self.name, peer.name)
      assert.match(req.system, /call ask_member.*@mention does not contact/)
      const ask = (name: string) => req.tools!.ask_member.run({ name, question: 'Can you verify?' })
      assert.deepEqual(await ask(reviewer.name), { error: 'member_unavailable' })
      assert.equal(await ask(editor.name), 'I can.')
      return { text: 'Lin can verify.' }
    },
  }, request)
  const replies = store.messages(group.id, 10).filter(m => m.id > request.id)
  assert.deepEqual(replies.map(m => [m.sender, m.text]), [
    [peer.id, '@Lin Can you verify?'], [editor.id, 'I can.'], [peer.id, 'Lin can verify.'],
  ])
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
    assert.doesNotMatch(req.system, /\[\[SILENT\]\]/)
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
    assert.doesNotMatch(req.system, /\[\[SILENT\]\]/)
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
    assert.deepEqual(Object.keys(req.tools ?? {}), ['read_note', 'ask_member'])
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

test('cancelling a directly addressed turn prevents late drafts, new questions, and the final reply', async t => {
  const { store, group, peer, controller, drafts, send } = fixture(t)
  await assert.rejects(send(group.id, '@Lin check', async req => {
    controller.abort(new Error('cancelled'))
    req.draft?.('stale draft')
    await assert.rejects(async () => req.tools!.ask_member.run({ name: peer.name, question: 'late' }), /cancelled/)
    return { text: 'late reply' }
  }), /cancelled/)
  assert.deepEqual(drafts, [])
  assert.deepEqual(store.messages(group.id, 10).map(m => m.text), ['@Lin check'])
})
