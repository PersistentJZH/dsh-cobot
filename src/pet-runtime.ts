import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { existsSync } from 'node:fs'
import { chmod, copyFile, mkdtemp, rm } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const run = promisify(execFile)
const local = (name: string) => fileURLToPath(new URL(name, import.meta.url))

// No user-selected pack can provide an executable, Python module, or launch
// options. Use a dedicated, opt-in Qt environment on Windows and Linux.
export async function launchPet(signal: AbortSignal): Promise<ChildProcessWithoutNullStreams> {
  if (process.platform !== 'darwin') {
    const python = join(homedir(), '.dsh', 'cobot-pet-venv',
      process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python3')
    const script = local('../native/CoBotPet.py')
    if (!existsSync(python) || !existsSync(script)) throw Error('pet_runtime')
    const env: NodeJS.ProcessEnv = {}
    for (const key of ['HOME', 'LANG', 'DISPLAY', 'WAYLAND_DISPLAY', 'XDG_RUNTIME_DIR', 'XDG_SESSION_TYPE',
      'XAUTHORITY', 'DBUS_SESSION_BUS_ADDRESS', 'SystemRoot', 'TEMP', 'TMP', 'USERPROFILE', 'LOCALAPPDATA', 'APPDATA'])
      if (process.env[key]) env[key] = process.env[key]
    signal.throwIfAborted()
    return spawn(python, ['-I', '-B', '-X', 'utf8', script], { cwd: homedir(), env, windowsHide: true })
  }

  // npm installers may strip execute bits. Use a private copy and keep it
  // available until AppKit exits. The SDK is only needed for source builds.
  const dir = await mkdtemp(join(tmpdir(), 'cobot-pet-'))
  const binary = join(dir, 'CoBotPet')
  const env = { HOME: process.env.HOME, PATH: '/usr/bin:/bin:/usr/sbin:/sbin', TMPDIR: tmpdir() }
  const cleanup = () => void rm(dir, { recursive: true, force: true }).catch(() => {})
  try {
    const bundled = local('./CoBotPet')
    if (existsSync(bundled)) {
      await copyFile(bundled, binary)
      await chmod(binary, 0o700)
    } else {
      await run('/usr/bin/xcode-select', ['-p'], { env, signal, timeout: 4000 })
      await run('/usr/bin/clang', ['-fobjc-arc', '-framework', 'Cocoa', '-framework', 'ImageIO',
        '-framework', 'CoreGraphics', local('../native/CoBotPet.m'), '-o', binary],
      { env, cwd: dir, signal, timeout: 25000 })
    }
    signal.throwIfAborted()
    const proc = spawn(binary, [], { env, cwd: '/', stdio: 'pipe' })
    proc.once('close', cleanup)
    return proc
  } catch (error) {
    cleanup()
    throw error
  }
}
