import assert from 'node:assert/strict'
import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { test, type TestContext } from 'node:test'
import { avatars } from '../src/avatars.ts'
import { desktopPet, petFrame } from '../src/desktop-pet.ts'
import { petVoice } from '../src/pet-options.ts'
import { petPreviewText } from '../src/pet-preview.ts'
import { petPanel } from '../src/pet-panel.ts'
import { State } from '../src/state.ts'
import { tempDirectory } from './temp-directory.ts'

const idle = { mood: 'idle', latest: 4, sessionId: 'private', notification: undefined, delegated: undefined } as const
const copy = { 'pet.complete': 'Done', 'pet.delegated': 'Sent' }
test('Pet reactions require a fresh authorized report; restarting never replays it', () => {
  const receipt = { at: 5, kind: 'complete' as const, text: 'confidential', title: 'private' }
  const done = { ...idle, latest: 5, notification: receipt }
  assert.deepEqual(petFrame(undefined, done, copy), { type: 'status', mood: 'idle', action: 'greeting' })
  assert.equal(petFrame(done, done, copy), undefined)
  assert.equal(petFrame({ ...idle, latest: 5 }, done, copy), undefined)
  assert.equal(petFrame({ ...idle, sessionId: 'other' }, done, copy), undefined)
  assert.deepEqual(petFrame(idle, done, copy), { type: 'status', mood: 'idle', kind: 'complete', action: 'success', bubble: 'Done' })
  assert.deepEqual(petFrame(idle, { ...idle, latest: 6, delegated: 6, mood: 'working' }, copy),
    { type: 'status', mood: 'working', kind: 'delegated', action: 'delegated', bubble: 'Sent' })
  assert.deepEqual(petFrame(idle, { ...idle, mood: 'speaking' }, copy),
    { type: 'status', mood: 'speaking', action: undefined })
})

test('the caption changes within one animation without replaying alerts or exposing tool input', () => {
  const file = { ...idle, mood: 'working', activity: 'file' } as const
  const search = { ...file, activity: 'search', query: 'private' } as const
  assert.deepEqual(petFrame(file, search, copy), { type: 'status', mood: 'working', activity: 'search', action: undefined })
  assert.equal(petFrame(search, search, copy), undefined)
  assert.deepEqual(petFrame(search, { ...idle, activity: 'idle' }, copy),
    { type: 'status', mood: 'idle', activity: 'idle', action: undefined })
})

test('A new skill reminder gets one generic bubble', () => {
  const card = { ...idle, latest: 5, reminder: { at: 5, kind: 'skill' as const } }
  const labels = { 'pet.skill': 'Review a skill in CoBot' }
  assert.deepEqual(petFrame(idle, card, labels),
    { type: 'status', mood: 'idle', kind: 'skill', action: 'greeting', bubble: labels['pet.skill'] })
  assert.equal(petFrame(card, card, labels), undefined)
  assert.equal(petFrame(idle, { ...card, enabled: false }, labels), undefined)
})

function fixture(t: TestContext, status: Parameters<typeof desktopPet>[1] = () => idle,
  preview?: (at: number) => string | undefined, panel?: Parameters<typeof desktopPet>[5]) {
  const state = new State(tempDirectory('pet-'))
  const avatar = avatars(state)
  const frames: any[] = []
  const children: ChildProcessWithoutNullStreams[] = []
  let allowed = true
  let enabled = true
  let runtime = true
  const launch = async () => {
    if (!runtime) throw Error('pet_runtime')
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
      kill() { throw Error('Unexpected forced termination') },
    }) as unknown as ChildProcessWithoutNullStreams
    children.push(child)
    child.stdin.on('data', bytes => {
      const message = JSON.parse(bytes)
      frames.push(message)
      if (message.type === 'setup') queueMicrotask(() => child.stdout.emit('data', '{"type":"ready"}\n'))
    })
    child.stdin.on('finish', () => child.emit('close'))
    return child
  }
  const pet = desktopPet(state, status, avatar, () => allowed, launch, panel, () => enabled, preview)
  const call = (op: string, value?: unknown, signal = new AbortController().signal) =>
    pet.call({ op, value, lang: 'zh' }, signal)
  const emit = (data: object) => children.at(-1)!.stdout.emit('data', JSON.stringify(data) + '\n')
  t.after(async () => {
    pet.dispose()
    // Let stdin finish and cancel the shutdown timer before the next test mocks timers.
    await new Promise(resolve => setImmediate(resolve))
    state.close()
  })
  return { state, avatar, frames, children, pet, call, emit, revoke: () => { allowed = false },
    assistant: (value: boolean) => { enabled = value }, install: (value: boolean) => { runtime = value } }
}

test('pet task bubbles use a single-use destination, group close completions and honor revocation', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: Date.now() })
  const item = { room: 'private-room', taskId: 'secret-id', name: '小研', kind: 'complete' as const, revision: 1 }
  let current = { ...idle, crew: { revision: 1, tasks: [item] } }
  const { call, emit, frames } = fixture(t, () => current)
  await call('options', { frequency: 'off' })
  await call('sync')
  const bubbles = () => frames.filter(f => f.taskAlert)
  const tick = () => t.mock.timers.tick(900)
  tick()
  assert.equal(bubbles().length, 0, 'no replay on startup')
  const done = { ...item, revision: 2 }
  current = { ...idle, crew: { revision: 2, tasks: [done] } }
  tick()
  const first = frames.at(-1)
  assert.equal(first.action, 'success')
  assert.equal(first.bubble, '小研 已完成任务。')
  assert.doesNotMatch(JSON.stringify(first), /secret-id|private-room/)
  await call('read', 4)
  tick()
  assert.equal(bubbles().length, 1)
  const latest = { ...item, room: 'group', taskId: 'latest', revision: 3 }
  current = { ...idle, crew: { revision: 3, tasks: [done, latest] } }
  tick()
  const batch = frames.at(-1)
  assert.equal(batch.bubble, '有 2 项任务已完成。')
  assert.equal(batch.batch, true)
  const click = frame => emit({ type: 'open', target: 'task', taskAlert: frame.taskAlert, room: 'wrong' })
  click(first)
  assert.equal((await call('watch')).open, false)
  click(batch)
  const route = await call('watch')
  assert.deepEqual([route.open, route.target, route.room, route.taskId], [true, 'task', 'group', 'latest'])
  click(batch)
  emit({ type: 'open', target: 'cobot' })
  const ordinary = await call('watch')
  assert.equal(ordinary.target, 'cobot')
  assert.equal(ordinary.taskId, undefined)
  current = { ...idle, crew: { revision: 4, tasks: [{ ...done, revision: 4 }] } }
  tick()
  click(frames.at(-1))
  current.crew.tasks = []
  assert.equal((await call('watch')).open, false, 'revalidate between click and navigation')
})

test('waiting outranks errors and completions, and quiet mode never replays hidden results', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: Date.now() })
  const base = { room: 'a', name: '小测', taskId: 't', revision: 0 }
  let current: ReturnType<Parameters<typeof desktopPet>[1]> = { ...idle, crew: { revision: 0, tasks: [] } }
  const { call, frames, emit } = fixture(t, () => current)
  await call('options', { frequency: 'off', previews: false })
  await call('sync')
  const tick = () => t.mock.timers.tick(900)
  const waiting = { ...base, kind: 'attention' as const }
  const failed = { ...base, taskId: 'f', kind: 'failed' as const, revision: 1 }
  const complete = { ...base, taskId: 'c', kind: 'complete' as const, revision: 2 }
  current = { ...idle, mood: 'waiting', activeCount: 2, waitingCount: 1,
    crew: { revision: 2, tasks: [complete, failed, waiting] } }
  tick()
  const bubbles = () => frames.filter(f => f.taskAlert)
  assert.equal(frames.at(-1).kind, 'attention')
  assert.equal(frames.at(-1).overview, '2 项任务进行中 · 1 项等你处理')
  assert.doesNotMatch(JSON.stringify(frames.at(-1)), /小测/)
  tick()
  assert.equal(bubbles().length, 1)
  emit({ type: 'dismiss' })
  tick()
  assert.equal(frames.at(-1).action, 'error')
  current = { ...idle, crew: { revision: 2, tasks: [complete] } }
  tick()
  assert.equal(frames.at(-1).action, 'success')
  current.crew!.tasks = []
  tick()
  assert.equal(frames.at(-1).clearBubble, true)
  await call('options', { quiet: true })
  current.crew = { revision: 3, tasks: [{ ...complete, revision: 3 }] }
  tick()
  await call('options', { quiet: false })
  tick()
  assert.equal(bubbles().length, 3)
})

test('a main reminder arriving with a Bot question survives until the question is dismissed', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: Date.now() })
  let current: ReturnType<Parameters<typeof desktopPet>[1]> = { ...idle, crew: { revision: 0, tasks: [] } }
  const { call, frames, emit } = fixture(t, () => current)
  await call('options', { frequency: 'off' })
  await call('sync')
  current = { ...idle, latest: 5, reminder: { at: 5, kind: 'reminder' }, mood: 'waiting', crew: { revision: 1,
    tasks: [{ room: 'qa', taskId: 'q', kind: 'attention', name: '小测', revision: 1 }] } }
  const alerts = () => frames.filter(f => f.bubble).map(f => f.kind)
  t.mock.timers.tick(1800)
  assert.deepEqual(alerts(), ['attention'])
  emit({ type: 'dismiss' })
  t.mock.timers.tick(1800)
  assert.deepEqual(alerts(), ['attention', 'reminder'])
})

test('Bot questions and blocked reviews show a safe reason once and clear when work resumes', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: Date.now() })
  let current: ReturnType<Parameters<typeof desktopPet>[1]> = { ...idle, crew: { revision: 0, tasks: [] } }
  const { call, frames } = fixture(t, () => current)
  await call('options', { frequency: 'off' })
  await call('sync')
  const bubbles = () => frames.filter(f => f.taskAlert).map(f => f.bubble)
  const base = { room: 'private-room', taskId: 'private-task', name: '小测', kind: 'attention' as const }
  const update = (revision: number, task: object) => {
    current = { ...idle, crew: { revision, tasks: [{ ...base, revision, ...task }] } }
    t.mock.timers.tick(1800)
  }
  update(1, { question: true, text: 'private question' })
  assert.deepEqual(bubbles(), ['小测 有个问题等你回复。'])
  update(1, { kind: 'working' })
  assert.equal(frames.at(-1).clearBubble, true)
  update(1, { question: true, revision: 0 })
  assert.equal(bubbles().length, 1, 'an expired question is not a fresh native approval')
  update(2, { reviewReason: 'conflict' })
  update(3, { reviewReason: 'wrongBranch' })
  update(4, { reviewReason: 'dirtySource' })
  update(5, { reviewReason: 'private branch' })
  assert.match(bubbles()[1], /冲突/)
  assert.match(bubbles()[2], /分支/)
  assert.match(bubbles()[3], /重叠/)
  assert.match(bubbles()[4], /无法合并/)
  assert.doesNotMatch(JSON.stringify(frames.filter(f => f.type === 'status')), /private/)
  await call('options', { previews: false })
  update(6, { reviewReason: 'conflict' })
  assert.equal(bubbles()[5], '有任务需要你确认。')
  update(7, { kind: 'working' })
  update(8, { kind: 'complete' })
  assert.equal(bubbles().length, 7)
  assert.equal(frames.at(-1).action, 'success')
})

test('preview text accepts short plain language and refuses suspicious or clipped content', () => {
  for (const text of [
    '有 2 个新 PR 等你评审，建议先看 #1451。', '会议提前到 3 点了。', 'The draft is ready for your review.',
    'The rollout is waiting on the last check.', '请先看 #12，#53 的检查还没过。', '#1451 有两条新回复。',
  ]) assert.equal(petPreviewText('  ' + text + '  '), text)
  for (const value of [
    undefined, null, {}, 25, '', '  ', '🔔', 'a'.repeat(400), '字'.repeat(38), 'do '.repeat(26),
    'Open https://example.org', 'Read docs.example.org now', 'x＠example.com', '[source](file:///tmp/x)',
    '文档在 ~/Documents/a', 'C:\\Users\\owner', '<b>Hi</b>', '**Important**', '## Briefing', 'One\nTwo', 'x\u202ey',
    '密码是 2049', 'API_KEY=private', 'sk-abcdefghijklmnop', '电话 138 1111 2222', 'OTP 5432',
  ]) assert.equal(petPreviewText(value), undefined)
})

test('only fresh visible model alerts get previews, revocation clears the bubble and never replays it', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: Date.now() })
  const calls: number[] = []
  let current: ReturnType<Parameters<typeof desktopPet>[1]> = idle
  let allowed = true
  const { call, frames, state } = fixture(t, () => current, at => {
    calls.push(at)
    return allowed ? '有一份文档需要你确认。' : undefined
  })
  await call('sync')
  const tick = (at: number, kind: 'briefing' | 'reminder' | 'skill' = 'briefing') => {
    current = { ...idle, latest: at, reminder: { at, kind } }
    state.set('cobotLatest', at)
    t.mock.timers.tick(900)
  }
  tick(5)
  assert.equal(frames.at(-1).bubble, '有一份文档需要你确认。')
  assert.equal(frames.at(-1).hasPreview, true)
  assert.deepEqual(calls, [5])
  allowed = false
  t.mock.timers.tick(900)
  assert.deepEqual(frames.at(-1), { type: 'status', clearBubble: true })
  allowed = true
  tick(5)
  tick(6, 'reminder')
  tick(7, 'skill')
  assert.deepEqual(calls, [5, 5])
  await call('options', { previews: false })
  tick(8)
  assert.equal(frames.at(-1).bubble, '有条新消息，要看看吗？')
  await call('options', { previews: true, quiet: true })
  tick(9)
  assert.equal(frames.at(-1).bubble, undefined)
  await call('options', { quiet: false })
  state.set('cobotLatest', 10)
  await call('read', 10)
  tick(10)
  assert.deepEqual(calls, [5, 5])
  current = { ...idle, latest: 11, notification: { at: 11, kind: 'progress' }, reminder: { at: 10, kind: 'briefing' } }
  t.mock.timers.tick(900)
  assert.equal(frames.at(-1).kind, 'progress')
  assert.equal(frames.at(-1).hasPreview, true)
  assert.equal(calls.at(-1), 11)
  await call('options', { quiet: true })
  t.mock.timers.tick(900)
  assert.equal(frames.at(-1).clearBubble, true)
  assert.equal(frames.filter(frame => frame.hasPreview).length, 2)
})

test('Desktop sync starts one pet with the chat character by default and remembers opt-outs', async t => {
  const { state, avatar, frames, children, call, emit } = fixture(t)
  assert.equal((await call('status')).enabled, false)
  assert.equal(children.length, 0)
  const [first, second] = await Promise.all([call('sync'), call('sync')])
  assert.ok(first.enabled && second.enabled)
  assert.equal(children.length, 1)
  const current = avatar({ op: 'current' }, true)
  assert.ok('selected' in current && current.selected === 'whale-girl')
  const head = avatar({ op: 'get', id: current.selected, variant: 'portrait' }, true)
  const body = avatar({ op: 'get', id: current.selected, variant: 'pet' }, true)
  assert.ok('idle' in head && 'idle' in body && head.idle !== body.idle)
  assert.equal(frames[0].selected, current.selected)
  assert.equal(frames[0].portrait, head.idle)
  assert.equal(frames[0].idle, body.idle)
  assert.deepEqual(frames[0].characters[0], { id: current.selected, name: '蓝色大肥鱼' })
  assert.equal(state.get('desktopPet', undefined), undefined, 'Startup leaves the preference unset')
  emit({ type: 'hide' })
  assert.equal((await call('sync')).enabled, false)
  assert.equal(children.length, 1)
  await call('set', true)
  await call('set', false)
  assert.equal((await call('sync')).enabled, false)
  assert.equal(children.length, 2)
})

test('Default startup respects assistant and write access and does not retry a missing runtime', async t => {
  const { call, children, assistant, install, revoke, pet } = fixture(t)
  assistant(false)
  assert.equal((await call('sync')).enabled, false)
  await assert.rejects(call('set', true), /assistant_disabled/)
  assistant(true)
  install(false)
  const result = await call('sync')
  assert.ok(result.failed && !result.retrying && !result.enabled)
  install(true)
  assert.ok((await call('sync')).failed)
  assert.equal(children.length, 0)
  assert.ok((await call('set', true)).enabled)
  pet.suspend()
  revoke()
  await assert.rejects(call('sync'), /read_only/)
  assert.equal(children.length, 1)
})

test('One native child follows appearance, position, click, hide, reset, and profile restoration', async t => {
  const { state, avatar, frames, children, pet, call, emit } = fixture(t)
  state.set('desktopPet', false)
  avatar({ op: 'select', id: 'inkdot' }, false)
  assert.equal((await call('sync')).enabled, false)
  assert.equal(children.length, 0)
  await Promise.all([call('set', true), call('set', true)])
  assert.equal(children.length, 1)
  assert.equal(frames[0].type, 'setup')
  const art = avatar({ op: 'get', id: 'inkdot', variant: 'pet' }, true)
  assert.ok('idle' in art)
  assert.equal(frames[0].idle, art.idle)
  assert.deepEqual(frames[0].states, art.states)
  assert.match(frames[0].states.working, /^data:image\/webp/)
  assert.equal(frames[1].mood, 'idle')
  assert.doesNotMatch(JSON.stringify(frames[1]), /private/)
  assert.equal(state.get('desktopPet', false), true)
  avatar({ op: 'motion', value: false }, false)
  pet.artwork()
  assert.equal(frames.at(-1).motion, true, 'Pet motion is independent of chat animation')
  await call('options', { motion: false, locked: true, opacity: 65 })
  assert.equal(frames.at(-1).motion, false)
  assert.equal(frames.at(-1).options.opacity, 65)
  assert.equal((await call('watch')).refresh, true)
  emit({ type: 'position', x: -200, y: 83 })
  emit({ type: 'position', x: 'wrong' })
  assert.deepEqual(state.get('petPosition', null), { x: -200, y: 83 })
  const pending = call('watch')
  emit({ type: 'open' })
  assert.equal((await pending).open, true)
  await call('reset')
  assert.equal(frames.at(-1).type, 'reset')
  const next = call('watch')
  emit({ type: 'hide' })
  const hidden = await next
  assert.ok(!hidden.enabled && !hidden.open)
  assert.equal(state.get('desktopPet', true), false)
  assert.equal(children[0].stdin.writableEnded, true)
  state.set('desktopPet', true)
  assert.ok((await call('sync')).enabled)
  assert.equal(children.length, 2)
  assert.equal(frames.at(-2).x, -200)
  assert.equal((await call('set', false)).enabled, false)
  assert.equal(children[1].stdin.writableEnded, true)
})

test('Only resolved theme changes reach the helper, and subsequent setups retain the current palette', async t => {
  const { pet, frames, children, call } = fixture(t)
  const send = (op: string, theme: string) =>
    pet.call({ op, theme, lang: 'zh', value: true }, new AbortController().signal)
  await send('set', 'dark')
  assert.equal(frames[0].type, 'setup')
  assert.equal(frames[0].theme, 'dark')
  const before = frames.length
  await send('theme', 'light')
  await send('theme', 'light')
  await send('sync', 'light')
  await assert.rejects(send('theme', 'system'), /invalid_input/)
  assert.deepEqual(frames.slice(before), [{ type: 'theme', theme: 'light' }])
  assert.equal(children.length, 1)
  await call('options', { size: 144 })
  pet.suspend()
  await call('sync')
  assert.deepEqual(frames.filter(f => f.type === 'setup').map(f => f.theme), ['dark', 'light', 'light'])
  await send('sync', 'dark')
  assert.deepEqual(frames.at(-1), { type: 'theme', theme: 'dark' })
})

test('Pet permission checks, cancelled watches and child failure do not grant or persist access', async t => {
  const { call, children, revoke, state, pet } = fixture(t)
  await assert.rejects(call('set', 1), /invalid_input/)
  await call('set', true)
  const abort = new AbortController()
  const watch = call('watch', undefined, abort.signal)
  abort.abort()
  await assert.rejects(watch, { name: 'AbortError' })
  children[0].emit('close')
  assert.ok((await call('sync')).failed)
  assert.equal(children.length, 1, 'No restart loop')
  assert.ok((await call('set', true)).enabled)
  revoke()
  pet.artwork()
  assert.equal(children[1].stdin.writableEnded, true)
  await assert.rejects(call('set', true), /read_only/)
  assert.equal(state.get('petPosition', null), null)
})

test('Native preference patches are validated atomically and only a fixed style reaches CoBot', async t => {
  const { call, state, emit, frames } = fixture(t)
  await call('set', true)
  const options = { size: 120, nickname: 'test instruction', style: 'gentle', frequency: 'off', clickThrough: true }
  await call('options', options)
  assert.match(petVoice(state), /warm/)
  assert.doesNotMatch(petVoice(state), /test instruction/)
  const before = (await call('status')).options
  for (const patch of [{ size: 79 }, { size: 193 }, { opacity: 5 }, { follow: 1 }, { talk: 'yes' },
    { frequency: 'always' }, { unknown: true }, { nickname: 'multi\nline' }, { style: 'constructor' }])
    await assert.rejects(call('options', { locked: true, ...patch }), /invalid_input/)
  assert.deepEqual((await call('status')).options, before)
  emit({ type: 'options', options: { size: 144, quiet: true } })
  assert.deepEqual(frames.at(-1).options, { ...before, size: 144, quiet: true })
  emit({ type: 'options', options: { follow: true } })
  assert.equal(frames.at(-1).options.follow, true)
  emit({ type: 'open', target: 'library' })
  assert.equal((await call('watch')).target, 'library')
  await call('set', false)
  await call('set', true)
  assert.equal((await call('status')).options.quiet, true)
  assert.equal((await call('status')).options.follow, true)
  emit({ type: 'options', options: { follow: false } })
  assert.equal(frames.at(-1).options.follow, false)
})

test('A reminder is generic, snoozes for ten minutes across restart and respects muted bubbles', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: Date.now() })
  let current: ReturnType<Parameters<typeof desktopPet>[1]> = idle
  const { call, emit, frames, state } = fixture(t, () => current)
  await call('options', { frequency: 'off' })
  await call('set', true)
  current = { ...idle, latest: 5, reminder: { at: 5, kind: 'reminder' } }
  t.mock.timers.tick(900)
  assert.equal(frames.at(-1).unread, true)
  assert.equal(frames.at(-1).kind, 'reminder')
  assert.doesNotMatch(JSON.stringify(frames.at(-1)), /private/)
  emit({ type: 'snooze' })
  assert.equal(frames.at(-1).unread, false)
  assert.equal(state.get('petSnooze', 0), Date.now() + 600000)
  await call('set', false)
  await new Promise(resolve => setImmediate(resolve))
  await call('set', true)
  t.mock.timers.tick(599400)
  const bubbles = () => frames.filter(row => row.bubble)
  assert.equal(bubbles().length, 1)
  await call('options', { quiet: true })
  t.mock.timers.tick(1800)
  assert.equal(bubbles().length, 1)
  await call('options', { quiet: false })
  t.mock.timers.tick(1800)
  assert.equal(bubbles().length, 2)
  assert.equal(state.get('petSnooze', 0), 0)
  await call('read')
  assert.equal(frames.at(-1).unread, false)
  state.set('cobotLatest', 6)
  current = { ...idle, latest: 6, reminder: { at: 6, kind: 'briefing' } }
  await call('read', 6)
  t.mock.timers.tick(900)
  assert.equal(bubbles().length, 2, 'An already-read notice cannot show up on the next poll')
  await call('set', false)
  await new Promise(resolve => setImmediate(resolve))
})

test('A crashed default helper retries three times and stops until explicitly re-enabled', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: Date.now() })
  const { call, children } = fixture(t)
  await call('sync')
  for (const delay of [1500, 5000, 15000]) {
    const count = children.length
    children.at(-1)!.emit('close')
    assert.equal((await call('status')).retrying, true)
    await new Promise(resolve => setImmediate(resolve))
    t.mock.timers.tick(delay - 1)
    assert.equal(children.length, count)
    t.mock.timers.tick(1)
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(children.length, count + 1)
    assert.equal((await call('status')).enabled, true)
  }
  children.at(-1)!.emit('close')
  assert.equal((await call('status')).retrying, false)
  assert.equal((await call('sync')).failed, true)
  assert.equal((await call('set', true)).enabled, true)
  await call('set', false)
  await new Promise(resolve => setImmediate(resolve))
})

test('Check-ins use local time, remain silent while busy and never repeat on restart', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: new Date(2026, 0, 5, 10).getTime() })
  let busy = true
  const { call, frames } = fixture(t, () => busy ? { ...idle, mood: 'working' } : idle)
  const greetings = () => frames.filter(row => row.kind === 'greeting')
  await call('set', true)
  assert.equal(greetings().length, 0)
  busy = false
  t.mock.timers.tick(1800)
  assert.equal(greetings().length, 1)
  assert.equal(greetings()[0].unread, undefined)
  await call('set', false)
  await new Promise(resolve => setImmediate(resolve))
  await call('set', true)
  t.mock.timers.tick(3600000)
  assert.equal(greetings().length, 1)
  await call('options', { frequency: 'normal' })
  t.mock.timers.tick(900)
  assert.equal(greetings().length, 2)
  await call('options', { frequency: 'off' })
  t.mock.timers.tick(3600000)
  assert.equal(greetings().length, 2)
  await call('set', false)
  await new Promise(resolve => setImmediate(resolve))
})

test('large image sends reach the pet panel while oversized text and control frames stay blocked', async t => {
  const received = []
  const { call, emit, frames } = fixture(t, undefined, undefined, {
    async view() { return { enabled: true, running: false, draft: '', messages: [], tasks: [] } },
    async command(event) {
      received.push(event)
      throw Error('model_image_unsupported')
    },
  })
  await call('sync')
  emit({ type: 'panel', visible: true })
  const payload = 'A'.repeat(300 * 1024)
  emit({ type: 'cancel', images: [payload] })
  emit({ type: 'send', text: payload, images: [] })
  const send = { type: 'send', text: '', images: ['data:image/png;base64,' + payload] }
  emit(send)
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(received, [send])
  assert.deepEqual(frames.find(f => f.type === 'result'),
    { type: 'result', op: 'send', ok: false, error: 'model_image_unsupported' })
})

test('Hidden panels never fetch or send, discard late reads and do not duplicate pending commands', async () => {
  const lifetime = new AbortController()
  const frames: object[] = []
  let reads = 0, commands = 0
  const pending = Promise.withResolvers<void>()
  const panel = petPanel({
    async view() {
      reads++
      await pending.promise
      return { enabled: true, running: true, draft: 'private', messages: [], tasks: [] }
    },
    async command() { commands++; await pending.promise; throw Error('/private/path') },
  }, () => true, () => 'zh', frame => frames.push(frame), () => {}, lifetime.signal)
  const send = () => panel.handle({ type: 'send', text: 'one' })
  await send()
  assert.equal(commands + reads, 0)
  panel.display(true)
  await panel.handle({ type: 'cancelSchedule', id: '1' })
  assert.equal(commands, 0)
  const sent = send()
  await send()
  panel.display(false)
  await send()
  assert.equal(reads, 1)
  assert.equal(commands, 1)
  pending.resolve()
  await sent
  assert.deepEqual(frames, [])
  panel.display(true)
  await send()
  assert.deepEqual(frames.at(-1), { type: 'result', op: 'send', ok: false, error: 'unavailable' })
  lifetime.abort()
  assert.equal(panel.visible(), false)
})
