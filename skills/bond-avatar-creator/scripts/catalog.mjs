// Manual, local-only index builder. Index only the ZIPs the maintainer names.
import { createHash } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import { basename, dirname, resolve } from 'node:path'
import { MAX_ZIP, parseAvatar, readLocalFile, unzipAvatar } from './pack.mjs'

try {
  const [output, ...paths] = process.argv.slice(2)
  if (!output || !paths.length || paths.length > 32)
    throw Error('Usage: node catalog.mjs <catalog.json> <pack.zip> [more.zip ...] (1–32 ZIPs)')
  const ids = new Set()
  const items = paths.map(path => {
    if (!/\.zip$/iu.test(path) || dirname(resolve(path)) !== dirname(resolve(output)))
      throw Error('Place each ZIP beside the output catalog')
    const bytes = readLocalFile(path, MAX_ZIP)
    const { id, name, author, license } = parseAvatar(unzipAvatar(bytes))
    if (ids.has(id)) throw Error('Duplicate avatar ID ' + id)
    ids.add(id)
    const sha256 = createHash('sha256').update(bytes).digest('hex')
    return { id, name, author, license, url: encodeURIComponent(basename(path)), sha256 }
  })
  const text = JSON.stringify({ schemaVersion: 1, items }, null, 2) + '\n'
  if (Buffer.byteLength(text) > 65536) throw Error('Catalog exceeds 64 KiB. Use fewer packs.')
  writeFileSync(output, text, { flag: 'wx' })
  console.log('Created ' + output)
} catch (error) {
  console.error(error.message)
  process.exitCode = 1
}
