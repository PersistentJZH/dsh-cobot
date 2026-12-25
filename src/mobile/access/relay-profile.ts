import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { check, MobileError } from '../contracts.ts'
import { relayURL } from '../protocol/link.ts'

export function relayCredentials(url: unknown, token: unknown) {
  check(typeof token === 'string' && /^[a-f0-9]{64}$/.test(token) && !/^(.{1,32})\1+$/.test(token), 400, 'relay_config')
  try { return { url: relayURL(url), token } }
  catch { throw new MobileError(400, 'relay_config') }
}

// Provisioning is local to one desktop profile. Neither the UI nor a phone
// can choose a file path. Manual entry remains available on every platform.
export function relayProfilePath(base: string) {
  const dir = lstatSync(base)
  check(process.platform !== 'win32' && dir.isDirectory() && dir.uid === process.getuid?.() &&
    !(dir.mode & 0o077), 400, 'relay_config')
  return join(base, 'mobile-relay.json')
}

export function readRelayProfile(base?: string) {
  if (!base || process.platform === 'win32') return
  try {
    const path = relayProfilePath(base)
    if (!lstatSync(path, { throwIfNoEntry: false })?.isFile()) return
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      const stat = fstatSync(fd)
      if (!stat.isFile() || stat.nlink !== 1 || stat.size > 1024 ||
          stat.uid !== process.getuid?.() || stat.mode & 0o077) return
      const { url, token } = JSON.parse(readFileSync(fd, 'utf8'))
      return relayCredentials(url, token)
    } finally {
      closeSync(fd)
    }
  } catch { /* Ignore unreadable or invalid profiles without logging their contents. */ }
}
