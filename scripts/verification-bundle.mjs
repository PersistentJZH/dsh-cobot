import { cpSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))

export function copyVerificationBundle(bundle) {
  mkdirSync(bundle, { recursive: true, mode: 0o700 })
  for (const file of ['dist', 'package.json', 'locale', 'avatars', 'skills', 'native'])
    cpSync(join(root, file), join(bundle, file), { recursive: true })
}
