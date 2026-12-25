import { lstatSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { directory, readText } from '../../state.ts'

// A Home Screen shortcut stores the HTTPS origin, including its port. The
// preference is local to a profile and independent of every device grant.
function path(base: string) {
  const folder = directory(base, 'mobile-lan')
  const info = lstatSync(folder)
  if (process.platform !== 'win32' && (info.uid !== process.getuid?.() || info.mode & 0o077)) return
  return join(folder, 'port')
}

export function lanPort(base?: string) {
  if (!base) return 0
  try {
    const file = path(base)
    if (!file) return 0
    const stat = lstatSync(file, { throwIfNoEntry: false })
    if (!stat?.isFile() || stat.nlink !== 1 || stat.size > 6 ||
        (process.platform !== 'win32' && (stat.uid !== process.getuid?.() || stat.mode & 0o077))) return 0
    const text = readText(file)
    if (text && /^[1-9]\d{3,4}\n?$/.test(text) && +text >= 1024 && +text <= 65535) return +text
  } catch { /* A profile without readable preferences can still use an ephemeral port. */ }
  return 0
}

export function rememberLanPort(base: string | undefined, port: number) {
  if (!base || !Number.isInteger(port) || port < 1024 || port > 65535) return
  try {
    const file = path(base)
    // Never replace a link, an invalid preference or a concurrent first start.
    if (file) writeFileSync(file, port + '\n', { flag: 'wx', mode: 0o600, flush: true })
  } catch { /* Persistence is optional on read-only profiles. */ }
}
