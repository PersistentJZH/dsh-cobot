import { strict as assert } from 'node:assert'
import { createHash } from 'node:crypto'
import { existsSync, linkSync, mkdirSync, readFileSync, readdirSync, renameSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { MAX_ZIP, zipAvatar } from '../skills/cobot-avatar-creator/scripts/pack.mjs'
import { avatars } from '../src/avatars.ts'
import type { Host } from '../src/host.ts'
import { changePetOptions, petOptions } from '../src/pet-options.ts'
import type { ProjectMemory } from '../src/service.ts'
import { State } from '../src/state.ts'
import { uiDispatcher } from '../src/ui.ts'
import { tempDirectory } from './temp-directory.ts'

// A tiny 64 x 64 RGBA PNG with a blue square.
const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAYAAACqaXHeAAAAUklEQVR4nO3QMREAMAgEwdeClsjHE0hIS7E7cwYuAQAAAPio13M5AwwwwAADDDDAAAMMMMAAAwwwwAADDDDAAAMMMMAAAwwwwAADDDAAAAAAIAuzZfWX6RWGrgAAAABJRU5ErkJggg==',
  'base64'
)
const image = 'data:image/png;base64,' + png.toString('base64')
function pack(id: string) {
  const manifest = {
    schemaVersion: 1, id, author: 'Test', license: 'MIT', name: { zh: '方块', en: 'Square' },
    portrait: { idle: 'idle.png', states: { thinking: 'states/busy.png' } },
    pet: { idle: 'idle.png', states: { working: 'states/busy.png' }, actions: { success: 'states/busy.png' } },
  }
  return new Map([['avatar.json', Buffer.from(JSON.stringify(manifest))], ['idle.png', png], ['states/busy.png', png]])
}
const encoded = (id: string) => zipAvatar(pack(id)).toString('base64')
function place(root: string, id: string, folder = id) {
  for (const [name, bytes] of pack(id)) {
    const file = join(root, folder, name)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, bytes)
  }
}

function fixture(t: TestContext) {
  const state = new State(tempDirectory('avatars-profile-'))
  t.after(() => state.close())
  const local = join(state.directory, 'avatars')
  const bundled = tempDirectory('avatars-bundled-')
  place(bundled, 'inkdot')
  const api = avatars(state, bundled)
  const call = (op: string, args: Record<string, unknown> = {}) => api({ op, ...args }, false) as any
  return { state, local, bundled, call }
}

test('Avatar preferences persist per profile and the retired logo resolves to Ink Dot', t => {
  const { call, state, bundled, local } = fixture(t)
  const { items } = call('list')
  assert.deepEqual(items.map(item => item.id), ['inkdot'])
  assert.equal(items[0].reactive, true)
  assert.equal(items[0].preview, image)
  assert.ok(!('portrait' in items[0]) && !('pet' in items[0]))
  const revision = items[0].revision
  assert.match(revision, /^[a-f0-9]{20}$/u)
  assert.deepEqual(call('current'), { selected: 'inkdot', motion: true, revision })
  assert.throws(() => call('remove', { id: 'inkdot' }), /avatar_unavailable/)
  assert.throws(() => call('select', { id: '../inkdot' }), /avatar_unavailable/)
  assert.throws(() => call('motion', { value: 'true' }), /invalid_input/)
  call('motion', { value: false })
  state.set('avatarId', 'logo')
  assert.throws(() => call('select', { id: 'logo' }), /avatar_unavailable/)
  assert.deepEqual(avatars(state, bundled)({ op: 'current' }, true), { selected: 'inkdot', motion: false, revision })
  assert.equal(existsSync(local), false, 'Listing or selecting never creates an avatar directory')
})

test('Bubble previews upgrade independently of mute and keep an opt-out across other changes', t => {
  const { state } = fixture(t)
  state.set('petOptions', { quiet: true })
  assert.equal(petOptions(state).previews, true)
  changePetOptions(state, { previews: false })
  assert.equal(petOptions(state).quiet, true)
  changePetOptions(state, { quiet: false })
  assert.throws(() => changePetOptions(state, { previews: 'true' }), /invalid_input/)
  assert.equal(petOptions(state).previews, false)
})

test('Only bundled avatars can use hardlinks to the package store', t => {
  const { bundled, local, call } = fixture(t)
  const store = tempDirectory('avatar-store-')
  place(local, 'custom')
  linkSync(join(bundled, 'inkdot', 'avatar.json'), join(store, 'manifest'))
  linkSync(join(bundled, 'inkdot', 'states', 'busy.png'), join(store, 'animation'))
  linkSync(join(local, 'custom', 'idle.png'), join(store, 'local'))

  assert.deepEqual(call('list').items.map(item => item.id), ['inkdot'])
  assert.equal(call('current').selected, 'inkdot')
  assert.equal(call('get', { id: 'inkdot', variant: 'portrait' }).states.thinking, image)
  assert.equal(call('get', { id: 'inkdot', variant: 'pet' }).states.working, image)
  assert.throws(() => call('get', { id: 'custom', variant: 'portrait' }), /avatar_unavailable/)
})

test('Whale Girl is the default when installed and an explicit choice takes precedence', t => {
  const { call, state, bundled } = fixture(t)
  const install = () => call('import', { data: encoded('whale-girl') })
  assert.equal(call('current').selected, 'inkdot')
  install()
  assert.equal(call('current').selected, 'whale-girl')
  assert.deepEqual(call('list').items.map(item => item.id), ['whale-girl', 'inkdot'])
  call('select', { id: 'inkdot' })
  assert.deepEqual(avatars(state, bundled)({ op: 'current' }, true), call('current'))
  assert.equal(call('current').selected, 'inkdot')
  call('select', { id: 'whale-girl' })
  call('remove', { id: 'whale-girl' })
  assert.equal(call('current').selected, 'inkdot')
  install()
  assert.equal(call('current').selected, 'whale-girl')
})

test('Import validates before writing, never shadows or overwrites, and removal keeps the original art', t => {
  const { local, call } = fixture(t)
  for (const data of [null, '%%%', 'eA==', encoded('new') + ' ', Buffer.alloc(MAX_ZIP + 1).toString('base64')])
    assert.throws(() => call('import', { data }), /avatar_invalid/)
  assert.throws(() => call('import', { data: encoded('inkdot') }), /avatar_conflict/)
  assert.ok(!existsSync(local))
  const data = encoded('new')
  assert.deepEqual(call('import', { data }), { id: 'new' })
  assert.equal(call('current').selected, 'inkdot')
  assert.equal(call('list').items.at(-1).local, true)
  assert.throws(() => call('import', { data }), /avatar_conflict/)
  assert.deepEqual(readdirSync(local), ['new'])
  for (const variant of [undefined, 'states', '__proto__', ['portrait']])
    assert.throws(() => call('get', { id: 'new', variant }), /invalid_input/)
  assert.deepEqual(call('get', { id: 'new', variant: 'portrait' }),
    { idle: image, states: { thinking: image }, actions: {} })
  assert.deepEqual(call('get', { id: 'new', variant: 'pet' }),
    { idle: image, states: { working: image }, actions: { success: image } })
  call('select', { id: 'new' })
  assert.equal(call('current').selected, 'new')
  call('remove', { id: 'new' })
  assert.equal(call('current').selected, 'inkdot')
  assert.throws(() => call('get', { id: 'new' }), /avatar_unavailable/)
  const [hidden] = readdirSync(local)
  assert.ok(hidden.startsWith('.removed-new-'))
  assert.deepEqual(readFileSync(join(local, hidden, 'states', 'busy.png')), png)
  assert.deepEqual(call('import', { data }), { id: 'new' })
})

test('Explicit same-ID updates preserve selection, back up local art and invalidate stale revisions', t => {
  const { local, call, state, bundled } = fixture(t)
  const original = encoded('square')
  const update = (id, data) => call('import', { update: id, data })
  assert.throws(() => update('square', original), /avatar_conflict/)
  assert.throws(() => update('inkdot', encoded('inkdot')), /avatar_conflict/)
  assert.throws(() => call('import', { expectedId: 'other', data: original }), /avatar_invalid/)
  assert.ok(!existsSync(local))
  call('import', { expectedId: 'square', data: original })
  call('select', { id: 'square' })
  const before = call('current')
  const item = () => call('list').items.find(item => item.id === 'square')
  assert.equal(item().sha256, createHash('sha256').update(Buffer.from(original, 'base64')).digest('hex'))
  assert.equal(before.revision, item().revision)
  assert.throws(() => update('square', encoded('other')), /avatar_conflict/)
  assert.throws(() => update('square', 'invalid'), /avatar_invalid/)
  assert.deepEqual(call('current'), before)
  assert.deepEqual(readdirSync(local), ['square'])
  const changed = pack('square')
  changed.set('LICENSE', Buffer.from('New content'))
  const zip = zipAvatar(changed)
  update('square', zip.toString('base64'))
  assert.equal(call('current').selected, before.selected)
  assert.notEqual(call('current').revision, before.revision)
  assert.equal(call('list').revision, item().revision)
  assert.equal(item().sha256, createHash('sha256').update(zip).digest('hex'))
  assert.deepEqual(avatars(state, bundled)({ op: 'current' }, true), call('current'))
  const backup = readdirSync(local).find(name => name.startsWith('.previous-square-'))
  assert.ok(backup)
  assert.deepEqual(readFileSync(join(local, backup, 'idle.png')), png)
  assert.ok(!existsSync(join(local, backup, 'LICENSE')))
  assert.deepEqual(call('list').items.map(item => item.id), ['inkdot', 'square'])
  const edited = call('current').revision
  writeFileSync(join(local, 'square', 'LICENSE'), 'Manual changes')
  assert.notEqual(call('current').revision, edited)
  assert.equal(item().sha256, undefined)
})

test('Discovery skips broken, misnamed, shadowed and linked avatar directories', t => {
  const { call, local } = fixture(t)
  place(local, 'inkdot')
  place(local, 'real-id', 'wrong-id')
  place(local, 'broken')
  writeFileSync(join(local, 'broken', 'avatar.json'), '{}')
  place(local, 'square')
  if (process.platform !== 'win32') symlinkSync(join(local, 'square'), join(local, 'alias'))
  assert.deepEqual(call('list').items.map(item => item.id), ['inkdot', 'square'])
  for (const id of ['wrong-id', 'broken', 'alias'])
    assert.throws(() => call('import', { update: id, data: encoded(id) }), /avatar_conflict/)
  call('select', { id: 'square' })
  renameSync(join(local, 'square'), join(local, 'moved'))
  assert.equal(call('current').selected, 'inkdot')
  if (process.platform === 'win32') return
  const other = tempDirectory('unrelated-')
  place(other, 'external')
  renameSync(local, local + '-original')
  symlinkSync(other, local)
  assert.throws(() => call('remove', { id: 'external' }), /avatar_unavailable/)
  assert.throws(() => call('import', { data: encoded('other') }), /avatar_unavailable/)
  assert.deepEqual(readdirSync(other), ['external'])
})

test('Catalog updates after manual image changes and limits the number of local avatars', t => {
  const { call, local } = fixture(t)
  for (let i = 0; i < 32; i++) place(local, 'square-' + i)
  call('select', { id: 'square-1' })
  assert.throws(() => call('import', { data: encoded('other') }), /avatar_invalid/)
  assert.throws(() => call('import', { data: encoded('square-1') }), /avatar_conflict/)
  assert.deepEqual(call('import', { data: encoded('square-1'), update: 'square-1' }), { id: 'square-1' })
  writeFileSync(join(local, 'square-1', 'states', 'busy.png'), 'bad')
  assert.equal(call('current').selected, 'inkdot')
  assert.deepEqual(call('import', { data: encoded('other') }), { id: 'other' })
})

test('UI checks global access and read-only policy before avatar operations', async t => {
  const { state, local } = fixture(t)
  let allowed = true
  const host = {
    get: (name: string) => name === 'remoteAccess' ? { allows: () => allowed } :
      name === 'sandboxPolicy' ? { resolve: () => ({ mode: 'read-only' }) } : undefined,
  } as Host
  const dispatch = uiDispatcher(host, { state } as ProjectMemory, {} as never)
  const call = (op: string, signal = new AbortController().signal) => dispatch('avatars', { op }, signal) as Promise<any>
  assert.equal((await call('list')).readOnly, true)
  for (const op of ['select', 'motion', 'import', 'remove']) await assert.rejects(call(op), /read_only/)
  await assert.rejects(call('current', AbortSignal.abort()), /unavailable/)
  allowed = false
  for (const op of ['list', 'get', 'current']) await assert.rejects(call(op), /unavailable/)
  assert.equal(existsSync(local), false)
})
