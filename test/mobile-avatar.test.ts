import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test, type TestContext } from 'node:test'
import { crc32, deflateSync } from 'node:zlib'
import { zipAvatar } from '../skills/cobot-avatar-creator/scripts/pack.mjs'
import { avatars } from '../src/avatars.ts'
import { mobileAvatar } from '../src/mobile/avatar.ts'
import { changePetOptions } from '../src/pet-options.ts'
import type { ProjectMemory } from '../src/service.ts'
import { State } from '../src/state.ts'
import { tempDirectory } from './temp-directory.ts'

function fixture(t: TestContext) {
  const state = new State(tempDirectory('mobile-avatar-'))
  t.after(() => state.close())
  const memory = { state } as ProjectMemory
  const catalog = avatars(state)
  const read = () => mobileAvatar(memory)
  const select = (id: string) => catalog({ op: 'select', id }, false)
  function install(file: string, image: Buffer, update = false) {
    const id = 'custom-persona'
    const manifest = {
      schemaVersion: 1, id, name: { en: 'Private pack', zh: '自定义' }, author: 'Private author', license: 'MIT',
      preview: 'other.png', portrait: { idle: file }, pet: { idle: 'other.png' },
    }
    const data = zipAvatar(new Map([
      ['avatar.json', Buffer.from(JSON.stringify(manifest))], [file, image], ['other.png', png(80)],
    ])).toString('base64')
    catalog({ op: 'import', data, ...(update && { update: id }) }, false)
    select(id)
  }
  return { state, read, select, install }
}

function png(size: number, comment = '') {
  function chunk(name: string, data: Buffer) {
    const output = Buffer.alloc(data.length + 12)
    output.writeUInt32BE(data.length)
    output.write(name, 4)
    data.copy(output, 8)
    output.writeUInt32BE(crc32(output.subarray(4, -4)), output.length - 4)
    return output
  }
  const header = Buffer.alloc(13)
  header.writeUInt32BE(size)
  header.writeUInt32BE(size, 4)
  header.set([8, 6], 8)
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', header),
    ...(comment ? [chunk('tEXt', Buffer.from('Comment\0' + comment))] : []),
    chunk('IDAT', deflateSync(Buffer.alloc((size * 4 + 1) * size), { level: 0 })), chunk('IEND', Buffer.alloc(0))])
}

test('mobile chat follows desktop portrait and nickname changes independently per profile', t => {
  const { state, select, read } = fixture(t)
  const second = fixture(t)
  const original = read()
  assert.equal(original?.name, 'CoBot')
  assert.match(original?.uri ?? '', /^data:image\/webp;base64,/)
  select('inkdot')
  const ink = read()
  assert.match(ink?.uri ?? '', /^data:image\/png;base64,/)
  changePetOptions(state, { nickname: '  小墨  ' })
  assert.deepEqual(read(), { ...ink, name: '小墨' })
  assert.deepEqual(second.read(), original)
  for (const nickname of ['/private/local', 'token=example']) {
    changePetOptions(state, { nickname })
    assert.equal(read()?.name, 'CoBot')
  }
  state.set('avatarId', '../not-an-avatar')
  assert.deepEqual(read(), original)
})

test('only bounded static portrait pixels cross into mobile snapshots, including after pack updates', t => {
  const { install, read, state } = fixture(t)
  install('portrait.png', png(64, state.directory))
  assert.deepEqual(read(), { name: 'CoBot', uri: 'data:image/png;base64,' + png(64).toString('base64') })
  install('portrait.png', png(200), true)
  assert.deepEqual(read(), { name: 'CoBot' })
  const webp = readFileSync(new URL('../avatars/whale-girl/portrait/idle.webp', import.meta.url))
  const extra = Buffer.from('EXIF\x08\0\0\0/private')
  const withExif = Buffer.concat([webp, extra])
  withExif.writeUInt32LE(withExif.length - 8, 4)
  withExif[20] |= 0x08
  install('portrait.webp', withExif, true)
  assert.deepEqual(read(), { name: 'CoBot', uri: 'data:image/webp;base64,' + webp.toString('base64') })
})
