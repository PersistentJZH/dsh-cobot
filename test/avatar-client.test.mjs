import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createAvatars } from '../client/avatars.js'

const { mood, reaction } = createAvatars({})

test('assignment rows share the current portrait, always use the static frame and follow character changes', async () => {
  const calls = []
  let read, data, selected = 'first'
  const { Still } = createAvatars({
    React: { useState: () => [] },
    h: (type, props) => typeof type === 'function' ? type(props) : props,
    ctx: { connection: {} },
    useView(method) { read = method; return { data } },
    async call(method, input) {
      assert.equal(method, 'avatars')
      calls.push(input.op)
      return input.op === 'current' ? { selected, motion: true, revision: '1' }
        : { idle: input.id + '.png', states: { idle: 'animated.webp' } }
    },
  })
  const render = () => Still({ size: 20, fallback: 'mark' })
  assert.equal(render(), 'mark')
  const [a, b] = await Promise.all([read(), read()])
  assert.equal(a, b)
  data = a
  assert.equal(render().src, 'first.png')
  assert.equal(render()['data-mood'], 'still')
  data = await read()
  assert.deepEqual(calls, ['current', 'get', 'current'])
  selected = 'second'
  data = await read()
  assert.equal(render().src, 'second.png')
})

test('Avatar priority follows visible tasks, streaming and one-shot reactions', () => {
  const task = status => ({ status: 'active', projects: [{ status }] })
  const data = { tasks: [task('running'), task('complete')] }
  assert.equal(mood(data, 'success'), 'success')
  assert.equal(mood(data), 'working')
  data.running = true
  assert.equal(mood(data, 'success'), 'thinking')
  data.draft = { text: 'start' }
  assert.equal(mood(data), 'speaking')
  data.tasks.push(task('waiting'))
  assert.equal(mood(data, 'petted'), 'waiting')
  data.tasks.forEach(t => { t.status = 'cancelled' })
  data.running = false
  assert.equal(mood(data), 'idle')
  assert.equal(mood(data, undefined, true), 'sleeping')
})

test('Only new project receipts play effects, without replay on reconnect, scrolling or revocation', () => {
  const cursor = { seq: 9, access: 'a', grants: 'g' }
  const fresh = { ...cursor, seq: 12 }
  const change = (kind, id = 10) => ({ cursor: fresh, messages: [{ id: String(id), project: {}, kind }] })
  assert.equal(reaction(cursor, change('delegated')), 'delegated')
  assert.equal(reaction(cursor, change('complete')), 'success')
  assert.equal(reaction(cursor, change('failed')), 'error')
  assert.equal(reaction(cursor, change('attention')), undefined)
  assert.equal(reaction(cursor, change('complete', 3)), undefined)
  for (const before of [undefined, fresh, { ...cursor, access: 'revoked' }, { ...cursor, grants: 'changed' }])
    assert.equal(reaction(before, change('complete')), undefined)
})

test('Desktop clicks open CoBot even when the sidebar is hidden and stop watching on hide', async t => {
  const { runInNewContext } = await import('node:vm')
  const factory = runInNewContext('(' + createAvatars + ')', {
    window: { dshDesktop: {} }, AbortController, clearTimeout, setTimeout,
  })
  const operations = []
  let opened = 0
  let refreshed = 0
  const { connectPet } = factory({
    ctx: { connection: {} }, t: () => 'zh',
    call: async (method, payload) => {
      assert.equal(method, 'pet')
      operations.push(payload.op)
      if (payload.op === 'sync') return { available: true, enabled: true }
      return { enabled: false, open: true }
    },
  })
  t.after(connectPet(() => opened++, () => refreshed++))
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(operations, ['sync', 'watch'])
  assert.equal(opened, 1)
  assert.equal(refreshed, 2)
})

test('Desktop pet follows the resolved DSH palette without restarting its watch or duplicating listeners', async () => {
  const { runInNewContext } = await import('node:vm')
  const factory = runInNewContext('(' + createAvatars + ')', {
    window: { dshDesktop: {} }, AbortController, clearTimeout, setTimeout,
  })
  let scheme = 'dark', online = true, enabled = true, change, reconnect
  const getTheme = () => ({ preference: 'system', active: { colorScheme: scheme } })
  const generation = {
    getSnapshot: () => online,
    subscribe(fn) { reconnect = fn; return () => { reconnect = undefined } },
  }
  const operations = []
  const { connectPet, syncPet } = factory({
    t: () => 'zh',
    ctx: {
      connection: { generation },
      get: name => name === 'theme' && { getTheme },
      on(name, listener) {
        assert.equal(name, 'theme/change')
        assert.equal(change, undefined)
        change = listener
        return () => { change = undefined }
      },
    },
    async call(method, { op, theme }, signal) {
      operations.push([op, theme])
      if (op === 'watch') return new Promise(resolve => signal.addEventListener('abort', resolve))
      return { available: true, enabled }
    },
  })
  const dispose = connectPet(() => {}, () => {})
  scheme = 'light' // Switched while the first setup was pending.
  await new Promise(resolve => setImmediate(resolve))
  change(getTheme())
  scheme = 'dark'
  change(getTheme())
  assert.deepEqual(operations, [['sync', 'dark'], ['theme', 'light'], ['watch', undefined], ['theme', 'dark']])
  online = false
  await reconnect()
  scheme = 'light'
  change(getTheme())
  assert.equal(operations.length, 4)
  online = true
  enabled = false
  await reconnect()
  assert.deepEqual(operations.at(-1), ['sync', 'light'])
  scheme = 'dark'
  change(getTheme())
  assert.equal(operations.length, 5)
  void syncPet()
  assert.deepEqual(operations.at(-1), ['sync', 'dark'])
  dispose()
  assert.equal(change, undefined)
  assert.equal(reconnect, undefined)
})
