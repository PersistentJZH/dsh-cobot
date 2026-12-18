// Convert local artwork only. FFmpeg receives bytes, never a user-supplied
// URL, filename, codec, command or filter. The runtime still consumes WebP.
import { spawnSync } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { parseArgs } from 'node:util'
import { checkAnimation, readLocalFile } from './pack.mjs'

const frame = 256 * 256 * 4
function ffmpeg(input, args, maxBuffer) {
  const result = spawnSync('ffmpeg', ['-nostdin', '-loglevel', 'error', '-xerror', '-protocol_whitelist', 'pipe',
    ...args, 'pipe:1'], { input, maxBuffer, timeout: 20000, killSignal: 'SIGKILL' })
  if (result.error?.code === 'ENOENT') throw Error('Install FFmpeg with libwebp_anim to convert artwork')
  if (result.status !== 0) throw Error('FFmpeg conversion failed. Check the source, codec and size limits.')
  return result.stdout
}

try {
  const { values, positionals: [output, ...sources] } = parseArgs({ allowPositionals: true, options: {
    fps: { type: 'string', default: '8' }, once: { type: 'boolean' }, sheet: { type: 'string' },
  } })
  if (!output?.endsWith('.webp') || !sources.length || sources.length > 40 || !/^([1-9]|1\d|2[0-4])$/u.test(values.fps))
    throw Error('Usage: node animate.mjs <out.webp> [--fps=8] [--once] [--sheet=4x2] <image> [more.png ...]')
  if ([output, ...sources].some(path => /^(?:[a-z][a-z\d+.-]*:)?[\\/]{2}/iu.test(path)))
    throw Error('Use local file paths')
  const sheet = values.sheet !== undefined
  const sequence = sources.length > 1
  const gif = !sheet && !sequence && /\.gif$/iu.test(sources[0])
  let remaining = 16 * 1024 * 1024, geometry
  const images = sources.map(path => {
    const bytes = readLocalFile(path, remaining)
    remaining -= bytes.length
    if (gif) return bytes
    if (!/\.(?:a?png)$/iu.test(path) || bytes.toString('hex', 0, 8) !== '89504e470d0a1a0a')
      throw Error('Use one GIF or APNG, matching PNG frames or one PNG sprite sheet')
    const dimensions = bytes.subarray(16, 24)
    if (geometry && !geometry.equals(dimensions)) throw Error('PNG frames must have equal dimensions')
    geometry = dimensions
    return bytes
  })
  const filters = []
  if (sheet) {
    const [cols, rows] = values.sheet.split('x').map(Number)
    if (sequence || !/^[1-9]\d?x[1-9]\d?$/u.test(values.sheet) || cols * rows < 2 || cols * rows > 40 ||
      geometry.readUInt32BE(0) % cols || geometry.readUInt32BE(4) % rows)
      throw Error('Expected a PNG sheet with 2–40 equally sized cells')
    filters.push('untile=' + values.sheet)
  }
  filters.push('format=rgba', 'scale=256:256:force_original_aspect_ratio=decrease', 'pad=256:256:(ow-iw)/2:(oh-ih)/2:color=0x00000000')
  const format = sequence || sheet ? ['image2pipe', '-vcodec', 'png'] : [gif ? 'gif' : 'apng']
  const raw = ffmpeg(Buffer.concat(images), ['-max_pixels', '4194304', '-f', ...format, '-i', 'pipe:0',
    '-vf', filters.join(','), '-frames:v', '41', '-fps_mode', 'passthrough', '-pix_fmt', 'rgba', '-f', 'rawvideo'], frame * 41)
  const count = raw.length / frame
  if (count < 2 || count > 40 || !Number.isInteger(count)) throw Error('Expected 2–40 frames')
  for (let start = 0; start < raw.length; start += frame) {
    let clear = false, visible = false
    for (let i = start + 3; i < start + frame && !(clear && visible); i += 4) {
      clear ||= raw[i] === 0
      visible ||= raw[i] > 0
    }
    if (!clear || !visible) throw Error('Each frame needs visible artwork and a transparent background')
  }
  const webp = ffmpeg(raw, ['-f', 'rawvideo', '-pix_fmt', 'rgba', '-s', '256x256', '-framerate', values.fps,
    '-i', 'pipe:0', '-c:v', 'libwebp_anim', '-lossless', '1', '-loop', values.once ? '1' : '0', '-f', 'webp'], 1024 * 1024)
  checkAnimation(webp)
  // Some muxers cannot seek back to set the loop count on a pipe. Set
  // the final two bytes of the validated ANIM chunk explicitly.
  for (let i = 12; i < webp.length;) {
    const size = webp.readUInt32LE(i + 4)
    if (webp.toString('ascii', i, i + 4) === 'ANIM') webp.writeUInt16LE(values.once ? 1 : 0, i + 12)
    i += 8 + size + (size % 2)
  }
  writeFileSync(output, webp, { flag: 'wx' })
  console.log('Created ' + output + ' from ' + count + ' frames')
} catch (error) {
  console.error(error.message)
  process.exitCode = 1
}
