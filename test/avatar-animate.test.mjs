import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { checkAnimation } from '../skills/cobot-avatar-creator/scripts/pack.mjs'
import { tempDirectory } from './temp-directory.ts'

const cli = fileURLToPath(new URL('../skills/cobot-avatar-creator/scripts/animate.mjs', import.meta.url))
const available = spawnSync('ffmpeg', ['-hide_banner', '-encoders'], { encoding: 'utf8' })
const skip = available.stdout?.includes('libwebp_anim') ? false : 'Optional FFmpeg with libwebp_anim unavailable'
const convert = (cwd, ...args) => execFileSync(process.execPath, [cli, ...args], { cwd, stdio: 'pipe' })

// Synthetic input only. Two moving squares on a transparent canvas.
function square(x) {
  const raw = Buffer.alloc(64 * 64 * 4)
  for (let y = 16; y < 48; y++)
    for (let i = x; i < x + 20; i++) raw.writeUInt32BE(0x4488ddff, 4 * (64 * y + i))
  return raw
}
function encode(input, format, size = '64x64') {
  const palette = '[0:v]split[a][b];[a]palettegen=reserve_transparent=1[p];[b][p]paletteuse'
  return execFileSync('ffmpeg', ['-loglevel', 'error', '-f', 'rawvideo', '-pix_fmt', 'rgba', '-s', size,
    '-framerate', '8', '-i', 'pipe:0', ...(format === 'gif' ? ['-filter_complex', palette] : []),
    '-c:v', format, '-f', format === 'png' ? 'image2pipe' : format, 'pipe:1'], { input })
}

test('offline converter accepts local GIF, APNG, PNG sequence and sprite sheet and preserves alpha and loops', { skip }, () => {
  const root = tempDirectory('animate-')
  const a = square(5), b = square(25)
  const pair = Buffer.concat([a, b])
  for (const [file, bytes] of [['a.png', encode(a, 'png')], ['b.png', encode(b, 'png')],
    ['sheet.png', encode(pair, 'png', '64x128')], ['pair.gif', encode(pair, 'gif')], ['pair.apng', encode(pair, 'apng')]])
    writeFileSync(join(root, file), bytes)
  for (const [name, ...args] of [['gif.webp', 'pair.gif'], ['apng.webp', 'pair.apng'],
    ['sequence.webp', '--fps=10', 'a.png', 'b.png'], ['sheet.webp', '--once', '--sheet=1x2', 'sheet.png']]) {
    convert(root, name, ...args)
    const webp = readFileSync(join(root, name))
    checkAnimation(webp)
    assert.equal(webp[20] & 0x12, 0x12)
    assert.equal(webp.readUIntLE(24, 3) + 1, 256)
    assert.equal(webp.readUInt16LE(webp.indexOf('ANIM') + 12), args.includes('--once') ? 1 : 0)
    assert.equal(webp.readUIntLE(webp.indexOf('ANMF') + 20, 3), args.includes('--fps=10') ? 100 : 125)
  }
  const before = readFileSync(join(root, 'gif.webp'))
  assert.throws(() => convert(root, 'gif.webp', 'pair.apng'), /EEXIST/)
  assert.deepEqual(readFileSync(join(root, 'gif.webp')), before)
  assert.throws(() => convert(root, 'bad.webp', '--sheet=3x2', 'sheet.png'), /equally sized/)
  assert.throws(() => convert(root, 'bad.webp', '--sheet=1x41', 'sheet.png'), /equally sized/)
  assert.ok(!existsSync(join(root, 'bad.webp')))
})

test('converter bounds input counts and timing without invoking an encoder', () => {
  const root = tempDirectory('animate-fail-')
  for (const args of [[], ['--fps=0', 'a.gif'], ['--fps=500', 'a.gif'], Array(41).fill('a.png')])
    assert.throws(() => convert(root, 'bad.webp', ...args), /Usage/)
  assert.throws(() => convert(root, 'bad.webp', 'https://example.invalid/x.gif'), /local file paths/)
  assert.ok(!existsSync(join(root, 'bad.webp')))
})
