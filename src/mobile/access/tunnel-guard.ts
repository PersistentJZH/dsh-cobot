import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { chmod, mkdtemp, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'

const run = promisify(execFile)
// Reserve distinct codes for known failures. A generic Node
// failure (exit 1), crash or external signal cannot confirm a clean stop.
const failed = 64, missing = 65, unsupported = 66
export const exitReasons: Record<number, string> = {
  0: 'tunnel_exit', [failed]: 'tunnel_failed', [missing]: 'tunnel_missing', [unsupported]: 'tunnel_version',
}

async function installed() {
  if (process.platform !== 'darwin') return
  for (const prefix of ['/opt/homebrew', '/usr/local']) {
    const path = join(prefix, 'bin/cloudflared')
    try {
      const binary = await realpath(path)
      // Homebrew links into its own Cellar. Never consult PATH or accept a
      // link to an executable in a user's download or temporary directory.
      if (!binary.startsWith(prefix + '/')) continue
      if (binary !== path && !/^\/Cellar\/cloudflared\/[\w.-]+\/bin\/cloudflared$/.test(binary.slice(prefix.length)))
        continue
      const info = await stat(binary)
      if (!info.isFile() || !(info.mode & 0o111) || (info.mode & 0o022)) continue
      let trusted = true
      for (let item = binary; item !== '/'; item = dirname(item)) {
        const { uid, mode } = await stat(item)
        if ((uid !== 0 && uid !== process.getuid?.()) || (mode & 0o002)) trusted = false
      }
      if (trusted) return binary
    } catch { /* Try the other standard installation directory. */ }
  }
}

function supported(version: string) {
  const parts = /^cloudflared version (\d{4})\.([1-9]|1[0-2])\.\d+(?:\s|$)/.exec(version)
  if (!parts || Number(parts[1]) < 2026) return false
  const now = new Date()
  const months = (now.getUTCFullYear() - Number(parts[1])) * 12 + now.getUTCMonth() + 1 - Number(parts[2])
  return months >= 0 && months < 12
}

// This runs in a dedicated Node child, in a separate process group. Its IPC
// channel is the lease from DSH. Losing the lease (including a host crash)
// kills only the child we spawned, without waiting through a grace period.
export async function supervise(port: number, locate = installed) {
  if (!process.connected || !Number.isInteger(port) || port < 1 || port > 65535) return failed
  const controller = new AbortController()
  let child: ChildProcess | undefined
  let force: NodeJS.Timeout | undefined
  function stop(abrupt: boolean) {
    controller.abort()
    if (!child || child.exitCode !== null || child.signalCode !== null) return
    if (abrupt) child.kill('SIGKILL')
    else if (!force) {
      child.kill('SIGTERM')
      force = setTimeout(() => stop(true), 2500)
    }
  }
  const lost = () => stop(true)
  const close = () => stop(false)
  process.once('disconnect', lost)
  process.once('exit', lost)
  process.once('message', close)
  process.on('SIGTERM', close)
  process.on('SIGINT', close)
  let dir: string | undefined
  try {
    const binary = await locate()
    if (!binary) return missing
    dir = await mkdtemp(join(tmpdir(), 'cobot-tunnel-'))
    await chmod(dir, 0o700)
    const config = join(dir, 'config.yml')
    await writeFile(config, '{}\n', { mode: 0o600 })
    const options = { cwd: dir, env: { HOME: dir, TMPDIR: dir }, shell: false }
    const { stdout } = await run(binary, ['--version'], {
      ...options, signal: controller.signal, timeout: 4000, killSignal: 'SIGKILL', maxBuffer: 4096,
    })
    if (!supported(stdout)) return unsupported
    if (controller.signal.aborted || !process.connected) return 0

    child = spawn(binary, ['tunnel', '--config', config, '--no-autoupdate',
      '--management-diagnostics=false', '--grace-period', '1s',
      '--metrics', '127.0.0.1:0', '--url', 'http://127.0.0.1:' + port], {
      ...options, stdio: ['ignore', 'inherit', 'inherit'],
    })
    // A failed signal must not be mistaken for a confirmed exit.
    child.on('error', () => {})
    await new Promise<void>(resolve => child!.once('close', () => resolve()))
    return child.pid && (controller.signal.aborted || child.exitCode === 0) ? 0 : failed
  } catch {
    return child?.pid ? 1 : failed
  } finally {
    clearTimeout(force)
    process.off('disconnect', lost)
    process.off('exit', lost)
    process.off('message', close)
    process.off('SIGTERM', close)
    process.off('SIGINT', close)
    if (dir) await rm(dir, { force: true, recursive: true })
  }
}
