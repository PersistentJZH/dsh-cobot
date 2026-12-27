import assert from 'node:assert/strict'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'
import { loadMemoryClient } from '../client/index.js'

test('session handoff stays in the source, deduplicates clicks, and opens the saved task only on request', async () => {
  let plugin, menu, Assistant, selected
  const calls = [], notices = []
  const window = { __ModuleLoader__: { load: value => { plugin = value } } }
  runInNewContext('(' + loadMemoryClient + ')({}, "", () => ({}), () => "chat", null, () => {}, () => {}, null, null, ' +
    '() => ({}), ...Array(12), () => ({}), null, null, () => {})', { window, EventTarget, CustomEvent })
  const ctx = {
    effect() {},
    inject: ([name], mount) => mount(name === 'contextMenus' ? { ...ctx, effect: fn => fn() } : ctx),
    contextMenus: {
      register: provider => { menu = provider },
      notify: (...args) => notices.push(args),
    },
    locale: { bind: () => key => key === 'language' ? 'zh' : key },
    connection: { rpc: { call: async (_, method, args) => {
      calls.push([method, args.op, args.sessionId, args.language])
      return calls.length === 1 ? { ok: false, error: { code: 'handoff_workspace', message: 'private path' } }
        : { ok: true, value: { taskId: 'saved' } }
    } } },
    layout: { selectPanel: id => { selected = id } },
    slots: {
      inject: (_, mount) => mount(),
      register({ name, key }, component) { if (name === 'main' && key === 'dsh-cobot/cobot') Assistant = component },
    },
  }
  plugin.factory(() => ({
    createElement: (type, props) => ({ type, props }),
    useSyncExternalStore: (_, read) => read(),
  })).apply(ctx)
  assert.equal(menu.target, 'sessionHeader')
  const entry = sessionId => menu.resolve({ sessionId })[0]
  const original = entry('source')
  assert.equal(original.label, 'handoff.label')
  assert.equal(calls.length, 0)
  const first = original.run()
  assert.equal(entry('source').disabled, true)
  assert.equal(entry('other').disabled, false)
  assert.equal(notices[0][0], 'handoff.pending')
  await Promise.all([first, original.run()])
  assert.deepEqual(calls, [['cobot/cobot', 'handoff', 'source', 'zh']])
  assert.deepEqual(notices.at(-1), ['error.handoff_workspace'])
  assert.equal(entry('source').disabled, false)
  await entry('source').run()
  assert.equal(selected, undefined)
  const [label, success, view] = notices.at(-1)
  assert.equal(label, 'handoff.saved')
  assert.equal(success, true)
  view.run()
  assert.equal(selected, 'dsh-cobot/cobot')
  const { type, props } = Assistant({})
  assert.equal(type, 'chat')
  assert.equal(props.destination.takeTask(), 'saved')
  assert.equal(Assistant({}).props.destination.takeTask(), undefined)
})
