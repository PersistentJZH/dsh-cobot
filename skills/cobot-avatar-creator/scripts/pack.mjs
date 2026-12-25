// Node >= 22.18. This is the format boundary used by the skill, CI and DSH.
// A pack is data only. Nothing in an archive is run or extracted by this module.
import { closeSync, constants, fstatSync, lstatSync, opendirSync, openSync, readSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { crc32, inflateRawSync, inflateSync } from 'node:zlib'

const maxBytes = 2 * 1024 * 1024
export const MAX_ZIP = maxBytes + 16 * 1024
export const states = Object.freeze(['idle', 'thinking', 'speaking', 'working', 'waiting', 'sleeping'])
export const actions = Object.freeze(['greeting', 'delegated', 'success', 'error', 'petted'])
// Manifest, LICENSE, optional preview and two sets of stills and clips.
const maxFiles = 3 + 2 * (1 + states.length + actions.length)
const imagePath = /^(?:[a-z0-9][a-z0-9_-]{0,47}\/)?[a-z0-9][a-z0-9_-]{0,47}\.(?:png|webp)$/u
const device = /(?:^|\/)(?:con|nul|aux|prn|com[0-9]|lpt[0-9])(?:\.|\/|$)/iu
const utf8 = new TextDecoder('utf-8', { fatal: true })

function check(ok, message = 'Invalid avatar ZIP') {
  if (!ok) throw new Error(message)
}

function checkFile(name, size) {
  check(typeof name === 'string' && (name === 'avatar.json' || name === 'LICENSE' || imagePath.test(name)) &&
    !device.test(name), 'Invalid avatar path')
  const limit = name === 'avatar.json' ? 16 : name === 'LICENSE' ? 64 : 512
  check(size > 0 && size <= limit * 1024, 'Invalid file size for ' + name)
}

// Inspect the PNG container and bound the decompressed scanlines. APNG is
// excluded so that static fallback artwork cannot keep playing in reduced motion.
function png(bytes) {
  const error = 'Invalid static PNG'
  check(bytes.subarray(0, 8).toString('hex') === '89504e470d0a1a0a', error)
  const data = []
  let w, h, bits, interlaced, alpha, type, palette = 0
  for (let i = 8; i + 12 <= bytes.length;) {
    const size = bytes.readUInt32BE(i)
    const tag = bytes.toString('latin1', i + 4, i + 8)
    const end = i + 8 + size
    check(end + 4 <= bytes.length && crc32(bytes.subarray(i + 4, end)) === bytes.readUInt32BE(end), error)
    if (i === 8) {
      check(tag === 'IHDR' && size === 13, error)
      w = bytes.readUInt32BE(i + 8)
      h = bytes.readUInt32BE(i + 12)
      type = bytes[i + 17]
      const depth = bytes[i + 16]
      bits = depth * [1, 0, 3, 1, 2, 0, 4][type]
      interlaced = bytes[i + 20]
      check(!bytes.readUInt16BE(i + 18) && [1, 2, 4, 8, 16].includes(depth) &&
        (depth >= 8 || type === 0 || type === 3) && !(type === 3 && depth === 16), error)
      check(bits > 0 && bits <= 64 && w >= 64 && w === h && w <= 1024 && interlaced <= 1, error)
      alpha = type === 4 || type === 6
    } else if (tag === 'PLTE') {
      check(!data.length && !palette && size && size % 3 === 0 && size <= 768, error)
      palette = size / 3
    } else if (tag === 'tRNS') {
      check(!data.length && !alpha && size &&
        (type === 0 && size === 2 || type === 2 && size === 6 || type === 3 && size <= palette), error)
      alpha = true
    } else if (tag === 'IDAT') data.push(bytes.subarray(i + 8, end))
    else if (tag === 'IEND') {
      check(size === 0 && end + 4 === bytes.length && data.length > 0 && (type !== 3 || palette), error)
      const compressed = Buffer.concat(data)
      const limit = (Math.ceil(w * bits / 8) + 8) * h
      const { buffer, engine } = inflateSync(compressed, { maxOutputLength: limit, info: true })
      const passes = interlaced ? [[0,0,8,8], [4,0,8,8], [0,4,4,8], [2,0,4,4], [0,2,2,4], [1,0,2,2], [0,1,1,2]] : [[0,0,1,1]]
      let row = 0
      for (const [x, y, dx, dy] of passes) {
        const width = Math.ceil((w - x) / dx)
        for (let j = y; j < h; j += dy) {
          check(buffer[row] <= 4, error)
          row += 1 + Math.ceil(width * bits / 8)
        }
      }
      check(row === buffer.length && engine.bytesWritten === compressed.length, error)
      return { alpha, animated: false }
    } else check(/^[a-z][a-zA-Z]{3}$/u.test(tag) && !['acTL', 'fcTL', 'fdAT'].includes(tag), error)
    i = end + 4
  }
  throw new Error(error)
}

// Verify the dimensions of each WebP frame, not only its outer canvas.
// Runtime image decoding belongs to the browser.
function webp(bytes) {
  const error = 'Invalid WebP'
  function* chunks(data, start) {
    for (let i = start; i < data.length;) {
      check(i + 8 <= data.length, error)
      const size = data.readUInt32LE(i + 4)
      const end = i + 8 + size
      check(end + (size % 2) <= data.length, error)
      yield [data.toString('latin1', i, i + 4), data.subarray(i + 8, end)]
      i = end + (size % 2)
    }
  }
  function frame(tag, data) {
    if (tag === 'VP8L') {
      check(data.length > 5 && data[0] === 47 && !(data[4] & 0xe0), error)
      const header = data.readUInt32LE(1)
      return [1 + (header & 16383), 1 + ((header >>> 14) & 16383), !!(header & 0x10000000)]
    }
    check(tag === 'VP8 ' && data.length > 10 && data.readUIntBE(3, 3) === 0x9d012a &&
      (data[0] & 0x11) === 0x10 && (data.readUIntLE(0, 3) >>> 5) <= data.length - 10, error)
    return [data.readUInt16LE(6) & 16383, data.readUInt16LE(8) & 16383, false]
  }
  check(bytes.toString('latin1', 0, 4) === 'RIFF' && bytes.toString('latin1', 8, 12) === 'WEBP' &&
    bytes.readUInt32LE(4) + 8 === bytes.length, error)
  const dim = (data, i) => data.readUIntLE(i, 3) + 1
  let w, h, alpha = false, animated = false, animHeader = false, count = 0
  for (const [tag, data] of chunks(bytes, 12)) {
    if (tag === 'VP8X') {
      check(!w && data.length === 10 && !(data[0] & 0xc1) && !data.readUIntLE(1, 3), error)
      w = dim(data, 4)
      h = dim(data, 7)
      animated = !!(data[0] & 2)
    } else if (tag === 'ANIM') {
      check(animated && !animHeader && data.length === 6, error)
      animHeader = true
    } else if (tag === 'ANMF') {
      check(animHeader && data.length > 16 && !(data[15] & 0xfc) && ++count <= 40, error)
      const fw = dim(data, 6), fh = dim(data, 9)
      check(data.readUIntLE(0, 3) * 2 + fw <= w && data.readUIntLE(3, 3) * 2 + fh <= h, error)
      let seen = false, mask = false
      for (const [type, part] of chunks(data, 16)) {
        if (type === 'ALPH') {
          check(!mask && !seen && part.length > 1, error)
          mask = true
          continue
        }
        const [x, y] = frame(type, part)
        check(!seen && (!mask || type === 'VP8 ') && x === fw && y === fh, error)
        seen = true
      }
      check(seen, error)
    } else if (tag === 'ALPH') {
      check(w && !animated && !count && !alpha && data.length > 1, error)
      alpha = true
    } else if (tag === 'VP8 ' || tag === 'VP8L') {
      const [x, y, transparent] = frame(tag, data)
      check(!animated && !count && (!alpha || tag === 'VP8 ') && (!w || (x === w && y === h)), error)
      count++
      w = x
      h = y
      alpha ||= transparent
    } else check(['ICCP', 'EXIF', 'XMP '].includes(tag), error)
  }
  check(count && w >= 64 && w === h && w <= 1024, error)
  return { alpha, animated }
}

export function checkAnimation(bytes) {
  checkFile('clip.webp', bytes.length)
  check(webp(bytes).animated, 'Expected distinct animation frames')
}

export function parseAvatar(files) {
  check(files instanceof Map && files.size <= maxFiles && files.has('avatar.json'), 'Missing or invalid avatar.json')
  let total = 0
  for (const [name, bytes] of files) {
    check(Buffer.isBuffer(bytes), 'Invalid avatar content')
    checkFile(name, bytes.length)
    check((total += bytes.length) <= maxBytes, 'Avatar exceeds 2 MiB')
    if (name === 'LICENSE') check(!utf8.decode(bytes).includes('\0'), 'Invalid LICENSE')
  }
  function object(value, keys) {
    check(value && typeof value === 'object' && !Array.isArray(value) &&
      Object.keys(value).every(k => keys.includes(k)), 'Invalid fields in avatar.json')
  }
  const spec = JSON.parse(utf8.decode(files.get('avatar.json')))
  object(spec, ['schemaVersion', 'id', 'name', 'author', 'license', 'source', 'preview', 'portrait', 'pet'])
  const { id, name, author, license } = spec
  check(spec.schemaVersion === 1, 'Unsupported avatar schema')
  check(typeof id === 'string' && /^[a-z0-9][a-z0-9-]{0,47}$/u.test(id) && !device.test(id) && id !== 'logo', 'Invalid avatar id')
  object(name, ['zh', 'en'])
  function label(text, limit = 128) {
    check(typeof text === 'string' && text.trim() && text.length <= limit &&
      !/[\p{Cc}\u202a-\u202e\u2066-\u2069]/u.test(text), 'Invalid avatar metadata')
  }
  for (const text of [name.zh, name.en, author, license]) label(text)
  if (spec.source !== undefined) label(spec.source, 512)
  const images = new Map()
  let animated = false
  function image(path, still = false) {
    check(typeof path === 'string' && files.has(path) && imagePath.test(path), 'Missing or invalid image ' + path)
    if (!images.has(path)) {
      const bytes = files.get(path)
      const type = path.endsWith('.png') ? 'png' : 'webp'
      const info = type === 'png' ? png(bytes) : webp(bytes)
      images.set(path, { ...info, url: 'data:image/' + type + ';base64,' + bytes.toString('base64') })
    }
    const entry = images.get(path)
    check(!still || (entry.alpha && !entry.animated), 'Expected a static image with alpha for ' + path)
    animated ||= entry.animated
    return entry.url
  }
  function bindings(map = {}, keys) {
    object(map, keys)
    return Object.fromEntries(Object.entries(map).map(([key, path]) => [key, image(path)]))
  }
  function variant(art) {
    object(art, ['idle', 'states', 'actions'])
    const result = {
      idle: image(art.idle, true),
      states: bindings(art.states, states),
      actions: bindings(art.actions, actions),
    }
    // Each variant is a separate RPC response. Count aliased URLs every
    // time they appear, including base64 overhead, within that response.
    const urls = [result.idle, ...Object.values(result.states), ...Object.values(result.actions)]
    check(urls.reduce((n, url) => n + url.length, 1024) <= maxBytes, 'Avatar response exceeds 2 MiB')
    return result
  }
  const portrait = variant(spec.portrait)
  const pet = variant(spec.pet)
  const preview = spec.preview === undefined ? portrait.idle : image(spec.preview, true)
  check(images.size + 1 + Number(files.has('LICENSE')) === files.size, 'Unreferenced assets')
  return { id, name, author, license, portrait, pet, preview, animated }
}

// Bound reads even if a member or an archive grows after lstat.
function readBytes(path, stat) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const current = fstatSync(fd)
    check(current.isFile() && current.nlink === stat.nlink && current.ino === stat.ino && current.dev === stat.dev &&
      current.size === stat.size, 'Avatar file changed')
    const data = Buffer.alloc(stat.size)
    check(readSync(fd, data) === data.length, 'Incomplete avatar file')
    return data
  } finally {
    closeSync(fd)
  }
}

export function readLocalFile(path, limit) {
  const stat = lstatSync(path)
  check(stat.isFile() && stat.nlink === 1 && stat.size <= limit, 'Expected a regular file within the size limit')
  return readBytes(path, stat)
}

export function readAvatarFiles(dir, { bundled = false } = {}) {
  const files = new Map()
  let total = 0, entries = 0
  function visit(root, prefix) {
    check(lstatSync(root).isDirectory(), 'Invalid avatar folder')
    const stream = opendirSync(root)
    try {
      for (let entry; (entry = stream.readSync());) {
        check(++entries <= 2 * maxFiles, 'Too many avatar entries')
        const name = prefix + entry.name
        const path = join(root, entry.name)
        const stat = lstatSync(path)
        if (stat.isDirectory()) {
          check(!prefix && imagePath.test(name + '/a.png') && !device.test(name), 'Invalid avatar folder')
          visit(path, name + '/')
        } else {
          checkFile(name, stat.size)
          // pnpm can hardlink bundled files to its store. Profile and authoring files must be unlinked.
          check(stat.isFile() && (bundled || stat.nlink === 1), 'Expected a regular file with permitted links for ' + name)
          check((total += stat.size) <= maxBytes, 'Avatar exceeds 2 MiB')
          files.set(name, readBytes(path, stat))
        }
      }
    } finally {
      stream.closeSync()
    }
  }
  visit(dir, '')
  return files
}

export function readAvatar(dir) {
  return parseAvatar(readAvatarFiles(dir))
}

// A deliberately small ZIP profile. The packer emits reproducible stored
// records. The importer also accepts ordinary DEFLATE and streamed records.
export function zipAvatar(files) {
  parseAvatar(files)
  const records = [], directory = []
  let offset = 0
  for (const path of [...files.keys()].sort()) {
    const name = Buffer.from(path), data = files.get(path)
    const header = Buffer.alloc(30)
    header.writeUInt32LE(0x04034b50)
    header.writeUInt16LE(20, 4)
    header.writeUInt16LE(33, 12) // Jan 1, 1980
    header.writeUInt32LE(crc32(data), 14)
    header.writeUInt32LE(data.length, 18)
    header.writeUInt32LE(data.length, 22)
    header.writeUInt16LE(name.length, 26)
    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50)
    central.writeUInt16LE(20, 4)
    header.copy(central, 6, 4)
    central.writeUInt32LE(offset, 42)
    records.push(header, name, data)
    directory.push(central, name)
    offset += header.length + name.length + data.length
  }
  const table = Buffer.concat(directory)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50)
  end.writeUInt16LE(files.size, 8)
  end.writeUInt16LE(files.size, 10)
  end.writeUInt32LE(table.length, 12)
  end.writeUInt32LE(offset, 16)
  return Buffer.concat([...records, table, end])
}

export function unzipAvatar(bytes) {
  check(Buffer.isBuffer(bytes) && bytes.length >= 22 && bytes.length <= MAX_ZIP)
  const u16 = i => bytes.readUInt16LE(i)
  const u32 = i => bytes.readUInt32LE(i)
  const end = bytes.length - 22, count = u16(end + 10), start = u32(end + 16)
  check(u32(end) === 0x06054b50 && !u32(end + 4) && !u16(end + 20) && u16(end + 8) === count)
  check(count > 0 && count <= maxFiles && start + u32(end + 12) === end)
  const files = new Map()
  let offset = 0, total = 0, p = start
  for (let n = 0; n < count; n++) {
    check(p + 46 <= end && u32(p) === 0x02014b50 && !u16(p + 34) && u32(p + 42) === offset)
    const flags = u16(p + 8), method = u16(p + 10), mode = u16(p + 40) & 0xf000
    check((mode === 0 || mode === 0x8000) && !(u32(p + 38) & 0x10) && !(flags & ~0x80e) && (method === 0 || method === 8))
    const packed = u32(p + 20), size = u32(p + 24), length = u16(p + 28)
    const name = bytes.toString('latin1', p + 46, p + 46 + length)
    checkFile(name, size)
    check(!files.has(name) && (total += size) <= maxBytes)
    // Require matching header fields and filenames, non-overlapping ranges,
    // no hidden local records, and no symlink/device records.
    const streaming = flags & 8
    check(offset + 30 <= start && u32(offset) === 0x04034b50 && u16(offset + 26) === length &&
      bytes.subarray(p + 8, p + 16).equals(bytes.subarray(offset + 6, offset + 14)) &&
      bytes.toString('latin1', offset + 30, offset + 30 + length) === name)
    const begin = offset + 30 + length + u16(offset + 28)
    let sizes = offset + 14
    offset = begin + packed
    check(offset <= start)
    const payload = bytes.subarray(begin, offset)
    if (streaming) {
      sizes = offset + (u32(offset) === 0x08074b50 ? 4 : 0)
      offset = sizes + 12
      check(offset <= start)
    }
    check(bytes.subarray(p + 16, p + 28).equals(bytes.subarray(sizes, sizes + 12)))
    const data = method === 8 ? inflateRawSync(payload, { maxOutputLength: size }) : payload
    check(data.length === size && crc32(data) === u32(p + 16))
    files.set(name, data)
    p += 46 + length + u16(p + 30) + u16(p + 32)
  }
  check(p === end && offset === start && files.has('avatar.json'))
  return files
}

if (import.meta.main) {
  try {
    const [command, dir, output] = process.argv.slice(2)
    check(dir && ((command === 'check' && !output) || (command === 'pack' && output)),
      'Usage: node pack.mjs check <dir> | pack <dir> <output.cobot-avatar.zip>')
    const files = readAvatarFiles(dir)
    if (command === 'pack') writeFileSync(output, zipAvatar(files), { flag: 'wx' })
    else parseAvatar(files)
    console.log(command === 'pack' ? 'Created ' + output : 'Verified ' + dir)
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}
