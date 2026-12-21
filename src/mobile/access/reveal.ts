import { spawn } from 'node:child_process'
import { X509Certificate } from 'node:crypto'
import { chmod, mkdtemp, rmdir, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'

const filename = 'Memory-Bond-LAN-CA.cer'
const pending = new Map<string, NodeJS.Timeout>()
let opening = false

async function cleanup(dir: string) {
  clearTimeout(pending.get(dir))
  pending.delete(dir)
  // Never recursively remove a folder where the user may have placed files.
  await unlink(join(dir, filename)).catch(() => {})
  await rmdir(dir).catch(() => {})
}

function reveal(dir: string) {
  const env: NodeJS.ProcessEnv = { PATH: '/usr/bin:/bin:/usr/sbin:/sbin' }
  let program: string
  let args = [dir]
  if (process.platform === 'darwin') {
    program = '/usr/bin/open'
    args = ['-R', join(dir, filename)]
  } else if (process.platform === 'linux') {
    program = '/usr/bin/xdg-open'
  } else if (process.platform === 'win32') {
    const root = process.env.SystemRoot
    if (!root || !/^[a-z]:\\Windows$/i.test(root)) throw Error('lan_reveal')
    program = join(root, 'explorer.exe')
    env.SystemRoot = root
    env.PATH = join(root, 'System32')
  } else throw Error('lan_reveal')

  for (const key of ['HOME', 'LANG', 'DISPLAY', 'WAYLAND_DISPLAY', 'XDG_RUNTIME_DIR', 'XDG_CURRENT_DESKTOP',
    'XDG_SESSION_TYPE', 'XAUTHORITY', 'DBUS_SESSION_BUS_ADDRESS', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA'])
    if (process.env[key]) env[key] = process.env[key]

  return new Promise<void>((resolve, reject) => {
    const explorer = process.platform === 'win32'
    const child = spawn(program, args, {
      env, shell: false, stdio: 'ignore', windowsHide: true, timeout: explorer ? 0 : 10_000,
    })
    child.once('error', reject)
    // Explorer can outlive DSH. Do not time out or kill the user's file manager.
    if (explorer) child.once('spawn', () => { child.unref(); resolve() })
    else child.once('close', code => code === 0 ? resolve() : reject(Error('lan_reveal')))
  })
}

export async function revealCertificate(certificate: X509Certificate): Promise<void> {
  if (opening) throw Error('lan_reveal')
  opening = true
  let dir: string | undefined
  try {
    const temp = tmpdir()
    if (!(certificate instanceof X509Certificate) || !certificate.ca || !isAbsolute(temp)) throw Error('lan_reveal')
    dir = await mkdtemp(join(temp, 'Memory-Bond-'))
    await chmod(dir, 0o700)
    await writeFile(join(dir, filename), certificate.raw, { flag: 'wx', mode: 0o600 })
    await reveal(dir)
    const folder = dir
    pending.set(folder, setTimeout(() => void cleanup(folder), 10 * 60_000).unref())
    if (pending.size > 3) await cleanup(pending.keys().next().value!)
  } catch {
    if (dir) await cleanup(dir)
    throw Error('lan_reveal')
  } finally {
    opening = false
  }
}
