import { strict as assert } from 'node:assert'
import { test, type TestContext } from 'node:test'
import { crewReply, crewTargets } from '../src/cobot-crew-chat.ts'
import { CrewStore, type CrewGroup } from '../src/cobot-crew-store.ts'
import { Ledger } from '../src/cobot-ledger.ts'
import type { Model } from '../src/model.ts'
import { State } from '../src/state.ts'
import { tempDirectory } from './temp-directory.ts'

type Input = {
  self: { name: string; role?: string; instructions?: string }
  group?: { name: string; goal: string; lead: string; members: string[][] }
  owner: string
  note?: string
  history?: [string, string][]
  question?: { from: string; text: string }
}

function fixture(t: TestContext) {
  const state = new State(tempDirectory('crew-chat-'))
  t.after(() => state.close())
  const store = new CrewStore(state)
  const lead = store.saveBot({ name: 'Lin', role: 'Editor', instructions: 'lead-only', workspaceIds: ['docs'] }, ['docs'])
  const peer = store.saveBot({ name: 'Lin Chen', role: 'Author', instructions: 'writer-only' })
  const reviewer = store.saveBot({ name: '小禾', role: 'Fact check', instructions: 'review-only' })
  const outsider = store.saveBot({ name: 'Outside' })
  const group = store.saveGroup({ name: 'Launch', goal: 'Draft a release note', members: [lead.id, peer.id, reviewer.id] })
  const route = { provider: 'fake', model: 'test' }
  const controller = new AbortController()
  const drafts: [string, string][] = []
  const note = (room: string, text: string) => store.saveNote(room, text, store.note(room).version)
  const targets = (text: string, mode: CrewGroup['mode'] = 'at') => crewTargets(text, { ...group, mode }, store.bots())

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

  return { state, store, lead, peer, reviewer, outsider, group, route, controller, drafts, note, targets, send }
}

test('a prior dispatch shares only its authorized status and never a task identifier', async t => {
  const { state, store, lead, send } = fixture(t)
  const session = { id: 'main', header: { createdAt: 1 }, inheritedEventCount: 0, snapshotEvents: () => [] }
  const task = new Ledger(state).start('user', 1, 'crew/check', 1, { session, room: lead.id })
  store.append(lead.id, 'user', 'Check release notes', task.id)
  for (const status of ['running', undefined]) {
    await send(lead.id, 'Any progress?', async req => {
      const data = req.input as Input
      assert.deepEqual(data.history?.[0], ['owner', 'Check release notes', 'DSH task: ' + (status ?? 'status unavailable')])
      assert.ok(!JSON.stringify(data).includes(task.id))
      return { text: 'See the task card.' }
    }, id => id === task.id ? status : undefined)
  }
})

test('mentions match the longest member name, normalize case and width, and preserve first mention order', t => {
  const { lead, peer, reviewer, group, targets } = fixture(t)
  assert.deepEqual(targets('请＠ＬＩＮ Ｃｈｅｎ，@小禾核对。@lin chen, @Lin'), [peer.id, reviewer.id, lead.id])
  assert.deepEqual(targets('@lin chen: please check @LIN'), [peer.id, lead.id])
  assert.deepEqual(targets('Ask @Lin Chen. Ignore @Lin.com'), [peer.id])
  assert.deepEqual(targets('x@Lin.com, abc+foo@Lin, @Lin-test, @line, @@Lin, @Outside, @CoBot'), [])
  for (const alias of ['all', 'EVERYONE', '全员', '所有人']) {
    assert.deepEqual(targets('@小禾 @' + alias + ' 请看一下'), group.members)
  }
})

test('without explicit recipients each mode resolves locally and explicit recipients override the default', t => {
  const { lead, peer, group, targets } = fixture(t)
  assert.deepEqual(targets('Any ideas?', 'at'), [])
  assert.deepEqual(targets('Any ideas?', 'lead'), [lead.id])
  assert.deepEqual(targets('Any ideas?', 'all'), group.members)
  for (const mode of ['at', 'lead', 'all'] as const)
    assert.deepEqual(targets('What do you think, @Lin Chen?', mode), [peer.id])
})

test('directly naming the lead permits questions only in lead mode', async t => {
  const { group, lead, store, send } = fixture(t)
  const calls: string[][] = []
  for (const mode of ['lead', 'at', 'all'] as const) {
    store.saveGroup({ id: group.id, mode })
    await send(group.id, '@Lin 你怎么看？', async req => {
      assert.equal((req.input as Input).self.name, lead.name)
      calls.push(Object.keys(req.tools ?? {}))
      return { text: '仅供参考。' }
    })
  }
  assert.deepEqual(calls, [['ask_member'], [], []])
})

test('lead asks a member in public, gets a single answer and finishes the turn in the same room', async t => {
  const { store, lead, peer, group, outsider, drafts, route, controller, send } = fixture(t)
  const writer = { provider: 'local', model: 'writer' }
  store.saveBot({ id: peer.id, model: writer })
  const owner = '准备一份发布说明'
  const calls: string[] = []
  await send(group.id, owner, async req => {
    const input = req.input as Input
    assert.equal(req.kind, 'chat')
    assert.equal(req.signal, controller.signal)
    assert.deepEqual(req.route, input.self.name === peer.name ? writer : route)
    assert.equal(input.owner, owner)
    assert.equal(input.group?.lead, lead.name)
    assert.equal(input.group?.goal, group.goal)
    assert.equal(input.history, undefined)
    calls.push(input.self.name)
    if (input.self.name === peer.name) {
      assert.equal(input.self.instructions, peer.instructions)
      assert.doesNotMatch(JSON.stringify(input), /lead-only|review-only|Outside/)
      assert.deepEqual(input.question, { from: lead.name, text: '如何开篇？' })
      assert.deepEqual(Object.keys(req.tools ?? {}), [])
      assert.deepEqual(store.messages(group.id, 2).map(m => m.text), [owner, '@Lin Chen 如何开篇？'])
      req.draft?.('writing')
      return { text: '先说上线时间。' }
    }
    assert.equal(input.self.name, lead.name)
    assert.deepEqual(Object.keys(req.tools ?? {}), ['ask_member'])
    const ask = (name: string) => req.tools!.ask_member.run({ name, question: '如何开篇？' })
    for (const name of [outsider.name, lead.name, 'unknown', 'everyone'])
      assert.deepEqual(await ask(name), { error: 'member_unavailable' })
    assert.equal(await ask(peer.name), '先说上线时间。')
    assert.deepEqual(await ask(peer.name), { error: 'member_unavailable' })
    req.draft?.('editing')
    return { text: '周一上线。' }
  })
  assert.deepEqual(calls, [lead.name, peer.name])
  assert.deepEqual(drafts, [[peer.id, 'writing'], [peer.id, ''], [lead.id, 'editing'], [lead.id, '']])
  assert.deepEqual(store.messages(group.id, 10).map(m => [m.sender, m.text]), [
    ['user', owner], [lead.id, '@Lin Chen 如何开篇？'], [peer.id, '先说上线时间。'], [lead.id, '周一上线。'],
  ])
  for (const id of [...group.members, outsider.id]) assert.deepEqual(store.messages(id, 10), [])
})

test('an automated briefing uses its bot’s own model without a default route', async t => {
  const { store, lead, controller } = fixture(t)
  const model = { provider: 'local', model: 'daily', reasoningEffort: 'medium' }
  const bot = store.saveBot({ id: lead.id, model })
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
  const { store, group, lead, peer, outsider, note, send } = fixture(t)
  note(lead.id, 'private DM instructions')
  note(group.id, 'public context')
  store.append(lead.id, 'user', 'private DM history')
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
  await send(lead.id, 'private follow-up', async req => {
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
  const { store, group, lead, peer, reviewer, send } = fixture(t)
  for (let i = 0; i < 30; i++) store.append(group.id, peer.id, 'turn ' + i)
  store.saveGroup({ id: group.id, members: [lead.id, reviewer.id] })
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

test('cancelling a lead turn prevents late drafts, new questions, and the final reply', async t => {
  const { store, group, peer, controller, drafts, send } = fixture(t)
  await assert.rejects(send(group.id, 'check', async req => {
    controller.abort(new Error('cancelled'))
    req.draft?.('stale draft')
    await assert.rejects(async () => req.tools!.ask_member.run({ name: peer.name, question: 'late' }), /cancelled/)
    return { text: 'late reply' }
  }), /cancelled/)
  assert.deepEqual(drafts, [])
  assert.deepEqual(store.messages(group.id, 10).map(m => m.text), ['check'])
})
