import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createChat, createReplyText } from '../client/chat.js'
import { createComposer, createComposerMenus } from '../client/composer.js'
import { createMentions } from '../client/mentions.js'
import { createTaskCenter } from '../client/task-center.js'
import { createTimeline } from '../client/timeline.js'
import { hasFileMention } from '../src/cobot-mentions.ts'

const png = { type: 'image/png', size: 4, url: 'data:image/png;base64,dGVzdA==' }

// Mount the actual main chat and its composer with a local RPC recorder.
function panel(t) {
  const ui = { calls: [], data: { enabled: true, messages: [], sessionId: 'primary' } }
  const previous = { FileReader: globalThis.FileReader, Image: globalThis.Image, IntersectionObserver: globalThis.IntersectionObserver }
  t.after(() => Object.assign(globalThis, previous))
  globalThis.FileReader = class { readAsDataURL(file) { this.result = file.url; this.onload() } }
  globalThis.Image = class { set src(url) { this.onload() } }
  globalThis.IntersectionObserver = class {
    constructor(callback) { ui.visible = isIntersecting => callback([{ isIntersecting }]) }
    observe() {}
  }
  const hooks = new Map()
  let scope, index
  const slot = () => scope + ':' + index++
  const React = {
    memo: fn => fn, useMemo: fn => fn(), useCallback: fn => fn, useLayoutEffect() {}, useId: slot,
    useEffect(fn) { if (scope === 'MessageImages') fn() },
    useState(initial) {
      const key = slot()
      if (!hooks.has(key)) hooks.set(key, initial)
      return [hooks.get(key), value => hooks.set(key, value)]
    },
    useRef: current => React.useState({ current })[0],
  }
  function h(type, props, ...children) {
    if (typeof type === 'function') {
      const parent = scope, offset = index
      scope = type.name + (props?.control || '')
      index = 0
      if (scope === 'Composer') ui.write = props.write
      const result = type({ ...props, children })
      scope = parent
      index = offset
      return result
    }
    if (props?.['data-memory']) ui.controls[props['data-memory']] = props
    if (type === 'textarea') { ui.field = props; props.ref.current = { focus() {} } }
    if (type === 'input' && props.type === 'file') ui.upload = props
    if (props?.type === 'submit') ui.send = props
    if (props?.onSubmit) ui.submit = () => props.onSubmit({ preventDefault() {} })
    return children.flat(Infinity).filter(Boolean).join(' ')
  }
  const Chat = createChat({
    ctx: { connection: { generation: { getSnapshot: () => ui.generation } } },
    React, h, createReplyText, createComposer, createComposerMenus, createMentions, hasFileMention,
    createTaskCenter, createTimeline, t: key => key === 'language' ? 'en' : key, date: String,
    avatars: { Avatar: () => '', useAvatar: () => ({}), useMood: () => ({}) },
    useSidebar: () => ({}), crewIcon: () => '', Problem: () => '', Markdown: ({ text }) => text,
    useView(method, args = {}, interval, merge) {
      if (!method) return {}
      if (args.op === 'view') ui.merge = merge
      if (args.op === 'images') { ui.read = args; return { data: { images: [png.url] } } }
      return args.op === 'view' ? { data: ui.data } : {}
    },
    useAction: () => ({ run: async (method, args) => {
      assert.equal(method, 'cobot')
      ui.calls.push(args)
      return !ui.failed
    } }),
  })
  ui.render = () => { ui.controls = {}; return h(Chat) }
  ui.paste = async files => {
    let prevented = false
    await ui.field.onPaste({ clipboardData: { files }, preventDefault() { prevented = true } })
    assert.equal(prevented, files.length > 0)
    return ui.render()
  }
  ui.remount = () => { hooks.clear(); ui.render() }
  ui.render()
  return ui
}

test('Main CoBot shows additional messages through stream updates and withdraws only the selected input', async t => {
  const ui = panel(t)
  Object.assign(ui.data, { running: true, cursor: { key: 1 }, draft: { key: 1, text: 'Reviewing' } })
  ui.write('Also run tests')
  ui.render()
  assert.ok(ui.controls['chat-stop'])
  assert.equal(ui.send.disabled, false)
  ui.field.onKeyDown({ key: 'Enter', nativeEvent: { isComposing: true } })
  ui.field.onKeyDown({ key: 'Enter', nativeEvent: {}, shiftKey: true })
  assert.equal(ui.calls.length, 0)
  ui.field.onKeyDown({ key: 'Enter', nativeEvent: {}, preventDefault() {} })
  await new Promise(resolve => setImmediate(resolve))
  const [{ requestId, ...request }] = ui.calls
  assert.ok(requestId)
  assert.deepEqual(request, { op: 'send', room: 'cobot', text: 'Also run tests', files: [] })
  ui.data.queued = [
    { id: 'first', text: request.text, reference: 'Task A', steering: true, canWithdraw: true },
    { id: 'second', text: 'Use screenshot', imageCount: 1, steering: false, canWithdraw: false },
  ]
  assert.match(ui.render(), /Reviewing.*Task A.*Also run tests.*steerPending.*crew.withdraw.*crew.queuedImages.*Use screenshot.*crew.queued/)
  assert.equal(ui.field.value, '')
  ui.write('Next draft')
  ui.data = ui.merge(ui.data, { cursor: { key: 1 }, patch: { offset: 9, text: ' files' } })
  assert.match(ui.render(), /Reviewing files.*Also run tests.*Use screenshot/)
  assert.equal(ui.controls['chat-withdraw'].type, 'button')
  await ui.controls['chat-withdraw'].onClick()
  assert.deepEqual(ui.calls.slice(1), [{ op: 'withdraw', room: 'cobot', id: 'first', sessionId: 'primary' }])
  ui.data.queued.shift()
  assert.doesNotMatch(ui.render(), /Also run tests|crew.withdraw/)
  assert.equal(ui.field.value, 'Next draft')
  delete ui.data.queued
  ui.data.messages = [{ role: 'user', id: '5', text: 'Use screenshot', at: Date.now() }]
  const delivered = ui.render()
  assert.equal(delivered.match(/Use screenshot/g).length, 1)
  assert.doesNotMatch(delivered, /crew.queued/)
})

test('Main CoBot shows pending input before the first turn but never offers withdrawal in read-only mode', t => {
  const ui = panel(t)
  ui.data.queued = [{ id: 'only', text: 'First message', canWithdraw: true }]
  ui.data.readOnly = true
  assert.match(ui.render(), /First message.*crew.queued/)
  assert.equal(ui.controls['chat-withdraw'], undefined)
})

test('Main CoBot preserves pasted images on failure and clears them only after an image-only send succeeds', async t => {
  const ui = panel(t)
  await ui.paste([])
  assert.equal(ui.send.disabled, true)
  assert.match(await ui.paste(Array(5).fill(png)), /error.image_limit/)
  assert.equal(ui.send.disabled, true)
  await ui.paste([png])
  ui.remount()
  assert.ok(ui.controls['chat-image'])
  ui.controls['chat-removeImage'].onClick()
  ui.render()
  assert.equal(ui.send.disabled, true)
  await ui.paste([png])
  assert.equal(ui.send.disabled, false)
  ui.failed = true
  await ui.submit()
  ui.render()
  const { requestId, ...body } = ui.calls[0]
  assert.ok(requestId)
  assert.deepEqual(body, { op: 'send', room: 'cobot', images: [png.url], files: [], text: '' })
  assert.ok(ui.controls['chat-image'])
  ui.failed = false
  await ui.submit()
  ui.render()
  assert.equal(ui.controls['chat-image'], undefined)
  assert.equal(ui.send.disabled, true)
})

test('Main CoBot keeps an uploaded image with a task, text and file mention, then sends plain text without attachments', async t => {
  const ui = panel(t)
  ui.data.tasks = [{ id: 'task', origin: 7, title: 'Review', projects: [] }]
  const file = { token: '@project/file.md', workspace: 'project', path: 'file.md' }
  ui.write('Explain', [{ ...file, at: 7 }], [], 'task')
  ui.controls['chat-add'].onClick()
  assert.match(ui.render(), /crew.addImage/)
  assert.ok(ui.controls['chat-files'])
  const target = { files: [png], value: 'screen.png' }
  await ui.upload.onChange({ target })
  assert.equal(target.value, '')
  ui.render()
  await ui.submit()
  const { requestId, ...body } = ui.calls[0]
  assert.deepEqual(body, { op: 'send', room: 'cobot', taskId: 'task', text: 'Explain @project/file.md',
    files: [file], images: [png.url] })
  ui.render()
  ui.write('New message')
  ui.render()
  await ui.submit()
  assert.equal(ui.calls[1].text, 'New message')
  assert.equal(ui.calls[1].images, undefined)
  assert.equal(ui.calls[1].taskId, undefined)
})

test('Main CoBot accepts clipboard file items and never restores images into a different connection', async t => {
  const ui = panel(t)
  ui.generation = 1
  ui.render()
  const item = { type: 'image/png', kind: 'file', getAsFile: () => png }
  await ui.field.onPaste({ clipboardData: { items: [item] }, preventDefault() {} })
  ui.render()
  assert.ok(ui.controls['chat-image'])
  ui.generation = 2
  ui.remount()
  assert.equal(ui.controls['chat-image'], undefined)
  assert.equal(ui.send.disabled, true)
})

test('Main CoBot reads image history only near the viewport and scopes requests to the current session', t => {
  const ui = panel(t)
  ui.data.messages = [{ role: 'user', id: '7', at: Date.now(), text: '', imageCount: 1 }]
  assert.match(ui.render(), /crew.image × 1/)
  assert.equal(ui.read, undefined)
  ui.visible(true)
  ui.render()
  assert.deepEqual(ui.read, { op: 'images', room: 'cobot', sessionId: 'primary', id: '7' })
  assert.ok(ui.controls['chat-image'])
  ui.visible(false)
  ui.render()
  assert.equal(ui.controls['chat-image'], undefined)
})
