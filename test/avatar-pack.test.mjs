import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { linkSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { crc32, deflateRawSync } from 'node:zlib'
import { MAX_ZIP, actions, parseAvatar, readAvatar, readAvatarFiles, states, unzipAvatar, zipAvatar }
  from '../skills/cobot-avatar-creator/scripts/pack.mjs'
import { tempDirectory } from './temp-directory.ts'

const cli = fileURLToPath(new URL('../skills/cobot-avatar-creator/scripts/pack.mjs', import.meta.url))
// Same tiny 64 × 64 RGBA fixture encoded as PNG and lossless WebP.
const still = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAYAAACqaXHeAAAAKUlEQVR4nO3BAQ0AAAzDoPo3/etYAlRdAAAAAAAAAAAAAAAAAAAAwLIHP8QBADhnLVcAAAAASUVORK5CYII=', 'base64')
const webp = Buffer.from('UklGRiIAAABXRUJQVlA4TBYAAAAvP8APEA8QEfMfQkiQ4P/1toj+Z+4D', 'base64')
const art = { idle: 'idle.png' }
const spec = { schemaVersion: 1, id: 'kit', name: { zh: '测试', en: 'Kit' }, author: 'Author', license: 'MIT',
  portrait: art, pet: art }
function pack(fields = {}) {
  return new Map([['avatar.json', Buffer.from(JSON.stringify({ ...spec, ...fields }))], ['idle.png', still]])
}
function animation(count) {
  const header = Buffer.from('524946460000000057454250565038580a000000120000003f00003f0000414e494d06000000000000000000', 'hex')
  const frame = Buffer.concat([Buffer.from('414e4d462e0000000000000000003f00003f000064000002', 'hex'), webp.subarray(12)])
  const out = Buffer.concat([header, ...Array(count).fill(frame)])
  out.writeUInt32LE(out.length - 8, 4)
  return out
}

test('Create from named artwork and preview an escaped, offline pack without overwriting files', () => {
  const root = tempDirectory('skill-')
  const folder = join(root, 'moss')
  const html = join(root, 'moss.html')
  const run = (script, ...args) => execFileSync(process.execPath, [join(cli, '..', script), folder, ...args], { stdio: 'pipe' })
  const create = () => run('create.mjs', '青苔', 'Moss', '<script>evil()</script>', 'Personal preview')
  mkdirSync(join(folder, 'portrait'), { recursive: true })
  mkdirSync(join(folder, 'pet'))
  writeFileSync(join(folder, 'portrait', 'thinking.webp'), animation(2))
  writeFileSync(join(folder, 'pet', 'error.png'), still)
  writeFileSync(join(folder, 'pet', 'rest.webp'), animation(3))
  assert.throws(create, /transparent/)
  writeFileSync(join(folder, 'portrait', 'idle.png'), still)
  assert.throws(create, /transparent/)
  writeFileSync(join(folder, 'pet', 'idle.webp'), webp)
  create()
  assert.throws(create, /existing/)
  const spec = readAvatar(folder)
  assert.equal(spec.id, 'moss')
  assert.ok(spec.portrait.states.thinking && spec.pet.actions.error && spec.pet.states.idle && spec.animated)
  assert.equal(spec.preview, spec.portrait.idle)
  assert.notEqual(spec.pet.idle, spec.preview)
  run('preview.mjs', html)
  assert.throws(() => run('preview.mjs', html))
  const preview = readFileSync(html, 'utf8')
  assert.match(preview, /&lt;script&gt;/)
  assert.doesNotMatch(preview, /<script|https?:/i)
  assert.ok(preview.includes(spec.portrait.states.thinking))
  assert.ok(preview.includes(spec.pet.states.idle))
  for (const size of [22, 40, 48]) assert.equal(preview.match(new RegExp(` width="${size}"`, 'g')).length, 4)
  assert.equal(preview.match(/ width="104"/g).length, 6)
})

test('Skill and runtime round-trip a standalone, deterministic pack with no implicit installation', () => {
  const folder = tempDirectory('art-')
  const output = join(tempDirectory('zip-'), 'kit.cobot-avatar.zip')
  const files = pack({
    portrait: { ...art, actions: { petted: 'happy.webp' } },
    pet: { ...art, states: { working: 'states/busy.webp' } },
    preview: 'happy.webp',
  })
  files.set('states/busy.webp', animation(3)).set('happy.webp', webp).set('LICENSE', Buffer.from('MIT'))
  mkdirSync(join(folder, 'states'))
  for (const [name, bytes] of files) writeFileSync(join(folder, name), bytes)
  const run = (...args) => execFileSync(process.execPath, [cli, ...args], { encoding: 'utf8', stdio: 'pipe' })
  assert.match(run('check', folder), /Verified/)
  run('pack', folder, output)
  assert.throws(() => run('pack', folder, output))
  const zip = readFileSync(output)
  assert.deepEqual(zip, zipAvatar(new Map([...files].reverse())))
  assert.deepEqual(unzipAvatar(zip), files)
  const item = readAvatar(folder)
  assert.equal(item.animated, true)
  assert.ok(item.pet.states.working.startsWith('data:image/webp;base64,'))
  assert.equal(item.portrait.actions.petted, 'data:image/webp;base64,' + webp.toString('base64'))
  assert.deepEqual(item.portrait.states, {})
  assert.deepEqual(item.pet.actions, {})
  assert.equal(item.preview, item.portrait.actions.petted)
  assert.deepEqual(parseAvatar(unzipAvatar(zip)), item)
  assert.deepEqual(readAvatarFiles(folder), files)
  assert.equal(parseAvatar(pack()).animated, false)
})

test('Both variants can include a full set of distinct images in the same package', () => {
  const files = new Map([['preview.webp', webp], ['LICENSE', Buffer.from('MIT')]])
  function variant(name) {
    const image = slot => {
      const path = name + '/' + slot + '.png'
      files.set(path, still)
      return path
    }
    const clips = names => Object.fromEntries(names.map(key => [key, image(key === 'idle' ? 'rest' : key)]))
    return { idle: image('idle'), states: clips(states), actions: clips(actions) }
  }
  const manifest = { ...spec, preview: 'preview.webp', portrait: variant('portrait'), pet: variant('pet') }
  files.set('avatar.json', Buffer.from(JSON.stringify(manifest)))
  assert.equal(files.size, 27)
  assert.deepEqual(unzipAvatar(zipAvatar(files)), files)
})

test('Both variants require a still image and accept only known bindings', () => {
  for (const key of ['portrait', 'pet']) {
    for (const invalid of [undefined, null, 'idle.png', {}, { ...art, preview: 'idle.png' },
      { idle: '../icon.png' }, { ...art, actions: { event: 'idle.png' } },
      { ...art, states: null }, { ...art, states: { working: 'missing.png' } }])
      assert.throws(() => parseAvatar(pack({ [key]: invalid })))
    assert.throws(() => parseAvatar(pack({ [key]: { idle: 'live.webp' } }).set('live.webp', animation(1))), /static/)
  }
  assert.throws(() => parseAvatar(pack({ portrait: undefined, pet: undefined, idle: 'idle.png' })))
})

test('Reject malformed manifests, extra files, unknown bindings, external paths and oversized payloads', () => {
  for (const fields of [{ schemaVersion: 2 }, { author: '' }, { name: ['en'] }, { script: true },
    { preview: 'https://example.com/icon.webp' }, { actions: {} }, { states: {} }, { idle: 'idle.png' }]) {
    assert.throws(() => parseAvatar(pack(fields)))
  }
  for (const id of ['logo', '', 'a/b', '../test', 'com1', 'abc\0', 'A', 'a'.repeat(49)])
    assert.throws(() => parseAvatar(pack({ id })))
  for (const path of ['note.txt', 'a.svg', 'extra.png', 'a.sh', 'src/file.js', 'private/a/b.webp', 'nul.png', '..\\bad.png'])
    assert.throws(() => parseAvatar(pack().set(path, still)))
  assert.throws(() => parseAvatar(pack().set('avatar.json', Buffer.alloc(17000))))
  assert.throws(() => parseAvatar(pack().set('idle.png', Buffer.alloc(512 * 1024 + 1))))
  const files = pack()
  for (let i = 0; i < 4; ++i) files.set(i + '.png', Buffer.alloc(512 * 1024))
  assert.throws(() => parseAvatar(files), /2 MiB/)
})

test('Reject forged image extensions, truncated or oversized frames and animated static fallbacks', () => {
  for (const bad of [webp, still.subarray(0, -1), Buffer.from('<svg/>')])
    assert.throws(() => parseAvatar(pack().set('idle.png', bad)))
  const picture = bytes => pack({ portrait: { ...art, states: { idle: 'live.webp' } } }).set('live.webp', bytes)
  assert.equal(parseAvatar(picture(animation(2))).animated, true)
  const malformed = animation(2)
  malformed.writeUIntLE(1023, malformed.indexOf('ANMF') + 8 + 6, 3)
  for (const bad of [animation(41), malformed, animation(0), still, webp.subarray(0, -1)])
    assert.throws(() => parseAvatar(picture(bad)))
  const header = Buffer.from(still)
  header[24] = 5
  header.writeUInt32BE(crc32(header.subarray(12, 29)), 29)
  assert.throws(() => parseAvatar(pack().set('idle.png', header)))
  assert.throws(() => parseAvatar(pack({ preview: 'icon.webp' }).set('icon.webp', animation(1))))
  assert.equal(parseAvatar(pack({ pet: { idle: 'icon.webp' } }).set('icon.webp', webp)).animated, false)
})

test('Encoded response sizes count aliases independently for each variant, excluding the catalog preview', () => {
  const chunk = Buffer.alloc(420000)
  chunk.writeUInt32BE(chunk.length - 12, 0)
  chunk.write('tEXtTitle\0', 4)
  chunk.fill('x', 14, chunk.length - 4)
  chunk.writeUInt32BE(crc32(chunk.subarray(4, -4)), chunk.length - 4)
  const large = Buffer.concat([still.subarray(0, 33), chunk, still.subarray(33)])
  const within = { ...art, states: { working: 'idle.png', speaking: 'idle.png' } }
  const oversized = { ...within, actions: { petted: 'idle.png' } }
  assert.ok(parseAvatar(pack({ portrait: within, pet: within }).set('idle.png', large)))
  for (const key of ['portrait', 'pet'])
    assert.throws(() => parseAvatar(pack({ [key]: oversized }).set('idle.png', large)), /response exceeds/)
})

test('Unpack validates path, CRC, size, flags, symlinks, duplicate and inconsistent records', () => {
  const zip = zipAvatar(pack({ preview: 'icon.png' }).set('icon.png', still))
  const central = zip.readUInt32LE(zip.length - 6)
  const index = zip.indexOf('idle.png', central)
  const localName = zip.readUInt32LE(index - 4) + 30
  for (const corrupt of [
    data => data.write('oops', 0),
    data => data.write('evil.png', localName),
    data => data.writeUInt16LE(0xa000, central + 40),
    data => data.writeUInt16LE(1, central + 8),
    data => data.writeUInt32LE(0x7fffffff, central + 24),
    data => data.writeUInt32LE(0, central + 16),
    data => data[data.indexOf('kit')]++,
    data => data.writeUInt32LE(12, central + 42),
    ...['../a.png', 'icon.png', 'nulx.exe', 'C:/t.png'].map(path => data => {
      data.write(path, localName)
      data.write(path, index)
    }),
  ]) {
    const copy = Buffer.from(zip)
    corrupt(copy)
    assert.throws(() => unzipAvatar(copy))
  }
  assert.throws(() => unzipAvatar(zip.subarray(0, -1)))
  assert.throws(() => unzipAvatar(Buffer.alloc(MAX_ZIP + 1)))
})

test('Read DEFLATE archives while enforcing actual expanded size', () => {
  const files = pack()
  const archive = zipAvatar(files)
  const start = archive.readUInt32LE(archive.length - 6) - still.length
  const compressed = deflateRawSync(still)
  const central = start + compressed.length
  const out = Buffer.concat([archive.subarray(0, start), compressed, archive.subarray(start + still.length)])
  out.writeUInt32LE(central, out.length - 6)
  const local = start - 38
  const record = out.indexOf('idle.png', central) - 46
  out.writeUInt16LE(8, local + 8)
  out.writeUInt16LE(8, record + 10)
  out.writeUInt32LE(compressed.length, local + 18)
  out.writeUInt32LE(compressed.length, record + 20)
  assert.deepEqual(unzipAvatar(out), files)
  out.writeUInt32LE(2, local + 22)
  out.writeUInt32LE(2, record + 24)
  assert.throws(() => unzipAvatar(out))
})

test('Loading a source directory rejects links, nested folders and hardlinks', () => {
  const folder = tempDirectory('linked-')
  writeFileSync(join(folder, 'idle.png'), still)
  linkSync(join(folder, 'idle.png'), join(tempDirectory('other-'), 'copy.png'))
  assert.throws(() => readAvatarFiles(folder))
  const nested = tempDirectory('nested-')
  mkdirSync(join(nested, 'states', 'other'), { recursive: true })
  assert.throws(() => readAvatarFiles(nested))
  if (process.platform !== 'win32') {
    const linked = tempDirectory('symlink-')
    symlinkSync(folder, join(linked, 'actions'))
    assert.throws(() => readAvatarFiles(linked))
  }
})
