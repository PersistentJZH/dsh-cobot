import { avatars } from '../avatars.ts'
import { petOptions } from '../pet-options.ts'
import { redact } from '../redact.ts'
import type { ProjectMemory } from '../service.ts'
import type { State } from '../state.ts'

// The desktop pack validator already requires a static, square PNG/WebP
// with bounded dimensions for portrait.idle. Only send the image chunks.
// Imported images can contain paths, EXIF coordinates or editor comments.
function portrait(uri: string) {
  const prefix = /^data:image\/(png|webp);base64,/.exec(uri)
  if (!prefix) return
  const png = prefix[1] === 'png'
  const data = Buffer.from(uri.slice(prefix[0].length), 'base64')
  const header = png ? 8 : 12
  const parts = [data.subarray(0, header)]
  for (let i = header; i < data.length;) {
    const tag = data.toString('latin1', i + (png ? 4 : 0), i + (png ? 8 : 4))
    const size = png ? data.readUInt32BE(i) : data.readUInt32LE(i + 4)
    const end = i + size + (png ? 12 : 8 + size % 2)
    if (png) {
      if (['IHDR', 'PLTE', 'tRNS', 'IDAT', 'IEND'].includes(tag)) parts.push(data.subarray(i, end))
    } else if (['VP8X', 'VP8 ', 'VP8L', 'ALPH'].includes(tag)) {
      if (tag === 'VP8X') data[i + 8] &= 0x10 // Retain alpha, clear optional metadata flags.
      if (size % 2) data[end - 1] = 0
      parts.push(data.subarray(i, end))
    }
    i = end
  }
  const bytes = Buffer.concat(parts)
  if (bytes.length > 96 * 1024) return
  if (!png) bytes.writeUInt32LE(bytes.length - 8, 4)
  return prefix[0] + bytes.toString('base64')
}

type Cache = { catalog: ReturnType<typeof avatars>; revision?: string; uri?: string }
const cache = new WeakMap<State, Cache>()

export function mobileAvatar(memory: ProjectMemory): { name: string; uri?: string } | undefined {
  const { state } = memory
  try {
    const nickname = petOptions(state).nickname.trim()
    const name = nickname && nickname.length <= 24 && !/[\/\\\p{Cc}\p{Cf}]/u.test(nickname) &&
      redact(nickname) === nickname ? nickname : 'CoBot'
    // Use the same selection, bundled fallback and manual edit detection as
    // desktop chat. Re-read the nickname independently of the artwork.
    const entry: Cache = cache.get(state) ?? { catalog: avatars(state) }
    cache.set(state, entry)
    const current = entry.catalog({ op: 'current' }, true)
    if (!('selected' in current) || !current.selected || !current.revision) return { name }
    if (current.revision !== entry.revision) {
      const art = entry.catalog({ op: 'get', id: current.selected, variant: 'portrait' }, true)
      entry.uri = 'idle' in art && art.idle ? portrait(art.idle) : undefined
      entry.revision = current.revision
    }
    return entry.uri ? { name, uri: entry.uri } : { name }
  } catch {
    // Optional artwork must never block a view or leak a filesystem error.
    return undefined
  }
}
