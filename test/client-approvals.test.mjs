import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createApprovals } from '../client/approvals.js'

const h = (type, props, ...children) => ({ type, props, children })
const project = { sessionId: 'session', taskId: 'task', status: 'waiting', workspaceTitle: 'Demo' }
const task = { room: 'bot', status: 'active', projects: [project] }

test('only active projects in this room show a prompt, with a link for a host without inline approvals', async () => {
  const opened = []
  const ctx = { get: () => undefined, uiWorkspace: { openSession(id) { opened.push(id) } } }
  const React = { useSyncExternalStore: (_, get) => get(), useState: () => [], useRef: () => ({}), useLayoutEffect: f => f() }
  const { Approvals } = createApprovals({ ctx, React, h, t: key => key })
  const current = [task, { ...task, room: 'other' }, { ...task, status: 'ended' }].map(task => ({ task }))
  const [prompts] = Approvals({ room: 'bot', model: { current } }).children
  assert.equal(prompts.length, 1)
  const [prompt] = prompts
  const [link, card] = prompt.type(prompt.props).children
  assert.equal(card, undefined)
  await link.props.onClick()
  assert.deepEqual(opened, ['session'])
})

test('an approval replaced during the access check cannot answer either request', async () => {
  const answers = []
  const request = { kind: 'approval', sessionId: 'session', key: 'first', reason: 'private', answerable: true,
    toolName: 'bash', callId: 'call', answer: decision => answers.push(decision) }
  const pending = new Map([['session', request]])
  const source = { getSnapshot: () => pending }
  let release, dispose, checks = 0, index = 0
  const mounted = { current: false }, state = []
  const ctx = { get: () => ({ pendingInteractions: source }),
    sessions: { retain: () => ({ release: () => { release = true } }) } }
  const React = { useSyncExternalStore: (_, get) => get(), useRef: () => mounted,
    useState() {
      const i = index++
      return [state[i], v => { state[i] = v }]
    },
    useLayoutEffect: f => { dispose ??= f() } }
  const { Approvals } = createApprovals({ React, h, ctx, t: key => key, refresh() {},
    async call(method, args) {
      assert.equal(method, 'cobot')
      assert.deepEqual(args, { op: 'approvalCurrent', room: 'bot', sessionId: 'session', taskId: 'task',
        callId: 'call', toolName: 'bash' })
      if (++checks === 2) pending.set('session', { ...request, key: 'second' })
      return { current: true, enabled: true }
    } })
  const [[prompt]] = Approvals({ room: 'bot', model: { current: [{ task }] }, SessionProvider: 'provider',
    renderSlot: (_, props) => props }).children
  const render = () => { index = 0; return prompt.type(prompt.props) }
  render()
  await new Promise(resolve => setImmediate(resolve))
  const [card] = render().children[1].children
  assert.ok(card.live())
  await card.decide('allowed-once')
  assert.equal(checks, 2)
  assert.deepEqual(answers, [])
  assert.equal(card.live(), false)
  dispose()
  assert.ok(release)
})
