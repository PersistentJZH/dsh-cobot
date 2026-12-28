import assert from 'node:assert/strict'
import childProcess, { type SpawnOptions } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { test } from 'node:test'
import { setImmediate as settle } from 'node:timers/promises'
import { MobileAwake } from '../src/mobile/access/awake.ts'
import { holdAwake, linuxPower, type Power } from '../src/mobile/access/awake-system.ts'
import { tempDirectory } from './temp-directory.ts'

function fixture(directory = tempDirectory('mobile-awake-')) {
  let now = 0, power: Power | Error = 'ac'
  const checks: AbortSignal[] = []
  const locks: { signal: AbortSignal; ready(): void; fail(): void }[] = []
  const awake = new MobileAwake(directory, {
    now: () => now,
    async power(signal) {
      checks.push(signal)
      if (power instanceof Error) throw power
      return power
    },
    hold(signal, ready, fail) { locks.push({ signal, ready, fail }) },
  })
  return { awake, locks, checks, status: () => awake.status(), step: (ms: number, value: Power | Error = power) => {
    now += ms
    power = value
    awake.update(true, true)
    return settle()
  } }
}

test('mobile access owns one inhibitor, only while open, and ignores late helper events', async t => {
  const { awake, checks, locks, status, step } = fixture()
  t.after(() => awake.close())
  assert.deepEqual(status(), { mode: 'always', acOnly: true, state: 'waiting', power: 'unknown', saved: true })
  awake.update(false, true)
  assert.equal(checks.length, 0)
  awake.update(true, false)
  assert.equal(status().state, 'starting')
  assert.equal(locks.length, 0)
  await settle()
  assert.equal(status().power, 'ac')
  locks[0].ready()
  assert.equal(status().state, 'active')
  for (let i = 0; i < 29; i++) await step(1000)
  assert.equal(checks.length, 1)
  assert.equal(locks.length, 1)
  awake.update(false, true)
  assert.equal(locks[0].signal.aborted, true)
  assert.equal(status().state, 'waiting')
  await step(1000)
  locks[0].ready()
  locks[0].fail()
  assert.equal(status().state, 'starting')
  locks[1].ready()
  assert.equal(status().state, 'active')
  awake.close()
  assert.equal(locks[1].signal.aborted, true)
  await step(60_000)
  assert.equal(checks.length, 2)
  assert.equal(locks.length, 2)
})

test('power transitions release the lock, require a positive AC reading and respect explicit battery use', async t => {
  const { awake, locks, status, step } = fixture()
  t.after(() => awake.close())
  await step(0, 'battery')
  assert.equal(status().state, 'battery')
  assert.equal(locks.length, 0)
  await step(30_000, 'ac')
  locks[0].ready()
  await step(30_000, 'ac')
  assert.equal(locks.length, 1)
  await step(30_000, Error('unreadable power state'))
  assert.equal(status().state, 'unknown')
  assert.equal(locks[0].signal.aborted, true)
  awake.configure('always', false)
  locks[1].ready()
  await step(120_000, 'battery')
  assert.equal(status().state, 'active')
  assert.equal(status().power, 'battery')
  awake.configure('always', true)
  assert.equal(locks[1].signal.aborted, true)
  assert.equal(status().state, 'battery')
  await step(30_000, 'ac')
  locks[2].ready()
  await step(30_000, 'battery')
  assert.equal(locks[2].signal.aborted, true)
  assert.equal(status().state, 'battery')
})

test('running and off modes release immediately and persist only settings in a private profile', async t => {
  const dir = tempDirectory('awake-')
  const file = join(dir, 'mobile-awake.json')
  const { awake, checks, locks, status } = fixture(dir)
  t.after(() => awake.close())
  awake.configure('running', true)
  assert.equal(checks.length, 0)
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { mode: 'running', acOnly: true })
  if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o777, 0o600)
  assert.equal(fixture(dir).status().mode, 'running')
  awake.update(true, false)
  await settle()
  assert.equal(status().state, 'waiting')
  assert.equal(locks.length, 0)
  awake.update(true, true)
  locks[0].ready()
  awake.update(true, false)
  assert.equal(locks[0].signal.aborted, true)
  assert.equal(status().state, 'waiting')
  awake.configure('always', true)
  assert.equal(locks.length, 2)
  awake.configure('off', false)
  assert.equal(locks[1].signal.aborted, true)
  assert.equal(status().state, 'off')
  assert.equal(fixture(dir).status().state, 'off')
  awake.update(true, true)
  assert.equal(locks.length, 2)
})

test('a pending power check cannot restart a closed or disabled entry', async () => {
  const { awake, checks, locks, status } = fixture()
  awake.update(true, true)
  awake.update(true, true)
  assert.equal(checks.length, 1)
  awake.update(false, false)
  assert.equal(checks[0].aborted, true)
  await settle()
  assert.equal(status().power, 'unknown')
  awake.update(true, true)
  awake.configure('off', false)
  await settle()
  assert.equal(status().state, 'off')
  assert.equal(locks.length, 0)
  awake.close()
})

test('a stalled AC refresh expires the previous reading and ignores late success', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let now = 0
  const answer = Promise.withResolvers<Power>()
  const signals: AbortSignal[] = []
  const awake = new MobileAwake(undefined, {
    now: () => now,
    power: async signal => {
      signals.push(signal)
      return now === 0 ? 'ac' : answer.promise
    },
    hold(signal, ready) {
      signals.push(signal)
      ready()
    },
  })
  t.after(() => awake.close())
  awake.update(true, false)
  await settle()
  assert.equal(awake.status().state, 'active')
  now = 30_000
  awake.update(true, false)
  assert.equal(awake.status().state, 'active')
  t.mock.timers.tick(5000)
  await settle()
  assert.equal(signals[1].aborted, true)
  assert.equal(signals[2].aborted, true)
  assert.equal(awake.status().state, 'unknown')
  answer.resolve('ac')
  await settle()
  assert.equal(awake.status().state, 'unknown')
})

test('helper timeouts, launch errors and unexpected exits fail without a per-tick restart loop', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { awake, locks, status, step } = fixture()
  t.after(() => awake.close())
  await step(0)
  t.mock.timers.tick(10_000)
  assert.equal(locks[0].signal.aborted, true)
  assert.equal(status().state, 'unavailable')
  await step(59_000)
  assert.equal(locks.length, 1)
  await step(1000)
  locks[1].ready()
  assert.equal(status().state, 'active')
  locks[1].fail()
  assert.equal(status().state, 'unavailable')
  const missing = new MobileAwake(undefined, { power: async () => 'ac', hold: () => { throw Error('missing') } })
  missing.update(true, true)
  await settle()
  assert.equal(missing.status().state, 'unavailable')
  missing.close()
})

test('unsafe and invalid settings never enable battery use or overwrite a link', () => {
  const dir = tempDirectory('awake-')
  const file = join(dir, 'mobile-awake.json')
  writeFileSync(file, '{"mode":"always","acOnly":null}', { mode: 0o600 })
  const { awake, status } = fixture(dir)
  assert.equal(status().saved, false)
  assert.equal(status().acOnly, true)
  awake.configure('off', true)
  assert.equal(status().saved, true)
  assert.throws(() => awake.configure('always', 'no' as any), /invalid_input/)
  assert.equal(status().state, 'off')
  if (process.platform === 'win32') return
  const other = tempDirectory('awake-')
  symlinkSync(file, join(other, 'mobile-awake.json'))
  const linked = fixture(other)
  linked.awake.configure('always', false)
  assert.equal(linked.status().saved, false)
  assert.equal(fixture(dir).status().mode, 'off')
  const unsafe = tempDirectory('awake-')
  chmodSync(unsafe, 0o755)
  const local = fixture(unsafe)
  local.awake.configure('running', false)
  assert.equal(local.status().mode, 'running')
  assert.equal(local.status().saved, false)
  assert.equal(existsSync(join(unsafe, 'mobile-awake.json')), false)
})

test('Linux power detection distinguishes online adapters from peripheral and missing supplies', async () => {
  const dir = tempDirectory('sysfs-')
  const read = () => linuxPower(new AbortController().signal, dir)
  assert.equal(await read(), 'unknown')
  function supply(name: string, ...values: string[]) {
    mkdirSync(join(dir, name), { recursive: true })
    writeFileSync(join(dir, name, 'uevent'), values.map(value => 'POWER_SUPPLY_' + value).join('\n'))
  }
  supply('mouse', 'TYPE=Battery', 'SCOPE=Device', 'STATUS=Discharging')
  supply('adapter', 'TYPE=Mains', 'ONLINE=0')
  assert.equal(await read(), 'unknown')
  supply('battery', 'TYPE=Battery', 'STATUS=Discharging')
  assert.equal(await read(), 'battery')
  supply('adapter', 'TYPE=USB_PD', 'ONLINE=1')
  assert.equal(await read(), 'ac')
})

test('system helpers have fixed arguments, a minimal environment and a parent-bound lifetime', t => {
  const originalRoot = process.env.SystemRoot
  process.env.SystemRoot = 'C:\\Windows'
  const calls: { file: string; args: string[]; opts: SpawnOptions }[] = []
  const children = [0, 1, 2].map(() => Object.assign(new EventEmitter(), {
    stdin: new PassThrough(), stdout: new PassThrough(), kill: t.mock.fn(), unref: t.mock.fn(),
  }))
  const spawn = t.mock.method(childProcess, 'spawn', (file: string, args: string[], opts: SpawnOptions) => {
    calls.push({ file, args, opts })
    return children[calls.length - 1]
  })
  syncBuiltinESMExports()
  t.after(() => {
    spawn.mock.restore()
    syncBuiltinESMExports()
    if (originalRoot === undefined) delete process.env.SystemRoot
    else process.env.SystemRoot = originalRoot
  })
  for (const [i, platform] of (['darwin', 'linux', 'win32'] as const).entries()) {
    const cancel = new AbortController(), ready = t.mock.fn()
    holdAwake(cancel.signal, ready, () => {}, platform)
    const { file, args, opts } = calls[i]
    const child = children[i]
    assert.equal(opts.shell, false)
    assert.equal(opts.env?.HOME, undefined)
    assert.equal(opts.env?.NODE_OPTIONS, undefined)
    assert.equal(child.unref.mock.callCount(), 1)
    assert.equal(ready.mock.callCount(), 0)
    if (platform === 'darwin') {
      assert.equal(file, '/usr/bin/caffeinate')
      assert.deepEqual(args, ['-i', '-w', String(process.pid)])
      child.emit('spawn')
    } else if (platform === 'linux') {
      assert.equal(file, '/usr/bin/systemd-inhibit')
      assert.equal(args[0], '--what=sleep')
      assert.ok(args.includes('--no-ask-password'))
      assert.equal(args.at(-1), '/bin/cat')
      child.stdout.write(child.stdin.read())
    } else {
      assert.equal(file, 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe')
      assert.ok(args.includes('-NoProfile') && args.includes('-NonInteractive'))
      assert.match(args.at(-1)!, /SetThreadExecutionState\(2147483649\)[\s\S]+ReadLine[\s\S]+SetThreadExecutionState\(2147483648\)/)
      child.stdout.write('rea')
      child.stdout.write('dy\r\n')
    }
    assert.equal(ready.mock.callCount(), 1)
    cancel.abort()
    if (platform === 'darwin') assert.equal(child.kill.mock.callCount(), 1)
    else assert.equal(child.stdin.destroyed, true)
    child.emit('close', 0)
  }
  assert.equal(calls.length, 3)
})
