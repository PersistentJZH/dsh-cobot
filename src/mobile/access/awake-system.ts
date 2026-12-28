import { execFile, spawn } from 'node:child_process'
import { readdir, readFile } from 'node:fs/promises'
import { Socket } from 'node:net'
import { join, win32 } from 'node:path'
import { promisify } from 'node:util'

export type Power = 'ac' | 'battery' | 'unknown'

const run = promisify(execFile)
const unix = { cwd: '/', env: { PATH: '/usr/bin:/bin', LC_ALL: 'C' } }

function windows(script: string) {
  const root = process.env.SystemRoot
  if (!root || !/^[a-z]:\\Windows$/i.test(root)) throw Error('unsupported')
  const cwd = win32.join(root, 'System32')
  const env = { SystemRoot: root, WINDIR: root, PATH: cwd, TEMP: process.env.TEMP, TMP: process.env.TMP }
  const file = win32.join(cwd, 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  return { file, args: ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script], cwd, env }
}

// Ignore peripheral batteries. An empty power_supply directory is common on
// desktops but does not prove mains power, including in virtual machines.
export async function linuxPower(signal: AbortSignal, root = '/sys/class/power_supply'): Promise<Power> {
  let battery = false
  for (const name of await readdir(root)) {
    signal.throwIfAborted()
    const row = await readFile(join(root, name, 'uevent'), { encoding: 'utf8', signal }).catch(() => '')
    if (/^POWER_SUPPLY_SCOPE=Device$/m.test(row)) continue
    if (/^POWER_SUPPLY_TYPE=(Mains|USB(?:_\w+)?|Wireless)$/m.test(row) && /^POWER_SUPPLY_ONLINE=1$/m.test(row)) return 'ac'
    if (/^POWER_SUPPLY_TYPE=Battery$/m.test(row) && /^POWER_SUPPLY_STATUS=Discharging$/m.test(row)) battery = true
  }
  return battery ? 'battery' : 'unknown'
}

export async function readPower(signal: AbortSignal): Promise<Power> {
  const options = { signal, killSignal: 'SIGKILL' as const, maxBuffer: 16 * 1024, windowsHide: true }
  if (process.platform === 'darwin') {
    const { stdout } = await run('/usr/bin/pmset', ['-g', 'batt'], { ...unix, ...options })
    const source = /^Now drawing from '([^']+)'/.exec(stdout)?.[1]
    return source === 'AC Power' ? 'ac' : source === 'Battery Power' ? 'battery' : 'unknown'
  }
  if (process.platform === 'win32') {
    const { file, args, cwd, env } = windows(
      'Add-Type -AssemblyName System.Windows.Forms; [int][System.Windows.Forms.SystemInformation]::PowerStatus.PowerLineStatus')
    const { stdout } = await run(file, args, { cwd, env, ...options })
    return stdout.trim() === '1' ? 'ac' : stdout.trim() === '0' ? 'battery' : 'unknown'
  }
  return process.platform === 'linux' ? linuxPower(signal) : 'unknown'
}

// ES_CONTINUOUS | ES_SYSTEM_REQUIRED only. Keep the call and the blocking
// read on one thread. EOF also releases the request if the plugin host dies.
const preventSleep = `
$ErrorActionPreference = 'Stop'
Add-Type -Name Power -Namespace CoBot -MemberDefinition '
[System.Runtime.InteropServices.DllImport("kernel32.dll")]
public static extern uint SetThreadExecutionState(uint flags);'
if ([CoBot.Power]::SetThreadExecutionState(2147483649) -eq 0) { exit 1 }
try {
  [Console]::WriteLine('ready')
  [void][Console]::ReadLine()
} finally {
  [void][CoBot.Power]::SetThreadExecutionState(2147483648)
}`

function inhibitor(platform: NodeJS.Platform) {
  if (platform === 'darwin') return { ...unix, file: '/usr/bin/caffeinate', args: ['-i', '-w', String(process.pid)] }
  if (platform === 'win32') return windows(preventSleep)
  // Only inhibit sleep. The default list includes idle and shutdown as well.
  if (platform === 'linux') return { ...unix, file: '/usr/bin/systemd-inhibit',
    args: ['--what=sleep', '--mode=block', '--no-ask-password', '--who=CoBot', '--why=CoBot mobile access', '/bin/cat'] }
  throw Error('unsupported')
}

export function holdAwake(signal: AbortSignal, ready: () => void, failed: () => void, platform = process.platform) {
  signal.throwIfAborted()
  const { file, args, env, cwd } = inhibitor(platform)
  const mac = platform === 'darwin'
  const child = spawn(file, args, {
    env, cwd, windowsHide: true, shell: false, stdio: mac ? 'ignore' : ['pipe', 'pipe', 'ignore'],
  })
  let force: NodeJS.Timeout | undefined
  function stop() {
    if (mac) child.kill()
    else {
      // Closing our end also reaches cat underneath systemd-inhibit. Avoid
      // terminating only the wrapper while its command is still blocked.
      child.stdin?.destroy()
      force = setTimeout(() => child.kill('SIGKILL'), 1500).unref()
    }
  }
  signal.addEventListener('abort', stop, { once: true })
  child.on('error', failed)
  child.once('close', () => {
    clearTimeout(force)
    signal.removeEventListener('abort', stop)
    failed()
  })
  child.unref()
  if (mac) {
    child.once('spawn', ready)
    return
  }
  for (const stream of [child.stdin!, child.stdout!]) {
    stream.on('error', failed)
    if (stream instanceof Socket) stream.unref()
  }
  let output = ''
  child.stdout!.setEncoding('utf8').on('data', (chunk: string) => {
    output += chunk
    if (output.length > 32) failed()
    else if (output.includes('\n')) output.trim() === 'ready' ? ready() : failed()
  })
  // The echo happens only after logind has granted the inhibitor. cat waits
  // on this same pipe for the rest of its lifetime, including across a crash.
  if (platform === 'linux') child.stdin!.write('ready\n')
}
